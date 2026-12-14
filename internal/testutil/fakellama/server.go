package fakellama

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sync"
	"time"
)

type Config struct {
	APIKey, Model, MMProj                            string
	Args                                             []string
	NCtx, PromptTokens, Port                         int
	LoadDelay, PromptDelay, TokenInterval, SleepIdle time.Duration
	FailHealth, NextTokenArray                       bool
	LogWriter                                        io.Writer
}

type nextTokenState struct {
	Decoded int `json:"n_decoded"`
}

type slotState struct {
	NCtx          int            `json:"n_ctx"`
	NPromptTokens int            `json:"n_prompt_tokens"`
	Processing    bool           `json:"is_processing"`
	Next          nextTokenState `json:"next_token"`
}

type arraySlotState struct {
	NCtx          int              `json:"n_ctx"`
	NPromptTokens int              `json:"n_prompt_tokens"`
	Processing    bool             `json:"is_processing"`
	Next          []nextTokenState `json:"next_token"`
}

type Server struct {
	lastActivity                    time.Time
	sleepCalls                      int
	mu                              sync.Mutex
	work                            chan struct{}
	slot                            slotState
	predicted, prompt, queued, task int
	evalSeconds                     float64
	cfg                             Config
	started                         time.Time
}

func NewServer(cfg Config) *Server {
	if cfg.Model == "" {
		cfg.Model = "fixture-model"
	}
	if cfg.NCtx == 0 {
		cfg.NCtx = 16384
	}
	if cfg.PromptTokens == 0 {
		cfg.PromptTokens = 8
	}
	if cfg.PromptDelay == 0 {
		cfg.PromptDelay = 10 * time.Millisecond
	}
	if cfg.TokenInterval == 0 {
		cfg.TokenInterval = 20 * time.Millisecond
	}
	if cfg.LogWriter == nil {
		cfg.LogWriter = io.Discard
	}
	cfg.Args = append([]string(nil), cfg.Args...)
	return &Server{cfg: cfg, started: time.Now(), lastActivity: time.Now(), work: make(chan struct{}, 1), slot: slotState{NCtx: cfg.NCtx}}
}

func (s *Server) ready() bool { return !s.cfg.FailHealth && time.Since(s.started) >= s.cfg.LoadDelay }

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/health" {
		if !s.ready() {
			respond(w, 503, map[string]string{"status": "loading"})
			return
		}
		respond(w, 200, map[string]string{"status": "ok"})
		return
	}
	if s.cfg.APIKey != "" && r.Header.Get("Authorization") != "Bearer "+s.cfg.APIKey {
		respond(w, 401, map[string]string{"error": "invalid API key"})
		return
	}
	switch r.URL.Path {
	case "/metrics":
		s.mu.Lock()
		defer s.mu.Unlock()
		w.Header().Set("Content-Type", "text/plain; version=0.0.4")
		fmt.Fprintf(w, "llamacpp:tokens_predicted_total %d\nllamacpp:prompt_tokens_total %d\nllamacpp:tokens_predicted_seconds_total %f\nllamacpp:requests_processing %d\nllamacpp:requests_deferred %d\n", s.predicted, s.prompt, s.evalSeconds, len(s.work), s.queued)
		fmt.Fprintf(w, "fake_llama:slots_calls_while_sleeping %d\n", s.sleepCalls)
	case "/slots":
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.sleeping() {
			s.sleepCalls++
		}
		s.lastActivity = time.Now()
		if s.cfg.NextTokenArray {
			respond(w, 200, []arraySlotState{{
				NCtx: s.slot.NCtx, NPromptTokens: s.slot.NPromptTokens, Processing: s.slot.Processing,
				Next: []nextTokenState{s.slot.Next},
			}})
			return
		}
		respond(w, 200, []slotState{s.slot})
	case "/v1/chat/completions":
		s.complete(w, r)
	case "/models":
		status := "loading"
		if s.ready() {
			status = "loaded"
		}
		s.mu.Lock()
		if s.sleeping() {
			status = "sleeping"
		}
		s.mu.Unlock()
		respond(w, 200, map[string]any{"object": "list", "data": []any{map[string]any{"id": s.cfg.Model, "object": "model", "status": map[string]any{"value": status, "args": s.cfg.Args}}}})
	default:
		http.NotFound(w, r)
	}
}

func respond(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func (s *Server) complete(w http.ResponseWriter, r *http.Request) {
	if !s.ready() {
		respond(w, 503, map[string]string{"error": "model not ready"})
		return
	}
	var request struct {
		MaxTokens int `json:"max_tokens"`
		Messages  []struct {
			Content json.RawMessage `json:"content"`
		} `json:"messages"`
	}
	if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
		respond(w, 400, map[string]string{"error": "invalid JSON"})
		return
	}
	if s.cfg.MMProj == "" {
		for _, message := range request.Messages {
			var parts []struct {
				Type string `json:"type"`
			}
			if json.Unmarshal(message.Content, &parts) == nil {
				for _, part := range parts {
					if part.Type == "image_url" {
						respond(w, 400, map[string]string{"error": "image messages require --mmproj"})
						return
					}
				}
			}
		}
	}
	if request.MaxTokens <= 0 {
		request.MaxTokens = 4
	}
	s.mu.Lock()
	s.queued++
	s.mu.Unlock()
	select {
	case s.work <- struct{}{}:
	case <-r.Context().Done():
		s.mu.Lock()
		s.queued--
		s.mu.Unlock()
		return
	}
	s.mu.Lock()
	s.queued--
	s.task++
	task := s.task
	s.slot.Processing = true
	s.slot.NPromptTokens = 0
	fmt.Fprintf(s.cfg.LogWriter, "[%d] slot launch_slot_: id  0 | task %d | processing task\n", s.cfg.Port, task)
	s.mu.Unlock()
	promptStart := time.Now()
	var promptMS float64
	var evalStart time.Time
	defer func() {
		s.mu.Lock()
		decoded := s.slot.Next.Decoded
		evalMS := 0.0
		if !evalStart.IsZero() {
			evalMS = float64(time.Since(evalStart)) / float64(time.Millisecond)
		}
		s.predicted += decoded
		s.prompt += s.slot.NPromptTokens
		s.evalSeconds += evalMS / 1000
		fmt.Fprintf(s.cfg.LogWriter, "[%d] slot print_timing: id  0 | task %d | prompt eval time = %.2f ms / %d tokens\n", s.cfg.Port, task, promptMS, s.slot.NPromptTokens)
		fmt.Fprintf(s.cfg.LogWriter, "[%d] slot print_timing: id  0 | task %d |        eval time = %.2f ms / %d tokens\n", s.cfg.Port, task, evalMS, decoded)
		s.slot.NPromptTokens += decoded
		s.slot.Next.Decoded = 0
		s.slot.Processing = false
		s.lastActivity = time.Now()
		fmt.Fprintf(s.cfg.LogWriter, "[%d] slot release: id  0 | task %d | stop processing: n_past = %d, truncated = 0\n", s.cfg.Port, task, s.slot.NPromptTokens)
		<-s.work
		s.mu.Unlock()
	}()
	if !wait(r, s.cfg.PromptDelay) {
		return
	}
	promptMS = float64(time.Since(promptStart)) / float64(time.Millisecond)
	s.mu.Lock()
	s.slot.NPromptTokens = s.cfg.PromptTokens
	s.mu.Unlock()
	evalStart = time.Now()
	for range request.MaxTokens {
		if !wait(r, s.cfg.TokenInterval) {
			return
		}
		s.mu.Lock()
		s.slot.Next.Decoded++
		s.mu.Unlock()
	}
	respond(w, 200, map[string]any{
		"id": fmt.Sprintf("fake-task-%d", task), "object": "chat.completion", "model": s.cfg.Model,
		"choices": []any{map[string]any{"index": 0, "message": map[string]string{"role": "assistant", "content": "synthetic response"}, "finish_reason": "stop"}},
		"usage":   map[string]int{"prompt_tokens": s.cfg.PromptTokens, "completion_tokens": request.MaxTokens, "total_tokens": s.cfg.PromptTokens + request.MaxTokens},
	})
}

func wait(r *http.Request, duration time.Duration) bool {
	timer := time.NewTimer(duration)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-r.Context().Done():
		return false
	}
}

// 调用方必须持有 mu，健康检查和指标读取不延长空闲时间。
func (s *Server) sleeping() bool {
	return s.cfg.SleepIdle > 0 && !s.slot.Processing && time.Since(s.lastActivity) >= s.cfg.SleepIdle
}

func (s *Server) SlotsCallsWhileSleeping() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.sleepCalls
}

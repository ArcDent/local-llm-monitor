package fakellama_test

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"local-llm-monitor/internal/testutil/fakellama"
)

const testKey = "synthetic-test-only-key"

func call(s http.Handler, path, key, body string) *httptest.ResponseRecorder {
	method := http.MethodGet
	if body != "" {
		method = http.MethodPost
	}
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	response := httptest.NewRecorder()
	s.ServeHTTP(response, req)
	return response
}

func TestHealthLoadingFailureAuthenticationAndModels(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := fakellama.NewServer(fakellama.Config{APIKey: testKey, LoadDelay: 100 * time.Millisecond, Model: "chatbot", Args: []string{"/opt/fixtures/llama-server", "--model", "/opt/fixtures/model.gguf"}})
		if r := call(s, "/health", "", ""); r.Code != 503 {
			t.Fatalf("loading health = %d", r.Code)
		}
		for _, path := range []string{"/metrics", "/slots", "/models", "/v1/chat/completions"} {
			if r := call(s, path, "", ""); r.Code != 401 {
				t.Fatalf("unauthenticated %s = %d", path, r.Code)
			}
			if r := call(s, path, "incorrect-test-key", ""); r.Code != 401 {
				t.Fatalf("wrong key %s = %d", path, r.Code)
			}
		}
		time.Sleep(100 * time.Millisecond)
		if r := call(s, "/health", "", ""); r.Code != 200 {
			t.Fatalf("ready health = %d", r.Code)
		}
		failed := fakellama.NewServer(fakellama.Config{FailHealth: true})
		if r := call(failed, "/health", "", ""); r.Code != 503 {
			t.Fatalf("failed health = %d", r.Code)
		}
		var models struct {
			Data []struct {
				ID     string `json:"id"`
				Status struct {
					Args []string `json:"args"`
				} `json:"status"`
			} `json:"data"`
		}
		r := call(s, "/models", testKey, "")
		if err := json.Unmarshal(r.Body.Bytes(), &models); err != nil {
			t.Fatal(err)
		}
		if r.Code != 200 || len(models.Data) != 1 || models.Data[0].ID != "chatbot" || len(models.Data[0].Status.Args) != 3 {
			t.Fatalf("models = %s", r.Body.String())
		}
	})
}

type slot struct {
	NCtx          int  `json:"n_ctx"`
	NPromptTokens int  `json:"n_prompt_tokens"`
	Processing    bool `json:"is_processing"`
	Next          struct {
		Decoded int `json:"n_decoded"`
	} `json:"next_token"`
}

func slots(t *testing.T, s http.Handler) []slot {
	t.Helper()
	r := call(s, "/slots", testKey, "")
	var values []slot
	if err := json.Unmarshal(r.Body.Bytes(), &values); err != nil || r.Code != 200 || len(values) != 1 {
		t.Fatalf("slots = %s, %v", r.Body.String(), err)
	}
	return values
}

func metric(t *testing.T, s http.Handler, name string) float64 {
	t.Helper()
	r := call(s, "/metrics", testKey, "")
	for _, line := range strings.Split(r.Body.String(), "\n") {
		var key string
		var value float64
		if _, err := fmt.Sscan(line, &key, &value); err == nil && key == name {
			return value
		}
	}
	t.Fatalf("metric %s missing from %s", name, r.Body.String())
	return 0
}

func TestGenerationAdvancesSlotsThenPublishesCountersAndLogs(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var logs bytes.Buffer
		cfg := fakellama.Config{APIKey: testKey, NCtx: 16384, PromptTokens: 8, PromptDelay: 5 * time.Millisecond, TokenInterval: 15 * time.Millisecond, Port: 8200, LogWriter: &logs}
		s := fakellama.NewServer(cfg)
		done := make(chan *httptest.ResponseRecorder, 1)
		go func() {
			done <- call(s, "/v1/chat/completions", testKey, `{"messages":[{"role":"user","content":"synthetic prompt"}],"max_tokens":12}`)
		}()
		time.Sleep(cfg.PromptDelay + 2*cfg.TokenInterval)
		synctest.Wait()
		before := slots(t, s)[0]
		if !before.Processing || before.Next.Decoded != 2 || before.NCtx != 16384 || before.NPromptTokens != 8 {
			t.Fatalf("active slot = %+v", before)
		}
		if got := metric(t, s, "llamacpp:tokens_predicted_total"); got != 0 {
			t.Fatalf("published unfinished tokens = %v", got)
		}
		time.Sleep(cfg.TokenInterval)
		synctest.Wait()
		if after := slots(t, s)[0]; !after.Processing || after.Next.Decoded != 3 {
			t.Fatalf("advanced slot = %+v", after)
		}
		response := <-done
		if response.Code != 200 {
			t.Fatalf("completion = %s", response.Body.String())
		}
		var completion struct {
			Usage   struct{ Prompt, Completion int } `json:"-"`
			Choices []any                            `json:"choices"`
		}
		if err := json.Unmarshal(response.Body.Bytes(), &completion); err != nil || len(completion.Choices) != 1 {
			t.Fatalf("completion JSON = %s, %v", response.Body.String(), err)
		}
		if got := metric(t, s, "llamacpp:tokens_predicted_total"); got != 12 {
			t.Fatalf("finished tokens = %v", got)
		}
		if got := metric(t, s, "llamacpp:prompt_tokens_total"); got != 8 {
			t.Fatalf("prompt tokens = %v", got)
		}
		idle := slots(t, s)[0]
		if idle.Processing || idle.Next.Decoded != 0 || idle.NPromptTokens != 20 {
			t.Fatalf("idle cache = %+v", idle)
		}
		for _, marker := range []string{"[8200]", "launch_slot_", "print_timing", "prompt eval time", "eval time", "release", "task 1"} {
			if !strings.Contains(logs.String(), marker) {
				t.Errorf("logs missing %q: %s", marker, logs.String())
			}
		}
		if strings.Contains(logs.String(), testKey) || strings.Contains(logs.String(), "synthetic prompt") {
			t.Fatal("logs leaked key or request content")
		}
	})
}

func TestImagesRequireProjectorAndIdleMonitoringDoesNotWakeModel(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		body := `{"messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"data:image/png;base64,c3ludGhldGlj"}}]}],"max_tokens":1}`
		plain := fakellama.NewServer(fakellama.Config{APIKey: testKey})
		if r := call(plain, "/v1/chat/completions", testKey, body); r.Code != 400 {
			t.Fatalf("image without projector = %d", r.Code)
		}
		vision := fakellama.NewServer(fakellama.Config{APIKey: testKey, MMProj: "/opt/fixtures/mmproj.gguf", TokenInterval: time.Millisecond})
		if r := call(vision, "/v1/chat/completions", testKey, body); r.Code != 200 {
			t.Fatalf("image with projector = %s", r.Body.String())
		}
		sleeping := fakellama.NewServer(fakellama.Config{APIKey: testKey, SleepIdle: 10 * time.Millisecond})
		time.Sleep(10 * time.Millisecond)
		if r := call(sleeping, "/models", testKey, ""); !strings.Contains(r.Body.String(), "sleeping") {
			t.Fatalf("idle models = %s", r.Body.String())
		}
		for range 3 {
			call(sleeping, "/health", "", "")
			call(sleeping, "/metrics", testKey, "")
		}
		if count := sleeping.SlotsCallsWhileSleeping(); count != 0 {
			t.Fatalf("monitoring called slots %d times", count)
		}
		call(sleeping, "/slots", testKey, "")
		if count := sleeping.SlotsCallsWhileSleeping(); count != 1 {
			t.Fatalf("sleeping slots call was not recorded: %d", count)
		}
		if got := metric(t, sleeping, "fake_llama:slots_calls_while_sleeping"); got != 1 {
			t.Fatalf("sleep calls metric = %v", got)
		}
	})
}

func TestNextTokenArrayShape(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		cfg := fakellama.Config{
			APIKey: testKey, NCtx: 16384, PromptTokens: 8,
			PromptDelay: 5 * time.Millisecond, TokenInterval: 10 * time.Millisecond,
			NextTokenArray: true,
		}
		s := fakellama.NewServer(cfg)
		type arraySlot struct {
			NCtx          int  `json:"n_ctx"`
			NPromptTokens int  `json:"n_prompt_tokens"`
			Processing    bool `json:"is_processing"`
			Next          []struct {
				Decoded int `json:"n_decoded"`
			} `json:"next_token"`
		}
		read := func() arraySlot {
			t.Helper()
			r := call(s, "/slots", testKey, "")
			var values []arraySlot
			if err := json.Unmarshal(r.Body.Bytes(), &values); err != nil || r.Code != 200 || len(values) != 1 {
				t.Fatalf("array slots = %s, %v", r.Body.String(), err)
			}
			return values[0]
		}
		done := make(chan *httptest.ResponseRecorder, 1)
		go func() {
			done <- call(s, "/v1/chat/completions", testKey, `{"messages":[{"role":"user","content":"synthetic prompt"}],"max_tokens":6}`)
		}()
		time.Sleep(cfg.PromptDelay + 2*cfg.TokenInterval)
		synctest.Wait()
		if cur := read(); !cur.Processing || len(cur.Next) != 1 || cur.Next[0].Decoded != 2 {
			t.Fatalf("active array slot = %+v", cur)
		}
		if resp := <-done; resp.Code != 200 {
			t.Fatalf("completion = %s", resp.Body.String())
		}
		idle := read()
		if idle.Processing || len(idle.Next) != 1 || idle.Next[0].Decoded != 0 || idle.NPromptTokens != 14 {
			t.Fatalf("idle array slot = %+v", idle)
		}
	})
}

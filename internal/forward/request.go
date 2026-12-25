package forward

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

type routes struct {
	Table
	keys keyFile
	list atomic.Pointer[modelList]
}

func (tab *routes) target(id string) *Target {
	for i := range tab.Targets {
		if slices.Contains(tab.Targets[i].Models, id) {
			return &tab.Targets[i]
		}
	}
	return nil
}

type model struct {
	ID     string `json:"id"`
	Object string `json:"object"`
}

type modelList struct {
	Object  string  `json:"object"`
	Data    []model `json:"data"`
	expires time.Time
}

func (s *service) models(ctx context.Context, tab *routes) *modelList {
	if list := tab.list.Load(); list != nil && time.Now().Before(list.expires) {
		return list
	}
	list := &modelList{Object: "list", Data: []model{}}
	for i, st := range s.statuses(ctx, tab.Targets) {
		if st.State == TargetReady {
			for _, id := range tab.Targets[i].Models {
				list.Data = append(list.Data, model{id, "model"})
			}
		}
	}
	list.expires = time.Now().Add(2 * time.Second)
	if ctx.Err() == nil {
		tab.list.Store(list)
	}
	return list
}

func writeJSON(w http.ResponseWriter, status int, data any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(data)
}

func reject(w http.ResponseWriter, r *http.Request, status int, code, message string) {
	if strings.HasPrefix(r.URL.Path, "/v1/messages") {
		writeJSON(w, status, map[string]any{"type": "error", "error": map[string]string{"type": code, "message": message}})
		return
	}
	kind := "invalid_request_error"
	if status >= 500 {
		kind = "server_error"
	}
	writeJSON(w, status, map[string]any{"error": map[string]string{"type": kind, "message": message, "param": "model", "code": code}})
}

func (s *service) handle(w http.ResponseWriter, r *http.Request, tab *routes) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	// 没有读完请求体就返回时，不能让 HTTP 自动丢弃剩余内容的读取无限等待。
	ctrl := http.NewResponseController(w)
	if r.ContentLength != 0 {
		ctrl.SetReadDeadline(time.Now().Add(time.Minute))
	}
	if r.Method == "OPTIONS" {
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST")
		w.Header().Set("Access-Control-Allow-Headers", r.Header.Get("Access-Control-Request-Headers"))
		w.WriteHeader(204)
		return
	}
	if r.Method == "GET" && r.URL.Path == "/health" {
		writeJSON(w, 200, map[string]string{"status": "ok"})
		return
	}
	keys, err := tab.keys.read(tab.KeyFile)
	if err != nil || !authorized(r.Header, keys) {
		reject(w, r, 401, "invalid_api_key", "请提供有效的统一端口密钥")
		return
	}
	var id string
	var body []byte
	var start, end int
	switch r.Method + " " + r.URL.Path {
	case "GET /v1/models":
		writeJSON(w, 200, s.models(r.Context(), tab))
		return
	case "GET /metrics":
		q := r.URL.Query()
		if len(q["model"]) == 1 {
			id = q.Get("model")
		}
		q.Del("model")
		r.URL.RawQuery = q.Encode()
	case "POST /v1/chat/completions", "POST /v1/completions", "POST /v1/responses",
		"POST /v1/messages", "POST /v1/messages/count_tokens",
		"POST /v1/embeddings", "POST /v1/rerank", "POST /tokenize":
		const limit = 64 << 20
		if r.ContentLength <= limit {
			body, err = io.ReadAll(idleReader{http.MaxBytesReader(w, r.Body, limit), ctrl})
			if errors.Is(err, os.ErrDeadlineExceeded) {
				// 让 net/http 直接断开，不再等客户端传完剩余内容。
				panic(http.ErrAbortHandler)
			}
			if err == nil {
				ctrl.SetReadDeadline(time.Time{})
			}
		}
		var tooLarge *http.MaxBytesError
		if r.ContentLength > limit || errors.As(err, &tooLarge) {
			reject(w, r, 413, "request_too_large", "请求体超过 64 MiB，请缩小后再试")
			return
		}
		if err == nil {
			id, start, end = modelField(body)
		}
	default:
		var detail bool
		id, detail = strings.CutPrefix(r.URL.Path, "/v1/models/")
		if r.Method != "GET" || !detail {
			reject(w, r, 404, "unsupported_path", "统一端口不支持这个请求，请检查路径和请求方法")
			return
		}
	}
	if id == "" {
		reject(w, r, 400, "invalid_request", "请提供一个字符串形式的模型标识，model 只能出现一次")
		return
	}
	if t := tab.target(id); t != nil {
		d := s.resolve(r.Context(), *t)
		switch d.State {
		case TargetStopped:
			reject(w, r, 503, "model_stopped", "生产实例「"+t.Label+"」已停止，请先启动")
		case TargetLoading:
			w.Header().Set("Retry-After", "5")
			reject(w, r, 503, "model_loading", d.Reason)
		case TargetReady:
			if r.Method == "GET" && r.URL.Path != "/metrics" {
				writeJSON(w, 200, model{id, "model"})
				return
			}
			if body != nil {
				name, _ := json.Marshal(d.Model)
				r.Body = io.NopCloser(io.MultiReader(bytes.NewReader(body[:start]), bytes.NewReader(name), bytes.NewReader(body[end:])))
				r.ContentLength = int64(start + len(name) + len(body) - end)
			}
			s.proxy(w, r, d)
		default:
			reject(w, r, 502, "model_unavailable", d.Reason)
		}
		return
	}
	if r.Method == "POST" && utf8.RuneCountInString(id) <= 128 && !slices.Contains(keys, id) {
		s.rememberUnknown(tab, id)
	}
	var available []string
	for _, m := range s.models(r.Context(), tab).Data {
		available = append(available, m.ID)
	}
	message := "找不到这个模型标识，当前没有可调用的模型"
	if len(available) != 0 {
		message = "找不到这个模型标识，请使用：" + strings.Join(available, "、")
	}
	reject(w, r, 404, "model_not_found", message)
}

func (s *service) rememberUnknown(tab *routes, id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	// 读请求体期间转发表可能已经换了，不能把刚挂上的标识记回来。
	if s.current.routes != nil && s.current.routes != tab && s.current.target(id) != nil {
		return
	}
	s.unknown = slices.DeleteFunc(s.unknown, func(m UnknownModel) bool { return m.Model == id })
	s.unknown = append([]UnknownModel{{Model: id, At: time.Now().UnixMilli()}}, s.unknown[:min(4, len(s.unknown))]...)
}

type idleReader struct {
	io.Reader
	ctrl *http.ResponseController
}

func (b idleReader) Read(p []byte) (int, error) {
	b.ctrl.SetReadDeadline(time.Now().Add(time.Minute))
	return b.Reader.Read(p)
}

// 只取值的长度，避免复制消息数组或把大整数转成浮点数。
type valueSize int

func (n *valueSize) UnmarshalJSON(data []byte) error { *n = valueSize(len(data)); return nil }

func modelField(body []byte) (id string, start, end int) {
	dec := json.NewDecoder(bytes.NewReader(body))
	if tok, err := dec.Token(); err != nil || tok != json.Delim('{') {
		return "", 0, 0
	}
	var n valueSize
	for dec.More() {
		key, err := dec.Token()
		if err != nil || dec.Decode(&n) != nil {
			return "", 0, 0
		}
		if key == "model" {
			if end != 0 {
				return "", 0, 0
			}
			end = int(dec.InputOffset())
			start = end - int(n)
			if json.Unmarshal(body[start:end], &id) != nil {
				return "", 0, 0
			}
		}
	}
	if tok, err := dec.Token(); err != nil || tok != json.Delim('}') || len(bytes.Trim(body[dec.InputOffset():], " \r\n\t")) != 0 {
		return "", 0, 0
	}
	return id, start, end
}

func (s *service) proxy(w http.ResponseWriter, r *http.Request, d destination) {
	s.active.Add(1)
	defer s.active.Add(-1)
	p := httputil.ReverseProxy{
		Transport: s.transport, FlushInterval: -1, ErrorLog: quiet,
		Rewrite: func(req *httputil.ProxyRequest) {
			req.SetURL(&url.URL{Scheme: "http", Host: d.addr})
			req.Out.Trailer, req.Out.TransferEncoding, req.Out.GetBody = nil, nil, nil
			if r.Method == "GET" {
				req.Out.Body, req.Out.ContentLength = nil, 0
			}
			h := req.Out.Header
			for _, name := range []string{"Authorization", "X-Api-Key", "Cookie", "Upgrade", "Connection", "Expect"} {
				h.Del(name)
			}
			if d.key != "" {
				h.Set("Authorization", "Bearer "+d.key)
				if strings.HasPrefix(r.URL.Path, "/v1/messages") {
					h.Set("X-Api-Key", d.key)
				}
			}
		},
		ModifyResponse: func(resp *http.Response) error {
			w.Header().Del("Access-Control-Allow-Origin")
			resp.Header.Set("Access-Control-Allow-Origin", "*")
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			reject(w, r, 502, "model_unavailable", "连不上生产实例，请检查实例的运行状态")
		},
	}
	p.ServeHTTP(w, r)
}

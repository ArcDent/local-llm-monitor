package telemetry

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/testutil/fakellama"
)

type transport func(*http.Request) *http.Response

func (f transport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r), nil }

type llama struct {
	processing, decoded, prompt, slots, status int
	totals                                     []int
	calls                                      []string
}

func (l *llama) serve(r *http.Request) *http.Response {
	w := httptest.NewRecorder()
	l.calls = append(l.calls, r.URL.Path)
	switch {
	case l.status != 0:
		w.WriteHeader(l.status)
	case r.URL.Path == "/metrics":
		n := l.totals[0]
		if len(l.totals) > 1 {
			l.totals = l.totals[1:]
		}
		fmt.Fprintf(w, "llamacpp:tokens_predicted_total %d\nllamacpp:tokens_predicted_seconds_total %g\nllamacpp:prompt_tokens_total %d\nllamacpp:requests_processing %d\nllamacpp:requests_deferred 1\n", n, float64(n)/20, l.prompt, l.processing)
	case r.URL.Path == "/slots":
		l.slots++
		fmt.Fprintf(w, `[{"n_ctx":200,"n_prompt_tokens":%d,"is_processing":%t,"next_token":{"n_decoded":%d}}]`, l.prompt, l.processing > 0, l.decoded)
	default:
		w.WriteHeader(404)
	}
	return w.Result()
}
func testInstance() instance.Instance {
	return instance.Instance{ID: "i", UnitName: "llm-chatbot.service", Config: instance.InstanceConfig{ListenHost: "127.0.0.1", ListenPort: 8200}}
}
func TestInstanceCrossReleaseAndRestart(t *testing.T) {
	l := &llama{totals: []int{0}}
	c := NewInstanceCollector(InstanceCollectorDeps{Transport: transport(l.serve), CgroupRoot: t.TempDir()})
	p := systemd.UnitProperties{InvocationID: "a"}
	tick := func(n int) InstanceSample {
		s, err := c.CollectOnce(t.Context(), testInstance(), p, nil, time.Unix(int64(2*n), 0))
		check(t, err)
		if s.Missing {
			t.Fatal(s.Reason)
		}
		return s
	}
	if s := tick(0); s.GenerationSpeed != nil || s.GenerationThroughput != nil {
		t.Fatal(s)
	}
	l.processing = 2
	l.decoded = 80
	if s := tick(1); s.GenerationThroughput.PerSecond() != 40 || *s.Queued != 1 {
		t.Fatal(s)
	}
	l.processing = 0
	l.decoded = 0
	l.totals = []int{0, 80}
	l.calls = nil
	if s := tick(2); s.GenerationThroughput.PerSecond() != 0 || s.GenerationSpeed.PerSecond() != 20 || strings.Join(l.calls, ",") != "/metrics,/slots,/metrics" {
		t.Fatal(s, l.calls)
	}
	l.totals = []int{160}
	if s := tick(3); s.GenerationThroughput.PerSecond() != 40 || s.GenerationSpeed.PerSecond() != 20 {
		t.Fatal(s)
	}
	if s := tick(4); s.GenerationSpeed != nil || s.GenerationThroughput.PerSecond() != 0 {
		t.Fatal(s)
	}
	l.totals = []int{1}
	if s := tick(5); s.GenerationThroughput != nil {
		t.Fatal(s)
	}
	p.InvocationID = "b"
	l.totals = []int{200}
	if s := tick(6); s.GenerationThroughput != nil {
		t.Fatal(s)
	}
	l.processing = 1
	l.decoded = 50
	tick(7)
	l.processing = 0
	l.decoded = 0
	if s := tick(8); s.GenerationThroughput.PerSecond() != 0 {
		t.Fatal(s)
	}
	l.totals = []int{250}
	if s := tick(9); s.GenerationThroughput.PerSecond() != 0 {
		t.Fatal(s)
	}
}
func TestIdleKV(t *testing.T) {
	for _, sleep := range []bool{false, true} {
		inst := testInstance()
		if sleep {
			inst.Config.Args = []instance.ArgEntry{{Flag: "--sleep-idle-seconds", Value: "30"}}
		}
		l := &llama{totals: []int{0}, processing: 1, prompt: 80, decoded: 20}
		c := NewInstanceCollector(InstanceCollectorDeps{Transport: transport(l.serve)})
		p := systemd.UnitProperties{InvocationID: "a"}
		tick := func(n int, kv float64) {
			s, err := c.CollectOnce(t.Context(), inst, p, nil, time.Unix(int64(2*n), 0))
			check(t, err)
			if s.KVRatio == nil || *s.KVRatio != kv {
				t.Fatalf("sleep=%v tick %d: %+v", sleep, n, s)
			}
		}
		tick(0, 0.5)
		l.processing = 0
		l.decoded = 0
		l.totals = []int{20}
		tick(1, 0.4)
		tick(2, 0.4)
		l.prompt = 90
		tick(3, 0.45)
		tick(4, 0.45)
		p.InvocationID = "b"
		l.prompt = 0
		tick(5, 0)
		if sleep && l.slots != 4 || !sleep && l.slots != 6 {
			t.Fatal(sleep, l.slots)
		}
	}
}
func TestPortOwnershipAndResourceIsolation(t *testing.T) {
	root := t.TempDir()
	put(t, root, "memory.current", "4096\n")
	put(t, root, "cpu.stat", "usage_usec 100\n")
	put(t, root, "cgroup.procs", "1\n2\n")
	gpu := []hostprobe.GPUInfo{{Processes: []hostprobe.GPUProcess{{PID: 1, UsedVRAMValid: true, UsedVRAMBytes: 10}, {PID: 2, UsedVRAMValid: true, UsedVRAMBytes: 20}, {PID: 3, Type: "G", UsedVRAMValid: true, UsedVRAMBytes: 40}}}}
	inst := testInstance()
	inst.Config.APIKeyFile = put(t, root, "test-input", " \n  # 注释\r\n\n# 注释\r\t synthetic  \r\nsecond\n")
	p := systemd.UnitProperties{InvocationID: "a", ControlGroup: "/"}
	checks := 0
	allow := true
	l := &llama{totals: []int{0}}
	c := NewInstanceCollector(InstanceCollectorDeps{CgroupRoot: root, CheckPortOwner: func(_ context.Context, host string, port int, cg string) error {
		checks++
		if !allow || host != "127.0.0.1" || port != 8200 || cg != "/" {
			return errors.New("mismatch")
		}
		return nil
	}, Transport: transport(func(r *http.Request) *http.Response {
		if !allow || checks == 0 || r.Header.Get("Authorization") != "Bearer synthetic" {
			t.Error("unexpected credential dispatch")
		}
		return l.serve(r)
	})})
	tick := func(n int, missing bool) InstanceSample {
		s, err := c.CollectOnce(t.Context(), inst, p, gpu, time.Unix(int64(2*n), 0))
		check(t, err)
		if s.Missing != missing || missing && s.Reason == "" || strings.Contains(s.Reason, "synthetic") || *s.MemoryBytes != 4096 || *s.VRAMBytes != 30 {
			t.Fatal(s)
		}
		return s
	}
	tick(0, false)
	put(t, root, "cpu.stat", "usage_usec 1000100\n")
	s := tick(1, false)
	if checks != 1 || *s.CPUPct != 50 || *OtherProcessVRAM(gpu, []InstanceSample{s}) != 40 {
		t.Fatal(checks, s)
	}
	p.InvocationID = "b"
	allow = false
	tick(2, true)
	if checks != 2 || len(l.calls) != 4 {
		t.Fatal(checks, l.calls)
	}
	allow = true
	p.InvocationID = "c"
	l.status = 401
	tick(3, true)
	l.status = 403
	tick(4, true)
	put(t, root, "test-input", "  # 注释\n\n\t# 注释\n")
	tick(5, true)
	inst.Config.APIKeyFile += ".absent"
	tick(6, true)
	if len(l.calls) != 6 {
		t.Fatal(l.calls)
	}
}

func TestSchedulerMemoryAnonBytes(t *testing.T) {
	s, _ := gpuScheduler(t)
	root := s.Instances.d.CgroupRoot
	put(t, root, "memory.current", "4096\n")
	for i, tc := range []struct {
		stat string
		want int
	}{
		{"", -1}, {"anon 1200\nfile 2896\nunevictable 400\n", 1200},
		{"unevictable 1600\nanon 1000\n", 1600}, {"anon 5000\n", 4096},
		{"anon 0\nfile 4096\n", 0}, {"anon_thp 300\nfile 4096\n", -1},
	} {
		if tc.stat != "" {
			put(t, root, "memory.stat", tc.stat)
		}
		now := time.Unix(2*int64(i+1), 0)
		check(t, s.CollectOnce(t.Context(), now))
		var current, anon int
		check(t, s.Store.DB().QueryRow(`SELECT max(CASE WHEN metric='memory_bytes' THEN value END),
 max(CASE WHEN metric='memory_anon_bytes' THEN CASE WHEN missing THEN -1 ELSE value END END)
 FROM samples_2s JOIN series ON id=series_id WHERE ts=? AND object_type='instance' AND object_id='i'`, now.UnixMilli()).Scan(&current, &anon))
		if current != 4096 || anon != tc.want {
			t.Fatal(tc, current, anon)
		}
	}
}

func TestLoopbackForMetricsAndSlots(t *testing.T) {
	for host, want := range map[string]string{"0.0.0.0": "127.0.0.1", "localhost": "127.0.0.1", "::": "::1"} {
		l := &llama{totals: []int{1}}
		i := testInstance()
		i.Config.ListenHost = host
		c := NewInstanceCollector(InstanceCollectorDeps{Transport: transport(func(r *http.Request) *http.Response {
			if r.URL.Hostname() != want {
				t.Fatal(r.URL)
			}
			return l.serve(r)
		})})
		s, e := c.CollectOnce(t.Context(), i, systemd.UnitProperties{}, nil, time.Now())
		check(t, e)
		if s.Missing || l.slots != 1 {
			t.Fatal(s)
		}
	}
}

func TestSlotsNextTokenShapes(t *testing.T) {
	serveSlots := func(body string, processing int) InstanceSample {
		t.Helper()
		c := NewInstanceCollector(InstanceCollectorDeps{Transport: transport(func(r *http.Request) *http.Response {
			w := httptest.NewRecorder()
			switch r.URL.Path {
			case "/metrics":
				fmt.Fprintf(w, "llamacpp:tokens_predicted_total 10\nllamacpp:tokens_predicted_seconds_total 1\nllamacpp:prompt_tokens_total 50\nllamacpp:requests_processing %d\nllamacpp:requests_deferred 0\n", processing)
			case "/slots":
				w.WriteString(body)
			default:
				w.WriteHeader(404)
			}
			return w.Result()
		})})
		s, err := c.CollectOnce(t.Context(), testInstance(), systemd.UnitProperties{InvocationID: "inv"}, nil, time.Unix(2, 0))
		check(t, err)
		return s
	}
	for _, tc := range []struct {
		name    string
		body    string
		wantKV  float64
		wantErr bool
	}{
		{"object", `[{"n_ctx":200,"n_prompt_tokens":40,"is_processing":true,"next_token":{"n_decoded":20}}]`, 0.3, false},
		{"array_sum", `[{"n_ctx":200,"n_prompt_tokens":40,"is_processing":true,"next_token":[{"n_decoded":15},{"n_decoded":25}]}]`, 0.4, false},
		{"array_empty", `[{"n_ctx":200,"n_prompt_tokens":40,"is_processing":false,"next_token":[]}]`, 0.2, false},
		{"null", `[{"n_ctx":200,"n_prompt_tokens":40,"is_processing":false,"next_token":null}]`, 0.2, false},
		{"invalid_scalar", `[{"n_ctx":200,"n_prompt_tokens":40,"is_processing":false,"next_token":123}]`, 0, true},
		{"invalid_array_item", `[{"n_ctx":200,"n_prompt_tokens":40,"is_processing":false,"next_token":[{"n_decoded":"bad"}]}]`, 0, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := serveSlots(tc.body, 1)
			if tc.wantErr {
				if !s.Missing || s.Reason != "无法解析 /slots" {
					t.Fatalf("got %+v, want parse error", s)
				}
				return
			}
			if s.Missing || s.KVRatio == nil || *s.KVRatio != tc.wantKV {
				t.Fatalf("got %+v, want kv=%v", s, tc.wantKV)
			}
		})
	}

	t.Run("array_live_throughput", func(t *testing.T) {
		bodies := []string{
			`[{"n_ctx":200,"n_prompt_tokens":40,"is_processing":true,"next_token":[{"n_decoded":10},{"n_decoded":20}]}]`,
			`[{"n_ctx":200,"n_prompt_tokens":40,"is_processing":true,"next_token":[{"n_decoded":30},{"n_decoded":40}]}]`,
		}
		idx := 0
		c := NewInstanceCollector(InstanceCollectorDeps{Transport: transport(func(r *http.Request) *http.Response {
			w := httptest.NewRecorder()
			switch r.URL.Path {
			case "/metrics":
				w.WriteString("llamacpp:tokens_predicted_total 0\nllamacpp:tokens_predicted_seconds_total 0\nllamacpp:prompt_tokens_total 40\nllamacpp:requests_processing 1\nllamacpp:requests_deferred 0\n")
			case "/slots":
				w.WriteString(bodies[idx])
				idx++
			default:
				w.WriteHeader(404)
			}
			return w.Result()
		})})
		p := systemd.UnitProperties{InvocationID: "inv"}
		s0, err := c.CollectOnce(t.Context(), testInstance(), p, nil, time.Unix(2, 0))
		check(t, err)
		s1, err := c.CollectOnce(t.Context(), testInstance(), p, nil, time.Unix(4, 0))
		check(t, err)
		if s0.Missing || s1.Missing || s1.GenerationThroughput == nil || s1.GenerationThroughput.PerSecond() != 20 {
			t.Fatalf("s0=%+v s1=%+v", s0, s1)
		}
	})

	t.Run("fakellama_array_shape", func(t *testing.T) {
		srv := fakellama.NewServer(fakellama.Config{NextTokenArray: true, NCtx: 200, PromptTokens: 40})
		c := NewInstanceCollector(InstanceCollectorDeps{Transport: transport(func(r *http.Request) *http.Response {
			w := httptest.NewRecorder()
			srv.ServeHTTP(w, r)
			return w.Result()
		})})
		s, err := c.CollectOnce(t.Context(), testInstance(), systemd.UnitProperties{InvocationID: "inv"}, nil, time.Unix(2, 0))
		check(t, err)
		if s.Missing || s.KVRatio == nil || *s.KVRatio != 0 {
			t.Fatalf("got %+v", s)
		}
	})
}

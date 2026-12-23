package telemetry

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/systemd"
)

func TestPromSeries(t *testing.T) {
	m := parseProm([]byte(`
# HELP tokens totals
tokens{mode="decode", model_name="a,b} \"c\" \\ \n"} 3e1 123
tokens{engine="1",mode="decode"} 2
tokens{mode="other"} 9
tokens{mode="broken} 999
tokens NaN
tokens -1
tokens +Inf
plain 2 123
step_bucket{engine="a",le="+Inf"} 5
step_bucket{le="Inf",engine="b"} 4
step_bucket{engine="a",le="0.001"} 3
step_bucket{le="1e-3",engine="b"} 2
step_count{engine="a"} 5
step_count{engine="b"} 4
step_sum{engine="a"} 0.5
step_sum{engine="b"} 0.25
`), "")
	if *m.sum("plain") != 2 || *m.sum("tokens") != 41 || len(m.counters("tokens", "decode")) != 2 || m.sum("absent") != nil {
		t.Fatal(m)
	}
	if got := m["tokens"][0].labels["model_name"]; got != "a,b} \"c\" \\ \n" {
		t.Fatalf("标签转义错误: %q", got)
	}
	h := m.histograms("step")
	a, b := h[metricKey{"step", `engine="a",`}], h[metricKey{"step", `engine="b",`}]
	if a == nil || b == nil || a.count != 5 || b.count != 4 || *a.sum != .5 || *b.sum != .25 || a.bounds[0] != 1 || b.bounds[0] != 1 || a.cumulative[0] != 3 || b.cumulative[0] != 2 {
		t.Fatalf("不同标签的直方图应分别保存: %+v %+v", a, b)
	}
}

func nativeText(prefix string, n int, legacy bool) string {
	var b strings.Builder
	metric := func(name string, value any) { fmt.Fprintln(&b, prefix+name, value) }
	itl := "inter_token_latency_seconds"
	if strings.HasPrefix(prefix, "vllm") {
		metric("num_requests_running", 3)
		metric("num_requests_waiting", 2)
		metric("gpu_cache_usage_perc", .625)
		if legacy {
			itl = "time_per_output_token_seconds"
		} else {
			metric("kv_cache_usage_perc", .75)
		}
	} else {
		metric(`num_running_reqs{engine="a"}`, 1)
		metric(`num_running_reqs{engine="b"}`, 2)
		metric("num_queue_reqs", 2)
		metric("token_usage", 1.2)
		if !legacy {
			metric(`realtime_tokens_total{mode="decode",model_name="a"}`, 7*n)
			metric(`realtime_tokens_total{model_name="b",mode="decode"}`, 5*n)
			metric(`realtime_tokens_total{mode="prefill_compute"}`, 30*n)
			metric(`realtime_tokens_total{mode="prefill_cache"}`, 100*n)
			metric("generation_tokens_total", 999)
			metric("prompt_tokens_total", 999)
		}
	}
	if legacy || strings.HasPrefix(prefix, "vllm") {
		metric("generation_tokens_total", 12*n)
		metric("prompt_tokens_total", 30*n)
	}
	metric(`time_to_first_token_seconds_bucket{le="0.2"}`, 2*n)
	metric(`time_to_first_token_seconds_bucket{le="0.1"}`, n)
	metric(`time_to_first_token_seconds_bucket{le="+Inf"}`, 2*n)
	metric("time_to_first_token_seconds_sum", float64(n)/4)
	metric("time_to_first_token_seconds_count", 2*n)
	metric(itl+`_bucket{le="0.01"}`, 2*n)
	metric(itl+`_bucket{le="0.05"}`, 4*n)
	metric(itl+`_bucket{le="Inf"}`, 5*n)
	metric(itl+"_count", 5*n)
	metric(itl+"_sum", float64(n)/5)
	return b.String()
}

func metricsTransport(t *testing.T, body *string) transport {
	return func(r *http.Request) *http.Response {
		if r.Method != "GET" || r.URL.Path != "/metrics" {
			t.Errorf("不应请求 %s %s", r.Method, r.URL.Path)
		}
		w := httptest.NewRecorder()
		w.WriteString(*body)
		return w.Result()
	}
}

func nativeTicker(t *testing.T, kind string) func(string, string) InstanceSample {
	inst := testInstance()
	inst.Config.FrameworkVersionID = "version"
	var body string
	c := NewInstanceCollector(InstanceCollectorDeps{Transport: metricsTransport(t, &body), ResolveFramework: func(_ context.Context, version string) (string, error) {
		if version != "version" {
			t.Fatal(version)
		}
		return kind, nil
	}})
	var sec int64
	return func(invocation, text string) InstanceSample {
		t.Helper()
		body = text
		sec += 2
		s, err := c.CollectOnce(t.Context(), inst, systemd.UnitProperties{InvocationID: invocation}, nil, time.Unix(sec, 0))
		check(t, err)
		return s
	}
}

func assertBaseline(t *testing.T, s InstanceSample) {
	t.Helper()
	if s.Missing || s.GenerationThroughput != nil || s.PromptThroughput != nil || s.GenerationSpeed != nil || s.TTFTDelta != nil || s.ITLDelta != nil {
		t.Fatalf("重建基准时不应产出增量: %+v", s)
	}
}

func TestNativeFrameworkSampling(t *testing.T) {
	for _, tc := range []struct {
		kind, prefix string
		legacy       bool
		kv, tokens   float64
	}{
		{"sglang", "sglang:", false, 1, 5}, {"sglang", "sglang_", true, 1, 5},
		{"ktransformers", "sglang_", false, 1, 5}, {"ktransformers", "sglang:", true, 1, 5},
		{"vllm", "vllm:", false, .75, 10}, {"vllm", "vllm_", true, .625, 10},
	} {
		t.Run(tc.kind+"/"+tc.prefix, func(t *testing.T) {
			tick := nativeTicker(t, tc.kind)
			assertBaseline(t, tick("a", nativeText(tc.prefix, 4, tc.legacy)))
			text := nativeText(tc.prefix, 5, tc.legacy)
			s := tick("a", text)
			if s.Missing || *s.Processing != 3 || *s.Queued != 2 || *s.KVRatio != tc.kv || s.GenerationThroughput.PerSecond() != 6 || s.PromptThroughput.PerSecond() != 15 {
				t.Fatal(s)
			}
			if s.GenerationSpeed == nil || *s.GenerationSpeed != (Rate{tc.tokens, 200}) {
				t.Fatal("生成速度错误", s.GenerationSpeed)
			}
			if !reflect.DeepEqual(s.TTFTDelta, &NativeHistogram{[]float64{100, 200}, []int64{1, 1}, 0}) || !reflect.DeepEqual(s.ITLDelta, &NativeHistogram{[]float64{10, 50}, []int64{2, 2}, 1}) {
				t.Fatal(s.TTFTDelta, s.ITLDelta)
			}
			idle := tick("a", text)
			if idle.GenerationThroughput.Delta != 0 || idle.GenerationSpeed != nil || idle.TTFTDelta != nil || idle.ITLDelta != nil {
				t.Fatal(idle)
			}
			if missing := tick("a", tc.prefix+"num_running_reqs 1"); !missing.Missing || missing.Reason == "" {
				t.Fatal(missing)
			}
		})
	}
}

func TestNativeBaselineReset(t *testing.T) {
	for _, tc := range []struct{ name, from, to string }{
		{"invocation", "", ""},
		{"generation", "generation_tokens_total 120", "generation_tokens_total 500"},
		{"prompt", "prompt_tokens_total 300", "prompt_tokens_total 500"},
		{"sum", "inter_token_latency_seconds_sum 2", "inter_token_latency_seconds_sum 20"},
		{"count", "time_to_first_token_seconds_count 20", "time_to_first_token_seconds_count 25"},
		{"bucket", `bucket{le="0.1"} 10`, `bucket{le="0.1"} 12`},
		{"bounds", `le="0.01"`, `le="0.02"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tick := nativeTicker(t, "vllm")
			before := strings.Replace(nativeText("vllm:", 10, false), tc.from, tc.to, 1)
			inv := "a"
			if tc.name == "invocation" {
				inv = "previous"
			}
			if tc.name == "count" {
				before = strings.Replace(before, `le="+Inf"} 20`, `le="+Inf"} 25`, 1)
			}
			assertBaseline(t, tick(inv, before))
			reset := tick("a", nativeText("vllm:", 11, false))
			if tc.name == "invocation" {
				assertBaseline(t, reset)
			} else if reset.Missing || (reset.GenerationThroughput == nil) != (tc.name == "generation") ||
				(reset.PromptThroughput == nil) != (tc.name == "prompt") ||
				(reset.TTFTDelta == nil) != (tc.name == "count" || tc.name == "bucket") ||
				(reset.ITLDelta == nil) != (tc.name == "sum" || tc.name == "bounds") ||
				(reset.GenerationSpeed != nil) != (tc.name == "prompt") {
				t.Fatal("只有回退的序列需要重建基准", reset)
			}
			s := tick("a", nativeText("vllm:", 12, false))
			if s.Missing || s.GenerationThroughput.Delta != 12 || s.PromptThroughput.Delta != 30 || s.GenerationSpeed.PerSecond() != 50 || s.TTFTDelta.total() != 2 || s.ITLDelta.total() != 5 {
				t.Fatal(s)
			}
		})
	}
}

func TestNativeReplicaRatios(t *testing.T) {
	for _, tc := range []struct{ kind, metric string }{
		{"vllm", "vllm:kv_cache_usage_perc"}, {"vllm", "vllm:gpu_cache_usage_perc"},
		{"sglang", "sglang:token_usage"}, {"ktransformers", "sglang:token_usage"},
	} {
		prefix, _, _ := strings.Cut(tc.metric, ":")
		text := fmt.Sprintf("%s:generation_tokens_total 1\n%s{engine=\"a\"} 0.5\n%s{engine=\"b\"} 0.75", prefix, tc.metric, tc.metric)
		s := nativeTicker(t, tc.kind)("a", text)
		if s.Missing || s.KVRatio == nil || *s.KVRatio != .625 {
			t.Fatal(tc, s)
		}
	}
}

func TestNativeReplicaResetsBeforeSumming(t *testing.T) {
	tick := nativeTicker(t, "sglang")
	series := func(labels string, n int) string {
		return fmt.Sprintf(`sglang:generation_tokens_total{%[1]s} %[2]d
sglang:prompt_tokens_total{%[1]s} %[2]d
sglang:inter_token_latency_seconds_bucket{le="0.1",%[1]s} %[2]d
sglang:inter_token_latency_seconds_bucket{%[1]s,le="+Inf"} %[2]d
sglang:inter_token_latency_seconds_sum{%[1]s} %[3]g
sglang:inter_token_latency_seconds_count{%[1]s} %[2]d
`, labels, n, float64(n)/20)
	}
	first := series(`model="x,y",engine="1"`, 100) + series(`model="z",engine="1"`, 80)
	assertBaseline(t, tick("a", first))
	// 两个副本合计仍在增长，按合计差分只会得到 22。
	s := tick("a", series(`engine="1",model="z"`, 200)+series(`engine="1",model="x,y"`, 2))
	if s.Missing || s.GenerationThroughput.Delta != 120 || s.PromptThroughput.Delta != 120 || s.ITLDelta.Counts[0] != 120 || *s.GenerationSpeed != (Rate{120, 6000}) {
		t.Fatal(s)
	}
	s = tick("a", series(`engine="1",model="z"`, 201)+series(`engine="1",model="x,y"`, 4))
	if s.GenerationThroughput.Delta != 3 || s.ITLDelta.Counts[0] != 3 || s.ITLDelta.Inf != 0 {
		t.Fatal("重置后的副本没有恢复差分", s)
	}
}

func TestNativeIndependentRealtimeSources(t *testing.T) {
	for _, kind := range []string{"sglang", "ktransformers"} {
		tick := nativeTicker(t, kind)
		text := func(n int, mode string) string {
			return fmt.Sprintf("sglang:generation_tokens_total %d\nsglang:prompt_tokens_total %d\nsglang:realtime_tokens_total{mode=%q} %d", 10*n, 20*n, mode, 3*n)
		}
		assertBaseline(t, tick("a", text(1, "decode")))
		s := tick("a", text(2, "decode"))
		if s.GenerationThroughput.Delta != 3 || s.PromptThroughput.Delta != 20 {
			t.Fatal(kind, s)
		}
		s = tick("a", text(3, "prefill_cache"))
		if s.GenerationThroughput != nil || s.PromptThroughput.Delta != 20 {
			t.Fatal("生成计数器切换不应打断提示处理吞吐", kind, s)
		}
		s = tick("a", text(4, "prefill_compute"))
		if s.GenerationThroughput.Delta != 10 || s.PromptThroughput != nil {
			t.Fatal("提示处理计数器切换不应打断生成吞吐", kind, s)
		}
		s = tick("a", text(5, "prefill_compute"))
		if s.GenerationThroughput.Delta != 10 || s.PromptThroughput.Delta != 3 {
			t.Fatal(kind, s)
		}
	}
}

func TestVLLMSpeedRequiresTokensAfterFirst(t *testing.T) {
	tick := nativeTicker(t, "vllm")
	text := func(generated, count int, sum float64) string {
		return fmt.Sprintf(`vllm:generation_tokens_total %d
vllm:prompt_tokens_total 30
vllm:time_to_first_token_seconds_count %d
vllm:inter_token_latency_seconds_count %d
vllm:inter_token_latency_seconds_sum %g`, generated, count, count, sum)
	}
	assertBaseline(t, tick("a", text(10, 4, .1)))
	if s := tick("a", text(12, 6, .2)); s.GenerationSpeed != nil || s.GenerationThroughput.Delta != 2 {
		t.Fatal("只有首 token 时不应产生生成速度", s)
	}
	s := tick("a", text(17, 7, .2996))
	if s.GenerationSpeed == nil || *s.GenerationSpeed != (Rate{4, 100}) || s.TTFTDelta != nil || s.ITLDelta != nil {
		t.Fatal("缺少桶值时只应计算生成速度和吞吐", s)
	}
}

func TestNativePortOwnership(t *testing.T) {
	root := t.TempDir()
	inst := testInstance()
	inst.Config.FrameworkVersionID = "version"
	inst.Config.APIKeyFile = put(t, root, "test-input", "synthetic\n")
	p := systemd.UnitProperties{InvocationID: "a", ControlGroup: "/unit"}
	verified, calls := false, 0
	body := nativeText("vllm:", 1, false)
	c := NewInstanceCollector(InstanceCollectorDeps{CgroupRoot: root,
		ResolveFramework: func(context.Context, string) (string, error) { return "vllm", nil },
		CheckPortOwner: func(ctx context.Context, host string, port int, cg string) error {
			if cg != "/unit" {
				return errors.New("mismatch")
			}
			verified = true
			return nil
		},
		Transport: transport(func(r *http.Request) *http.Response {
			calls++
			if !verified || r.Header.Get("Authorization") != "Bearer synthetic" {
				t.Fatal("端口归属校验或鉴权失败")
			}
			return metricsTransport(t, &body)(r)
		}),
	})
	s, err := c.CollectOnce(t.Context(), inst, p, nil, time.Unix(2, 0))
	check(t, err)
	assertBaseline(t, s)
	verified = false
	p.InvocationID, p.ControlGroup = "b", "/other"
	s, err = c.CollectOnce(t.Context(), inst, p, nil, time.Unix(4, 0))
	check(t, err)
	if !s.Missing || calls != 1 || strings.Contains(s.Reason, "synthetic") {
		t.Fatal(s, calls)
	}
}

func TestVLLMKVCacheTokens(t *testing.T) {
	for _, tc := range []struct {
		name, body string
		want       int
	}{
		{"sum", `vllm:cache_config_info{engine="a",kv_cache_size_tokens="1000"} 1` + "\n" + `vllm:cache_config_info{engine="b",kv_cache_size_tokens="2000"} 1`, 3000},
		{"blocks", `vllm:cache_config_info{engine="a",num_gpu_blocks="12",block_size="16"} 1`, 192},
		{"many_missing", `vllm:cache_config_info{engine="a",num_gpu_blocks="12",block_size="16"} 1` + "\n" + `vllm:cache_config_info{engine="b",num_gpu_blocks="12",block_size="16"} 1`, 0},
		{"none", `vllm:cache_config_info{engine="a",kv_cache_size_tokens="None"} 1`, 0},
		{"missing", `vllm:generation_tokens_total 1`, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := vllmKVCacheTokens(parseProm([]byte(tc.body), "vllm"))
			if tc.want == 0 && got != nil || tc.want != 0 && (got == nil || *got != tc.want) {
				t.Fatal(got, tc.want)
			}
		})
	}
}

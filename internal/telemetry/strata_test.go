package telemetry

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/systemd"
)

func TestStrataCollector(t *testing.T) {
	inst := testInstance()
	inst.Config.FrameworkVersionID = "strata"
	p := systemd.UnitProperties{InvocationID: "a"}
	health := `{"status":"ok","loaded":true,"service":"strata"}`
	slots := `[{"id":0,"n_ctx":32768,"is_processing":false,"n_prompt_tokens":246}]`
	work := `{"active":0,"queued":0,"waiting":null,"slots":[]}`
	var counter, finished int
	var single string
	c := NewInstanceCollector(InstanceCollectorDeps{
		ResolveFramework: func(context.Context, string) (string, error) { return framework.FrameworkStrata, nil },
		Transport: transport(func(r *http.Request) *http.Response {
			w := httptest.NewRecorder()
			switch r.URL.RequestURI() {
			case "/health":
				w.WriteString(health)
			case "/slots":
				w.WriteString(slots)
			case "/v1/telemetry":
				fmt.Fprintf(w, `{"rates":{"output_tokens_server_counter":%d},"work":%s}`, counter, work)
			case "/metrics?format=prometheus":
				w.WriteString(single)
				fmt.Fprintf(w, `vllm:prompt_tokens_total %d
vllm:prefix_cache_hits_total %d
vllm:generation_tokens_total %d
strata:totals_decode_seconds_total %d
`, 246*finished, 46*finished, 40*finished, 12*finished)
				for name, n := range map[string]int{"time_to_first_token_seconds": finished, "inter_token_latency_seconds": 39 * finished} {
					fmt.Fprintf(w, "vllm:%s_bucket{model_name=\"qwen3.8-flash-next\",le=\"0.5\"} %d\nvllm:%s_count{model_name=\"qwen3.8-flash-next\"} %d\n", name, n, name, n)
				}
			default:
				t.Fatal(r.URL)
			}
			return w.Result()
		}),
	})
	tick := func(n int) InstanceSample {
		s, err := c.CollectOnce(t.Context(), inst, p, nil, time.Unix(int64(2*n), 0))
		check(t, err)
		return s
	}
	if s := tick(0); s.Missing || s.GenerationThroughput != nil || *s.KVRatio != 246.0/32768 {
		t.Fatal(s)
	}
	slots = `[{"id":0,"n_ctx":1024,"is_processing":true,"n_prompt_tokens":246},{"id":1,"n_ctx":1024,"is_processing":false,"n_prompt_tokens":80}]`
	work = `{"active":1,"queued":2,"waiting":1,"slots":[{"slot":1,"state":"idle"},{"slot":0,"state":"decoding","prompt_tokens":246,"generated":6}]}`
	counter = 6
	if s := tick(1); s.Missing || s.GenerationThroughput.PerSecond() != 3 || s.GenerationSpeed != nil || *s.KVRatio != 332.0/2048 || *s.Processing != 1 || *s.Queued != 3 {
		t.Fatal(s)
	}
	counter, finished = 40, 1
	slots = `[{"id":0,"n_ctx":1024,"is_processing":true,"n_prompt_tokens":12},{"id":1,"n_ctx":1024,"is_processing":false,"n_prompt_tokens":80}]`
	if s := tick(2); s.Missing || s.GenerationThroughput.PerSecond() != 17 || s.PromptThroughput.PerSecond() != 100 || *s.GenerationSpeed != (Rate{40, 12000}) || *s.KVRatio != 92.0/2048 || s.TTFTDelta.Counts[0] != 1 || s.ITLDelta.Counts[0] != 39 {
		t.Fatal(s)
	}
	counter = 0
	for _, n := range []int{3, 4} {
		if s := tick(n); s.Missing || s.GenerationThroughput != nil || s.PromptThroughput != nil || s.GenerationSpeed != nil || s.ITLDelta != nil || s.TTFTDelta != nil {
			t.Fatal(s)
		}
		p.InvocationID, counter, finished = "b", 80, 2
	}
	slots = `[{"id":0,"n_ctx":4096,"is_processing":true,"n_prompt_tokens":10}]`
	work = `{"active":1,"slots":[]}`
	single = "vllm:num_requests_running 1\nvllm:kv_cache_usage_perc 0.2466\n"
	if s := tick(5); s.Missing || s.KVRatio == nil || *s.KVRatio != 0.2466 {
		t.Fatal(s)
	}
	slots = `[{"id":0,"n_ctx":4096,"is_processing":false,"n_prompt_tokens":10}]`
	single = "vllm:num_requests_running 0\nvllm:kv_cache_usage_perc 0\n"
	if s := tick(6); s.Missing || s.KVRatio == nil || *s.KVRatio != 10.0/4096 {
		t.Fatal(s)
	}
	health = `{"loaded":false}`
	if s := tick(7); !s.Missing || s.Reason != "模型未加载" {
		t.Fatal(s)
	}
}

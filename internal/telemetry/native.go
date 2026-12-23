package telemetry

import (
	"cmp"
	"errors"
	"maps"
	"math"
	"slices"
	"strconv"

	"local-llm-monitor/internal/framework"
)

type nativeCounters struct {
	kind              string
	generated, prompt counterSeries
	ttft, itl         histogramSeries
}

// 新出现或回退的序列只重建自己的基准，其他副本仍能计算增量。
func (current counterSeries) rate(prev counterSeries, dt int64) (*Rate, bool) {
	var delta float64
	var matched int
	for key, value := range current {
		if last, ok := prev[key]; ok && value >= last {
			delta += value - last
			matched++
		}
	}
	if matched == 0 || math.IsInf(delta, 0) {
		return nil, false
	}
	return &Rate{delta, dt}, matched == len(current) && matched == len(prev)
}

type histogramDelta struct {
	buckets          *NativeHistogram
	count            int64
	seconds          float64
	complete, hasSum bool
}

func (current histogramSeries) delta(prev histogramSeries) histogramDelta {
	out := histogramDelta{complete: len(current) > 0 && len(current) == len(prev), hasSum: true}
	// 不同桶上界合并时会分配整数余数，按固定顺序合并各副本。
	keys := slices.SortedFunc(maps.Keys(current), func(a, b metricKey) int { return cmp.Compare(a.series, b.series) })
	for _, key := range keys {
		h, last := current[key], prev[key]
		d, reset := h.delta(last)
		if reset {
			out.complete = false
			continue
		}
		out.count += h.count - last.count
		if h.sum != nil && last.sum != nil {
			out.seconds += *h.sum - *last.sum
		} else {
			out.hasSum = false
		}
		if d != nil {
			if out.buckets == nil {
				out.buckets = d
			} else {
				out.buckets = new(MergeNativeHistogram(*out.buckets, *d))
			}
		}
	}
	return out
}

func (st *instanceState) collectNative(body []byte, kind, invocation string, s *InstanceSample) error {
	prefix := "sglang"
	if kind == framework.FrameworkVLLM {
		prefix = "vllm"
	}
	m := parseProm(body, prefix)
	n := &nativeCounters{kind: kind, ttft: m.histograms("time_to_first_token_seconds"), itl: m.histograms("inter_token_latency_seconds")}
	if kind == framework.FrameworkVLLM {
		s.KVCacheTokens = vllmKVCacheTokens(m)
		s.Processing, s.Queued = m.sum("num_requests_running"), m.sum("num_requests_waiting")
		s.KVRatio = m.avg("kv_cache_usage_perc")
		if s.KVRatio == nil {
			s.KVRatio = m.avg("gpu_cache_usage_perc")
		}
		if len(n.itl) == 0 {
			n.itl = m.histograms("time_per_output_token_seconds")
		}
	} else {
		s.Processing, s.Queued = m.sum("num_running_reqs"), m.sum("num_queue_reqs")
		s.KVRatio = m.avg("token_usage")
		n.generated = m.counters("realtime_tokens_total", "decode")
		n.prompt = m.counters("realtime_tokens_total", "prefill_compute")
	}
	if s.KVRatio != nil {
		*s.KVRatio = min(1, max(0, *s.KVRatio))
	}
	if len(n.generated) == 0 {
		n.generated = m.counters("generation_tokens_total", "")
	}
	if len(n.prompt) == 0 {
		n.prompt = m.counters("prompt_tokens_total", "")
	}
	if len(n.generated) == 0 && len(n.prompt) == 0 {
		return errors.New("/metrics 缺少有效的生成和提示处理 token 计数")
	}

	prev, dt := st.native, s.TS-st.ts
	restart := prev == nil || st.baselineInvocation != invocation || prev.kind != kind
	st.prev, st.kv = nil, nil
	st.native, st.ts, st.baselineInvocation = n, s.TS, invocation
	if restart || dt <= 0 {
		return nil
	}
	var complete bool
	s.GenerationThroughput, complete = n.generated.rate(prev.generated, dt)
	s.PromptThroughput, _ = n.prompt.rate(prev.prompt, dt)
	ttft, itl := n.ttft.delta(prev.ttft), n.itl.delta(prev.itl)
	s.TTFTDelta, s.ITLDelta = ttft.buckets, itl.buckets
	if !itl.hasSum || itl.seconds <= 0 {
		return nil
	}
	tokens := float64(itl.count)
	if kind == framework.FrameworkVLLM {
		// vLLM 按解码步计时，三项增量必须覆盖同一轮，首 token 不计入解码步间隔。
		if !complete || !ttft.complete || !itl.complete {
			return nil
		}
		tokens = s.GenerationThroughput.Delta - float64(ttft.count)
	}
	if ms := int64(math.Round(itl.seconds * 1000)); tokens > 0 && ms > 0 {
		s.GenerationSpeed = &Rate{Delta: tokens, DTMs: ms}
	}
	return nil
}

// vllmKVCacheTokens 返回 vLLM 实际分配的缓存池能放多少 token。
func vllmKVCacheTokens(m promMetrics) *int {
	series := m["cache_config_info"]
	label := func(i int, name string) int {
		n, _ := strconv.Atoi(series[i].labels[name])
		return max(0, n)
	}
	var total int
	for i := range series {
		n := label(i, "kv_cache_size_tokens")
		if n == 0 || total > math.MaxInt-n {
			total = 0
			break
		}
		total += n
	}
	// 多个引擎时，块数有的版本写单个引擎的，有的写总和，分不清就不用。
	if total == 0 && len(series) == 1 {
		blocks, size := label(0, "num_gpu_blocks"), label(0, "block_size")
		if size > 0 && blocks <= math.MaxInt/size {
			total = blocks * size
		}
	}
	if total == 0 {
		return nil
	}
	return &total
}

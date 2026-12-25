package telemetry

import (
	"encoding/json"
	"errors"
	"math"
)

type strataCounters struct {
	output, prompt, reused, completed, decode float64
	ttft, itl                                 histogramSeries
}

type strataWork struct {
	Active          *float64
	Queued, Waiting float64
	Slots           []struct {
		Slot      *int
		State     string
		Prompt    *int `json:"prompt_tokens"`
		Generated *int
	}
}

type strataSlot struct {
	ID         *int
	Capacity   int  `json:"n_ctx"`
	Prompt     int  `json:"n_prompt_tokens"`
	Processing bool `json:"is_processing"`
}

// 两次读取之间可能换了请求。槽号、忙闲或提示长度对不上时，只计 /slots 报告的占用。
func (w strataWork) generated(slots []strataSlot) int {
	if len(w.Slots) != len(slots) {
		return 0
	}
	byID := make(map[int]strataSlot, len(slots))
	for _, slot := range slots {
		if slot.ID == nil {
			return 0
		}
		byID[*slot.ID] = slot
	}
	var total int
	for _, live := range w.Slots {
		if live.Slot == nil {
			return 0
		}
		slot, ok := byID[*live.Slot]
		if !ok || live.State == "" || slot.Processing != (live.State != "idle") {
			return 0
		}
		delete(byID, *live.Slot)
		if slot.Processing {
			if live.Prompt == nil || *live.Prompt != slot.Prompt || live.Generated == nil {
				return 0
			}
			total += *live.Generated
		}
	}
	return total
}

func (st *instanceState) collectStrata(get func(string) ([]byte, error), invocation string, s *InstanceSample) error {
	read := func(path string, dst any) error {
		body, err := get(path)
		if err != nil {
			return err
		}
		if json.Unmarshal(body, dst) != nil {
			return errors.New("无法解析 " + path)
		}
		return nil
	}
	var health struct{ Loaded *bool }
	if err := read("/health", &health); err != nil {
		return err
	}
	if health.Loaded == nil {
		return errors.New("/health 缺少模型加载状态")
	}
	if !*health.Loaded {
		st.strata = nil
		return errors.New("模型未加载")
	}
	var snapshot struct {
		Rates struct {
			Output *float64 `json:"output_tokens_server_counter"`
		}
		Work strataWork
	}
	if err := read("/v1/telemetry", &snapshot); err != nil {
		return err
	}
	if snapshot.Rates.Output == nil {
		return errors.New("/v1/telemetry 缺少生成 token 计数")
	}
	var slots []strataSlot
	if err := read("/slots", &slots); err != nil {
		return err
	}
	var used, capacity int
	var processing float64
	for _, slot := range slots {
		capacity += slot.Capacity
		used += slot.Prompt
		if slot.Processing {
			processing++
		}
	}
	w := snapshot.Work
	if capacity > 0 {
		used += w.generated(slots)
		s.KVRatio = new(min(1.0, max(0.0, float64(used)/float64(capacity))))
	}
	s.Processing, s.Queued = w.Active, new(w.Queued+w.Waiting)
	if s.Processing == nil {
		s.Processing = &processing
	}
	body, err := get("/metrics?format=prometheus")
	if err != nil {
		return err
	}
	m := parseProm(body, "")
	// 单请求没有遥测槽列表。控制包在同一次采样中把提示和生成量相加，空闲时该比例为零。
	if len(slots) == 1 && len(w.Slots) == 0 {
		if running := m.sum("vllm:num_requests_running"); running != nil && *running > 0 {
			s.KVRatio = m.sum("vllm:kv_cache_usage_perc")
		}
	}
	prompt, reused := m.sum("vllm:prompt_tokens_total"), m.sum("vllm:prefix_cache_hits_total")
	completed, decode := m.sum("vllm:generation_tokens_total"), m.sum("strata:totals_decode_seconds_total")
	if prompt == nil || reused == nil || completed == nil || decode == nil {
		return errors.New("/metrics 缺少 Strata 的提示、缓存命中、生成计数或解码时间")
	}
	// 只有合计计数包含在途请求。生成速度的分子和分母都要取已完成请求。
	n := &strataCounters{output: *snapshot.Rates.Output, prompt: *prompt - *reused, reused: *reused,
		completed: *completed, decode: *decode, ttft: m.histograms("vllm:time_to_first_token_seconds"),
		itl: m.histograms("vllm:inter_token_latency_seconds")}
	prev, dt := st.strata, s.TS-st.ts
	reset := prev == nil || st.baselineInvocation != invocation || n.output < prev.output || n.prompt < prev.prompt ||
		n.reused < prev.reused || n.completed < prev.completed || n.decode < prev.decode
	st.prev, st.native, st.kv = nil, nil, nil
	st.strata, st.ts, st.baselineInvocation = n, s.TS, invocation
	if reset || dt <= 0 {
		return nil
	}
	s.GenerationThroughput = &Rate{n.output - prev.output, dt}
	s.PromptThroughput = &Rate{n.prompt - prev.prompt, dt}
	if ms := int64(math.Round(1000 * (n.decode - prev.decode))); ms > 0 && n.completed > prev.completed {
		s.GenerationSpeed = &Rate{n.completed - prev.completed, ms}
	}
	s.TTFTDelta, s.ITLDelta = n.ttft.delta(prev.ttft).buckets, n.itl.delta(prev.itl).buckets
	s.ttftNoQueue = true // Strata 拿到引擎后才开始计时。
	return nil
}

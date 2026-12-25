package recommend

import (
	"cmp"
	"math"
	"slices"
	"strconv"
	"strings"

	"local-llm-monitor/internal/modelmeta"
	"local-llm-monitor/internal/unitgen"
)

type measurement struct {
	RecommendationTier
	minRatio, maxRatio float64
	allWeightsOnGPU    bool
}

func (r *measurement) reject(reason string) { r.Fit = false; r.Warnings = append(r.Warnings, reason) }

func (r *measurement) rejectIncomplete(reason string) {
	r.BudgetIncomplete = true
	r.Confidence = modelmeta.ConfidenceLow
	r.reject(reason)
}

func (e *engine) contextFlags() (string, string) {
	switch e.fw {
	case llama:
		return "--ctx-size", "--parallel"
	case strata:
		return e.strataModel.ContextFlag(), "--parallel"
	case vllm:
		return "--max-model-len", "--max-num-seqs"
	default:
		return "--context-length", "--max-running-requests"
	}
}
func (e *engine) ratioFlag() string {
	if e.fw == vllm {
		return "--gpu-memory-utilization"
	}
	return "--mem-fraction-static"
}

func kvBits(dtype string) float64 {
	switch strings.ToLower(dtype) {
	case "f32", "float32":
		return 32
	case "q8_0":
		return 8.5
	case "q4_0", "iq4_nl":
		return 4.5
	case "q4_1":
		return 5
	case "q5_0":
		return 5.5
	case "q5_1":
		return 6
	case "fp8", "fp8_e4m3", "fp8_e5m2", "f8_e4m3":
		return 8
	default:
		return 16
	}
}

func (e *engine) kv(r *measurement, p params) uint64 {
	ctxFlag, parallel := e.contextFlags()
	limit := cmp.Or(e.model.MaxContextLength, 131072)
	r.Concurrency = max(1, p.integer(parallel, 1))
	r.ContextLength = p.integer(ctxFlag, limit)
	if r.ContextLength <= 0 {
		r.ContextLength = limit
	}
	k, v := cmp.Or(p["--kv-cache-dtype"], "auto"), cmp.Or(p["--kv-cache-dtype"], "auto")
	total := r.ContextLength
	if e.fw == llama {
		r.ContextLength = int(ceilDiv(uint64(r.ContextLength), uint64(r.Concurrency)))
		k, v = cmp.Or(p["--cache-type-k"], "f16"), cmp.Or(p["--cache-type-v"], "f16")
	}
	r.KVDType = k
	if k != v {
		r.KVDType += "/" + v
	}
	if e.model.MaxContextLength > 0 && r.ContextLength > limit {
		r.reject("单请求上下文超过模型上限。")
	}
	perRequest, extra := r.ContextLength, 0
	if e.fw == llama {
		align256 := func(n int) int { return (n + 255) / 256 * 256 }
		perRequest = align256(int(ceilDiv(uint64(align256(total)), uint64(r.Concurrency))))
	}
	if n := p.integer("--max-total-tokens", 0); n > 0 {
		perRequest, extra = n/r.Concurrency, n%r.Concurrency
		if n < r.ContextLength {
			r.reject("KV 缓存池不能容纳一个完整上下文。")
		}
	}
	swaFull := e.fw == llama && p.enabled("--swa-full")
	regular := e.model.EstimateKVBytesWithSWA(perRequest, r.Concurrency-extra, kvBits(k), kvBits(v), swaFull)
	remainder := e.model.EstimateKVBytesWithSWA(perRequest+1, extra, kvBits(k), kvBits(v), swaFull)
	if regular > math.MaxInt64 || remainder > math.MaxInt64-regular {
		r.reject("目标 KV 缓存超出可估算范围。")
		return math.MaxInt64
	}
	return regular + remainder
}

func (e *engine) overhead(r *measurement, p params, n int) uint64 {
	u := &r.Usage
	perGPU := uint64(5*GiB) + uint64(r.Concurrency-1)*64*MiB
	u.RAMOverheadBytes = GiB
	if e.fw == llama {
		perGPU = 512 * MiB
		u.RAMOverheadBytes = 512 * MiB
	} else if p.enabled("--disable-cuda-graph") || p.enabled("--enforce-eager") {
		perGPU = 3*GiB + uint64(r.Concurrency-1)*32*MiB
	}
	u.VRAMOverheadBytes = perGPU * uint64(n)
	vision := e.model.VisionBytes
	if e.fw == llama {
		vision += e.model.CompanionNonExpertBytes
	}
	var buffer uint64
	if e.model.HasVision || vision > 0 {
		buffer = max(256*MiB, ceilDiv(vision, 10))
		u.VRAMOverheadBytes += buffer
	}
	cal := e.cal.lookup(p, n)
	r.CalibrationSamples = cal.samples
	r.CalibrationApplied = cal.samples >= 3
	r.CalibrationDeltaVRAMBytes = limited(cal.vram, u.VRAMOverheadBytes)
	r.CalibrationDeltaRAMBytes = limited(cal.ram, u.RAMOverheadBytes)
	u.VRAMOverheadBytes = uint64(int64(u.VRAMOverheadBytes) + r.CalibrationDeltaVRAMBytes)
	u.RAMOverheadBytes = uint64(int64(u.RAMOverheadBytes) + r.CalibrationDeltaRAMBytes)
	u.RAMMarginBytes = e.ramMargin
	if e.fw == llama {
		return min(buffer, u.VRAMOverheadBytes)
	}
	return 0
}

func (e *engine) expertPool() uint64 {
	return e.model.EffectiveRoutedExpertBytes(e.fw == kt)
}

func (e *engine) weights(r *measurement, cards []gpu, p params) {
	u, m := &r.Usage, e.model
	u.VRAMWeightsBytes = m.TotalWeightBytes
	switch e.fw {
	case llama:
		llamaWeights(r, m, p)
	case vllm:
		if gb := p.number("--cpu-offload-gb"); gb > 0 {
			u.RAMWeightsBytes = uint64(min(float64(m.TotalWeightBytes), gb*GiB*float64(len(cards))))
			u.VRAMWeightsBytes -= u.RAMWeightsBytes
		}
	case kt, sglang:
		if m.KV.Kind == modelmeta.AttentionHybridLinear {
			r.Warnings = append(r.Warnings, "混合状态池已单独计入每请求固定状态和分页填充，静态比例按保守值设置，请用空载实测复核。")
		}
		if e.fw == sglang && !p.enabled("--enable-paged-experts") {
			return
		}
		pool := e.expertPool()
		if m.ExpertCount <= 0 || !m.IsMoE || pool == 0 {
			r.reject("缺少路由专家张量或专家数量，无法估算专家分配。")
			return
		}
		resident := p.integer("--kt-num-gpu-experts", m.ExpertCount)
		if e.fw == sglang {
			resident = p.integer("--paged-experts-num-resident", m.ExpertCount)
			if !e.canPage(cards) || resident < m.ExpertsUsed || p.integer("--dp-size", 1) != 1 || p.number("--paged-experts-host-memory-gb")*GiB < float64(m.RoutedExpertBytes) {
				r.reject("分页专家要求兼容量化、单卡、常驻槽位不低于每步激活数，并锁页容纳全部路由专家。")
			}
			u.RAMPinnedBytes = m.RoutedExpertBytes
		} else {
			if len(cards) != 1 || !cards[0].ktOK() {
				r.reject("KTransformers 需要一张算力 8.0 及以上的 NVIDIA 显卡。")
			}
			if e.ktIssue != "" || p["--kt-method"] != e.ktCompute {
				r.reject("无法按指定的 --kt-method 加载专家权重，未计入卸载收益。")
				return
			}
		}
		if resident < 0 || resident > m.ExpertCount {
			r.reject("每层常驻专家数超出模型范围。")
		}
		gpuBytes := portion(pool, max(0, min(resident, m.ExpertCount)), m.ExpertCount)
		if e.fw == kt {
			u.VRAMWeightsBytes = m.NonExpertBytes + m.VisionBytes + m.CompanionNonExpertBytes + gpuBytes
			u.RAMPinnedBytes = pool - gpuBytes
		} else {
			u.VRAMWeightsBytes -= pool - gpuBytes
		}
	}
}

func portion(total uint64, n, count int) uint64 {
	if n == count {
		return total
	}
	return uint64(math.Ceil(float64(total) * float64(n) / float64(count)))
}

func splitShares(text string, n int) ([]float64, bool) {
	out := make([]float64, n)
	if text == "" {
		for i := range out {
			out[i] = 1 / float64(n)
		}
		return out, true
	}
	fields := strings.Split(strings.ReplaceAll(text, "/", ","), ",")
	if len(fields) != n {
		return nil, false
	}
	var sum float64
	for i, s := range fields {
		x, err := strconv.ParseFloat(s, 64)
		if err != nil || x < 0 || math.IsNaN(x) || math.IsInf(x, 0) {
			return nil, false
		}
		out[i] = x
		sum += x
	}
	if sum == 0 || math.IsInf(sum, 0) {
		return nil, false
	}
	for i := range out {
		out[i] /= sum
	}
	return out, true
}

// 推荐、微调与模拟停服都用同一份参数计算，不把未获支持的省显存选项计入预算。
func (e *engine) measure(cards []gpu, p params) measurement {
	r := measurement{RecommendationTier: RecommendationTier{
		Available: true, Fit: true, BudgetIncomplete: e.budgetIncomplete, Confidence: e.model.Confidence, Source: "estimator",
	}, maxRatio: 1}
	visible := cards
	projectionGPU := 0
	split := p["--tensor-split"]
	if e.fw == llama {
		if p.enabled("--spec-draft-model") || p.enabled("--spec-draft-hf") {
			r.rejectIncomplete("当前估算未计入推测解码草稿模型的显存与内存占用，请人工核对。")
		}
		if p.enabled("--lora") || p.enabled("--lora-scaled") || p.enabled("--control-vector") || p.enabled("--control-vector-scaled") {
			r.rejectIncomplete("当前估算未计入 LoRA 适配器或控制向量的额外显存与内存占用，请人工核对。")
		}
		if device, ok := p["--device"]; ok {
			cards = llamaDevices(visible, device)
		}
		if len(cards) == 0 {
			r.rejectIncomplete("--device 包含 none、重复或无法识别的显卡，无法确认可放下。")
			cards = []gpu{{}}
		}
		mainGPU := 0
		if p.enabled("--main-gpu") {
			mainGPU = p.integer("--main-gpu", -1)
			if mainGPU < 0 || mainGPU >= len(cards) {
				r.rejectIncomplete("--main-gpu 超出可见显卡范围。")
				mainGPU = 0
			}
		}
		switch p["--split-mode"] {
		case "none":
			cards = cards[mainGPU : mainGPU+1]
			mainGPU, split = 0, ""
		case "", "layer":
		default:
			r.rejectIncomplete("当前 --split-mode 不能按层分摊估算，请人工核对。")
		}
		projectionGPU = mainGPU
	}
	u := &r.Usage
	u.VRAMKVBytes = e.kv(&r, p)
	if dtype := p["--kv-cache-dtype"]; strings.HasPrefix(strings.ToLower(dtype), "fp8") {
		if _, ok := e.kvQuantValue(cards); !ok || !e.supportsValue("--kv-cache-dtype", dtype) {
			r.reject("当前框架版本或显卡不支持指定的 FP8 KV 缓存。")
		}
	}
	e.weights(&r, cards, p)
	if p.integer("--dp-size", 1) > 1 || p.integer("--data-parallel-size", 1) > 1 {
		r.BudgetIncomplete = true
		r.reject("数据并行会加载多个模型副本，请逐份核对资源。")
	}
	if e.fw != llama && len(cards) > 1 && (!e.divisible(len(cards)) || slices.ContainsFunc(cards, func(g gpu) bool { return !sameType(cards[0], g) })) {
		r.reject("张量并行要求同型号、同容量的显卡，且注意力头数能被卡数整除。")
	}
	shares, ok := splitShares(split, len(cards))
	if !ok {
		r.BudgetIncomplete = true
		r.reject("显卡分配比例与所选显卡不符。")
		shares, _ = splitShares("", len(cards))
	}
	projection := uint64(0)
	if e.fw == llama {
		projection = min(e.model.CompanionNonExpertBytes, u.VRAMWeightsBytes)
		if p.enabled("--mmproj-device") {
			target := llamaDevices(visible, p["--mmproj-device"])
			if len(target) != 1 || target[0].StableID == "" {
				r.rejectIncomplete("无法将 --mmproj-device 指定的视觉投影设备精确对应到一张本机可见显卡，请人工核对。")
			} else if i := slices.Index(cards, target[0]); projection > 0 && i >= 0 {
				projectionGPU = i
			} else if projection > 0 {
				// 独立投影卡不分摊主权重和 KV 缓存。
				projectionGPU = len(cards)
				cards = append(slices.Clip(cards), target[0])
				shares = append(shares, 0)
			}
		}
		// 张量规则的格式已在 overrideBytes 中检查，选好投影卡后才能核对定向显卡。
		for item := range strings.SplitSeq(p["--override-tensor"], ",") {
			_, buffer, _ := strings.Cut(item, "=")
			if buffer == "" || buffer == "CPU" || buffer == "CUDA_Host" {
				continue
			}
			target := llamaDevices(visible, buffer)
			if !r.allWeightsOnGPU || len(cards) != 1 || len(target) != 1 || target[0].StableID == "" || target[0] != cards[0] {
				r.rejectIncomplete("当前估算无法精确计算 --override-tensor 定向到具体显卡后的逐卡显存分布，请人工核对。")
				break
			}
		}
	}
	projectionBuffer := e.overhead(&r, p, len(cards))
	if e.fw != llama && e.fw != vllm {
		r.maxRatio = 0.95
	}
	baseKV := u.VRAMKVBytes
	replicateKV := e.fw == vllm && e.model.KV.Kind == modelmeta.AttentionMLA && len(cards) > 1
	fixedKV := e.fw == vllm && p.enabled("--kv-cache-memory-bytes")
	if fixedKV {
		needed := baseKV
		if !replicateKV {
			needed = ceilDiv(needed, uint64(len(cards)))
		}
		baseKV = uint64(p.integer("--kv-cache-memory-bytes", 0))
		if baseKV < needed {
			r.reject("每张显卡的 KV 缓存放不下目标上下文和并发请求，请增大 --kv-cache-memory-bytes 或调小上下文长度和并发数。")
		}
		replicateKV = true
	}
	if replicateKV {
		if baseKV > math.MaxInt64/uint64(len(cards)) {
			r.reject("多卡 KV 缓存超出可估算范围。")
			return r
		}
		u.VRAMKVBytes = baseKV * uint64(len(cards))
	}
	commonOverhead := ceilDiv(u.VRAMOverheadBytes-projectionBuffer, uint64(len(cards)))
	for i, g := range cards {
		if g.StableID != "" {
			r.SelectedGPUIDs = append(r.SelectedGPUIDs, g.StableID)
		}
		card := g.PerGPUAllocation
		margin := g.margin()
		u.VRAMMarginBytes += margin
		overhead := commonOverhead
		cardKV := baseKV
		if !replicateKV {
			cardKV = uint64(math.Ceil(float64(baseKV) * shares[i]))
		}
		pool := uint64(math.Ceil(float64(u.VRAMWeightsBytes-projection)*shares[i])) + cardKV
		if i == projectionGPU {
			pool += projection
			overhead += projectionBuffer
		}
		need := pool + overhead
		if e.fw == vllm && !fixedKV {
			total := float64(max(1, g.TotalVRAMBytes))
			r.minRatio = max(r.minRatio, float64(need)/total)
			r.maxRatio = min(r.maxRatio, float64(g.usable())/total)
			if requested := uint64(math.Floor(total * p.number(e.ratioFlag()))); requested > need {
				// vLLM 把额外的预算分配给 KV 缓存。
				u.VRAMKVBytes += requested - need
				need = requested
			}
		} else if e.fw != llama && e.fw != vllm {
			free := float64(max(1, g.FreeVRAMBytes))
			r.minRatio = max(r.minRatio, float64(pool)/free)
			r.maxRatio = min(r.maxRatio, float64(sub(g.usable(), overhead))/free)
			if !p.enabled("--max-total-tokens") {
				// 并发启动时，框架可能在其他生产实例占用显存前探测空闲量并分配静态池。
				rawFree := max(g.FreeVRAMBytes, e.concurrentFree[g.StableID])
				extra := sub(uint64(float64(rawFree)*p.number(e.ratioFlag())), pool)
				u.VRAMKVBytes += extra
				need += extra
			}
		}
		card.NeededVRAMBytes = need + margin
		card.DeficitBytes = sub(card.NeededVRAMBytes, g.FreeVRAMBytes)
		if card.DeficitBytes > 0 {
			r.Fit = false
		}
		if g.StableID != "" {
			r.PerGPU = append(r.PerGPU, card)
		}
	}
	// 前端会汇总 per_gpu 作为提交前复检基准，未选卡也要返回空闲读数。
	for _, g := range e.cards {
		if !slices.Contains(r.SelectedGPUIDs, g.StableID) {
			r.PerGPU = append(r.PerGPU, g.PerGPUAllocation)
		}
	}
	if len(cards) > 1 || len(e.cards) > 1 || cards[0].Index != 0 {
		r.Env = []unitgen.EnvPair{{Key: visibleDevices, Value: devices(cards)}}
	}
	if e.fw != llama && !fixedKV && p.enabled(e.ratioFlag()) {
		x := p.number(e.ratioFlag())
		if x < r.minRatio {
			r.reject("显存比例不足以容纳权重和目标 KV 缓存。")
		}
		if x > r.maxRatio {
			r.reject("显存比例超出当前安全空闲上限。")
		}
	}
	u.VRAMTotalBytes = u.VRAMMarginBytes + u.VRAMOverheadBytes + u.VRAMKVBytes + u.VRAMWeightsBytes
	u.RAMTotalBytes = u.RAMMarginBytes + u.RAMOverheadBytes + u.RAMKVBytes + u.RAMWeightsBytes + u.RAMPinnedBytes
	if u.RAMTotalBytes > e.ram {
		r.reject("系统可用内存不足，锁页内存不能换出，估算不计交换空间。")
	}
	return r
}

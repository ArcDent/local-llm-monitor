package recommend

import (
	"cmp"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/modelmeta"
)

func (e *engine) search(id TierID) RecommendationTier {
	maxCtx := cmp.Or(e.model.MaxContextLength, 131072)
	base := min(4096, maxCtx)
	switch id {
	case TierSpeed:
		return e.choose(min(8192, maxCtx), 1, false)
	case TierConcurrent:
		for n := 16; n >= 2; n /= 2 {
			t := e.choose(base, n, false)
			if t.Fit || n == 2 {
				return t
			}
		}
	}
	best := e.choose(base, 1, true)
	if !best.Fit {
		return best
	}
	lo, hi := base, maxCtx
	for lo < hi {
		mid := lo + (hi-lo+1)/2
		t := e.choose(mid, 1, true)
		if t.Fit {
			lo = mid
			best = t
		} else {
			hi = mid - 1
		}
	}
	return best
}

func (e *engine) kvQuantValue(cards []gpu) (string, bool) {
	if e.fw == llama {
		if e.supportsValue("--cache-type-k", "q8_0") && e.supportsValue("--cache-type-v", "q8_0") {
			return "q8_0", true
		}
		return "", false
	}
	if slices.ContainsFunc(cards, func(c gpu) bool { return !strings.EqualFold(c.vendor, "NVIDIA") || c.compute < 8.9 }) {
		return "", false
	}
	values := []string{"fp8_e4m3", "fp8_e5m2"}
	if e.fw == vllm {
		values = []string{"fp8", "fp8_e4m3"}
	}
	for _, value := range values {
		if e.supportsValue("--kv-cache-dtype", value) {
			return value, true
		}
	}
	return "", false
}

func (e *engine) canPage(cards []gpu) bool {
	m := e.model
	if !m.IsMoE || m.ExpertsUsed <= 0 || m.ExpertCount < m.ExpertsUsed || m.RoutedExpertBytes == 0 || len(cards) != 1 || !e.has("--enable-paged-experts", "--paged-experts-host-memory-gb", "--paged-experts-num-resident") || sub(e.ram, e.ramMargin) < m.RoutedExpertBytes {
		return false
	}
	scheme, _, _ := strings.Cut(m.QuantScheme, ";")
	switch strings.ToUpper(m.Quantization) {
	case "BF16", "FP16", "F16":
		return true
	case "FP8", "FP8_E4M3", "F8_E4M3":
		return len(m.QuantBlockSize) == 2 && m.QuantBlockSize[0] > 0 && m.QuantBlockSize[1] > 0 && !strings.Contains(m.QuantScheme, "fmt=e5m2")
	case "GPTQ_INT4":
		return scheme == "gptq"
	case "AWQ_INT4":
		return scheme == "awq"
	case "INT4":
		return scheme == "gptq" || scheme == "awq"
	}
	return false
}

func (e *engine) resolveKTMethod() (string, string) {
	method := ""
	if len(e.model.CompanionPaths) > 1 {
		return "", "KTransformers 最多允许一条配套权重路径"
	}
	if paths := e.model.CompanionPaths; len(paths) > 0 && !sameFilePath(paths[0], e.model.ModelPath) {
		entries, err := os.ReadDir(paths[0])
		if err != nil {
			if strings.EqualFold(filepath.Ext(paths[0]), ".gguf") {
				return "", "KTransformers 的 LLAMAFILE 计算方法需要包含 .gguf 文件的目录，请选择该文件所在目录"
			}
			return "", "无法读取 KTransformers 配套权重目录。"
		}
		var hf, config, gguf bool
		for _, entry := range entries {
			if !entry.Type().IsRegular() {
				continue
			}
			if entry.Name() == "config.json" {
				config = true
			}
			switch strings.ToLower(filepath.Ext(entry.Name())) {
			case ".safetensors":
				hf = true
			case ".gguf":
				gguf = true
			}
		}
		if gguf && !hf {
			if e.model.CompanionExpertBytes == 0 {
				return "", "指定的配套权重目录未解析出路由专家张量，无法用于 LLAMAFILE 卸载"
			}
			method = "LLAMAFILE"
		} else if !hf && !config {
			return "", "KTransformers 需要包含 .gguf 文件的配套权重目录或 Hugging Face 目录。"
		}
	}
	if method == "" {
		method = e.nativeKTMethod()
		if !framework.IsNativeKTMethod(method) {
			return "", "当前 CPU、双包版本或量化格式不支持原生计算方法，请提供 GGUF 配套权重目录。"
		}
	}
	if !e.supportsValue("--kt-method", method) {
		if framework.IsNativeKTMethod(method) {
			return "", "当前框架版本不支持原生计算方法 " + method + "，请提供 GGUF 配套权重目录。"
		}
		return "", "当前框架版本不支持与配套权重匹配的 CPU 计算方法 " + method + "。"
	}
	return method, ""
}

func (e *engine) nativeKTMethod() string {
	q := strings.ToUpper(e.model.Quantization)
	if e.cpu.AMX {
		switch q {
		case "GPTQ_INT4", "INT4", "AWQ_INT4", "AMXINT4":
			if e.supportsValue("--kt-method", "AMXINT4") {
				return "AMXINT4"
			}
		case "INT8", "AMXINT8":
			return "AMXINT8"
		}
	}
	if !e.cpu.AMX && !e.cpu.AVX512 {
		for _, name := range []string{"kt-kernel", "sglang-kt"} {
			var major, minor, patch int
			if n, _ := fmt.Sscanf(strings.TrimPrefix(e.version.Components[name], "v"), "%d.%d.%d", &major, &minor, &patch); n != 3 || major == 0 && (minor < 5 || minor == 5 && patch < 3) {
				return ""
			}
		}
	}
	switch q {
	case "FP8_E4M3", "F8_E4M3":
		return "FP8"
	case "FP8", "BF16", "GPTQ_INT4":
		return q
	}
	return ""
}

func (e *engine) defaults(cards []gpu, ctx, concurrency int, quantize bool) params {
	p := params{}
	dtype, canQuantize := e.kvQuantValue(cards)
	ctxFlag, nFlag := e.contextFlags()
	p.set(nFlag, concurrency)
	if e.fw == llama {
		p.set(ctxFlag, ctx*concurrency)
		p.set("--n-gpu-layers", max(1, e.model.LayerCount+1))
		if e.supportsValue("--fit", "off") {
			p["--fit"] = "off"
		}
		if quantize && canQuantize {
			p["--cache-type-k"], p["--cache-type-v"] = dtype, dtype
		}
		if len(cards) > 1 {
			var splits []string
			for i, c := range cards {
				room := sub(c.usable(), 512*MiB)
				if i == 0 {
					room = sub(room, e.model.CompanionNonExpertBytes)
				}
				splits = append(splits, strconv.FormatUint(max(1, room/MiB), 10))
			}
			p["--tensor-split"] = strings.Join(splits, ",")
		}
		return p
	}
	p.set(ctxFlag, ctx)
	if e.fw != vllm {
		p.set("--max-total-tokens", ctx*concurrency)
	}
	if len(cards) > 1 {
		p.set(e.tpFlag(), len(cards))
	}
	if quantize && canQuantize {
		p["--kv-cache-dtype"] = dtype
	}
	if e.fw == kt {
		if e.ktCompute != "" {
			p["--kt-method"] = e.ktCompute
		}
		threads := max(1, e.cpu.PhysicalCores-1)
		if e.cpu.PCores > 0 && e.cpu.ECores > 0 {
			threads = e.cpu.PCores
		}
		if e.has("--kt-cpuinfer") {
			p.set("--kt-cpuinfer", threads)
		}
		if e.has("--kt-threadpool-count") {
			p.set("--kt-threadpool-count", max(1, e.cpu.NUMANodes))
		}
	}
	return p
}

func (e *engine) choose(ctx, n int, long bool) RecommendationTier {
	groups := e.groups()
	var best RecommendationTier
	bestGap := uint64(math.MaxUint64)
	// 先尝试权重全放显卡，跨卡仍放不下才卸载。长上下文优先卸载专家，再量化 KV。
	for _, quant := range []bool{false, true} {
		if quant && !long {
			break
		}
		for _, offload := range []bool{false, true} {
			if offload && e.fw != llama && e.fw != sglang {
				continue
			}
			for _, cards := range groups {
				_, canQuantize := e.kvQuantValue(cards)
				if quant && !canQuantize {
					continue
				}
				if offload && e.fw == sglang && !e.canPage(cards) {
					continue
				}
				if offload && e.fw == llama && e.model.IsMoE && !e.has("--n-cpu-moe") {
					continue
				}
				if long && offload && e.fw == llama && !e.model.IsMoE && !quant && canQuantize {
					// 稠密模型没有独立专家可卸载，先试量化 KV，避免提前把整层搬到内存。
					continue
				}
				p := e.defaults(cards, ctx, n, quant)
				if e.fw == kt || e.fw == sglang && offload {
					e.experts(cards, p)
				}
				if e.fw == llama && offload {
					e.llamaOffload(cards, p)
				}
				r := e.measure(cards, p)
				if e.fw != llama {
					e.setRatio(&r, p)
					if e.fw == vllm && p.number(e.ratioFlag()) > r.minRatio {
						r = e.measure(cards, p)
					}
				}
				gap := sub(r.Usage.RAMTotalBytes, e.ram)
				for _, g := range r.PerGPU {
					gap += g.DeficitBytes
				}
				if r.Fit || gap < bestGap || best.Source == "" {
					bestGap = gap
					r.Args = e.args(p)
					best = r.RecommendationTier
					if r.Fit {
						return best
					}
				}
			}
		}
	}
	return best
}

func (e *engine) experts(cards []gpu, p params) {
	m := e.model
	pool := e.expertPool()
	if m.ExpertCount <= 0 || pool == 0 || e.ktIssue != "" {
		return
	}
	flag := "--kt-num-gpu-experts"
	if e.fw == kt && e.ram == 0 {
		p.set(flag, m.ExpertCount)
		return
	}
	if e.fw == sglang {
		flag = "--paged-experts-num-resident"
		p["--enable-paged-experts"] = ""
		p["--paged-experts-host-memory-gb"] = strconv.FormatUint(ceilDiv(m.RoutedExpertBytes, GiB), 10)
	}
	p.set(flag, 0)
	base := e.measure(cards, p).Usage.VRAMTotalBytes
	room := sub(cards[0].FreeVRAMBytes, base)
	resident := sort.Search(m.ExpertCount+1, func(n int) bool { return portion(pool, n, m.ExpertCount) > room }) - 1
	if e.fw == sglang {
		resident = max(resident, m.ExpertsUsed)
	}
	p.set(flag, resident)
}

func (e *engine) setRatio(r *measurement, p params) {
	minimum := 0.05
	x := r.minRatio
	if e.fw != vllm {
		minimum = 0.1
		if e.model.KV.Kind == modelmeta.AttentionHybridLinear {
			// 混合状态池按安全上限留出额外管理空间，不由普通 KV 池大小反推。
			x = min(0.8, r.maxRatio)
			if x < r.minRatio {
				x = r.maxRatio
			}
		}
	}
	if r.maxRatio < 0.05 {
		r.Available, r.Fit = false, false
		r.UnavailableReason = "当前空闲显存不足以设置安全的显存比例。"
		return
	}
	if r.minRatio > r.maxRatio {
		r.reject("安全显存比例不足以容纳目标权重和 KV 缓存。")
	}
	x = min(r.maxRatio, max(minimum, x))
	p[e.ratioFlag()] = strconv.FormatFloat(x, 'f', -1, 64)
}

func (e *engine) llamaOffload(cards []gpu, p params) {
	m := e.model
	if m.LayerCount <= 0 || cards[0].StableID == "" {
		return
	}
	fitsGPU := func() bool {
		r := e.measure(cards, p)
		return !slices.ContainsFunc(r.PerGPU, func(g PerGPUAllocation) bool { return g.DeficitBytes > 0 })
	}
	if !m.IsMoE {
		firstTooLarge := sort.Search(m.LayerCount+1, func(n int) bool { p.set("--n-gpu-layers", n); return !fitsGPU() })
		p.set("--n-gpu-layers", max(0, firstTooLarge-1))
		return
	}
	n := sort.Search(m.LayerCount, func(i int) bool { p.set("--n-cpu-moe", i+1); return fitsGPU() })
	p.set("--n-cpu-moe", min(n+1, m.LayerCount))
	if n == m.LayerCount || !e.has("--moe-cache-mib") {
		return
	}
	r := e.measure(cards, p)
	shares, _ := splitShares(p["--tensor-split"], len(cards))
	cache := r.Usage.RAMWeightsBytes / MiB
	for i, g := range cards {
		room := sub(g.FreeVRAMBytes, r.PerGPU[i].NeededVRAMBytes)
		cache = min(cache, uint64(float64(room)/shares[i]/MiB))
	}
	p["--moe-cache-mib"] = strconv.FormatUint(cache, 10)
}

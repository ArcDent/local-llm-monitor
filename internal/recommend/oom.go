package recommend

import (
	"cmp"
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/instance"
)

type OOMKind string

const (
	OOMNone        OOMKind = "none"
	OOMVRAM        OOMKind = "vram_oom"
	OOMRAM         OOMKind = "ram_oom"
	OOMMlockFailed OOMKind = "mlock_failed"
)

type SuggestedParamDiff struct {
	Flag     string `json:"flag"`
	Action   string `json:"action"`
	OldValue string `json:"old_value"`
	NewValue string `json:"new_value"`
	Reason   string `json:"reason"`
}

type OOMDiagnosis struct {
	Kind             OOMKind              `json:"kind"`
	Summary          string               `json:"summary"`
	Evidence         string               `json:"evidence"`
	OOMKillDelta     uint64               `json:"oom_kill_delta"`
	InvocationID     string               `json:"invocation_id"`
	SuggestedChanges []SuggestedParamDiff `json:"suggested_changes"`
	Eviction         *EvictionSuggestion  `json:"eviction,omitempty"`
}

type OOMDiagnoseInput struct {
	Framework        string
	FrameworkVersion framework.FrameworkVersion
	Config           instance.InstanceConfig
	InvocationID     string
	Logs             string // 仅传入本次启动的脱敏日志。
	OOMKillDelta     uint64
	Estimate         *EstimateResponse
	LayerCount       int
}

var (
	lockOperation = regexp.MustCompile(`(?i)(?:^|[^\w-])(mlock(?:all)?|RLIMIT_MEMLOCK|pin_memory|cannot allocate memory while pinning|cudaHostAlloc|paged[ _-]?experts)\b`)
	lockFailure   = regexp.MustCompile(`(?i)\b(?:fail\w*|error\w*|cannot|unable|denied|limit|exceed\w*|enomem|not enough|out of memory)\b`)
	hostFailure   = regexp.MustCompile(`(?i)\bkilled\b|\bSIGKILL\b|std::bad_alloc|\bMemoryError\b|out of host memory|cannot allocate memory`)
	deviceFailure = regexp.MustCompile(`(?i)cudaMalloc(?:Async)?(?:\(.*?\))? failed|ggml_backend_cuda_buffer_type_alloc_buffer|CUDA(?: error:?)? out of memory|torch\.OutOfMemoryError|Free memory on device.*is less than desired GPU memory utilization|Not enough memory for KV cache|KV cache is full`)
	genericOOM    = regexp.MustCompile(`(?i)out of memory`)
)

func DiagnoseOOM(in OOMDiagnoseInput) OOMDiagnosis {
	d := OOMDiagnosis{Kind: OOMNone, InvocationID: in.InvocationID, OOMKillDelta: in.OOMKillDelta, SuggestedChanges: []SuggestedParamDiff{}}
	fw := cmp.Or(in.Framework, in.FrameworkVersion.Framework)
	var lock, device string
	for line := range strings.SplitSeq(in.Logs, "\n") {
		gpuError := deviceFailure.FindString(line)
		if fw == strata && gpuError == "" {
			gpuError = strataDeviceFailure.FindString(line)
		}
		if op := lockOperation.FindStringSubmatch(line); op != nil {
			if failure := lockFailure.FindString(line); failure != "" && (gpuError == "" || strings.EqualFold(op[1], "cudaHostAlloc")) {
				lock = op[1] + ": " + failure
				gpuError = ""
			}
		}
		if device == "" {
			device = gpuError
		}
	}
	host := hostFailure.FindString(in.Logs)
	if device == "" && host == "" && lock == "" && fw == llama {
		device = genericOOM.FindString(in.Logs)
	}
	switch {
	case in.OOMKillDelta > 0:
		d.Kind, d.Summary, d.Evidence = OOMRAM, "系统内存不足，内核终止了生产实例进程。", fmt.Sprintf("memory.events: oom_kill +%d", in.OOMKillDelta)
	case device != "":
		d.Kind, d.Summary, d.Evidence = OOMVRAM, "显存不足，建议减少显卡常驻权重或缩小 KV 缓存。", device
	case lock != "":
		d.Kind, d.Summary, d.Evidence = OOMMlockFailed, "锁页内存分配失败，请检查系统可用内存和锁页上限。", lock
	case host != "":
		d.Kind, d.Summary, d.Evidence = OOMRAM, "系统内存不足，请减少放在系统内存中的权重或缓存。", host
	default:
		return d
	}
	if in.Estimate != nil {
		d.Eviction = in.Estimate.Eviction
	}
	cat, err := framework.LoadParamCatalog(fw)
	if err != nil {
		return d
	}
	e := engine{fw: fw, version: in.FrameworkVersion, catalog: cat}
	defaultContext := 8192
	if fw == strata {
		e.strataModel, err = framework.LoadStrataModel(in.Config.ModelPath)
		if err != nil {
			for _, a := range in.Config.Args {
				e.strataModel.Args = append(e.strataModel.Args, a.Flag)
			}
		} else {
			defaultContext = e.strataModel.ContextLength(defaultContext)
		}
	}
	p := params{}
	spelling := map[string]string{}
	for _, a := range in.Config.Args {
		if def, ok := e.definition(a.Flag); ok && !def.Protected {
			p[def.Canonical] = a.Value
			spelling[def.Canonical] = a.Flag
		}
	}
	change := func(flag, action, value, reason string) {
		f := e.spelling(flag)
		if f == "" || action == "set" && !e.supportsValue(flag, value) {
			return
		}
		if old, ok := p[flag]; ok {
			if action == "set" && old == value {
				return
			}
			if def, ok := e.version.Capabilities[spelling[flag]]; ok {
				if def.Protected {
					return
				}
				f = spelling[flag]
			}
		} else if action == "remove" {
			return
		}
		d.SuggestedChanges = append(d.SuggestedChanges, SuggestedParamDiff{f, action, p[flag], value, reason})
	}
	reduce := func(flag string, defaultValue int, reason string) {
		old := p.integer(flag, defaultValue)
		if format := e.version.Capabilities[spelling[flag]].NumberFormat; format != "" {
			if n, ok := framework.ParseHumanInt(p[flag], format); ok {
				old = n
			}
		}
		if old > 1 {
			change(flag, "set", strconv.Itoa(old/2), reason)
		}
	}
	ctxFlag, parallel := e.contextFlags()
	if d.Kind == OOMVRAM {
		switch fw {
		case strata:
			d.Summary = "显存不足，请调小上下文长度 " + ctxFlag
			if e.has(parallel) {
				d.Summary += " 或并发数 " + parallel
			}
			d.Summary += "。"
		case llama:
			n := p.integer("--n-gpu-layers", 0)
			hint := ""
			if in.LayerCount > 0 {
				n = min(n, in.LayerCount)
			} else if n >= 99 {
				hint = "--n-gpu-layers 请设为低于模型实际层数的数值。"
				d.Summary += hint
				n = 0
			}
			if p.enabled("--n-cpu-moe") || p.enabled("--moe-cache-mib") {
				change("--n-cpu-moe", "set", strconv.Itoa(p.integer("--n-cpu-moe", 0)+1), "多放一层路由专家到系统内存。"+hint)
			}
			if n > 0 {
				change("--n-gpu-layers", "set", strconv.Itoa(n-1), "少放一层权重到显卡。")
			}
			if p["--cache-type-k"] == "" || kvBits(p["--cache-type-k"]) >= 16 {
				change("--cache-type-k", "set", "q8_0", "量化键缓存，减少显存占用。"+hint)
			}
		case kt:
			if n := p.integer("--kt-num-gpu-experts", 0); n > 0 {
				change("--kt-num-gpu-experts", "set", strconv.Itoa(n-1), "每层少放一个专家到显卡，请复核锁页内存。")
			}
		}
		if fw != llama && fw != strata {
			flag := e.ratioFlag()
			x := p.number(flag)
			if !p.enabled(flag) {
				x = 0.9
			}
			if x > 0.05 {
				change(flag, "set", strconv.FormatFloat(max(0.05, x*0.9), 'f', 4, 64), "降低显存预算，为启动开销留出空间。")
			}
		}
	} else {
		change("--mlock", "remove", "", "取消强制锁页，允许系统回收文件页。")
		change("--cpu-offload-gb", "remove", "", "不再把模型权重卸载到系统内存，请复核显存。")
		if n := p.integer("--n-cpu-moe", 0); n > 0 {
			change("--n-cpu-moe", "set", strconv.Itoa(n-1), "减少系统内存中的专家层数，请复核显存。")
		}
		if p.enabled("--enable-paged-experts") {
			for _, f := range []string{"--enable-paged-experts", "--paged-experts-host-memory-gb", "--paged-experts-num-resident"} {
				change(f, "remove", "", "关闭分页专家以避免全量锁页，请先复核显存。")
			}
		}
	}
	if !strings.EqualFold(p[ctxFlag], "auto") {
		reduce(ctxFlag, defaultContext, "缩短上下文，减少 KV 缓存。")
	}
	if fw == sglang || fw == kt {
		reduce("--max-total-tokens", 8192, "缩小静态 KV 缓存池。")
	}
	reduce(parallel, 1, "减少同时处理的请求数和批量开销。")
	return d
}

package recommend

import (
	"cmp"
	"context"
	"fmt"
	"maps"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/modelmeta"
)

const (
	llama  = framework.FrameworkLlamaCpp
	sglang = framework.FrameworkSGLang
	kt     = framework.FrameworkKTransformers
	vllm   = framework.FrameworkVLLM
	strata = framework.FrameworkStrata
)

type engine struct {
	fw                       string
	version                  framework.FrameworkVersion
	catalog                  *framework.ParamCatalog
	model                    modelmeta.ModelMetadata
	strataModel              framework.StrataModel
	cpu                      hostprobe.CPUInfo
	cards                    []gpu
	concurrentFree           map[string]uint64
	ram, ramTotal, ramMargin uint64
	cal                      *calibrationCache
	ktCompute, ktIssue       string
	candidates               []candidate
	unmanaged                uint64
	stale, budgetIncomplete  bool
	warnings                 []string
}

func (s Service) prepare(ctx context.Context, in RecommendInput) (*engine, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	cat, err := framework.LoadParamCatalog(in.Version.Framework)
	if err != nil {
		return nil, err
	}
	m := in.Model
	var sm framework.StrataModel
	if in.Version.Framework == strata {
		m, sm, err = modelmeta.ParseStrata(ctx, cmp.Or(in.ModelPath, m.ModelPath))
		if err != nil {
			return nil, err
		}
	} else if m.TotalWeightBytes == 0 && m.NonExpertBytes == 0 && m.RoutedExpertBytes == 0 {
		parse := modelmeta.Parse
		if s.Parser != nil {
			parse = s.Parser.Parse
		}
		m, err = parse(ctx, in.ModelPath, in.CompanionPaths, modelmeta.ParseOptions{KTransformersMode: in.Version.Framework == kt})
		if err != nil {
			return nil, err
		}
	}
	m.ModelPath = cmp.Or(in.ModelPath, m.ModelPath)
	if in.CompanionPaths != nil {
		m.CompanionPaths = in.CompanionPaths
	}
	if m.CompanionBytes == 0 {
		m.CompanionBytes = m.CompanionExpertBytes + m.CompanionNonExpertBytes
	}
	if m.TotalWeightBytes == 0 {
		m.TotalWeightBytes = m.NonExpertBytes + m.VisionBytes + m.CompanionNonExpertBytes + m.EffectiveRoutedExpertBytes(in.Version.Framework == kt)
	}
	m.Confidence = cmp.Or(m.Confidence, modelmeta.ConfidenceMedium)
	if m.UnknownArchitecture {
		m.Confidence = modelmeta.ConfidenceLow
	}
	h := in.Host
	cards, missing := hardware(h, in.Live)
	e := &engine{fw: in.Version.Framework, version: in.Version, catalog: cat, model: m, strataModel: sm, cpu: h.CPU, cards: cards,
		ram: h.Memory.AvailableBytes, ramTotal: h.Memory.TotalBytes, ramMargin: max(4*GiB, ceilDiv(h.Memory.TotalBytes, 10)),
		concurrentFree: in.ConcurrentFreeVRAM,
		stale:          in.SnapshotStale || len(in.Live.Cards) == 0 || in.Live.UpdatedAt == 0 || time.Now().UnixMilli()-in.Live.UpdatedAt > 6000}
	if e.stale {
		e.warnIncomplete("显卡快照为空或已超过 6 秒，估算仅供参考。")
	}
	if in.MemoryUnavailable {
		e.ram = 0
		e.warnIncomplete("无法实时读取本机可用内存，估算仅供参考。")
	}
	if h.System.IsWSL2 {
		e.warnIncomplete("WSL2 不能可靠反映本机剩余资源，估算仅供参考。")
	}
	if missing {
		e.warnIncomplete("缺少显卡容量或空闲显存读数，无法确认可放下。")
	}
	if m.UnknownArchitecture || m.Confidence == modelmeta.ConfidenceLow {
		e.warnIncomplete("模型架构未知或元数据不完整，仅估算已知张量。")
	}
	if e.fw == kt {
		e.ktCompute, e.ktIssue = e.resolveKTMethod()
	}
	e.candidates, e.unmanaged = processes(in.Live, in.InstanceRAMBytes, in.RunningInstances)
	if in.Live.OwnershipIncomplete {
		e.warnings = append(e.warnings, "部分进程无法确认归属，不计入可释放的显存。")
	}
	if e.fw != strata && s.Store != nil && in.Version.BinaryDigest != "" && m.Fingerprint != "" {
		e.cal = &calibrationCache{ctx: ctx, store: s.Store, samples: make(map[string]calibration), query: CalibrationQuery{
			HardwareKey: HardwareKey(h), Framework: e.fw, FrameworkDigest: in.Version.BinaryDigest, ModelFingerprint: m.Fingerprint, QuantKey: m.Quantization,
		}}
	}
	return e, nil
}

func (e *engine) warnIncomplete(msg string) {
	e.budgetIncomplete = true
	e.warnings = append(e.warnings, msg)
}

func sameFilePath(a, b string) bool {
	ai, aErr := os.Stat(a)
	bi, bErr := os.Stat(b)
	if aErr == nil && bErr == nil {
		return os.SameFile(ai, bi)
	}
	realA, aErr := filepath.EvalSymlinks(a)
	realB, bErr := filepath.EvalSymlinks(b)
	if aErr == nil && bErr == nil {
		return filepath.Clean(realA) == filepath.Clean(realB)
	}
	return filepath.Clean(a) == filepath.Clean(b)
}

func (e *engine) ineligible() string {
	if e.fw == strata {
		return ""
	}
	if e.fw == llama {
		if e.model.Format != modelmeta.FormatGGUF {
			return "llama.cpp 仅支持 GGUF 格式主权重"
		}
		if first := e.model.PrimaryShardPath; first != "" && !sameFilePath(e.model.ModelPath, first) {
			return "请改选第一个分片文件：" + filepath.Base(first)
		}
		return ""
	}
	if e.model.Format != modelmeta.FormatHF {
		return "该框架需要使用 Hugging Face 目录作为主权重"
	}
	if e.fw != kt {
		return ""
	}
	switch {
	case !e.model.IsMoE:
		return "KTransformers 仅支持 MoE 混合专家模型"
	case !slices.ContainsFunc(e.cards, gpu.ktOK):
		return "需要算力 8.0 及以上的 NVIDIA 显卡"
	case !e.cpu.AVX2:
		return "CPU 需至少支持 AVX2 指令集"
	}
	return ""
}

// 内部按参数目录的标准名计算，输出时只使用该版本实际公布的拼写。
func (e *engine) spelling(flag string) string {
	d, ok := e.definition(flag)
	if !ok || d.Protected {
		return ""
	}
	for _, f := range append([]string{d.Canonical}, d.Aliases...) {
		if def, ok := e.version.Capabilities[f]; ok && !def.Protected && !e.catalog.IsProtected(f) {
			return f
		}
	}
	return ""
}
func (e *engine) has(flags ...string) bool {
	for _, f := range flags {
		if e.spelling(f) == "" {
			return false
		}
	}
	return true
}

func (e *engine) supportsValue(flag, value string) bool {
	f := e.spelling(flag)
	if f == "" {
		return false
	}
	d, _ := e.definition(f)
	if len(d.EnumValues) > 0 && !slices.Contains(d.EnumValues, value) {
		return false
	}
	def := e.version.Capabilities[f]
	// llama.cpp 目录也给非枚举参数写了空数组，探测时会原样复制。
	if d.ValueType != "enum" && def.ValueType == d.ValueType && d.EnumValues != nil && len(d.EnumValues) == 0 && len(def.EnumValues) == 0 {
		return true
	}
	return def.EnumValues == nil || slices.Contains(def.EnumValues, value)
}

func (e *engine) required(args []instance.ArgEntry) string {
	var flags []string
	switch e.fw {
	case llama:
		if e.spelling("--fit") != "" && !e.supportsValue("--fit", "off") {
			return "当前框架版本支持 --fit 但不支持 --fit off，无法固定推荐参数"
		}
		flags = []string{"--ctx-size", "--parallel", "--n-gpu-layers"}
	case vllm:
		budget := "--gpu-memory-utilization"
		if slices.ContainsFunc(args, func(a instance.ArgEntry) bool { return a.Flag == "--kv-cache-memory-bytes" }) {
			budget = "--kv-cache-memory-bytes"
		}
		flags = []string{budget, "--max-model-len", "--max-num-seqs"}
	default:
		flags = []string{"--mem-fraction-static", "--max-total-tokens", "--context-length", "--max-running-requests"}
		if e.fw == kt {
			flags = append(flags, "--kt-num-gpu-experts", "--kt-method")
		}
	}
	for _, f := range flags {
		if !e.has(f) {
			return "当前框架版本缺少必要参数 " + f + "，无法固定资源预算。"
		}
	}
	in := framework.LaunchInput{ModelPath: e.model.ModelPath, CompanionPaths: e.model.CompanionPaths}
	for _, a := range args {
		in.Args = append(in.Args, framework.LaunchArg(a))
	}
	if e.fw == kt && e.ktCompute != "" && !slices.ContainsFunc(args, func(a instance.ArgEntry) bool { return a.Flag == "--kt-method" }) {
		in.Args = append(in.Args, framework.LaunchArg{Flag: "--kt-method", Value: e.ktCompute})
	}
	if err := framework.ValidateRequiredLaunchCapabilities(e.version, e.catalog, in); err != nil {
		return err.Error()
	}
	return e.ktIssue
}

type params map[string]string

func (p params) enabled(f string) bool { _, ok := p[f]; return ok }
func (p params) integer(f string, fallback int) int {
	n, err := strconv.Atoi(p[f])
	if err != nil {
		return fallback
	}
	return n
}
func (p params) number(f string) float64 { n, _ := strconv.ParseFloat(p[f], 64); return n }
func (p params) set(f string, n int)     { p[f] = strconv.Itoa(n) }
func (e *engine) args(p params) []instance.ArgEntry {
	args := make([]instance.ArgEntry, 0, len(p))
	for _, flag := range slices.Sorted(maps.Keys(p)) {
		if f := e.spelling(flag); f != "" && e.supportsValue(flag, p[flag]) {
			args = append(args, instance.ArgEntry{Flag: f, Value: p[flag]})
		}
	}
	return args
}

func (e *engine) draft(args []instance.ArgEntry) (params, []string, error) {
	p := params{}
	var warnings []string
	for _, a := range args {
		d, ok := e.definition(a.Flag)
		if !ok || d.Protected {
			if e.fw == strata && a.Flag == "--parallel" && !e.strataEngineSupports(a.Flag) {
				e.warnIncomplete("这个模型的引擎一次只处理一个请求，请删除 --parallel 后重新估算。")
			} else if e.fw == strata && (a.Flag == "--parallel" || a.Flag == e.strataModel.ContextFlag()) {
				e.warnIncomplete("当前框架版本不支持这个模型的 " + a.Flag + " 参数，请删除该参数后重新估算。")
			} else if e.fw == strata {
				e.warnStrataMemory(a.Flag)
			}
			continue
		}
		// 即使框架版本没有公布这些参数，也不能忽略未计入预算的权重。
		switch d.Canonical {
		case "--spec-draft-model", "--spec-draft-hf", "--lora", "--lora-scaled", "--control-vector", "--control-vector-scaled":
			p[d.Canonical] = a.Value
			continue
		}
		values := a.AllValues()
		if slices.ContainsFunc(values, func(v string) bool { return !e.supportsValue(d.Canonical, v) }) && !slices.Contains(d.Negated, a.Flag) {
			switch d.Canonical {
			case "--dp-size", "--data-parallel-size":
				// 即使框架版本没有公布参数，也要按实际填写的副本数检查预算。
			case "--kv-cache-dtype", "--device", "--mmproj-device", "--main-gpu", "--split-mode", "--override-tensor", "--kt-method":
				e.warnIncomplete("当前框架版本不支持 " + a.Flag + " 的指定值，无法确认可放下。")
				continue
			default:
				warnings = append(warnings, "当前版本不支持 "+a.Flag+"，已按未设置该参数重算。")
				continue
			}
		}
		key := d.Canonical
		if slices.Contains(d.Negated, a.Flag) {
			key = a.Flag
		}
		if d.Variadic || d.Arity > 1 {
			// 启动参数不能含空字节，用它分隔各值，避免把含空格的单值和多个值分到同一组。
			p[key] = strings.Join(values, "\x00")
			continue
		}
		format := e.version.Capabilities[a.Flag].NumberFormat
		if e.fw == vllm && key == "--kv-cache-memory-bytes" {
			format = "human"
		}
		if format != "" {
			n, ok := framework.ParseHumanInt(a.Value, format)
			if !ok {
				return nil, nil, fmt.Errorf("参数 %s 的数值无效，请填写整数或带单位的数，如 32k、32K", a.Flag)
			}
			if n == -1 {
				// 自动选择按模型上限估算，但校准时仍需匹配旧配置的 -1。
				p.set(key, n)
				continue
			}
			a.Value = strconv.Itoa(n)
		}
		if (d.ValueType == "int" || d.ValueType == "float") && key != "--main-gpu" {
			n, err := strconv.ParseFloat(a.Value, 64)
			if d.ValueType == "int" && format == "" {
				_, err = strconv.ParseInt(a.Value, 10, 32)
			}
			if err != nil || math.IsNaN(n) || math.IsInf(n, 0) || d.Min != nil && n < *d.Min || d.Max != nil && n > *d.Max {
				return nil, nil, fmt.Errorf("参数 %s 的数值无效", a.Flag)
			}
		}
		if key == "--override-tensor" && p.enabled(key) {
			p[key] += "," + a.Value
		} else {
			p[key] = a.Value
		}
	}
	if p.enabled("--enable-paged-experts") && !e.has("--paged-experts-host-memory-gb", "--paged-experts-num-resident") {
		delete(p, "--enable-paged-experts")
		warnings = append(warnings, "当前版本缺少分页专家容量限制参数，已按路由专家全放显卡重算。")
	}
	return p, warnings, nil
}

func (s Service) EstimateCustom(ctx context.Context, in EstimateInput) (EstimateResponse, error) {
	e, err := s.prepare(ctx, in.RecommendInput)
	if err != nil {
		return EstimateResponse{}, err
	}
	p, warnings, err := e.draft(in.Args)
	if err != nil {
		return EstimateResponse{}, err
	}
	if e.fw == strata {
		tiers, err := s.strataTiers(ctx, e, p, in.Env)
		if err != nil {
			return EstimateResponse{}, err
		}
		return e.estimateResponse(ctx, in, tiers[0], warnings)
	}
	ctxFlag, parallel := e.contextFlags()
	missingLimits := !p.enabled(ctxFlag) || p[ctxFlag] == "-1" || p.integer(parallel, 0) <= 0
	if missingLimits {
		e.warnings = append(e.warnings, "未限制上下文长度或并发数，无法保证安全运行，请人工核对。")
	}
	if e.fw != llama && !p.enabled(e.ratioFlag()) && !p.enabled("--kv-cache-memory-bytes") {
		p[e.ratioFlag()] = "0.9"
		warnings = append(warnings, "未显式设置显存比例，按框架默认约 0.9 估算。")
	}
	cards, err := e.visibleCards(p, in.Env)
	if err != nil {
		return EstimateResponse{}, err
	}
	r := e.measure(cards, p)
	ineligible, required := e.ineligible(), e.required(in.Args)
	if ineligible != "" {
		r.reject(ineligible)
	}
	if required != "" {
		r.reject(required)
	}
	if e.budgetIncomplete || missingLimits {
		r.Fit = false
		r.Confidence = modelmeta.ConfidenceLow
		r.BudgetIncomplete = true
	}
	if !r.Fit && r.Confidence != modelmeta.ConfidenceLow && ineligible == "" && required == "" {
		r.Eviction = e.eviction(ctx, TierSpeed, r.RecommendationTier, nil, func(sim *engine) bool {
			selected, err := sim.visibleCards(p, in.Env)
			return err == nil && sim.measure(selected, p).Fit
		})
	}
	if e.cal != nil && e.cal.err != nil {
		return EstimateResponse{}, e.cal.err
	}
	return e.estimateResponse(ctx, in, r.RecommendationTier, warnings)
}

func (e *engine) estimateResponse(ctx context.Context, in EstimateInput, r RecommendationTier, warnings []string) (EstimateResponse, error) {
	out := EstimateResponse{SnapshotTS: in.Live.UpdatedAt, SnapshotStale: e.stale, IsWSL2: in.Host.System.IsWSL2,
		Fit: r.Fit, BudgetIncomplete: r.BudgetIncomplete, Confidence: r.Confidence, Usage: r.Usage, Eviction: r.Eviction,
		SelectedGPUIDs: r.SelectedGPUIDs, PerGPU: r.PerGPU, UnmanagedVRAMBytes: e.unmanaged,
		CalibrationApplied: r.CalibrationApplied, CalibrationSamples: r.CalibrationSamples,
		Warnings: slices.Concat(e.warnings, e.model.Warnings, warnings, r.Warnings)}
	if !out.SnapshotStale && time.Now().UnixMilli()-out.SnapshotTS > 6000 {
		out.BudgetIncomplete = true
		out.SnapshotStale, out.Fit, out.Eviction = true, false, nil
		if e.fw != strata {
			out.Confidence = modelmeta.ConfidenceLow
		}
		out.Warnings = append(out.Warnings, "计算期间显卡快照已超过 6 秒，请刷新后复核。")
	}
	return out, ctx.Err()
}

var tierLabels = map[TierID]string{TierSpeed: "速度优先", TierLongContext: "长上下文", TierConcurrent: "多并发"}

func (s Service) Recommend(ctx context.Context, in RecommendInput) (RecommendationResponse, error) {
	e, err := s.prepare(ctx, in)
	if err != nil {
		return RecommendationResponse{}, err
	}
	reason := e.ineligible()
	out := RecommendationResponse{SnapshotTS: in.Live.UpdatedAt, SnapshotStale: e.stale, IsWSL2: in.Host.System.IsWSL2,
		Framework: e.fw, FrameworkVersionID: in.Version.ID, Eligible: reason == "", IneligibleReason: reason, Model: summary(e.model, e.fw == kt),
		UnmanagedVRAMBytes: e.unmanaged, Tiers: []RecommendationTier{}, Warnings: e.warnings}
	if !out.Eligible {
		return out, nil
	}
	if e.fw == strata {
		out.Tiers, err = s.strataTiers(ctx, e, nil, nil)
		if err != nil {
			return RecommendationResponse{}, err
		}
		return e.finishRecommendation(ctx, out)
	}
	var tool *fitTool
	for i, id := range []TierID{TierSpeed, TierLongContext, TierConcurrent} {
		if err := ctx.Err(); err != nil {
			return RecommendationResponse{}, err
		}
		t := e.search(id)
		required := e.required(t.Args)
		switch {
		case required != "":
			t.Available, t.Fit, t.UnavailableReason = false, false, required
		case e.fw == llama:
			if i == 0 {
				tool = s.fitTool(ctx, in.Version)
			}
			if fitted, ok := tool.fit(ctx, e, t); ok {
				t = fitted
			} else {
				t.Warnings = append(t.Warnings, "llama-fit-params 缺少登记摘要、校验未通过或执行失败，已改用 Go 张量估算。")
			}
		}
		t.ID, t.Label = id, tierLabels[id]
		if !t.Fit && required == "" && !e.budgetIncomplete {
			t.Eviction = e.eviction(ctx, id, t, e.groups(), func(sim *engine) bool { return sim.choose(t.ContextLength, t.Concurrency, id == TierLongContext).Fit })
		}
		if e.cal != nil && e.cal.err != nil {
			return RecommendationResponse{}, e.cal.err
		}
		out.Tiers = append(out.Tiers, t)
	}
	return e.finishRecommendation(ctx, out)
}

func (e *engine) finishRecommendation(ctx context.Context, out RecommendationResponse) (RecommendationResponse, error) {
	if !e.stale && time.Now().UnixMilli()-out.SnapshotTS > 6000 {
		e.warnIncomplete("计算期间显卡快照已超过 6 秒，请刷新后复核。")
		out.SnapshotStale = true
		out.Warnings = e.warnings
	}
	if e.budgetIncomplete {
		for i := range out.Tiers {
			t := &out.Tiers[i]
			t.Fit = false
			t.BudgetIncomplete = true
			if e.fw != strata {
				t.Confidence = modelmeta.ConfidenceLow
			}
			t.Eviction = nil
		}
	} else if e.fw == vllm && e.has("--cpu-offload-gb") && !slices.ContainsFunc(out.Tiers, func(t RecommendationTier) bool { return t.Fit }) {
		for _, t := range out.Tiers {
			var gap uint64
			for _, g := range t.PerGPU {
				gap += g.DeficitBytes
			}
			if gap > 0 && gap <= t.Usage.VRAMWeightsBytes && sub(e.ram, t.Usage.RAMTotalBytes) >= gap {
				out.Warnings = append(out.Warnings, "三档显存都不足，可手动尝试 --cpu-offload-gb 将部分权重放在系统内存中，生成速度会降低。")
				break
			}
		}
	}
	return out, ctx.Err()
}

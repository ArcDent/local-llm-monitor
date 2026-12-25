package telemetry

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/modelmeta"
)

// 参数量和每 token 的 KV 大小按实际分配到内存或显存的部分传入。
type ResourceEstimate struct {
	MeasuredBytes                                             *uint64
	Parameters, BitsPerWeight, ContextTokens, KVBytesPerToken uint64
	kvRemainder                                               uint64 // 滑窗和每请求固定状态的总字节不一定能整除 token 数。
}
type InstanceResourceSummary struct {
	InstanceID    string
	Memory, VRAM  ResourceEstimate
	KVCacheTokens int // vLLM 实际分配的缓存池，读不到时为 0，按上下文和并发估算。
}
type ResourcePart struct {
	Bytes     uint64
	Estimated bool
}
type ResourceUsage struct {
	MeasuredBytes      *uint64
	Weights, KV        ResourcePart
	OtherOverheadBytes uint64
}
type InstanceUsage struct {
	InstanceID   string
	Memory, VRAM ResourceUsage
}
type ResourceBreakdown struct {
	GPUScope                                                         GPUScope
	Memory                                                           hostprobe.MemoryInfo
	FreeMemoryBytes, OtherMemoryBytes, FreeVRAMBytes, OtherVRAMBytes *uint64
	Instances                                                        []InstanceUsage
}

func (s *InstanceResourceSummary) Estimate(cfg instance.InstanceConfig) {
	s.EstimateWithFramework(cfg, "")
}

func (s *InstanceResourceSummary) EstimateWithFramework(cfg instance.InstanceConfig, frameworkName string) {
	paths := append([]string{cfg.ModelPath}, cfg.CompanionPaths...)
	for i, path := range paths {
		if !filepath.IsAbs(path) {
			paths[i] = filepath.Join(cfg.WorkingDir, path)
		}
	}
	kt := frameworkName == framework.FrameworkKTransformers
	meta, err := modelmeta.Parse(context.Background(), paths[0], paths[1:], modelmeta.ParseOptions{KTransformersMode: kt})
	if err != nil {
		meta.TotalWeightBytes = fileWeightBytes(paths)
		if meta.TotalWeightBytes == 0 {
			s.Memory = ResourceEstimate{MeasuredBytes: s.Memory.MeasuredBytes}
			s.VRAM = ResourceEstimate{MeasuredBytes: s.VRAM.MeasuredBytes}
			return
		}
	}
	args := parseResourceArgs(cfg.Args)
	python := frameworkName == framework.FrameworkVLLM || frameworkName == framework.FrameworkSGLang || kt ||
		frameworkName == "" && meta.Format == modelmeta.FormatHF
	if frameworkName == framework.FrameworkVLLM && s.KVCacheTokens > 0 {
		args.totalTokens = s.KVCacheTokens
	}
	tokens, kv := args.cacheSize(meta, python)
	gpuFraction := s.measuredGPUFraction()
	weights := meta.TotalWeightBytes
	var memWeights, gpuWeights, cpuExperts uint64
	switch {
	case python:
		memWeights, gpuWeights = args.pythonWeights(meta, frameworkName, gpuFraction > 0)
		if gpuFraction > 0 {
			gpuFraction = 1
		}
		if frameworkName == framework.FrameworkVLLM && args.tpSize > 1 && meta.KV.Kind == modelmeta.AttentionMLA {
			// vLLM 张量并行时每张卡都保留完整的压缩 KV 缓存。
			kv *= uint64(args.tpSize)
		}
	case args.gpuLayers >= 0 && meta.LayerCount > 0:
		// llama.cpp 从末层开始卸载，前 N 层专家留在内存时不能再扣一次 CPU 层。
		layers := min(args.gpuLayers, meta.LayerCount)
		gpuFraction = float64(layers) / float64(meta.LayerCount)
		gpuWeights = uint64(float64(meta.NonExpertBytes)*gpuFraction) + meta.VisionBytes + meta.CompanionBytes
		for layer, size := range meta.RoutedExpertBytesByLayer {
			if layer >= max(meta.LayerCount-layers, args.cpuMoE) {
				gpuWeights += size
			} else {
				cpuExperts += size
			}
		}
	default:
		if args.gpuLayers == math.MaxInt {
			gpuFraction = 1
		} else if args.gpuLayers == 0 {
			gpuFraction = 0
		}
		for _, size := range meta.RoutedExpertBytesByLayer[:min(args.cpuMoE, len(meta.RoutedExpertBytesByLayer))] {
			cpuExperts += size
		}
		gpuWeights = uint64(float64(weights-cpuExperts) * gpuFraction)
		cpuExperts = meta.RoutedExpertBytes - uint64(float64(meta.RoutedExpertBytes-cpuExperts)*gpuFraction)
	}
	gpuKV := uint64(float64(kv) * gpuFraction)
	if !python {
		memWeights = weights - gpuWeights
		// 显卡缓存的是内存中专家的副本，不能从内存权重里扣掉。
		gpuWeights += min(cpuExperts, uint64(args.moeCacheMiB)<<20)
		if args.noKVOffload {
			gpuKV = 0
		}
	}
	s.Memory.setBytes(memWeights, kv-gpuKV, tokens)
	s.VRAM.setBytes(gpuWeights, gpuKV, tokens)
}

func (a resourceArgs) pythonWeights(meta modelmeta.ModelMetadata, frameworkName string, onGPU bool) (memory, vram uint64) {
	weights, pool := meta.TotalWeightBytes, meta.RoutedExpertBytes
	kt := frameworkName == framework.FrameworkKTransformers
	if kt && meta.CompanionExpertBytes > 0 {
		pool = meta.CompanionExpertBytes
		weights = meta.NonExpertBytes + meta.VisionBytes + meta.CompanionNonExpertBytes + pool
	}
	if !onGPU {
		return weights, 0
	}
	switch {
	case kt:
		cpuExperts := pool - residentExpertBytes(pool, a.gpuExperts, meta.ExpertCount)
		return cpuExperts, weights - cpuExperts
	case frameworkName == framework.FrameworkVLLM:
		offload := uint64(min(float64(weights), a.cpuOffloadGB*(1<<30)*float64(a.tpSize)))
		return offload, weights - offload
	case a.pagedExperts:
		// SGLang 在锁页内存中保留全部路由专家，包括显卡常驻部分。
		return pool, weights - pool + residentExpertBytes(pool, a.pagedResident, meta.ExpertCount)
	default:
		return 0, weights
	}
}

func residentExpertBytes(pool uint64, resident, count int) uint64 {
	if resident < 0 || resident >= count {
		return pool
	}
	return uint64(math.Ceil(float64(pool) * float64(resident) / float64(count)))
}

func fileWeightBytes(paths []string) uint64 {
	var total uint64
	for _, path := range paths {
		info, err := os.Stat(path)
		if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 {
			return 0
		}
		f, err := os.Open(path)
		if err != nil {
			return 0
		}
		f.Close()
		total += uint64(info.Size())
	}
	return total
}

func (s *InstanceResourceSummary) measuredGPUFraction() float64 {
	var cpu, gpu float64
	if s.Memory.MeasuredBytes != nil {
		cpu = float64(*s.Memory.MeasuredBytes)
	}
	if s.VRAM.MeasuredBytes != nil {
		gpu = float64(*s.VRAM.MeasuredBytes)
	}
	if gpu == 0 {
		return 0
	}
	return gpu / (cpu + gpu)
}

type resourceArgs struct {
	context, parallel, totalTokens, tpSize int
	gpuLayers, cpuMoE, gpuExperts          int
	pagedResident, moeCacheMiB             int
	pagedExperts, noKVOffload, swaFull     bool
	cpuOffloadGB                           float64
	kBits, vBits                           float64
}

func parseResourceArgs(args []instance.ArgEntry) resourceArgs {
	a := resourceArgs{parallel: 1, tpSize: 1, gpuLayers: -1, gpuExperts: -1, pagedResident: -1, kBits: 16, vBits: 16}
	// GGUF 分块量化还要存每块的缩放系数和偏移量。
	bits := map[string]float64{
		"auto": 16, "f32": 32, "float32": 32, "f16": 16, "fp16": 16, "float16": 16, "bf16": 16, "bfloat16": 16,
		"fp8": 8, "fp8_e4m3": 8, "fp8_e5m2": 8, "f8_e4m3": 8,
		"q8_0": 8.5, "q4_0": 4.5, "q4_1": 5, "q5_0": 5.5, "q5_1": 6, "iq4_nl": 4.5,
	}
	for _, arg := range args {
		switch arg.Flag {
		case "--context-length", "--max-model-len", "--max-total-tokens":
			n, ok := framework.ParseHumanInt(arg.Value, "human_auto")
			if !ok || n < 0 || n > math.MaxInt32 {
				continue
			}
			if arg.Flag == "--max-total-tokens" {
				a.totalTokens = n
			} else {
				a.context = n
			}
			continue
		}
		value := strings.ToLower(arg.Value)
		n, err := strconv.ParseUint(value, 10, 31)
		switch arg.Flag {
		case "--cpu-moe", "-cmoe":
			if value != "false" {
				a.cpuMoE = math.MaxInt
			}
		case "--enable-paged-experts":
			a.pagedExperts = value != "false"
		case "--no-kv-offload", "-nkvo":
			a.noKVOffload = value != "false"
		case "--swa-full":
			a.swaFull = value != "false"
		case "--cpu-offload-gb":
			if gb, err := strconv.ParseFloat(value, 64); err == nil && gb >= 0 && !math.IsInf(gb, 0) {
				a.cpuOffloadGB = gb
			}
		case "--cache-type-k", "-ctk":
			if b, ok := bits[value]; ok {
				a.kBits = b
			}
		case "--cache-type-v", "-ctv":
			if b, ok := bits[value]; ok {
				a.vBits = b
			}
		case "--kv-cache-dtype":
			if b, ok := bits[value]; ok {
				a.kBits, a.vBits = b, b
			}
		case "--n-gpu-layers", "--gpu-layers", "-ngl":
			if value == "all" {
				a.gpuLayers = math.MaxInt
			} else if err == nil {
				a.gpuLayers = int(n)
			}
		}
		if err != nil {
			continue
		}
		switch arg.Flag {
		case "--ctx-size", "-c":
			a.context = int(n)
		case "--parallel", "-np", "--max-running-requests", "--max-num-seqs":
			a.parallel = max(1, int(n))
		case "--tensor-parallel-size", "--tp-size", "--tp", "-tp":
			if n >= 1 {
				a.tpSize = int(n)
			}
		case "--n-cpu-moe", "-ncmoe":
			a.cpuMoE = max(a.cpuMoE, int(n))
		case "--kt-num-gpu-experts":
			a.gpuExperts = int(n)
		case "--paged-experts-num-resident":
			a.pagedResident = int(n)
		case "--moe-cache-mib":
			a.moeCacheMiB = int(n)
		}
	}
	return a
}

func (a resourceArgs) cacheSize(meta modelmeta.ModelMetadata, python bool) (uint64, uint64) {
	if a.context == 0 {
		a.context = meta.MaxContextLength
	}
	// llama.cpp 的上下文由并行槽共享，Python 框架的上下文按请求计算。
	tokens := a.context
	if python {
		tokens *= a.parallel
	}
	if a.totalTokens > 0 {
		tokens = a.totalTokens
	}
	var perSlot int
	if !python {
		align256 := func(n int) int { return (n + 255) / 256 * 256 }
		totalAligned := align256(tokens)
		perSlot = align256((totalAligned + a.parallel - 1) / a.parallel)
		tokens = perSlot * a.parallel
	}
	if tokens == 0 || a.kBits == 0 || a.vBits == 0 || meta.UnknownArchitecture {
		return uint64(tokens), 0
	}
	if meta.Format == "" {
		// 只有无法解析的普通文件沿用旧版每 token 的 FP16 估值。
		const fallbackFP16 = 128 << 10
		return uint64(tokens), uint64(tokens) * uint64(fallbackFP16*(a.kBits+a.vBits)/32)
	}
	if !python {
		return uint64(tokens), meta.EstimateKVBytesWithSWA(perSlot, a.parallel, a.kBits, a.vBits, a.swaFull)
	}
	// 总 token 分给各槽，每个槽的线性注意力固定状态都要计入。
	perRequest, extra := tokens/a.parallel, tokens%a.parallel
	kv := meta.EstimateKVBytes(perRequest, a.parallel-extra, a.kBits, a.vBits)
	kv += meta.EstimateKVBytes(perRequest+1, extra, a.kBits, a.vBits)
	return uint64(tokens), kv
}

func (e *ResourceEstimate) setBytes(weights, kv, tokens uint64) {
	*e = ResourceEstimate{MeasuredBytes: e.MeasuredBytes, Parameters: weights, BitsPerWeight: 8, ContextTokens: tokens}
	if tokens > 0 {
		e.KVBytesPerToken, e.kvRemainder = kv/tokens, kv%tokens
	}
}

func split(e ResourceEstimate) ResourceUsage {
	if e.MeasuredBytes == nil {
		return ResourceUsage{}
	}
	measured := *e.MeasuredBytes
	weights := min(measured, e.Parameters*e.BitsPerWeight/8)
	kv := min(measured-weights, e.ContextTokens*e.KVBytesPerToken+e.kvRemainder)
	return ResourceUsage{e.MeasuredBytes, ResourcePart{weights, weights > 0}, ResourcePart{kv, kv > 0}, measured - weights - kv}
}
func (q *QueryService) ComputeResourceBreakdown(ctx context.Context, snap hostprobe.HostSnapshot, instMetrics []InstanceResourceSummary) (ResourceBreakdown, error) {
	var prefs GPUPreferencesState
	if q.Store != nil {
		var err error
		prefs, err = LoadGPUPreferences(ctx, q.Store)
		if err != nil {
			return ResourceBreakdown{}, err
		}
	}
	live, stale := q.LiveGPU.read(time.Now())
	return q.ComputeResourceBreakdownWithLive(ctx, snap, live, stale, prefs, instMetrics)
}

func (q *QueryService) ComputeResourceBreakdownWithLive(ctx context.Context, snap hostprobe.HostSnapshot, live *LiveGPUSnapshot, liveStale bool, prefs GPUPreferencesState, instMetrics []InstanceResourceSummary) (ResourceBreakdown, error) {
	r := ResourceBreakdown{Memory: snap.Memory, GPUScope: GPUScope{State: "unavailable", PrefsChangedAt: prefs.ChangedAt}}
	if live != nil {
		r.GPUScope.ScopeChangedAt = live.GPUScope.ScopeChangedAt
	}
	root := q.ProcRoot
	if root == "" {
		root = "/proc"
	}
	// hostprobe 的 MemoryInfo 不含 MemFree，不能用 MemAvailable 代替。
	if b, err := os.ReadFile(filepath.Join(root, "meminfo")); err == nil {
		for line := range strings.SplitSeq(string(b), "\n") {
			var kb uint64
			if _, err := fmt.Sscanf(line, "MemFree: %d kB", &kb); err == nil {
				r.FreeMemoryBytes = new(kb * 1024)
				break
			}
		}
	}
	if snap.Memory.TotalBytes > 0 {
		r.OtherMemoryBytes = new(snap.Memory.TotalBytes - min(snap.Memory.TotalBytes, snap.Memory.AvailableBytes))
	}
	if live != nil && !liveStale && !snap.System.IsWSL2 {
		r.GPUScope = live.withKnownGPUs(snap.GPUs, prefs).GPUScope
	}
	if r.GPUScope.State == "ok" {
		var free, other uint64
		var missing bool
		for _, g := range live.Cards {
			if !g.TelemetrySupported || !prefs.preference(g.StableID).Monitored {
				continue
			}
			free += g.FreeVRAMBytes
			for _, p := range g.Processes {
				if p.InstanceID == "" {
					missing = missing || p.VRAMMissing
					other += p.UsedVRAMBytes
				}
			}
			r.FreeVRAMBytes, r.OtherVRAMBytes = &free, &other
		}
		if missing || live.OwnershipIncomplete {
			r.OtherVRAMBytes = nil
		}
	}
	subtract := func(total, part *uint64) *uint64 {
		if total == nil || part == nil {
			return nil
		}
		return new(*total - min(*total, *part))
	}
	for _, s := range instMetrics {
		if r.GPUScope.State != "ok" {
			s.VRAM.MeasuredBytes = nil
		}
		r.Instances = append(r.Instances, InstanceUsage{s.InstanceID, split(s.Memory), split(s.VRAM)})
		r.OtherMemoryBytes = subtract(r.OtherMemoryBytes, s.Memory.MeasuredBytes)
	}
	return r, ctx.Err()
}

func (q *QueryService) Breakdown(ctx context.Context, snapshot func() hostprobe.HostSnapshot) (ResourceBreakdown, error) {
	live, stale := q.LiveGPU.Latest(time.Now())
	prefs, err := LoadGPUPreferences(ctx, q.Store)
	if err != nil {
		return ResourceBreakdown{}, err
	}
	// 采样写入后可能尚未发布快照，只取这份快照对应的实例读数。
	rows, err := q.Store.DB().QueryContext(ctx, `SELECT ts,object_id,metric,value,coalesce(i.model_path,''),coalesce(i.working_dir,''),
 coalesce(i.companion_paths_json,'[]'),coalesce(i.args_json,'[]'),coalesce(fv.framework,'llama.cpp')
 FROM series CROSS JOIN samples_2s ON series_id=series.id
 LEFT JOIN instances i ON object_type='instance' AND i.id=object_id
 LEFT JOIN framework_versions fv ON fv.id=i.framework_version_id
 WHERE i.deleted_at IS NULL AND value IS NOT NULL AND metric IN ('memory_bytes','vram_bytes') AND missing=0 AND ts=? AND ts>=?
 ORDER BY object_id`, live.UpdatedAt, time.Now().Add(-6*time.Second).UnixMilli())
	if err != nil {
		return ResourceBreakdown{}, err
	}
	defer rows.Close()
	var sampleTS int64
	var data []InstanceResourceSummary
	var configs []instance.InstanceConfig
	var frameworks []string
	for rows.Next() {
		var id, metric, paths, args, frameworkName string
		var cfg instance.InstanceConfig
		var n float64
		if err := rows.Scan(&sampleTS, &id, &metric, &n, &cfg.ModelPath, &cfg.WorkingDir, &paths, &args, &frameworkName); err != nil {
			return ResourceBreakdown{}, err
		}
		if len(data) == 0 || data[len(data)-1].InstanceID != id {
			if err := json.Unmarshal([]byte(paths), &cfg.CompanionPaths); err != nil {
				return ResourceBreakdown{}, err
			}
			if err := json.Unmarshal([]byte(args), &cfg.Args); err != nil {
				return ResourceBreakdown{}, err
			}
			configs = append(configs, cfg)
			frameworks = append(frameworks, frameworkName)
			data = append(data, InstanceResourceSummary{InstanceID: id})
		}
		last := &data[len(data)-1]
		if metric == "memory_bytes" {
			last.Memory.MeasuredBytes = new(uint64(n))
		} else {
			last.VRAM.MeasuredBytes = new(uint64(n))
		}
	}
	if err := rows.Err(); err != nil {
		return ResourceBreakdown{}, err
	}
	for n := range data {
		data[n].KVCacheTokens = live.InstanceKVCacheTokens[data[n].InstanceID]
		data[n].EstimateWithFramework(configs[n], frameworks[n])
	}
	result, err := q.ComputeResourceBreakdownWithLive(ctx, snapshot(), &live, stale, prefs, data)
	// 监控范围刚变更时，上一轮实例显存合计无法按卡拆分。
	if sampleTS < max(result.GPUScope.ScopeChangedAt, prefs.ChangedAt) {
		for i := range result.Instances {
			result.Instances[i].VRAM = ResourceUsage{}
		}
	}
	return result, err
}

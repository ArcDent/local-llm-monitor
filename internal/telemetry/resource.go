package telemetry

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/instance"
)

// 参数量和每 token 的 KV 大小按实际分配到内存或显存的部分传入。
type ResourceEstimate struct {
	MeasuredBytes                                             *uint64
	Parameters, BitsPerWeight, ContextTokens, KVBytesPerToken uint64
}
type InstanceResourceSummary struct {
	InstanceID   string
	Memory, VRAM ResourceEstimate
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
	var weights uint64
	for _, path := range append([]string{cfg.ModelPath}, cfg.CompanionPaths...) {
		if !filepath.IsAbs(path) {
			path = filepath.Join(cfg.WorkingDir, path)
		}
		info, err := os.Stat(path)
		if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 {
			return
		}
		f, err := os.Open(path)
		if err != nil {
			return
		}
		f.Close()
		weights += uint64(info.Size())
	}
	var ctx uint64
	parallel := uint64(1)
	layers, k, v := "auto", "f16", "f16"
	for _, arg := range cfg.Args {
		switch arg.Flag {
		case "--ctx-size", "-c":
			ctx, _ = strconv.ParseUint(arg.Value, 10, 32)
		case "--parallel", "-np":
			if arg.Value != "-1" {
				parallel, _ = strconv.ParseUint(arg.Value, 10, 32)
			}
		case "--n-gpu-layers", "--gpu-layers", "-ngl":
			layers = arg.Value
		case "--cache-type-k", "-ctk":
			k = arg.Value
		case "--cache-type-v", "-ctv":
			v = arg.Value
		}
	}
	// 没有模型结构元数据时，按 32 层、每层 1024 个 KV 通道粗估，最终不超过实测占用。
	const modelLayers = 32
	bits := map[string]uint64{"f32": 32, "f16": 16, "bf16": 16, "f8_e4m3": 8, "q8_0": 8, "q4_0": 4, "q4_1": 4, "q5_0": 5, "q5_1": 5, "iq4_nl": 4}
	var perToken uint64
	if parallel > 0 && bits[k] > 0 && bits[v] > 0 {
		// ctx-size 是所有并行槽的总预算，不能再乘一次槽数。
		ctx = ctx / parallel * parallel
		perToken = modelLayers * 1024 * (bits[k] + bits[v]) / 8
	}
	var gpuFraction float64
	switch layers {
	case "all":
		gpuFraction = 1
	case "auto", "-1":
		var cpu, gpu uint64
		if s.Memory.MeasuredBytes != nil {
			cpu = *s.Memory.MeasuredBytes
		}
		if s.VRAM.MeasuredBytes != nil {
			gpu = *s.VRAM.MeasuredBytes
		}
		if cpu+gpu == 0 {
			return
		}
		gpuFraction = float64(gpu) / float64(cpu+gpu)
	default:
		n, err := strconv.ParseUint(layers, 10, 32)
		if err != nil {
			return
		}
		gpuFraction = float64(min(n, modelLayers)) / modelLayers
	}
	gpuWeights := uint64(float64(weights) * gpuFraction)
	gpuKV := uint64(float64(perToken) * gpuFraction)
	// 文件大小已经包含量化效果，按字节分配而不反推参数量。
	s.Memory.Parameters, s.Memory.BitsPerWeight = weights-gpuWeights, 8
	s.VRAM.Parameters, s.VRAM.BitsPerWeight = gpuWeights, 8
	s.Memory.ContextTokens, s.Memory.KVBytesPerToken = ctx, perToken-gpuKV
	s.VRAM.ContextTokens, s.VRAM.KVBytesPerToken = ctx, gpuKV
}

func split(e ResourceEstimate) ResourceUsage {
	if e.MeasuredBytes == nil {
		return ResourceUsage{}
	}
	measured := *e.MeasuredBytes
	weights := min(measured, e.Parameters*e.BitsPerWeight/8)
	kv := min(measured-weights, e.ContextTokens*e.KVBytesPerToken)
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
	r := ResourceBreakdown{Memory: snap.Memory, GPUScope: GPUScope{State: "unavailable", ScopeChangedAt: prefs.ChangedAt}}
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
		r.GPUScope = scopeWithPrefs(live.Cards, prefs)
		var free, other uint64
		for _, g := range live.Cards {
			if !g.TelemetrySupported || !prefs.preference(g.StableID).Monitored {
				continue
			}
			free += g.FreeVRAMBytes
			for _, p := range g.Processes {
				if p.InstanceID == "" {
					other += p.UsedVRAMBytes
				}
			}
			r.FreeVRAMBytes, r.OtherVRAMBytes = &free, &other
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

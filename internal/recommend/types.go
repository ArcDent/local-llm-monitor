// Package recommend 按模型张量和本机实时读数估算开启生产所需的资源。
package recommend

import (
	"context"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/modelmeta"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/telemetry"
	"local-llm-monitor/internal/unitgen"
)

type Service struct {
	Store         *store.Store
	Parser        *modelmeta.Parser
	RunTool       func(context.Context, framework.IsolatedRunOptions, ...string) (framework.IsolatedRunResult, error)
	FrameworksDir func(context.Context) (string, error)
	// StrataFit 用框架版本自带的官方估算判断放不放得下，仅 Strata 使用。
	StrataFit func(context.Context, framework.StrataFitRequest) (framework.StrataFitResult, error)
}

type RunningInstanceInfo struct {
	Name            string
	ReclaimRAMBytes uint64
}

// Model 可直接传入已解析的元数据，否则按 ModelPath 和 CompanionPaths 解析。
type RecommendInput struct {
	Version           framework.FrameworkVersion
	Model             modelmeta.ModelMetadata
	ModelPath         string
	CompanionPaths    []string
	Host              hostprobe.HostSnapshot
	Live              telemetry.LiveGPUSnapshot
	SnapshotStale     bool
	MemoryUnavailable bool
	RunningInstances  map[string]RunningInstanceInfo
	InstanceRAMBytes  map[string]uint64
	// 旧进程退出后的空闲显存。Strata 扣除其他启动预留，静态池按扣除前估算。
	ConcurrentFreeVRAM map[string]uint64
}

type EstimateInput struct {
	RecommendInput
	Args []instance.ArgEntry
	Env  []unitgen.EnvPair
}

type TierID string

const (
	TierSpeed       TierID = "speed"
	TierLongContext TierID = "long_context"
	TierConcurrent  TierID = "concurrent"
)

type ResourceUsageBreakdown struct {
	VRAMTotalBytes    uint64 `json:"vram_total_bytes"`
	VRAMWeightsBytes  uint64 `json:"vram_weights_bytes"`
	VRAMKVBytes       uint64 `json:"vram_kv_bytes"`
	VRAMOverheadBytes uint64 `json:"vram_overhead_bytes"`
	VRAMMarginBytes   uint64 `json:"vram_margin_bytes"`
	RAMTotalBytes     uint64 `json:"ram_total_bytes"`
	RAMWeightsBytes   uint64 `json:"ram_weights_bytes"`
	RAMPinnedBytes    uint64 `json:"ram_pinned_bytes"`
	RAMKVBytes        uint64 `json:"ram_kv_bytes"`
	RAMOverheadBytes  uint64 `json:"ram_overhead_bytes"`
	RAMMarginBytes    uint64 `json:"ram_margin_bytes"`
}

type PerGPUAllocation struct {
	StableID        string `json:"stable_id"`
	Index           int    `json:"index"`
	Name            string `json:"name"`
	TotalVRAMBytes  uint64 `json:"total_vram_bytes"`
	FreeVRAMBytes   uint64 `json:"free_vram_bytes"`
	NeededVRAMBytes uint64 `json:"needed_vram_bytes"`
	DeficitBytes    uint64 `json:"deficit_bytes"`
}

type EvictionCandidate struct {
	InstanceID       string `json:"instance_id"`
	Name             string `json:"name"`
	ReclaimVRAMBytes uint64 `json:"reclaim_vram_bytes"`
	ReclaimRAMBytes  uint64 `json:"reclaim_ram_bytes"`
}
type EvictionSuggestion struct {
	TargetTier       TierID              `json:"target_tier"`
	Instances        []EvictionCandidate `json:"instances"`
	ReclaimVRAMBytes uint64              `json:"reclaim_vram_bytes"`
	ReclaimRAMBytes  uint64              `json:"reclaim_ram_bytes"`
	CanFitAfter      bool                `json:"can_fit_after"`
	Summary          string              `json:"summary"`
}

type RecommendationTier struct {
	ID                        TierID                 `json:"id"`
	Label                     string                 `json:"label"`
	Available                 bool                   `json:"available"`
	Fit                       bool                   `json:"fit"`
	BudgetIncomplete          bool                   `json:"budget_incomplete,omitempty"`
	Confidence                modelmeta.Confidence   `json:"confidence"`
	UnavailableReason         string                 `json:"unavailable_reason,omitempty"`
	ContextLength             int                    `json:"context_length"`
	Concurrency               int                    `json:"concurrency"`
	KVDType                   string                 `json:"kv_dtype"`
	Args                      []instance.ArgEntry    `json:"args"`
	Env                       []unitgen.EnvPair      `json:"env,omitempty"`
	SelectedGPUIDs            []string               `json:"selected_gpu_ids"`
	Usage                     ResourceUsageBreakdown `json:"usage"`
	PerGPU                    []PerGPUAllocation     `json:"per_gpu"`
	CalibrationApplied        bool                   `json:"calibration_applied"`
	CalibrationSamples        int                    `json:"calibration_samples"`
	CalibrationDeltaVRAMBytes int64                  `json:"calibration_delta_vram_bytes"`
	CalibrationDeltaRAMBytes  int64                  `json:"calibration_delta_ram_bytes"`
	Source                    string                 `json:"source"`
	Warnings                  []string               `json:"warnings,omitempty"`
	Eviction                  *EvictionSuggestion    `json:"eviction,omitempty"`
}

type ModelMetaSummary struct {
	Format              modelmeta.Format        `json:"format"`
	Architecture        string                  `json:"architecture"`
	UnknownArchitecture bool                    `json:"unknown_architecture"`
	Confidence          modelmeta.Confidence    `json:"confidence"`
	IsMoE               bool                    `json:"is_moe"`
	LayerCount          int                     `json:"layer_count"`
	ExpertCount         int                     `json:"expert_count"`
	ExpertsUsed         int                     `json:"experts_used"`
	AttentionKind       modelmeta.AttentionKind `json:"attention_kind"`
	MaxContextLength    int                     `json:"max_context_length"`
	NonExpertBytes      uint64                  `json:"non_expert_bytes"`
	RoutedExpertBytes   uint64                  `json:"routed_expert_bytes"`
	VisionBytes         uint64                  `json:"vision_bytes"`
	CompanionBytes      uint64                  `json:"companion_bytes"`
	TotalWeightBytes    uint64                  `json:"total_weight_bytes"`
	Warnings            []string                `json:"warnings,omitempty"`
}

// summary 的各项字节只计实际加载的部分，相加等于总量。
func summary(m modelmeta.ModelMetadata, isKT bool) ModelMetaSummary {
	routed, companion := m.EffectiveRoutedExpertBytes(isKT), m.CompanionBytes
	if isKT {
		companion -= m.CompanionExpertBytes
	}
	return ModelMetaSummary{
		Format: m.Format, Architecture: m.Architecture, UnknownArchitecture: m.UnknownArchitecture, Confidence: m.Confidence,
		IsMoE: m.IsMoE, LayerCount: m.LayerCount, ExpertCount: m.ExpertCount, ExpertsUsed: m.ExpertsUsed,
		AttentionKind: m.KV.Kind, MaxContextLength: m.MaxContextLength, NonExpertBytes: m.NonExpertBytes,
		RoutedExpertBytes: routed, VisionBytes: m.VisionBytes, CompanionBytes: companion,
		TotalWeightBytes: m.TotalWeightBytes, Warnings: m.Warnings,
	}
}

type RecommendationResponse struct {
	SnapshotTS         int64                `json:"snapshot_ts"`
	SnapshotStale      bool                 `json:"snapshot_stale"`
	IsWSL2             bool                 `json:"is_wsl2"`
	Framework          string               `json:"framework"`
	FrameworkVersionID string               `json:"framework_version_id"`
	Eligible           bool                 `json:"eligible"`
	IneligibleReason   string               `json:"ineligible_reason,omitempty"`
	Model              ModelMetaSummary     `json:"model"`
	UnmanagedVRAMBytes uint64               `json:"unmanaged_vram_bytes"`
	Tiers              []RecommendationTier `json:"tiers"`
	Warnings           []string             `json:"warnings,omitempty"`
}

type EstimateResponse struct {
	SnapshotTS         int64                  `json:"snapshot_ts"`
	SnapshotStale      bool                   `json:"snapshot_stale"`
	IsWSL2             bool                   `json:"is_wsl2"`
	Fit                bool                   `json:"fit"`
	BudgetIncomplete   bool                   `json:"budget_incomplete,omitempty"`
	Confidence         modelmeta.Confidence   `json:"confidence"`
	Usage              ResourceUsageBreakdown `json:"usage"`
	SelectedGPUIDs     []string               `json:"selected_gpu_ids,omitempty"`
	PerGPU             []PerGPUAllocation     `json:"per_gpu"`
	UnmanagedVRAMBytes uint64                 `json:"unmanaged_vram_bytes"`
	CalibrationApplied bool                   `json:"calibration_applied"`
	CalibrationSamples int                    `json:"calibration_samples"`
	Warnings           []string               `json:"warnings,omitempty"`
	Eviction           *EvictionSuggestion    `json:"eviction,omitempty"`
}

type ResourceChangeReport struct {
	Changed               bool              `json:"changed"`
	PreviousFreeVRAMBytes uint64            `json:"previous_free_vram_bytes"`
	CurrentFreeVRAMBytes  uint64            `json:"current_free_vram_bytes"`
	DeltaBytes            int64             `json:"delta_bytes"`
	Estimate              *EstimateResponse `json:"estimate,omitempty"`
}

type PerGPUResourceChange struct {
	StableID              string `json:"stable_id"`
	Name                  string `json:"name"`
	PreviousFreeVRAMBytes uint64 `json:"previous_free_vram_bytes"`
	CurrentFreeVRAMBytes  uint64 `json:"current_free_vram_bytes"`
	DeltaBytes            int64  `json:"delta_bytes"`
}

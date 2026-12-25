package api

import (
	"net/http"
	"path/filepath"

	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/modelmeta"
	"local-llm-monitor/internal/recommend"
	"local-llm-monitor/internal/strata"
	"local-llm-monitor/internal/unitgen"
)

type ModelRequest struct {
	FrameworkVersionID string   `json:"framework_version_id"`
	ModelPath          string   `json:"model_path"`
	CompanionPaths     []string `json:"companion_paths"`
	WorkingDir         string   `json:"working_dir"`
}

func (s *Server) models(r *http.Request, _ *key) (any, error) {
	ctx := r.Context()
	switch r.Pattern {
	case "GET /api/v1/models/dirs":
		dirs, rev, err := s.ModelDirs.ListDirsWithRevision(ctx)
		return object{"dirs": convert(dirs, safeText), "revision": rev}, err
	case "PUT /api/v1/models/dirs":
		var in struct {
			Dirs []string `json:"dirs"`
			Base string   `json:"base_revision"`
		}
		if err := input(r, &in); err != nil {
			return nil, err
		}
		if in.Base == "" {
			return nil, revisionRequired
		}
		if in.Dirs == nil {
			return nil, badBody
		}
		dirs, rev, err := s.ModelDirs.SetDirsWithRevision(ctx, in.Dirs, in.Base)
		return object{"dirs": convert(dirs, safeText), "revision": rev}, err
	case "GET /api/v1/models":
		scan, err := s.ModelDirs.Scan(ctx)
		return object{"models": convert(scan.Models, func(m modelmeta.ScannedModel) object {
			return object{"path": safeText(m.Path), "name": safeText(filepath.Base(m.Path)), "format": m.Format, "role": m.Role, "size_bytes": m.SizeBytes}
		}), "truncated": scan.Truncated, "warnings": convert(scan.Warnings, safeText)}, err
	}
	estimate := r.Pattern == "POST /api/v1/models/estimate"
	out, err := s.Recommendations(r, estimate, input)
	if err != nil {
		return nil, err
	}
	if estimate {
		return estimateOf(out.(recommend.EstimateResponse)), nil
	}
	return recommendationOf(out.(recommend.RecommendationResponse)), nil
}

// 网页与管理 API 只在请求解码和返回字段上不同。
func (s *Server) Recommendations(r *http.Request, estimate bool, read func(*http.Request, any) error) (any, error) {
	ctx := r.Context()
	var in struct {
		ModelRequest
		Args []instance.ArgEntry `json:"args"`
		Env  []unitgen.EnvPair   `json:"env"`
	}

	var body any = &in.ModelRequest
	if estimate {
		body = &in
	}
	if err := read(r, body); err != nil {
		return nil, err
	}
	if in.FrameworkVersionID == "" || in.ModelPath == "" {
		return nil, badBody
	}
	req, err := s.RecommendInput(ctx, in.ModelRequest)
	if err != nil {
		return nil, err
	}
	if estimate {
		return s.Recommend.EstimateCustom(ctx, recommend.EstimateInput{RecommendInput: req, Args: in.Args, Env: in.Env})
	}
	return s.Recommend.Recommend(ctx, req)
}

func usageOf(u recommend.ResourceUsageBreakdown) object {
	return object{"vram_total_bytes": u.VRAMTotalBytes, "vram_weights_bytes": u.VRAMWeightsBytes, "vram_kv_bytes": u.VRAMKVBytes,
		"vram_overhead_bytes": u.VRAMOverheadBytes, "vram_margin_bytes": u.VRAMMarginBytes, "ram_total_bytes": u.RAMTotalBytes,
		"ram_weights_bytes": u.RAMWeightsBytes, "ram_pinned_bytes": u.RAMPinnedBytes, "ram_kv_bytes": u.RAMKVBytes,
		"ram_overhead_bytes": u.RAMOverheadBytes, "ram_margin_bytes": u.RAMMarginBytes}
}
func allocationOf(g recommend.PerGPUAllocation) object {
	return object{"stable_id": g.StableID, "index": g.Index, "name": safeText(g.Name), "total_vram_bytes": g.TotalVRAMBytes,
		"free_vram_bytes": g.FreeVRAMBytes, "needed_vram_bytes": g.NeededVRAMBytes, "deficit_bytes": g.DeficitBytes}
}
func evictionOf(e *recommend.EvictionSuggestion) object {
	if e == nil {
		return nil
	}
	return object{"target_tier": e.TargetTier, "reclaim_vram_bytes": e.ReclaimVRAMBytes, "reclaim_ram_bytes": e.ReclaimRAMBytes,
		"can_fit_after": e.CanFitAfter, "summary": safeText(e.Summary), "instances": convert(e.Instances, func(i recommend.EvictionCandidate) object {
			return object{"instance_id": i.InstanceID, "name": i.Name, "reclaim_vram_bytes": i.ReclaimVRAMBytes, "reclaim_ram_bytes": i.ReclaimRAMBytes}
		})}
}
func estimateOf(e recommend.EstimateResponse) object {
	return object{"snapshot_ts": e.SnapshotTS, "snapshot_stale": e.SnapshotStale, "is_wsl2": e.IsWSL2, "fit": e.Fit,
		"budget_incomplete": e.BudgetIncomplete, "confidence": e.Confidence, "usage": usageOf(e.Usage), "selected_gpu_ids": convert(e.SelectedGPUIDs, safeText),
		"per_gpu": convert(e.PerGPU, allocationOf), "unmanaged_vram_bytes": e.UnmanagedVRAMBytes, "calibration_applied": e.CalibrationApplied,
		"calibration_samples": e.CalibrationSamples, "warnings": convert(e.Warnings, safeText), "eviction": evictionOf(e.Eviction)}
}
func tierOf(t recommend.RecommendationTier) object {
	c := visibleConfig(instance.InstanceConfig{Args: t.Args, Env: t.Env})
	return object{"id": t.ID, "label": t.Label, "available": t.Available, "fit": t.Fit, "budget_incomplete": t.BudgetIncomplete, "confidence": t.Confidence,
		"unavailable_reason": safeText(t.UnavailableReason), "context_length": t.ContextLength, "concurrency": t.Concurrency, "kv_dtype": t.KVDType,
		"args": c.Args, "env": c.Env, "selected_gpu_ids": convert(t.SelectedGPUIDs, safeText), "usage": usageOf(t.Usage), "per_gpu": convert(t.PerGPU, allocationOf),
		"calibration_applied": t.CalibrationApplied, "calibration_samples": t.CalibrationSamples, "calibration_delta_vram_bytes": t.CalibrationDeltaVRAMBytes,
		"calibration_delta_ram_bytes": t.CalibrationDeltaRAMBytes, "source": t.Source, "warnings": convert(t.Warnings, safeText), "eviction": evictionOf(t.Eviction)}
}
func recommendationOf(x recommend.RecommendationResponse) object {
	m := x.Model
	return object{"snapshot_ts": x.SnapshotTS, "snapshot_stale": x.SnapshotStale, "is_wsl2": x.IsWSL2, "framework": x.Framework,
		"framework_version_id": x.FrameworkVersionID, "eligible": x.Eligible, "ineligible_reason": safeText(x.IneligibleReason),
		"unmanaged_vram_bytes": x.UnmanagedVRAMBytes, "tiers": convert(x.Tiers, tierOf), "warnings": convert(x.Warnings, safeText),
		"model": object{"format": m.Format, "architecture": safeText(m.Architecture), "unknown_architecture": m.UnknownArchitecture, "confidence": m.Confidence,
			"is_moe": m.IsMoE, "layer_count": m.LayerCount, "expert_count": m.ExpertCount, "experts_used": m.ExpertsUsed, "attention_kind": m.AttentionKind,
			"max_context_length": m.MaxContextLength, "non_expert_bytes": m.NonExpertBytes, "routed_expert_bytes": m.RoutedExpertBytes,
			"vision_bytes": m.VisionBytes, "companion_bytes": m.CompanionBytes, "total_weight_bytes": m.TotalWeightBytes, "warnings": convert(m.Warnings, safeText)}}
}

func (s *Server) strata(r *http.Request, _ *key) (any, error) {
	ctx := r.Context()
	switch r.Pattern {
	case "GET /api/v1/strata/models":
		id := r.URL.Query().Get("framework_version_id")
		if id == "" {
			return nil, badBody
		}
		v, err := s.Strata.Models(ctx, id)
		return object{"families": convert(v.Families, func(f strata.Family) object {
			return object{"id": f.ID, "title": safeText(f.Title), "by": f.By, "about": f.About, "license": f.License, "engine_shape": f.Shape,
				"engine_ready": f.Ready, "engine_bytes": f.EngineBytes, "contexts": append([]int{}, f.Contexts...), "default_context": f.DefaultContext, "models": f.Models}
		}), "prepared": convert(v.Prepared, func(p strata.Prepared) object {
			return object{"config_path": safeText(p.ConfigPath), "name": safeText(p.Name), "family": p.Family, "model": p.Model, "title": safeText(p.Title), "custom": p.Custom,
				"engine": p.Engine, "context_flag": p.ContextFlag, "shape": p.Shape, "engine_ready": p.EngineReady, "files_missing": p.FilesMissing, "prepared_at": p.PreparedAt}
		})}, err
	case "POST /api/v1/strata/scan":
		var in struct {
			Version string `json:"framework_version_id"`
			Path    string `json:"path"`
		}
		if input(r, &in) != nil || in.Version == "" || in.Path == "" {
			return nil, badBody
		}
		v, err := s.Strata.Scan(ctx, in.Version, in.Path)
		return object{"builds": convert(v.Builds, func(b strata.Build) object {
			return object{"family": b.Family, "model": b.Model, "title": safeText(b.Title), "custom": b.Custom, "ready": b.Ready, "download_bytes": b.DownloadBytes,
				"missing": append([]strata.Missing{}, b.Missing...), "files": convert(b.Files, func(f strata.File) object {
					return object{"path": safeText(f.Path), "verified": f.Verified, "name": safeText(f.Name), "bytes": f.Bytes, "role": f.Role}
				})}
		}), "unsupported": convert(v.Unsupported, func(u strata.Unsupported) object {
			return object{"path": safeText(u.Path), "arch": u.Arch, "reason": safeText(u.Reason)}
		}), "problems": convert(v.Problems, safeText)}, err
	}
	var in struct {
		VersionID string `json:"framework_version_id"`
		Family    string `json:"family"`
		Model     string `json:"model"`
		TargetDir string `json:"target_dir"`
		SourceDir string `json:"source_dir"`
		Label     string `json:"label"`
		Context   int    `json:"context"`
		Vision    bool   `json:"vision"`
		Mirror    string `json:"mirror"`
	}
	if err := input(r, &in); err != nil {
		return nil, err
	}
	if !strata.Request(in).Complete() {
		return nil, badBody
	}
	j, err := s.Strata.SubmitUnique(ctx, strata.Request(in))
	return accepted(prepareTask(j)), err
}

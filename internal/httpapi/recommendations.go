package httpapi

import (
	"cmp"
	"context"
	"errors"
	"net/http"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/modelmeta"
	"local-llm-monitor/internal/recommend"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/telemetry"
	"local-llm-monitor/internal/unitgen"
)

type scannedModelDTO struct {
	Path          string           `json:"path"`
	Dir           string           `json:"dir"`
	Name          string           `json:"name"`
	Format        modelmeta.Format `json:"format"`
	Role          string           `json:"role"`
	SizeBytes     int64            `json:"size_bytes"`
	ShardCount    int              `json:"shard_count"`
	MissingShards []string         `json:"missing_shards,omitempty"`
}

func scanModels(ctx context.Context, dirs []string) (object, error) {
	res, err := modelmeta.ScanDirs(ctx, dirs)
	if err != nil {
		return nil, err
	}
	items := make([]scannedModelDTO, 0, len(res.Models))
	for _, m := range res.Models {
		items = append(items, scannedModelDTO{
			Path: m.Path, Dir: m.Dir, Name: filepath.Base(m.Path), Format: m.Format, Role: m.Role,
			SizeBytes: m.SizeBytes, ShardCount: m.ShardCount, MissingShards: m.MissingShards,
		})
	}
	if res.Warnings == nil {
		res.Warnings = []string{}
	}
	return object{"dirs": dirs, "models": items, "truncated": res.Truncated, "warnings": res.Warnings}, nil
}

func (a *Server) hostSnapshotFresh() (hostprobe.HostSnapshot, bool) {
	snap := a.Host.Snapshot()
	mem, err := a.ProbeMemory()
	if err != nil {
		snap.Memory.AvailableBytes = 0
		return snap, false
	}
	snap.Memory = mem
	return snap, true
}

func (a *Server) hostSnapshot() hostprobe.HostSnapshot {
	snap, ok := a.hostSnapshotFresh()
	if !ok {
		return a.Host.Snapshot()
	}
	return snap
}

func (a *Server) runningInstancesForEviction(ctx context.Context, live telemetry.LiveGPUSnapshot) (map[string]recommend.RunningInstanceInfo, map[string]uint64, error) {
	// 已停止的生产实例不再采样，不能沿用上一轮的匿名内存。
	rows, err := a.Store.DB().QueryContext(ctx, `SELECT s.object_id, coalesce(`+store.InstanceLabel+`,''), CAST(p.value AS INTEGER)
 FROM series s JOIN instances i ON i.id=s.object_id
 JOIN samples_2s p ON p.series_id=s.id AND p.ts=? AND p.missing=0 AND p.value IS NOT NULL
 WHERE s.object_type='instance' AND s.metric='memory_anon_bytes' AND i.deleted_at IS NULL`, live.UpdatedAt)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	running := make(map[string]recommend.RunningInstanceInfo)
	measured := make(map[string]uint64)
	for rows.Next() {
		var id string
		var info recommend.RunningInstanceInfo
		if err := rows.Scan(&id, &info.Name, &info.ReclaimRAMBytes); err != nil {
			return nil, nil, err
		}
		measured[id] = info.ReclaimRAMBytes
		if state := live.InstanceStates[id]; len(live.InstanceStates) == 0 || state == "running" || state == "active" {
			running[id] = info
		}
	}
	// 加载中的生产实例不能参与腾挪，但实测匿名内存已计入本机读数。
	exclude := func(id, state string) {
		if state != "" && state != "running" && state != "active" {
			delete(running, id)
		}
	}
	for _, card := range live.Cards {
		for _, owner := range card.ManagedInstances {
			exclude(owner.ID, owner.State)
		}
		for _, proc := range card.Processes {
			exclude(proc.InstanceID, proc.InstanceState)
		}
	}
	return running, measured, rows.Err()
}

type recommendationRequest struct {
	FrameworkVersionID string   `json:"framework_version_id"`
	ModelPath          string   `json:"model_path"`
	CompanionPaths     []string `json:"companion_paths"`
	WorkingDir         string   `json:"working_dir"`
}

func (a *Server) recommendBase(ctx context.Context, in recommendationRequest) (recommend.RecommendInput, error) {
	v, err := a.Registry.Get(ctx, in.FrameworkVersionID)
	if err != nil {
		return recommend.RecommendInput{}, err
	}
	if v.ProbeStatus != "ready" {
		return recommend.RecommendInput{Version: v}, errors.New("所选框架版本未就绪")
	}
	cfg := instance.InstanceConfig{ModelPath: in.ModelPath, CompanionPaths: in.CompanionPaths, WorkingDir: in.WorkingDir}
	path, companions := cfg.ModelPaths()
	return recommend.RecommendInput{Version: v, ModelPath: path, CompanionPaths: companions}, nil
}

func (a *Server) recommendInput(ctx context.Context, in recommendationRequest, live telemetry.LiveGPUSnapshot, stale bool) (recommend.RecommendInput, error) {
	req, err := a.recommendBase(ctx, in)
	if err != nil {
		return recommend.RecommendInput{}, err
	}
	req.Live, req.SnapshotStale = live, stale
	return a.withResources(ctx, req)
}

func (a *Server) withResources(ctx context.Context, req recommend.RecommendInput) (recommend.RecommendInput, error) {
	running, measured, err := a.runningInstancesForEviction(ctx, req.Live)
	if err != nil {
		return recommend.RecommendInput{}, err
	}
	req.RunningInstances, req.InstanceRAMBytes = running, measured
	snap, memOK := a.hostSnapshotFresh()
	req.Host, req.MemoryUnavailable = snap, !memOK
	return req, nil
}

func (a *Server) recommendations(r *http.Request) (any, error) {
	var in struct {
		recommendationRequest
		Args []instance.ArgEntry `json:"args"`
		Env  []unitgen.EnvPair   `json:"env"`
	}
	estimate := r.Pattern == "POST /api/recommendations/estimate"
	var body any = &in.recommendationRequest
	if estimate {
		body = &in
	}
	if decode(r, body) != nil || in.FrameworkVersionID == "" || in.ModelPath == "" {
		return nil, errBody
	}
	ctx := r.Context()
	// 看板的监控开关不限制推理框架选卡。
	live, stale := a.LiveGPU.Latest(time.Now())
	req, err := a.recommendInput(ctx, in.recommendationRequest, live, stale)
	if err != nil {
		return nil, err
	}
	if estimate {
		return a.Recommend.EstimateCustom(ctx, recommend.EstimateInput{RecommendInput: req, Args: in.Args, Env: in.Env})
	}
	return a.Recommend.Recommend(ctx, req)
}

type createInstanceRequest struct {
	Config                 *instance.InstanceConfig `json:"config"`
	Summary                string                   `json:"summary"`
	ExpectedSnapshotTS     int64                    `json:"expected_snapshot_ts"`
	ExpectedFreeVRAMBytes  *uint64                  `json:"expected_free_vram_bytes"`
	ExpectedPerGPUFree     map[string]uint64        `json:"expected_per_gpu_free"`
	ExpectedSelectedGPUIDs []string                 `json:"expected_selected_gpu_ids"`
	IgnoreResourceWarning  bool                     `json:"ignore_resource_warning"`
	retryID                string
	isRestart              bool
}

type resourceChangedError struct {
	Reason                string                           `json:"reason,omitempty"`
	PreviousFreeVRAMBytes uint64                           `json:"previous_free_vram_bytes"`
	CurrentFreeVRAMBytes  uint64                           `json:"current_free_vram_bytes"`
	DeltaBytes            int64                            `json:"delta_bytes"`
	SnapshotStale         bool                             `json:"snapshot_stale,omitempty"`
	PerGPUChanges         []recommend.PerGPUResourceChange `json:"per_gpu_changes,omitempty"`
	Estimate              *recommend.EstimateResponse      `json:"estimate,omitempty"`
}

func (r *resourceChangedError) Error() string {
	if r.Reason != "" {
		return r.Reason
	}
	if r.SnapshotStale {
		return "本机显卡快照已过期或暂不可用，请重新计算后再确认开启生产"
	}
	if r.DeltaBytes == 0 && len(r.PerGPUChanges) == 0 {
		return "本机资源不足或选卡已变化，请核对最新估算后再确认开启生产"
	}
	return "本机可用显存已发生明显变化，请核对最新估算后再确认开启生产"
}

type pendingLaunch struct {
	instanceID    string
	submitting    bool // 启动作业尚未返回，不能按启动前的停止状态释放预留。
	reuseExisting bool // 复用已有生产实例编号的启动/重启，须等到本次启动后采集的新采样才能抵扣匿名内存。
	unverified    bool
	perGPU        map[string]uint64
	ramBytes      uint64
	snapshotTS    int64
	ramReadyTS    int64
	doneAt        int64
	maxWaitUntil  time.Time
}

func (a *Server) clearLaunchReservation(id string) {
	a.launchCheckMu.Lock()
	defer a.launchCheckMu.Unlock()
	a.pendingLaunches = slices.DeleteFunc(a.pendingLaunches, func(p *pendingLaunch) bool {
		return p.instanceID == id && !p.submitting
	})
}

func (a *Server) launchSnapshot(ctx context.Context) (telemetry.LiveGPUSnapshot, bool, []*pendingLaunch) {
	// 查询 systemd 可能等待日志或连接恢复，不能占着复检锁。
	states := make(map[*pendingLaunch]string)
	a.launchCheckMu.Lock()
	for _, p := range a.pendingLaunches {
		if p.submitting || p.instanceID == "" || p.doneAt > 0 && !p.unverified {
			continue
		}
		if a.Instances != nil && !a.Instances.HasActiveLaunch(p.instanceID) {
			states[p] = ""
		}
	}
	a.launchCheckMu.Unlock()
	for p := range states {
		if st, err := a.Instances.Status(ctx, p.instanceID); err == nil {
			states[p] = st.State
		}
	}
	a.launchCheckMu.Lock()
	defer a.launchCheckMu.Unlock()
	live, stale := a.launchSnapshotLocked(states)
	return live, stale, slices.Clone(a.pendingLaunches)
}

func (a *Server) launchSnapshotLocked(states map[*pendingLaunch]string) (telemetry.LiveGPUSnapshot, bool) {
	now := time.Now()
	live, stale := a.LiveGPU.Latest(now)
	a.pendingLaunches = slices.DeleteFunc(a.pendingLaunches, func(p *pendingLaunch) bool {
		if p.submitting || (p.instanceID != "" && a.Instances != nil && a.Instances.HasActiveLaunch(p.instanceID)) {
			return false
		}
		if !now.Before(p.maxWaitUntil) {
			return true
		}
		if p.instanceID == "" {
			return false
		}
		switch states[p] {
		case "failed", "stopped":
			return true
		case "running":
			if p.doneAt == 0 {
				// 快照时间是采集开始时刻，就绪前开始的采集可能尚未发布。
				p.doneAt = max(time.Now().UnixMilli(), live.UpdatedAt, p.snapshotTS)
			}
		}
		return p.doneAt > 0 && len(live.Cards) > 0 && live.UpdatedAt > p.doneAt
	})
	return live, stale || len(live.Cards) == 0 || live.UpdatedAt == 0
}

func sub(a, b uint64) uint64 { return a - min(a, b) }

func applyLaunchVRAM(req *recommend.RecommendInput, pending []*pendingLaunch, restartID string) (reclaimIncomplete bool) {
	if len(pending) == 0 && restartID == "" {
		return false
	}
	live := &req.Live
	reclaimIncomplete = restartID != "" && live.OwnershipIncomplete
	live.Cards = slices.Clone(live.Cards)
	req.ConcurrentFreeVRAM = make(map[string]uint64, len(live.Cards))
	for i := range live.Cards {
		card := &live.Cards[i]
		id := cmp.Or(card.StableID, strconv.Itoa(card.Index))
		observed := make(map[string]uint64)
		seen := make(map[int]bool)
		for _, proc := range card.Processes {
			if proc.InstanceID == "" {
				continue
			}
			if proc.VRAMMissing {
				reclaimIncomplete = reclaimIncomplete || proc.InstanceID == restartID
				continue
			}
			if proc.PID > 0 && seen[proc.PID] {
				continue
			}
			seen[proc.PID] = true
			observed[proc.InstanceID] += proc.UsedVRAMBytes
		}
		// 旧进程先退出，未封顶的静态池还可能在其他启动占用显存前分配。
		req.ConcurrentFreeVRAM[id] = card.FreeVRAMBytes + observed[restartID]
		for _, p := range pending {
			card.FreeVRAMBytes = sub(card.FreeVRAMBytes, sub(p.perGPU[id], observed[p.instanceID]))
		}
	}
	return reclaimIncomplete
}

func (a *Server) recommendationModel(ctx context.Context, fw, path string, companions []string) (modelmeta.ModelMetadata, error) {
	if fw == framework.FrameworkStrata {
		// 推荐配置会直接读取 Strata 模型配置，不把它当成 GGUF 权重。
		return modelmeta.ModelMetadata{ModelPath: path}, nil
	}
	return a.ModelParser.Parse(ctx, path, companions, modelmeta.ParseOptions{KTransformersMode: fw == framework.FrameworkKTransformers})
}

func (a *Server) estimateConfig(ctx context.Context, req recommend.RecommendInput, cfg instance.InstanceConfig) (*recommend.EstimateResponse, error) {
	est, err := a.Recommend.EstimateCustom(ctx, recommend.EstimateInput{RecommendInput: req, Args: cfg.Args, Env: cfg.Env})
	if err != nil {
		return nil, err
	}
	return &est, nil
}

func (a *Server) checkLaunchConflict(id string, pending []*pendingLaunch) error {
	if id == "" {
		return nil
	}
	if a.Instances.HasActiveLaunch(id) || slices.ContainsFunc(pending, func(p *pendingLaunch) bool { return p.instanceID == id && p.submitting }) {
		return &instance.ConflictError{Owner: "实例正在启动加载中"}
	}
	return nil
}

func (a *Server) checkAndReserveLaunchResources(ctx context.Context, in createInstanceRequest) (bind func(instID, state string), release func(), err error) {
	hasBaseline := len(in.ExpectedPerGPUFree) > 0 || in.ExpectedFreeVRAMBytes != nil || in.ExpectedSnapshotTS > 0 || len(in.ExpectedSelectedGPUIDs) > 0
	live, stale, pending := a.launchSnapshot(ctx)
	if a.Recommend == nil || a.LiveGPU == nil {
		if !hasBaseline && len(pending) == 0 {
			return nil, nil, nil
		}
		return nil, nil, &resourceChangedError{SnapshotStale: true}
	}
	if err := a.checkLaunchConflict(in.retryID, pending); err != nil {
		return nil, nil, err
	}
	cfg := in.Config
	base, prepErr := a.recommendBase(ctx, recommendationRequest{
		FrameworkVersionID: cfg.FrameworkVersionID, ModelPath: cfg.ModelPath, CompanionPaths: cfg.CompanionPaths, WorkingDir: cfg.WorkingDir,
	})
	// 已有生产实例会在启动预检时重新探测框架版本，探测失败的旧记录不应阻止重试。
	if prepErr == nil {
		base.Model, prepErr = a.recommendationModel(ctx, base.Version.Framework, base.ModelPath, base.CompanionPaths)
	} else if in.retryID == "" || !in.IgnoreResourceWarning {
		return nil, nil, prepErr
	}
	var restartID string
	if in.isRestart && (base.Version.Framework == framework.FrameworkSGLang || base.Version.Framework == framework.FrameworkKTransformers || base.Version.Framework == framework.FrameworkStrata) {
		restartID = in.retryID
	}
	for {
		// 每次重试都重读本机可用内存和同一轮采样的匿名内存。
		base.Live, base.SnapshotStale = live, stale
		raw, err := a.withResources(ctx, base)
		if err != nil && !in.IgnoreResourceWarning {
			return nil, nil, err
		}
		req := raw
		reclaimIncomplete := applyLaunchVRAM(&req, pending, restartID)
		unverified := false
		for _, p := range pending {
			unverified = unverified || p.unverified
			var observedRAM uint64
			if !p.reuseExisting || (!p.submitting && p.ramReadyTS > 0 && live.UpdatedAt > p.ramReadyTS) {
				observedRAM = req.InstanceRAMBytes[p.instanceID]
			}
			remaining := sub(p.ramBytes, observedRAM)
			req.Host.Memory.AvailableBytes = sub(req.Host.Memory.AvailableBytes, remaining)
		}
		var est, before *recommend.EstimateResponse
		if err == nil && prepErr == nil && (!stale || !in.IgnoreResourceWarning) {
			est, err = a.estimateConfig(ctx, req, *cfg)
			if est != nil && reclaimIncomplete && !slices.ContainsFunc(cfg.Args, func(arg instance.ArgEntry) bool {
				return arg.Flag == "--max-total-tokens" && arg.Value != ""
			}) {
				est.BudgetIncomplete = true
			}
		}
		if !in.IgnoreResourceWarning && !stale && !unverified && len(pending) > 0 && est != nil && !est.Fit && !req.MemoryUnavailable {
			before, err = a.estimateConfig(ctx, raw, *cfg)
		}
		if ctx.Err() != nil {
			return nil, nil, ctx.Err()
		}
		// 估算会查校准记录、模拟腾挪。锁外算完后再核对快照和预留是否仍是同一批。
		a.launchCheckMu.Lock()
		current, expired := a.launchSnapshotLocked(nil)
		if expired != stale || current.UpdatedAt != live.UpdatedAt || !slices.Equal(pending, a.pendingLaunches) {
			a.launchCheckMu.Unlock()
			live, stale, pending = a.launchSnapshot(ctx)
			continue
		}
		defer a.launchCheckMu.Unlock()
		if !in.IgnoreResourceWarning {
			switch {
			case unverified:
				return nil, nil, &resourceChangedError{Reason: "本机存在无法核实资源占用的启动中生产实例，请等待其加载完成或核对后再确认开启生产", SnapshotStale: stale, Estimate: est}
			case stale || in.ExpectedSnapshotTS > 0 && time.Now().UnixMilli()-in.ExpectedSnapshotTS > 6000:
				return nil, nil, &resourceChangedError{SnapshotStale: true, Estimate: est}
			case prepErr != nil:
				return nil, nil, &resourceChangedError{Reason: "无法解析模型权重或完成资源复检，请核对后再确认开启生产：" + safeReason(prepErr.Error())}
			case req.MemoryUnavailable:
				return nil, nil, &resourceChangedError{Estimate: est}
			}
			if conflict := in.checkLaunchBudget(req.Live, est, before); conflict != nil {
				return nil, nil, conflict
			}
			if err != nil {
				return nil, nil, err
			}
		}
		if id := in.retryID; id != "" {
			// 重复点击不能撤掉仍在加载的那次预留。
			if err := a.checkLaunchConflict(id, pending); err != nil {
				return nil, nil, err
			}
			a.pendingLaunches = slices.DeleteFunc(a.pendingLaunches, func(p *pendingLaunch) bool { return p.instanceID == id })
		}
		defaults := framework.DefaultRestartPolicy(base.Version.Framework)
		healthTimeout := cmp.Or(cfg.RestartPolicy.HealthTimeoutSec, defaults.HealthTimeoutSec)
		wait := max(2*time.Minute, time.Duration(healthTimeout)*time.Second+time.Minute)
		if in.isRestart {
			stopTimeout := cmp.Or(cfg.RestartPolicy.TimeoutStopSec, defaults.TimeoutStopSec)
			wait = time.Duration(stopTimeout+healthTimeout)*time.Second + 2*time.Minute
		}
		bind, release = a.reserveLaunchLocked(live.UpdatedAt, in.retryID, est, wait)
		return bind, release, nil
	}
}

func (a *Server) reserveLaunchLocked(ts int64, retryID string, est *recommend.EstimateResponse, wait time.Duration) (bind func(string, string), release func()) {
	res := &pendingLaunch{
		instanceID: retryID, submitting: true, reuseExisting: retryID != "", unverified: est == nil || est.BudgetIncomplete,
		snapshotTS: ts, maxWaitUntil: time.Now().Add(wait),
	}
	if est != nil {
		u := est.Usage
		res.ramBytes = u.RAMWeightsBytes + u.RAMPinnedBytes + u.RAMKVBytes + u.RAMOverheadBytes
		res.perGPU = make(map[string]uint64)
		for _, card := range est.PerGPU {
			// 与 recommend.gpu.margin 一致，每张卡只留一次安全余量。
			if card.NeededVRAMBytes > 0 {
				margin := max(recommend.GiB, (card.TotalVRAMBytes+19)/20)
				res.perGPU[card.StableID] = sub(card.NeededVRAMBytes, margin)
			}
		}
	}
	a.pendingLaunches = append(a.pendingLaunches, res)
	bind = func(instID, state string) {
		a.launchCheckMu.Lock()
		defer a.launchCheckMu.Unlock()
		i := slices.Index(a.pendingLaunches, res)
		if i < 0 {
			return
		}
		// 替换指针，让正在锁外估算的请求识别绑定变化并重算。
		bound := *res
		bound.submitting = false
		bound.instanceID = instID
		bound.maxWaitUntil = time.Now().Add(max(10*time.Minute, wait))
		latest, _ := a.LiveGPU.Latest(time.Now())
		nowTS := max(time.Now().UnixMilli(), latest.UpdatedAt, bound.snapshotTS)
		if bound.reuseExisting {
			bound.ramReadyTS = nowTS
		}
		if state == "running" {
			bound.doneAt = nowTS
		}
		res = &bound
		a.pendingLaunches[i] = res
	}
	release = func() {
		a.launchCheckMu.Lock()
		a.pendingLaunches = slices.DeleteFunc(a.pendingLaunches, func(p *pendingLaunch) bool { return p == res })
		a.launchCheckMu.Unlock()
	}
	return bind, release
}

func (in createInstanceRequest) checkLaunchBudget(live telemetry.LiveGPUSnapshot, est, before *recommend.EstimateResponse) error {
	var selected []string
	if est != nil {
		selected = est.SelectedGPUIDs
	}
	r := &resourceChangedError{Estimate: est}
	var changed bool
	if len(in.ExpectedPerGPUFree) > 0 {
		changed, r.PerGPUChanges, r.PreviousFreeVRAMBytes, r.CurrentFreeVRAMBytes, r.DeltaBytes = recommend.CheckPerGPUResourceDelta(in.ExpectedPerGPUFree, selected, live)
	} else if in.ExpectedFreeVRAMBytes != nil {
		r.PreviousFreeVRAMBytes = *in.ExpectedFreeVRAMBytes
		changed, r.CurrentFreeVRAMBytes, r.DeltaBytes = recommend.CheckResourceDelta(*in.ExpectedFreeVRAMBytes, live)
	}
	if changed || est != nil && !recommend.CheckSelectedGPUOrder(in.ExpectedSelectedGPUIDs, est.SelectedGPUIDs) {
		return r
	}
	if before == nil || !before.Fit {
		if est != nil && !est.Fit {
			return r
		}
		return nil
	}
	// 即使差值未超过阈值，也要解释为什么扣除预留后草稿放不下了。
	for i, card := range est.PerGPU {
		if card.NeededVRAMBytes == 0 {
			continue
		}
		prev := before.PerGPU[i].FreeVRAMBytes
		if len(in.ExpectedPerGPUFree) == 0 && in.ExpectedFreeVRAMBytes == nil {
			r.PreviousFreeVRAMBytes += prev
			r.CurrentFreeVRAMBytes += card.FreeVRAMBytes
		}
		if prev > card.FreeVRAMBytes {
			r.PerGPUChanges = append(r.PerGPUChanges, recommend.PerGPUResourceChange{StableID: card.StableID, Name: card.Name,
				PreviousFreeVRAMBytes: prev, CurrentFreeVRAMBytes: card.FreeVRAMBytes, DeltaBytes: int64(card.FreeVRAMBytes) - int64(prev)})
		}
	}
	r.DeltaBytes = int64(r.CurrentFreeVRAMBytes) - int64(r.PreviousFreeVRAMBytes)
	return r
}

func (a *Server) diagnoseInstanceOOM(ctx context.Context, i instance.Instance, st instance.RuntimeStatus) recommend.OOMDiagnosis {
	diagInv := cmp.Or(st.FailedInvocationID, st.InvocationID)
	in := recommend.OOMDiagnoseInput{InvocationID: diagInv}
	if st.State != "failed" {
		return recommend.DiagnoseOOM(in)
	}
	diagCfg := i.Config
	if st.FailedConfig != nil {
		diagCfg = *st.FailedConfig
	}
	staleRevision := st.FailedRevisionID != "" && st.FailedRevisionID != i.CurrentRevisionID
	canRead := !st.NeedsReview || st.FailedInvocationID != "" && st.FailedInvocationID == st.InvocationID
	in.OOMKillDelta, in.Config, in.Logs = st.OOMKillDelta, diagCfg, st.Reason
	if st.TailLogsFromInvocation {
		in.Logs = st.TailLogs + "\n" + st.Reason
	} else if canRead && diagInv != "" && a.Instances != nil {
		if logs, ok := a.Instances.InvocationLogsStrict(ctx, i.UnitName, diagInv); ok {
			in.Logs = logs + "\n" + st.Reason
		}
	}
	in.FrameworkVersion, _ = a.Registry.Get(ctx, diagCfg.FrameworkVersionID)
	d := recommend.DiagnoseOOM(in)
	if d.Kind == recommend.OOMNone {
		return d
	}
	path, companions := diagCfg.ModelPaths()
	meta, err := a.recommendationModel(ctx, in.FrameworkVersion.Framework, path, companions)
	if err == nil && a.Recommend != nil && a.LiveGPU != nil {
		live, stale := a.LiveGPU.Latest(time.Now())
		if !stale && len(live.Cards) > 0 {
			req, err := a.withResources(ctx, recommend.RecommendInput{Version: in.FrameworkVersion, Model: meta, Live: live})
			if err == nil {
				in.Estimate, _ = a.estimateConfig(ctx, req, diagCfg)
			}
		}
	}
	if err == nil {
		in.LayerCount = meta.LayerCount
		d = recommend.DiagnoseOOM(in)
	}
	if staleRevision {
		d.Summary = "以下诊断基于上一失败修订，当前草稿配置已变更，请核对差异后再决定是否回填。" + d.Summary
	}
	return d
}

func (a *Server) instanceInfo(ctx context.Context, i instance.Instance, st instance.RuntimeStatus) object {
	if st.State == "failed" {
		if diag := a.diagnoseInstanceOOM(ctx, i, st); diag.Kind != recommend.OOMNone {
			st.OOMDiagnosis = diag
		}
	}
	clean(&i.Config)
	action := framework.NextStartAction(i.NextStartBlockedReason)
	i.NextStartBlockedReason = safeReason(i.NextStartBlockedReason)
	info := object{"instance": i, "status": status(st)}
	if action != "" {
		info["next_start_action"] = action
	}
	if strings.EqualFold(filepath.Ext(i.Config.ModelPath), ".json") {
		if model, err := framework.LoadStrataModel(i.Config.ModelPath); err == nil {
			info["strata"] = object{"engine": model.Engine, "context_flag": model.ContextFlag()}
		}
	}
	return info
}

package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/ctl"
	"local-llm-monitor/internal/entry"
	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/httpapi"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/modelmeta"
	"local-llm-monitor/internal/platform"
	"local-llm-monitor/internal/recommend"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/strata"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/takeover"
	"local-llm-monitor/internal/telemetry"
)

func readCgroupOOMKill(cg string) (uint64, error) {
	return telemetry.ReadCgroupOOMKill("/sys/fs/cgroup", cg)
}

func strataDirs(p platform.Paths) framework.StrataDirs {
	return framework.StrataDirs{Base: filepath.Join(p.DataDir, "strata")}
}

func services(p platform.Paths, db *store.Store, m systemd.Manager, exe string) (*instance.Service, *takeover.Switcher, error) {
	cat, err := framework.LoadParamCatalog("llama.cpp")
	if err != nil {
		return nil, nil, err
	}
	registry := framework.NewRegistry(db, cat)
	locker := instance.NewOpLocker()
	instances := instance.NewService(instance.Deps{
		Store: db, Registry: registry, Catalog: cat, Manager: m, Locker: locker, StrataDirs: strataDirs(p),
		UnitDir: p.SystemdUserDir, ToolBinaryPath: exe, RuntimeRootDir: filepath.Dir(p.RuntimeDir),
		ReadCgroupOOMKill: readCgroupOOMKill,
		ReservedListeners: func(ctx context.Context) ([]string, string, error) {
			return httpapi.ReservedListeners(ctx, db, localPort)
		},
		CheckPortFree: func(host string, port int) (bool, error) {
			return takeover.CheckPortFree("/proc", host, port)
		},
		CheckPortFreeForCgroup: func(host string, port int, excludeCgroup string) (bool, error) {
			return takeover.CheckPortFreeExcludingCgroup("/proc", "/sys/fs/cgroup", host, port, excludeCgroup)
		},
	})
	sw := takeover.NewSwitcher(takeover.SwitchDeps{DiscoverDeps: takeover.DiscoverDeps{Store: db, Manager: m}, Registry: registry, Instances: instances, Locker: locker})
	return instances, sw, nil
}

func serve(parent context.Context, p platform.Paths, port int) error {
	lock, err := platform.AcquireLock(p.LockPath)
	if err != nil {
		return err
	}
	defer lock.Release()
	if err = lock.CleanStaleSocket(p.ControlSocketPath); err != nil {
		return err
	}
	db, err := store.Open(p.DBPath)
	if err != nil {
		return err
	}
	defer db.Close()
	broker := telemetry.NewEventBroker(db)
	am, err := auth.NewManager(parent, p, db, broker.DisconnectGeneration)
	if err != nil {
		return err
	}
	m, err := systemd.NewManager(parent)
	if err != nil {
		return err
	}
	defer m.Close()
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	instances, sw, err := services(p, db, m, exe)
	if err != nil {
		return err
	}
	if err = instances.ReconcileUnitsOnStart(parent); err != nil {
		return fmt.Errorf("启动时核对单元文件失败：%w", err)
	}
	jobs, err := sw.RecoverPendingJobs(parent)
	for _, job := range jobs {
		if job.ErrorMessage != "" {
			slog.Warn("切换任务恢复结果", "job", job.ID, "state", job.State, "message", job.ErrorMessage)
		}
	}
	if err != nil {
		return errors.New("未完成的切换任务恢复失败，请检查本机服务状态")
	}
	probe := hostprobe.NewProber(hostprobe.Config{})
	dirs := &framework.FrameworkDirManager{Store: db, Paths: p}
	downloader := &framework.Downloader{Dirs: dirs, Registry: sw.Registry, Host: probe}
	if err = downloader.RecoverOnStart(parent); err != nil {
		return fmt.Errorf("恢复数据库中的下载任务失败：%w", err)
	}
	defer downloader.Close()
	models := &strata.Manager{Store: db, Dirs: strataDirs(p), Registry: sw.Registry, Host: probe, Engines: downloader}
	if err = models.Start(parent); err != nil {
		return fmt.Errorf("恢复 Strata 模型准备任务失败：%w", err)
	}
	defer models.Close()
	liveGPU := &telemetry.LiveGPUStore{}
	entryManager := &entry.Manager{Store: db, Instances: instances, Units: m, Locker: sw.Locker, Paths: p, Binary: exe, Version: version}
	api := httpapi.NewServer(httpapi.Deps{Version: version, Auth: am, Store: db, Broker: broker, LiveGPU: liveGPU, Host: probe, Registry: sw.Registry, Instances: instances, Switcher: sw,
		Entry:             entryManager,
		ReadCgroupOOMKill: readCgroupOOMKill,
		FrameworksDir:     dirs, Downloader: downloader, Strata: models, Discoverer: framework.NewDiscoverer(dirs, sw.Registry)})
	api.Recommend.StrataFit = models.Fit
	if err = api.Start(parent, port); err != nil {
		return err
	}
	defer api.Close()
	scheduler := newTelemetryScheduler(api, m)
	follower := telemetry.NewLogFollower(telemetry.LogFollowerDeps{Store: db})
	ctx, cancel := context.WithCancel(parent)
	var wg sync.WaitGroup
	defer wg.Wait()
	defer cancel()
	scheduler.OnIdleStableTry = queueIdleCalibrations(ctx, &wg, func(ctx context.Context, obs telemetry.IdleResourceObservation) error {
		return recordIdleCalibration(ctx, sw.Registry, api.Recommend, instances, probe.Snapshot(), liveGPU, api.ProbeMemory, obs)
	})
	wg.Go(sw.Registry.StartBackgroundRefresh(ctx))
	wg.Go(func() {
		if _, err := probe.ProbeAll(ctx); err != nil && ctx.Err() == nil {
			slog.Warn("本机硬件探测失败")
		}
	})
	wg.Go(func() { api.Management.Run(ctx) })
	wg.Go(func() { api.Management.RunAlerts(ctx) })
	wg.Go(func() { scheduler.Run(ctx) })
	wg.Go(func() {
		if follower.Run(ctx) != nil && ctx.Err() == nil {
			slog.Warn("日志采集已停止")
		}
	})
	return ctl.Serve(ctx, p.ControlSocketPath, ctl.Handler(api, port, version))
}

func newTelemetryScheduler(api *httpapi.Server, m systemd.Manager) *telemetry.Scheduler {
	instances := api.Instances
	collector := telemetry.NewInstanceCollector(telemetry.InstanceCollectorDeps{
		CheckPortOwner: func(ctx context.Context, host string, port int, cg string) error {
			return takeover.VerifyPortOwnedByCgroup("/proc", "/sys/fs/cgroup", host, port, cg)
		},
		ResolveFramework: func(ctx context.Context, versionID string) (string, error) {
			v, err := api.Registry.Get(ctx, versionID)
			return v.Framework, err
		},
	})
	return &telemetry.Scheduler{
		Store: api.Store, Host: telemetry.NewHostCollector(telemetry.HostCollectorDeps{}), Snapshot: api.Host.Snapshot,
		Instances: collector, Broker: api.Broker, LiveGPU: api.LiveGPU,
		List: instances.List, Properties: m.GetUnitProperties, HasActiveLaunch: instances.HasActiveLaunch,
	}
}

func queueIdleCalibrations(ctx context.Context, wg *sync.WaitGroup, record func(context.Context, telemetry.IdleResourceObservation) error) func(context.Context, telemetry.IdleResourceObservation) bool {
	queue := make(chan telemetry.IdleResourceObservation, 16)
	wg.Go(func() {
		for {
			select {
			case <-ctx.Done():
				return
			case obs := <-queue:
				job, cancel := context.WithTimeout(ctx, 5*time.Second)
				err := record(job, obs)
				cancel()
				if err != nil && ctx.Err() == nil {
					slog.Warn("记录生产实例空载校准失败", "instance", obs.Instance.ID, "error", auth.ScrubText(err.Error()))
				}
			}
		}
	})
	return func(_ context.Context, obs telemetry.IdleResourceObservation) bool {
		select {
		case queue <- obs:
			return true
		default:
			slog.Warn("空载校准队列已满，跳过本次采样", "instance", obs.Instance.ID)
			return false
		}
	}
}

func recordIdleCalibration(ctx context.Context, registry *framework.Registry, svc *recommend.Service, instances *instance.Service, snap hostprobe.HostSnapshot, liveGPU *telemetry.LiveGPUStore, probeMemory func() (hostprobe.MemoryInfo, error), obs telemetry.IdleResourceObservation) error {
	if snap.System.IsWSL2 {
		return nil
	}
	matchesRevision := func(i instance.Instance) bool {
		return i.CurrentRevisionID == obs.RevisionID && (i.LastHealthyRevisionID == "" || i.LastHealthyRevisionID == obs.RevisionID)
	}
	if obs.RevisionID != "" && (instances == nil || !matchesRevision(obs.Instance)) {
		return nil
	}
	live, stale := liveGPU.Latest(time.Now())
	if stale || len(live.Cards) == 0 || live.UpdatedAt == 0 {
		return nil
	}
	cfg := obs.Instance.Config
	v, err := registry.Get(ctx, cfg.FrameworkVersionID)
	if err != nil {
		return err
	}
	if v.Framework == framework.FrameworkStrata {
		// Strata 使用控制包的估算，没有按张量计算的校准基线。
		return nil
	}
	catalog, err := registry.CatalogFor(v.Framework)
	if err != nil {
		return err
	}
	has := func(flag string) bool {
		return slices.ContainsFunc(cfg.Args, func(arg instance.ArgEntry) bool {
			def, ok := catalog.Lookup(arg.Flag)
			return ok && def.Canonical == flag && arg.Value != ""
		})
	}
	switch v.Framework {
	case framework.FrameworkSGLang, framework.FrameworkKTransformers:
		// 未封顶的静态池依赖加载前的空闲显存，不能拿加载后的读数反推。
		if !has("--max-total-tokens") || !has("--mem-fraction-static") {
			return nil
		}
	case framework.FrameworkVLLM:
		if !has("--gpu-memory-utilization") {
			return nil
		}
	}
	path, companions := cfg.ModelPaths()
	meta, err := svc.Parser.Parse(ctx, path, companions, modelmeta.ParseOptions{KTransformersMode: v.Framework == framework.FrameworkKTransformers})
	if err != nil {
		return err
	}
	if meta.UnknownArchitecture || meta.Confidence == modelmeta.ConfidenceLow {
		return nil
	}
	snap.Memory, err = probeMemory()
	if err != nil {
		return nil
	}
	// 不读历史校准，避免把上次的修正计入本次基线。
	baselineSvc := recommend.Service{Parser: svc.Parser}
	est, err := baselineSvc.EstimateCustom(ctx, recommend.EstimateInput{
		RecommendInput: recommend.RecommendInput{Version: v, Model: meta, Host: snap, Live: live},
		Args:           cfg.Args, Env: cfg.Env,
	})
	if err != nil || est.SnapshotStale || est.Confidence == modelmeta.ConfidenceLow {
		return nil
	}
	// 排队或解析模型期间，生产实例可能已经重启，或只保存了新修订。
	if obs.RevisionID != "" {
		st, err := instances.Status(ctx, obs.Instance.ID)
		if err != nil || st.State != "running" || st.InvocationID != obs.InvocationID {
			return err
		}
		latest, err := instances.Get(ctx, obs.Instance.ID)
		if err != nil || !matchesRevision(latest) {
			return err
		}
		if st.MainPID != 0 && instances.CompareRuntimeCmdline(ctx, latest, st.MainPID) != nil {
			return nil
		}
	}
	u := est.Usage
	return recommend.RecordCalibration(ctx, svc.Store, store.CalibrationRecord{
		HardwareKey: recommend.HardwareKey(snap), Framework: v.Framework, FrameworkDigest: v.BinaryDigest,
		ModelFingerprint: meta.Fingerprint, QuantKey: meta.Quantization, ParamsKey: recommend.CalibrationParamsKeyWithCards(v.Framework, cfg.Args, cfg.Env, len(est.SelectedGPUIDs)),
		InstanceID: obs.Instance.ID, InvocationID: obs.InvocationID, CreatedAt: obs.ObservedAt,
		PredictedVRAMBytes: int64(u.VRAMWeightsBytes + u.VRAMKVBytes + u.VRAMOverheadBytes),
		PredictedRAMBytes:  int64(u.RAMWeightsBytes + u.RAMPinnedBytes + u.RAMKVBytes + u.RAMOverheadBytes),
		MeasuredVRAMBytes:  int64(obs.MeasuredVRAMBytes), MeasuredRAMBytes: int64(obs.MeasuredRAMBytes),
	})
}

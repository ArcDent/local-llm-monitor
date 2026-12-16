package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"sync"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/ctl"
	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/httpapi"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/platform"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/takeover"
	"local-llm-monitor/internal/telemetry"
)

func services(p platform.Paths, db *store.Store, m systemd.Manager, exe string) (*instance.Service, *takeover.Switcher, error) {
	cat, err := framework.LoadParamCatalog("llama.cpp")
	if err != nil {
		return nil, nil, err
	}
	registry := framework.NewRegistry(db, cat)
	locker := instance.NewOpLocker()
	instances := instance.NewService(instance.Deps{Store: db, Registry: registry, Catalog: cat, Manager: m, Locker: locker, UnitDir: p.SystemdUserDir, ToolBinaryPath: exe})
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
	liveGPU := &telemetry.LiveGPUStore{}
	api := httpapi.NewServer(httpapi.Deps{Auth: am, Store: db, Broker: broker, LiveGPU: liveGPU, Host: probe, Registry: sw.Registry, Instances: instances, Switcher: sw,
		FrameworksDir: dirs, Downloader: downloader, Discoverer: framework.NewDiscoverer(dirs, sw.Registry)})
	if err = api.Start(parent, port); err != nil {
		return err
	}
	defer api.Close()
	collector := telemetry.NewInstanceCollector(telemetry.InstanceCollectorDeps{CheckPortOwner: func(ctx context.Context, host string, port int, cg string) error {
		return takeover.VerifyPortOwnedByCgroup("/proc", "/sys/fs/cgroup", host, port, cg)
	}})
	scheduler := telemetry.Scheduler{Store: db, Host: telemetry.NewHostCollector(telemetry.HostCollectorDeps{}), Instances: collector, Broker: broker, LiveGPU: liveGPU, List: instances.List, Properties: m.GetUnitProperties}
	follower := telemetry.NewLogFollower(telemetry.LogFollowerDeps{Store: db})
	ctx, cancel := context.WithCancel(parent)
	var wg sync.WaitGroup
	defer wg.Wait()
	defer cancel()
	wg.Go(sw.Registry.StartBackgroundRefresh(ctx))
	wg.Go(func() {
		if _, err := probe.ProbeAll(ctx); err != nil && ctx.Err() == nil {
			slog.Warn("本机硬件探测失败")
		}
	})
	wg.Go(func() { scheduler.Run(ctx) })
	wg.Go(func() {
		if follower.Run(ctx) != nil && ctx.Err() == nil {
			slog.Warn("日志采集已停止")
		}
	})
	return ctl.Serve(ctx, p.ControlSocketPath, ctl.Handler(api, port))
}

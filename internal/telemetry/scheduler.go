package telemetry

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/systemd"
)

type Scheduler struct {
	Store                 *store.Store
	Host                  *HostCollector
	Snapshot              func() hostprobe.HostSnapshot
	Instances             *InstanceCollector
	ResolveFramework      func(ctx context.Context, versionID string) (string, error)
	frameworks            sync.Map // 已登记的框架版本不会更换推理框架。
	Broker                *EventBroker
	LiveGPU               *LiveGPUStore
	liveOnce              sync.Once
	List                  func(context.Context, bool) ([]instance.Instance, error)
	Properties            func(context.Context, string) (systemd.UnitProperties, error)
	HasActiveLaunch       func(instanceID string) bool
	OnIdleStable          func(ctx context.Context, obs IdleResourceObservation)      // 样本提交并释放采样锁后同步调用。
	OnIdleStableTry       func(ctx context.Context, obs IdleResourceObservation) bool // 优先于 OnIdleStable，返回 false 时允许本次启动重新采样。
	mu                    sync.Mutex
	idleWindows           map[string]*idleWindow
	reportedInvocations   map[[2]string]bool // false 表示回调尚未返回，防止并发采集重复提交。
	series                map[[3]string]int64
	seenGPUs              []hostprobe.GPUInfo
	gpuMigrated           bool
	scope                 *recordedScope
	disconnected          bool
	lastTS, lastRequestID int64
}

func (s *Scheduler) gpuStore() *LiveGPUStore {
	s.liveOnce.Do(func() {
		if s.LiveGPU == nil {
			s.LiveGPU = &LiveGPUStore{}
		}
	})
	return s.LiveGPU
}

func (s *Scheduler) LatestGPUSnapshot(now time.Time) (LiveGPUSnapshot, bool) {
	return s.gpuStore().Latest(now)
}

func (s *Scheduler) lookupFramework(ctx context.Context, versionID string) (string, error) {
	if cached, ok := s.frameworks.Load(versionID); ok {
		return cached.(string), nil
	}
	var kind string
	if err := s.Store.DB().QueryRowContext(ctx, "SELECT framework FROM framework_versions WHERE id=?", versionID).Scan(&kind); err != nil {
		return "", err
	}
	s.frameworks.Store(versionID, kind)
	return kind, nil
}

func (s *Scheduler) CollectOnce(ctx context.Context, now time.Time) error {
	s.mu.Lock()
	onIdleStable := s.OnIdleStableTry
	if legacy := s.OnIdleStable; onIdleStable == nil && legacy != nil {
		onIdleStable = func(ctx context.Context, obs IdleResourceObservation) bool {
			legacy(ctx, obs)
			return true
		}
	}
	var observations []IdleResourceObservation
	defer func() {
		s.mu.Unlock()
		for _, obs := range observations {
			accepted := onIdleStable(ctx, obs)
			key := [2]string{obs.Instance.ID, obs.InvocationID}
			s.mu.Lock()
			if accepted {
				s.reportedInvocations[key] = true
			} else {
				delete(s.reportedInvocations, key)
			}
			s.mu.Unlock()
		}
	}()
	// 只续接本轮仍然空闲的窗口。采样失败或生产实例从列表中消失也会打断连续性。
	previous := s.idleWindows
	s.idleWindows = nil
	tick, cancel := context.WithTimeout(ctx, 1900*time.Millisecond)
	defer cancel()
	prefs, err := LoadGPUPreferences(tick, s.Store)
	if err != nil {
		return err
	}
	var wg sync.WaitGroup
	var host HostSample
	var hostErr error
	wg.Go(func() { host, hostErr = s.Host.CollectOnce(tick, now) })
	list, err := s.List(tick, false)
	resolve := s.ResolveFramework
	if s.Instances != nil && s.Instances.d.ResolveFramework != nil {
		resolve = s.Instances.d.ResolveFramework
	} else if resolve == nil && s.Store != nil {
		resolve = s.lookupFramework
	}
	samples := make([]InstanceSample, len(list))
	states := make([]string, len(list))
	var invocations []string
	if onIdleStable != nil {
		invocations = make([]string, len(list))
	}
	for i, inst := range list {
		wg.Go(func() {
			p, err := s.Properties(tick, inst.UnitName)
			if err != nil {
				reason := "无法读取服务状态"
				if errors.Is(err, systemd.ErrDisconnected) {
					reason = "systemd 连接断开，正在重连"
					states[i] = "disconnected"
				}
				samples[i] = InstanceSample{InstanceID: inst.ID, Missing: true, Reason: reason}
				return
			}
			if p.ActiveState != "active" && p.ActiveState != "activating" {
				return
			}
			if p.ActiveState == "activating" || (s.HasActiveLaunch != nil && s.HasActiveLaunch(inst.ID)) {
				states[i] = "starting"
			} else {
				states[i] = "running"
				if onIdleStable != nil {
					invocations[i] = p.InvocationID
				}
			}
			// 先并发采集控制组和框架指标，等整机探测结束再按 PID 归属显存。
			samples[i], _ = s.Instances.collectOnce(tick, inst, p, nil, now, resolve)
		})
	}
	wg.Wait()
	if len(list) > 0 {
		lost := slices.Contains(states, "disconnected")
		if lost != s.disconnected {
			if lost {
				slog.Warn("采集无法读取服务状态，systemd 连接断开，正在重连")
			} else {
				slog.Info("采集已恢复读取 systemd 服务状态")
			}
			s.disconnected = lost
		}
	}
	owners := map[int]ManagedGPUInstance{}
	ownershipIncomplete := err != nil
	for i, inst := range samples {
		if inst.InstanceID != "" {
			ownershipIncomplete = ownershipIncomplete || inst.pids == nil
			for pid := range inst.pids {
				owners[pid] = ManagedGPUInstance{inst.InstanceID, list[i].Label(), states[i], list[i].CurrentRevisionID}
			}
		}
	}
	live, monitoredGPUs := liveSnapshot(host, prefs, owners)
	live.OwnershipIncomplete = ownershipIncomplete
	var snap hostprobe.HostSnapshot
	if len(live.Cards) > 0 && s.Snapshot != nil {
		snap = s.Snapshot()
	}
	if !s.gpuMigrated && len(live.Cards) > 0 && (s.Snapshot == nil || snap.Ready) {
		if migrationErr := s.migrateGPU(ctx, live.Cards, snap.GPUs); migrationErr != nil {
			return errors.Join(hostErr, err, migrationErr)
		}
		s.series = nil
		s.gpuMigrated = true
	}
	if len(live.Cards) > 0 {
		known := mergeKnownGPUs(snap.GPUs, s.seenGPUs)
		live = live.withKnownGPUs(known, prefs)
	}
	live.InstanceStates = make(map[string]string, len(list))
	live.InstanceKVCacheTokens = make(map[string]int)
	for i, state := range states {
		if state != "" {
			live.InstanceStates[list[i].ID] = state
		}
		if samples[i].KVCacheTokens != nil {
			live.InstanceKVCacheTokens[list[i].ID] = *samples[i].KVCacheTokens
		}
	}
	if live.GPUScope.State != "ok" {
		monitoredGPUs = nil
	}
	active := samples[:0]
	if onIdleStable != nil {
		// 校准要用原下标找回生产实例和启动标识，不能原地压缩样本。
		active = make([]InstanceSample, 0, len(samples))
	}
	for i := range samples {
		if samples[i].InstanceID != "" {
			samples[i].VRAMBytes = processVRAM(monitoredGPUs, samples[i].pids, true)
			active = append(active, samples[i])
		}
	}
	allGPUs := host.GPUs
	host.GPUs = monitoredGPUs
	if recordErr := s.record(ctx, host, active, live); recordErr != nil {
		return errors.Join(hostErr, err, recordErr)
	}
	if onIdleStable != nil && err == nil {
		// 未监控的显卡也可能运行生产实例，漏报任意一张都不能用于校准。
		if live.OwnershipIncomplete || slices.ContainsFunc(live.Cards, func(c LiveGPUCard) bool {
			if !c.TelemetrySupported && c.TotalVRAMBytes == 0 && strings.EqualFold(c.Vendor, "AMD") {
				return false
			}
			return !c.TelemetrySupported || slices.ContainsFunc(c.Processes, func(p LiveGPUProcess) bool { return p.VRAMMissing })
		}) {
			allGPUs = nil
		}
		if s.reportedInvocations == nil {
			s.reportedInvocations = make(map[[2]string]bool)
		}
		for i, sample := range samples {
			key := [2]string{sample.InstanceID, invocations[i]}
			if _, seen := s.reportedInvocations[key]; states[i] != "running" || invocations[i] == "" || seen {
				continue
			}
			fullVRAM := processVRAM(allGPUs, sample.pids, true)
			if obs, ok := s.observeIdle(previous[sample.InstanceID], list[i], invocations[i], sample, fullVRAM); ok {
				s.reportedInvocations[key] = false
				observations = append(observations, obs)
			}
		}
	}
	return errors.Join(hostErr, err)
}
func asFloat(x *uint64) *float64 {
	if x == nil {
		return nil
	}
	return new(float64(*x))
}
func (s *Scheduler) record(ctx context.Context, h HostSample, instances []InstanceSample, live LiveGPUSnapshot) error {
	if s.series == nil {
		s.series = map[[3]string]int64{}
	}
	ev := Event{TS: h.TS, Unavailable: map[string]string{}, GPUScope: &live.GPUScope}
	var batch []store.Sample2s
	var err error
	kind, id := "host", "host"
	add := func(name string, v *float64, rate *Rate) {
		if err != nil {
			return
		}
		key := [3]string{kind, id, name}
		sid, ok := s.series[key]
		if !ok {
			sid, err = s.Store.EnsureSeries(ctx, kind, id, name)
			if err != nil {
				return
			}
			s.series[key] = sid
		}
		sample := store.Sample2s{TS: h.TS, SeriesID: sid, Value: v}
		// 极短的间隔合计可能舍入为 0 毫秒，不能把无穷值写进事件。
		if rate != nil && rate.DTMs > 0 {
			sample.Delta = &rate.Delta
			sample.DTMs = rate.DTMs
			v = new(rate.PerSecond())
		}
		sample.Missing = v == nil
		batch = append(batch, sample)
		ev.Metrics = append(ev.Metrics, Metric{kind, id, name, v, sample.Missing})
	}
	add("cpu_pct", h.CPUPct, nil)
	var used, available *float64
	if m := h.Memory; m != nil {
		used = new(float64(m.TotalBytes - m.AvailableBytes))
		available = asFloat(&m.AvailableBytes)
	}
	add("memory_used_bytes", used, nil)
	add("memory_available_bytes", available, nil)
	var otherVRAM *uint64
	if !live.OwnershipIncomplete {
		otherVRAM = OtherProcessVRAM(h.GPUs, instances)
	}
	add("other_vram_bytes", asFloat(otherVRAM), nil)
	cards := make(map[string]LiveGPUCard, len(live.Cards))
	for i, g := range live.Cards {
		key := GPUSeriesID(g.StableID, i)
		cards[key] = g
		info := hostprobe.GPUInfo{StableID: key, StableIDSource: g.StableIDSource, Index: g.Index, Vendor: g.Vendor, Name: g.Name, TotalVRAMBytes: g.TotalVRAMBytes}
		if i := slices.IndexFunc(s.seenGPUs, func(seen hostprobe.GPUInfo) bool { return seen.StableID == key }); i < 0 {
			s.seenGPUs = append(s.seenGPUs, info)
		} else if g.TelemetrySupported {
			s.seenGPUs[i] = info
		}
	}
	for _, seen := range s.seenGPUs {
		key := seen.StableID
		kind, id = "gpu", key
		var g LiveGPUCard
		var used, free *float64
		if c := cards[key]; c.TelemetrySupported && c.Monitored {
			g = c
			used = asFloat(&g.UsedVRAMBytes)
			free = asFloat(&g.FreeVRAMBytes)
		}
		add("utilization_pct", g.UtilizationPct, nil)
		add("temperature_c", g.TempC, nil)
		add("power_watts", g.PowerWatts, nil)
		add("vram_used_bytes", used, nil)
		add("vram_free_bytes", free, nil)
	}
	for _, inst := range instances {
		kind, id = "instance", inst.InstanceID
		if inst.Missing {
			ev.Unavailable[id] = inst.Reason
		}
		add("generation_throughput", nil, inst.GenerationThroughput)
		add("prompt_throughput", nil, inst.PromptThroughput)
		add("generation_speed", nil, inst.GenerationSpeed)
		add("requests_processing", inst.Processing, nil)
		add("requests_queued", inst.Queued, nil)
		add("kv_ratio", inst.KVRatio, nil)
		add("cpu_pct", inst.CPUPct, nil)
		add("memory_bytes", asFloat(inst.MemoryBytes), nil)
		add("memory_anon_bytes", asFloat(inst.MemoryAnonBytes), nil)
		add("vram_bytes", asFloat(inst.VRAMBytes), nil)
	}
	if err != nil {
		return err
	}
	// 先记录要合并的分钟，重启后只查这些分钟，不扫描全天秒级数据。
	if s.lastTS == 0 || h.TS/minuteMS != s.lastTS/minuteMS {
		if err := s.Store.SetSetting(ctx, pendingMinute(h.TS), "1"); err != nil {
			return err
		}
	}
	if err := s.writeWithGPUScope(ctx, h.TS, &live, func(tx *sql.Tx) error {
		if err := store.InsertSamples2sTx(ctx, tx, batch); err != nil {
			return err
		}
		return recordLatency(ctx, tx, instances, &ev)
	}); err != nil {
		return err
	}
	if s.lastTS == 0 {
		s.lastTS = h.TS - 2000
		if err := s.Store.DB().QueryRowContext(ctx, "SELECT coalesce(max(id),0) FROM requests WHERE finished_ts<=?", s.lastTS).Scan(&s.lastRequestID); err != nil {
			return err
		}
	}
	// 明细清空后 SQLite 会从头编号，记住的旧编号会挡住之后迟到的请求。
	var maxRequestID int64
	if err := s.Store.DB().QueryRowContext(ctx, "SELECT coalesce(max(id),0) FROM requests").Scan(&maxRequestID); err != nil {
		return err
	}
	if maxRequestID < s.lastRequestID {
		s.lastRequestID = 0
	}
	ev.LatencyUnavailable, err = latencyUnavailable(ctx, s.Store)
	if err != nil {
		return err
	}
	ev.Requests, err = readRequests(ctx, s.Store, s.lastTS+1, h.TS+1, &s.lastRequestID)
	if err != nil {
		return err
	}
	s.lastTS = h.TS
	s.gpuStore().Update(live)
	s.Broker.Publish(ev)
	return nil
}
func (s *Scheduler) maintain(ctx context.Context, now time.Time) error {
	a := Aggregator{Store: s.Store, Now: func() time.Time { return now }}
	rows, err := s.Store.DB().QueryContext(ctx, "SELECT key FROM settings WHERE key GLOB 'telemetry_minute:*' ORDER BY key")
	if err != nil {
		return err
	}
	defer rows.Close()
	var pending []int64
	for rows.Next() {
		var key string
		if err := rows.Scan(&key); err != nil {
			return err
		}
		ts, err := strconv.ParseInt(strings.TrimPrefix(key, "telemetry_minute:"), 10, 64)
		if err != nil {
			return err
		}
		if ts < now.UnixMilli() {
			pending = append(pending, ts)
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, ts := range pending {
		if err := a.RollupMinute(ctx, ts); err != nil {
			return err
		}
	}
	if now.Minute()%5 == 0 {
		return a.CleanupExpired(ctx, now, 500)
	}
	return nil
}
func (s *Scheduler) Run(ctx context.Context) error {
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	minutes := make(chan time.Time, 1)
	var wg sync.WaitGroup
	wg.Go(func() {
		for minute := range minutes {
			if err := s.maintain(ctx, minute); err != nil && ctx.Err() == nil {
				slog.Warn("分钟聚合或清理失败", "error", err)
			}
		}
	})
	defer func() { close(minutes); wg.Wait() }()
	last := time.Now().Truncate(time.Minute)
	minutes <- last
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case now := <-ticker.C:
			if minute := now.Truncate(time.Minute); minute.After(last) {
				select {
				case minutes <- minute:
					last = minute
				default:
				}
			}
			if err := s.CollectOnce(ctx, now); err != nil && ctx.Err() == nil {
				slog.Warn("采集周期有缺失", "error", err)
			}
		}
	}
}

func GPUSeriesID(stableID string, position int) string {
	return cmp.Or(stableID, strconv.Itoa(position))
}

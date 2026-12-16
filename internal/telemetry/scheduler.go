package telemetry

import (
	"context"
	"errors"
	"log/slog"
	"strconv"
	"strings"
	"sync"
	"time"

	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/systemd"
)

type Scheduler struct {
	Store                 *store.Store
	Host                  *HostCollector
	Instances             *InstanceCollector
	Broker                *EventBroker
	LiveGPU               *LiveGPUStore
	liveOnce              sync.Once
	List                  func(context.Context, bool) ([]instance.Instance, error)
	Properties            func(context.Context, string) (systemd.UnitProperties, error)
	mu                    sync.Mutex
	series                map[[3]string]int64
	gpuCount              int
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

func (s *Scheduler) CollectOnce(ctx context.Context, now time.Time) error {
	s.mu.Lock()
	defer s.mu.Unlock()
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
	samples := make([]InstanceSample, len(list))
	states := make([]string, len(list))
	for i, inst := range list {
		wg.Go(func() {
			p, err := s.Properties(tick, inst.UnitName)
			if err != nil {
				samples[i] = InstanceSample{InstanceID: inst.ID, Missing: true, Reason: "无法读取服务状态"}
				return
			}
			if p.ActiveState != "active" && p.ActiveState != "activating" {
				return
			}
			states[i] = "running"
			if p.ActiveState == "activating" {
				states[i] = "starting"
			}
			// 先并发采集控制组和框架指标，等整机探测结束再按 PID 归属显存。
			samples[i], _ = s.Instances.CollectOnce(tick, inst, p, nil, now)
		})
	}
	wg.Wait()
	owners := map[int]ManagedGPUInstance{}
	active := samples[:0]
	for i, inst := range samples {
		if inst.InstanceID != "" {
			for pid := range inst.pids {
				owners[pid] = ManagedGPUInstance{inst.InstanceID, list[i].Config.Name, states[i]}
			}
			active = append(active, inst)
		}
	}
	live, monitoredGPUs := liveSnapshot(host, prefs, owners)
	for i := range active {
		active[i].VRAMBytes = processVRAM(monitoredGPUs, active[i].pids, true)
	}
	host.GPUs = monitoredGPUs
	if recordErr := s.record(ctx, host, active, live); recordErr != nil {
		return errors.Join(hostErr, err, recordErr)
	}
	s.gpuStore().Update(live)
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
		if rate != nil {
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
	add("other_vram_bytes", asFloat(OtherProcessVRAM(h.GPUs, instances)), nil)
	// 序列沿用探测时的下标，不能在关闭一张卡后给其余卡重新编号。
	s.gpuCount = max(s.gpuCount, len(live.Cards))
	for i := range s.gpuCount {
		kind, id = "gpu", strconv.Itoa(i)
		var g LiveGPUCard
		var used, free *float64
		if i < len(live.Cards) && live.Cards[i].TelemetrySupported && live.Cards[i].Monitored {
			g = live.Cards[i]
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
	if err := s.Store.InsertSamples2s(ctx, batch); err != nil {
		return err
	}
	if s.lastTS == 0 {
		s.lastTS = h.TS - 2000
		if err := s.Store.DB().QueryRowContext(ctx, "SELECT coalesce(max(id),0) FROM requests WHERE finished_ts<=?", s.lastTS).Scan(&s.lastRequestID); err != nil {
			return err
		}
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
	s.Broker.Publish(ev)
	return nil
}
func (s *Scheduler) maintain(ctx context.Context, now time.Time) error {
	a := Aggregator{Store: s.Store}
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

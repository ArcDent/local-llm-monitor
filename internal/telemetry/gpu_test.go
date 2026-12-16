package telemetry

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"testing"
	"time"

	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/systemd"
)

func TestGPUPreferencesPatch(t *testing.T) {
	ctx, db := t.Context(), openStore(t)
	p, err := LoadGPUPreferences(ctx, db)
	check(t, err)
	if p.Items == nil || len(p.Items) != 0 || p.Revision != 0 || p.ChangedAt != 0 {
		t.Fatal(p)
	}
	var wg sync.WaitGroup
	for id, patch := range map[string]GPUPreferencePatch{
		"A": {Note: new(strings.Repeat("卡", 120))},
		"B": {Monitored: new(false)},
	} {
		wg.Go(func() {
			if _, err := PatchGPUPreference(ctx, db, id, patch); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	p, err = LoadGPUPreferences(ctx, db)
	check(t, err)
	if p.Items["A"] != (GPUPreference{strings.Repeat("卡", 120), true, "all"}) || p.Items["B"] != (GPUPreference{"", false, "all"}) || p.Revision != 2 || p.ChangedAt == 0 {
		t.Fatal(p)
	}
	updated, err := PatchGPUPreference(ctx, db, "B", GPUPreferencePatch{Monitored: new(false), ProcessFilter: new("compute_managed")})
	check(t, err)
	if updated.Revision != 3 || updated.ChangedAt != p.ChangedAt || updated.Items["B"].ProcessFilter != "compute_managed" {
		t.Fatal(updated)
	}
	for _, tc := range []struct {
		id, note string
		rev      int64
	}{{"B", "副卡", 4}, {"B", "副卡", 4}, {"C", "", 5}} {
		updated, err = PatchGPUPreference(ctx, db, tc.id, GPUPreferencePatch{Note: &tc.note})
		check(t, err)
		if updated.Revision != tc.rev || updated.ChangedAt != p.ChangedAt {
			t.Fatal(updated)
		}
	}
	for id, patch := range map[string]GPUPreferencePatch{"": {}, "A": {Note: new(strings.Repeat("卡", 121))}, "B": {ProcessFilter: new("bad")}} {
		if _, err := PatchGPUPreference(ctx, db, id, patch); err == nil {
			t.Fatal("未拒绝无效设置", id)
		}
	}
}

func TestMergeHostLiveSnapshot(t *testing.T) {
	base := hostprobe.HostSnapshot{GPUs: []hostprobe.GPUInfo{
		{StableID: "B", DriverVersion: "560"},
		{StableID: "old", Processes: []hostprobe.GPUProcess{{PID: 99}}, UsedVRAMBytes: 99},
	}}
	prefs := GPUPreferencesState{Items: map[string]GPUPreference{"B": {Note: "副卡", Monitored: false}}}
	live := LiveGPUSnapshot{UpdatedAt: 123, Cards: []LiveGPUCard{{StableID: "A"}, {StableID: "B", Index: 1, UsedVRAMBytes: 8, Processes: []LiveGPUProcess{{PID: 2, InstanceID: "i"}}}}}
	r := MergeHostLiveSnapshot(base, live, true, prefs)
	data, err := json.Marshal(r)
	check(t, err)
	for _, field := range []string{`"GPUs":`, `"Processes":[`, `"PID":2`, `"instance_id":"i"`, `"live_updated_at":123`, `"live_stale":true`, `"gpu_scope":`, `"state":"unavailable"`} {
		if !strings.Contains(string(data), field) {
			t.Fatal(field, string(data))
		}
	}
	if r.LiveUpdatedAt != 123 || !r.LiveStale || len(r.GPUs) != 3 || len(base.GPUs[1].Processes) != 1 {
		t.Fatal(r)
	}
	b, old := r.GPUs[0], r.GPUs[1]
	if b.Index != 1 || b.DriverVersion != "560" || b.Note != "副卡" || b.Monitored || b.UsedVRAMBytes != 8 || len(b.Processes) != 1 || b.Processes[0].InstanceID != "i" || len(old.Processes) != 0 || old.UsedVRAMBytes != 0 || !r.GPUs[2].Monitored {
		t.Fatal(r.GPUs)
	}
}

type cardXML string

func (xml cardXML) Run(context.Context, string, ...string) ([]byte, error) {
	return []byte(xml), nil
}

func gpuScheduler(t *testing.T) (*Scheduler, *cardXML) {
	root, db := t.TempDir(), openStore(t)
	put(t, root, "stat", "cpu 1 0 0 4\n")
	put(t, root, "meminfo", "MemTotal: 100 kB\nMemAvailable: 30 kB\n")
	put(t, root, "cgroup.procs", "1\n2\n")
	var xml cardXML = `<log><gpu><uuid>A</uuid><fb_memory_usage><total>20</total><used>16</used><free>4</free></fb_memory_usage>
	<processes><process_info><pid>1</pid><used_memory>12</used_memory></process_info><process_info><pid>4</pid><used_memory>4</used_memory></process_info></processes></gpu>
	<gpu><uuid>B</uuid><fb_memory_usage><total>30</total><used>20</used><free>10</free></fb_memory_usage><temperature><gpu_temp>42</gpu_temp></temperature>
	<processes><process_info><pid>1</pid><used_memory>5</used_memory></process_info><process_info><pid>2</pid><used_memory>7</used_memory></process_info>
	<process_info><pid>3</pid><type>G</type><used_memory>8</used_memory></process_info></processes></gpu></log>`
	inst := testInstance()
	inst.Config.Name = "示例"
	return &Scheduler{Store: db, Broker: NewEventBroker(db),
		Host:      NewHostCollector(HostCollectorDeps{ProcRoot: root, SysRoot: root, Runner: &xml}),
		Instances: NewInstanceCollector(InstanceCollectorDeps{CgroupRoot: root, Transport: transport((&llama{totals: []int{0}}).serve)}),
		List:      func(context.Context, bool) ([]instance.Instance, error) { return []instance.Instance{inst}, nil },
		Properties: func(context.Context, string) (systemd.UnitProperties, error) {
			return systemd.UnitProperties{ActiveState: "active", ControlGroup: "/"}, nil
		},
	}, &xml
}

func TestSchedulerLiveGPU(t *testing.T) {
	s, _ := gpuScheduler(t)
	ctx, now := t.Context(), time.Now()
	if _, stale := s.LatestGPUSnapshot(now); !stale {
		t.Fatal("还没有快照")
	}
	_, err := PatchGPUPreference(ctx, s.Store, "A", GPUPreferencePatch{Monitored: new(false)})
	check(t, err)
	check(t, s.CollectOnce(ctx, now))
	live, stale := s.LatestGPUSnapshot(now.Add(6 * time.Second))
	if stale || live.UpdatedAt != now.UnixMilli() || live.PrefsRevision != 1 || len(live.Cards) != 2 || live.Cards[0].Monitored || !live.Cards[1].Monitored {
		t.Fatal(live, stale)
	}
	b := live.Cards[1]
	if len(b.ManagedInstances) != 1 || b.ManagedInstances[0] != (ManagedGPUInstance{"i", "示例", "running"}) || len(b.Processes) != 3 || b.Processes[1].InstanceID != "i" || b.Processes[2].InstanceID != "" {
		t.Fatal(b)
	}
	b.Processes[1].InstanceID, *b.TempC = "", 0
	live, stale = s.LatestGPUSnapshot(now.Add(6001 * time.Millisecond))
	if !stale || live.Cards[1].Processes[1].InstanceID != "i" || *live.Cards[1].TempC != 42 {
		t.Fatal("快照被读者修改或未标记过期", live)
	}
}

func TestSchedulerMonitoredGPUs(t *testing.T) {
	s, xml := gpuScheduler(t)
	ctx := t.Context()
	events, stop := s.Broker.Subscribe("s", "local", 1)
	defer stop()
	now := time.Now().Truncate(time.Second)
	check(t, s.CollectOnce(ctx, now))
	<-events
	_, err := PatchGPUPreference(ctx, s.Store, "A", GPUPreferencePatch{Monitored: new(false)})
	check(t, err)
	prefs, err := PatchGPUPreference(ctx, s.Store, "B", GPUPreferencePatch{ProcessFilter: new("hide_graphics")})
	check(t, err)
	check(t, s.CollectOnce(ctx, now.Add(2*time.Second)))
	live, _ := s.LatestGPUSnapshot(now.Add(2 * time.Second))
	want := GPUScope{"ok", 1, 2, 30 << 20, prefs.ChangedAt}
	ev := <-events
	if ev.GPUScope == nil || *ev.GPUScope != want || live.GPUScope != want {
		t.Fatal(ev.GPUScope, live.GPUScope)
	}
	q := QueryService{Store: s.Store, LiveGPU: s.LiveGPU}
	r, err := q.QueryRange(ctx, RangeQuery{Range: "15m", EndTS: now.Add(4 * time.Second).UnixMilli(), MaxPoints: 450})
	check(t, err)
	if r.GPUScope == nil || *r.GPUScope != want || r.GPUScopeChangedAt != prefs.ChangedAt {
		t.Fatal(r.GPUScope, r.GPUScopeChangedAt)
	}
	values := map[string][2]int{"0/vram_used_bytes": {16, -1}, "1/vram_used_bytes": {20, 20}, "i/vram_bytes": {24, 12}, "host/other_vram_bytes": {12, 8}}
	for _, series := range r.Series {
		key := series.ObjectID + "/" + series.Metric
		if expected, ok := values[key]; ok {
			for i, v := range expected {
				p := series.Points[448+i]
				if v < 0 && (!p.Missing || p.Value != nil) || v >= 0 && (p.Missing || p.Value == nil || *p.Value != float64(v<<20)) {
					t.Fatal(key, i, p)
				}
			}
			delete(values, key)
		}
	}
	if len(values) != 0 {
		t.Fatal("缺少序列", values)
	}
	_, err = PatchGPUPreference(ctx, s.Store, "B", GPUPreferencePatch{Monitored: new(false)})
	check(t, err)
	for i, state := range []string{"all_unmonitored", "unavailable"} {
		if i == 1 {
			*xml = "<broken"
		}
		check(t, s.CollectOnce(ctx, now.Add(time.Duration(4+2*i)*time.Second)))
		ev := <-events
		if ev.GPUScope.State != state || ev.GPUScope.MonitoredVRAMBytes != 0 {
			t.Fatal(ev.GPUScope)
		}
		for _, m := range ev.Metrics {
			if (m.ObjectType == "gpu" || strings.Contains(m.Metric, "vram")) && (!m.Missing || m.Value != nil) {
				t.Fatal(state, m)
			}
		}
	}
}

func TestBreakdownWithoutFreshMonitoredData(t *testing.T) {
	q := QueryService{ProcRoot: t.TempDir()}
	snap := hostprobe.HostSnapshot{GPUs: []hostprobe.GPUInfo{{TelemetrySupported: true, FreeVRAMBytes: 123}}}
	ctx := t.Context()
	r, err := q.ComputeResourceBreakdown(ctx, snap, nil)
	check(t, err)
	if r.GPUScope.State != "unavailable" || r.FreeVRAMBytes != nil || r.OtherVRAMBytes != nil {
		t.Fatal(r)
	}
	live := &LiveGPUSnapshot{UpdatedAt: 123, Cards: []LiveGPUCard{{StableID: "A", TelemetrySupported: true, Monitored: true}}}
	for _, state := range []string{"ok", "unavailable", "all_unmonitored"} {
		prefs := GPUPreferencesState{Items: map[string]GPUPreference{"A": {Monitored: state != "all_unmonitored"}}}
		r, err = q.ComputeResourceBreakdownWithLive(ctx, snap, live, state == "unavailable", prefs, nil)
		check(t, err)
		if r.GPUScope.State != state {
			t.Fatal(state, r)
		}
		if state == "ok" {
			if *r.FreeVRAMBytes != 0 || *r.OtherVRAMBytes != 0 {
				t.Fatal(r)
			}
		} else if r.FreeVRAMBytes != nil || r.OtherVRAMBytes != nil {
			t.Fatal(state, r)
		}
	}
}

func TestGPUScopeUsesNewPrefsBetweenTicks(t *testing.T) {
	s, _ := gpuScheduler(t)
	ctx, now := t.Context(), time.Now()
	check(t, s.CollectOnce(ctx, now))
	live, stale := s.LatestGPUSnapshot(now)
	prefs, err := PatchGPUPreference(ctx, s.Store, "A", GPUPreferencePatch{Monitored: new(false)})
	check(t, err)
	q := QueryService{Store: s.Store, LiveGPU: s.LiveGPU}
	host := MergeHostLiveSnapshot(hostprobe.HostSnapshot{}, live, stale, prefs)
	r, err := q.QueryRange(ctx, RangeQuery{Range: "15m", MaxPoints: 10})
	check(t, err)
	breakdown, err := q.ComputeResourceBreakdown(ctx, hostprobe.HostSnapshot{}, nil)
	check(t, err)
	want := GPUScope{"ok", 1, 2, 30 << 20, prefs.ChangedAt}
	if host.PrefsRevision != prefs.Revision || host.GPUScope != want || r.GPUScope == nil || *r.GPUScope != want || breakdown.GPUScope != want || !live.Cards[0].Monitored {
		t.Fatal(host.PrefsRevision, host.GPUScope, r.GPUScope, breakdown.GPUScope)
	}
}

func TestSchedulerKeepsLastCommittedGPUSnapshot(t *testing.T) {
	s, xml := gpuScheduler(t)
	now := time.Now()
	check(t, s.CollectOnce(t.Context(), now))
	*xml = "<broken"
	// 相同时间戳会让样本写入违反主键约束。
	if err := s.CollectOnce(t.Context(), now); err == nil {
		t.Fatal("重复采样写入未失败")
	}
	live, stale := s.LatestGPUSnapshot(now)
	if stale || live.GPUScope.State != "ok" || len(live.Cards) != 2 {
		t.Fatal("发布了未提交的快照", live)
	}
}

func TestGPUUnavailableReadingsAndWSL2(t *testing.T) {
	for _, mode := range []string{"invalid", "WSL2"} {
		t.Run(mode, func(t *testing.T) {
			s, xml := gpuScheduler(t)
			if mode == "WSL2" {
				put(t, s.Host.d.ProcRoot, "version", "Linux version 5.15-microsoft-standard-WSL2")
				s.Host = NewHostCollector(s.Host.d)
			} else {
				*xml = cardXML(strings.ReplaceAll(string(*xml), "<free>", "<free>N/A"))
			}
			events, stop := s.Broker.Subscribe("s", "local", 1)
			defer stop()
			check(t, s.CollectOnce(t.Context(), time.Now()))
			ev := <-events
			if ev.GPUScope.State != "unavailable" {
				t.Fatal(ev.GPUScope)
			}
			for _, m := range ev.Metrics {
				if strings.Contains(m.Metric, "vram") && (!m.Missing || m.Value != nil) {
					t.Fatal("不可用读数被记成了显存样本", m)
				}
			}
		})
	}
}

func TestMergeHostLivePreservesWSL2Restriction(t *testing.T) {
	base := hostprobe.HostSnapshot{System: hostprobe.SystemInfo{IsWSL2: true}, GPUs: []hostprobe.GPUInfo{{StableID: "A", Vendor: "NVIDIA", UnsupportedReason: "WSL2"}}}
	live := LiveGPUSnapshot{GPUScope: GPUScope{State: "ok"}, Cards: []LiveGPUCard{{StableID: "A", Vendor: "NVIDIA", TelemetrySupported: true, Processes: []LiveGPUProcess{{PID: 42}}}}}
	got := MergeHostLiveSnapshot(base, live, false, GPUPreferencesState{})
	if got.GPUScope.State != "unavailable" || got.GPUs[0].TelemetrySupported || got.GPUs[0].Processes != nil || got.GPUs[0].UnsupportedReason != "WSL2" {
		t.Fatal(got)
	}
}

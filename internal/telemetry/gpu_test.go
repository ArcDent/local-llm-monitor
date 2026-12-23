package telemetry

import (
	"context"
	"encoding/json"
	"fmt"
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
	r := MergeHostLiveSnapshot(base, live, false, prefs)
	data, err := json.Marshal(r)
	check(t, err)
	for _, field := range []string{`"GPUs":`, `"Processes":[`, `"PID":2`, `"instance_id":"i"`, `"live_updated_at":123`, `"live_stale":false`, `"gpu_scope":`, `"state":"unavailable"`} {
		if !strings.Contains(string(data), field) {
			t.Fatal(field, string(data))
		}
	}
	if r.LiveUpdatedAt != 123 || r.LiveStale || len(r.GPUs) != 3 || len(base.GPUs[1].Processes) != 1 {
		t.Fatal(r)
	}
	b, old := r.GPUs[0], r.GPUs[1]
	if b.Index != 1 || b.DriverVersion != "560" || b.Note != "副卡" || b.Monitored || b.UsedVRAMBytes != 8 || len(b.Processes) != 1 || b.Processes[0].InstanceID != "i" || len(old.Processes) != 0 || old.UsedVRAMBytes != 0 || !r.GPUs[2].Monitored {
		t.Fatal(r.GPUs)
	}
}

func TestMergeHostLiveSnapshotIgnoresStaleReadings(t *testing.T) {
	base := hostprobe.HostSnapshot{GPUs: []hostprobe.GPUInfo{
		{StableID: "A", TelemetrySupported: true, TotalVRAMBytes: 20, UsedVRAMBytes: 9, Processes: []hostprobe.GPUProcess{{PID: 1}}},
		{StableID: "B", Vendor: "AMD", UnsupportedReason: "不支持采集"},
	}}
	live := LiveGPUSnapshot{UpdatedAt: 123, Cards: []LiveGPUCard{{
		StableID: "A", TelemetrySupported: true, UsedVRAMBytes: 12, FreeVRAMBytes: 8,
		UtilizationPct: new(24.0), PowerWatts: new(80.0), TempC: new(42.0),
		Processes: []LiveGPUProcess{{PID: 2}}, ManagedInstances: []ManagedGPUInstance{{ID: "i"}},
	}}}
	r := MergeHostLiveSnapshot(base, live, true, GPUPreferencesState{})
	g := r.GPUs[0]
	if !r.LiveStale || r.LiveUpdatedAt != 123 || r.GPUScope.State != "unavailable" || g.TelemetrySupported ||
		g.TotalVRAMBytes != 20 || g.UsedVRAMBytes != 0 || g.FreeVRAMBytes != 0 || g.UtilizationPct != nil || g.PowerWatts != nil || g.TempC != nil ||
		len(g.Processes) != 0 || len(g.ManagedInstances) != 0 || g.UnsupportedReason != "显卡实时快照已过期" || r.GPUs[1].UnsupportedReason != "不支持采集" {
		t.Fatal(r)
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
	inst.CurrentRevisionID = "rev"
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
	if len(b.ManagedInstances) != 1 || b.ManagedInstances[0] != (ManagedGPUInstance{"i", "示例", "running", "rev"}) || len(b.Processes) != 3 || b.Processes[1].InstanceID != "i" || b.Processes[2].InstanceID != "" {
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
	want := GPUScope{State: "ok", MonitoredCount: 1, SupportedMonitoredCount: 1, TotalCount: 2, MonitoredVRAMBytes: 30 << 20, PrefsChangedAt: prefs.ChangedAt, ScopeChangedAt: now.Add(2 * time.Second).UnixMilli()}
	ev := <-events
	if ev.GPUScope == nil || *ev.GPUScope != want || live.GPUScope != want {
		t.Fatal(ev.GPUScope, live.GPUScope)
	}
	q := QueryService{Store: s.Store, LiveGPU: s.LiveGPU}
	r, err := q.QueryRange(ctx, RangeQuery{Range: "15m", EndTS: now.Add(4 * time.Second).UnixMilli(), MaxPoints: 450})
	check(t, err)
	if r.GPUScope == nil || *r.GPUScope != want || r.GPUScopeChangedAt != want.ScopeChangedAt || len(r.GPUScopeChanges) != 1 || r.GPUScopeChanges[0] != want.ScopeChangedAt {
		t.Fatal(r.GPUScope, r.GPUScopeChangedAt)
	}
	values := map[string][2]int{"A/vram_used_bytes": {16, -1}, "B/vram_used_bytes": {20, 20}, "i/vram_bytes": {24, 12}, "host/other_vram_bytes": {12, 8}}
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
	want := GPUScope{State: "ok", MonitoredCount: 1, SupportedMonitoredCount: 1, TotalCount: 2, MonitoredVRAMBytes: 30 << 20, PrefsChangedAt: prefs.ChangedAt}
	if r.GPUScopeChangedAt != 0 || len(r.GPUScopeChanges) != 0 || host.PrefsRevision != prefs.Revision || host.GPUScope != want || r.GPUScope == nil || *r.GPUScope != want || breakdown.GPUScope != want || !live.Cards[0].Monitored {
		t.Fatal(host.PrefsRevision, host.GPUScope, r.GPUScope, breakdown.GPUScope)
	}
	cut := now.Add(2 * time.Second)
	check(t, s.CollectOnce(ctx, cut))
	prefs, err = PatchGPUPreference(ctx, s.Store, "A", GPUPreferencePatch{Monitored: new(true)})
	check(t, err)
	r, err = q.QueryRange(ctx, RangeQuery{Range: "15m", EndTS: cut.UnixMilli() + 1, MaxPoints: 10})
	check(t, err)
	if r.GPUScopeChangedAt != cut.UnixMilli() || r.GPUScope.ScopeChangedAt != cut.UnixMilli() || r.GPUScope.PrefsChangedAt != prefs.ChangedAt || r.GPUScope.MonitoredCount != 2 {
		t.Fatal("偏好修改后应保留上次落盘的切点", r.GPUScopeChangedAt, r.GPUScope)
	}
}

func TestPartialStaticGPUListKeepsPreviouslySeenCards(t *testing.T) {
	s, xml := gpuScheduler(t)
	ctx, now := t.Context(), time.Now()
	check(t, s.CollectOnce(ctx, now))
	s.Snapshot = func() hostprobe.HostSnapshot {
		return hostprobe.HostSnapshot{GPUs: []hostprobe.GPUInfo{{StableID: "B", Index: 1}}}
	}
	_, second, _ := strings.Cut(string(*xml), "</gpu>")
	*xml = cardXML("<log>" + second)
	check(t, s.CollectOnce(ctx, now.Add(2*time.Second)))
	live, _ := s.LatestGPUSnapshot(now.Add(2 * time.Second))
	if len(live.Cards) != 2 || live.Cards[1].StableID != "A" || live.Cards[1].TotalVRAMBytes != 20<<20 || live.GPUScope.State != "unavailable" || live.GPUScope.ScopeChangedAt != 0 {
		t.Fatal(live)
	}
	var n int
	check(t, s.Store.DB().QueryRow(`SELECT count(*) FROM samples_2s JOIN series ON id=series_id WHERE ts=? AND metric IN ('vram_bytes','other_vram_bytes') AND missing`, live.UpdatedAt).Scan(&n))
	if n != 2 {
		t.Fatal("缺少已确认的显卡时不能记录显存合计", n)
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

func TestSchedulerDisconnectAndRecovery(t *testing.T) {
	s, _ := gpuScheduler(t)
	get := s.Properties
	events, cancel := s.Broker.Subscribe("s", "local", 1)
	defer cancel()
	now := time.Now()
	for n, want := range []string{"", "systemd 连接断开，正在重连", "systemd 连接断开，正在重连", "", "无法读取服务状态"} {
		s.Properties = get
		if want != "" {
			s.Properties = func(context.Context, string) (systemd.UnitProperties, error) {
				if n == 4 {
					return systemd.UnitProperties{}, context.Canceled
				}
				return systemd.UnitProperties{}, fmt.Errorf("断线: %w", systemd.ErrDisconnected)
			}
		}
		check(t, s.CollectOnce(t.Context(), now.Add(time.Duration(2*n)*time.Second)))
		ev := <-events
		if ev.Unavailable["i"] != want {
			t.Fatal(n, ev.Unavailable)
		}
		for _, m := range ev.Metrics {
			if m.ObjectID == "i" && m.Metric == "vram_bytes" && m.Missing != (want != "") {
				t.Fatal(n, m)
			}
		}
	}
}

func TestHostReportsAppliedPreferenceRevision(t *testing.T) {
	live := LiveGPUSnapshot{PrefsRevision: 8, Cards: []LiveGPUCard{{StableID: "A", TelemetrySupported: true}}}
	prefs := GPUPreferencesState{Revision: 7, Items: map[string]GPUPreference{"A": {Note: "旧备注", Monitored: false}}}
	got := MergeHostLiveSnapshot(hostprobe.HostSnapshot{}, live, false, prefs)
	if got.PrefsRevision != 7 || got.GPUs[0].Note != "旧备注" || got.GPUScope.State != "all_unmonitored" {
		t.Fatal(got)
	}
}

func TestStaticGPUWithoutLiveReading(t *testing.T) {
	base := hostprobe.HostSnapshot{GPUs: []hostprobe.GPUInfo{{StableID: "missing", TelemetrySupported: true, TotalVRAMBytes: 123, FreeVRAMBytes: 100}}}
	for _, cards := range [][]LiveGPUCard{nil, {{StableID: "other", TelemetrySupported: true}}} {
		got := MergeHostLiveSnapshot(base, LiveGPUSnapshot{Cards: cards}, false, GPUPreferencesState{}).GPUs[0]
		if got.TelemetrySupported || got.UnsupportedReason == "" || got.TotalVRAMBytes != 123 || got.FreeVRAMBytes != 0 {
			t.Fatal(got)
		}
	}
}

func TestMissingProcessVRAM(t *testing.T) {
	for _, owned := range []bool{true, false} {
		s, xml := gpuScheduler(t)
		value := "12"
		if !owned {
			value = "4"
		}
		*xml = cardXML(strings.Replace(string(*xml), "<used_memory>"+value+"</used_memory>", "<used_memory>N/A</used_memory>", 1))
		events, stop := s.Broker.Subscribe("s", "local", 1)
		defer stop()
		now := time.Now()
		check(t, s.CollectOnce(t.Context(), now))
		ev := <-events
		want := map[string]bool{"vram_bytes": owned, "other_vram_bytes": !owned, "vram_free_bytes": false, "vram_used_bytes": false}
		for _, m := range ev.Metrics {
			if missing, ok := want[m.Metric]; ok && m.ObjectID != "B" {
				if m.Missing != missing || (m.Value == nil) != missing {
					t.Fatal(m)
				}
				delete(want, m.Metric)
			}
		}
		if len(want) > 0 {
			t.Fatal(want)
		}
		q := QueryService{Store: s.Store, LiveGPU: s.LiveGPU}
		r, err := q.ComputeResourceBreakdown(t.Context(), hostprobe.HostSnapshot{}, nil)
		check(t, err)
		if r.FreeVRAMBytes == nil || *r.FreeVRAMBytes != 14<<20 || (r.OtherVRAMBytes == nil) == owned {
			t.Fatal(r)
		}
	}
}

func TestMonitoredInvalidCardIsUnavailable(t *testing.T) {
	a := LiveGPUCard{StableID: "A"}
	b := LiveGPUCard{StableID: "B", TelemetrySupported: true}
	prefs := GPUPreferencesState{Items: map[string]GPUPreference{"B": {Monitored: false}}}
	for _, cards := range [][]LiveGPUCard{{a, b}, {b, a}} {
		scope := scopeWithPrefs(&LiveGPUSnapshot{Cards: cards}, prefs)
		if scope.State != "unavailable" || scope.MonitoredCount != 1 || scope.TotalCount != 2 {
			t.Fatal(scope)
		}
	}
}

func TestMixedGPUCountsOnlySupportedMonitoredCards(t *testing.T) {
	base := hostprobe.HostSnapshot{GPUs: []hostprobe.GPUInfo{
		{StableID: "A", Vendor: "NVIDIA", TelemetrySupported: true, TotalVRAMBytes: 20, FreeVRAMBytes: 8},
		{StableID: "B", Vendor: "AMD", UnsupportedReason: "不支持采集"},
	}}
	prefs := GPUPreferencesState{}
	live, monitored := liveSnapshot(HostSample{GPUs: base.GPUs}, prefs, nil)
	host := MergeHostLiveSnapshot(base, live, false, prefs)
	r, err := (&QueryService{}).ComputeResourceBreakdownWithLive(t.Context(), base, &live, false, prefs, nil)
	check(t, err)
	data, err := json.Marshal(host.GPUScope)
	check(t, err)
	if !strings.Contains(string(data), `"supported_monitored_count":1`) || host.GPUScope != live.GPUScope || r.GPUScope != live.GPUScope ||
		live.GPUScope.State != "ok" || live.GPUScope.TotalCount != 2 || live.GPUScope.MonitoredCount != 2 || live.GPUScope.MonitoredVRAMBytes != 20 ||
		len(monitored) != 1 || monitored[0].StableID != "A" || r.FreeVRAMBytes == nil || *r.FreeVRAMBytes != 8 {
		t.Fatal(string(data), live, r)
	}
}

func TestSchedulerIncompleteGPUOwnership(t *testing.T) {
	for _, failure := range []string{"list", "disconnected", "properties", "cgroup"} {
		t.Run(failure, func(t *testing.T) {
			s, _ := gpuScheduler(t)
			switch failure {
			case "list":
				s.List = func(context.Context, bool) ([]instance.Instance, error) { return nil, context.Canceled }
			case "cgroup":
				s.Properties = func(context.Context, string) (systemd.UnitProperties, error) {
					return systemd.UnitProperties{ActiveState: "active", ControlGroup: "/missing"}, nil
				}
			default:
				s.Properties = func(context.Context, string) (systemd.UnitProperties, error) {
					if failure == "disconnected" {
						return systemd.UnitProperties{}, systemd.ErrDisconnected
					}
					return systemd.UnitProperties{}, context.Canceled
				}
			}
			now := time.Now()
			if err := s.CollectOnce(t.Context(), now); (err != nil) != (failure == "list") {
				t.Fatal(err)
			}
			events, err := s.Broker.Backfill(t.Context(), now.UnixMilli()-1)
			check(t, err)
			if len(events) != 1 {
				t.Fatal(events)
			}
			found := false
			for _, m := range events[0].Metrics {
				if m.Metric == "other_vram_bytes" {
					found = m.Missing && m.Value == nil
				}
			}
			live, _ := s.LatestGPUSnapshot(now)
			if !found || !live.OwnershipIncomplete {
				t.Fatal(events[0].Metrics, live)
			}
			q := QueryService{LiveGPU: s.LiveGPU}
			r, err := q.ComputeResourceBreakdown(t.Context(), hostprobe.HostSnapshot{}, nil)
			check(t, err)
			if r.OtherVRAMBytes != nil || r.FreeVRAMBytes == nil || *r.FreeVRAMBytes != 14<<20 || r.GPUScope.MonitoredVRAMBytes != 50<<20 {
				t.Fatal(r)
			}
		})
	}
}

func TestMissingOnlyMonitoredGPUDoesNotChangeScope(t *testing.T) {
	s, xml := gpuScheduler(t)
	ctx, now := t.Context(), time.Now()
	prefs, err := PatchGPUPreference(ctx, s.Store, "B", GPUPreferencePatch{Monitored: new(false)})
	check(t, err)
	check(t, s.CollectOnce(ctx, now))
	both := *xml
	_, second, _ := strings.Cut(string(both), "</gpu>")
	*xml = cardXML("<log>" + second)
	check(t, s.CollectOnce(ctx, now.Add(2*time.Second)))
	live, _ := s.LatestGPUSnapshot(now.Add(2 * time.Second))
	base := hostprobe.HostSnapshot{GPUs: []hostprobe.GPUInfo{
		{StableID: "A", Vendor: "NVIDIA", TelemetrySupported: true},
		{StableID: "B", Vendor: "NVIDIA", TelemetrySupported: true},
	}}
	host := MergeHostLiveSnapshot(base, LiveGPUSnapshot{Cards: []LiveGPUCard{{StableID: "B", TelemetrySupported: true}}}, false, prefs)
	for _, scope := range []GPUScope{live.GPUScope, host.GPUScope} {
		if scope.State != "unavailable" || scope.MonitoredCount != 1 || scope.TotalCount != 2 || scope.SupportedMonitoredCount != 0 {
			t.Fatal(scope)
		}
	}
	*xml = both
	check(t, s.CollectOnce(ctx, now.Add(4*time.Second)))
	r, err := (&QueryService{Store: s.Store}).QueryRange(ctx, RangeQuery{Range: "15m", EndTS: now.Add(6 * time.Second).UnixMilli(), MaxPoints: 450})
	check(t, err)
	if len(r.GPUScopeChanges) != 1 || r.GPUScopeChanges[0] != now.UnixMilli() || live.GPUScope.ScopeChangedAt != now.UnixMilli() {
		t.Fatal("只有关闭 B 的首轮样本应记录切换", r.GPUScopeChanges, live.GPUScope)
	}
}

func TestPartialMonitoredGPUReadingsOmitVRAMTotals(t *testing.T) {
	for _, failure := range []string{"invalid", "missing"} {
		t.Run(failure, func(t *testing.T) {
			s, xml := gpuScheduler(t)
			base := hostprobe.HostSnapshot{GPUs: []hostprobe.GPUInfo{
				{StableID: "A", Vendor: "NVIDIA", TelemetrySupported: true, TotalVRAMBytes: 20 << 20},
				{StableID: "B", Vendor: "NVIDIA", TelemetrySupported: true, TotalVRAMBytes: 30 << 20},
			}}
			s.Snapshot = func() hostprobe.HostSnapshot { return base }
			if failure == "missing" {
				// 进程 4 只在漏报的 A 卡上，不能因 B 卡上没找到它就记为零。
				put(t, s.Instances.d.CgroupRoot, "cgroup.procs", "4\n")
				_, second, _ := strings.Cut(string(*xml), "</gpu>")
				*xml = cardXML("<log>" + second)
			} else {
				*xml = cardXML(strings.Replace(string(*xml), "<free>4", "<free>N/A", 1))
			}
			ctx, now := t.Context(), time.Now()
			check(t, s.CollectOnce(ctx, now))
			events, err := s.Broker.Backfill(ctx, now.UnixMilli()-1)
			check(t, err)
			if len(events) != 1 {
				t.Fatal(events)
			}
			want := map[string]bool{"A/vram_used_bytes": true, "B/vram_used_bytes": false, "i/vram_bytes": true, "host/other_vram_bytes": true}
			for _, m := range events[0].Metrics {
				key := m.ObjectID + "/" + m.Metric
				if missing, ok := want[key]; ok {
					if m.Missing != missing || (m.Value == nil) != missing || !missing && *m.Value != 20<<20 {
						t.Fatal(m)
					}
					delete(want, key)
				}
			}
			live, stale := s.LatestGPUSnapshot(now)
			if len(want) != 0 || live.GPUScope.State != "unavailable" || live.GPUScope.SupportedMonitoredCount != 1 {
				t.Fatal(want, live.GPUScope)
			}
			if failure == "missing" {
				live.Cards = []LiveGPUCard{{StableID: "B", TelemetrySupported: true, FreeVRAMBytes: 10 << 20}}
			}
			metrics := []InstanceResourceSummary{{InstanceID: "i", VRAM: ResourceEstimate{MeasuredBytes: new(uint64(12 << 20))}}}
			r, err := (&QueryService{}).ComputeResourceBreakdownWithLive(ctx, base, &live, stale, GPUPreferencesState{}, metrics)
			check(t, err)
			if r.GPUScope != live.GPUScope || r.FreeVRAMBytes != nil || r.OtherVRAMBytes != nil || r.Instances[0].VRAM.MeasuredBytes != nil {
				t.Fatal(r)
			}
		})
	}
}

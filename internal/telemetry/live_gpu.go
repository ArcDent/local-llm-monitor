package telemetry

import (
	"slices"
	"sync/atomic"
	"time"

	"local-llm-monitor/internal/hostprobe"
)

type GPUScope struct {
	State              string `json:"state"`
	MonitoredCount     int    `json:"monitored_count"`
	TotalCount         int    `json:"total_count"`
	MonitoredVRAMBytes uint64 `json:"monitored_vram_bytes"`
	ScopeChangedAt     int64  `json:"scope_changed_at,omitempty"`
}

type ManagedGPUInstance struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	State string `json:"state"`
}

type LiveGPUProcess struct {
	PID           int    `json:"pid"`
	Name          string `json:"name"`
	Type          string `json:"type"`
	UsedVRAMBytes uint64 `json:"used_vram_bytes"`
	InstanceID    string `json:"instance_id,omitempty"`
	InstanceName  string `json:"instance_name,omitempty"`
	InstanceState string `json:"instance_state,omitempty"`
}

type LiveGPUCard struct {
	StableID           string               `json:"stable_id"`
	StableIDSource     string               `json:"stable_id_source"`
	Index              int                  `json:"index"`
	Vendor             string               `json:"vendor"`
	Name               string               `json:"name"`
	TotalVRAMBytes     uint64               `json:"total_vram_bytes"`
	UsedVRAMBytes      uint64               `json:"used_vram_bytes"`
	FreeVRAMBytes      uint64               `json:"free_vram_bytes"`
	UtilizationPct     *float64             `json:"utilization_pct"`
	PowerWatts         *float64             `json:"power_watts"`
	TempC              *float64             `json:"temp_c"`
	TelemetrySupported bool                 `json:"telemetry_supported"`
	UnsupportedReason  string               `json:"unsupported_reason,omitempty"`
	Monitored          bool                 `json:"monitored"`
	Processes          []LiveGPUProcess     `json:"processes"`
	ManagedInstances   []ManagedGPUInstance `json:"managed_instances"`
}

type LiveGPUSnapshot struct {
	UpdatedAt     int64         `json:"updated_at"`
	PrefsRevision int64         `json:"prefs_revision"`
	GPUScope      GPUScope      `json:"gpu_scope"`
	Cards         []LiveGPUCard `json:"cards"`
}

type LiveGPUStore struct {
	latest atomic.Pointer[LiveGPUSnapshot]
}

func (live LiveGPUSnapshot) clone() LiveGPUSnapshot {
	live.Cards = slices.Clone(live.Cards)
	for i := range live.Cards {
		c := &live.Cards[i]
		c.Processes = slices.Clone(c.Processes)
		c.ManagedInstances = slices.Clone(c.ManagedInstances)
		for _, value := range []**float64{&c.UtilizationPct, &c.PowerWatts, &c.TempC} {
			if *value != nil {
				*value = new(**value)
			}
		}
	}
	return live
}

func (s *LiveGPUStore) Update(live LiveGPUSnapshot) {
	s.latest.Store(new(live.clone()))
}

// 包内查询只读原子快照，避免每次查曲线都复制所有进程。
func (s *LiveGPUStore) read(now time.Time) (*LiveGPUSnapshot, bool) {
	if s == nil {
		return nil, true
	}
	live := s.latest.Load()
	return live, live == nil || live.UpdatedAt == 0 || now.UnixMilli()-live.UpdatedAt > 6000
}

func (s *LiveGPUStore) Latest(now time.Time) (LiveGPUSnapshot, bool) {
	live, stale := s.read(now)
	if live == nil {
		return LiveGPUSnapshot{}, true
	}
	return live.clone(), stale
}

func (scope *GPUScope) include(c LiveGPUCard) bool {
	if !c.TelemetrySupported {
		return false
	}
	scope.TotalCount++
	if !c.Monitored {
		if scope.MonitoredCount == 0 {
			scope.State = "all_unmonitored"
		}
		return false
	}
	scope.State = "ok"
	scope.MonitoredCount++
	scope.MonitoredVRAMBytes += c.TotalVRAMBytes
	return true
}

func scopeWithPrefs(cards []LiveGPUCard, prefs GPUPreferencesState) GPUScope {
	scope := GPUScope{State: "unavailable", ScopeChangedAt: prefs.ChangedAt}
	for _, card := range cards {
		card.Monitored = prefs.preference(card.StableID).Monitored
		scope.include(card)
	}
	return scope
}

func liveSnapshot(host HostSample, prefs GPUPreferencesState, owners map[int]ManagedGPUInstance) (LiveGPUSnapshot, []hostprobe.GPUInfo) {
	live := LiveGPUSnapshot{UpdatedAt: host.TS, PrefsRevision: prefs.Revision, Cards: make([]LiveGPUCard, 0, len(host.GPUs)),
		GPUScope: GPUScope{State: "unavailable", ScopeChangedAt: prefs.ChangedAt}}
	var monitored []hostprobe.GPUInfo
	for _, g := range host.GPUs {
		card := LiveGPUCard{
			StableID: g.StableID, StableIDSource: g.StableIDSource, Index: g.Index, Vendor: g.Vendor, Name: g.Name,
			TotalVRAMBytes: g.TotalVRAMBytes, UsedVRAMBytes: g.UsedVRAMBytes, FreeVRAMBytes: g.FreeVRAMBytes,
			UtilizationPct: g.UtilizationPct, PowerWatts: g.PowerWatts, TempC: g.TempC,
			TelemetrySupported: g.TelemetrySupported, UnsupportedReason: g.UnsupportedReason, Monitored: prefs.preference(g.StableID).Monitored,
			Processes: []LiveGPUProcess{}, ManagedInstances: []ManagedGPUInstance{},
		}
		seen := map[string]bool{}
		for _, p := range g.Processes {
			owner := owners[p.PID]
			card.Processes = append(card.Processes, LiveGPUProcess{p.PID, p.Name, p.Type, p.UsedVRAMBytes, owner.ID, owner.Name, owner.State})
			if owner.ID != "" && !seen[owner.ID] {
				card.ManagedInstances = append(card.ManagedInstances, owner)
				seen[owner.ID] = true
			}
		}
		live.Cards = append(live.Cards, card)
		if live.GPUScope.include(card) {
			monitored = append(monitored, g)
		}
	}
	return live, monitored
}

// 保留硬件接口原有的 GPUs 和 Processes 字段名，只给新增字段使用小写下划线。
type HostGPUProcess struct {
	hostprobe.GPUProcess
	InstanceID    string `json:"instance_id,omitempty"`
	InstanceName  string `json:"instance_name,omitempty"`
	InstanceState string `json:"instance_state,omitempty"`
}

type HostGPUCard struct {
	hostprobe.GPUInfo
	GPUPreference
	Processes        []HostGPUProcess
	ManagedInstances []ManagedGPUInstance `json:"managed_instances"`
}

type HostWithLiveGPU struct {
	hostprobe.HostSnapshot
	GPUs          []HostGPUCard
	LiveUpdatedAt int64    `json:"live_updated_at"`
	LiveStale     bool     `json:"live_stale"`
	PrefsRevision int64    `json:"prefs_revision"`
	GPUScope      GPUScope `json:"gpu_scope"`
}

func MergeHostLiveSnapshot(base hostprobe.HostSnapshot, live LiveGPUSnapshot, stale bool, prefs GPUPreferencesState) HostWithLiveGPU {
	r := HostWithLiveGPU{HostSnapshot: base, LiveUpdatedAt: live.UpdatedAt, LiveStale: stale, PrefsRevision: max(live.PrefsRevision, prefs.Revision),
		GPUScope: GPUScope{State: "unavailable", ScopeChangedAt: prefs.ChangedAt}}
	if !stale && !base.System.IsWSL2 {
		r.GPUScope = scopeWithPrefs(live.Cards, prefs)
	}
	r.HostSnapshot.GPUs = nil
	byID := map[string]int{}
	for _, g := range base.GPUs {
		if base.System.IsWSL2 && g.Vendor == "NVIDIA" {
			g.TelemetrySupported = false
		}
		g.Processes, g.UtilizationPct, g.PowerWatts, g.TempC = nil, nil, nil, nil
		g.UsedVRAMBytes, g.FreeVRAMBytes = 0, 0
		byID[g.StableID] = len(r.GPUs)
		r.GPUs = append(r.GPUs, HostGPUCard{GPUInfo: g, GPUPreference: prefs.preference(g.StableID)})
	}
	for _, c := range live.Cards {
		i, ok := byID[c.StableID]
		if !ok {
			i = len(r.GPUs)
			r.GPUs = append(r.GPUs, HostGPUCard{GPUPreference: prefs.preference(c.StableID)})
		}
		g := &r.GPUs[i]
		g.Index, g.StableID, g.StableIDSource = c.Index, c.StableID, c.StableIDSource
		if base.System.IsWSL2 && (g.Vendor == "NVIDIA" || c.Vendor == "NVIDIA") {
			if !ok {
				g.Name, g.Vendor, g.TotalVRAMBytes = c.Name, c.Vendor, c.TotalVRAMBytes
			}
			continue
		}
		g.Name, g.Vendor, g.TelemetrySupported = c.Name, c.Vendor, c.TelemetrySupported
		g.UnsupportedReason = c.UnsupportedReason
		g.TotalVRAMBytes, g.UsedVRAMBytes, g.FreeVRAMBytes = c.TotalVRAMBytes, c.UsedVRAMBytes, c.FreeVRAMBytes
		g.UtilizationPct, g.PowerWatts, g.TempC = c.UtilizationPct, c.PowerWatts, c.TempC
		g.ManagedInstances = c.ManagedInstances
		for _, p := range c.Processes {
			proc := hostprobe.GPUProcess{PID: p.PID, Name: p.Name, Type: p.Type, UsedVRAMBytes: p.UsedVRAMBytes}
			g.Processes = append(g.Processes, HostGPUProcess{proc, p.InstanceID, p.InstanceName, p.InstanceState})
		}
	}
	return r
}

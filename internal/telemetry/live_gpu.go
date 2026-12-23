package telemetry

import (
	"maps"
	"slices"
	"sync/atomic"
	"time"

	"local-llm-monitor/internal/hostprobe"
)

type GPUScope struct {
	State                   string `json:"state"`
	MonitoredCount          int    `json:"monitored_count"`
	SupportedMonitoredCount int    `json:"supported_monitored_count,omitempty"`
	TotalCount              int    `json:"total_count"`
	MonitoredVRAMBytes      uint64 `json:"monitored_vram_bytes"`
	PrefsChangedAt          int64  `json:"prefs_changed_at,omitempty"`
	ScopeChangedAt          int64  `json:"scope_changed_at,omitempty"`
}

type ManagedGPUInstance struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	State      string `json:"state"`
	RevisionID string `json:"revision_id,omitempty"`
}

type LiveGPUProcess struct {
	PID           int    `json:"pid"`
	Name          string `json:"name"`
	Type          string `json:"type"`
	UsedVRAMBytes uint64 `json:"used_vram_bytes"`
	InstanceID    string `json:"instance_id,omitempty"`
	InstanceName  string `json:"instance_name,omitempty"`
	InstanceState string `json:"instance_state,omitempty"`
	VRAMMissing   bool   `json:"vram_missing,omitempty"`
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
	UpdatedAt             int64             `json:"updated_at"`
	PrefsRevision         int64             `json:"prefs_revision"`
	OwnershipIncomplete   bool              `json:"ownership_incomplete,omitempty"`
	InstanceStates        map[string]string `json:"instance_states,omitempty"`
	InstanceKVCacheTokens map[string]int    `json:"-"`
	GPUScope              GPUScope          `json:"gpu_scope"`
	Cards                 []LiveGPUCard     `json:"cards"`
}

type LiveGPUStore struct {
	latest atomic.Pointer[LiveGPUSnapshot]
}

func (live LiveGPUSnapshot) Clone() LiveGPUSnapshot {
	live.InstanceStates = maps.Clone(live.InstanceStates)
	live.InstanceKVCacheTokens = maps.Clone(live.InstanceKVCacheTokens)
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
	s.latest.Store(new(live.Clone()))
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
	return live.Clone(), stale
}

func (scope *GPUScope) include(c LiveGPUCard) {
	scope.TotalCount++
	if !c.Monitored {
		return
	}
	scope.MonitoredCount++
	if c.TelemetrySupported {
		scope.SupportedMonitoredCount++
		scope.MonitoredVRAMBytes += c.TotalVRAMBytes
	}
}

func scopeWithPrefs(live *LiveGPUSnapshot, prefs GPUPreferencesState) GPUScope {
	scope := GPUScope{State: "unavailable", PrefsChangedAt: prefs.ChangedAt, ScopeChangedAt: live.GPUScope.ScopeChangedAt}
	incomplete := false
	for _, card := range live.Cards {
		card.Monitored = prefs.preference(card.StableID).Monitored
		scope.include(card)
		// AMD 只参与设备探测，不能把它当作本轮采集失败的监控显卡。
		if card.Monitored && !card.TelemetrySupported && card.Vendor != "AMD" {
			incomplete = true
		}
	}
	switch {
	case incomplete:
		scope.MonitoredVRAMBytes = 0
	case scope.SupportedMonitoredCount > 0:
		scope.State = "ok"
	case scope.TotalCount > 0 && scope.MonitoredCount == 0:
		scope.State = "all_unmonitored"
	}
	return scope
}

// 漏报的卡只补设备信息，不能把静态探测时的读数和进程当作本轮采样。
func (live LiveGPUSnapshot) withKnownGPUs(known []hostprobe.GPUInfo, prefs GPUPreferencesState) LiveGPUSnapshot {
	live.InstanceStates = maps.Clone(live.InstanceStates)
	live.InstanceKVCacheTokens = maps.Clone(live.InstanceKVCacheTokens)
	live.Cards = slices.Clip(live.Cards)
	for _, g := range known {
		if g.StableID == "" || slices.ContainsFunc(live.Cards, func(c LiveGPUCard) bool { return c.StableID == g.StableID }) {
			continue
		}
		live.Cards = append(live.Cards, LiveGPUCard{
			StableID: g.StableID, StableIDSource: g.StableIDSource, Index: g.Index, Vendor: g.Vendor, Name: g.Name,
			TotalVRAMBytes: g.TotalVRAMBytes, UnsupportedReason: g.UnsupportedReason, Monitored: prefs.preference(g.StableID).Monitored,
		})
	}
	live.GPUScope = scopeWithPrefs(&live, prefs)
	return live
}

func liveSnapshot(host HostSample, prefs GPUPreferencesState, owners map[int]ManagedGPUInstance) (LiveGPUSnapshot, []hostprobe.GPUInfo) {
	live := LiveGPUSnapshot{UpdatedAt: host.TS, PrefsRevision: prefs.Revision, Cards: make([]LiveGPUCard, 0, len(host.GPUs))}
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
			card.Processes = append(card.Processes, LiveGPUProcess{p.PID, p.Name, p.Type, p.UsedVRAMBytes, owner.ID, owner.Name, owner.State, !p.UsedVRAMValid})
			if owner.ID != "" && !seen[owner.ID] {
				card.ManagedInstances = append(card.ManagedInstances, owner)
				seen[owner.ID] = true
			}
		}
		live.Cards = append(live.Cards, card)
		if card.Monitored && card.TelemetrySupported {
			monitored = append(monitored, g)
		}
	}
	live.GPUScope = scopeWithPrefs(&live, prefs)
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
	r := HostWithLiveGPU{HostSnapshot: base, LiveUpdatedAt: live.UpdatedAt, LiveStale: stale, PrefsRevision: prefs.Revision,
		GPUScope: GPUScope{State: "unavailable", PrefsChangedAt: prefs.ChangedAt, ScopeChangedAt: live.GPUScope.ScopeChangedAt}}
	r.HostSnapshot.GPUs = nil
	byID := map[string]int{}
	for _, g := range base.GPUs {
		g.TelemetrySupported = false
		if stale && (g.UnsupportedReason == "" || g.Vendor != "AMD" && !base.System.IsWSL2) {
			g.UnsupportedReason = "显卡实时快照已过期"
		} else if g.UnsupportedReason == "" {
			g.UnsupportedReason = "本轮未采集到该显卡实时读数"
		}
		g.Processes, g.UtilizationPct, g.PowerWatts, g.TempC = nil, nil, nil, nil
		g.UsedVRAMBytes, g.FreeVRAMBytes = 0, 0
		byID[g.StableID] = len(r.GPUs)
		r.GPUs = append(r.GPUs, HostGPUCard{GPUInfo: g, GPUPreference: prefs.preference(g.StableID)})
	}
	if stale {
		return r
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
		if !c.TelemetrySupported && g.UnsupportedReason == "" {
			g.UnsupportedReason = "本轮未采集到该显卡实时读数"
		}
		if c.TotalVRAMBytes != 0 {
			g.TotalVRAMBytes = c.TotalVRAMBytes
		}
		g.UsedVRAMBytes, g.FreeVRAMBytes = c.UsedVRAMBytes, c.FreeVRAMBytes
		g.UtilizationPct, g.PowerWatts, g.TempC = c.UtilizationPct, c.PowerWatts, c.TempC
		g.ManagedInstances = c.ManagedInstances
		for _, p := range c.Processes {
			proc := hostprobe.GPUProcess{PID: p.PID, Name: p.Name, Type: p.Type, UsedVRAMBytes: p.UsedVRAMBytes, UsedVRAMValid: !p.VRAMMissing}
			g.Processes = append(g.Processes, HostGPUProcess{proc, p.InstanceID, p.InstanceName, p.InstanceState})
		}
	}
	if !base.System.IsWSL2 {
		r.GPUScope = live.withKnownGPUs(base.GPUs, prefs).GPUScope
	}
	return r
}

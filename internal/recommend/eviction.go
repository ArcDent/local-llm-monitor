package recommend

import (
	"cmp"
	"context"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"local-llm-monitor/internal/telemetry"
)

type candidate struct {
	EvictionCandidate
	byCard map[string]uint64
}

func (c candidate) reclaim(g PerGPUAllocation) uint64 {
	return cmp.Or(c.byCard[g.StableID], c.byCard[strconv.Itoa(g.Index)])
}

func processes(live telemetry.LiveGPUSnapshot, ram map[string]uint64, running map[string]RunningInstanceInfo) ([]candidate, uint64) {
	instances := map[string]*candidate{}
	seenOnGPU := map[string]bool{}
	managed := func(id, name, state string) *candidate {
		seenOnGPU[id] = true
		if id == "" || state != "" && state != "running" && state != "active" {
			return nil
		}
		if current, ok := live.InstanceStates[id]; ok && current != "running" && current != "active" {
			return nil
		}
		if inst := instances[id]; inst != nil {
			return inst
		}
		inst := &candidate{EvictionCandidate: EvictionCandidate{InstanceID: id, Name: cmp.Or(name, id), ReclaimRAMBytes: ram[id]}, byCard: map[string]uint64{}}
		instances[id] = inst
		return inst
	}
	var unmanaged uint64
	for _, c := range live.Cards {
		for _, owner := range c.ManagedInstances {
			managed(owner.ID, owner.Name, owner.State)
		}
		seen := map[int]bool{}
		for _, p := range c.Processes {
			inst := managed(p.InstanceID, p.InstanceName, p.InstanceState)
			if p.VRAMMissing || p.PID > 0 && seen[p.PID] {
				continue
			}
			seen[p.PID] = true
			if p.InstanceID == "" {
				unmanaged += p.UsedVRAMBytes
				continue
			}
			if inst == nil {
				continue
			}
			inst.byCard[cmp.Or(c.StableID, strconv.Itoa(c.Index))] += p.UsedVRAMBytes
			inst.ReclaimVRAMBytes += p.UsedVRAMBytes
		}
	}
	if running == nil {
		for id, bytes := range ram {
			if bytes > 0 && !seenOnGPU[id] {
				managed(id, id, "running")
			}
		}
	}
	for id, info := range running {
		if inst := managed(id, info.Name, "running"); inst != nil {
			inst.Name = cmp.Or(info.Name, inst.Name)
			inst.ReclaimRAMBytes = info.ReclaimRAMBytes
		}
	}
	candidates := make([]candidate, 0, len(instances))
	for _, c := range instances {
		if c.ReclaimVRAMBytes > 0 || c.ReclaimRAMBytes > 0 {
			candidates = append(candidates, *c)
		}
	}
	slices.SortFunc(candidates, func(a, b candidate) int {
		return cmp.Or(cmp.Compare(b.ReclaimVRAMBytes, a.ReclaimVRAMBytes),
			cmp.Compare(b.ReclaimRAMBytes, a.ReclaimRAMBytes), cmp.Compare(a.InstanceID, b.InstanceID))
	})
	return candidates, unmanaged
}

// 只修改模拟快照，不调用生产实例的停止接口。
func (e *engine) eviction(ctx context.Context, id TierID, target RecommendationTier, alternatives [][]gpu, fits func(*engine) bool) *EvictionSuggestion {
	ramGap := sub(target.Usage.RAMTotalBytes, e.ram)
	deficits := slices.Clone(target.PerGPU)
	coverage := func(c candidate) float64 {
		var score float64
		if ramGap > 0 {
			score += float64(min(c.ReclaimRAMBytes, ramGap)) / float64(ramGap)
		}
		for _, g := range deficits {
			if g.DeficitBytes > 0 {
				score += float64(min(c.reclaim(g), g.DeficitBytes)) / float64(g.DeficitBytes)
			}
		}
		return score
	}
	// 推荐配置可以重新选卡，微调只能补足指定显卡和内存的缺口。
	cards := slices.Concat(alternatives...)
	var c []candidate
	for _, inst := range e.candidates {
		if coverage(inst) > 0 || slices.ContainsFunc(cards, func(g gpu) bool { return inst.reclaim(g.PerGPUAllocation) > 0 }) {
			c = append(c, inst)
		}
	}
	slices.SortStableFunc(c, func(a, b candidate) int { return cmp.Compare(coverage(b), coverage(a)) })
	var best *EvictionSuggestion
	try := func(group []candidate) {
		sim := *e
		sim.cards = slices.Clone(e.cards)
		s := EvictionSuggestion{TargetTier: id, CanFitAfter: true}
		var names []string
		for _, c := range group {
			s.Instances = append(s.Instances, c.EvictionCandidate)
			s.ReclaimVRAMBytes += c.ReclaimVRAMBytes
			s.ReclaimRAMBytes += c.ReclaimRAMBytes
			names = append(names, c.Name)
			for i := range sim.cards {
				g := &sim.cards[i]
				reclaim := c.reclaim(g.PerGPUAllocation)
				g.FreeVRAMBytes = min(g.TotalVRAMBytes, g.FreeVRAMBytes+reclaim)
			}
		}
		if best != nil && best.ReclaimVRAMBytes+best.ReclaimRAMBytes <= s.ReclaimVRAMBytes+s.ReclaimRAMBytes {
			return
		}
		sim.ram += s.ReclaimRAMBytes
		if sim.ramTotal > 0 {
			sim.ram = min(sim.ram, sim.ramTotal)
		}
		if fits(&sim) {
			s.Summary = fmt.Sprintf("手动停止 %d 个生产实例后预计可放下：%s。", len(group), strings.Join(names, "、"))
			best = &s
		}
	}
	limit := len(c)
	if limit > 12 {
		limit = 2
	}
	for k := 1; k <= limit && best == nil && ctx.Err() == nil; k++ {
		var visit func(int, []candidate)
		visit = func(start int, group []candidate) {
			if ctx.Err() != nil {
				return
			}
			if len(group) == k {
				try(group)
				return
			}
			for i := start; i <= len(c)-(k-len(group)); i++ {
				visit(i+1, append(group, c[i]))
			}
		}
		visit(0, nil)
	}
	// 大集合先精确检查单个和两个生产实例，再按剩余缺口重排。
	if best == nil && len(c) > limit {
		for i := range c {
			if ctx.Err() != nil {
				break
			}
			pick := i
			for j := i + 1; j < len(c); j++ {
				if coverage(c[j]) > coverage(c[pick]) {
					pick = j
				}
			}
			c[i], c[pick] = c[pick], c[i]
			ramGap = sub(ramGap, c[i].ReclaimRAMBytes)
			for j, g := range deficits {
				deficits[j].DeficitBytes = sub(g.DeficitBytes, c[i].reclaim(g))
			}
			if i >= 2 {
				try(c[:i+1])
				if best != nil {
					best.Summary = "近似腾挪建议（候选实例较多）。" + best.Summary
					break
				}
			}
		}
	}
	return best
}

package recommend

import (
	"cmp"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"

	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/modelmeta"
	"local-llm-monitor/internal/telemetry"
	"local-llm-monitor/internal/unitgen"
)

const (
	MiB            = 1 << 20
	GiB            = 1 << 30
	visibleDevices = "CUDA_VISIBLE_DEVICES"
)

func sub(a, b uint64) uint64 { return a - min(a, b) }
func ceilDiv(n, d uint64) uint64 {
	if n == 0 {
		return 0
	}
	return 1 + (n-1)/d
}

type gpu struct {
	PerGPUAllocation
	vendor  string
	compute float64
}

func (g gpu) margin() uint64 { return max(GiB, ceilDiv(g.TotalVRAMBytes, 20)) }
func (g gpu) usable() uint64 { return sub(g.FreeVRAMBytes, g.margin()) }
func (g gpu) ktOK() bool     { return strings.EqualFold(g.vendor, "NVIDIA") && g.compute >= 8 }
func (g gpu) device() string {
	if strings.HasPrefix(g.StableID, "GPU-") || strings.HasPrefix(g.StableID, "MIG-") {
		return g.StableID
	}
	return strconv.Itoa(g.Index)
}
func devices(cards []gpu) string {
	ids := make([]string, len(cards))
	for i, c := range cards {
		ids[i] = c.device()
	}
	return strings.Join(ids, ",")
}

func freeValid(c telemetry.LiveGPUCard) bool {
	if c.TotalVRAMBytes > 0 && c.FreeVRAMBytes > c.TotalVRAMBytes {
		return false
	}
	return c.TelemetrySupported && c.UsedVRAMBytes > 0 || c.FreeVRAMBytes > 0 && c.UnsupportedReason == ""
}

func hardware(host hostprobe.HostSnapshot, live telemetry.LiveGPUSnapshot) ([]gpu, bool) {
	var cards []gpu
	missing := false
	matched := make([]bool, len(host.GPUs))
	for _, c := range live.Cards {
		i := slices.IndexFunc(host.GPUs, func(g hostprobe.GPUInfo) bool { return c.StableID != "" && g.StableID == c.StableID })
		if i < 0 {
			i = slices.IndexFunc(host.GPUs, func(g hostprobe.GPUInfo) bool { return g.Index == c.Index })
		}
		var h hostprobe.GPUInfo
		if i >= 0 {
			h = host.GPUs[i]
			matched[i] = true
		}
		total := cmp.Or(c.TotalVRAMBytes, h.TotalVRAMBytes)
		if total == 0 && strings.EqualFold(c.Vendor, "AMD") && !c.TelemetrySupported {
			continue
		}
		if total == 0 || !freeValid(c) || c.FreeVRAMBytes > total {
			missing = true
			c.FreeVRAMBytes = 0
		}
		cc, _ := strconv.ParseFloat(h.ComputeCap, 64)
		cards = append(cards, gpu{PerGPUAllocation: PerGPUAllocation{StableID: cmp.Or(c.StableID, h.StableID, strconv.Itoa(c.Index)), Index: c.Index, Name: cmp.Or(c.Name, h.Name), TotalVRAMBytes: total, FreeVRAMBytes: c.FreeVRAMBytes}, vendor: cmp.Or(h.Vendor, c.Vendor), compute: cc})
	}
	// 缺卡时只保留静态容量供参考，不能用开机时的空闲读数替代本轮采样。
	for i, h := range host.GPUs {
		if matched[i] || h.TotalVRAMBytes == 0 && !h.TelemetrySupported {
			continue
		}
		missing = true
		cc, _ := strconv.ParseFloat(h.ComputeCap, 64)
		cards = append(cards, gpu{PerGPUAllocation: PerGPUAllocation{StableID: cmp.Or(h.StableID, strconv.Itoa(h.Index)), Index: h.Index, Name: h.Name, TotalVRAMBytes: h.TotalVRAMBytes}, vendor: h.Vendor, compute: cc})
	}
	slices.SortStableFunc(cards, func(a, b gpu) int { return cmp.Compare(a.Index, b.Index) })
	return cards, missing || len(cards) == 0
}

func sameType(a, b gpu) bool {
	return a.Name != "" && a.Name == b.Name && a.TotalVRAMBytes == b.TotalVRAMBytes && a.vendor == b.vendor
}

func (e *engine) groups() [][]gpu {
	cards := slices.Clone(e.cards)
	slices.SortStableFunc(cards, func(a, b gpu) int { return cmp.Compare(b.usable(), a.usable()) })
	var groups [][]gpu
	for _, g := range cards {
		if e.fw != kt || g.ktOK() {
			groups = append(groups, []gpu{g})
		}
	}
	if len(groups) == 0 {
		return [][]gpu{{{}}}
	}
	if e.fw == kt || !e.has(e.tpFlag()) {
		return groups
	}
	var pools [][]gpu
	for _, g := range cards {
		i := slices.IndexFunc(pools, func(pool []gpu) bool { return sameType(pool[0], g) })
		if i < 0 {
			pools = append(pools, []gpu{g})
		} else {
			pools[i] = append(pools[i], g)
		}
	}
	for _, n := range []int{2, 4, 8} {
		if e.fw != llama && !e.divisible(n) {
			continue
		}
		for _, pool := range pools {
			if len(pool) >= n {
				groups = append(groups, pool[:n])
			}
		}
	}
	if e.fw == llama {
		for n := 2; n <= len(cards); n++ {
			if (n == 2 || n == 4 || n == 8) && !slices.ContainsFunc(cards[:n], func(g gpu) bool { return !sameType(cards[0], g) }) {
				continue
			}
			groups = append(groups, cards[:n])
		}
	}
	return groups
}

func (e *engine) tpFlag() string {
	switch e.fw {
	case llama:
		return "--tensor-split"
	case vllm:
		return "--tensor-parallel-size"
	default:
		return "--tp-size"
	}
}
func (e *engine) divisible(n int) bool {
	// MLA 的单个压缩头在各卡复制，不参与张量切分。
	if e.fw == vllm && e.model.KV.Kind == modelmeta.AttentionMLA && e.model.KV.NumKVHeads == 1 {
		return true
	}
	return e.model.KV.NumKVHeads > 0 && e.model.KV.NumKVHeads%n == 0
}

func (e *engine) visibleCards(p params, env []unitgen.EnvPair) ([]gpu, error) {
	cards := e.cards
	if len(cards) == 0 {
		return []gpu{{}}, nil
	}
	for _, pair := range env {
		if pair.Key != visibleDevices {
			continue
		}
		cards = nil
		for id := range strings.SplitSeq(pair.Value, ",") {
			id = strings.TrimSpace(id)
			i := slices.IndexFunc(e.cards, func(g gpu) bool { return g.StableID == id || strconv.Itoa(g.Index) == id })
			if i < 0 || slices.Contains(cards, e.cards[i]) {
				return nil, fmt.Errorf("%s 指定的显卡不存在或重复", visibleDevices)
			}
			cards = append(cards, e.cards[i])
		}
	}
	if e.fw != llama && e.fw != strata {
		n := p.integer(e.tpFlag(), 1)
		if n < 1 || n > len(cards) {
			return nil, fmt.Errorf("张量并行卡数与所选显卡不符")
		}
		cards = cards[:n]
	}
	return cards, nil
}

func llamaDevices(visible []gpu, devices string) []gpu {
	var selected []gpu
	for name := range strings.SplitSeq(devices, ",") {
		name = strings.TrimSpace(name)
		if name == "" || strings.EqualFold(name, "none") || strings.EqualFold(name, "CPU") {
			return nil
		}
		// 数字只表示可见列表里的位置，不能同时匹配没有稳定标识时的物理下标。
		index, err := strconv.Atoi(strings.TrimPrefix(strings.ToUpper(name), "CUDA"))
		if err != nil {
			index = -1
			for i, g := range visible {
				if name != g.StableID && name != g.Name {
					continue
				}
				if index != -1 {
					return nil
				}
				index = i
			}
		}
		if index < 0 || index >= len(visible) || slices.Contains(selected, visible[index]) {
			return nil
		}
		selected = append(selected, visible[index])
	}
	return selected
}

// CheckSelectedGPUOrder 在提交方提供选卡清单时核对显卡标识和顺序。
func CheckSelectedGPUOrder(expected, actual []string) bool {
	return len(expected) == 0 || slices.Equal(expected, actual)
}

// CheckPerGPUResourceDelta 只复检所选卡，避免不同显卡的空闲变化相互抵消。
func CheckPerGPUResourceDelta(expected map[string]uint64, selectedIDs []string, currentLive telemetry.LiveGPUSnapshot) (changed bool, changes []PerGPUResourceChange, prevTotal uint64, curTotal uint64, deltaTotal int64) {
	if len(selectedIDs) == 0 {
		selectedIDs = slices.Sorted(maps.Keys(expected))
	}
	live := make(map[string]telemetry.LiveGPUCard, len(currentLive.Cards))
	for _, c := range currentLive.Cards {
		live[cmp.Or(c.StableID, strconv.Itoa(c.Index))] = c
	}
	seen := map[string]bool{}
	for _, id := range selectedIDs {
		if seen[id] {
			continue
		}
		seen[id] = true
		prev, known := expected[id]
		c, found := live[id]
		valid := found && c.TelemetrySupported && c.UnsupportedReason == "" && freeValid(c)
		var cur uint64
		if valid {
			cur = c.FreeVRAMBytes
		}
		prevTotal += prev
		curTotal += cur
		if !known || !valid || max(prev, cur)-min(prev, cur) > max(256*MiB, prev/20) {
			changes = append(changes, PerGPUResourceChange{StableID: id, Name: c.Name, PreviousFreeVRAMBytes: prev, CurrentFreeVRAMBytes: cur, DeltaBytes: int64(cur) - int64(prev)})
		}
	}
	return len(changes) > 0, changes, prevTotal, curTotal, int64(curTotal) - int64(prevTotal)
}

func CheckResourceDelta(prevFreeVRAM uint64, currentLive telemetry.LiveGPUSnapshot) (changed bool, curFree uint64, delta int64) {
	for _, c := range currentLive.Cards {
		if freeValid(c) {
			curFree += c.FreeVRAMBytes
		}
	}
	delta = int64(curFree) - int64(prevFreeVRAM)
	return max(curFree, prevFreeVRAM)-min(curFree, prevFreeVRAM) > max(256*MiB, prevFreeVRAM/20), curFree, delta
}

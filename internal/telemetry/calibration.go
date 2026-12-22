package telemetry

import (
	"slices"

	"local-llm-monitor/internal/instance"
)

type IdleResourceObservation struct {
	Instance          instance.Instance
	InvocationID      string
	RevisionID        string
	MeasuredVRAMBytes uint64
	MeasuredRAMBytes  uint64
	ObservedAt        int64 // 第五个采样点的 Unix 毫秒时间戳。
}

type idleWindow struct {
	invocation string
	revisionID string
	ram, vram  [5]uint64
	count      int
}

// 按值传入，排序不改变滑动窗口中的时间顺序。
func stableMedian(points [5]uint64) (uint64, bool) {
	slices.Sort(points[:])
	median := points[2]
	return median, points[4]-points[0] <= max(128<<20, median/50)
}

func (s *Scheduler) observeIdle(w *idleWindow, inst instance.Instance, invocation string, sample InstanceSample, fullVRAM *uint64) (IdleResourceObservation, bool) {
	if sample.Missing || sample.Processing == nil || *sample.Processing != 0 || sample.Queued == nil || *sample.Queued != 0 ||
		sample.MemoryAnonBytes == nil || *sample.MemoryAnonBytes == 0 || fullVRAM == nil {
		return IdleResourceObservation{}, false
	}
	if w == nil || w.invocation != invocation || w.revisionID != inst.CurrentRevisionID {
		w = &idleWindow{invocation: invocation, revisionID: inst.CurrentRevisionID}
	}
	w.ram[w.count], w.vram[w.count] = *sample.MemoryAnonBytes, *fullVRAM
	w.count++
	if w.count == len(w.ram) {
		ram, ramOK := stableMedian(w.ram)
		gpu, gpuOK := stableMedian(w.vram)
		if ramOK && gpuOK {
			return IdleResourceObservation{Instance: inst, InvocationID: invocation, RevisionID: w.revisionID,
				MeasuredVRAMBytes: gpu, MeasuredRAMBytes: ram, ObservedAt: sample.TS}, true
		}
		copy(w.ram[:], w.ram[1:])
		copy(w.vram[:], w.vram[1:])
		w.count--
	}
	if s.idleWindows == nil {
		s.idleWindows = make(map[string]*idleWindow)
	}
	s.idleWindows[inst.ID] = w
	return IdleResourceObservation{}, false
}

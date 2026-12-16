package telemetry

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"local-llm-monitor/internal/hostprobe"
)

type HostCollectorDeps struct {
	ProcRoot, SysRoot string
	Runner            hostprobe.CommandRunner
}
type HostSample struct {
	TS      int64 // 所有采样和查询时间均为 Unix 毫秒。
	CPUPct  *float64
	Memory  *hostprobe.MemoryInfo
	GPUs    []hostprobe.GPUInfo
	Missing bool // 只表示显卡缺失，CPU 和内存分别用 nil 表示缺失。
}
type HostCollector struct {
	d           HostCollectorDeps
	mu          sync.Mutex
	total, idle uint64
	hasCPU      bool
	isWSL2      bool
}

func NewHostCollector(d HostCollectorDeps) *HostCollector {
	if d.ProcRoot == "" {
		d.ProcRoot = "/proc"
	}
	if d.SysRoot == "" {
		d.SysRoot = "/sys"
	}
	if d.Runner == nil {
		d.Runner = hostprobe.ExecRunner{}
	}
	// 周期采集与首次硬件探测并行启动，不能依赖首次探测的完成时间。
	version, _ := os.ReadFile(filepath.Join(d.ProcRoot, "version"))
	lower := strings.ToLower(string(version))
	return &HostCollector{d: d, isWSL2: strings.Contains(lower, "microsoft") || strings.Contains(lower, "wsl")}
}
func (c *HostCollector) CollectOnce(ctx context.Context, now time.Time) (HostSample, error) {
	s := HostSample{TS: now.UnixMilli()}
	var cpuErr, memErr error
	var wg sync.WaitGroup
	wg.Go(func() { s.CPUPct, cpuErr = c.cpu() })
	wg.Go(func() {
		m, err := hostprobe.ProbeMemory(filepath.Join(c.d.ProcRoot, "meminfo"))
		memErr = err
		if err == nil {
			s.Memory = &m
		}
	})
	wg.Go(func() {
		if c.isWSL2 {
			s.Missing = true
			return
		}
		gpuCtx, cancel := context.WithTimeout(ctx, 1800*time.Millisecond)
		defer cancel()
		cards, ok, _, err := hostprobe.ProbeGPUs(gpuCtx, c.d.Runner, filepath.Join(c.d.SysRoot, "bus/pci/devices"))
		s.Missing = !ok || err != nil || gpuCtx.Err() != nil
		if !s.Missing {
			s.GPUs = cards
		}
	})
	wg.Wait()
	return s, errors.Join(cpuErr, memErr, ctx.Err())
}
func (c *HostCollector) cpu() (*float64, error) {
	data, err := os.ReadFile(filepath.Join(c.d.ProcRoot, "stat"))
	if err != nil {
		return nil, err
	}
	line, _, _ := strings.Cut(string(data), "\n")
	f := strings.Fields(line)
	if len(f) < 5 || f[0] != "cpu" {
		return nil, fmt.Errorf("无法读取整机 CPU 时间")
	}
	var total, idle uint64
	// guest 时间已包含在 user 和 nice 中。
	for i, x := range f[1:min(len(f), 9)] {
		v, err := strconv.ParseUint(x, 10, 64)
		if err != nil {
			return nil, err
		}
		total += v
		if i == 3 || i == 4 {
			idle += v
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	prev, prevIdle, valid := c.total, c.idle, c.hasCPU
	c.total, c.idle, c.hasCPU = total, idle, true
	if !valid || total <= prev || idle < prevIdle || idle-prevIdle > total-prev {
		return nil, nil
	}
	pct := 100 * float64(total-prev-(idle-prevIdle)) / float64(total-prev)
	return &pct, nil
}

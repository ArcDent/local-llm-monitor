package hostprobe

import (
	"context"
	"fmt"
	"path/filepath"
	"slices"
	"sync"
	"time"
)

type HostSnapshot struct {
	Ready              bool
	ProbedAt           time.Time
	CPU                CPUInfo
	Memory             MemoryInfo
	GPUs               []GPUInfo
	HasAvailableNVIDIA bool
	GPUStatusNote      string
	System             SystemInfo
}

type Config struct {
	ProcRoot, SysRoot string
	Runner            CommandRunner
	System            SystemEnv
}

type Prober struct {
	config   Config
	probeMu  sync.Mutex
	mu       sync.RWMutex
	snapshot HostSnapshot
}

func NewProber(config Config) *Prober {
	if config.ProcRoot == "" {
		config.ProcRoot = "/proc"
	}
	if config.SysRoot == "" {
		config.SysRoot = "/sys"
	}
	if config.Runner == nil {
		config.Runner = ExecRunner{}
	}
	if config.System.ProcVersionPath == "" {
		config.System.ProcVersionPath = filepath.Join(config.ProcRoot, "version")
	}
	if config.System.Runner == nil {
		config.System.Runner = config.Runner
	}
	return &Prober{config: config}
}

func (p *Prober) ProbeAll(ctx context.Context) (HostSnapshot, error) {
	p.probeMu.Lock()
	defer p.probeMu.Unlock()
	if err := ctx.Err(); err != nil {
		return HostSnapshot{}, err
	}
	var snapshot HostSnapshot
	var err error
	if snapshot.CPU, err = ProbeCPU(p.config.ProcRoot, p.config.SysRoot); err != nil {
		return HostSnapshot{}, fmt.Errorf("CPU 探测失败: %w", err)
	}
	if snapshot.Memory, err = ProbeMemory(filepath.Join(p.config.ProcRoot, "meminfo")); err != nil {
		return HostSnapshot{}, fmt.Errorf("内存探测失败: %w", err)
	}
	if snapshot.GPUs, snapshot.HasAvailableNVIDIA, snapshot.GPUStatusNote, err = ProbeGPUs(ctx, p.config.Runner, filepath.Join(p.config.SysRoot, "bus/pci/devices")); err != nil {
		return HostSnapshot{}, err
	}
	if snapshot.System, err = ProbeSystem(ctx, p.config.System); err != nil {
		return HostSnapshot{}, fmt.Errorf("系统探测失败: %w", err)
	}
	if snapshot.System.IsWSL2 && snapshot.HasAvailableNVIDIA {
		snapshot.GPUStatusNote = wslWarning
		for i := range snapshot.GPUs {
			gpu := &snapshot.GPUs[i]
			if gpu.Vendor == "NVIDIA" {
				gpu.UtilizationPct = nil
				gpu.Processes = nil
				gpu.TelemetrySupported = false
				gpu.UnsupportedReason = wslWarning
			}
		}
	}
	if err := ctx.Err(); err != nil {
		return HostSnapshot{}, err
	}
	snapshot.Ready = true
	snapshot.ProbedAt = time.Now()
	p.mu.Lock()
	p.snapshot = snapshot
	p.mu.Unlock()
	return cloneSnapshot(snapshot), nil
}

func (p *Prober) Snapshot() HostSnapshot {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return cloneSnapshot(p.snapshot)
}

func cloneSnapshot(snapshot HostSnapshot) HostSnapshot {
	snapshot.GPUs = slices.Clone(snapshot.GPUs)
	for i := range snapshot.GPUs {
		gpu := &snapshot.GPUs[i]
		gpu.Processes = slices.Clone(gpu.Processes)
		gpu.UtilizationPct = cloneNumber(gpu.UtilizationPct)
		gpu.PowerWatts = cloneNumber(gpu.PowerWatts)
		gpu.TempC = cloneNumber(gpu.TempC)
	}
	snapshot.System.Warnings = slices.Clone(snapshot.System.Warnings)
	return snapshot
}

func cloneNumber(value *float64) *float64 {
	if value == nil {
		return nil
	}
	copy := *value
	return &copy
}

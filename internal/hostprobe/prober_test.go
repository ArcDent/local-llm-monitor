package hostprobe_test

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"

	"local-llm-monitor/internal/hostprobe"
)

func probeConfig(t *testing.T) hostprobe.Config {
	t.Helper()
	proc := t.TempDir()
	writeFile(t, filepath.Join(proc, "cpuinfo"), fixture(t, "cpuinfo"))
	writeFile(t, filepath.Join(proc, "meminfo"), fixture(t, "meminfo"))
	return hostprobe.Config{
		ProcRoot: proc, SysRoot: "../testutil/fixtures/sys", Runner: nvidiaRunner(t),
		System: systemEnv(t, "Linux version 6.17.8-test (builder)", true, true),
	}
}

func TestProberManualReprobe(t *testing.T) {
	config := probeConfig(t)
	prober := hostprobe.NewProber(config)
	if prober.Snapshot().Ready || !prober.Snapshot().ProbedAt.IsZero() {
		t.Fatal("a new prober must not claim to have probed the host")
	}
	first, err := prober.ProbeAll(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if !first.Ready || !prober.Snapshot().Ready || first.ProbedAt.IsZero() || first.CPU.PhysicalCores != 14 || first.Memory.AvailableBytes != 21474836480 || !first.HasAvailableNVIDIA || len(first.GPUs) != 1 || first.System.Distro == "" {
		t.Fatalf("initial snapshot = %+v", first)
	}
	writeFile(t, filepath.Join(config.ProcRoot, "meminfo"), []byte(strings.Replace(string(fixture(t, "meminfo")), "20971520", "10485760", 1)))
	second, err := prober.ProbeAll(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if second.Memory.AvailableBytes != 10737418240 || !second.ProbedAt.After(first.ProbedAt) || !reflect.DeepEqual(prober.Snapshot(), second) {
		t.Fatalf("manual reprobe = %+v", second)
	}
}

func TestProberWSL2UnavailableTelemetry(t *testing.T) {
	config := probeConfig(t)
	writeFile(t, config.System.ProcVersionPath, []byte("Linux version 6.6.87.2-microsoft-standard-WSL2 (builder)"))
	snapshot, err := hostprobe.NewProber(config).ProbeAll(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	gpu := snapshot.GPUs[0]
	if !snapshot.System.IsWSL2 || !snapshot.HasAvailableNVIDIA || gpu.UtilizationPct != nil || gpu.Processes != nil || gpu.TelemetrySupported || !strings.Contains(gpu.UnsupportedReason, "逐进程显存和 GPU 利用率") || !strings.Contains(snapshot.GPUStatusNote, "WSL2") || gpu.TotalVRAMBytes != 12884901888 {
		t.Fatalf("WSL2 snapshot = %+v, GPU = %+v", snapshot, gpu)
	}
}

func TestProberReturnsIndependentSnapshots(t *testing.T) {
	for _, source := range []string{"ProbeAll", "Snapshot"} {
		t.Run(source, func(t *testing.T) {
			config := probeConfig(t)
			config.System = systemEnv(t, "Linux version 6.17.8-test", true, false)
			prober := hostprobe.NewProber(config)
			result, err := prober.ProbeAll(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			if source == "Snapshot" {
				result = prober.Snapshot()
			}
			result.GPUs[0].Name = "changed"
			*result.GPUs[0].UtilizationPct = 0
			*result.GPUs[0].PowerWatts = 0
			*result.GPUs[0].TempC = 0
			result.GPUs[0].Processes[0].PID = 0
			result.System.Warnings[0] = "changed"
			stored := prober.Snapshot()
			gpu := stored.GPUs[0]
			if gpu.Name != "NVIDIA GeForce RTX 4080 Laptop GPU" || *gpu.UtilizationPct != 42 || *gpu.PowerWatts != 85 || *gpu.TempC != 62 || gpu.Processes[0].PID != 4101 || !strings.Contains(stored.System.Warnings[0], "linger") {
				t.Fatalf("caller changed the stored snapshot: %+v", stored)
			}
		})
	}
}

func TestProberFailedReprobeKeepsSnapshot(t *testing.T) {
	for _, failure := range []string{"missing meminfo", "canceled"} {
		t.Run(failure, func(t *testing.T) {
			config := probeConfig(t)
			prober := hostprobe.NewProber(config)
			before, err := prober.ProbeAll(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			if failure == "canceled" {
				cancel()
			} else if err := os.Remove(filepath.Join(config.ProcRoot, "meminfo")); err != nil {
				t.Fatal(err)
			}
			if _, err := prober.ProbeAll(ctx); err == nil {
				t.Fatal("failed or canceled reprobe must return an error")
			}
			if !reflect.DeepEqual(prober.Snapshot(), before) {
				t.Fatal("failed reprobe replaced the last successful snapshot")
			}
		})
	}
}

func TestProberConcurrentReadersAndReprobes(t *testing.T) {
	prober := hostprobe.NewProber(probeConfig(t))
	if _, err := prober.ProbeAll(context.Background()); err != nil {
		t.Fatal(err)
	}
	var workers sync.WaitGroup
	for worker := 0; worker < 8; worker++ {
		workers.Go(func() {
			for iteration := 0; iteration < 5; iteration++ {
				snapshot := prober.Snapshot()
				if worker%2 == 0 {
					var err error
					snapshot, err = prober.ProbeAll(context.Background())
					if err != nil {
						t.Error(err)
						return
					}
				}
				snapshot.GPUs[0].Name = "local copy"
				*snapshot.GPUs[0].UtilizationPct = 0
				snapshot.GPUs[0].Processes[0].PID = 0
			}
		})
	}
	workers.Wait()
	gpu := prober.Snapshot().GPUs[0]
	if gpu.Name != "NVIDIA GeForce RTX 4080 Laptop GPU" || *gpu.UtilizationPct != 42 || gpu.Processes[0].PID != 4101 {
		t.Fatalf("concurrent callers changed stored GPU: %+v", gpu)
	}
}

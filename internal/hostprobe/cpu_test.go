package hostprobe_test

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/testutil"
)

func writeFile(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
}

func fixture(t *testing.T, name string) []byte {
	t.Helper()
	data, err := testutil.LoadFixture(name)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestProbeCPUHomeLinux(t *testing.T) {
	proc := t.TempDir()
	writeFile(t, filepath.Join(proc, "cpuinfo"), fixture(t, "cpuinfo"))
	got, err := hostprobe.ProbeCPU(proc, "../testutil/fixtures/sys")
	if err != nil {
		t.Fatal(err)
	}
	want := hostprobe.CPUInfo{
		Model:         "Synthetic Intel(R) Core(TM) i9-13900H",
		PhysicalCores: 14, LogicalThreads: 20, PCores: 6, ECores: 8,
		AVX2: true, NUMANodes: 1,
	}
	if got != want {
		t.Fatalf("CPU = %+v, want %+v", got, want)
	}
}

func TestProbeCPUHybridPMUTopology(t *testing.T) {
	proc, sys := t.TempDir(), t.TempDir()
	data := strings.ReplaceAll(string(fixture(t, "cpuinfo")), "f16c avx2", "f16c avx2 avx512f amx_tile")
	writeFile(t, filepath.Join(proc, "cpuinfo"), []byte(data))
	if err := os.CopyFS(sys, os.DirFS("../testutil/fixtures/sys")); err != nil {
		t.Fatal(err)
	}
	for id := 0; id < 20; id++ {
		if err := os.Remove(filepath.Join(sys, "devices/system/cpu", fmt.Sprintf("cpu%d/topology/core_type", id))); err != nil {
			t.Fatal(err)
		}
	}
	writeFile(t, filepath.Join(sys, "devices/cpu_core/cpus"), []byte("0-11\n"))
	writeFile(t, filepath.Join(sys, "devices/cpu_atom/cpus"), []byte("12-19\n"))
	writeFile(t, filepath.Join(sys, "devices/system/node/online"), []byte("0,2-3\n"))
	got, err := hostprobe.ProbeCPU(proc, sys)
	if err != nil {
		t.Fatal(err)
	}
	if got.PhysicalCores != 14 || got.PCores != 6 || got.ECores != 8 || !got.AVX512 || !got.AMX || got.NUMANodes != 3 {
		t.Fatalf("hybrid CPU = %+v", got)
	}
}

package hostprobe_test

import (
	"path/filepath"
	"testing"

	"local-llm-monitor/internal/hostprobe"
)

func TestProbeMemoryHomeLinux(t *testing.T) {
	path := filepath.Join(t.TempDir(), "meminfo")
	writeFile(t, path, fixture(t, "meminfo"))
	got, err := hostprobe.ProbeMemory(path)
	if err != nil {
		t.Fatal(err)
	}
	want := hostprobe.MemoryInfo{
		TotalBytes: 66571993088, AvailableBytes: 21474836480, CachedBytes: 17179869184,
		SwapTotalBytes: 41875931136, SwapUsedBytes: 9663676416,
	}
	if got != want {
		t.Fatalf("memory = %+v, want %+v", got, want)
	}
}

func TestProbeMemoryDoesNotEstimateMissingAvailable(t *testing.T) {
	path := filepath.Join(t.TempDir(), "meminfo")
	writeFile(t, path, []byte("MemTotal: 100 kB\nMemFree: 50 kB\nCached: 10 kB\nSwapTotal: 200 kB\nSwapFree: 100 kB\n"))
	if _, err := hostprobe.ProbeMemory(path); err == nil {
		t.Fatal("missing MemAvailable must not become an estimated or zero available value")
	}
}

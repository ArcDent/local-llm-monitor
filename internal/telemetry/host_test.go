package telemetry

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"testing/synctest"
	"time"

	"local-llm-monitor/internal/testutil"
)

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func put(t *testing.T, dir, name, text string) string {
	t.Helper()
	path := filepath.Join(dir, name)
	check(t, os.WriteFile(path, []byte(text), 0600))
	return path
}

type gpuRunner struct {
	delay time.Duration
	calls int
}

func (r *gpuRunner) Run(ctx context.Context, name string, args ...string) ([]byte, error) {
	r.calls++
	if name != "nvidia-smi" || fmt.Sprint(args) != "[-q -x]" {
		return nil, fmt.Errorf("wrong command")
	}
	select {
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-time.After(r.delay):
		return testutil.LoadFixture("nvidia-smi.xml")
	}
}

func TestHostEveryTickDespiteSlowGPU(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		root := t.TempDir()
		mem, err := testutil.LoadFixture("meminfo")
		check(t, err)
		put(t, root, "meminfo", string(mem))
		runner := &gpuRunner{delay: 500 * time.Millisecond}
		c := NewHostCollector(HostCollectorDeps{ProcRoot: root, SysRoot: root, Runner: runner})
		for i := range 4 {
			put(t, root, "stat", fmt.Sprintf("cpu %d 0 0 %d 0 0 0 0 5 0\n", 10*i, 30*i))
			if i == 2 {
				runner.delay = 2 * time.Second
			} else if i == 3 {
				runner.delay = 0
			}
			now := time.Unix(int64(2*i), 0)
			started := time.Now()
			s, err := c.CollectOnce(t.Context(), now)
			check(t, err)
			if elapsed := time.Since(started); i == 2 && elapsed != 1800*time.Millisecond {
				t.Fatalf("GPU tick %d: %v", i, elapsed)
			}
			if s.TS != now.UnixMilli() || s.Memory == nil || s.Memory.AvailableBytes != 20<<30 || (i == 0) != (s.CPUPct == nil) || i > 0 && *s.CPUPct != 25 {
				t.Fatalf("tick %d: %+v", i, s)
			}
			if runner.calls != i+1 || s.Missing != (i == 2) || !s.Missing && len(s.GPUs) != 1 {
				t.Fatalf("GPU tick %d: %+v", i, s)
			}
		}
	})
}

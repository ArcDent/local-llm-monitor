package telemetry

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestReadCgroupOOMKill(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "worker.service")
	check(t, os.Mkdir(dir, 0700))
	put(t, dir, "memory.events", "low 10\nhigh 11\nmax 17\noom 4\noom_group_kill 1\noom_kill 4294967297\n")
	got, err := ReadCgroupOOMKill(root, "/worker.service")
	check(t, err)
	if got != 4294967297 {
		t.Fatal(got)
	}
	if _, err := ReadCgroupOOMKill(root, "/other/../worker.service"); err == nil {
		t.Fatal("接受了含 .. 的控制组路径")
	}
	if got, err := ReadCgroupOOMKill(root, "/missing"); got != 0 || !errors.Is(err, os.ErrNotExist) {
		t.Fatal(got, err)
	}
	for _, body := range []string{"oom 3\noom_group_kill 1\n", "oom_kill -1\n", "oom_kill 0\n"} {
		put(t, dir, "memory.events", body)
		got, err := ReadCgroupOOMKill(root, "worker.service")
		if got != 0 || (err == nil) != (body == "oom_kill 0\n") {
			t.Fatalf("%q: %d, %v", body, got, err)
		}
	}
}

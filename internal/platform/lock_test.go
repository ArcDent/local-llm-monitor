package platform_test

import (
	"bufio"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"local-llm-monitor/internal/platform"
)

func crashLockHolder(t *testing.T, helper string) (string, *platform.SingleInstanceLock) {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "llm-crash-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	cmd := exec.Command(os.Args[0], "-test.run=^"+helper+"$")
	cmd.Env = append(os.Environ(), "LLMMON_LOCK_HELPER="+dir)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer cmd.Process.Kill()
	reader := bufio.NewScanner(stdout)
	if !reader.Scan() || reader.Text() != "ready" {
		t.Fatal("child did not acquire lock")
	}
	lockPath := filepath.Join(dir, "serve.lock")
	if lock, err := platform.AcquireLock(lockPath); err == nil {
		lock.Release()
		t.Fatal("cross-process lock was not exclusive")
	}
	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = cmd.Wait()
	lock, err := platform.AcquireLock(lockPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { lock.Release() })
	return dir, lock
}

func TestLockCrashReleasesFlock(t *testing.T) { crashLockHolder(t, "TestLockCrashHelper") }
func TestLockCrashHelper(t *testing.T)        { holdLock(t, nil) }

func holdLock(t *testing.T, setup func(string)) {
	dir := os.Getenv("LLMMON_LOCK_HELPER")
	if dir == "" {
		return
	}
	lock, err := platform.AcquireLock(filepath.Join(dir, "serve.lock"))
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Release()
	if setup != nil {
		setup(dir)
	}
	os.Stdout.WriteString("ready\n")
	select {}
}

func TestLockExcludesDataHomeChangesWithoutSocket(t *testing.T) {
	t.Setenv("XDG_RUNTIME_DIR", t.TempDir())
	t.Setenv("XDG_DATA_HOME", "/first")
	first, err := platform.ResolvePaths()
	if err != nil {
		t.Fatal(err)
	}
	lock, err := platform.AcquireLock(first.LockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Release()
	if err := platform.VerifyPrivateFile(first.LockPath); err != nil {
		t.Fatal(err)
	}
	t.Setenv("XDG_DATA_HOME", "/second")
	second, err := platform.ResolvePaths()
	if err != nil {
		t.Fatal(err)
	}
	if other, err := platform.AcquireLock(second.LockPath); err == nil {
		other.Release()
		t.Fatal("data home change bypassed the lock")
	}
	for _, name := range []string{"file", "directory"} {
		path := filepath.Join(first.RuntimeDir, name)
		if name == "file" {
			err = os.WriteFile(path, nil, 0600)
		} else {
			err = os.Mkdir(path, 0700)
		}
		if err != nil {
			t.Fatal(err)
		}
		if err := lock.CleanStaleSocket(path); err == nil {
			t.Fatalf("removed non-socket %s", name)
		}
		if _, err := os.Lstat(path); err != nil {
			t.Fatal(err)
		}
	}
	if err := lock.Release(); err != nil {
		t.Fatal(err)
	}
	if err := lock.CleanStaleSocket(first.ControlSocketPath); err == nil {
		t.Fatal("cleanup allowed without lock")
	}
	next, err := platform.AcquireLock(second.LockPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := next.Release(); err != nil {
		t.Fatal(err)
	}
}

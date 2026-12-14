//go:build linux_integration

package platform_test

import (
	"net"
	"os"
	"path/filepath"
	"testing"

	"local-llm-monitor/internal/platform"
)

func bindSocket(t *testing.T, path string) {
	t.Helper()
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	listener.SetUnlinkOnClose(false)
	t.Cleanup(func() { listener.Close() })
}

func TestLockSurvivesDataHomeChangeAndCleansOnlySockets(t *testing.T) {
	// Unix 套接字路径有长度限制，固定使用短目录。
	runtime, err := os.MkdirTemp("/tmp", "llm-lock-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(runtime) })
	t.Setenv("XDG_RUNTIME_DIR", runtime)
	t.Setenv("XDG_DATA_HOME", "/first")
	paths, err := platform.ResolvePaths()
	if err != nil {
		t.Fatal(err)
	}
	lock, err := platform.AcquireLock(paths.LockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Release()
	bindSocket(t, paths.ControlSocketPath)
	t.Setenv("XDG_DATA_HOME", "/second")
	other, err := platform.ResolvePaths()
	if err != nil {
		t.Fatal(err)
	}
	if next, err := platform.AcquireLock(other.LockPath); err == nil {
		next.Release()
		t.Fatal("second instance acquired lock")
	}
	if _, err := os.Lstat(paths.ControlSocketPath); err != nil {
		t.Fatalf("failed acquire touched socket: %v", err)
	}
	if err := platform.VerifyPrivateFile(paths.LockPath); err != nil {
		t.Fatal(err)
	}
	if err := lock.CleanStaleSocket(paths.ControlSocketPath); err != nil {
		t.Fatal(err)
	}
	if err := lock.Release(); err != nil {
		t.Fatal(err)
	}
	if err := lock.CleanStaleSocket(paths.ControlSocketPath); err == nil {
		t.Fatal("cleanup allowed without lock")
	}
	next, err := platform.AcquireLock(paths.LockPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := next.Release(); err != nil {
		t.Fatal(err)
	}
}

func TestLockSocketCrashHelper(t *testing.T) {
	holdLock(t, func(dir string) { bindSocket(t, filepath.Join(dir, "ctl.sock")) })
}

func TestLockCrashReleasesFlockButLeavesSocket(t *testing.T) {
	dir, lock := crashLockHolder(t, "TestLockSocketCrashHelper")
	socketPath := filepath.Join(dir, "ctl.sock")
	if _, err := os.Lstat(socketPath); err != nil {
		t.Fatal(err)
	}
	if err := lock.CleanStaleSocket(socketPath); err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("unix", socketPath)
	if err != nil {
		t.Fatal(err)
	}
	listener.Close()
}

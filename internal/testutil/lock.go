package testutil

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

// AcquireFileLock 以非阻塞 flock 轮询获取跨进程文件锁，等待受 ctx 超时控制。
func AcquireFileLock(ctx context.Context, path string) (func(), error) {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	for {
		err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			return func() {
				_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
				_ = f.Close()
			}, nil
		}
		if !errors.Is(err, syscall.EWOULDBLOCK) && !errors.Is(err, syscall.EAGAIN) {
			_ = f.Close()
			return nil, err
		}
		select {
		case <-ctx.Done():
			_ = f.Close()
			return nil, fmt.Errorf("等待集成测试文件锁 %s: %w", path, ctx.Err())
		case <-time.After(25 * time.Millisecond):
		}
	}
}

// AcquireSystemdLock 在当前用户机器范围串行化所有操作 systemd --user 的集成测试。
func AcquireSystemdLock(t testing.TB, ctx context.Context) func() {
	t.Helper()
	dir := os.Getenv("XDG_RUNTIME_DIR")
	if !filepath.IsAbs(dir) {
		dir = os.TempDir()
	}
	lockPath := filepath.Join(dir, fmt.Sprintf("llmmon-linux-integration-%d.lock", os.Getuid()))
	release, err := AcquireFileLock(ctx, lockPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(release)
	return release
}

package testutil

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"
)

func TestAcquireFileLockMutualExclusionAndTimeout(t *testing.T) {
	path := filepath.Join(t.TempDir(), "integration.lock")
	release, err := AcquireFileLock(t.Context(), path)
	if err != nil {
		t.Fatalf("首次加锁失败: %v", err)
	}

	short, cancel := context.WithTimeout(t.Context(), 100*time.Millisecond)
	defer cancel()
	if _, err := AcquireFileLock(short, path); !errors.Is(err, context.DeadlineExceeded) {
		release()
		t.Fatalf("持锁期间第二次加锁应超时，实际: %v", err)
	}

	acquired := make(chan error, 1)
	go func() {
		waitCtx, stop := context.WithTimeout(t.Context(), 2*time.Second)
		defer stop()
		rel, err := AcquireFileLock(waitCtx, path)
		if err == nil {
			rel()
		}
		acquired <- err
	}()
	time.Sleep(60 * time.Millisecond)
	release()

	if err := <-acquired; err != nil {
		t.Fatalf("释锁后等待方应成功获取锁，实际: %v", err)
	}
}

package platform

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"

	"golang.org/x/sys/unix"
)

type SingleInstanceLock struct {
	mu   sync.Mutex
	file *os.File
}

func AcquireLock(lockPath string) (*SingleInstanceLock, error) {
	if err := EnsurePrivateDir(filepath.Dir(lockPath)); err != nil {
		return nil, err
	}
	file, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR|unix.O_NOFOLLOW, 0600)
	if err != nil {
		return nil, err
	}
	if err := VerifyPrivateFile(lockPath); err != nil {
		file.Close()
		return nil, err
	}
	if err := unix.Flock(int(file.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		file.Close()
		return nil, fmt.Errorf("已有一份 local-llm-monitor 在运行，无法获取锁 %q: %w", lockPath, err)
	}
	return &SingleInstanceLock{file: file}, nil
}

func (l *SingleInstanceLock) CleanStaleSocket(sockPath string) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.file == nil {
		return fmt.Errorf("必须持有排他锁才能清理控制套接字")
	}
	info, err := os.Lstat(sockPath)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSocket == 0 {
		return fmt.Errorf("%q 不是 Unix socket，拒绝删除", sockPath)
	}
	return os.Remove(sockPath)
}

func (l *SingleInstanceLock) Release() error {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.file == nil {
		return nil
	}
	err := l.file.Close()
	l.file = nil
	return err
}

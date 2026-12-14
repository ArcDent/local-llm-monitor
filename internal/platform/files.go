package platform

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

func EnsurePrivateDir(path string) error {
	if err := os.MkdirAll(path, 0700); err != nil {
		return err
	}
	return verifyPrivate(path, 0700, true)
}

func VerifyPrivateFile(path string) error {
	if err := verifyPrivate(filepath.Dir(path), 0700, true); err != nil {
		return err
	}
	return verifyPrivate(path, 0600, false)
}

func verifyPrivate(path string, mode os.FileMode, directory bool) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	stat := info.Sys().(*syscall.Stat_t)
	if (directory && !info.IsDir()) || (!directory && !info.Mode().IsRegular()) {
		return fmt.Errorf("%q 类型不符，需要私有目录或普通文件；请检查路径并执行 chmod %o %q", path, mode, path)
	}
	if info.Mode()&(os.ModePerm|os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != mode {
		return fmt.Errorf("%q 权限必须严格为 %o；请执行 chmod %o %q", path, mode, mode, path)
	}
	if stat.Uid != uint32(os.Getuid()) {
		return fmt.Errorf("%q 属主 UID %d 不是当前 UID %d；请先修正属主，再执行 chmod %o %q", path, stat.Uid, os.Getuid(), mode, path)
	}
	return nil
}

func WritePrivateFileAtomic(path string, data []byte) error {
	if err := EnsurePrivateDir(filepath.Dir(path)); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".private-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err := f.Write(data); err != nil {
		f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

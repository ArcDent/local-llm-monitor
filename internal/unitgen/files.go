package unitgen

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

var ErrRenameSync = errors.New("文件已改名，但目录同步失败")

var syncDir = SyncDir

func SyncDir(path string) error {
	dir, err := os.Open(path)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

// 单元文件和覆盖文件都只在同一目录内改名。
func Rename(old, next string) error {
	if err := os.Rename(old, next); err != nil {
		return err
	}
	if err := syncDir(filepath.Dir(next)); err != nil {
		return fmt.Errorf("%w：%w", ErrRenameSync, err)
	}
	return nil
}

func WriteUnit(path string, data []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".llm-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err = tmp.Write(data); err == nil {
		err = tmp.Sync()
	}
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return Rename(tmp.Name(), path)
}

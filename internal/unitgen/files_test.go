package unitgen

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestWriteUnitReportsSyncFailureAfterRename(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "test.service")
	failure := errors.New("目录同步失败")
	defer func() { syncDir = SyncDir }()
	syncDir = func(got string) error {
		if got != dir {
			t.Fatal(got)
		}
		return failure
	}
	err := WriteUnit(path, []byte("new"))
	if !errors.Is(err, ErrRenameSync) || !errors.Is(err, failure) {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "new" {
		t.Fatal(string(data), err)
	}
	if err := Rename(path+".missing", path); !errors.Is(err, os.ErrNotExist) || errors.Is(err, ErrRenameSync) {
		t.Fatal(err)
	}
}

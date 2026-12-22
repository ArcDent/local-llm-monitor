package modelmeta

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"local-llm-monitor/internal/store"
)

func TestModelDirsRevisionConflict(t *testing.T) {
	db, err := store.Open(filepath.Join(t.TempDir(), "db", "monitor.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	d := DirManager{Store: db}
	ctx := t.Context()
	dirs, base, err := d.ListDirsWithRevision(ctx)
	if err != nil || len(dirs) != 0 || base != "0" {
		t.Fatal(dirs, base, err)
	}
	type result struct {
		saved []string
		rev   string
		err   error
	}
	start := make(chan struct{})
	results := make(chan result, 2)
	for _, dir := range []string{t.TempDir(), t.TempDir()} {
		go func() {
			<-start
			saved, rev, err := d.SetDirsWithRevision(ctx, []string{dir + "/.", dir}, base)
			results <- result{saved, rev, err}
		}()
	}
	close(start)
	winner, loser := <-results, <-results
	if winner.err != nil {
		winner, loser = loser, winner
	}
	if winner.err != nil || winner.rev != "1" || len(winner.saved) != 1 || !errors.Is(loser.err, ErrDirsRevisionConflict) {
		t.Fatal(winner, loser)
	}
	dirs, rev, err := d.ListDirsWithRevision(ctx)
	if err != nil || rev != winner.rev || !slices.Equal(dirs, winner.saved) {
		t.Fatal("旧页面覆盖了已保存的模型目录", dirs, rev, err)
	}
	if _, _, err := d.SetDirsWithRevision(ctx, []string{"relative"}, rev); err == nil {
		t.Fatal("接受了相对路径")
	}
	if _, err := d.SetDirs(ctx, nil); err != nil {
		t.Fatal(err)
	}
	if _, _, err := d.SetDirsWithRevision(ctx, dirs, rev); !errors.Is(err, ErrDirsRevisionConflict) {
		t.Fatal("旧接口写入后仍接受过期修订号", err)
	}
	if dirs, rev, err := d.ListDirsWithRevision(ctx); err != nil || rev != "2" || len(dirs) != 0 {
		t.Fatal(dirs, rev, err)
	}
}

func TestDirManagerScanGroupsAndMissingShards(t *testing.T) {
	db, err := store.Open(filepath.Join(t.TempDir(), "db", "monitor.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	d := DirManager{Store: db}
	ctx := t.Context()
	if dirs, err := d.ListDirs(ctx); err != nil || len(dirs) > 0 {
		t.Fatalf("empty dirs: %q, %v", dirs, err)
	}
	dir := t.TempDir()
	hf := filepath.Join(dir, "hf")
	if err := os.Mkdir(hf, 0700); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(hf, hfConfig), []byte(llamaJSON))
	writeFile(t, filepath.Join(hf, hfIndex), []byte(`{"weight_map":{"a":"1.safetensors","b":"2.safetensors"}}`))
	writeFile(t, filepath.Join(hf, "1.safetensors"), make([]byte, 13))
	writeFile(t, filepath.Join(dir, "a-00003-of-00003.gguf"), make([]byte, 123))
	writeFile(t, filepath.Join(dir, "a-00002-of-00003.gguf"), make([]byte, 7))
	proj := filepath.Join(dir, "b-MMproj.GGUF")
	writeFile(t, proj, make([]byte, 17))
	dirs, err := d.SetDirs(ctx, []string{dir + "/hf/..", dir})
	if err != nil || !slices.Equal(dirs, []string{dir}) {
		t.Fatalf("dirs: %q, %v", dirs, err)
	}
	for _, bad := range []string{"relative", proj, filepath.Join(dir, "missing")} {
		if _, err := d.SetDirs(ctx, []string{dir, bad}); err == nil {
			t.Fatalf("accepted %q", bad)
		}
	}
	result, err := d.Scan(ctx)
	if err != nil || result.Truncated || len(result.Models) != 3 {
		t.Fatalf("scan: %+v %v", result, err)
	}
	a, b, c := result.Models[0], result.Models[1], result.Models[2]
	if a.Path != filepath.Join(dir, "a-00001-of-00003.gguf") || a.SizeBytes != 130 || a.ShardCount != 2 || a.Role != "model" || !slices.Equal(a.MissingShards, []string{"a-00001-of-00003.gguf"}) {
		t.Fatalf("GGUF: %+v", a)
	}
	if b.Role != "mmproj" || b.Path != proj || b.SizeBytes != 17 || b.ShardCount != 1 {
		t.Fatalf("mmproj: %+v", b)
	}
	if c.Dir != dir || c.Path != hf || c.Format != FormatHF || c.SizeBytes != 13 || c.ShardCount != 1 || !slices.Equal(c.MissingShards, []string{"2.safetensors"}) {
		t.Fatalf("HF: %+v", c)
	}
}

func TestScanRootRejectsEscape(t *testing.T) {
	parent := t.TempDir()
	root := filepath.Join(parent, "registered")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(parent, "outside.gguf"), []byte("outside"))
	writeFile(t, filepath.Join(parent, "outside.safetensors"), []byte("outside"))
	for k, v := range map[string]string{"dir": "..", "link.gguf": "../outside.gguf", "link.safetensors": "../outside.safetensors", "absolute.gguf": filepath.Join(parent, "outside.gguf")} {
		if err := os.Symlink(v, filepath.Join(root, k)); err != nil {
			t.Fatal(err)
		}
	}
	writeFile(t, filepath.Join(root, "inside.gguf"), []byte("inside"))
	writeFile(t, filepath.Join(root, hfConfig), []byte(llamaJSON))
	writeFile(t, filepath.Join(root, hfIndex), []byte(`{"weight_map":{"a":"../outside.safetensors"}}`))
	result, err := ScanDirs(t.Context(), []string{root})
	if err != nil || len(result.Warnings) == 0 || len(result.Models) != 1 || result.Models[0].Path != filepath.Join(root, "inside.gguf") {
		t.Fatalf("escape: %+v, %v", result, err)
	}
	parseError(t, root, "分片路径无效")
	writeFile(t, filepath.Join(root, hfIndex), []byte(`{"weight_map":{"a":"link.safetensors"}}`))
	result, err = ScanDirs(t.Context(), []string{root})
	if err != nil || len(result.Models) != 2 || !slices.Equal(result.Models[0].MissingShards, []string{"link.safetensors"}) || result.Models[0].SizeBytes != 0 {
		t.Fatalf("shard link: %+v, %v", result, err)
	}
	if _, err := Parse(t.Context(), root, nil, ParseOptions{}); err == nil {
		t.Fatal("accepted link outside root")
	}
}

func TestScanLimits(t *testing.T) {
	dir := t.TempDir()
	deep := filepath.Join(dir, "1", "2", "3", "4", "5")
	if err := os.MkdirAll(deep, 0700); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(deep, "too-deep.gguf"), nil)
	writeFile(t, filepath.Join(filepath.Dir(deep), "visible.gguf"), nil)
	result, err := ScanDirs(t.Context(), []string{dir})
	if err != nil || !result.Truncated || len(result.Models) != 1 || filepath.Base(result.Models[0].Path) != "visible.gguf" {
		t.Fatalf("depth: %+v %v", result, err)
	}
	dir = t.TempDir()
	for i := range maxEntries + 1 {
		writeFile(t, filepath.Join(dir, fmt.Sprint(i)), nil)
	}
	result, err = ScanDirs(t.Context(), []string{dir})
	if err != nil || !result.Truncated {
		t.Fatalf("entry count: %+v %v", result, err)
	}
}

func TestUnindexedHFShardSequence(t *testing.T) {
	dir := hfDir(t, llamaJSON)
	first, middle, last := "model-00001-of-00003.safetensors", "model-00002-of-00003.safetensors", "model-00003-of-00003.safetensors"
	safe(t, filepath.Join(dir, last), map[string]int{"c": 3})
	safe(t, filepath.Join(dir, "other.safetensors"), map[string]int{"d": 4})
	parseError(t, dir, first)
	result, err := ScanDirs(t.Context(), []string{dir})
	if err != nil || len(result.Models) != 1 || result.Models[0].ShardCount != 2 || !slices.Equal(result.Models[0].MissingShards, []string{first, middle}) {
		t.Fatalf("missing shards: %+v, %v", result, err)
	}
	safe(t, filepath.Join(dir, first), map[string]int{"a": 1})
	parseError(t, dir, middle)
	safe(t, filepath.Join(dir, middle), map[string]int{"b": 2})
	if m := mustParse(t, dir); m.TotalWeightBytes != 10 || len(m.ShardFiles) != 4 {
		t.Fatalf("complete group: %+v", m)
	}
	safe(t, filepath.Join(dir, "bad-00003-of-00002.safetensors"), map[string]int{"x": 1})
	parseError(t, dir, "编号")
}

func TestScanDirsDeduplicatesNestedAndLinkedDirs(t *testing.T) {
	parent := t.TempDir()
	child := filepath.Join(parent, "weights")
	if err := os.Mkdir(child, 0700); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(parent, "link")
	if err := os.Symlink(child, alias); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(child, "m.gguf"), []byte("gguf"))
	writeFile(t, filepath.Join(child, hfConfig), []byte(llamaJSON))
	writeFile(t, filepath.Join(child, hfIndex), []byte(`{"weight_map":{"a":"a.safetensors","b":"b.safetensors"}}`))
	safe(t, filepath.Join(child, "a.safetensors"), map[string]int{"a": 1})
	safe(t, filepath.Join(parent, "b.safetensors"), map[string]int{"b": 2})
	// 只有从父目录扫描时，链接目标才位于登记的模型目录内。
	if err := os.Symlink("../b.safetensors", filepath.Join(child, "b.safetensors")); err != nil {
		t.Fatal(err)
	}
	for _, dirs := range [][]string{{child, alias, parent}, {parent, alias, child}} {
		result, err := ScanDirs(t.Context(), dirs)
		if err != nil || len(result.Models) != 2 {
			t.Fatalf("scan: %+v, %v", result, err)
		}
		hf, gg := result.Models[0], result.Models[1]
		if hf.Dir != parent || hf.Path != child || len(hf.MissingShards) != 0 || hf.ShardCount != 2 || gg.Dir != child || gg.Path != filepath.Join(child, "m.gguf") {
			t.Fatalf("deduplication: %+v", result)
		}
	}
}

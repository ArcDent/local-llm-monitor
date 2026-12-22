package modelmeta

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"local-llm-monitor/internal/store"
)

const (
	modelDirsKey         = "model_dirs"
	modelDirsRevisionKey = "model_dirs_revision"
	maxEntries           = 2000
	maxDepth             = 4
)

var ErrDirsRevisionConflict = errors.New("模型目录已被其他页面修改，请刷新后重试")

type DirManager struct{ Store *store.Store }

func (d DirManager) ListDirs(ctx context.Context) ([]string, error) {
	dirs, _, err := d.ListDirsWithRevision(ctx)
	return dirs, err
}

func (d DirManager) ListDirsWithRevision(ctx context.Context) (dirs []string, revision string, err error) {
	var value string
	err = d.Store.DB().QueryRowContext(ctx, `SELECT COALESCE((SELECT value FROM settings WHERE key=?),'[]'),
 COALESCE((SELECT value FROM settings WHERE key=?),'0')`, modelDirsKey, modelDirsRevisionKey).Scan(&value, &revision)
	if err != nil {
		return nil, "", err
	}
	if err := json.Unmarshal([]byte(value), &dirs); err != nil {
		return nil, "", err
	}
	return dirs, revision, nil
}

func (d DirManager) SetDirs(ctx context.Context, dirs []string) ([]string, error) {
	saved, _, err := d.SetDirsWithRevision(ctx, dirs, "")
	return saved, err
}

func (d DirManager) SetDirsWithRevision(ctx context.Context, dirs []string, baseRevision string) (saved []string, newRevision string, err error) {
	err = d.Store.Write(ctx, func(tx *sql.Tx) error {
		var current string
		if err := tx.QueryRowContext(ctx, `SELECT COALESCE((SELECT value FROM settings WHERE key=?),'0')`, modelDirsRevisionKey).Scan(&current); err != nil {
			return err
		}
		if baseRevision != "" && baseRevision != current {
			return ErrDirsRevisionConflict
		}
		rev, err := strconv.ParseUint(current, 10, 64)
		if err != nil || rev == math.MaxUint64 {
			return errors.New("模型目录修订号无效")
		}
		saved, err = cleanDirs(dirs)
		if err != nil {
			return err
		}
		value, err := json.Marshal(saved)
		if err != nil {
			return err
		}
		newRevision = strconv.FormatUint(rev+1, 10)
		now := time.Now().UnixMilli()
		_, err = tx.ExecContext(ctx, `INSERT INTO settings(key,value,updated_at) VALUES(?,?,?),(?,?,?)
 ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`,
			modelDirsKey, string(value), now, modelDirsRevisionKey, newRevision, now)
		return err
	})
	if err != nil {
		return nil, "", err
	}
	return saved, newRevision, nil
}

func cleanDirs(dirs []string) ([]string, error) {
	clean := []string{}
	seen := map[string]bool{}
	for _, dir := range dirs {
		if !filepath.IsAbs(dir) {
			return nil, fmt.Errorf("模型目录必须是绝对路径: %s", dir)
		}
		dir = filepath.Clean(dir)
		if seen[dir] {
			continue
		}
		info, err := os.Stat(dir)
		if err != nil {
			return nil, err
		}
		if !info.IsDir() {
			return nil, fmt.Errorf("%s 不是目录", dir)
		}
		seen[dir] = true
		clean = append(clean, dir)
	}
	return clean, nil
}

type ScannedModel struct {
	Dir           string   `json:"dir"`
	Path          string   `json:"path"`
	Format        Format   `json:"format"`
	Role          string   `json:"role"`
	SizeBytes     int64    `json:"size_bytes"`
	ShardCount    int      `json:"shard_count"`
	MissingShards []string `json:"missing_shards,omitempty"`
}

type ScanResult struct {
	Models    []ScannedModel `json:"models"`
	Warnings  []string       `json:"warnings,omitempty"`
	Truncated bool           `json:"truncated"`
}

func (d DirManager) Scan(ctx context.Context) (ScanResult, error) {
	dirs, err := d.ListDirs(ctx)
	if err != nil {
		return ScanResult{}, err
	}
	return ScanDirs(ctx, dirs)
}

func ScanDirs(ctx context.Context, dirs []string) (ScanResult, error) {
	result := ScanResult{Models: []ScannedModel{}}
	s := dirScan{result: &result, remaining: maxEntries, missingLeft: maxEntries}
	for _, dir := range dirs {
		if err := ctx.Err(); err != nil {
			return result, err
		}
		if s.remaining == 0 {
			result.Truncated = true
			break
		}
		if !filepath.IsAbs(dir) {
			return result, fmt.Errorf("模型目录必须是绝对路径: %s", dir)
		}
		dir = filepath.Clean(dir)
		root, err := os.OpenRoot(dir)
		if err != nil {
			result.Warnings = append(result.Warnings, err.Error())
			continue
		}
		s.root, s.dir = root, dir
		s.files, s.folders = map[string]int64{}, map[string][]string{}
		s.walk(ctx, ".", 0)
		s.group(ctx)
		root.Close()
	}
	byPath := make(map[string]int)
	unique := result.Models[:0]
	for _, model := range result.Models {
		path := canonicalPath(model.Path)
		if i, ok := byPath[path]; ok {
			prev := unique[i]
			missing, oldMissing := len(model.MissingShards), len(prev.MissingShards)
			if missing < oldMissing || missing == oldMissing && len(model.Dir) > len(prev.Dir) {
				unique[i] = model
			}
			continue
		}
		byPath[path] = len(unique)
		unique = append(unique, model)
	}
	result.Models = unique
	slices.SortFunc(result.Models, func(a, b ScannedModel) int {
		if a.Dir != b.Dir {
			return strings.Compare(a.Dir, b.Dir)
		}
		return strings.Compare(a.Path, b.Path)
	})
	return result, ctx.Err()
}

type dirScan struct {
	root        *os.Root
	dir         string
	result      *ScanResult
	remaining   int
	missingLeft int
	files       map[string]int64
	folders     map[string][]string
}

func (s *dirScan) walk(ctx context.Context, rel string, depth int) {
	f, err := s.root.Open(rel)
	if err != nil {
		s.result.Warnings = append(s.result.Warnings, err.Error())
		return
	}
	entries, err := f.ReadDir(s.remaining + 1)
	f.Close()
	if err != nil && !errors.Is(err, io.EOF) {
		s.result.Warnings = append(s.result.Warnings, err.Error())
		return
	}
	if len(entries) > s.remaining {
		entries = entries[:s.remaining]
		s.result.Truncated = true
	}
	s.remaining -= len(entries)
	for _, entry := range entries {
		if ctx.Err() != nil {
			return
		}
		name := entry.Name()
		path := filepath.Join(rel, name)
		if entry.IsDir() {
			if depth >= maxDepth || s.remaining == 0 {
				s.result.Truncated = true
				continue
			}
			s.walk(ctx, path, depth+1)
			continue
		}
		if name != hfConfig && name != hfIndex && !isGGUF(name) && !strings.HasSuffix(name, ".safetensors") {
			continue
		}
		// 目录链接不递归；文件链接也只能由受限根目录解析。
		info, err := s.root.Stat(path)
		if err != nil {
			s.result.Warnings = append(s.result.Warnings, err.Error())
			continue
		}
		if !info.Mode().IsRegular() {
			continue
		}
		s.files[path] = info.Size()
		s.folders[rel] = append(s.folders[rel], name)
	}
}

func (s *dirScan) group(ctx context.Context) {
	for _, rel := range slices.Sorted(maps.Keys(s.folders)) {
		names := s.folders[rel]
		if ctx.Err() != nil {
			return
		}
		slices.Sort(names)
		byName := caseNames(names)
		seen := map[string]bool{}
		var safe []string
		for _, name := range names {
			if strings.HasSuffix(name, ".safetensors") {
				safe = append(safe, name)
			}
			if !isGGUF(name) || seen[name] {
				continue
			}
			group, err := ggufGroup(name, byName, len(names)+s.missingLeft)
			if errors.Is(err, errShardLimit) {
				s.result.Truncated = true
				continue
			}
			if err != nil {
				s.result.Warnings = append(s.result.Warnings, err.Error())
				continue
			}
			for _, file := range group {
				if _, ok := s.files[filepath.Join(rel, file)]; ok {
					seen[file] = true
				}
			}
			role := "model"
			if strings.Contains(strings.ToLower(name), "mmproj") {
				role = "mmproj"
			}
			s.add(rel, group[0], FormatGGUF, role, group)
		}
		if _, ok := s.files[filepath.Join(rel, hfConfig)]; !ok {
			continue
		}
		index := filepath.Join(rel, hfIndex)
		var err error
		if _, ok := s.files[index]; ok {
			safe, _, err = indexedShards(s.root, index)
		} else {
			safe, err = unindexedShards(safe, len(safe)+s.missingLeft)
		}
		if errors.Is(err, errShardLimit) {
			s.result.Truncated = true
			continue
		}
		if err != nil {
			s.result.Warnings = append(s.result.Warnings, err.Error())
			continue
		}
		if len(safe) > 0 {
			s.add(rel, "", FormatHF, "model", safe)
		}
	}
}

func (s *dirScan) add(rel, base string, format Format, role string, shards []string) {
	m := ScannedModel{Dir: s.dir, Path: filepath.Join(s.dir, rel, base), Format: format, Role: role}
	// 仅使用已在登记目录内看到的普通文件，索引不能扩大扫描范围。
	for _, name := range shards {
		if size, ok := s.files[filepath.Join(rel, name)]; ok {
			m.ShardCount++
			m.SizeBytes += size
		} else {
			// 索引和文件名可声明远多于目录条目数的缺失分片。
			if s.missingLeft == 0 {
				s.result.Truncated = true
				return
			}
			s.missingLeft--
			m.MissingShards = append(m.MissingShards, name)
		}
	}
	s.result.Models = append(s.result.Models, m)
}

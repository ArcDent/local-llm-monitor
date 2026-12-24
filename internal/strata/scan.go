package strata

import (
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"local-llm-monitor/internal/modelmeta"
)

func (m *Manager) checkPaths(ctx context.Context, target, source string) error {
	dirs, err := (modelmeta.DirManager{Store: m.Store}).ListDirs(ctx)
	if err != nil {
		return err
	}
	for i, path := range []string{source, target} {
		if path == "" {
			continue
		}
		var dir, rel string
		for _, base := range dirs {
			if sub, e := filepath.Rel(base, path); e == nil && filepath.IsLocal(sub) {
				dir, rel = base, sub
				break
			}
		}
		if dir == "" {
			return errors.New("请选择已登记的模型目录或其中的路径")
		}
		root, err := os.OpenRoot(dir)
		if err != nil {
			return err
		}
		defer root.Close()
		if i == 1 {
			if err := root.MkdirAll(rel, 0700); err != nil {
				return fmt.Errorf("请检查存放权重的目录：%w", err)
			}
		}
		f, err := root.Open(rel)
		if err != nil {
			return fmt.Errorf("无法打开模型路径，请检查路径是否在已登记的模型目录里：%w", err)
		}
		f.Close()
	}
	return nil
}

type Missing struct {
	Name  string `json:"name"`
	Bytes int64  `json:"bytes"`
	Role  string `json:"role"`
}
type File struct {
	Missing
	Path     string `json:"path"`
	Verified string `json:"verified"`
}
type Build struct {
	Family        string    `json:"family"`
	Model         string    `json:"model"`
	Title         string    `json:"title"`
	Custom        bool      `json:"custom"`
	Ready         bool      `json:"ready"`
	DownloadBytes int64     `json:"download_bytes"`
	Files         []File    `json:"files"`
	Missing       []Missing `json:"missing"`
}
type Unsupported struct {
	Path   string `json:"path"`
	Arch   string `json:"arch"`
	Reason string `json:"reason"`
}
type ScanResult struct {
	Builds      []Build       `json:"builds"`
	Unsupported []Unsupported `json:"unsupported"`
	Problems    []string      `json:"problems"`
}

type folderScan struct {
	Builds []struct {
		Build
		CanStart bool `json:"can_start"`
	}
	Files []struct {
		File
		Arch string
	}
	Kind     string
	Problems []string
}

func (m *Manager) Scan(ctx context.Context, id, path string) (ScanResult, error) {
	out := ScanResult{[]Build{}, []Unsupported{}, []string{}}
	v, err := m.version(ctx, id)
	if err != nil {
		return out, err
	}
	path = filepath.Clean(path)
	if err = m.checkPaths(ctx, "", path); err != nil {
		return out, err
	}
	var result struct {
		Specs   []spec
		Folders []folderScan
	}
	cmd := m.script(v, "scan", map[string]any{"hardware": hardware(m.Host.Snapshot()), "path": path})
	if err = m.readJSON(ctx, cmd, &result); err != nil {
		return out, err
	}
	for _, folder := range result.Folders {
		out.addFolder(folder, path, result.Specs)
	}
	return out, nil
}

func (out *ScanResult) addFolder(raw folderScan, path string, specs []spec) {
	previous := len(out.Builds) + len(out.Unsupported)
	used, arch := map[string]bool{}, map[string]string{}
	for _, f := range raw.Files {
		arch[f.Path] = f.Arch
	}
	add := func(b Build) {
		var size int64
		for _, f := range b.Files {
			used[f.Path] = true
			size += f.Bytes
		}
		for _, miss := range b.Missing {
			b.DownloadBytes += miss.Bytes
		}
		if b.Family == "" && len(b.Files) > 0 {
			file := b.Files[0]
			a := arch[file.Path]
			nearest := int64(math.MaxInt64)
			for _, s := range specs {
				if !slices.Contains(s.Archs, a) {
					continue
				}
				diff := max(s.Size, size) - min(s.Size, size)
				if diff < nearest {
					nearest = diff
					b.Family, b.Model, b.Title, b.Custom = s.Family, s.Model, s.Title, true
				}
			}
			if b.Family == "" {
				out.Unsupported = append(out.Unsupported, Unsupported{file.Path, a, fmt.Sprintf("Strata 不支持 %s 架构，请改用 llama.cpp", a)})
				return
			}
			b.Ready = len(b.Missing) == 0
		}
		out.Builds = append(out.Builds, b)
	}
	for _, b := range raw.Builds {
		// 官方有时会把同目录的几种架构都归到第一个自定义模型下。
		if b.Custom && b.Family != "" && len(b.Files) > 1 {
			first := arch[b.Files[0].Path]
			b.Files = slices.DeleteFunc(b.Files, func(f File) bool { return f.Role == "model" && arch[f.Path] != first })
		}
		b.Ready = b.CanStart
		add(b.Build)
	}
	for _, f := range raw.Files {
		if raw.Kind == "file" && f.Path != path {
			continue
		}
		if !used[f.Path] && f.Role == "model" && strings.EqualFold(filepath.Ext(f.Path), ".gguf") && f.Arch != "" {
			add(Build{Files: []File{f.File}, Missing: []Missing{}})
		}
	}
	for _, problem := range raw.Problems {
		if strings.HasPrefix(problem, "No model files (") ||
			len(out.Builds)+len(out.Unsupported) > previous && strings.HasPrefix(problem, "Strata does not know this model") {
			continue
		}
		out.Problems = append(out.Problems, problem)
	}
}

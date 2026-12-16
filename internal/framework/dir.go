package framework

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"local-llm-monitor/internal/platform"
	"local-llm-monitor/internal/store"
)

type FrameworkDirInfo struct {
	Dir        string `json:"dir"`
	DefaultDir string `json:"default_dir"`
	IsCustom   bool   `json:"is_custom"`
}

type FrameworkDirManager struct {
	Store *store.Store
	Paths platform.Paths
}

func (m *FrameworkDirManager) info(dir string) FrameworkDirInfo {
	def := m.Paths.FrameworksDir
	if dir == "" {
		dir = def
	}
	return FrameworkDirInfo{Dir: dir, DefaultDir: def, IsCustom: dir != def}
}

func (m *FrameworkDirManager) Get(ctx context.Context) (FrameworkDirInfo, error) {
	dir, err := m.Store.GetSetting(ctx, "framework_dir")
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return m.info(dir), err
}

func (m *FrameworkDirManager) Set(ctx context.Context, dir string) (FrameworkDirInfo, error) {
	if dir != "" {
		dir = filepath.Clean(dir)
	}
	info := m.info(dir)
	if _, err := m.prepare(info.Dir); err != nil {
		return FrameworkDirInfo{}, err
	}
	if !info.IsCustom {
		dir = ""
	}
	return info, m.Store.SetSetting(ctx, "framework_dir", dir)
}

func containsPath(parent, child string) bool {
	rel, err := filepath.Rel(parent, child)
	return err == nil && filepath.IsLocal(rel)
}

// 新目录还不存在时也要先检查已有的父目录，避免通过符号链接写入配置目录。
func resolvedPath(path string) (string, error) {
	p := filepath.Clean(path)
	for {
		_, err := os.Lstat(p)
		if err == nil {
			base, err := filepath.EvalSymlinks(p)
			if err != nil {
				return "", err
			}
			rel, err := filepath.Rel(p, path)
			return filepath.Join(base, rel), err
		}
		if !os.IsNotExist(err) || filepath.Dir(p) == p {
			return "", err
		}
		p = filepath.Dir(p)
	}
}

// 登记过的程序可能已经移走。逐段展开符号链接，保留尚不存在的尾部路径。
func resolvedRegistration(abs string) (string, error) {
	base, links := "/", 0
	for abs != "" {
		part, rest, _ := strings.Cut(abs, "/")
		abs = rest
		if part == "" || part == "." {
			continue
		}
		if part == ".." {
			base = filepath.Dir(base)
			continue
		}
		next := filepath.Join(base, part)
		info, err := os.Lstat(next)
		if err != nil && !os.IsNotExist(err) {
			return "", err
		}
		if info == nil || info.Mode()&os.ModeSymlink == 0 {
			base = next
			continue
		}
		links++
		if links > 40 {
			return "", fmt.Errorf("登记路径的符号链接层数过多：%s", next)
		}
		target, err := os.Readlink(next)
		if err != nil {
			return "", err
		}
		if filepath.IsAbs(target) {
			base = "/"
		}
		abs = target + "/" + rest
	}
	return base, nil
}

func (m *FrameworkDirManager) validate(dir string) (string, error) {
	if !filepath.IsAbs(dir) {
		return "", errors.New("框架目录必须是绝对路径")
	}
	real, err := resolvedPath(dir)
	if err != nil {
		return "", err
	}
	for _, path := range []string{dir, real} {
		first, _, _ := strings.Cut(strings.TrimPrefix(path, "/"), "/")
		switch first {
		case "", "bin", "sbin", "usr", "etc", "var", "proc", "sys", "dev", "boot", "lib", "lib64", "run":
			return "", errors.New("不能使用系统目录作为框架目录")
		}
	}
	for _, protected := range []string{m.Paths.ConfigDir, m.Paths.SecretsDir} {
		if protected == "" {
			continue
		}
		other, err := resolvedPath(protected)
		if err != nil {
			return "", err
		}
		if containsPath(other, real) || containsPath(real, other) || containsPath(protected, dir) || containsPath(dir, protected) {
			return "", errors.New("框架目录不能与配置目录或密钥目录重叠")
		}
	}
	return real, nil
}

func (m *FrameworkDirManager) prepare(dir string) (string, error) {
	real, err := m.validate(dir)
	if err != nil {
		return "", err
	}
	if err = os.MkdirAll(real, 0755); err != nil {
		return "", err
	}
	f, err := os.CreateTemp(real, ".writable-*")
	if err != nil {
		return "", fmt.Errorf("框架目录不可写：%w", err)
	}
	return real, errors.Join(f.Close(), os.Remove(f.Name()))
}

package framework

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

type ProcEnviron struct {
	Values                 map[string]string
	DuplicateLDLibraryPath bool
}

func ReadProcEnviron(procRoot string, pid int) (ProcEnviron, error) {
	data, err := os.ReadFile(filepath.Join(procRoot, strconv.Itoa(pid), "environ"))
	if err != nil {
		return ProcEnviron{}, err
	}
	env := ProcEnviron{Values: make(map[string]string)}
	for item := range strings.SplitSeq(string(data), "\x00") {
		key, value, ok := strings.Cut(item, "=")
		if !ok {
			continue
		}
		if _, seen := env.Values[key]; key == "LD_LIBRARY_PATH" && seen {
			env.DuplicateLDLibraryPath = true
			continue
		}
		env.Values[key] = value
	}
	return env, nil
}

func ResolveRuntimePath(entry, exeRealPath, cwd string) (string, bool) {
	_, real, ok := resolveRuntimePath(entry, exeRealPath, cwd)
	return real, ok
}

func validateLibraryPaths(entries []string) error {
	for _, entry := range entries {
		if strings.ContainsRune(entry, os.PathListSeparator) {
			return fmt.Errorf("单条运行库路径不能包含 %q，请分成多条填写", os.PathListSeparator)
		}
	}
	return nil
}

// 旧登记可能把多条路径放在同一项中，按实际传给 LD_LIBRARY_PATH 的顺序拆开。
func splitLibraryPaths(entries []string) []string {
	for _, entry := range entries {
		if strings.ContainsRune(entry, os.PathListSeparator) {
			return filepath.SplitList(strings.Join(entries, string(os.PathListSeparator)))
		}
	}
	return entries
}

func expandOrigin(entry, exe string) string {
	origin := filepath.Dir(exe)
	return strings.NewReplacer("$ORIGIN", origin, "${ORIGIN}", origin).Replace(entry)
}

// 清理时既要保护运行库的真实目录，也要保护搜索路径中的符号链接。
func resolveRuntimePath(entry, exeRealPath, cwd string) (string, string, bool) {
	if strings.Contains(entry, "$ORIGIN") || strings.Contains(entry, "${ORIGIN}") {
		if exeRealPath == "" {
			return "", "", false
		}
		entry = expandOrigin(entry, exeRealPath)
	}
	if !filepath.IsAbs(entry) {
		if cwd == "" {
			return "", "", false
		}
		// Join 会在展开符号链接之前消掉上级目录。
		entry = cwd + "/" + entry
	}
	path, err := resolvedRegistration(entry)
	return entry, path, err == nil
}

func resolveLibraryPath(entry, exe string) (string, string, error) {
	path, real, ok := resolveRuntimePath(entry, exe, filepath.Dir(exe))
	if !ok {
		return "", "", fmt.Errorf("无法解析运行库路径 %s", entry)
	}
	return path, real, nil
}

func ParseLDLibraryPath(raw, cwd string) ([]string, bool) {
	// 旧调用方按路径文本对比接管快照。没有上级目录时保留原有符号链接拼写。
	if strings.Contains(raw, "..") || strings.Contains(cwd, "..") || strings.Contains(raw, "$") {
		return ParseLDLibraryPathForExe(raw, "", cwd)
	}
	var paths []string
	for _, p := range filepath.SplitList(raw) {
		if !filepath.IsAbs(p) {
			if cwd == "" {
				return nil, false
			}
			p = cwd + "/" + p
		}
		paths = append(paths, filepath.Clean(p))
	}
	return paths, true
}

// 保留搜索顺序和重复项，空路径项代表进程工作目录。
func ParseLDLibraryPathForExe(raw, exeRealPath, cwd string) ([]string, bool) {
	items := filepath.SplitList(raw)
	for i, entry := range items {
		path, ok := ResolveRuntimePath(entry, exeRealPath, cwd)
		if !ok {
			return nil, false
		}
		items[i] = path
	}
	return items, true
}

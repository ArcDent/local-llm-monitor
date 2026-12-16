package framework

import (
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
	if strings.Contains(entry, "$ORIGIN") || strings.Contains(entry, "${ORIGIN}") {
		if exeRealPath == "" {
			return "", false
		}
		origin := filepath.Dir(exeRealPath)
		entry = strings.NewReplacer("$ORIGIN", origin, "${ORIGIN}", origin).Replace(entry)
	}
	if !filepath.IsAbs(entry) {
		if cwd == "" {
			return "", false
		}
		// Join 会在展开符号链接之前消掉上级目录。
		entry = cwd + "/" + entry
	}
	path, err := resolvedRegistration(entry)
	return path, err == nil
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

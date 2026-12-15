package framework

import (
	"cmp"
	"path/filepath"
)

// ParseLDLibraryPath 解析进程环境中的 LD_LIBRARY_PATH，保留原始顺序和重复项。
// 空路径项与相对路径按进程工作目录 cwd 解析；当需要 cwd 但 cwd 为空时返回 ok=false。
func ParseLDLibraryPath(raw, cwd string) ([]string, bool) {
	items := filepath.SplitList(raw)
	if len(items) == 0 {
		return nil, true
	}
	out := make([]string, 0, len(items))
	for _, p := range items {
		if p == "" || !filepath.IsAbs(p) {
			if cwd == "" {
				return nil, false
			}
			out = append(out, filepath.Clean(filepath.Join(cwd, cmp.Or(p, "."))))
			continue
		}
		out = append(out, filepath.Clean(p))
	}
	return out, true
}

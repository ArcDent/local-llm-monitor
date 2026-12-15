package framework

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

type DiscoveredFramework struct {
	BinaryPath        string   `json:"binary_path"`
	RealPath          string   `json:"real_path"`
	Sources           []string `json:"sources"`
	LibPaths          []string `json:"lib_paths"`
	Registered        bool     `json:"registered"`
	RegisteredID      string   `json:"registered_id"`
	RegisteredVersion string   `json:"registered_version"`
	RunningPIDs       []int    `json:"running_pids"`
}

type Discovery struct {
	Truncated  bool                  `json:"truncated"`
	Candidates []DiscoveredFramework `json:"candidates"`
}

type Discoverer struct {
	Dirs              *FrameworkDirManager
	Registry          *Registry
	ProcRoot, PathEnv string
	CommonDirs        []string
	Timeout           time.Duration
}

var scanSlots = make(chan struct{}, 2)

func NewDiscoverer(dirs *FrameworkDirManager, registry *Registry) *Discoverer {
	d := &Discoverer{Dirs: dirs, Registry: registry, ProcRoot: "/proc", PathEnv: os.Getenv("PATH"), Timeout: 5 * time.Second,
		CommonDirs: []string{"/usr/local/bin", "/usr/bin", "/opt"}}
	if home, err := os.UserHomeDir(); err == nil {
		for _, p := range []string{".local/bin", "bin", "llama.cpp", "misc/llama.cpp"} {
			d.CommonDirs = append(d.CommonDirs, filepath.Join(home, p))
		}
	}
	return d
}

func (d *Discoverer) Scan(ctx context.Context) (Discovery, error) {
	result := Discovery{Candidates: []DiscoveredFramework{}}
	timeout := d.Timeout
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	select {
	case scanSlots <- struct{}{}:
	case <-ctx.Done():
		result.Truncated = true
		return result, nil
	}
	// 文件系统调用可能阻塞。只有接收方写入返回值，超时即可返回已经收到的候选。
	found := make(chan DiscoveredFramework)
	done := make(chan error, 1)
	go func() {
		defer func() { <-scanSlots }()
		done <- d.scan(ctx, found)
	}()
	indexes := map[string]int{}
	for {
		select {
		case <-ctx.Done():
			result.Truncated = true
			return result, nil
		case err := <-done:
			if ctx.Err() != nil {
				result.Truncated = true
				return result, nil
			}
			for i := range result.Candidates {
				slices.Sort(result.Candidates[i].RunningPIDs)
			}
			return result, err
		case c := <-found:
			i, ok := indexes[c.RealPath]
			if !ok {
				indexes[c.RealPath] = len(result.Candidates)
				result.Candidates = append(result.Candidates, c)
				continue
			}
			prev := &result.Candidates[i]
			if !slices.Contains(prev.Sources, c.Sources[0]) {
				prev.Sources = append(prev.Sources, c.Sources[0])
			}
			// 同一程序有多个进程时，选最小 PID 的实际配置，不能合并不同进程的运行库。
			if len(c.RunningPIDs) > 0 && (len(prev.RunningPIDs) == 0 || c.RunningPIDs[0] < slices.Min(prev.RunningPIDs)) {
				prev.BinaryPath = c.BinaryPath
				prev.LibPaths = c.LibPaths
			}
			prev.RunningPIDs = append(prev.RunningPIDs, c.RunningPIDs...)
		}
	}
}

func (d *Discoverer) scan(ctx context.Context, found chan<- DiscoveredFramework) error {
	versions, err := d.Registry.List(ctx)
	if err != nil {
		return err
	}
	registered := map[string]FrameworkVersion{}
	for _, v := range versions {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		registered[v.RealPath] = v
	}
	info, err := d.Dirs.Get(ctx)
	if err != nil {
		return err
	}
	frameworksDir, dirErr := d.Dirs.validate(info.Dir)
	static := map[string][]string{}
	visit := func(path, source string, pid int, libs []string) {
		if ctx.Err() != nil || !filepath.IsAbs(path) {
			return
		}
		st, err := os.Stat(path)
		if err != nil || !st.Mode().IsRegular() || st.Mode().Perm()&0111 == 0 {
			return
		}
		real, err := filepath.EvalSymlinks(path)
		if err != nil {
			return
		}
		v, ok := registered[real]
		c := DiscoveredFramework{
			BinaryPath: path, RealPath: real, Sources: []string{source}, LibPaths: []string{}, RunningPIDs: []int{},
			Registered: ok, RegisteredID: v.ID, RegisteredVersion: v.Version,
		}
		if pid != 0 {
			c.RunningPIDs = append(c.RunningPIDs, pid)
			c.LibPaths = append(c.LibPaths, libs...)
		} else {
			if _, ok := static[real]; !ok {
				static[real] = staticLibraries(ctx, filepath.Dir(real), frameworksDir)
			}
			c.LibPaths = static[real]
		}
		select {
		case found <- c:
		case <-ctx.Done():
		}
	}
	var walk func(string, string, int)
	walk = func(dir, source string, depth int) {
		if ctx.Err() != nil {
			return
		}
		visit(filepath.Join(dir, "llama-server"), source, 0, nil)
		if depth == 3 {
			return
		}
		scanEntries(ctx, dir, func(e os.DirEntry) {
			if !e.IsDir() || strings.HasPrefix(e.Name(), ".") {
				return
			}
			switch e.Name() {
			case "cache", "node_modules", "__pycache__", "vendor", "target":
				return
			}
			walk(filepath.Join(dir, e.Name()), source, depth+1)
		})
	}
	if dirErr == nil {
		walk(info.Dir, "framework_dir", 0)
	}
	for _, dir := range filepath.SplitList(d.PathEnv) {
		if filepath.IsAbs(dir) {
			visit(filepath.Join(dir, "llama-server"), "path", 0, nil)
		}
	}
	for _, dir := range d.CommonDirs {
		walk(dir, "common_dir", 0)
	}
	if ctx.Err() != nil || d.ProcRoot == "" {
		return nil
	}
	scanEntries(ctx, d.ProcRoot, func(entry os.DirEntry) {
		pid, err := strconv.Atoi(entry.Name())
		if err != nil || pid <= 0 || !entry.IsDir() {
			return
		}
		dir := filepath.Join(d.ProcRoot, entry.Name())
		exe, err := os.Readlink(filepath.Join(dir, "exe"))
		if err != nil || filepath.Base(exe) != "llama-server" || !sameUser(dir) {
			return
		}
		visit(exe, "running", pid, processLibraries(dir))
	})
	return ctx.Err()
}

func scanEntries(ctx context.Context, dir string, visit func(os.DirEntry)) {
	if ctx.Err() != nil {
		return
	}
	f, err := os.Open(dir)
	if err != nil {
		return
	}
	defer f.Close()
	for ctx.Err() == nil {
		entries, err := f.ReadDir(128)
		for _, e := range entries {
			if ctx.Err() != nil {
				return
			}
			visit(e)
		}
		if err != nil {
			return
		}
	}
}

func staticLibraries(ctx context.Context, dir, frameworksDir string) []string {
	libs := []string{}
	var walk func(string, int)
	walk = func(path string, depth int) {
		found := false
		scanEntries(ctx, path, func(e os.DirEntry) {
			if e.IsDir() {
				if depth > 0 && !strings.HasPrefix(e.Name(), ".") {
					walk(filepath.Join(path, e.Name()), depth-1)
				}
			} else if !found && strings.Contains(e.Name(), ".so") {
				if st, err := os.Stat(filepath.Join(path, e.Name())); err == nil && st.Mode().IsRegular() {
					libs = append(libs, path)
					found = true
				}
			}
		})
	}
	// 下载器将主包和配套包放在同一框架版本目录下，主包还可能带一层目录。
	for p, depth := dir, 0; depth <= 3 && p != filepath.Dir(p) && ctx.Err() == nil; p, depth = filepath.Dir(p), depth+1 {
		if filepath.Base(p) != "bin" {
			continue
		}
		cuda := filepath.Join(filepath.Dir(p), "cudart")
		st, err := os.Lstat(cuda)
		hasCUDA := err == nil && st.IsDir()
		if hasCUDA || filepath.Dir(filepath.Dir(p)) == frameworksDir {
			walk(p, 3)
			if hasCUDA {
				walk(cuda, 3)
			}
			slices.Sort(libs)
			if i := slices.Index(libs, dir); i > 0 {
				copy(libs[1:i+1], libs[:i])
				libs[0] = dir
			}
			return libs
		}
	}
	walk(dir, 0)
	return libs
}

func sameUser(dir string) bool {
	status, _ := os.ReadFile(filepath.Join(dir, "status"))
	for line := range strings.SplitSeq(string(status), "\n") {
		if rest, ok := strings.CutPrefix(line, "Uid:"); ok {
			ids := strings.Fields(rest)
			return len(ids) > 0 && ids[0] == strconv.Itoa(os.Getuid())
		}
	}
	return false
}

func processLibraries(dir string) []string {
	env, _ := os.ReadFile(filepath.Join(dir, "environ"))
	for item := range strings.SplitSeq(string(env), "\x00") {
		value, ok := strings.CutPrefix(item, "LD_LIBRARY_PATH=")
		if !ok {
			continue
		}
		cwd, _ := os.Readlink(filepath.Join(dir, "cwd"))
		if !filepath.IsAbs(cwd) {
			cwd = ""
		}
		paths, ok := ParseLDLibraryPath(value, cwd)
		if !ok {
			// 无法确定进程工作目录时，不能改用本工具的工作目录。
			return nil
		}
		return paths
	}
	return nil
}

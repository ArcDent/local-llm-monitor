package framework

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"
)

type DiscoveredFramework struct {
	Framework         string            `json:"framework"`
	InstallKind       string            `json:"install_kind"`
	InstallRoot       string            `json:"install_root,omitempty"`
	Version           string            `json:"version,omitempty"`
	Components        map[string]string `json:"components,omitempty"`
	BinaryPath        string            `json:"binary_path"`
	RealPath          string            `json:"real_path"`
	Sources           []string          `json:"sources"`
	LibPaths          []string          `json:"lib_paths"`
	Registered        bool              `json:"registered"`
	RegisteredID      string            `json:"registered_id"`
	RegisteredVersion string            `json:"registered_version"`
	RunningPIDs       []int             `json:"running_pids"`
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
		for _, p := range []string{".local/bin", "bin", ".virtualenvs", "venvs", ".venv", "llama.cpp", "misc/llama.cpp"} {
			d.CommonDirs = append(d.CommonDirs, filepath.Join(home, p))
		}
	}
	return d
}

func (d *Discoverer) Scan(ctx context.Context) (Discovery, error) {
	return d.ScanFor(ctx, "")
}

func (d *Discoverer) ScanFor(ctx context.Context, filter string) (Discovery, error) {
	if _, ok := LookupAdapter(filter); filter != "" && !ok {
		return Discovery{}, errors.New("不支持的推理框架")
	}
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
		done <- d.scan(ctx, filter, found)
	}()
	indexes := map[[2]string]int{}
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
			key := [2]string{c.Framework, c.RealPath}
			i, ok := indexes[key]
			if !ok {
				indexes[key] = len(result.Candidates)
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

func (d *Discoverer) scan(ctx context.Context, filter string, found chan<- DiscoveredFramework) error {
	versions, err := d.Registry.List(ctx)
	if err != nil {
		return err
	}
	registered := map[[2]string]FrameworkVersion{}
	for _, v := range versions {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		path := v.RealPath
		if v.InstallKind == "venv" || v.InstallKind == InstallKindBundle {
			path = v.InstallRoot
		}
		registered[[2]string{v.Framework, path}] = v
	}
	info, err := d.Dirs.Get(ctx)
	if err != nil {
		return err
	}
	frameworksDir, dirErr := d.Dirs.validate(info.Dir)
	static := map[string][]string{}
	emit := func(c DiscoveredFramework, source string, pid int) {
		if filter != "" && filter != c.Framework {
			return
		}
		v, ok := registered[[2]string{c.Framework, c.RealPath}]
		c.Registered, c.RegisteredID, c.RegisteredVersion = ok, v.ID, v.Version
		c.Sources = []string{source}
		c.RunningPIDs = []int{}
		if pid != 0 {
			c.RunningPIDs = append(c.RunningPIDs, pid)
		}
		select {
		case found <- c:
		case <-ctx.Done():
		}
	}
	visitVenv := func(root, source string, pid int) bool {
		if filter == FrameworkLlamaCpp || !filepath.IsAbs(root) || ctx.Err() != nil {
			return false
		}
		if st, err := os.Stat(filepath.Join(root, "pyvenv.cfg")); err != nil || !st.Mode().IsRegular() {
			return false
		}
		real, err := filepath.EvalSymlinks(root)
		if err != nil || installing(real) {
			return true
		}
		files, _ := fs.Glob(os.DirFS(real), "lib/python*/site-packages/*.dist-info/METADATA")
		packages := map[string]string{}
		for _, file := range files {
			if ctx.Err() != nil {
				return true
			}
			path := filepath.Join(real, file)
			if st, e := os.Lstat(path); e != nil || !st.Mode().IsRegular() {
				continue
			}
			if name, version, e := readMetadata(path); e == nil {
				packages[name] = version
			}
		}
		for _, id := range []string{FrameworkSGLang, FrameworkKTransformers, FrameworkVLLM} {
			entry, pkg := id, id
			components := map[string]string{}
			if id == FrameworkKTransformers {
				if packages["sglang"] != "" || packages["kt-kernel"] == "" {
					continue
				}
				entry, pkg = "sglang", "sglang-kt"
				components["kt-kernel"] = packages["kt-kernel"]
			}
			if packages[pkg] == "" {
				continue
			}
			components[pkg] = packages[pkg]
			for _, bin := range []string{entry, "python"} {
				path := filepath.Join(real, "bin", bin)
				if st, e := os.Stat(path); e == nil && st.Mode().IsRegular() && st.Mode().Perm()&0111 != 0 {
					emit(DiscoveredFramework{Framework: id, InstallKind: "venv", InstallRoot: real, RealPath: real,
						BinaryPath: path, Version: packages[pkg], Components: components, LibPaths: []string{}}, source, pid)
					break
				}
			}
		}
		return true
	}
	visit := func(path, source string, pid int, libs []string) {
		if filter != "" && filter != FrameworkLlamaCpp || ctx.Err() != nil || !filepath.IsAbs(path) {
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
		if installing(filepath.Dir(real)) {
			return
		}
		c := DiscoveredFramework{Framework: FrameworkLlamaCpp, InstallKind: "binary", BinaryPath: path, RealPath: real, LibPaths: []string{}}
		if pid != 0 {
			c.LibPaths = append(c.LibPaths, libs...)
		} else {
			if _, ok := static[real]; !ok {
				static[real] = staticLibraries(ctx, filepath.Dir(real), frameworksDir)
			}
			c.LibPaths = static[real]
		}
		emit(c, source, pid)
	}
	var walk func(string, string, int)
	walk = func(dir, source string, depth int) {
		if ctx.Err() != nil {
			return
		}
		visit(filepath.Join(dir, "llama-server"), source, 0, nil)
		if (filter == "" || filter == FrameworkStrata) && filepath.IsAbs(dir) {
			if engine, control, err := NewStrataPaths(dir).strataLayout(); err == nil {
				real := realBinaryPath(dir)
				if !installing(real) {
					emit(DiscoveredFramework{Framework: FrameworkStrata, InstallKind: InstallKindBundle,
						InstallRoot: real, RealPath: real, BinaryPath: engine.binary, Version: strataDisplayVersion(strataReleaseTag(real), engine.Version),
						Components: map[string]string{"strata-control": control, engine.ID: engine.Version}, LibPaths: []string{}}, source, 0)
				}
				return
			}
		}
		if visitVenv(dir, source, 0) || depth == 3 {
			return
		}
		scanEntries(ctx, dir, func(e os.DirEntry) {
			if !e.IsDir() || strings.HasPrefix(e.Name(), ".") && e.Name() != ".venv" {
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
			if filepath.Base(dir) == "bin" && visitVenv(filepath.Dir(dir), "path", 0) {
				continue
			}
			for _, entry := range []string{"sglang", "vllm"} {
				path, err := filepath.EvalSymlinks(filepath.Join(dir, entry))
				bin := filepath.Dir(path)
				if err == nil && filepath.Base(bin) == "bin" {
					visitVenv(filepath.Dir(bin), "path", 0)
				}
			}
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
		if !sameUser(dir) {
			return
		}
		exe, _ := os.Readlink(filepath.Join(dir, "exe"))
		if filepath.Base(exe) == "llama-server" {
			visit(exe, "running", pid, processLibraries(d.ProcRoot, pid, realBinaryPath(exe)))
			return
		}
		args, _ := os.ReadFile(filepath.Join(dir, "cmdline"))
		for _, path := range append([]string{exe}, strings.SplitN(string(args), "\x00", 3)...) {
			bin := filepath.Dir(path)
			if filepath.IsAbs(path) && filepath.Base(bin) == "bin" && visitVenv(filepath.Dir(bin), "running", pid) {
				break
			}
		}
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

func processLibraries(procRoot string, pid int, exe string) []string {
	env, _ := ReadProcEnviron(procRoot, pid)
	cwd, _ := os.Readlink(filepath.Join(procRoot, strconv.Itoa(pid), "cwd"))
	if !filepath.IsAbs(cwd) {
		cwd = ""
	}
	raw := env.Values["LD_LIBRARY_PATH"]
	if strings.Contains(raw, "$") {
		paths, _ := ParseLDLibraryPathForExe(raw, exe, cwd)
		return paths
	}
	paths, _ := ParseLDLibraryPath(raw, cwd)
	return paths
}

// PATH 或进程入口可能直接指向安装目录内层，须检查真实路径的上级标记。
func installing(dir string) bool {
	for ; dir != filepath.Dir(dir); dir = filepath.Dir(dir) {
		if strings.HasPrefix(filepath.Base(dir), ".staging-") {
			return true
		}
		entries, _ := os.ReadDir(dir)
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), ".llmmon-installing-") || strings.HasPrefix(e.Name(), ".install-") {
				return true
			}
		}
	}
	return false
}

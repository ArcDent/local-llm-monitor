package framework

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func TestDiscoverSourcesWithoutExecution(t *testing.T) {
	d := testDownloader(t)
	ctx := t.Context()
	base := canonicalTemp(t)
	root := filepath.Join(base, "frameworks")
	if _, err := d.Dirs.Set(ctx, root); err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(base, "executed")
	create := func(name, body string, mode os.FileMode) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(name), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(name, []byte(body), mode); err != nil {
			t.Fatal(err)
		}
	}
	link := func(name, target string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(name), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, name); err != nil {
			t.Fatal(err)
		}
	}
	script := "#!/bin/sh\ntouch '" + sentinel + "'\n"
	binary := filepath.Join(root, "version/bin/build/llama-server")
	create(binary, script, 0755)
	create(filepath.Join(filepath.Dir(binary), "libggml.so.1"), "", 0600)
	for _, sub := range []string{".staging-ignored", "cache", "one/two/three/four"} {
		create(filepath.Join(root, sub, "llama-server"), script, 0755)
	}
	create(filepath.Join(root, "noexec/llama-server"), script, 0600)
	pathDir, common, proc := base+"/path", base+"/common", base+"/proc"
	link(pathDir+"/llama-server", binary)
	create(pathDir+"/ignored/llama-server", script, 0755)
	link(common+"/llama-server", binary)
	create(common+"/other/llama-server", script, 0755)
	for _, pid := range []int{12, 3, 4} {
		dir := fmt.Sprintf("%s/%d", proc, pid)
		uid := os.Getuid()
		if pid == 4 {
			uid++
		}
		create(dir+"/status", fmt.Sprintf("Name: llama-server\nUid:\t%d\t%d\n", uid, uid), 0600)
		link(dir+"/exe", binary)
		link(dir+"/cwd", base)
		create(dir+"/environ", "X=ignored\x00LD_LIBRARY_PATH=common/:"+common+"/:"+pathDir+":missing/:\x00", 0600)
	}
	if err := d.Dirs.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO framework_versions(id,framework,version,binary_path,lib_paths_json,binary_digest,
 capabilities_json,unknown_flags_json,probe_status,probe_error,created_at,updated_at) VALUES('v','llama.cpp','b12977',?,'[]','','{}','[]','ready','',0,0)`, pathDir+"/llama-server")
		return err
	}); err != nil {
		t.Fatal(err)
	}
	versions, err := d.Registry.List(ctx)
	if err != nil || len(versions) != 1 || versions[0].RealPath != binary || versions[0].BinaryPath != pathDir+"/llama-server" {
		t.Fatal("登记列表未返回符号链接的真实路径", versions, err)
	}
	scan := &Discoverer{Registry: d.Registry, Dirs: d.Dirs, PathEnv: pathDir + ":relative", CommonDirs: []string{common, base + "/missing"}, ProcRoot: proc}
	results, err := scan.Scan(ctx)
	if err != nil || results.Truncated || len(results.Candidates) != 2 {
		t.Fatal(results, err)
	}
	c := results.Candidates[0]
	if c.BinaryPath != binary || c.RealPath != binary || !c.Registered || c.RegisteredID != "v" || c.RegisteredVersion != "b12977" || !slices.Equal(c.Sources, []string{"framework_dir", "path", "common_dir", "running"}) || !slices.Equal(c.RunningPIDs, []int{3, 12}) || !slices.Equal(c.LibPaths, []string{common, common, pathDir, base + "/missing", base}) {
		t.Fatal(c)
	}
	other := results.Candidates[1]
	if other.Registered || other.RunningPIDs == nil || other.LibPaths == nil || other.BinaryPath != common+"/other/llama-server" {
		t.Fatal(other)
	}
	if _, err = os.Stat(sentinel); !os.IsNotExist(err) {
		t.Fatal("检测执行了候选程序")
	}
}

func TestStaticLibrariesStayWithinVersion(t *testing.T) {
	base := canonicalTemp(t)
	first, second := base+"/bin/v1", base+"/bin/v2"
	version := base + "/frameworks/v3"
	binary, extra, cuda := version+"/bin/release", version+"/bin/lib", version+"/cudart/runtime"
	for _, dir := range []string{first, second, binary, extra, cuda} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "lib.so"), nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	for dir, want := range map[string][]string{first: {first}, second: {second}, binary: {binary, extra, cuda}} {
		if got := staticLibraries(t.Context(), dir, base+"/frameworks"); !slices.Equal(got, want) {
			t.Errorf("%s: %v, want %v", dir, got, want)
		}
	}
}

func TestProcessLibrariesRequiresProcessCWD(t *testing.T) {
	dir := t.TempDir() + "/42"
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dir+"/environ", []byte("LD_LIBRARY_PATH=/lib:relative/:\x00"), 0600); err != nil {
		t.Fatal(err)
	}
	if paths := processLibraries(filepath.Dir(dir), 42, "/bin/llama-server"); paths != nil {
		t.Fatal("进程工作目录未知时推断了运行库路径", paths)
	}
}

func TestDiscoverRemovedInstallationAndRunningWithoutLibraries(t *testing.T) {
	d := testDownloader(t)
	ctx := t.Context()
	base := filepath.Join(d.Dirs.Paths.FrameworksDir, "version")
	bin, cuda := base+"/bin/lib", base+"/cudart/runtime"
	proc := canonicalTemp(t)
	for _, p := range []string{bin, cuda, proc + "/5"} {
		if err := os.MkdirAll(p, 0700); err != nil {
			t.Fatal(err)
		}
	}
	binary := base + "/bin/llama-server"
	for path, data := range map[string]string{
		binary: "#!/bin/sh\necho 'version: 12977'\n", bin + "/libfoo.so": "", bin + "/libfoo.so.1": "", cuda + "/libcudart.so.12": "",
		proc + "/5/status": fmt.Sprintf("Uid: %d\n", os.Getuid()), proc + "/5/environ": "X=1\x00",
	} {
		if err := os.WriteFile(path, []byte(data), 0700); err != nil {
			t.Fatal(err)
		}
	}
	v, err := d.Registry.Register(ctx, binary, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := d.Registry.Remove(ctx, v.ID); err != nil {
		t.Fatal(err)
	}
	scan := &Discoverer{Dirs: d.Dirs, Registry: d.Registry, ProcRoot: proc}
	result, err := scan.Scan(ctx)
	if err != nil || len(result.Candidates) != 1 || result.Candidates[0].Registered || !slices.Equal(result.Candidates[0].LibPaths, []string{bin, cuda}) {
		t.Fatal(result, err)
	}
	if err = os.WriteFile(base+"/bin/libbar.so", nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Symlink(binary, proc+"/5/exe"); err != nil {
		t.Fatal(err)
	}
	result, err = scan.Scan(ctx)
	if err != nil || len(result.Candidates) != 1 || !slices.Equal(result.Candidates[0].RunningPIDs, []int{5}) || result.Candidates[0].LibPaths == nil || len(result.Candidates[0].LibPaths) != 0 {
		t.Fatal(result, err)
	}
}

func TestScanEntriesStopsDuringBatch(t *testing.T) {
	dir := t.TempDir()
	for i := range 260 {
		if err := os.WriteFile(filepath.Join(dir, fmt.Sprint(i)), nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	visits := 0
	scanEntries(ctx, dir, func(os.DirEntry) {
		visits++
		if visits == 129 {
			cancel()
		}
	})
	if visits != 129 {
		t.Fatalf("取消后仍在读目录，已访问 %d 项", visits)
	}
}

func TestDiscoverTimeout(t *testing.T) {
	d := testDownloader(t)
	scan := NewDiscoverer(d.Dirs, d.Registry)
	scan.Timeout = time.Nanosecond
	result, err := scan.Scan(t.Context())
	if err != nil || !result.Truncated || result.Candidates == nil {
		t.Fatal(result, err)
	}
	for range cap(scanSlots) {
		select {
		case scanSlots <- struct{}{}:
			defer func() { <-scanSlots }()
		case <-time.After(time.Second):
			t.Fatal("超时后后台扫描未退出")
		}
	}
	scan.Timeout = 5 * time.Millisecond
	if result, err := scan.Scan(t.Context()); err != nil || !result.Truncated {
		t.Fatal("等待扫描名额时没有按时取消", result, err)
	}
}

func TestDiscoverFourFrameworks(t *testing.T) {
	d := testDownloader(t)
	base := canonicalTemp(t)
	root := base + "/frameworks"
	ctx := t.Context()
	if _, err := d.Dirs.Set(ctx, root); err != nil {
		t.Fatal(err)
	}
	put := func(path, data string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(data), 0700); err != nil {
			t.Fatal(err)
		}
	}
	script := "#!/bin/sh\ntouch '" + base + "/executed'\nexit 1\n"
	put(root+"/bin/llama-server", script)
	for dir, packages := range map[string][]string{root + "/kt/venv": {"sglang_kt", "kt_kernel"}, base + "/common/.venv": {"sglang", "sglang_kt", "kt_kernel"}, base + "/active": {"vllm"}, root + "/partial/venv": {"vllm"}, root + "/broken": {"sglang-kt"}} {
		put(dir+"/pyvenv.cfg", "")
		put(dir+"/bin/python", script)
		for _, pkg := range packages {
			put(dir+"/lib/python3.12/site-packages/"+pkg+"-1.2.dist-info/METADATA", "Name: "+pkg+"\nVersion: 1.2\n")
		}
	}
	put(base+"/common/.venv/bin/sglang", script)
	if err := os.Mkdir(base+"/exposed", 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(base+"/common/.venv/bin/sglang", base+"/exposed/sglang"); err != nil {
		t.Fatal(err)
	}
	put(root+"/partial/.llmmon-installing-123", "")
	put(root+"/unpublished/.install-x", "")
	put(root+"/unpublished/bin/llama-server", script)
	if err := os.Symlink(root+"/kt/venv", base+"/alias"); err != nil {
		t.Fatal(err)
	}
	put(base+"/proc/22/status", fmt.Sprintf("Uid: %d\n", os.Getuid()))
	put(base+"/proc/22/cmdline", base+"/active/bin/python\x00-m\x00vllm\x00")
	if err := os.Symlink("/usr/bin/python3", base+"/proc/22/exe"); err != nil {
		t.Fatal(err)
	}
	scan := &Discoverer{Registry: d.Registry, Dirs: d.Dirs, PathEnv: base + "/exposed:" + base + "/alias/bin:" + root + "/partial/venv/bin", CommonDirs: []string{base + "/common"}, ProcRoot: base + "/proc"}
	all, err := scan.Scan(ctx)
	if err != nil || len(all.Candidates) != 4 || all.Truncated {
		t.Fatal(all, err)
	}
	for _, id := range []string{"llama.cpp", "sglang", "ktransformers", "vllm"} {
		one, err := scan.ScanFor(ctx, id)
		if err != nil || len(one.Candidates) != 1 {
			t.Fatal(id, one, err)
		}
		c := one.Candidates[0]
		if id == "sglang" && !slices.Contains(c.Sources, "path") {
			t.Fatal("未识别 PATH 中的虚拟环境入口链接", c)
		}
		if c.Framework != id || id != "llama.cpp" && (c.InstallKind != "venv" || c.Version != "1.2") || id == "ktransformers" && (c.InstallRoot != root+"/kt/venv" || c.Components["kt-kernel"] != "1.2" || len(c.Sources) != 2) || id == "vllm" && !slices.Equal(c.RunningPIDs, []int{22}) {
			t.Fatal(c)
		}
	}
	if _, err := os.Stat(base + "/executed"); !os.IsNotExist(err) {
		t.Fatal("执行了静态候选")
	}
}

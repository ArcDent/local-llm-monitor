package framework

import (
	"crypto/sha256"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"local-llm-monitor/internal/hostprobe"
)

const strataTestMain = `#!/bin/sh
set -eu
[ "$LD_LIBRARY_PATH" = "${0%/*}" ] && [ "$HOME" = "$PWD" ] || exit 3
case "$1" in
--version) echo 'strata 0.1.93' >&2;;
--help) echo '  --max-context N  help
  --expert-cache N  description --not-an-option
  --unlisted' >&2;;
--serve)
 [ "$2" = --native ] && grep -q qwen35moe "$3" || exit 4
 file=$3; shift 3
 [ "$*" = "--all --expert-cache 1 --hy4-only --kv fp8 --max-context 256 --model-file $file --pair 1.5 1.5 --shared" ] || exit 5
 echo 'strata-q36: ignoring --expert-cache 1 (not an option of this engine)
strata-q36: ignoring --hy4-only (not an option of this engine)
strata-q36: ignoring --shared (not an option of this engine)
strata-q36: missing qwen35moe.block_count' >&2; exit 1;;
*) exit 9;; esac
`

func strataTestDownloader(t *testing.T, bad string) (*Downloader, *atomic.Int32) {
	t.Helper()
	d := testDownloader(t)
	d.Host = releaseHost{GPUs: []hostprobe.GPUInfo{{Vendor: "NVIDIA", DriverVersion: "580.65"}}}
	c := &ParamCatalog{byFlag: map[string]*ParamDef{}}
	minimum, pairMin := 256.0, 1.5
	for _, def := range []ParamDef{
		{Canonical: "--all", Layer: LayerEngine, ValueType: "bool"},
		{Canonical: "--expert-cache", Layer: LayerEngine, ValueType: "int"},
		{Canonical: "--hy4-only", Layer: LayerEngine, ValueType: "bool", Engines: []string{"hy4"}},
		{Canonical: "--kv", Layer: LayerEngine, ValueType: "enum", EnumValues: []string{"fp8", "fp16"}, Engines: []string{"glimmer"}},
		{Canonical: "--max-context", Layer: LayerEngine, ValueType: "int", Min: &minimum, Engines: []string{"strata"}},
		{Canonical: "--model-file", Layer: LayerEngine, ValueType: "path"},
		{Canonical: "--pair", Layer: LayerEngine, ValueType: "float", Min: &pairMin, Arity: 2},
		{Canonical: "--protected", Layer: LayerEngine, ValueType: "path", Protected: true, Engines: []string{"ling32"}},
		{Canonical: "--shared", Layer: LayerEngine, ValueType: "bool", Engines: []string{"q36", "glimmer"}},
		{Canonical: "--host", Layer: LayerServer}, {Canonical: "--missing", Layer: LayerServer},
		{Canonical: "cache", Layer: LayerConfig}, {Canonical: "STRATA_VAR", Layer: LayerEnv},
	} {
		c.byFlag[def.Canonical] = &def
	}
	d.Registry.catalogs = map[string]*ParamCatalog{FrameworkStrata: c}
	ctl := tarData(t, testEntry{"VERSION", "0.1.92", 0}, testEntry{"setup.py", "", 0}, testEntry{"serve/server.py", "", 0}, testEntry{"python/bin/python3", `#!/bin/sh
[ "$1" = -B ] && [ "$3" = --help ] || exit 1
echo '  --host HOST'
`, 0})
	main := tarData(t, testEntry{"engine-component.json", `{"id":"strata-engine","version":"0.1.93","entrypoint":"strata"}`, 0}, testEntry{"strata", strataTestMain, 0})
	shape := tarData(t, testEntry{"engine-component.json", `{"id":"strata-glimmer","version":"0.1.10","entrypoint":"strata-glimmer"}`, 0}, testEntry{"strata-glimmer", "#!/bin/sh\necho '  strata-glimmer [--all] [--new-glimmer]' >&2\n", 0})
	pkg := func(url string, data []byte) string {
		sum := sha256.Sum256(data)
		if bad != "" && strings.Contains(url, bad) {
			sum[0] ^= 1
		}
		return fmt.Sprintf(`"url":%q,"size":%d,"sha256":"%x","platform":"linux-x86_64"`, url, len(data), sum)
	}
	feed := fmt.Sprintf(`{"control":{"version":"0.1.92","packages":[{%s}]},"engine":{"packages":[{%s,"version":"0.1.93","backend":"cuda","variant":"cuda13","min_driver":{"nvidia":"580.65"}}]},"shape_engines":{"packages":[
	{"shape":"glimmer","version":"0.1.9","platform":"linux-x86_64","backend":"cuda","variant":"cuda13"},
	{%s,"shape":"glimmer","version":"0.1.10","backend":"cuda","variant":"cuda13"}]}}`, pkg("control.tar.gz", ctl), pkg("main.tar.gz", main), pkg("https://github.com/older/glimmer.tar.gz", shape))
	var hits atomic.Int32
	d.HTTPClient = &http.Client{Transport: releaseTransport(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/repos/Niko1221/Strata/releases":
			fmt.Fprint(w, `[{"tag_name":"v0.2.41","assets":[{"name":"strata-feed.json","id":7,"browser_download_url":"https://github.com/release/strata-feed.json"}]},{"tag_name":"v0.2.40","assets":[{"name":"strata-feed.json","browser_download_url":"https://github.com/incomplete/strata-feed.json"}]}]`)
		case "/release/strata-feed.json":
			fmt.Fprint(w, feed)
		case "/incomplete/strata-feed.json":
			fmt.Fprint(w, `{}`)
		case "/release/control.tar.gz":
			w.Write(ctl)
		case "/release/main.tar.gz":
			w.Write(main)
		case "/older/glimmer.tar.gz":
			hits.Add(1)
			w.Write(shape)
		default:
			t.Error(r.URL)
			w.WriteHeader(404)
		}
	})}
	return d, &hits
}

func installTestStrata(t *testing.T, d *Downloader) DownloadJob {
	t.Helper()
	j, err := d.StartFor(t.Context(), DownloadRequest{Framework: FrameworkStrata, Tag: "v0.2.41"})
	if err != nil {
		t.Fatal(err)
	}
	d.mu.Lock()
	task := d.tasks[0]
	d.mu.Unlock()
	<-task.done
	if task.ID != j.ID {
		t.Fatal(task.ID, j.ID)
	}
	return task.DownloadJob
}

func TestStrataDownloadRegisterRefreshDiscover(t *testing.T) {
	ctx := t.Context()
	d, _ := strataTestDownloader(t, "")
	list, err := d.ReleasesFor(ctx, FrameworkStrata, false)
	if err != nil || len(list.Releases) != 2 || !list.Releases[0].Installable || list.Releases[1].Installable || !strings.Contains(list.Releases[1].UnavailableReason, "控制包") {
		t.Fatal(list, err)
	}
	j := installTestStrata(t, d)
	if !j.MainSHA256OK || !j.CompanionSHA256OK || j.State != "completed" || j.DownloadedBytes != j.TotalBytes {
		t.Fatal(j)
	}
	j.State = "registering"
	if err = os.WriteFile(filepath.Join(j.TargetDir, j.marker()), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err = d.persist(ctx, j); err != nil {
		t.Fatal(err)
	}
	if err = d.RecoverOnStart(ctx); err != nil || d.Jobs()[0].State != "completed" || d.Jobs()[0].CleanupPending {
		t.Fatal(err, d.Jobs())
	}
	v, err := d.Registry.Get(ctx, j.FrameworkVersionID)
	if err != nil || v.InstallKind != InstallKindBundle || v.Version != "0.2.41" || v.Components["strata-engine"] != "0.1.93" || v.Components["strata-control"] != "0.1.92" || v.Source["release"] != j.Tag || v.BinaryPath != filepath.Join(j.TargetDir, "components/engine/main/strata") {
		t.Fatal(v, err)
	}
	for flag, want := range map[string][]string{
		"--all": nil, "--max-context": {"strata", "q36"}, "--hy4-only": {"hy4"}, "--shared": {"glimmer"},
		"--protected": {"ling32"}, "--kv": {"glimmer", "q36"},
		"--expert-cache": {"strata", "glimmer", "hy4", "hy4_gguf", "inkling2", "ling32", "nemochonk", "dsv41"},
	} {
		if def := v.Capabilities[flag]; def.Layer != LayerEngine || !slices.Equal(def.Engines, want) {
			t.Errorf("%s 的引擎为 %v，预期 %v", flag, def.Engines, want)
		}
	}
	if _, found := v.Capabilities["--missing"]; found || v.Capabilities["--host"].Layer != LayerServer || v.Capabilities["cache"].Layer != LayerConfig || v.Capabilities["STRATA_VAR"].Layer != LayerEnv || len(v.UnknownFlags) != 1 || v.UnknownFlags[0].Flag != "--unlisted" {
		t.Fatal(v.ProbeResult)
	}
	manual := filepath.Join(canonicalTemp(t), "strata-v0.2.41-manual")
	if err = os.CopyFS(manual, os.DirFS(v.InstallRoot)); err != nil {
		t.Fatal(err)
	}
	m, err := d.Registry.RegisterVersion(ctx, RegisterRequest{Framework: FrameworkStrata, InstallRoot: manual})
	if err != nil || m.Source["release"] != j.Tag || m.Version != "0.2.41" {
		t.Fatal(m, err)
	}
	scan, err := (&Discoverer{Dirs: d.Dirs, Registry: d.Registry, CommonDirs: []string{manual}}).ScanFor(ctx, FrameworkStrata)
	if err != nil || len(scan.Candidates) != 2 || !scan.Candidates[0].Registered || !scan.Candidates[1].Registered || scan.Candidates[0].Version != m.Version {
		t.Fatal(scan, err)
	}
	if err = os.WriteFile(m.StrataPaths().SetupScript, []byte("changed"), 0600); err != nil {
		t.Fatal(err)
	}
	diff, err := d.Registry.RefreshIfChanged(ctx, m.ID)
	if err != nil || !diff.Changed || diff.Version.BinaryDigest == m.BinaryDigest || diff.Version.ProbeStatus != "ready" || diff.Version.Version != m.Version {
		t.Fatal(diff, err)
	}
	checkedRemoval := false
	if err = d.EnsureStrataEngine(ctx, m, "glimmer", func(_, _ int64) {
		if !checkedRemoval {
			checkedRemoval = true
			if err := d.Registry.Remove(ctx, m.ID); err == nil || !strings.Contains(err.Error(), "正在安装") {
				t.Errorf("安装独立引擎包时应拒绝移除登记，实际 %v", err)
			}
		}
	}); err != nil {
		t.Fatal(err)
	}
	if !checkedRemoval {
		t.Fatal("安装期间没有收到下载进度")
	}
	if err = d.Registry.Remove(ctx, m.ID); err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(filepath.Join(m.StrataPaths().ShapeEngineDir("glimmer"), "glimmer", "strata-glimmer")); err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(m.BinaryPath); err != nil {
		t.Fatal(err)
	}
}

func TestStrataDownloadDigestFailure(t *testing.T) {
	for _, bad := range []string{"main", "control"} {
		d, _ := strataTestDownloader(t, bad)
		j := installTestStrata(t, d)
		entries, err := os.ReadDir(filepath.Dir(j.TargetDir))
		if j.State != "failed" || !strings.Contains(j.Error, "SHA-256") || err != nil || len(entries) != 0 {
			t.Fatal(j, entries, err)
		}
	}
}

func TestStrataEngine(t *testing.T) {
	ctx := t.Context()
	for _, bad := range []string{"glimmer", ""} {
		d, hits := strataTestDownloader(t, bad)
		j := installTestStrata(t, d)
		v, err := d.Registry.Get(ctx, j.FrameworkVersionID)
		if err != nil {
			t.Fatal(j, err)
		}
		size, ready, err := d.StrataEnginePackage(ctx, v, "glimmer")
		if err != nil || ready || size <= 0 {
			t.Fatal(size, ready, err)
		}
		ensure := func() error { return d.EnsureStrataEngine(ctx, v, "glimmer", nil) }
		if bad != "" {
			err := ensure()
			stage, _ := filepath.Glob(filepath.Join(v.InstallRoot, ".staging-*"))
			if err == nil || !strings.Contains(err.Error(), "SHA-256") || len(stage) != 0 {
				t.Fatal(err, stage)
			}
			if _, err = os.Stat(v.StrataPaths().ShapeEngineDir("glimmer")); !os.IsNotExist(err) {
				t.Fatal(err)
			}
			continue
		}
		done := make(chan error, 2)
		for range 2 {
			go func() { done <- ensure() }()
		}
		if err, second := <-done, <-done; err != nil || second != nil {
			t.Fatal(err, second)
		}
		if err = ensure(); err != nil || hits.Load() != 1 {
			t.Fatal(err, hits.Load())
		}
		got, err := d.Registry.Get(ctx, v.ID)
		digest, _, digestErr := ComputeVersionDigest(got, DigestOptions{})
		if err != nil || digestErr != nil || digest != v.BinaryDigest || got.BinaryDigest != v.BinaryDigest || got.Components["strata-glimmer"] != "0.1.10" || !reflect.DeepEqual(got.Capabilities, v.Capabilities) || len(got.UnknownFlags) != 2 || got.UnknownFlags[0].Flag != "--new-glimmer" {
			t.Fatal(got, err, digestErr)
		}
		if err = d.Registry.Remove(ctx, v.ID); err != nil {
			t.Fatal(err)
		}
		for _, path := range []string{v.BinaryPath, v.StrataPaths().SetupScript, filepath.Join(v.StrataPaths().ShapeEngineDir("glimmer"), "glimmer", "strata-glimmer")} {
			if _, err = os.Stat(path); err != nil {
				t.Fatal(err)
			}
		}
	}
}

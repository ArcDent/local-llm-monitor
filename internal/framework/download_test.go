package framework

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/platform"
	"local-llm-monitor/internal/store"
)

func canonicalTemp(t *testing.T) string {
	t.Helper()
	path, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return path
}

type releaseTransport http.HandlerFunc

func (f releaseTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	w := httptest.NewRecorder()
	f(w, r)
	if err := r.Context().Err(); err != nil {
		return nil, err
	}
	return w.Result(), nil
}

func testDownloader(t *testing.T) *Downloader {
	t.Helper()
	root := canonicalTemp(t)
	p, err := platform.ResolvePathsWithEnv(func(k string) string { return filepath.Join(root, k) }, root)
	if err != nil {
		t.Fatal(err)
	}
	return openTestDownloader(t, p)
}

func openTestDownloader(t *testing.T, p platform.Paths) *Downloader {
	t.Helper()
	db, err := store.Open(p.DBPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	cat, err := LoadParamCatalog("llama.cpp")
	if err != nil {
		t.Fatal(err)
	}
	d := &Downloader{Registry: NewRegistry(db, cat), Dirs: &FrameworkDirManager{Paths: p, Store: db}, HostOS: "linux", HostArch: "amd64"}
	t.Cleanup(d.Close)
	return d
}

func TestFrameworkDir(t *testing.T) {
	m := testDownloader(t).Dirs
	ctx := t.Context()
	def, err := m.Get(ctx)
	if err != nil || def.IsCustom || def.Dir != filepath.Join(m.Paths.DataDir, "frameworks") {
		t.Fatal(def, err)
	}
	temp := canonicalTemp(t)
	path := filepath.Join(temp, "custom")
	set, err := m.Set(ctx, path+"/./")
	if err != nil || set.Dir != path || !set.IsCustom {
		t.Fatal(set, err)
	}
	if entries, err := os.ReadDir(path); err != nil || len(entries) > 0 {
		t.Fatal(entries, err)
	}
	if err = os.MkdirAll(m.Paths.SecretsDir, 0700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(temp, "alias")
	if err = os.Symlink(m.Paths.ConfigDir, link); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(temp, "file")
	if err = os.WriteFile(file, nil, 0600); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"relative", "/", "/usr/local/bin", "/etc", "/run/x", "/var/lib", "/dev", "/bin", m.Paths.ConfigDir, m.Paths.SecretsDir, filepath.Dir(m.Paths.ConfigDir), link + "/sub", file} {
		if _, err = m.Set(ctx, bad); err == nil {
			t.Errorf("未拒绝 %s", bad)
		}
	}
	if _, err = os.Stat(link + "/sub"); !os.IsNotExist(err) {
		t.Fatal("在配置目录创建了子目录")
	}
	if got, err := m.Get(ctx); err != nil || got != set {
		t.Fatal(got, err)
	}
	if got, err := m.Set(ctx, ""); err != nil || got != def {
		t.Fatal(got, err)
	}
}

type releaseHost hostprobe.HostSnapshot

func (h releaseHost) Snapshot() hostprobe.HostSnapshot { return hostprobe.HostSnapshot(h) }

func TestReleaseFilteringAndCache(t *testing.T) {
	d := testDownloader(t)
	var calls atomic.Int32
	d.HTTPClient = &http.Client{Transport: releaseTransport(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.RequestURI() != "/repos/ggml-org/llama.cpp/releases?per_page=20" {
			t.Error(r.URL)
		}
		if calls.Add(1) > 3 {
			w.Header().Set("X-RateLimit-Reset", "1800000000")
			w.WriteHeader(429)
			return
		}
		var files []map[string]any
		for i, name := range []string{
			"llama-b1-bin-linux-x86_64.zip", "llama-b1-bin-ubuntu-vulkan-x64.tar.gz", "llama-b1-bin-ubuntu-cuda-12.8-x64.tar.gz", "cudart-llama-b1-bin-ubuntu-cuda-12.8-x64.tgz",
			"llama-b1-bin-linux-cuda-12.80-x64.zip", "llama-b1-bin-ubuntu-cuda-13.0-x64.zip", "cudart-llama-b1-bin-ubuntu-cuda-13.0-x64.zip", "cudart-llama-b1-bin-linux-cuda-13.0-x64.tgz",
			"llama-b1-bin-ubuntu-arm64.tgz", "llama-b1-bin-win-x64.zip", "llama-b1-bin-ubuntu-x64.zip.sha256", "llama-b1-source-linux-x64.tar.gz", "cudart-llama-b2-bin-ubuntu-cuda-12.8-x64.tgz",
			"llama-b1-bin-ubuntu-cuda-12.9-x64.tgz", "cudart-llama-b1-bin-linux-cuda-12.9-x64.tgz", "llama-b1-bin-linux-cpu-x64.zip",
		} {
			digest := "sha256:" + strings.Repeat("a", 64)
			if i == 14 {
				digest = ""
			}
			if i == 15 {
				digest = strings.ToUpper(digest)
			}
			files = append(files, map[string]any{"id": i + 1, "name": name, "size": i + 1, "digest": digest, "browser_download_url": "https://github.com/internal-only"})
		}
		json.NewEncoder(w).Encode([]any{map[string]any{"draft": true}, map[string]any{"tag_name": "b1", "prerelease": true, "assets": files}})
	})}
	ctx := t.Context()
	list, err := d.Releases(ctx, false)
	if err != nil || list.Cached || list.FetchedAt == 0 || len(list.Releases) != 1 || !list.Releases[0].Prerelease {
		t.Fatal(list, err)
	}
	assets := list.Releases[0].Assets
	if len(assets) != 7 || slices.ContainsFunc(assets, func(a ReleaseAsset) bool { return a.Recommended }) {
		t.Fatal(assets)
	}
	for _, tc := range []struct{ vendor, backend string }{{"", "cpu"}, {"AMD", "vulkan"}, {"NVIDIA", "cuda"}} {
		h := releaseHost{Ready: true, ProbedAt: time.Now()}
		if tc.vendor != "" {
			h.GPUs = []hostprobe.GPUInfo{{Vendor: tc.vendor}}
		}
		d.Host = h
		result, e := d.Releases(ctx, false)
		if e != nil {
			t.Fatal(e)
		}
		assets = result.Releases[0].Assets
		if assets[0].Backend != tc.backend || !assets[0].Recommended || tc.vendor == "" && strings.Contains(assets[0].RecommendReason, "显卡加速") {
			t.Fatal(tc, assets)
		}
	}
	if assets[0].ID != 3 || !assets[0].Recommended || assets[0].CompanionAsset.ID != 4 || assets[0].TotalSize != 7 {
		t.Fatal(assets[0])
	}
	for _, a := range assets {
		if a.Installable != (a.ID <= 3) || !a.Installable && a.UnavailableReason == "" {
			t.Fatal(a)
		}
	}
	encoded, _ := json.Marshal(list)
	if bytes.Contains(encoded, []byte("internal-only")) || !bytes.Contains(encoded, []byte(`"companion_asset":{"id":4`)) {
		t.Fatal("发布列表字段与契约不符")
	}
	d.cache[1].Assets[3].URL = "https://not-allowed.invalid/companion"
	if _, err = d.Start(ctx, "b1", 3); err == nil || !strings.Contains(err.Error(), "白名单") {
		t.Fatal("未拦截非官方配套包地址", err)
	}
	if _, err = d.Start(ctx, "b1", 5); err == nil {
		t.Fatal("允许下载没有配套包的版本")
	}
	if second, err := d.Releases(ctx, false); err != nil || !second.Cached || second.FetchedAt != list.FetchedAt || calls.Load() != 1 {
		t.Fatal(second, err)
	}
	d.fetched = time.Now().Add(-5 * time.Minute)
	if third, err := d.Releases(ctx, false); err != nil || third.Cached {
		t.Fatal(third, err)
	}
	if refreshed, err := d.Releases(ctx, true); err != nil || refreshed.Cached || calls.Load() != 3 {
		t.Fatal(refreshed, err)
	}
	if _, err = d.Releases(ctx, true); err == nil || !strings.Contains(err.Error(), "限流") || !strings.Contains(err.Error(), "重置时间") {
		t.Fatal(err)
	}
}

func TestDownloadNetworkBoundary(t *testing.T) {
	d := &Downloader{}
	for _, raw := range []string{"http://github.com/a", "https://github.com.evil.test/a", "https://evil.test/a", "https://127.0.0.1/a", "https://user@github.com/a"} {
		u, _ := url.Parse(raw)
		if d.allowed(u) {
			t.Error(raw)
		}
	}
	for _, h := range []string{"github.com", "api.github.com", "codeload.github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"} {
		u, _ := url.Parse("https://" + h + "/a")
		if !d.allowed(u) {
			t.Error(h)
		}
	}
	for _, addr := range []string{"127.0.0.1:443", "[::1]:443", "169.254.2.1:443", "10.0.0.1:443", "0.0.0.0:80", "[::ffff:192.168.0.1]:443", "100.64.1.2:443", "192.0.2.1:443", "198.18.0.1:443", "240.0.0.1:443", "[2001:db8::1]:443"} {
		if publicAddress("tcp", addr, nil) == nil {
			t.Error(addr)
		}
	}
	d.HTTPClient = &http.Client{Transport: releaseTransport(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" {
			http.Redirect(w, r, "/next", 302)
			return
		}
		http.Redirect(w, r, "https://not-allowed.invalid/stop", 302)
	})}
	if _, err := d.get(t.Context(), "https://api.github.com/"); err == nil || !strings.Contains(err.Error(), "重定向") {
		t.Fatal(err)
	}
}

type testEntry struct {
	name, data string
	kind       byte
}

func tarData(t *testing.T, entries ...testEntry) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	w := tar.NewWriter(gz)
	for _, e := range entries {
		h := &tar.Header{Name: e.name, Typeflag: e.kind, Mode: 0755, Size: int64(len(e.data))}
		if e.kind == tar.TypeSymlink || e.kind == tar.TypeLink {
			h.Linkname = e.data
			h.Size = 0
		}
		if err := w.WriteHeader(h); err != nil {
			t.Fatal(err)
		}
		if h.Size > 0 {
			if _, err := w.Write([]byte(e.data)); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func zipData(t *testing.T, name, content string) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	f, err := w.Create(name)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.Write([]byte(content)); err != nil {
		t.Fatal(err)
	}
	if err = w.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestDownloadArchiveLimitsAndLinks(t *testing.T) {
	for _, tc := range []struct {
		name string
		data []byte
		ext  string
	}{
		{"parent", tarData(t, testEntry{"a/../x", "", tar.TypeReg}), ".tgz"},
		{"absolute", tarData(t, testEntry{"/x", "", tar.TypeReg}), ".tgz"},
		{"hardlink", tarData(t, testEntry{"x", "y", tar.TypeLink}), ".tgz"},
		{"fifo", tarData(t, testEntry{"x", "", tar.TypeFifo}), ".tgz"},
		{"symlink", tarData(t, testEntry{"x", "../escape", tar.TypeSymlink}), ".tgz"},
		{"zip", zipData(t, "../x", ""), ".zip"},
		{"size", zipData(t, "x", "12345"), ".zip"},
		{"entries", tarData(t, testEntry{"x", "", tar.TypeReg}, testEntry{"y", "", tar.TypeReg}), ".tgz"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stage, err := os.OpenRoot(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer stage.Close()
			if err := stage.WriteFile("bin.archive", tc.data, 0600); err != nil {
				t.Fatal(err)
			}
			b := extractBudget{entries: 1, bytes: 4}
			if tc.name == "symlink" {
				b.bytes = 100
			}
			if err := b.extract(t.Context(), stage, "bin", "file"+tc.ext); err == nil {
				t.Fatal("未拦截不安全归档")
			}
		})
	}
}

func TestDownloadInstall(t *testing.T) {
	for _, tc := range []string{"success", "main_digest", "companion_digest", "entry_limit", "size_limit", "probe_failure", "cancel"} {
		t.Run(tc, func(t *testing.T) {
			d := testDownloader(t)
			ctx := t.Context()
			if tc == "success" || tc == "probe_failure" {
				alias := filepath.Join(canonicalTemp(t), "unrelated")
				if err := os.Symlink("other/missing-target", alias); err != nil {
					t.Fatal(err)
				}
				if err := d.Dirs.Store.Write(ctx, func(tx *sql.Tx) error {
					_, err := tx.Exec(`INSERT INTO framework_versions(id,framework,version,binary_path,lib_paths_json,binary_digest,
 capabilities_json,unknown_flags_json,probe_status,probe_error,created_at,updated_at) VALUES('unrelated','llama.cpp','b1',?,'[]','','{}','[]','failed','',0,0)`, alias+"/llama-server")
					return err
				}); err != nil {
					t.Fatal(err)
				}
			}
			script := "#!/bin/sh\necho 'version: 12977'\n"
			if tc == "probe_failure" {
				script = "#!/bin/sh\nexit 1\n"
			}
			main := tarData(t, testEntry{"top/nested/llama-server", script, tar.TypeReg}, testEntry{"lib/liba.so.1", "lib", tar.TypeReg}, testEntry{"lib/liba.so", "liba.so.1", tar.TypeSymlink})
			comp := zipData(t, "runtime/libcudart.so", "cuda")
			if tc == "entry_limit" {
				d.maxEntries = 3
			}
			if tc == "size_limit" {
				d.maxBytes = int64(len(script) + len("lib") + len("liba.so.1"))
			}
			started := make(chan struct{})
			d.HTTPClient = &http.Client{Transport: releaseTransport(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/main":
					if tc == "cancel" {
						close(started)
						<-r.Context().Done()
						return
					}
					w.Write(main)
				case "/companion":
					w.Write(comp)
				default:
					file := func(id int, name, part string, data []byte) map[string]any {
						digest := sha256.Sum256(data)
						if tc == part+"_digest" {
							digest[0] ^= 1
						}
						return map[string]any{"id": id, "name": name, "size": len(data), "browser_download_url": "https://github.com/" + part, "digest": fmt.Sprintf("sha256:%x", digest)}
					}
					json.NewEncoder(w).Encode([]any{map[string]any{"tag_name": "b12977", "assets": []any{
						file(11, "llama-b12977-bin-ubuntu-cuda-12.8-x64.tar.gz", "main", main),
						file(12, "cudart-llama-b12977-bin-ubuntu-cuda-12.8-x64.zip", "companion", comp),
					}}})
				}
			})}
			if _, err := d.Start(ctx, "b0", 11); err == nil {
				t.Fatal("未检查发布版")
			}
			job, err := d.Start(ctx, "b12977", 11)
			if err != nil || job.State != "queued" {
				t.Fatal(job, err)
			}
			if tc == "cancel" {
				select {
				case <-started:
				case <-time.After(3 * time.Second):
					t.Fatal("下载未开始")
				}
				if _, err := d.Start(ctx, "b12977", 11); err == nil {
					t.Fatal("允许重复下载")
				}
				if cancelled, err := d.Cancel(ctx, job.ID); err != nil || cancelled.State != "cancelled" {
					t.Fatal(cancelled, err)
				}
			}
			deadline := time.Now().Add(5 * time.Second)
			for time.Now().Before(deadline) {
				job = d.Jobs()[0]
				if job.FinishedAt != 0 {
					break
				}
				time.Sleep(time.Millisecond)
			}
			if job.FinishedAt == 0 {
				t.Fatal("下载超时", job)
			}
			if _, err = os.Stat(filepath.Join(filepath.Dir(job.TargetDir), job.staging())); !os.IsNotExist(err) {
				t.Fatal("暂存目录未清理", err)
			}
			reloaded := &Downloader{Dirs: d.Dirs, Registry: d.Registry}
			if err := reloaded.RecoverOnStart(ctx); err != nil || !slices.Equal(reloaded.Jobs(), d.Jobs()) {
				t.Fatal(err, reloaded.Jobs())
			}
			if tc != "success" {
				if tc != "cancel" && (job.State != "failed" || job.Error == "") {
					t.Fatal(job)
				}
				if strings.HasSuffix(tc, "_digest") && (!strings.Contains(job.Error, "SHA-256") || job.MainSHA256OK != (tc == "companion_digest") || job.CompanionSHA256OK) {
					t.Fatal(job)
				}
				if strings.HasSuffix(tc, "_limit") && !strings.Contains(job.Error, "上限") {
					t.Fatal(job)
				}
				if _, err = os.Stat(job.TargetDir); !os.IsNotExist(err) {
					t.Fatal("未清理半成品", job, err)
				}
				return
			}
			if job.State != "done" || !job.MainSHA256OK || !job.CompanionSHA256OK || job.TotalBytes != int64(len(main)+len(comp)) || job.DownloadedBytes != job.TotalBytes {
				t.Fatal(job)
			}
			v, err := d.Registry.Get(ctx, job.FrameworkVersionID)
			if err != nil || v.Version != "b12977" || v.BinaryPath != job.TargetDir+"/bin/top/nested/llama-server" || !slices.Equal(v.LibPaths, []string{job.TargetDir + "/bin/top/nested", job.TargetDir + "/bin/lib", job.TargetDir + "/cudart/runtime"}) {
				t.Fatal(v, err)
			}
			if _, err = d.Start(ctx, job.Tag, job.AssetID); err == nil {
				t.Fatal("应拒绝覆盖已登记目录")
			}
		})
	}
}

func TestDownloadRecovery(t *testing.T) {
	d := testDownloader(t)
	ctx := t.Context()
	base, err := d.Dirs.prepare(d.Dirs.Paths.FrameworksDir)
	if err != nil {
		t.Fatal(err)
	}
	var jobs []DownloadJob
	for _, id := range []string{"registered", "interrupted", "unrelated"} {
		job := DownloadJob{ID: id, State: "registering", TargetDir: filepath.Join(base, "llama-"+id), AssetName: "llama-" + id + ".zip"}
		jobs = append(jobs, job)
		for _, p := range []string{job.TargetDir, filepath.Join(base, job.staging())} {
			if err = os.Mkdir(p, 0700); err != nil {
				t.Fatal(err)
			}
		}
		if id != "unrelated" {
			if err = os.WriteFile(filepath.Join(job.TargetDir, job.marker()), nil, 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err = d.Dirs.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO framework_versions(id,framework,version,binary_path,lib_paths_json,binary_digest,
 capabilities_json,unknown_flags_json,probe_status,probe_error,created_at,updated_at) VALUES('v','llama.cpp','b1',?,'[]','','{}','[]','ready','',0,0)`, filepath.Join(jobs[0].TargetDir, "bin/llama-server"))
		return err
	}); err != nil {
		t.Fatal(err)
	}
	data, _ := json.Marshal(jobs)
	if err = d.Dirs.Store.SetSetting(ctx, jobsKey, string(data)); err != nil {
		t.Fatal(err)
	}
	if err = d.RecoverOnStart(ctx); err != nil {
		t.Fatal(err)
	}
	var migrated int
	if err := d.Dirs.Store.DB().QueryRow(`SELECT count(*) FROM framework_download_jobs WHERE state='failed'`).Scan(&migrated); err != nil || migrated != 3 {
		t.Fatal("没有逐条迁移旧任务", err, migrated)
	}
	if _, err := d.Dirs.Store.GetSetting(ctx, jobsKey); err != sql.ErrNoRows {
		t.Fatal("旧任务数组没有归档", err)
	}
	if len(d.Jobs()) != 3 {
		t.Fatal(d.Jobs())
	}
	for _, job := range d.Jobs() {
		if job.CleanupPending != (job.ID == "registered") {
			t.Fatal("仍有归属标记的已引用目录必须保留待清理状态", job)
		}
		if job.State != "failed" || job.Error != "服务重启，下载已中断" || job.FinishedAt == 0 {
			t.Fatal(job)
		}
		if _, err = os.Stat(filepath.Join(base, job.staging())); !os.IsNotExist(err) {
			t.Fatal("未清理暂存目录", err)
		}
		if _, err = os.Stat(job.TargetDir); (err == nil) != (job.ID != "interrupted") {
			t.Fatal(job, err)
		}
	}
}

func TestRecoveryIsolatesReplacedDirectory(t *testing.T) {
	d := testDownloader(t)
	ctx := t.Context()
	base, other := canonicalTemp(t), canonicalTemp(t)
	link := filepath.Join(base, "replaced")
	if err := os.Symlink(other, link); err != nil {
		t.Fatal(err)
	}
	jobs := []DownloadJob{
		{ID: "unsafe", State: "registering", TargetDir: link + "/llama-a", AssetName: "llama-a.zip"},
		{ID: "safe", State: "registering", TargetDir: base + "/llama-b", AssetName: "llama-b.zip"},
	}
	for _, job := range jobs {
		if err := os.Mkdir(job.TargetDir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(job.TargetDir, job.marker()), nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	data, _ := json.Marshal(jobs)
	if err := d.Dirs.Store.SetSetting(ctx, jobsKey, string(data)); err != nil {
		t.Fatal(err)
	}
	if err := d.RecoverOnStart(ctx); err != nil {
		t.Fatal(err)
	}
	got := d.Jobs()
	if got[0].State != "failed" || got[0].FinishedAt == 0 || !strings.Contains(got[0].Error, "人工") || !strings.Contains(got[0].Error, link) || !strings.Contains(got[0].Error, "改变") || got[1].State != "failed" || got[1].FinishedAt == 0 {
		t.Fatal(got)
	}
	if _, err := os.Stat(jobs[0].TargetDir); err != nil {
		t.Fatal("误删了替换目录里的文件", err)
	}
	if _, err := os.Stat(jobs[1].TargetDir); !os.IsNotExist(err) {
		t.Fatal("未继续清理其他任务", err)
	}
	reloaded := &Downloader{Dirs: d.Dirs, Registry: d.Registry}
	if err := reloaded.RecoverOnStart(ctx); err != nil || !slices.Equal(reloaded.Jobs(), got) {
		t.Fatal("恢复状态未持久化", err)
	}
}

func TestDownloadReinstall(t *testing.T) {
	for _, removed := range []bool{true, false} {
		t.Run(fmt.Sprintf("removed=%t", removed), func(t *testing.T) {
			d := testDownloader(t)
			ctx := t.Context()
			const name = "llama-b1-bin-linux-x64.tgz"
			target := filepath.Join(d.Dirs.Paths.FrameworksDir, installName(name))
			binary := filepath.Join(target, "bin/llama-server")
			if err := os.MkdirAll(filepath.Dir(binary), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(binary, []byte("#!/bin/sh\necho 'version: 1'\n"), 0700); err != nil {
				t.Fatal(err)
			}
			old, err := d.Registry.RegisterVersion(ctx, RegisterRequest{BinaryPath: binary, LibPaths: []string{target + "/old"}, Source: map[string]any{"launch_mode": "script"}})
			if err != nil {
				t.Fatal(err)
			}
			if err := os.RemoveAll(target); err != nil {
				t.Fatal(err)
			}
			var data []byte
			d.HTTPClient = &http.Client{Transport: releaseTransport(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/archive" {
					w.Write(data)
					return
				}
				fmt.Fprintf(w, `[{"tag_name":"b1","assets":[{"id":1,"name":%q,"size":%d,"digest":"sha256:%x","browser_download_url":"https://github.com/archive"}]}]`, name, len(data), sha256.Sum256(data))
			})}
			if _, err := d.Start(ctx, "b1", 1); err == nil || !strings.Contains(err.Error(), "已登记") || len(d.Jobs()) != 0 {
				t.Fatal("目录被移走时仍应先拒绝覆盖就绪登记", err)
			}
			if removed {
				if err := d.Registry.Remove(ctx, old.ID); err != nil {
					t.Fatal(err)
				}
			} else if failed, err := d.Registry.Refresh(ctx, old.ID, false); err == nil || failed.Version.ProbeStatus != "failed" {
				t.Fatal(failed, err)
			}
			if !removed {
				if err := d.Dirs.Store.Write(ctx, func(tx *sql.Tx) error {
					_, err := tx.Exec(`INSERT INTO instances(id,name,framework_version_id,args_json,next_start_blocked_reason) VALUES('live','live',?,'[{"flag":"--old"}]','其他启动阻断'),('plain','plain',?,'[]','')`, old.ID, old.ID)
					return err
				}); err != nil {
					t.Fatal(err)
				}
			}
			install := func(script string) DownloadJob {
				t.Helper()
				data = tarData(t, testEntry{"llama-server", "#!/bin/sh\n" + script + "\n", tar.TypeReg}, testEntry{"lib/libfoo.so", "x", tar.TypeReg}, testEntry{"llama-fit-params", "#!/bin/sh\nexit 0\n", tar.TypeReg})
				if _, err := d.Releases(ctx, true); err != nil {
					t.Fatal(err)
				}
				if _, err := d.Start(ctx, "b1", 1); err != nil {
					t.Fatal(err)
				}
				select {
				case <-d.tasks[0].done:
				case <-time.After(5 * time.Second):
					t.Fatal("下载超时")
				}
				return d.Jobs()[0]
			}
			failed := install("exit 1")
			if failed.State != "failed" || failed.Error == "" {
				t.Fatal("未报告探测失败", failed)
			}
			if _, err := os.Stat(target); !os.IsNotExist(err) {
				t.Fatal("失败的重装目录未清理", err)
			}
			job := install(`case "$LD_LIBRARY_PATH" in */bin:*/bin/lib*) echo 'version: 2';; *) exit 2;; esac`)
			v, err := d.Registry.Get(ctx, job.FrameworkVersionID)
			if err != nil || job.State != "done" || v.Source["source_summary"] != "github" || !removed && job.RepairVersionID != old.ID || (v.ID == old.ID) == removed || v.ProbeStatus != "ready" || v.Version != "b2" || !slices.Equal(v.LibPaths, []string{target + "/bin", target + "/bin/lib"}) {
				t.Fatal(job, v, err)
			}
			if !removed {
				sum, err := FileSHA256(target + "/bin/llama-fit-params")
				if err != nil || v.Source[SourceFitParamsSHA256] != sum || v.Source["launch_mode"] != "script" {
					t.Fatal("下载任务覆盖了框架版本来源信息", v.Source, err)
				}
				for _, id := range []string{"live", "plain"} {
					var reason string
					err := d.Dirs.Store.DB().QueryRow(`SELECT next_start_blocked_reason FROM instances WHERE id=?`, id).Scan(&reason)
					if err != nil || !strings.Contains(reason, "运行库路径已变化") || id == "live" && (!strings.Contains(reason, "--old") || !strings.Contains(reason, "其他启动阻断")) {
						t.Fatal("重装未阻断仍在使用旧运行库的生产实例", id, reason, err)
					}
				}
			}
		})
	}
}

func TestCleanupProtectsRegisteredLibraryAlias(t *testing.T) {
	d := testDownloader(t)
	ctx := t.Context()
	base := canonicalTemp(t)
	job := DownloadJob{ID: "lib", TargetDir: base + "/llama-lib", AssetName: "llama-lib.zip"}
	if err := os.MkdirAll(job.TargetDir+"/cudart", 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(job.TargetDir, job.marker()), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(job.TargetDir+"/cudart", base+"/alias"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("alias/missing-lib", base+"/dangling"); err != nil {
		t.Fatal(err)
	}
	libs, _ := json.Marshal([]string{base + "/dangling"})
	if err := d.Dirs.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO framework_versions(id,framework,version,binary_path,lib_paths_json,binary_digest,
 capabilities_json,unknown_flags_json,probe_status,probe_error,created_at,updated_at) VALUES('v','llama.cpp','b1','/other',?,'','{}','[]','failed','',0,0)`, string(libs))
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if err := d.cleanup(ctx, job); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(base + "/alias"); err != nil {
		t.Fatal("误删了仍被登记引用的运行库", err)
	}
}

func TestCleanupProtectsRegisteredOriginLibrary(t *testing.T) {
	for _, entry := range []string{"$ORIGIN/../B", "${ORIGIN}/../B", "../B"} {
		t.Run(entry, func(t *testing.T) {
			d := testDownloader(t)
			ctx := t.Context()
			base := canonicalTemp(t)
			j := DownloadJob{ID: "lib", TargetDir: base + "/llama-b", AssetName: "llama-b.zip"}
			must := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			must(os.Mkdir(base+"/A", 0700))
			must(os.Mkdir(j.TargetDir, 0700))
			must(os.Symlink("llama-b", base+"/B"))
			must(os.WriteFile(j.TargetDir+"/"+j.marker(), nil, 0600))
			t.Setenv("LD_LIBRARY_PATH", "")
			script := fmt.Sprintf("#!/bin/sh\n[ \"$LD_LIBRARY_PATH\" = '%s' ] || exit 3\necho 'version: 2'\n", j.TargetDir)
			must(os.WriteFile(base+"/A/llama-server", []byte(script), 0700))
			must(os.Symlink("A/llama-server", base+"/launcher"))
			v, err := d.Registry.Register(ctx, base+"/launcher", []string{entry})
			must(err)
			if !slices.Equal(v.LibPaths, []string{entry}) {
				t.Fatal(v.LibPaths)
			}
			// 登记先提交，清理拿到写锁后必须通过真实程序路径找到 B。
			must(d.cleanup(ctx, j))
			_, err = os.Stat(base + "/B")
			must(err)
			if _, err := d.targetVersion(ctx, j.TargetDir); err == nil {
				t.Fatal("允许覆盖已登记的运行库")
			}
			must(os.Remove(base + "/B"))
			must(os.Symlink("B", base+"/B"))
			if err := d.cleanup(ctx, j); err == nil {
				t.Fatal("未报告无法解析的运行库路径")
			}
			_, err = os.Stat(j.TargetDir)
			must(err)
		})
	}
}

func TestDownloadProbeDoesNotBlockRefresh(t *testing.T) {
	d := testDownloader(t)
	ctx := t.Context()
	base := canonicalTemp(t)
	other := base + "/other"
	if err := os.WriteFile(other, []byte("#!/bin/sh\necho 'version: 1'\n"), 0700); err != nil {
		t.Fatal(err)
	}
	v, err := d.Registry.Register(ctx, other, nil)
	if err != nil {
		t.Fatal(err)
	}
	script := "#!/bin/sh\ntouch '" + base + "/entered'\nwhile [ ! -f '" + base + "/exit' ]; do sleep 0.02; done\necho 'version: 2'\n"
	data := tarData(t, testEntry{"llama-server", script, tar.TypeReg})
	d.HTTPClient = &http.Client{Transport: releaseTransport(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/archive" {
			w.Write(data)
			return
		}
		fmt.Fprintf(w, `[{"tag_name":"b2","assets":[{"id":1,"name":"llama-b2-bin-linux-x64.tgz","size":%d,"digest":"sha256:%x","browser_download_url":"https://github.com/archive"}]}]`, len(data), sha256.Sum256(data))
	})}
	j, err := d.Start(ctx, "b2", 1)
	if err != nil {
		t.Fatal(err)
	}
	defer os.WriteFile(base+"/exit", nil, 0600)
	waitFile(t, base+"/entered")
	done := make(chan error, 1)
	go func() { _, err := d.Registry.RefreshIfChanged(ctx, v.ID); done <- err }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("下载探测阻塞了无关框架版本刷新")
	}
	if err := os.WriteFile(base+"/exit", nil, 0600); err != nil {
		t.Fatal(err)
	}
	if j = waitDownload(t, d, j.ID); j.State != "done" {
		t.Fatal(j)
	}
}

func waitFile(t *testing.T, path string) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if _, err := os.Stat(path); err == nil {
			return
		}
	}
	t.Fatal("未等到文件", path)
}

func TestDownloadRecoveryBeyondHistory(t *testing.T) {
	d := testDownloader(t)
	ctx := t.Context()
	base := canonicalTemp(t)
	target := base + "/sglang-0.7.2-early"
	if err := os.MkdirAll(target+"/venv", 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target+"/.llmmon-installing-early", nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := d.Dirs.Store.Write(ctx, func(tx *sql.Tx) error {
		if _, err := tx.Exec(`INSERT INTO framework_download_jobs(id,framework,tag,state,target_dir,stage_marker,cleanup_pending,created_at,updated_at) VALUES('early','sglang','0.7.2','cancelled',?,'.llmmon-installing-early',1,1,1)`, target); err != nil {
			return err
		}
		for n := range 23 {
			if _, err := tx.Exec(`INSERT INTO framework_download_jobs(id,state,created_at,updated_at) VALUES(?,'done',?,?)`, fmt.Sprint(n), n+2, n+2); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(base, 0500); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(base, 0700)
	if err := d.RecoverOnStart(ctx); err != nil {
		t.Fatal(err)
	}
	var pending bool
	if err := d.Dirs.Store.DB().QueryRow(`SELECT cleanup_pending FROM framework_download_jobs WHERE id='early'`).Scan(&pending); err != nil || !pending {
		t.Fatal(err, pending)
	}
	if err := os.Chmod(base, 0700); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := d.RecoverOnStart(ctx); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(target); !os.IsNotExist(err) || len(d.Jobs()) != 20 {
			t.Fatal("超出 20 条仍须重试清理", err, d.Jobs())
		}
	}
}

func TestDownloadRecoverRenamedRepair(t *testing.T) {
	for _, mode := range []string{"normal", "broken", "legacy"} {
		t.Run(mode, func(t *testing.T) {
			broken := mode == "broken"
			d := testDownloader(t)
			ctx := t.Context()
			target := d.Dirs.Paths.FrameworksDir + "/llama-b2-bin-linux-x64"
			binary := target + "/bin/llama-server"
			if err := os.MkdirAll(filepath.Dir(binary), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(target+"/.install-repair", nil, 0600); err != nil {
				t.Fatal(err)
			}
			if !broken {
				if err := os.WriteFile(binary, []byte("#!/bin/sh\necho 'version: 2'\n"), 0700); err != nil {
					t.Fatal(err)
				}
			}
			if err := d.Dirs.Store.Write(ctx, func(tx *sql.Tx) error {
				if _, err := tx.Exec(`INSERT INTO framework_versions(id,framework,version,binary_path,lib_paths_json,binary_digest,capabilities_json,unknown_flags_json,probe_status,probe_error,created_at,updated_at) VALUES('old','llama.cpp','b1',?,'[]','','{}','[]','failed','',0,0)`, binary); err != nil {
					return err
				}
				if mode == "legacy" {
					data, _ := json.Marshal([]DownloadJob{{ID: "repair", Tag: "b2", State: "registering", TargetDir: target, AssetName: "llama-b2-bin-linux-x64.tgz", MainSHA256OK: true}})
					_, err := tx.Exec(`INSERT INTO settings(key,value,updated_at) VALUES(?,?,1)`, jobsKey, string(data))
					return err
				}
				_, err := tx.Exec(`INSERT INTO framework_download_jobs(id,framework,tag,asset_id,state,target_dir,repair_version_id,stage_marker,payload_json,created_at,updated_at) VALUES('repair','llama.cpp','b2',1,'registering',?,'old','.install-repair','{"asset_name":"llama-b2-bin-linux-x64.tgz","main_sha256_ok":true}',1,1)`, target)
				return err
			}); err != nil {
				t.Fatal(err)
			}
			for range 2 {
				if err := d.RecoverOnStart(ctx); err != nil {
					t.Fatal(err)
				}
				v, err := d.Registry.Get(ctx, "old")
				if err != nil {
					t.Fatal(err)
				}
				j := d.Jobs()[0]
				if j.CleanupPending || j.RepairVersionID != "old" {
					t.Fatal(j)
				}
				if broken {
					if _, err := os.Stat(target); !os.IsNotExist(err) || j.State != "failed" || v.ProbeStatus != "failed" {
						t.Fatal(j, err, v)
					}
				} else if _, err := os.Stat(target + "/.install-repair"); !os.IsNotExist(err) || j.State != "done" || j.FrameworkVersionID != "old" || v.Version != "b2" || v.ProbeStatus != "ready" {
					t.Fatal(j, err, v)
				}
			}
		})
	}
}

func TestReleaseNVIDIAMatchesDriver(t *testing.T) {
	d := testDownloader(t)
	d.Host = releaseHost{Ready: true, HasAvailableNVIDIA: true, GPUs: []hostprobe.GPUInfo{{Vendor: "NVIDIA", DriverVersion: "570.26"}}}
	d.HTTPClient = &http.Client{Transport: releaseTransport(func(w http.ResponseWriter, r *http.Request) {
		var files []map[string]any
		for _, v := range []string{"13.0", "12.8"} {
			for _, prefix := range []string{"llama", "cudart-llama"} {
				files = append(files, map[string]any{"name": prefix + "-b2-bin-linux-cuda-" + v + "-x64.zip", "digest": "sha256:" + strings.Repeat("a", 64), "browser_download_url": "https://github.com/release"})
			}
		}
		json.NewEncoder(w).Encode([]any{map[string]any{"tag_name": "b2", "assets": files}})
	})}
	list, err := d.Releases(t.Context(), false)
	if err != nil {
		t.Fatal(err)
	}
	assets := list.Releases[0].Assets
	if len(assets) != 2 || !assets[0].Recommended || !strings.Contains(assets[0].Name, "12.8") || assets[1].Recommended {
		t.Fatal(assets)
	}
}

func TestSlowPythonProbeAllowsDownloadAndUnrelatedRefresh(t *testing.T) {
	for _, mode := range []string{"register", "refresh"} {
		t.Run(mode, func(t *testing.T) {
			d := testDownloader(t)
			ctx := t.Context()
			base := canonicalTemp(t)
			put := func(path, body string) {
				t.Helper()
				if err := os.WriteFile(path, []byte(body), 0700); err != nil {
					t.Fatal(err)
				}
			}
			put(base+"/llama-server", "#!/bin/sh\necho 'version: 1'\n")
			other, err := d.Registry.Register(ctx, base+"/llama-server", nil)
			if err != nil {
				t.Fatal(err)
			}
			root := base + "/env"
			if err := os.MkdirAll(root+"/bin", 0700); err != nil {
				t.Fatal(err)
			}
			put(root+"/pyvenv.cfg", "")
			put(root+"/bin/python", `#!/bin/sh
if [ "$1" != -I ]; then exec /bin/sh "$@"; fi
echo '{"sglang":"1"}'`)
			put(root+"/bin/sglang", `#!/bin/sh
if [ -f "$0.pause" ]; then
  touch "$0.entered"
  while [ ! -f "$0.exit" ]; do sleep 0.02; done
fi
echo '  --model-path MODEL  model'
`)
			req := RegisterRequest{Framework: FrameworkSGLang, InstallRoot: root}
			var v FrameworkVersion
			if mode == "refresh" {
				v, err = d.Registry.RegisterVersion(ctx, req)
				if err != nil {
					t.Fatal(err)
				}
			}
			put(root+"/bin/sglang.pause", "")
			done := make(chan error, 1)
			go func() {
				var err error
				if mode == "refresh" {
					_, err = d.Registry.Refresh(ctx, v.ID, true)
				} else {
					_, err = d.Registry.RegisterVersion(ctx, req)
				}
				done <- err
			}()
			defer os.WriteFile(root+"/bin/sglang.exit", nil, 0600)
			waitFile(t, root+"/bin/sglang.entered")
			writer := make(chan error, 1)
			go func() {
				d.Registry.pathsMu.Lock()
				err := os.WriteFile(root+"/.install-test", nil, 0600)
				d.Registry.pathsMu.Unlock()
				writer <- err
			}()
			reader := make(chan error, 1)
			go func() { _, err := d.Registry.RefreshIfChanged(ctx, other.ID); reader <- err }()
			for _, ch := range []chan error{writer, reader} {
				select {
				case err := <-ch:
					if err != nil {
						t.Fatal(err)
					}
				case <-time.After(time.Second):
					t.Fatal("Python 探测阻塞了安装或无关框架刷新")
				}
			}
			put(root+"/bin/sglang.exit", "")
			if err := <-done; err != errProbeChanged {
				t.Fatal("探测期间目录进入安装状态，仍提交了结果", err)
			}
			list, err := d.Registry.List(ctx)
			if err != nil || mode == "register" && len(list) != 1 {
				t.Fatal(list, err)
			}
			if mode == "refresh" {
				got, err := d.Registry.Get(ctx, v.ID)
				if err != nil || got.UpdatedAt != v.UpdatedAt || got.ProbeStatus != "ready" {
					t.Fatal(got, err)
				}
			}
		})
	}
}

func TestVersionDigestBypassesStaleContentCache(t *testing.T) {
	path := canonicalTemp(t) + "/llama-server"
	if err := os.WriteFile(path, []byte("original"), 0700); err != nil {
		t.Fatal(err)
	}
	v := FrameworkVersion{BinaryPath: path}
	want, _, err := ComputeVersionDigest(v, DigestOptions{})
	if err != nil {
		t.Fatal(err)
	}
	cached, ok := fileDigests.Load(path)
	if !ok {
		t.Fatal("未写入文件摘要缓存")
	}
	defer fileDigests.Delete(path)
	stale := cached.(cachedFile)
	stale.digest = "stale"
	fileDigests.Store(path, stale)
	if got, _, err := ComputeVersionDigest(v, DigestOptions{BypassCache: true}); err != nil || got != want {
		t.Fatal("确认时使用了过期文件摘要", got, want, err)
	}
}

func TestRecoverReadyRegistration(t *testing.T) {
	for _, mode := range []string{"ready", "v2", "failed-pending", "changed", "foreign"} {
		t.Run(mode, func(t *testing.T) {
			d := testDownloader(t)
			ctx := t.Context()
			target := d.Dirs.Paths.FrameworksDir + "/llama-b2-bin-linux-x64"
			bin := target + "/bin/llama-server"
			must := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			must(os.MkdirAll(filepath.Dir(bin), 0700))
			must(os.WriteFile(bin, []byte("#!/bin/sh\necho 'version: 2'\n"), 0700))
			v, err := d.Registry.Register(ctx, bin, []string{filepath.Dir(bin)})
			must(err)
			if mode == "v2" {
				must(d.Dirs.Store.Write(ctx, func(tx *sql.Tx) error {
					_, err := tx.Exec(`UPDATE framework_version_meta SET digest_version=2 WHERE version_id=?`, v.ID)
					return err
				}))
			}
			j := DownloadJob{ID: "mine", Framework: FrameworkLlamaCpp, State: "registering", TargetDir: target, AssetName: "llama-b2-bin-linux-x64.tgz", MainSHA256OK: true}
			j.StageMarker = j.marker()
			if mode == "failed-pending" {
				j.State, j.CleanupPending, j.Error = "failed", true, "服务重启，下载已中断"
			}
			must(d.persist(ctx, j))
			marker := target + "/" + j.marker()
			must(os.WriteFile(marker, nil, 0600))
			if mode == "changed" {
				must(os.WriteFile(bin, []byte("changed"), 0700))
			}
			if mode == "foreign" {
				must(os.WriteFile(target+"/.install-other", nil, 0600))
			}
			for range 2 {
				must(d.RecoverOnStart(ctx))
				got := d.Jobs()[0]
				_, err = os.Stat(marker)
				if mode == "ready" || mode == "v2" || mode == "failed-pending" {
					if got.State != "done" || got.Error != "" || got.FrameworkVersionID != v.ID || !os.IsNotExist(err) || got.CleanupPending {
						t.Fatal(got, err)
					}
					_, err = d.Registry.RefreshIfChanged(ctx, v.ID)
					must(err)
				} else if err != nil || !got.CleanupPending || !strings.Contains(got.StageDetail, "需人工核对") {
					t.Fatal(got, err)
				}
				_, err = os.Stat(bin)
				must(err)
			}
		})
	}
}

func TestRegisterRejectsReplacedLibraryDirectory(t *testing.T) {
	d := testDownloader(t)
	ctx := t.Context()
	root := canonicalTemp(t)
	bin := root + "/A/llama-server"
	lib := root + "/B"
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.MkdirAll(filepath.Dir(bin), 0700))
	must(os.Mkdir(lib, 0700))
	must(os.WriteFile(bin, []byte(`#!/bin/sh
touch "$0.entered"
while [ ! -f "$0.exit" ]; do sleep 0.01; done
echo 'version: 2'
`), 0700))
	done := make(chan error, 1)
	go func() { _, err := d.Registry.Register(ctx, bin, []string{lib}); done <- err }()
	defer os.WriteFile(bin+".exit", nil, 0600)
	waitFile(t, bin+".entered")
	d.Registry.pathsMu.Lock()
	// 等待提交读锁期间，清理移走 B 并在原路径留下内容相同的空目录。
	must(os.WriteFile(bin+".exit", nil, 0600))
	must(os.Rename(lib, lib+".old"))
	must(os.Mkdir(lib, 0700))
	d.Registry.pathsMu.Unlock()
	if err := <-done; err != errProbeChanged {
		t.Fatal(err)
	}
	list, err := d.Registry.List(ctx)
	must(err)
	if len(list) != 0 {
		t.Fatal(list)
	}
}

func TestRecoverLegacyReadyRegistration(t *testing.T) {
	// 旧版 ComputeBinaryDigest 对下方程序和 libsample.so.1 的固定结果。
	const legacy = "73a28c6eab046b234d589e7f3ab8d3ba4341a17af2dd73ab52a4c67f018facc3"
	for _, mode := range []string{"upgrade", "changed", "rollback"} {
		t.Run(mode, func(t *testing.T) {
			ctx := t.Context()
			must := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			base := canonicalTemp(t)
			p := platform.Paths{DBPath: base + "/data/monitor.db", FrameworksDir: base + "/frameworks"}
			target := p.FrameworksDir + "/llama-b2-bin-linux-x64"
			bin, lib := target+"/bin/llama-server", target+"/bin/libsample.so.1"
			marker := target + "/.install-old"
			must(os.MkdirAll(filepath.Dir(bin), 0700))
			must(os.WriteFile(bin, []byte("#!/bin/sh\necho 'version: 2'\n"), 0700))
			must(os.WriteFile(lib, []byte("legacy library"), 0600))
			must(os.WriteFile(marker, nil, 0600))
			// 首次打开前只有旧版 12 列主表和 settings，没有版本附表和逐条任务表。
			must(os.Mkdir(filepath.Dir(p.DBPath), 0700))
			old, err := sql.Open("sqlite", p.DBPath)
			must(err)
			_, err = old.Exec(`CREATE TABLE framework_versions (
 id TEXT PRIMARY KEY, framework TEXT, version TEXT, binary_path TEXT, lib_paths_json TEXT, binary_digest TEXT,
 capabilities_json TEXT, unknown_flags_json TEXT, probe_status TEXT, probe_error TEXT, created_at INTEGER, updated_at INTEGER);
 CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER)`)
			must(err)
			_, err = old.Exec(`INSERT INTO framework_versions VALUES('v1','llama.cpp','b2',?,'[]',?,'{}','[]','ready','',1,1)`, bin, legacy)
			must(err)
			jobs := fmt.Sprintf(`[{"id":"old","tag":"b2","state":"registering","asset_name":"llama-b2-bin-linux-x64.tgz","target_dir":%q,"main_sha256_ok":true}]`, target)
			_, err = old.Exec(`INSERT INTO settings VALUES(?,?,1)`, jobsKey, jobs)
			must(err)
			must(old.Close())
			must(os.Chmod(p.DBPath, 0600))
			d := openTestDownloader(t, p)
			if mode == "rollback" {
				must(d.Dirs.Store.Write(ctx, func(tx *sql.Tx) error {
					_, err := tx.Exec(`CREATE TRIGGER fail_finish BEFORE UPDATE OF state ON framework_download_jobs WHEN NEW.state='done' BEGIN SELECT RAISE(ABORT,'interrupted'); END`)
					return err
				}))
			}
			if mode == "changed" {
				must(os.WriteFile(lib, []byte("changed"), 0600))
			}
			err = d.RecoverOnStart(ctx)
			if (err != nil) != (mode == "rollback") {
				t.Fatal(err)
			}
			v, err := d.Registry.Get(ctx, "v1")
			must(err)
			_, err = os.Stat(bin)
			must(err)
			tasks, err := d.loadJobs(ctx)
			must(err)
			j := tasks[0]
			_, err = os.Stat(marker)
			if mode == "upgrade" {
				if !os.IsNotExist(err) || j.State != "done" || j.FrameworkVersionID != v.ID || j.CleanupPending {
					t.Fatal(j, err)
				}
				want, err := d.Registry.versionDigest(ctx, v, true)
				must(err)
				if v.DigestVersion != 3 || v.BinaryDigest != want || v.BinaryDigest == legacy {
					t.Fatal(v, want)
				}
				return
			}
			if err != nil || v.DigestVersion != 1 || v.BinaryDigest != legacy || j.FrameworkVersionID != "" {
				t.Fatal(v, j, err)
			}
			if mode == "rollback" && j.State != "registering" || mode == "changed" && (j.State != "failed" || !j.CleanupPending || !strings.Contains(j.StageDetail, "需人工核对")) {
				t.Fatal(j)
			}
		})
	}
}

func TestCleanupProtectsInstanceLibraryPaths(t *testing.T) {
	for _, tc := range []struct {
		name, cwd, paths string
		keep             bool
	}{
		{"relative", "work", "lib", true},
		{"legacy-absolute", "", "$ORIGIN:/TARGET/lib", true},
		{"legacy-relative", "work", "$ORIGIN:lib", true},
		{"legacy-empty", "llama-test", "$ORIGIN:", true},
		{"unknown-cwd", "", "lib", true},
		{"deleted", "other", "lib", false},
		{"origin-only", "", "${ORIGIN}/lib", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := testDownloader(t)
			ctx := t.Context()
			base := canonicalTemp(t)
			j := DownloadJob{ID: "test", AssetName: "llama-test.zip", TargetDir: base + "/llama-test"}
			must := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			must(os.MkdirAll(j.TargetDir+"/lib", 0700))
			must(os.WriteFile(j.TargetDir+"/"+j.marker(), nil, 0600))
			must(os.Mkdir(base+"/work", 0700))
			must(os.Symlink(j.TargetDir+"/lib", base+"/work/lib"))
			cwd := tc.cwd
			if cwd != "" {
				cwd = filepath.Join(base, cwd)
			}
			paths, _ := json.Marshal([]string{strings.ReplaceAll(tc.paths, "/TARGET", j.TargetDir)})
			must(d.Dirs.Store.Write(ctx, func(tx *sql.Tx) error {
				if _, err := tx.Exec(`INSERT INTO framework_versions(id,framework,binary_path,lib_paths_json,probe_status) VALUES('v','llama.cpp',?,?,'ready')`, base+"/bin/llama-server", string(paths)); err != nil {
					return err
				}
				_, err := tx.Exec(`INSERT INTO instances(id,framework_version_id,working_dir,deleted_at) VALUES
 ('first','v',?,NULL),('second','v',?,NULL),('deleted','v',?,1)`, base+"/first", cwd, base+"/work")
				return err
			}))
			if _, err := d.targetVersion(ctx, j.TargetDir); (err != nil) != tc.keep {
				t.Fatalf("覆盖检查不符: %v", err)
			}
			must(d.cleanup(ctx, j))
			if _, err := os.Stat(j.TargetDir); (err == nil) != tc.keep || err != nil && !os.IsNotExist(err) {
				t.Fatalf("运行库清理结果不符: %v", err)
			}
		})
	}
}

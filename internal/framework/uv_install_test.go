package framework

import (
	"database/sql"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestDownloadIndexValidation(t *testing.T) {
	d := pythonDownloader(t, func(w http.ResponseWriter, r *http.Request) { t.Error("前置校验失败时访问了网络") })
	d.UVPath = "/missing/uv"
	in := DownloadRequest{Framework: "sglang", Tag: "0.7.2"}
	if _, err := d.StartFor(t.Context(), in); err == nil || err.Error() != "本机未检测到 uv，暂不支持在线安装 Python 推理框架，请先安装 uv" {
		t.Fatal(err)
	}
	d.UVPath = d.PythonPath
	in.IndexPreset = "custom"
	in.CustomIndexURL = "https://example.org/simple"
	if _, err := d.StartFor(t.Context(), in); err == nil {
		t.Fatal("未确认索引风险")
	}
	in.ConfirmCustomIndex = true
	for _, bad := range []string{"http://example.org", "https://token@example.org", "https://u:pass@example.org", "https://example.org/?token=secret", "https://example.org?", "https://example.org/#", "https://example.org:444/", "https://localhost.", "https://127.1", "https://127.0.0.2", "https://[::1]", "https://[fc00::1]", "https://[fe80::1]", "https://[::ffff:10.0.0.1]", "https://169.254.0.1", "https://172.17.0.1", "https://192.168.0.1", "https://0.0.0.0", "https://2130706433", "https://0x7f000001"} {
		in.CustomIndexURL = bad
		_, err := d.StartFor(t.Context(), in)
		if err == nil || err.Error() != "自定义索引地址无效：仅支持不含凭据、查询参数和内网地址的 HTTPS 链接" {
			t.Fatal(bad, err)
		}
	}
	if err := ValidateCustomIndexURL("https://example.org:443/simple"); err != nil {
		t.Fatal(err)
	}
	if len(d.Jobs()) != 0 {
		t.Fatal(d.Jobs())
	}
}

func uvDownloader(t *testing.T, body string) *Downloader {
	t.Helper()
	d := pythonDownloader(t, func(w http.ResponseWriter, r *http.Request) {
		pkg := strings.ReplaceAll(filepath.Base(r.URL.Path), "-", "_")
		fmt.Fprintf(w, `{"files":[{"filename":"%s-0.7.2-py3-none-any.whl"}]}`, pkg)
	})
	d.UVPath = canonicalTemp(t) + "/uv"
	script := `#!/bin/sh
set -eu
log='` + d.UVPath + `.log'
printf '%s\n' "$*" >> "$log"
if [ "$1" = venv ]; then
  mkdir -p "$6/bin"
  touch "$6/pyvenv.cfg"
  echo "$6" > "$log.root"
  exit 0
fi
root=$(cat "$log.root")
env >> "$log"
` + body
	if err := os.WriteFile(d.UVPath, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	return d
}

func waitDownload(t *testing.T, d *Downloader, id string) DownloadJob {
	t.Helper()
	for deadline := time.Now().Add(6 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		for _, j := range d.Jobs() {
			if j.ID == id && j.FinishedAt != 0 {
				return j
			}
		}
	}
	t.Fatal("等待安装超时", d.Jobs())
	return DownloadJob{}
}

const ktInstall = `cat > "$root/bin/python" <<'PY'
#!/bin/sh
echo '{"sglang-kt":"0.7.2","kt-kernel":"0.7.2"}'
PY
cat > "$root/bin/sglang" <<'SG'
#!/bin/sh
echo '  --kt-method METHOD  method'
echo '  --kt-weight-path PATH  weights'
SG
chmod +x "$root/bin/sglang" "$root/bin/python"
`

func TestDownloadUVInstallation(t *testing.T) {
	for _, k := range []string{"UV_INDEX_URL", "PIP_INDEX_URL", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy"} {
		t.Setenv(k, "not-inherited")
	}
	for _, preset := range []string{"official", "tuna", "custom", "broken"} {
		t.Run(preset, func(t *testing.T) {
			body := ktInstall
			in := DownloadRequest{Framework: "ktransformers", Version: "0.7.2", IndexPreset: preset}
			if preset == "broken" {
				body = strings.Replace(body, "--kt-method", "--other", 1)
				in.IndexPreset = "official"
			}
			if preset == "custom" {
				in.CustomIndexURL = "https://index.example.org/private-path"
				in.ConfirmCustomIndex = true
			}
			d := uvDownloader(t, body)
			ctx := t.Context()
			job, err := d.StartFor(ctx, in)
			if err != nil {
				t.Fatal(err)
			}
			job = waitDownload(t, d, job.ID)
			if preset == "broken" {
				if _, err := os.Stat(job.TargetDir); !os.IsNotExist(err) || job.State != "failed" {
					t.Fatal(job, err)
				}
				return
			}
			root := job.TargetDir + "/venv"
			cache := d.Dirs.Paths.FrameworksDir + "/.uv-cache"
			v, err := d.Registry.Get(ctx, job.FrameworkVersionID)
			if job.State != "completed" || err != nil || v.InstallRoot != root || v.Components["kt-kernel"] != "0.7.2" || v.Components["sglang-kt"] != "0.7.2" || v.Source["index_preset"] != preset || strings.Contains(fmt.Sprint(v.Source, job), "private-path") {
				t.Fatal(job, v, err)
			}
			data, err := os.ReadFile(d.UVPath + ".log")
			if err != nil {
				t.Fatal(err)
			}
			log := string(data)
			index := map[string]string{"official": "https://pypi.org/simple --extra-index-url https://download.pytorch.org/whl/cu128", "tuna": "https://pypi.tuna.tsinghua.edu.cn/simple", "custom": in.CustomIndexURL}[preset]
			for _, want := range []string{"venv --no-config --no-python-downloads --python " + d.PythonPath + " " + root, "pip install --no-config --no-python-downloads --index-strategy first-index --only-binary :all: --python " + root + "/bin/python --default-index " + index + " sglang-kt==0.7.2 kt-kernel==0.7.2", "HOME=" + cache + "/", "UV_CACHE_DIR=" + cache, "TMPDIR=" + cache + "/tmp"} {
				if !strings.Contains(log, want) || strings.Contains(log, "not-inherited") || strings.Contains(log, ".staging") {
					t.Fatal(want, log)
				}
			}
			for _, p := range []string{cache, cache + "/tmp"} {
				if st, e := os.Stat(p); e != nil || st.Mode().Perm() != 0700 {
					t.Fatal(p, e)
				}
			}
			if _, err := os.Stat(job.TargetDir + "/.llmmon-installing-" + job.ID); !os.IsNotExist(err) {
				t.Fatal(err)
			}
			var state string
			if err := d.Dirs.Store.DB().QueryRow(`SELECT state FROM framework_download_jobs WHERE id=?`, job.ID).Scan(&state); err != nil || state != "completed" {
				t.Fatal(state, err)
			}
		})
	}
}

func TestDownloadUVCancelWaitsAndRetriesCleanup(t *testing.T) {
	d := uvDownloader(t, `sleep 60 &
echo $! > "$log.child"
wait
`)
	ctx := t.Context()
	j, err := d.StartFor(ctx, DownloadRequest{Framework: "vllm", Tag: "0.7.2"})
	if err != nil {
		t.Fatal(err)
	}
	waitFile(t, d.UVPath+".log.child")
	pidFile, err := os.ReadFile(d.UVPath + ".log.child")
	if err != nil {
		t.Fatal(err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(pidFile)))
	if err != nil {
		t.Fatal(err)
	}
	var state, marker string
	if err := d.Dirs.Store.DB().QueryRow(`SELECT state,stage_marker FROM framework_download_jobs WHERE id=?`, j.ID).Scan(&state, &marker); err != nil || marker != ".llmmon-installing-"+j.ID || state != "installing" {
		t.Fatal(state, marker, err)
	}
	if _, err := os.Stat(filepath.Join(j.TargetDir, marker)); err != nil {
		t.Fatal(err)
	}
	base := filepath.Dir(j.TargetDir)
	if err = os.Chmod(base, 0500); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(base, 0700)
	j, err = d.Cancel(ctx, j.ID)
	if err != nil || j.State != "cancelled" || !j.CleanupPending {
		t.Fatal(j, err)
	}
	if err := syscall.Kill(pid, 0); err != syscall.ESRCH {
		t.Fatal("取消返回时子进程仍然存在", pid, err)
	}
	if err = os.Chmod(base, 0700); err != nil {
		t.Fatal(err)
	}
	if err = d.RecoverOnStart(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(j.TargetDir); !os.IsNotExist(err) || d.Jobs()[0].CleanupPending || d.Jobs()[0].State != "cancelled" {
		t.Fatal(err, d.Jobs())
	}
}

func TestDownloadUVCancelAfterWorkerLeaderExits(t *testing.T) {
	d := uvDownloader(t, `cat > "$root/bin/python" <<'PY'
#!/bin/sh
touch "$0.probing"
exec sleep 8
PY
chmod +x "$root/bin/python"
sleep 8 &
echo $! > "$log.child"
exit 0
`)
	ctx := t.Context()
	j, err := d.StartFor(ctx, DownloadRequest{Framework: "sglang", Tag: "0.7.2"})
	if err != nil {
		t.Fatal(err)
	}
	waitFile(t, j.TargetDir+"/venv/bin/python.probing")
	j, err = d.Cancel(ctx, j.ID)
	if err != nil || j.State != "cancelled" {
		t.Fatal(j, err)
	}
	if _, err := os.Stat(j.TargetDir); !os.IsNotExist(err) {
		t.Fatal(err)
	}
}

func TestDownloadUVTimeout(t *testing.T) {
	d := uvDownloader(t, `sleep 30`)
	d.installTimeout = 500 * time.Millisecond
	j, err := d.StartFor(t.Context(), DownloadRequest{Framework: "sglang", Version: "0.7.2"})
	if err != nil {
		t.Fatal(err)
	}
	j = waitDownload(t, d, j.ID)
	if _, err := os.Stat(j.TargetDir); !os.IsNotExist(err) || j.State != "failed" || !strings.Contains(j.Error, "超时") {
		t.Fatal(j, err)
	}
}

func TestDownloadUVCommitFailureRollsBackRegistration(t *testing.T) {
	d := uvDownloader(t, ktInstall)
	ctx := t.Context()
	if err := d.Dirs.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`CREATE TRIGGER fail_publish BEFORE UPDATE OF state ON framework_download_jobs WHEN NEW.state='completed' BEGIN SELECT RAISE(ABORT,'interrupted'); END`)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	j, err := d.StartFor(ctx, DownloadRequest{Framework: "ktransformers", Version: "0.7.2"})
	if err != nil {
		t.Fatal(err)
	}
	j = waitDownload(t, d, j.ID)
	versions, err := d.Registry.List(ctx)
	if err != nil || len(versions) != 0 || j.State != "failed" || j.FrameworkVersionID != "" || j.CleanupPending {
		t.Fatal(j, versions, err)
	}
	if _, err := os.Stat(j.TargetDir); !os.IsNotExist(err) {
		t.Fatal(err)
	}
}

func TestDownloadUVReapsChildOnNormalExit(t *testing.T) {
	d := uvDownloader(t, ktInstall+`sleep 30 &
echo $! > "$log.child"
exit 0
`)
	job, err := d.StartFor(t.Context(), DownloadRequest{Framework: FrameworkKTransformers, Tag: "0.7.2"})
	if err != nil {
		t.Fatal(err)
	}
	job = waitDownload(t, d, job.ID)
	data, err := os.ReadFile(d.UVPath + ".log.child")
	if err != nil {
		t.Fatal(err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil || job.State != "completed" || syscall.Kill(pid, 0) != syscall.ESRCH {
		t.Fatal(job, pid, err)
	}
}

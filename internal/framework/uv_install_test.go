package framework

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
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
printf 'PWD=%s\nHOME=%s\n' "$PWD" "$HOME" >> "$log"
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

const ktHelp = `echo '  --kt-method METHOD  method'
echo '  --kt-weight-path PATH  weights'
`

const ktInstall = `cat > "$root/bin/python" <<'PY'
#!/bin/sh
if [ "$1" != -I ]; then exec /bin/sh "$@"; fi
if [ "$2" = -c ]; then echo '{"sglang-kt":"0.7.2","kt-kernel":"0.7.2"}'; exit 0; fi
test "$*" = "-I -m sglang.launch_server --help" || exit 2
` + ktHelp + `PY
cat > "$root/bin/sglang" <<'SG'
#!/bin/sh
touch "$0.called"
` + ktHelp + `exit 1
SG
chmod +x "$root/bin/sglang" "$root/bin/python"
`

func TestUVProgress(t *testing.T) {
	const both = "Downloading lxml (5.0MiB)\nDownloading torch (858.1MiB)\n"
	const partial = both + " Downloaded lxml\n"
	resolve := InstallProgress{Stage: "resolve"}
	downloading := InstallProgress{Stage: "download", Done: 1, Left: 1, LeftBytes: 899_783_066}
	for _, tc := range []struct {
		name, stderr string
		want         InstallProgress
	}{
		{"空文件", "", resolve},
		{"只有解析结果", "Resolved 178 packages in 9.90s\n", resolve},
		{"部分下完", partial, downloading},
		{"重复下载", partial + both, downloading},
		{"全部下完", partial + " Downloaded torch\n", InstallProgress{Stage: "download", Done: 2}},
		{"开始安装", partial + "Prepared 178 packages in 12.3s\n", InstallProgress{Stage: "install"}},
		{"混合单位", "Downloading a (1.0GiB)\nDownloading b (51MiB)\nDownloading c (512KiB)\n", InstallProgress{Stage: "download", Left: 3, LeftBytes: 1<<30 + 51<<20 + 512<<10}},
		{"不足 1 MiB", "Downloading a (512KiB)\n", InstallProgress{Stage: "download", Left: 1, LeftBytes: 512 << 10}},
		{"刚满 1 GiB", "Downloading a (1024MiB)\n", InstallProgress{Stage: "download", Left: 1, LeftBytes: 1 << 30}},
		{"忽略未知行", partial + "Downloading bad (2.0MB)\n Downloaded unknown\n", downloading},
		{"末行未写完", partial + " Downloaded torch", downloading},
		{"安装行未写完", partial + "Prepared 178 packages in 12", downloading},
	} {
		t.Run(tc.name, func(t *testing.T) {
			file, err := os.CreateTemp(t.TempDir(), "stderr-")
			if err != nil {
				t.Fatal(err)
			}
			defer file.Close()
			if _, err := file.WriteString(tc.stderr); err != nil {
				t.Fatal(err)
			}
			if got, _ := uvProgress(file); got != tc.want {
				t.Fatalf("得到 %+v，期望 %+v", got, tc.want)
			}
		})
	}
}

func TestUVQuickDownloadSkipsInstall(t *testing.T) {
	d := uvDownloader(t, `echo 'Resolved 178 packages in 9.90s' >&2
: > "$log.resolved"
while [ -f "$log.resolved" ]; do sleep 0.001; done
echo 'Downloading lxml (5.0MiB)' >&2
`+ktInstall)
	d.progressInterval, d.installTimeout = 25*time.Millisecond, 6*time.Second
	j := DownloadJob{ID: "test", Framework: FrameworkKTransformers, Tag: "0.7.2", TargetDir: canonicalTemp(t) + "/ktransformers-0.7.2-test"}
	j.StageMarker = j.marker()
	var stages []string
	update := func(_, _ string) error {
		stages = append(stages, j.Progress.Stage)
		// 让轮询先读到单独的 Resolved，再放行下载。
		_ = os.Remove(d.UVPath + ".log.resolved")
		return nil
	}
	err := d.installUV(t.Context(), &j, update, d.UVPath, d.PythonPath, "", "official")
	if err != nil || !slices.Equal(slices.Compact(stages), []string{"venv", "resolve", "download"}) {
		t.Fatal(stages, err)
	}
}

func TestDownloadUVProgress(t *testing.T) {
	d := uvDownloader(t, `pause() { while [ ! -f "$log.$1" ]; do sleep 0.01; done; }
pause resolve
echo 'Resolved 178 packages in 9.90s' >&2
pause download
printf 'Downloading lxml (5.0MiB)\nDownloading torch (858.1MiB)\n Downloaded lxml\n' >&2
pause finish
echo ' Downloaded torch' >&2
pause install
echo 'Prepared 178 packages in 12.3s' >&2
pause continue
`+ktInstall)
	defer d.Close()
	d.progressInterval = 10 * time.Millisecond
	ctx := t.Context()
	j, err := d.StartFor(ctx, DownloadRequest{Framework: FrameworkKTransformers, Version: "0.7.2"})
	if err != nil {
		t.Fatal(err)
	}
	waitAndContinue := func(want InstallProgress, detail, next string) int64 {
		t.Helper()
		want.LimitMinutes = 120
		for deadline := time.Now().Add(6 * time.Second); ; time.Sleep(5 * time.Millisecond) {
			got := d.Jobs()[0]
			if got.State == "installing" && got.StageDetail == detail && got.Progress == want {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("等待 %s %+v 超时，任务为 %+v", detail, want, got)
			}
		}
		var stored string
		var updated int64
		if err := d.Dirs.Store.DB().QueryRow(`SELECT stage_detail,updated_at FROM framework_download_jobs WHERE id=?`, j.ID).Scan(&stored, &updated); err != nil || stored != detail {
			t.Fatal(stored, err)
		}
		if err := os.WriteFile(d.UVPath+".log."+next, nil, 0600); err != nil {
			t.Fatal(err)
		}
		return updated
	}
	waitAndContinue(InstallProgress{Stage: "resolve"}, "正在解析依赖", "resolve")
	waitAndContinue(InstallProgress{Stage: "install"}, "正在安装到虚拟环境", "download")
	before := waitAndContinue(InstallProgress{Stage: "download", Done: 1, Left: 1, LeftBytes: 899_783_066}, "正在下载", "finish")
	after := waitAndContinue(InstallProgress{Stage: "download", Done: 2}, "正在下载", "install")
	if after != before {
		t.Fatal("只有进度数字变化时不应写库", before, after)
	}
	waitAndContinue(InstallProgress{Stage: "install"}, "正在安装到虚拟环境", "continue")
	j = waitDownload(t, d, j.ID)
	v, err := d.Registry.Get(ctx, j.FrameworkVersionID)
	if j.State != "completed" || err != nil || v.InstallRoot != j.TargetDir+"/venv" {
		t.Fatal(j, v, err)
	}
	data, err := json.Marshal(j)
	if err != nil || j.Progress != (InstallProgress{}) || strings.Contains(string(data), `"progress":`) {
		t.Fatal(string(data), err)
	}
}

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
				if _, err := os.Stat(job.TargetDir); !os.IsNotExist(err) || job.State != "failed" || job.Error != "安装后的框架版本探测失败：KTransformers 帮助缺少 --kt-method" {
					t.Fatal(job, err)
				}
				return
			}
			root := job.TargetDir + "/venv"
			cache := d.Dirs.Paths.FrameworksDir + "/.uv-cache"
			homeBase := d.Dirs.Paths.FrameworksDir + "/.uv-home"
			v, err := d.Registry.Get(ctx, job.FrameworkVersionID)
			if job.State != "completed" || err != nil || v.InstallRoot != root || v.Components["kt-kernel"] != "0.7.2" || v.Components["sglang-kt"] != "0.7.2" || v.Source["index_preset"] != preset || strings.Contains(fmt.Sprint(v.Source, job), "private-path") {
				t.Fatal(job, v, err)
			}
			if _, err := os.Stat(root + "/bin/sglang.called"); !os.IsNotExist(err) || v.Source["launch_mode"] != "module" {
				t.Fatal("KTransformers 应直接探测模块入口", v.Source, err)
			}
			data, err := os.ReadFile(d.UVPath + ".log")
			if err != nil {
				t.Fatal(err)
			}
			log := string(data)
			index := map[string]string{"official": "https://pypi.org/simple", "tuna": "https://pypi.tuna.tsinghua.edu.cn/simple", "custom": in.CustomIndexURL}[preset]
			for _, want := range []string{"venv --no-config --no-python-downloads --python " + d.PythonPath + " " + root, "pip install --no-config --no-python-downloads --index-strategy first-index --only-binary :all: --python " + root + "/bin/python --default-index " + index + " sglang-kt==0.7.2 kt-kernel==0.7.2", "UV_CACHE_DIR=" + cache, "TMPDIR=" + cache + "/tmp"} {
				if !strings.Contains(log, want) || strings.Contains(log, "not-inherited") || strings.Contains(log, ".staging") {
					t.Fatal(want, log)
				}
			}
			if strings.Contains(log, "--extra-index-url") {
				t.Fatal(log)
			}
			for _, key := range []string{"PWD=", "HOME="} {
				for _, line := range strings.Split(log, "\n") {
					if strings.HasPrefix(line, key) {
						path := strings.TrimPrefix(line, key)
						if !strings.HasPrefix(path, homeBase+"/home-") || strings.HasPrefix(path, cache) {
							t.Fatal(line, log)
						}
					}
				}
			}
			for _, p := range []string{cache, cache + "/tmp", homeBase} {
				if st, e := os.Stat(p); e != nil || st.Mode().Perm() != 0700 {
					t.Fatal(p, e)
				}
			}
			if entries, e := os.ReadDir(homeBase); e != nil || len(entries) != 0 {
				t.Fatal(entries, e)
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

func TestDownloadUVProbeFailure(t *testing.T) {
	const prefix = "安装后的框架版本探测失败：KTransformers 没能列出启动参数：exit status 1"
	const cause = "ModuleNotFoundError: No module named 'remote_pdb'"
	for _, tc := range []struct{ script, want string }{
		{strings.Repeat(ktHelp, 100) + `echo "` + cause + `" >&2; echo '  ' >&2`, prefix + "，" + cause},
		{"echo " + strings.Repeat("错", 601), prefix + "，" + strings.Repeat("错", 600)},
		{"", prefix},
	} {
		d := uvDownloader(t, strings.Replace(ktInstall, ktHelp, tc.script+"\nexit 1\n", 1))
		j, err := d.StartFor(t.Context(), DownloadRequest{Framework: FrameworkKTransformers, Version: "0.7.2"})
		if err != nil {
			t.Fatal(err)
		}
		j = waitDownload(t, d, j.ID)
		if j.State != "failed" || j.Error != tc.want {
			t.Fatal(j.Error)
		}
	}
}

// macOS 上已退出但尚未回收的进程仍查得到，只剩这类进程的进程组会返回 EPERM。
func processAlive(pid int) bool {
	err := syscall.Kill(pid, 0)
	if err == syscall.ESRCH {
		return false
	}
	if pid < 0 {
		return err != syscall.EPERM
	}
	cmd := exec.Command("ps", "-o", "stat=", "-p", strconv.Itoa(pid))
	out, _ := cmd.Output()
	if cmd.ProcessState == nil {
		return true
	}
	stat := strings.TrimSpace(string(out))
	return stat != "" && !strings.HasPrefix(stat, "Z")
}

func TestDownloadUVCancelWaitsAndRetriesCleanup(t *testing.T) {
	d := uvDownloader(t, `echo 'error: do not show after cancellation' >&2
echo $$ > "$log.leader.tmp" && mv "$log.leader.tmp" "$log.leader"
sleep 60 &
echo $! > "$log.child.tmp" && mv "$log.child.tmp" "$log.child"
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
	group, err := syscall.Getpgid(pid)
	if err != nil || group == syscall.Getpgrp() {
		t.Fatal("uv 未使用独立进程组", group, err)
	}
	leader, err := os.ReadFile(d.UVPath + ".log.leader")
	if err != nil || strings.TrimSpace(string(leader)) != strconv.Itoa(group) {
		t.Fatal("uv 不是进程组组长", group, string(leader), err)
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
	if err != nil || j.State != "cancelled" || !j.CleanupPending || strings.Contains(j.Error, "do not show") {
		t.Fatal(j, err)
	}
	if processAlive(pid) {
		t.Fatal("取消返回时子进程仍然存在", pid)
	}
	if processAlive(-group) {
		t.Fatal("取消后 uv 进程组仍存在", group)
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
echo 'Prepared 1 package in 20ms' >&2
exit 0
`)
	d.progressInterval = time.Hour
	ctx := t.Context()
	j, err := d.StartFor(ctx, DownloadRequest{Framework: "sglang", Tag: "0.7.2"})
	if err != nil {
		t.Fatal(err)
	}
	waitFile(t, j.TargetDir+"/venv/bin/python.probing")
	if got := d.Jobs()[0]; got.State != "registering" || got.StageDetail != "正在探测并登记框架版本" || got.Progress != (InstallProgress{Stage: "install", LimitMinutes: 120}) {
		t.Fatal(got)
	}
	j, err = d.Cancel(ctx, j.ID)
	if err != nil || j.State != "cancelled" || j.Progress != (InstallProgress{}) {
		t.Fatal(j, err)
	}
	if _, err := os.Stat(j.TargetDir); !os.IsNotExist(err) {
		t.Fatal(err)
	}
}

func TestDownloadUVTimeout(t *testing.T) {
	d := uvDownloader(t, `echo 'error: do not show after timeout' >&2
sleep 30`)
	d.installTimeout = 500 * time.Millisecond
	j, err := d.StartFor(t.Context(), DownloadRequest{Framework: "sglang", Version: "0.7.2"})
	if err != nil {
		t.Fatal(err)
	}
	j = waitDownload(t, d, j.ID)
	if _, err := os.Stat(j.TargetDir); !os.IsNotExist(err) || j.State != "failed" || j.Progress != (InstallProgress{}) || !strings.Contains(j.Error, "超时") || strings.Contains(j.Error, "do not show") {
		t.Fatal(j, err)
	}
}

func TestDownloadUVFailureShowsBoundedStderr(t *testing.T) {
	body := fmt.Sprintf("printf 'warning: ignored\\nerror: first message\\nerror: latest %s\\nhint: ignored hint\\nignored after hint\\n' >&2\nexit 2\n", strings.Repeat("汉", 700))
	d := uvDownloader(t, body)
	j, err := d.StartFor(t.Context(), DownloadRequest{Framework: FrameworkSGLang, Tag: "0.7.2"})
	if err != nil {
		t.Fatal(err)
	}
	j = waitDownload(t, d, j.ID)
	message, ok := strings.CutPrefix(j.Error, "uv pip 执行失败：exit status 2，")
	if j.State != "failed" || !ok || len([]rune(message)) != 600 || !strings.HasSuffix(message, "汉") || !strings.HasPrefix(message, "error: latest ") || strings.Contains(j.Error, "first message") || strings.Contains(j.Error, "hint:") || strings.Contains(j.Error, "ignored after hint") {
		t.Fatal(j)
	}
}

func TestDownloadUVFailureEmptyStderrKeepsExitStatus(t *testing.T) {
	d := uvDownloader(t, "exit 2\n")
	j, err := d.StartFor(t.Context(), DownloadRequest{Framework: FrameworkSGLang, Tag: "0.7.2"})
	if err != nil {
		t.Fatal(err)
	}
	j = waitDownload(t, d, j.ID)
	if j.State != "failed" || j.Error != "uv pip 执行失败：exit status 2" {
		t.Fatal(j)
	}
}

func TestDownloadUVFailureScrubsCustomIndexFromJobAndDatabase(t *testing.T) {
	index := "https://index.example.org/private-path/simple"
	stderrURL := "https://index.example.org/credential-path"
	d := uvDownloader(t, "printf 'error: failed at `"+index+"?token=private#fragment` for url ("+stderrURL+")\\n  cause: https://user:pass@index.example.org/private-path.\\n' >&2\nexit 2\n")
	j, err := d.StartFor(t.Context(), DownloadRequest{
		Framework: FrameworkSGLang, Tag: "0.7.2", IndexPreset: "custom", CustomIndexURL: index, ConfirmCustomIndex: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	j = waitDownload(t, d, j.ID)
	var stored, payload string
	if err := d.Dirs.Store.DB().QueryRow(`SELECT error,payload_json FROM framework_download_jobs WHERE id=?`, j.ID).Scan(&stored, &payload); err != nil {
		t.Fatal(err)
	}
	if want := "uv pip 执行失败：exit status 2，error: failed at `https://index.example.org` for url (https://index.example.org) cause: https://index.example.org."; j.Error != want {
		t.Fatal(j.Error)
	}
	for _, value := range []string{j.Error, stored, payload} {
		if !strings.Contains(value, "https://index.example.org") || strings.Contains(value, "private-path") || strings.Contains(value, "token=private") || strings.Contains(value, "#fragment") || strings.Contains(value, "user:pass") || strings.Contains(value, "credential-path") {
			t.Fatal(value)
		}
	}
}

func TestDownloadUVFailureWithChildHoldingStderrFinishes(t *testing.T) {
	d := uvDownloader(t, `sleep 30 &
echo $! > "$log.child"
echo 'error: failed while child held stderr' >&2
exit 2
`)
	j, err := d.StartFor(t.Context(), DownloadRequest{Framework: FrameworkSGLang, Tag: "0.7.2"})
	if err != nil {
		t.Fatal(err)
	}
	waitFile(t, d.UVPath+".log.child")
	j = waitDownload(t, d, j.ID)
	data, err := os.ReadFile(d.UVPath + ".log.child")
	if err != nil {
		t.Fatal(err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil || j.State != "failed" || !strings.Contains(j.Error, "error: failed while child held stderr") || processAlive(pid) {
		t.Fatal(j, pid, err)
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
	d := uvDownloader(t, ktInstall+`echo $$ > "$log.leader"
sleep 30 &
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
	if err != nil || job.State != "completed" || processAlive(pid) {
		t.Fatal(job, pid, err)
	}
	data, err = os.ReadFile(d.UVPath + ".log.leader")
	if err != nil {
		t.Fatal(err)
	}
	group, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil || processAlive(-group) {
		t.Fatal("正常退出后 uv 进程组仍存在", group, err)
	}
}

func TestUVExitDoesNotReapLeader(t *testing.T) {
	cmd := exec.Command("/bin/sh", "-c", "exit 23")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	err := waitUVExit(cmd.Process.Pid)
	if waitErr := cmd.Wait(); err != nil || waitErr == nil || cmd.ProcessState.ExitCode() != 23 {
		t.Fatal("等待退出通知时提前回收了组长", err, waitErr, cmd.ProcessState)
	}
}

func TestUVCancelKillsGroupAgainBeforeWait(t *testing.T) {
	cmd := exec.Command("/bin/sleep", "10")
	cmd.SysProcAttr = uvProcAttr()
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	pid := cmd.Process.Pid
	calls := 0
	err := waitUVGroup(ctx, pid, func() {
		calls++
		_ = syscall.Kill(-pid, syscall.SIGKILL)
	})
	if waitErr := cmd.Wait(); err != nil || calls != 2 || waitErr == nil || cmd.ProcessState == nil {
		t.Fatal("取消后未在回收组长前补发整组终止信号", calls, err, waitErr)
	}
}

func TestRecoverReadyVenv(t *testing.T) {
	for _, mode := range []string{"ready", "v2", "v2-changed", "wrong-entry", "changed"} {
		t.Run(mode, func(t *testing.T) {
			d := testDownloader(t)
			ctx := t.Context()
			must := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			id, packages := FrameworkSGLang, `{"sglang":"0.7.2"}`
			if strings.HasPrefix(mode, "v2") {
				id, packages = FrameworkKTransformers, `{"sglang-kt":"0.7.2","kt-kernel":"0.7.2"}`
			}
			j := DownloadJob{ID: "mine", Framework: id, Tag: "0.7.2", State: "registering", TargetDir: d.Dirs.Paths.FrameworksDir + "/" + id + "-0.7.2-mine"}
			j.StageMarker = j.marker()
			root, marker := j.TargetDir+"/venv", j.TargetDir+"/"+j.StageMarker
			must(os.MkdirAll(root+"/bin", 0700))
			must(os.WriteFile(root+"/pyvenv.cfg", nil, 0600))
			must(os.WriteFile(root+"/bin/python", []byte(`#!/bin/sh
if [ "$1" != -I ]; then exec /bin/sh "$@"; fi
if [ "$2" = -c ]; then echo '`+packages+`'; exit; fi
`+ktHelp), 0700))
			must(os.WriteFile(root+"/bin/sglang", []byte("#!/bin/sh\necho '  --model-path MODEL   model'\n"), 0700))
			v, err := d.Registry.RegisterVersion(ctx, RegisterRequest{Framework: j.Framework, InstallRoot: root})
			must(err)
			if strings.HasPrefix(mode, "v2") {
				old, _, err := versionDigests(v, DigestOptions{}, 2)
				must(err)
				if old == v.BinaryDigest {
					t.Fatal("第 3 版没有记录模块入口缺失")
				}
				must(d.Dirs.Store.Write(ctx, func(tx *sql.Tx) error {
					_, err := tx.Exec(`UPDATE framework_version_meta SET digest_version=2;
 UPDATE framework_versions SET binary_digest=?`, old)
					return err
				}))
			}
			must(os.WriteFile(marker, nil, 0600))
			must(d.persist(ctx, j))
			switch mode {
			case "wrong-entry":
				must(d.Dirs.Store.Write(ctx, func(tx *sql.Tx) error {
					_, err := tx.Exec(`UPDATE framework_versions SET binary_path='/other' WHERE id=?`, v.ID)
					return err
				}))
			case "changed", "v2-changed":
				must(os.WriteFile(root+"/pyvenv.cfg", []byte("changed"), 0600))
			}
			for range 2 {
				must(d.RecoverOnStart(ctx))
				got := d.Jobs()[0]
				_, err := os.Stat(v.BinaryPath)
				must(err)
				_, err = os.Stat(marker)
				if mode == "ready" || mode == "v2" {
					if got.State != "completed" || got.FrameworkVersionID != v.ID || got.CleanupPending || !os.IsNotExist(err) {
						t.Fatal(got, err)
					}
					upgraded, err := d.Registry.Get(ctx, v.ID)
					if err != nil || upgraded.DigestVersion != 3 || upgraded.BinaryDigest != v.BinaryDigest {
						t.Fatal(upgraded, err)
					}
					_, err = d.Registry.RefreshIfChanged(ctx, v.ID)
					must(err)
				} else if err != nil || got.State != "failed" || !got.CleanupPending || !strings.Contains(got.StageDetail, "需人工核对") {
					t.Fatal(got, err)
				}
			}
		})
	}
}

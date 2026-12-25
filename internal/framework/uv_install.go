package framework

import (
	"cmp"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"math"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"
)

type DownloadRequest struct {
	Framework          string `json:"framework"`
	Tag                string `json:"tag"`
	AssetID            *int64 `json:"asset_id"`
	Version            string `json:"version"`
	IndexPreset        string `json:"index_preset"`
	CustomIndexURL     string `json:"custom_index_url"`
	ConfirmCustomIndex bool   `json:"confirm_custom_index"`
}

func (d *Downloader) StartFor(ctx context.Context, in DownloadRequest) (DownloadJob, error) {
	if in.Framework == FrameworkStrata {
		if (in.Tag == "") == (in.Version == "") || in.CustomIndexURL != "" || in.IndexPreset != "" || in.ConfirmCustomIndex {
			return DownloadJob{}, errors.New("请指定 Strata 的 Release，不要填写 Python 包源")
		}
		return d.startGitHub(ctx, FrameworkStrata, cmp.Or(in.Tag, in.Version), in.AssetID)
	}
	if in.Framework == "" || in.Framework == FrameworkLlamaCpp {
		if in.AssetID == nil || *in.AssetID <= 0 || in.Tag == "" || in.Version != "" || in.IndexPreset != "" || in.CustomIndexURL != "" || in.ConfirmCustomIndex {
			return DownloadJob{}, errors.New("下载 llama.cpp 只接受 tag 和 asset_id")
		}
		return d.Start(ctx, in.Tag, *in.AssetID)
	}
	if _, ok := LookupAdapter(in.Framework); !ok || in.AssetID != nil || (in.Tag == "") == (in.Version == "") {
		return DownloadJob{}, errors.New("推理框架或版本参数无效")
	}
	index, summary, err := in.index()
	if err != nil {
		return DownloadJob{}, err
	}
	uv, err := exec.LookPath(cmp.Or(d.UVPath, "uv"))
	if err != nil || !filepath.IsAbs(uv) {
		return DownloadJob{}, errors.New("本机未检测到 uv，暂不支持在线安装 Python 推理框架，请先安装 uv")
	}
	python, version := detectPython(ctx, d.PythonPath)
	if python == "" {
		return DownloadJob{}, errors.New("本机未检测到 Python 3.11 或 3.12")
	}
	list, err := d.pythonReleases(ctx, in.Framework, version, false)
	if err != nil {
		return DownloadJob{}, err
	}
	tag := cmp.Or(in.Version, in.Tag)
	for _, release := range list.Releases {
		if release.Tag != tag {
			continue
		}
		if !release.Installable {
			return DownloadJob{}, errors.New(release.UnavailableReason)
		}
		info, err := d.Dirs.Get(ctx)
		if err != nil {
			return DownloadJob{}, err
		}
		base, err := d.Dirs.prepare(info.Dir)
		if err != nil {
			return DownloadJob{}, err
		}
		j := DownloadJob{ID: rand.Text(), Framework: in.Framework, Tag: tag, SourceSummary: summary}
		j.TargetDir = filepath.Join(base, j.Framework+"-"+tag+"-"+j.ID)
		return d.submit(ctx, j, func(ctx context.Context, j *DownloadJob, update jobUpdate) error {
			return d.installUV(ctx, j, update, uv, python, index, cmp.Or(in.IndexPreset, "official"))
		})
	}
	return DownloadJob{}, errors.New("未找到可安装的框架版本")
}

var indexHost = regexp.MustCompile(`(?i)^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*$`)

func ValidateCustomIndexURL(raw string) error {
	invalid := errors.New("自定义索引地址无效：仅支持不含凭据、查询参数和内网地址的 HTTPS 链接")
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil ||
		strings.ContainsAny(raw, "?#\\") || strings.HasSuffix(u.Host, ":") || u.Port() != "" && u.Port() != "443" {
		return invalid
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if ip, err := netip.ParseAddr(host); err == nil {
		if ip.Zone() != "" || publicAddress("tcp", netip.AddrPortFrom(ip, 443).String(), nil) != nil {
			return invalid
		}
	} else if !indexHost.MatchString(host) || strings.HasSuffix(host, ".localhost") {
		return invalid
	}
	return nil
}

func (in DownloadRequest) index() (string, string, error) {
	if in.IndexPreset == "custom" {
		if err := ValidateCustomIndexURL(in.CustomIndexURL); err != nil {
			return "", "", err
		}
		if !in.ConfirmCustomIndex {
			return "", "", errors.New("使用自定义索引前请确认包源风险")
		}
		u, _ := url.Parse(in.CustomIndexURL)
		return in.CustomIndexURL, "https://" + u.Host, nil
	}
	for _, preset := range indexPresets {
		if cmp.Or(in.IndexPreset, "official") == preset.ID && in.CustomIndexURL == "" && !in.ConfirmCustomIndex {
			return preset.URL, preset.ID, nil
		}
	}
	return "", "", errors.New("包索引预设或自定义索引参数无效")
}

func runProcessGroup(ctx context.Context, cmd *exec.Cmd) error {
	done := make(chan error, 1)
	go func() {
		// Linux 的 Pdeathsig 绑定启动子进程的线程，回收前不能让该线程退出。
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()
		cmd.SysProcAttr = uvProcAttr()
		if err := cmd.Start(); err != nil {
			done <- err
			return
		}
		pid := cmd.Process.Pid
		err := waitUVGroup(ctx, pid, func() { _ = syscall.Kill(-pid, syscall.SIGKILL) })
		done <- errors.Join(err, cmd.Wait())
	}()
	err := <-done
	if cmd.Process == nil {
		return err
	}
	// 回收后只查询进程组是否存在，不再向可能复用的组号发送终止信号。
	deadline := time.Now().Add(5 * time.Second)
	for syscall.Kill(-cmd.Process.Pid, 0) == nil {
		if time.Now().After(deadline) {
			return fmt.Errorf("%s 子进程未能在 5 秒内退出", filepath.Base(cmd.Path))
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err != nil {
		return err
	}
	return ctx.Err()
}

func waitUVGroup(ctx context.Context, pid int, killGroup func()) error {
	killed := make(chan struct{})
	stop := context.AfterFunc(ctx, func() {
		killGroup()
		close(killed)
	})
	err := waitUVExit(pid)
	if !stop() {
		<-killed
	}
	// 取消时可能还有新进程加入。组长退出后、Wait 回收组号前再清理一次。
	if err != syscall.ECHILD {
		killGroup()
	}
	return err
}

var uvResolved = regexp.MustCompile(`(?m)^Resolved \d+ packages? in \d.*\n`)
var uvDownloading = regexp.MustCompile(`(?m)^Downloading ([\w.-]+) \((\d+(?:\.\d+)?)([KMG]iB)\)\n`)
var uvDownloaded = regexp.MustCompile(`(?m)^ Downloaded ([\w.-]+)\n`)
var uvPrepared = regexp.MustCompile(`(?m)^Prepared \d+ packages? in \d.*\n`)

var uvStageDetail = map[string]string{
	"venv":     "正在创建虚拟环境",
	"resolve":  "正在解析依赖",
	"download": "正在下载",
	"install":  "正在安装到虚拟环境",
}

// uv 只列 1 MiB 以上的包，总数会随下载陆续增加。
func uvProgress(file *os.File) (InstallProgress, bool) {
	p := InstallProgress{Stage: "resolve"}
	info, err := file.Stat()
	if err != nil {
		return p, false
	}
	data := make([]byte, info.Size())
	n, _ := file.ReadAt(data, 0)
	text := string(data[:n])
	if uvPrepared.MatchString(text) {
		return InstallProgress{Stage: "install"}, false
	}
	downloaded := make(map[string]bool)
	for _, m := range uvDownloaded.FindAllStringSubmatch(text, -1) {
		downloaded[m[1]] = true
	}
	units := map[string]float64{"KiB": 1 << 10, "MiB": 1 << 20, "GiB": 1 << 30}
	seen := make(map[string]bool)
	for _, m := range uvDownloading.FindAllStringSubmatch(text, -1) {
		size, err := strconv.ParseFloat(m[2], 64)
		if err != nil || seen[m[1]] {
			continue
		}
		seen[m[1]] = true
		p.Stage = "download"
		if downloaded[m[1]] {
			p.Done++
		} else {
			p.Left++
			p.LeftBytes += int64(math.Round(size * units[m[3]]))
		}
	}
	return p, p.Stage == "resolve" && uvResolved.MatchString(text)
}

// 自定义索引的路径可能是私密的，报错里的网址只留协议和主机名。
var uvErrorURL = regexp.MustCompile("(?i)(https?://)(?:[^\\s/?#`\"<>]*@)?([^\\s/?#`\"<>)]+)(?:[^\\s`\"<>]*[^\\s`\"<>).,;:])?")

func StripDownloadURLs(text string) string {
	return uvErrorURL.ReplaceAllString(text, "$1$2")
}

// uvErrorText 从 uv 的 stderr 末尾取最后一段报错，压成一行。
func uvErrorText(file *os.File) string {
	info, err := file.Stat()
	if err != nil {
		return ""
	}
	start := max(0, info.Size()-16<<10)
	data := make([]byte, info.Size()-start)
	n, _ := file.ReadAt(data, start)
	text := "\n" + string(data[:n])
	if i := strings.LastIndex(text, "\nerror:"); i >= 0 {
		text = text[i:]
	}
	text, _, _ = strings.Cut(text, "\nhint:")
	text = StripDownloadURLs(strings.Join(strings.Fields(text), " "))
	runes := []rune(text)
	return string(runes[:min(len(runes), 600)])
}

func (d *Downloader) installUV(ctx context.Context, j *DownloadJob, update jobUpdate, uv, python, index, preset string) (err error) {
	start := time.Now()
	limit := cmp.Or(d.installTimeout, 2*time.Hour)
	ctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	defer func() {
		if err != nil && ctx.Err() == context.DeadlineExceeded {
			err = errors.New("uv 安装或框架版本探测超时")
		}
	}()
	cache := filepath.Join(filepath.Dir(j.TargetDir), ".uv-cache")
	tmp := filepath.Join(cache, "tmp")
	homeBase := filepath.Join(filepath.Dir(cache), ".uv-home")
	for _, path := range []string{cache, tmp, homeBase} {
		if e := os.Mkdir(path, 0700); e != nil && !os.IsExist(e) {
			return e
		}
		if st, e := os.Lstat(path); e != nil || !st.IsDir() {
			return errors.New("uv 缓存路径不是目录")
		}
		if e := os.Chmod(path, 0700); e != nil {
			return e
		}
	}
	// uv 拒绝在自己的缓存目录里运行，这里又是它的工作目录，所以放在外面。
	home, err := os.MkdirTemp(homeBase, "home-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(home)
	if err = os.Mkdir(j.TargetDir, 0700); err != nil {
		return err
	}
	marker := filepath.Join(j.TargetDir, j.StageMarker)
	if err = os.WriteFile(marker, nil, 0600); err != nil {
		os.Remove(j.TargetDir)
		return err
	}
	defer func() {
		if err != nil {
			j.Progress = InstallProgress{}
			j.CleanupPending = d.cleanup(context.Background(), *j) != nil
		}
	}()
	run := func(args ...string) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		cmd := exec.Command(uv, args...)
		cmd.Dir = home
		cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + home, "UV_CACHE_DIR=" + cache, "TMPDIR=" + tmp, "LC_ALL=C"}
		// 用普通文件接收 stderr，避免子进程继承管道后让 Wait 卡住。
		stderr, err := os.CreateTemp(home, "stderr-")
		if err != nil {
			return err
		}
		defer stderr.Close()
		cmd.Stderr = stderr
		var lastDone time.Time
		var resolved bool
		var resolvedIntervals int
		report := func() error {
			p := InstallProgress{Stage: "venv"}
			if args[0] == "pip" {
				p, resolved = uvProgress(stderr)
				// 全部命中缓存时 uv 不写 Prepared，先留三个轮询间隔等下载开始。
				if resolved && resolvedIntervals >= 3 {
					p.Stage = "install"
				}
			}
			now := time.Now()
			if p.Done > j.Progress.Done {
				lastDone = now
			}
			if p.Done > 0 && p.Left > 0 {
				p.IdleMinutes = int(now.Sub(lastDone) / time.Minute)
			}
			p.ElapsedMinutes = int(now.Sub(start) / time.Minute)
			p.LimitMinutes = int(limit / time.Minute)
			j.Progress = p
			return update("installing", uvStageDetail[p.Stage])
		}
		if err := report(); err != nil {
			return err
		}
		done := make(chan error, 1)
		go func() { done <- runProcessGroup(ctx, cmd) }()
		ticker := time.NewTicker(cmp.Or(d.progressInterval, time.Second))
		defer ticker.Stop()
		for {
			select {
			case err = <-done:
			case <-ctx.Done():
				err = <-done
			case <-ticker.C:
				if resolved {
					resolvedIntervals++
				}
				_ = report()
				continue
			}
			break
		}
		if err != nil {
			if text := uvErrorText(stderr); text != "" && ctx.Err() == nil {
				err = fmt.Errorf("%w，%s", err, text)
			}
			return fmt.Errorf("uv %s 执行失败：%w", args[0], err)
		}
		// uv 可能在两次轮询之间输出 Prepared 并退出。
		_ = report()
		return nil
	}
	root := filepath.Join(j.TargetDir, "venv")
	if err = run("venv", "--no-config", "--no-python-downloads", "--python", python, root); err != nil {
		return err
	}
	args := []string{"pip", "install", "--no-config", "--no-python-downloads", "--index-strategy", "first-index",
		"--only-binary", ":all:", "--python", filepath.Join(root, "bin/python"), "--default-index", index}
	for _, pkg := range packageNames(j.Framework) {
		args = append(args, pkg+"=="+j.Tag)
	}
	if err = run(args...); err != nil {
		return err
	}
	if err = update("registering", "正在探测并登记框架版本"); err != nil {
		return err
	}
	// Jobs 仍读取登记时的副本，登记事务则会把 j 作为已完成任务写入数据库。
	j.Progress = InstallProgress{}
	req := RegisterRequest{Framework: j.Framework, InstallRoot: root, Source: map[string]any{"index_preset": preset, "source_summary": j.SourceSummary}}
	if _, err = d.Registry.registerVersion(ctx, req, j); err != nil {
		return err
	}
	j.CleanupPending = os.Remove(marker) != nil
	return nil
}

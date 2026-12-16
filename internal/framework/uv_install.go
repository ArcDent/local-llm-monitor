package framework

import (
	"cmp"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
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

func (d *Downloader) installUV(ctx context.Context, j *DownloadJob, update jobUpdate, uv, python, index, preset string) (err error) {
	ctx, cancel := context.WithTimeout(ctx, cmp.Or(d.installTimeout, time.Hour))
	defer cancel()
	defer func() {
		if err != nil && ctx.Err() == context.DeadlineExceeded {
			err = errors.New("uv 安装或框架版本探测超时")
		}
	}()
	cache := filepath.Join(filepath.Dir(j.TargetDir), ".uv-cache")
	tmp := filepath.Join(cache, "tmp")
	for _, path := range []string{cache, tmp} {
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
	home, err := os.MkdirTemp(cache, "home-")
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
			j.CleanupPending = d.cleanup(context.Background(), *j) != nil
		}
	}()
	run := func(args ...string) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		cmd := exec.Command(uv, args...)
		cmd.Dir = home
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + home, "UV_CACHE_DIR=" + cache, "TMPDIR=" + tmp, "LC_ALL=C"}
		// 保持输出为空，避免子进程继承管道后阻塞 Wait。
		if err := cmd.Start(); err != nil {
			return err
		}
		group := -cmd.Process.Pid
		stop := context.AfterFunc(ctx, func() { _ = syscall.Kill(group, syscall.SIGKILL) })
		defer stop()
		err := cmd.Wait()
		_ = syscall.Kill(group, syscall.SIGKILL)
		deadline := time.Now().Add(5 * time.Second)
		for syscall.Kill(group, 0) == nil {
			if time.Now().After(deadline) {
				return errors.New("uv 子进程未能在 5 秒内退出")
			}
			_ = syscall.Kill(group, syscall.SIGKILL)
			time.Sleep(20 * time.Millisecond)
		}
		if err != nil {
			return fmt.Errorf("uv %s 执行失败：%w", args[0], err)
		}
		return ctx.Err()
	}
	root := filepath.Join(j.TargetDir, "venv")
	if err = update("installing", "正在创建虚拟环境"); err != nil {
		return err
	}
	if err = run("venv", "--no-config", "--no-python-downloads", "--python", python, root); err != nil {
		return err
	}
	args := []string{"pip", "install", "--no-config", "--no-python-downloads", "--index-strategy", "first-index",
		"--only-binary", ":all:", "--python", filepath.Join(root, "bin/python"), "--default-index", index}
	if level := cudaLevel(d.snapshot()); preset == "official" && level != 0 {
		for _, cu := range []int{132, 130, 129, 128, 126, 124, 121, 118} {
			if cu <= level {
				args = append(args, "--extra-index-url", fmt.Sprintf("https://download.pytorch.org/whl/cu%d", cu))
				break
			}
		}
	}
	for _, pkg := range packageNames(j.Framework) {
		args = append(args, pkg+"=="+j.Tag)
	}
	if err = update("installing", "正在安装二进制包"); err != nil {
		return err
	}
	if err = run(args...); err != nil {
		return err
	}
	if err = update("registering", "正在探测并登记框架版本"); err != nil {
		return err
	}
	req := RegisterRequest{Framework: j.Framework, InstallRoot: root, Source: map[string]any{"index_preset": preset, "source_summary": j.SourceSummary}}
	if _, err = d.Registry.registerVersion(ctx, req, j); err != nil {
		return err
	}
	j.CleanupPending = os.Remove(marker) != nil
	return nil
}

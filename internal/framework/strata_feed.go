package framework

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

const strataPlatformReason = "本工具只支持在线安装 Linux x86_64（linux/amd64）版 Strata，本机系统或架构不符"

var strataTag = regexp.MustCompile(`^v?\d+(?:\.\d+)+$`)

type strataPackage struct {
	URL, SHA256, Platform, Version, Backend, Variant, Shape string
	Size                                                    int64
	Archs                                                   []string
	MinDriver                                               struct{ NVIDIA string } `json:"min_driver"`
}

type strataPackages struct {
	Version  string
	Packages []strataPackage
}

type strataFeed struct {
	Control, Engine strataPackages
	Shapes          strataPackages `json:"shape_engines"`
	base            *url.URL
	fetched         time.Time
}

type strataCache struct {
	sync.Mutex
	feedMu   sync.Mutex
	fetched  time.Time
	releases []githubRelease
	feeds    map[string]strataFeed
}

func (d *Downloader) strataFeed(ctx context.Context, tag, raw string) (strataFeed, error) {
	c := &d.strata
	c.feedMu.Lock()
	cached := c.feeds[tag]
	c.feedMu.Unlock()
	if time.Since(cached.fetched) < 5*time.Minute {
		return cached, nil
	}
	if raw == "" {
		// 已登记的版本可能不在最近的 20 个 Release 中。
		raw = "https://github.com/Niko1221/Strata/releases/download/" + tag + "/strata-feed.json"
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	var f strataFeed
	resp, err := d.get(ctx, raw)
	if err != nil {
		return f, err
	}
	defer resp.Body.Close()
	if err := json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&f); err != nil {
		if ctx.Err() != nil {
			return f, ctx.Err()
		}
		return f, errors.New("无法解析 Strata 发布清单，请核对该 Release 的 strata-feed.json")
	}
	// 相对文件名以清单原地址为准，不能用重定向后的临时下载地址。
	f.base, _ = url.Parse(raw)
	f.fetched = time.Now()
	c.feedMu.Lock()
	if c.feeds == nil {
		c.feeds = map[string]strataFeed{}
	}
	c.feeds[tag] = f
	c.feedMu.Unlock()
	return f, nil
}

type strataTarget struct {
	driver, variant string
	caps            []int
	archs           []string
	reason          string
}

func (d *Downloader) strataTarget() strataTarget {
	if cmp.Or(d.HostOS, runtime.GOOS) != "linux" || cmp.Or(d.HostArch, runtime.GOARCH) != "amd64" {
		return strataTarget{reason: strataPlatformReason}
	}
	var t strataTarget
	amd := false
	for _, g := range d.snapshot().GPUs {
		switch strings.ToLower(g.Vendor) {
		case "nvidia":
			if cc, err := strconv.Atoi(strings.ReplaceAll(g.ComputeCap, ".", "")); err == nil {
				t.caps = append(t.caps, cc)
			}
			t.driver = g.DriverVersion
			switch {
			case slices.Compare(versionNumbers(t.driver), []int{580, 65}) >= 0:
				t.variant = "cuda13"
			case slices.Compare(versionNumbers(t.driver), []int{575, 51}) >= 0:
				t.variant = "cuda12"
			default:
				t.reason = "请检查 NVIDIA 驱动并升级到 575.51 或更高版本"
			}
		case "amd":
			amd = true
			if arch, _, _ := strings.Cut(g.ComputeCap, ":"); arch != "" {
				t.archs = append(t.archs, arch)
			}
		}
	}
	if t.driver != "" || t.reason != "" {
		return t
	}
	if !amd {
		return strataTarget{reason: "未检测到 NVIDIA 或 AMD 显卡，请检查本机显卡驱动"}
	}
	if len(t.archs) == 0 {
		// 本机显卡快照没有 AMD 架构时，按上游脚本从内核读取，例如 120001 表示 gfx1201。
		paths, _ := filepath.Glob("/sys/class/kfd/kfd/topology/nodes/*/properties")
		for _, path := range paths {
			data, _ := os.ReadFile(path)
			for line := range strings.SplitSeq(string(data), "\n") {
				var n int
				if _, err := fmt.Sscanf(line, "gfx_target_version %d", &n); err == nil && n > 0 {
					t.archs = append(t.archs, fmt.Sprintf("gfx%d%x%x", n/10000, n/100%100, n%100))
				}
			}
		}
	}
	if len(t.archs) == 0 {
		t.reason = "无法读取 AMD 显卡架构，请检查 amdgpu 驱动"
	}
	return t
}

// 同代机器码可在更高的小版本运行；中间码还可在后续架构上编译。
func (t strataTarget) covers(p strataPackage, all bool) bool {
	if len(p.Archs) == 0 || len(t.caps) == 0 {
		return true
	}
	for _, cc := range t.caps {
		covered := slices.ContainsFunc(p.Archs, func(arch string) bool {
			kind, raw, _ := strings.Cut(arch, "_")
			n, err := strconv.Atoi(raw)
			return err == nil && cc >= n && (kind == "compute" || kind == "sm" && cc/10 == n/10)
		})
		if covered != all {
			return covered
		}
	}
	return all
}

func (t strataTarget) better(p, best strataPackage) bool {
	if n := slices.Compare(versionNumbers(p.Version), versionNumbers(best.Version)); n != 0 {
		return n > 0
	}
	if t.covers(p, true) != t.covers(best, true) {
		return t.covers(p, true)
	}
	if n := slices.Compare(versionNumbers(p.MinDriver.NVIDIA), versionNumbers(best.MinDriver.NVIDIA)); n != 0 {
		return n > 0
	}
	native := func(pkg strataPackage) bool {
		return slices.ContainsFunc(t.caps, func(cc int) bool { return slices.Contains(pkg.Archs, "sm_"+strconv.Itoa(cc)) })
	}
	return native(p) && !native(best)
}

func (t strataTarget) matches(p strataPackage) bool {
	if t.variant != "" {
		return p.Backend == "cuda" && t.covers(p, false) && (p.Variant == t.variant || p.Variant == "cuda12") && slices.Compare(versionNumbers(t.driver), versionNumbers(p.MinDriver.NVIDIA)) >= 0
	}
	return p.Backend == "hip" && slices.ContainsFunc(p.Archs, func(a string) bool {
		arch, _, _ := strings.Cut(a, ":")
		return slices.Contains(t.archs, arch)
	})
}

func (d *Downloader) strataAsset(f strataFeed, target strataTarget, name string) (AssetFile, strataPackage, error) {
	group := f.Engine
	shape := strataComponents[name].Shape
	if name == "strata-control" {
		group = f.Control
	} else if shape != "" {
		group = f.Shapes
	}
	var best strataPackage
	for _, p := range group.Packages {
		if p.Platform != "linux-x86_64" || p.Shape != shape || name != "strata-control" && !target.matches(p) {
			continue
		}
		p.Version = cmp.Or(p.Version, group.Version)
		if p.Version != "" && (best.Version == "" || target.better(p, best)) {
			best = p
		}
	}
	var a AssetFile
	if best.Version == "" {
		label := map[string]string{"strata-control": "控制包", "strata-engine": "主引擎包"}[name]
		return a, best, fmt.Errorf("该 Release 缺少匹配本机的 %s（%s），请选择其他版本", cmp.Or(label, "独立引擎包"), name)
	}
	u, err := f.base.Parse(best.URL)
	if err != nil || !d.allowed(u) {
		return a, best, fmt.Errorf("%s 的下载地址不在 GitHub 官方域名白名单中", name)
	}
	a = AssetFile{Name: filepath.Base(u.Path), url: u.String(), Size: best.Size, Digest: "sha256:" + best.SHA256}
	if stem := archiveStem(a.Name); !filepath.IsLocal(stem) || stem == "." || unsafeStem.MatchString(stem) || a.Size <= 0 {
		return a, best, fmt.Errorf("%s 的包名或大小无效，请核对发布清单", name)
	}
	a.HasDigest = officialSHA.MatchString(a.Digest)
	if !a.HasDigest {
		return a, best, fmt.Errorf("%s 缺少有效的官方 SHA-256 摘要", name)
	}
	return a, best, nil
}

func (d *Downloader) strataRelease(ctx context.Context, r githubRelease, target strataTarget) ReleaseInfo {
	info := ReleaseInfo{Tag: r.Tag, Name: r.Name, Prerelease: r.Prerelease, PublishedAt: r.PublishedAt, HTMLURL: r.HTMLURL, Assets: []ReleaseAsset{}}
	if target.reason != "" {
		info.UnavailableReason = target.reason
		return info
	}
	if !strataTag.MatchString(r.Tag) {
		info.UnavailableReason = "不是 Strata 版本号，请选择带版本号的 Release"
		return info
	}
	for _, raw := range r.Assets {
		if raw.Name != "strata-feed.json" {
			continue
		}
		f, err := d.strataFeed(ctx, r.Tag, raw.URL)
		if err != nil {
			info.UnavailableReason = err.Error()
			if errors.Is(err, context.DeadlineExceeded) {
				info.UnavailableReason = "读取该 Release 的 Strata 发布清单超时，请稍后刷新"
			}
			return info
		}
		control, cv, err := d.strataAsset(f, target, "strata-control")
		if err != nil {
			info.UnavailableReason = err.Error()
			return info
		}
		engine, ev, err := d.strataAsset(f, target, "strata-engine")
		if err != nil {
			info.UnavailableReason = err.Error()
			return info
		}
		// 两个包可能来自不同 Release，用选定清单的资产编号标识这一对包。
		engine.ID = raw.ID
		info.Components = map[string]string{"strata-engine": ev.Version, "strata-control": cv.Version}
		info.Installable = true
		info.Assets = []ReleaseAsset{{AssetFile: engine, CompanionAsset: &control, TotalSize: engine.Size + control.Size,
			Backend: cmp.Or(ev.Variant, "hip"), Installable: true, Recommended: true}}
		return info
	}
	info.UnavailableReason = "该 Release 缺少 strata-feed.json 发布清单"
	return info
}

func (d *Downloader) strataReleases(ctx context.Context, refresh bool) (ReleaseList, error) {
	c := &d.strata
	c.Lock()
	list := ReleaseList{Framework: FrameworkStrata, Cached: !refresh && time.Since(c.fetched) < 5*time.Minute}
	if !list.Cached {
		releases, err := d.githubReleases(ctx, "Niko1221/Strata")
		if err != nil {
			c.Unlock()
			return list, err
		}
		c.releases = slices.DeleteFunc(releases, func(r githubRelease) bool { return r.Draft })
		c.feedMu.Lock()
		c.feeds, c.fetched = nil, time.Now()
		c.feedMu.Unlock()
	}
	releases := c.releases
	list.FetchedAt = c.fetched.UnixMilli()
	c.Unlock()
	target := d.strataTarget()
	list.Releases = make([]ReleaseInfo, len(releases))
	var wg sync.WaitGroup
	slots := make(chan struct{}, 4)
	for i, r := range releases {
		slots <- struct{}{}
		wg.Go(func() {
			defer func() { <-slots }()
			list.Releases[i] = d.strataRelease(ctx, r, target)
		})
	}
	wg.Wait()
	for i, r := range list.Releases {
		if r.Installable && !r.Prerelease {
			list.Releases[i].Recommended = true
			break
		}
	}
	return list, ctx.Err()
}

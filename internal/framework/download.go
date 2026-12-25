package framework

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/hostprobe"
)

type ReleaseList struct {
	Framework    string        `json:"framework"`
	IndexPresets []IndexPreset `json:"index_presets,omitempty"`
	Cached       bool          `json:"cached"`
	FetchedAt    int64         `json:"fetched_at"`
	Releases     []ReleaseInfo `json:"releases"`
}

type ReleaseInfo struct {
	Installable       bool              `json:"installable"`
	UnavailableReason string            `json:"unavailable_reason,omitempty"`
	Recommended       bool              `json:"recommended"`
	Components        map[string]string `json:"components,omitempty"`
	WheelSummary      string            `json:"wheel_summary,omitempty"`
	Tag               string            `json:"tag"`
	Name              string            `json:"name"`
	Prerelease        bool              `json:"prerelease"`
	PublishedAt       string            `json:"published_at"`
	HTMLURL           string            `json:"html_url"`
	Assets            []ReleaseAsset    `json:"assets"`
}

type AssetFile struct {
	ID        int64  `json:"id"`
	Name      string `json:"name"`
	Size      int64  `json:"size"`
	Digest    string `json:"digest"`
	HasDigest bool   `json:"has_digest"`
	url       string
}

type CompanionAsset = AssetFile

type ReleaseAsset struct {
	AssetFile
	Backend           string          `json:"backend"`
	Recommended       bool            `json:"recommended"`
	RecommendReason   string          `json:"recommend_reason"`
	CompanionAsset    *CompanionAsset `json:"companion_asset"`
	TotalSize         int64           `json:"total_size"`
	Installable       bool            `json:"installable"`
	UnavailableReason string          `json:"unavailable_reason"`
}

type githubRelease struct {
	Tag         string `json:"tag_name"`
	Name        string `json:"name"`
	Draft       bool   `json:"draft"`
	Prerelease  bool   `json:"prerelease"`
	PublishedAt string `json:"published_at"`
	HTMLURL     string `json:"html_url"`
	Assets      []struct {
		CompanionAsset
		URL string `json:"browser_download_url"`
	} `json:"assets"`
}

type Downloader struct {
	Dirs                         *FrameworkDirManager
	Registry                     *Registry
	Host                         interface{ Snapshot() hostprobe.HostSnapshot }
	APIBaseURL, HostOS, HostArch string
	HTTPClient                   *http.Client
	AllowTestHosts               bool
	maxBytes                     int64
	maxEntries                   int
	installTimeout               time.Duration
	progressInterval             time.Duration

	PyPIBaseURL, PythonPath, UVPath string
	pypi                            map[string]packageIndex
	cacheMu                         sync.Mutex
	fetched                         time.Time
	cache                           []githubRelease
	strata                          strataCache
	mu                              sync.Mutex
	tasks                           []*downloadTask
	closed                          bool
}

var globalIPv6 = netip.MustParsePrefix("2000::/3")

var reservedNetworks = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("2001::/23"),
	netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("3fff::/20"),
}

// 在实际拨号时检查解析结果，不对同一域名做两次独立解析。
func publicAddress(_, address string, _ syscall.RawConn) error {
	ap, err := netip.ParseAddrPort(address)
	ip := ap.Addr().Unmap()
	if err != nil || !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.Is6() && !globalIPv6.Contains(ip) ||
		slices.ContainsFunc(reservedNetworks, func(p netip.Prefix) bool { return p.Contains(ip) }) {
		return errors.New("拒绝连接非公网地址")
	}
	return nil
}

var publicTransport = &http.Transport{
	DialContext:         (&net.Dialer{Timeout: 15 * time.Second, Control: publicAddress}).DialContext,
	TLSHandshakeTimeout: 15 * time.Second, ResponseHeaderTimeout: 30 * time.Second, IdleConnTimeout: time.Minute,
}

func (d *Downloader) allowed(u *url.URL) bool {
	if u.User != nil {
		return false
	}
	host := strings.ToLower(u.Hostname())
	if d.AllowTestHosts && (u.Scheme == "http" || u.Scheme == "https") && net.ParseIP(host).IsLoopback() {
		return true
	}
	if u.Scheme != "https" || u.Port() != "" && u.Port() != "443" {
		return false
	}
	return host == "api.github.com" || host == "github.com" || host == "codeload.github.com" || strings.HasSuffix(host, ".githubusercontent.com")
}

func (d *Downloader) allowedAsset(f AssetFile) bool {
	u, err := url.Parse(f.url)
	return err == nil && d.allowed(u)
}

func (d *Downloader) get(ctx context.Context, raw string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, raw, nil)
	if err != nil || !d.allowed(req.URL) {
		return nil, errors.New("仅允许从 GitHub 官方 HTTPS 地址下载")
	}
	client := http.Client{Transport: publicTransport, Timeout: time.Hour}
	if d.HTTPClient != nil {
		client = *d.HTTPClient
	} else if d.AllowTestHosts {
		client.Transport = nil
	}
	client.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) >= 10 || !d.allowed(req.URL) {
			return errors.New("拒绝非 GitHub 地址或过多重定向")
		}
		return nil
	}
	resp, err := client.Do(req)
	if err != nil {
		// 重定向地址的查询串可能包含 GitHub 临时签名。
		return nil, fmt.Errorf("访问 GitHub 失败：%w", errors.Unwrap(err))
	}
	if resp.StatusCode == http.StatusOK {
		return resp, nil
	}
	resp.Body.Close()
	if resp.StatusCode == 403 || resp.StatusCode == 429 {
		msg := "GitHub 请求已限流，请稍后重试"
		if reset, err := strconv.ParseInt(resp.Header.Get("X-RateLimit-Reset"), 10, 64); err == nil {
			msg += "，重置时间为 " + time.Unix(reset, 0).Format(time.RFC3339)
		}
		return nil, errors.New(msg)
	}
	return nil, fmt.Errorf("GitHub 返回 HTTP %d", resp.StatusCode)
}

var ErrReleaseSource = errors.New("无法获取官方版本列表")

func releaseSourceError(site string, err error) error {
	var dns *net.DNSError
	var network net.Error
	switch {
	case errors.As(err, &dns):
		return fmt.Errorf("%w：无法解析 %s 的域名", ErrReleaseSource, site)
	case errors.As(err, &network) && network.Timeout():
		return fmt.Errorf("%w：访问 %s 超时", ErrReleaseSource, site)
	case errors.Is(err, syscall.ECONNREFUSED):
		return fmt.Errorf("%w：%s 拒绝连接", ErrReleaseSource, site)
	case network != nil:
		return fmt.Errorf("%w：无法连接 %s，请检查本机网络", ErrReleaseSource, site)
	}
	return fmt.Errorf("%w：%w", ErrReleaseSource, err)
}

func (d *Downloader) githubReleases(ctx context.Context, repo string) ([]githubRelease, error) {
	base := d.APIBaseURL
	if base == "" {
		base = "https://api.github.com"
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	resp, err := d.get(ctx, strings.TrimSuffix(base, "/")+"/repos/"+repo+"/releases?per_page=20")
	if err != nil {
		return nil, releaseSourceError("GitHub", err)
	}
	defer resp.Body.Close()
	var releases []githubRelease
	if err = json.NewDecoder(io.LimitReader(resp.Body, 16<<20)).Decode(&releases); err != nil {
		return nil, fmt.Errorf("%w：无法读取 GitHub 返回的内容", ErrReleaseSource)
	}
	return releases, nil
}

func (d *Downloader) Releases(ctx context.Context, refresh bool) (ReleaseList, error) {
	d.cacheMu.Lock()
	defer d.cacheMu.Unlock()
	cached := !refresh && time.Since(d.fetched) < 5*time.Minute
	if !cached {
		releases, err := d.githubReleases(ctx, "ggml-org/llama.cpp")
		if err != nil {
			return ReleaseList{}, err
		}
		d.cache, d.fetched = releases, time.Now()
	}
	result := ReleaseList{Framework: FrameworkLlamaCpp, Cached: cached, FetchedAt: d.fetched.UnixMilli(), Releases: []ReleaseInfo{}}
	host := d.snapshot()
	preferred, cuda := preferredBackend(host), cudaLevel(host)
	for _, r := range d.cache {
		if r.Draft {
			continue
		}
		assets := d.assets(r, preferred, cuda)
		result.Releases = append(result.Releases, ReleaseInfo{
			Tag: r.Tag, Name: r.Name, Prerelease: r.Prerelease, PublishedAt: r.PublishedAt, HTMLURL: r.HTMLURL, Assets: assets,
			Installable: slices.ContainsFunc(assets, func(a ReleaseAsset) bool { return a.Installable }),
			Recommended: slices.ContainsFunc(assets, func(a ReleaseAsset) bool { return a.Recommended }),
		})
	}
	return result, nil
}

var (
	officialSHA = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
	cudaVersion = regexp.MustCompile(`(?:^|[-_])cuda-([0-9]+\.[0-9]+)(?:[-_]|$)`)
	assetTag    = regexp.MustCompile(`(?:^|-)b[0-9]+(?:-|$)`)
	unsafeStem  = regexp.MustCompile(`[^a-zA-Z0-9._-]+`)
)

func archiveStem(name string) string {
	for _, ext := range []string{".tar.gz", ".tgz", ".zip"} {
		if stem, ok := strings.CutSuffix(name, ext); ok {
			return stem
		}
	}
	return ""
}

func (d *Downloader) matches(stem, tag string) bool {
	osName, arch := d.HostOS, d.HostArch
	if osName == "" {
		osName = runtime.GOOS
	}
	if arch == "" {
		arch = runtime.GOARCH
	}
	if stem == "" || strings.ContainsAny(stem, `/\`) {
		return false
	}
	if label := strings.Trim(assetTag.FindString(stem), "-"); label != "" && label != tag {
		return false
	}
	words := strings.Split(strings.ReplaceAll(strings.ReplaceAll(stem, "x86_64", "x64"), "_", "-"), "-")
	has := func(s string) bool { return slices.Contains(words, s) }
	if has("source") || has("sources") || has("src") || !(has(osName) || osName == "linux" && has("ubuntu") || osName == "darwin" && has("macos") || osName == "windows" && has("win")) {
		return false
	}
	return has(arch) || arch == "amd64" && has("x64") || arch == "arm64" && has("aarch64")
}

func (d *Downloader) snapshot() hostprobe.HostSnapshot {
	if d.Host != nil {
		return d.Host.Snapshot()
	}
	return hostprobe.HostSnapshot{}
}

func preferredBackend(h hostprobe.HostSnapshot) string {
	switch {
	case !h.Ready && h.ProbedAt.IsZero():
		return ""
	case h.HasAvailableNVIDIA || slices.ContainsFunc(h.GPUs, func(g hostprobe.GPUInfo) bool { return strings.EqualFold(g.Vendor, "NVIDIA") }):
		return "cuda"
	case len(h.GPUs) > 0:
		return "vulkan"
	default:
		return "cpu"
	}
}

func (d *Downloader) assets(r githubRelease, preferred string, cuda int) []ReleaseAsset {
	companions := map[string][]CompanionAsset{}
	assets := []ReleaseAsset{}
	for _, raw := range r.Assets {
		f := raw.CompanionAsset
		stem := archiveStem(strings.ToLower(f.Name))
		if !d.matches(stem, r.Tag) {
			continue
		}
		f.HasDigest = officialSHA.MatchString(f.Digest)
		f.url = raw.URL
		if strings.HasPrefix(stem, "cudart-") {
			if match := cudaVersion.FindStringSubmatch(stem); match != nil {
				companions[match[1]] = append(companions[match[1]], f)
			}
			continue
		}
		if !strings.HasPrefix(stem, "llama-") {
			continue
		}
		a := ReleaseAsset{AssetFile: f, TotalSize: f.Size, Backend: "cpu"}
		for _, backend := range []string{"cuda", "vulkan", "rocm", "hip", "openvino", "sycl", "metal", "snapdragon"} {
			if strings.Contains(stem, "-"+backend) {
				a.Backend = backend
				break
			}
		}
		assets = append(assets, a)
	}
	rank := func(a ReleaseAsset) int {
		switch a.Backend {
		case "cuda":
			if preferred == "cuda" && (cuda == 0 || requiredCUDA(a.Name) <= cuda) {
				return 0
			}
		case "vulkan":
			if preferred != "cpu" {
				return 1
			}
		case "cpu":
			return 2
		}
		return 3
	}
	best := 3
	for i := range assets {
		a := &assets[i]
		if a.Backend == "cuda" {
			match := cudaVersion.FindStringSubmatch(archiveStem(strings.ToLower(a.Name)))
			if match == nil || len(companions[match[1]]) != 1 {
				a.UnavailableReason = "未找到唯一匹配 CUDA 小版本的 cudart 配套包"
			} else {
				c := companions[match[1]][0]
				a.CompanionAsset = &c
				a.TotalSize += c.Size
				if !c.HasDigest {
					a.UnavailableReason = "cudart 配套包缺少有效的官方 SHA-256 摘要"
				}
			}
		}
		if !a.HasDigest {
			a.UnavailableReason = "主包缺少有效的官方 SHA-256 摘要"
		}
		if a.UnavailableReason == "" && (!d.allowedAsset(a.AssetFile) || a.CompanionAsset != nil && !d.allowedAsset(*a.CompanionAsset)) {
			a.UnavailableReason = "安装包或配套包的下载地址不在 GitHub 官方域名白名单中"
		}
		a.Installable = a.UnavailableReason == ""
		if a.Installable {
			best = min(best, rank(*a))
		}
	}
	for i := range assets {
		a := &assets[i]
		if preferred != "" && a.Installable && best < 3 && rank(*a) == best {
			a.Recommended = true
			a.RecommendReason = []string{"本机有可用的 NVIDIA 显卡，推荐 CUDA 版", "推荐使用 Vulkan 版进行显卡加速", "CPU 版不依赖显卡"}[best]
		}
	}
	slices.SortStableFunc(assets, func(a, b ReleaseAsset) int {
		if a.Recommended != b.Recommended {
			if a.Recommended {
				return -1
			}
			return 1
		}
		return rank(a) - rank(b)
	})
	return assets
}

// InstallProgress 是用 uv 安装时的进度，只在 installing 和 registering 状态下有值。
type InstallProgress struct {
	Stage          string `json:"stage"` // venv、resolve、download、install
	Done           int    `json:"done"`
	Left           int    `json:"left"`
	LeftBytes      int64  `json:"left_bytes"`
	IdleMinutes    int    `json:"idle_minutes"`
	ElapsedMinutes int    `json:"elapsed_minutes"`
	LimitMinutes   int    `json:"limit_minutes"`
}

type DownloadJob struct {
	Framework          string `json:"framework"`
	RepairVersionID    string `json:"repair_version_id,omitempty"`
	StageMarker        string `json:"stage_marker,omitempty"`
	CleanupPending     bool   `json:"cleanup_pending"`
	SourceSummary      string `json:"source_summary,omitempty"`
	ID                 string `json:"id"`
	Tag                string `json:"tag"`
	AssetID            int64  `json:"asset_id"`
	AssetName          string `json:"asset_name"`
	CompanionAssetName string `json:"companion_asset_name"`
	TargetDir          string `json:"target_dir"`
	State              string `json:"state"`
	StageDetail        string `json:"stage_detail"`
	DownloadedBytes    int64  `json:"downloaded_bytes"`
	TotalBytes         int64  `json:"total_bytes"`
	MainSHA256OK       bool   `json:"main_sha256_ok"`
	CompanionSHA256OK  bool   `json:"companion_sha256_ok"`
	FrameworkVersionID string `json:"framework_version_id"`
	Error              string `json:"error"`
	CreatedAt          int64  `json:"created_at"`
	UpdatedAt          int64  `json:"updated_at"`
	FinishedAt         int64  `json:"finished_at"`

	Progress InstallProgress `json:"progress,omitzero"`
}

type downloadTask struct {
	DownloadJob
	cancel context.CancelFunc
	done   chan struct{}
}

func (d *Downloader) Jobs() []DownloadJob {
	d.mu.Lock()
	defer d.mu.Unlock()
	jobs := make([]DownloadJob, 0, len(d.tasks))
	for _, task := range d.tasks {
		jobs = append(jobs, task.DownloadJob)
	}
	return jobs
}

func (d *Downloader) Start(ctx context.Context, tag string, id int64) (DownloadJob, error) {
	return d.startGitHub(ctx, FrameworkLlamaCpp, tag, &id)
}

func (d *Downloader) startGitHub(ctx context.Context, framework, tag string, id *int64) (DownloadJob, error) {
	list, err := d.ReleasesFor(ctx, framework, false)
	if err != nil {
		return DownloadJob{}, err
	}
	var asset ReleaseAsset
	for _, r := range list.Releases {
		if r.Tag != tag {
			continue
		}
		if r.UnavailableReason != "" {
			return DownloadJob{}, errors.New(r.UnavailableReason)
		}
		for _, a := range r.Assets {
			if id == nil || a.ID == *id {
				asset = a
				break
			}
		}
	}
	if asset.Name == "" {
		return DownloadJob{}, errors.New("未找到该发布版的安装包")
	}
	if !asset.Installable {
		return DownloadJob{}, errors.New(asset.UnavailableReason)
	}
	info, err := d.Dirs.Get(ctx)
	if err != nil {
		return DownloadJob{}, err
	}
	dir, err := d.Dirs.prepare(info.Dir)
	if err != nil {
		return DownloadJob{}, err
	}
	j := DownloadJob{ID: rand.Text(), Framework: framework, Tag: tag, AssetID: asset.ID,
		AssetName: asset.Name, TotalBytes: asset.TotalSize, SourceSummary: "github"}
	if framework == FrameworkStrata {
		j.TargetDir = filepath.Join(dir, "strata-"+tag+"-"+j.ID)
	} else {
		j.TargetDir = filepath.Join(dir, installName(asset.Name))
		repair, err := d.targetVersion(ctx, j.TargetDir)
		if err != nil {
			return DownloadJob{}, err
		}
		j.RepairVersionID = repair.ID
	}
	if asset.CompanionAsset != nil {
		j.CompanionAssetName = asset.CompanionAsset.Name
	}
	return d.submit(ctx, j, func(ctx context.Context, j *DownloadJob, update jobUpdate) error {
		return d.install(ctx, j, asset, update)
	})
}

var ErrDownloading = errors.New("该安装包正在下载")

type installWork func(context.Context, *DownloadJob, jobUpdate) error

func (d *Downloader) submit(ctx context.Context, j DownloadJob, work installWork) (DownloadJob, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		return DownloadJob{}, errors.New("服务正在退出")
	}
	active := 0
	for _, t := range d.tasks {
		if t.cancel == nil {
			continue
		}
		active++
		if t.Framework == j.Framework && t.Tag == j.Tag && t.AssetID == j.AssetID || t.TargetDir == j.TargetDir {
			return DownloadJob{}, ErrDownloading
		}
	}
	if _, err := os.Lstat(j.TargetDir); !os.IsNotExist(err) {
		return DownloadJob{}, errors.New("框架版本目录已存在或无法访问，不能覆盖")
	}
	j.State, j.StageDetail = "queued", "等待下载"
	j.CreatedAt = time.Now().UnixMilli()
	j.UpdatedAt = j.CreatedAt
	j.StageMarker = j.marker()
	if active >= 20 {
		return DownloadJob{}, errors.New("已有 20 个下载任务在进行")
	}
	if err := d.persist(ctx, j); err != nil {
		return DownloadJob{}, err
	}
	worker, cancel := context.WithCancel(context.Background())
	task := &downloadTask{DownloadJob: j, cancel: cancel, done: make(chan struct{})}
	d.tasks = append([]*downloadTask{task}, d.tasks...)
	d.trimHistory()
	go d.run(worker, task, j, work)
	return j, nil
}

func (d *Downloader) Cancel(ctx context.Context, id string) (DownloadJob, error) {
	d.mu.Lock()
	for _, task := range d.tasks {
		if task.ID != id {
			continue
		}
		if task.cancel != nil {
			task.cancel()
			d.mu.Unlock()
			<-task.done
			d.mu.Lock()
		}
		job := task.DownloadJob
		d.mu.Unlock()
		return job, nil
	}
	d.mu.Unlock()
	return DownloadJob{}, sql.ErrNoRows
}

func (d *Downloader) Close() {
	d.mu.Lock()
	d.closed = true
	var wait []chan struct{}
	for _, task := range d.tasks {
		if task.cancel != nil {
			task.cancel()
			wait = append(wait, task.done)
		}
	}
	d.mu.Unlock()
	for _, done := range wait {
		<-done
	}
}

func (d *Downloader) run(ctx context.Context, t *downloadTask, j DownloadJob, work installWork) {
	savedState, savedDetail := j.State, j.StageDetail
	update := func(state, detail string) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		j.State, j.StageDetail, j.UpdatedAt = state, detail, time.Now().UnixMilli()
		d.mu.Lock()
		defer d.mu.Unlock()
		t.DownloadJob = j
		if state != savedState || detail != savedDetail {
			if err := d.persist(ctx, j); err != nil {
				return err
			}
			savedState, savedDetail = state, detail
		}
		return nil
	}
	err := work(ctx, &j, update)
	if err != nil {
		j.FrameworkVersionID = ""
		if ctx.Err() != nil {
			j.State, j.StageDetail = "cancelled", "下载已取消"
		} else {
			j.State, j.StageDetail, j.Error = "failed", "安装失败", auth.ScrubText(err.Error())
		}
		j.FinishedAt = time.Now().UnixMilli()
		j.UpdatedAt = j.FinishedAt
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	t.cancel()
	t.cancel = nil
	t.DownloadJob = j
	if err := d.persist(context.Background(), j); err != nil {
		t.Error += " 下载任务状态未能保存"
	}
	d.trimHistory()
	close(t.done)
}

func installName(name string) string {
	return unsafeStem.ReplaceAllString(archiveStem(strings.ToLower(name)), "-")
}

func (j DownloadJob) staging() string { return ".staging-" + j.ID }
func (j DownloadJob) marker() string {
	if j.Framework != "" && j.Framework != FrameworkLlamaCpp {
		return ".llmmon-installing-" + j.ID
	}
	return ".install-" + j.ID
}

type cleanupStoreError struct{ error }

type registeredVersion struct {
	FrameworkVersion
	workingDirs []string
}

// 先取完登记路径并关闭查询，再解析符号链接或递归删除，避免占用数据库写锁。
func (r *Registry) registeredPaths(ctx context.Context) ([]registeredVersion, error) {
	rows, err := r.st.DB().QueryContext(ctx, `SELECT fv.id,fv.binary_path,fv.lib_paths_json,fv.probe_status,COALESCE(m.install_root,''),
 CASE WHEN i.framework_version_id IS NOT NULL THEN COALESCE(i.working_dir,'') END
 FROM framework_versions fv LEFT JOIN framework_version_meta m ON m.version_id=fv.id
 LEFT JOIN instances i ON i.framework_version_id=fv.id AND i.deleted_at IS NULL
 WHERE fv.probe_status!='removed' ORDER BY fv.id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var versions []registeredVersion
	for rows.Next() {
		var v registeredVersion
		var raw string
		var cwd sql.NullString
		if err := rows.Scan(&v.ID, &v.BinaryPath, &raw, &v.ProbeStatus, &v.InstallRoot, &cwd); err != nil {
			return nil, err
		}
		if len(versions) == 0 || versions[len(versions)-1].ID != v.ID {
			if err := json.Unmarshal([]byte(raw), &v.LibPaths); err != nil {
				return nil, err
			}
			versions = append(versions, v)
		}
		if cwd.Valid {
			current := &versions[len(versions)-1]
			current.workingDirs = append(current.workingDirs, cwd.String)
		}
	}
	return versions, rows.Err()
}

func registeredUnder(dir string, v registeredVersion) (bool, error) {
	if containsPath(dir, v.BinaryPath) || v.InstallRoot != "" && containsPath(dir, v.InstallRoot) {
		return true, nil
	}
	exe, err := resolvedRegistration(v.BinaryPath)
	if err != nil {
		return false, err
	}
	if containsPath(dir, exe) {
		return true, nil
	}
	for _, entry := range splitLibraryPaths(v.LibPaths) {
		path, real, err := resolveLibraryPath(entry, exe)
		if err != nil {
			return false, err
		}
		if containsPath(dir, path) || containsPath(dir, real) {
			return true, nil
		}
		// 探测以程序目录为准，生产实例则从各自的工作目录查找相对路径。
		if len(v.workingDirs) == 0 || filepath.IsAbs(entry) || filepath.IsAbs(expandOrigin(entry, exe)) {
			continue
		}
		for _, cwd := range v.workingDirs {
			if !filepath.IsAbs(cwd) {
				return true, nil
			}
			path, real, ok := resolveRuntimePath(entry, exe, cwd)
			if !ok || containsPath(dir, path) || containsPath(dir, real) {
				return true, nil
			}
		}
	}
	return false, nil
}

// 只允许修复单个已失效的登记，不能覆盖其他框架版本正在使用的程序或运行库。
func (d *Downloader) targetVersion(ctx context.Context, target string) (FrameworkVersion, error) {
	versions, err := d.Registry.registeredPaths(ctx)
	if err != nil {
		return FrameworkVersion{}, err
	}
	var failed FrameworkVersion
	for _, v := range versions {
		match, err := registeredUnder(target, v)
		if err != nil {
			return FrameworkVersion{}, err
		}
		if match && v.ProbeStatus == "failed" && failed.ID == "" && containsPath(target, v.BinaryPath) {
			failed = v.FrameworkVersion
			continue
		}
		if match {
			return FrameworkVersion{}, fmt.Errorf("框架版本目录 %s 已登记，请先删除旧登记或刷新探测", target)
		}
	}
	if failed.ID != "" {
		return d.Registry.Get(ctx, failed.ID)
	}
	return FrameworkVersion{}, nil
}

func (d *Downloader) validateJobDir(j DownloadJob) error {
	base, name := filepath.Dir(j.TargetDir), filepath.Base(j.TargetDir)
	valid := name == installName(j.AssetName) && strings.HasPrefix(name, "llama-")
	if a, ok := LookupAdapter(j.Framework); ok && a.InstallKind == "venv" {
		valid = stableVersion.MatchString(j.Tag) && name == j.Framework+"-"+j.Tag+"-"+j.ID
	}
	if j.Framework == FrameworkStrata {
		valid = strataTag.MatchString(j.Tag) && name == "strata-"+j.Tag+"-"+j.ID
	}
	if j.ID == "" || filepath.Base(j.ID) != j.ID || !valid || j.StageMarker != "" && j.StageMarker != j.marker() {
		return errors.New("下载任务目录无效")
	}
	real, err := d.Dirs.validate(base)
	if err != nil {
		return err
	}
	if real != base {
		return errors.New("原框架目录已改变，无法清理")
	}
	return nil
}

func (d *Downloader) cleanup(ctx context.Context, j DownloadJob) error {
	if err := d.validateJobDir(j); err != nil {
		return err
	}
	base, name := filepath.Dir(j.TargetDir), filepath.Base(j.TargetDir)
	root, err := os.OpenRoot(base)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	defer root.Close()
	names := []string{j.staging()}
	if !strings.HasPrefix(j.StageDetail, "需人工核对") {
		names = append(names, name)
	}
	for _, n := range names {
		remove, err := d.detach(ctx, root, n, j)
		if err != nil {
			return err
		}
		if remove {
			if err := root.RemoveAll(j.staging()); err != nil {
				return err
			}
		}
	}
	return nil
}

// 只在核对登记和移走目录时加锁。递归删除大虚拟环境不阻塞其他框架刷新。
func (d *Downloader) detach(ctx context.Context, root *os.Root, n string, j DownloadJob) (bool, error) {
	info, err := root.Lstat(n)
	if os.IsNotExist(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !info.IsDir() {
		return false, fmt.Errorf("%s 已被替换，不是原目录", n)
	}
	d.Registry.pathsMu.Lock()
	defer d.Registry.pathsMu.Unlock()
	versions, err := d.Registry.registeredPaths(ctx)
	if err != nil {
		return false, cleanupStoreError{err}
	}
	target := n == filepath.Base(j.TargetDir)
	for _, v := range versions {
		if target && v.ID == j.RepairVersionID && v.ProbeStatus == "failed" && containsPath(j.TargetDir, v.BinaryPath) {
			continue
		}
		match, err := registeredUnder(filepath.Join(filepath.Dir(j.TargetDir), n), v)
		if err != nil || match {
			return false, err
		}
	}
	current, err := root.Lstat(n)
	if err != nil || !os.SameFile(info, current) {
		return false, fmt.Errorf("清理期间 %s 已改变，无法确认目录归属", n)
	}
	if target {
		marker, err := root.Lstat(filepath.Join(n, j.marker()))
		if os.IsNotExist(err) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		if !marker.Mode().IsRegular() || marker.Size() != 0 {
			return false, errors.New("下载任务的目录标记无效")
		}
		// 递归删除中途失败时，仍能依靠唯一暂存路径重试。
		if err := root.Rename(n, j.staging()); err != nil {
			return false, err
		}
	}
	return true, nil
}

type jobUpdate func(state, detail string) error

func (d *Downloader) install(ctx context.Context, j *DownloadJob, a ReleaseAsset, update jobUpdate) (err error) {
	base := filepath.Dir(j.TargetDir)
	root, err := os.OpenRoot(base)
	if err != nil {
		return err
	}
	defer root.Close()
	if err = root.Mkdir(j.staging(), 0700); err != nil {
		return err
	}
	defer func() {
		if err != nil {
			cleanupErr := d.cleanup(context.Background(), *j)
			j.CleanupPending = cleanupErr != nil
			err = errors.Join(err, cleanupErr)
		}
	}()
	stage, err := root.OpenRoot(j.staging())
	if err != nil {
		return err
	}
	defer stage.Close()
	files := []CompanionAsset{a.AssetFile}
	if a.CompanionAsset != nil {
		files = append(files, *a.CompanionAsset)
	}
	dirs := []string{"bin", "cudart"}
	if j.Framework == FrameworkStrata {
		dirs = []string{filepath.Join("components/engine", archiveStem(a.Name)), "control"}
		if err = stage.MkdirAll("components/engine", 0755); err != nil {
			return err
		}
	}
	for index, file := range files {
		if err = d.download(ctx, j, file, stage, dirs[index]+".archive", update); err != nil {
			return err
		}
		if index == 0 {
			j.MainSHA256OK = true
		} else {
			j.CompanionSHA256OK = true
		}
	}
	budget := d.extractBudget()
	for index, file := range files {
		if err = update("extracting", "正在解压 "+file.Name); err != nil {
			return err
		}
		if err = budget.extract(ctx, stage, dirs[index], file.Name); err != nil {
			return err
		}
	}
	req := RegisterRequest{Framework: j.Framework, Source: map[string]any{"source_summary": j.SourceSummary}}
	if j.Framework == FrameworkStrata {
		req.InstallRoot = j.TargetDir
		req.Source["release"] = j.Tag
	} else {
		req.BinaryPath, req.LibPaths, err = installationPaths(stage, j.TargetDir)
		if err != nil {
			return err
		}
	}
	if err = stage.WriteFile(j.marker(), nil, 0600); err != nil {
		return err
	}
	if err = update("registering", "正在探测并登记框架版本"); err != nil {
		return err
	}
	v, err := d.moveIntoPlace(ctx, root, *j, req.BinaryPath)
	if err != nil {
		return err
	}
	if v.ID == "" {
		_, err = d.Registry.registerVersion(ctx, req, j)
	} else {
		err = d.repair(ctx, j, v, req.LibPaths)
	}
	if err != nil {
		return err
	}
	j.CleanupPending = stage.Remove(j.marker()) != nil
	return nil
}

func (d *Downloader) repair(ctx context.Context, j *DownloadJob, v FrameworkVersion, libs []string) error {
	target := v
	target.LibPaths = libs
	digest, err := d.Registry.versionDigest(ctx, target, true)
	if err != nil {
		return err
	}
	_, err = d.Registry.refresh(ctx, v, digest, libs, true, j)
	if err == nil && j.FrameworkVersionID != v.ID {
		return errProbeChanged
	}
	return err
}

func (d *Downloader) moveIntoPlace(ctx context.Context, root *os.Root, j DownloadJob, binary string) (FrameworkVersion, error) {
	d.Registry.pathsMu.Lock()
	defer d.Registry.pathsMu.Unlock()
	v, err := d.targetVersion(ctx, j.TargetDir)
	if err != nil {
		return v, err
	}
	if v.ID != j.RepairVersionID || v.ID != "" && (v.Framework != j.Framework || v.ProbeStatus != "failed" || v.BinaryPath != binary) {
		return v, errors.New("安装包与原框架版本的登记路径或状态不符，请先删除旧登记")
	}
	name := filepath.Base(j.TargetDir)
	if _, err = root.Lstat(name); !os.IsNotExist(err) {
		return v, errors.New("框架版本目录已存在，不能覆盖")
	}
	return v, root.Rename(j.staging(), name)
}

func (d *Downloader) download(ctx context.Context, j *DownloadJob, file CompanionAsset, stage *os.Root, name string, update jobUpdate) error {
	detail := "正在下载 " + file.Name
	if err := update("downloading", detail); err != nil {
		return err
	}
	resp, err := d.get(ctx, file.url)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	f, err := stage.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	hash := sha256.New()
	out := io.MultiWriter(f, hash)
	buf := make([]byte, 128<<10)
	var size int64
	for {
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			size += int64(n)
			if size > file.Size {
				err = errors.New("下载内容超过 GitHub 标注的大小")
				break
			}
			if _, err = out.Write(buf[:n]); err != nil {
				break
			}
			j.DownloadedBytes += int64(n)
			if err = update("downloading", detail); err != nil {
				break
			}
		}
		if readErr != nil {
			if readErr != io.EOF {
				err = readErr
			}
			break
		}
	}
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	if err = update("verifying", "正在校验 "+file.Name); err != nil {
		return err
	}
	if fmt.Sprintf("sha256:%x", hash.Sum(nil)) != file.Digest {
		return fmt.Errorf("%s 的 SHA-256 与官方摘要不符", file.Name)
	}
	if size != file.Size {
		return errors.New("下载内容大小与 GitHub 标注不符")
	}
	return nil
}

type extractBudget struct {
	bytes   int64
	entries int
}

func (d *Downloader) extractBudget() extractBudget {
	budget := extractBudget{bytes: 8 << 30, entries: 10000}
	if d.maxBytes > 0 {
		budget.bytes = min(budget.bytes, d.maxBytes)
	}
	if d.maxEntries > 0 {
		budget.entries = min(budget.entries, d.maxEntries)
	}
	return budget
}

type archiveLink struct{ name, target string }

type archiveReader struct {
	ctx context.Context
	r   io.Reader
}

func (r archiveReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.r.Read(p)
}

func (b *extractBudget) extract(ctx context.Context, stage *os.Root, dir, filename string) error {
	if err := stage.Mkdir(dir, 0755); err != nil {
		return err
	}
	root, err := stage.OpenRoot(dir)
	if err != nil {
		return err
	}
	defer root.Close()
	archive := dir + ".archive"
	file, err := stage.Open(archive)
	if err != nil {
		return err
	}
	defer file.Close()
	var links []archiveLink
	entry := func(name string, mode fs.FileMode, size int64, src io.Reader) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		b.entries--
		if b.entries < 0 || size < 0 || size > b.bytes {
			return errors.New("解压内容超过文件数或大小上限")
		}
		b.bytes -= size
		if !filepath.IsLocal(name) || strings.ContainsAny(name, `\:`) || slices.Contains(strings.Split(name, "/"), "..") {
			return errors.New("压缩包包含不安全的路径")
		}
		name = filepath.Clean(name)
		if mode.IsDir() {
			return root.MkdirAll(name, 0755)
		}
		if err := root.MkdirAll(filepath.Dir(name), 0755); err != nil {
			return err
		}
		if mode.Type() == os.ModeSymlink {
			if size > 4096 {
				return errors.New("符号链接目标过长")
			}
			data, err := io.ReadAll(io.LimitReader(src, size+1))
			if err != nil {
				return err
			}
			target := string(data)
			if target == "" || filepath.IsAbs(target) || strings.ContainsAny(target, `\:`) || !filepath.IsLocal(filepath.Join(filepath.Dir(name), target)) {
				return errors.New("符号链接超出解压目录")
			}
			links = append(links, archiveLink{name, target})
			return nil
		}
		if !mode.IsRegular() {
			return errors.New("压缩包包含特殊文件")
		}
		out, err := root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0644|mode.Perm()&0111)
		if err != nil {
			return err
		}
		n, copyErr := io.Copy(out, archiveReader{ctx, io.LimitReader(src, size+1)})
		if err = errors.Join(copyErr, out.Close()); err != nil {
			return err
		}
		if n != size {
			return errors.New("解压内容大小与归档记录不符")
		}
		return nil
	}
	if strings.HasSuffix(strings.ToLower(filename), ".zip") {
		st, err := file.Stat()
		if err != nil {
			return err
		}
		z, err := zip.NewReader(file, st.Size())
		if err != nil {
			return err
		}
		for _, f := range z.File {
			src, err := f.Open()
			if err != nil {
				return err
			}
			err = entry(f.Name, f.Mode(), int64(f.UncompressedSize64), src)
			if err = errors.Join(err, src.Close()); err != nil {
				return err
			}
		}
	} else {
		gz, err := gzip.NewReader(file)
		if err != nil {
			return err
		}
		defer gz.Close()
		tr := tar.NewReader(gz)
		for {
			h, err := tr.Next()
			if err == io.EOF {
				break
			}
			if err != nil {
				return err
			}
			switch h.Typeflag {
			case tar.TypeReg, tar.TypeDir:
				err = entry(h.Name, h.FileInfo().Mode(), h.Size, tr)
			case tar.TypeSymlink:
				err = entry(h.Name, os.ModeSymlink, int64(len(h.Linkname)), strings.NewReader(h.Linkname))
			default:
				return errors.New("压缩包包含硬链接或特殊文件")
			}
			if err != nil {
				return err
			}
		}
	}
	// 先写完普通文件，再建立链接并沿完整链接链验证，避免后续条目改变已检查的目标。
	for _, link := range links {
		if err := root.Symlink(link.target, link.name); err != nil {
			return err
		}
	}
	for _, link := range links {
		if _, err := root.Stat(link.name); err != nil {
			return fmt.Errorf("符号链接目标无效：%w", err)
		}
	}
	return stage.Remove(archive)
}

func installationPaths(stage *os.Root, target string) (string, []string, error) {
	var binary string
	var libs []string
	err := fs.WalkDir(stage.FS(), ".", func(path string, f fs.DirEntry, err error) error {
		if err != nil || f.IsDir() {
			return err
		}
		if f.Name() != "llama-server" && !strings.Contains(f.Name(), ".so") {
			return nil
		}
		st, err := stage.Stat(path)
		if err != nil || !st.Mode().IsRegular() {
			return err
		}
		final := filepath.Join(target, path)
		if f.Name() == "llama-server" && strings.HasPrefix(path, "bin/") && st.Mode().Perm()&0111 != 0 && binary == "" {
			binary = final
		}
		if strings.Contains(f.Name(), ".so") && !slices.Contains(libs, filepath.Dir(final)) {
			libs = append(libs, filepath.Dir(final))
		}
		return nil
	})
	if err != nil {
		return "", nil, err
	}
	if binary == "" {
		return "", nil, errors.New("主包中未找到可执行的 llama-server")
	}
	dir := filepath.Dir(binary)
	libs = slices.DeleteFunc(libs, func(p string) bool { return p == dir })
	return binary, append([]string{dir}, libs...), nil
}

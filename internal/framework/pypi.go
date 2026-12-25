package framework

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"

	"local-llm-monitor/internal/hostprobe"
)

type IndexPreset struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	URL  string `json:"url"`
}

var indexPresets = []IndexPreset{{"official", "官方源", "https://pypi.org/simple"}, {"tuna", "清华 TUNA 镜像", "https://pypi.tuna.tsinghua.edu.cn/simple"}}

type packageFile struct {
	Filename string `json:"filename"`
	Requires string `json:"requires-python"`
	Yanked   any    `json:"yanked"`
}

type packageIndex struct {
	Files   []packageFile `json:"files"`
	fetched time.Time
}

func (d *Downloader) packageFiles(ctx context.Context, name string, refresh bool) (packageIndex, bool, error) {
	d.cacheMu.Lock()
	defer d.cacheMu.Unlock()
	idx := d.pypi[name]
	if !refresh && time.Since(idx.fetched) < 5*time.Minute {
		return idx, true, nil
	}
	base := indexPresets[0].URL
	if d.HTTPClient != nil && d.PyPIBaseURL != "" {
		base = strings.TrimSuffix(d.PyPIBaseURL, "/")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/"+name+"/", nil)
	if err != nil {
		return idx, false, errors.New("PyPI 地址无效")
	}
	req.Header.Set("Accept", "application/vnd.pypi.simple.v1+json")
	client := http.Client{Transport: publicTransport}
	if d.HTTPClient != nil {
		client = *d.HTTPClient
	}
	client.CheckRedirect = func(r *http.Request, via []*http.Request) error {
		if len(via) >= 5 || r.URL.User != nil || r.URL.Scheme != req.URL.Scheme || r.URL.Host != req.URL.Host {
			return errors.New("拒绝跨源重定向")
		}
		return nil
	}
	resp, err := client.Do(req)
	if err != nil {
		return idx, false, fmt.Errorf("访问 PyPI 失败：%w", errors.Unwrap(err))
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return idx, false, fmt.Errorf("PyPI 返回 HTTP %d", resp.StatusCode)
	}
	var fresh packageIndex
	if err := json.NewDecoder(io.LimitReader(resp.Body, 16<<20)).Decode(&fresh); err != nil || fresh.Files == nil {
		return idx, false, errors.New("无法读取 PyPI 版本列表")
	}
	fresh.fetched = time.Now()
	if d.pypi == nil {
		d.pypi = map[string]packageIndex{}
	}
	d.pypi[name] = fresh
	return fresh, false, nil
}

func (d *Downloader) ReleasesFor(ctx context.Context, id string, refresh bool) (ReleaseList, error) {
	if id == FrameworkStrata {
		return d.strataReleases(ctx, refresh)
	}
	if id == "" || id == FrameworkLlamaCpp {
		return d.Releases(ctx, refresh)
	}
	if _, ok := LookupAdapter(id); !ok {
		return ReleaseList{}, errors.New("不支持的推理框架")
	}
	_, version := detectPython(ctx, d.PythonPath)
	return d.pythonReleases(ctx, id, version, refresh)
}

func packageNames(id string) []string {
	if id == FrameworkKTransformers {
		return []string{"sglang-kt", "kt-kernel"}
	}
	return []string{id}
}

var stableVersion = regexp.MustCompile(`^\d+(?:\.\d+)*(?:\.post\d+)?(?:\+cu(?:da)?\d{2,3}(?:\.\d)?)?$`)
var cudaTag = regexp.MustCompile(`(?i)(?:^|[+_.-])cu(?:da)?[_.-]?(1[0-9])(?:\.?([0-9]))?(?:$|[+_.-])`)

func versionNumbers(v string) []int {
	v, _, _ = strings.Cut(v, "+")
	var nums []int
	for n := range strings.SplitSeq(strings.Replace(v, ".post", ".", 1), ".") {
		x, _ := strconv.Atoi(n)
		nums = append(nums, x)
	}
	return nums
}

func (d *Downloader) pythonReleases(ctx context.Context, id, python string, refresh bool) (ReleaseList, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	list := ReleaseList{Framework: id, IndexPresets: slices.Clone(indexPresets), Cached: true, Releases: []ReleaseInfo{}}
	names := packageNames(id)
	indexes := map[string]map[string][]packageFile{}
	for _, name := range names {
		idx, cached, err := d.packageFiles(ctx, name, refresh)
		if err != nil {
			return ReleaseList{}, releaseSourceError("PyPI", err)
		}
		list.Cached = list.Cached && cached
		list.FetchedAt = max(list.FetchedAt, idx.fetched.UnixMilli())
		byVersion := map[string][]packageFile{}
		indexes[name] = byVersion
		for _, file := range idx.Files {
			if file.Yanked != nil && file.Yanked != false {
				continue
			}
			suffix, ok := strings.CutPrefix(file.Filename, strings.ReplaceAll(name, "-", "_")+"-")
			if !ok {
				suffix, ok = strings.CutPrefix(file.Filename, name+"-")
			}
			if !ok {
				continue
			}
			v, _, _ := strings.Cut(strings.TrimSuffix(suffix, ".tar.gz"), "-")
			if !stableVersion.MatchString(v) {
				continue
			}
			byVersion[v] = append(byVersion[v], file)
		}
	}
	versions := slices.SortedFunc(maps.Keys(indexes[names[0]]), func(a, b string) int {
		return cmp.Or(slices.Compare(versionNumbers(b), versionNumbers(a)), strings.Compare(b, a))
	})
	adapter, _ := LookupAdapter(id)
	cuda := cudaLevel(d.snapshot())
	recommended := false
	for _, v := range versions[:min(len(versions), 15)] {
		r := ReleaseInfo{Tag: v, Name: adapter.Name + " " + v, Assets: []ReleaseAsset{}, Components: map[string]string{}}
		var wheels []string
		for _, name := range names {
			files := indexes[name][v]
			if len(files) == 0 {
				r.UnavailableReason = "没有匹配版本的 " + name
				break
			}
			r.Components[name] = v
			reason := "未提供适合本机架构的 Linux 二进制包"
			for _, file := range files {
				if why := d.wheelReason(file, python, cuda); why != "" {
					if why != "platform" {
						reason = why
					}
					continue
				}
				wheels = append(wheels, file.Filename)
				reason = ""
				break
			}
			if reason != "" {
				r.UnavailableReason = name + "：" + reason
				break
			}
		}
		r.WheelSummary = strings.Join(wheels, "、")
		r.Installable = r.UnavailableReason == ""
		r.Recommended = r.Installable && !recommended
		recommended = recommended || r.Recommended
		list.Releases = append(list.Releases, r)
	}
	return list, nil
}

// 以驱动分支估算本机支持的 CUDA 上限，128 代表 12.8。
func cudaLevel(h hostprobe.HostSnapshot) int {
	for _, gpu := range h.GPUs {
		if !strings.EqualFold(gpu.Vendor, "NVIDIA") {
			continue
		}
		branch, _, _ := strings.Cut(gpu.DriverVersion, ".")
		driver, _ := strconv.Atoi(branch)
		for _, v := range [][2]int{
			{620, 135}, {615, 134}, {610, 133}, {595, 132}, {590, 131}, {580, 130},
			{575, 129}, {570, 128}, {560, 126}, {555, 125}, {550, 124}, {545, 123},
			{535, 122}, {530, 121}, {525, 120}, {520, 118},
		} {
			if driver >= v[0] {
				return v[1]
			}
		}
	}
	return 0
}

func (d *Downloader) wheelReason(f packageFile, python string, cuda int) string {
	if python == "" {
		return "本机未检测到 Python 3.11 或 3.12"
	}
	parts := strings.Split(strings.TrimSuffix(f.Filename, ".whl"), "-")
	n := len(parts)
	if !strings.HasSuffix(f.Filename, ".whl") || n < 5 {
		return "platform"
	}
	arch := cmp.Or(d.HostArch, runtime.GOARCH)
	arch = cmp.Or(map[string]string{"amd64": "x86_64", "arm64": "aarch64"}[arch], arch)
	platform := slices.ContainsFunc(strings.Split(parts[n-1], "."), func(p string) bool {
		return p == "any" || cmp.Or(d.HostOS, runtime.GOOS) == "linux" && (p == "linux_"+arch || strings.HasPrefix(p, "manylinux") && strings.HasSuffix(p, "_"+arch))
	})
	if !platform {
		return "platform"
	}
	py := versionNumbers(python)
	minor := py[1]
	abi := parts[n-2]
	compatible := slices.ContainsFunc(strings.Split(parts[n-3], "."), func(tag string) bool {
		if tag == "py3" || tag == fmt.Sprintf("py3%d", minor) {
			return abi == "none"
		}
		digits, ok := strings.CutPrefix(tag, "cp3")
		v, err := strconv.Atoi(digits)
		if err != nil || !ok {
			return false
		}
		return v == minor && (abi == tag || abi == "none") || abi == "abi3" && v <= minor
	})
	if !compatible || !allowsPython(f.Requires, py) {
		return "不支持本机 Python " + python
	}
	if need := requiredCUDA(f.Filename); need > cuda {
		if cuda == 0 {
			return fmt.Sprintf("未检测到支持 CUDA %d.%d 的 NVIDIA 驱动", need/10, need%10)
		}
		return fmt.Sprintf("需要 CUDA %d.%d，本机驱动支持 CUDA %d.%d", need/10, need%10, cuda/10, cuda%10)
	}
	return ""
}

func requiredCUDA(filename string) int {
	m := cudaTag.FindStringSubmatch(filename)
	if m == nil {
		return 0
	}
	major, _ := strconv.Atoi(m[1])
	minor, _ := strconv.Atoi(m[2])
	return major*10 + minor
}

func allowsPython(spec string, py []int) bool {
	for _, term := range strings.Split(spec, ",") {
		term = strings.TrimSpace(term)
		if term == "" {
			continue
		}
		op := term[:len(term)-len(strings.TrimLeft(term, ">=<!~"))]
		value := strings.TrimSpace(strings.TrimPrefix(term, op))
		nums := versionNumbers(strings.TrimSuffix(value, ".*"))
		if op == "~=" {
			prefix := len(nums) - 1
			if prefix < 1 || prefix > len(py) || !slices.Equal(nums[:prefix], py[:prefix]) {
				return false
			}
			op = ">="
		}
		actual := py
		if strings.HasSuffix(value, ".*") {
			actual = py[:min(len(py), len(nums))]
		}
		for len(nums) < len(actual) {
			nums = append(nums, 0)
		}
		c := slices.Compare(actual, nums)
		if !map[string]bool{">=": c >= 0, "<=": c <= 0, "==": c == 0, "!=": c != 0, ">": c > 0, "<": c < 0}[op] {
			return false
		}
	}
	return true
}

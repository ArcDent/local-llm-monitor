package framework

import (
	"net/http"
	"net/url"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"local-llm-monitor/internal/hostprobe"
)

func TestStrataFeedTimeout(t *testing.T) {
	d, _ := strataTestDownloader(t, "")
	serve := d.HTTPClient.Transport.(releaseTransport)
	d.HTTPClient.Transport = releaseTransport(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/incomplete/strata-feed.json" {
			<-r.Context().Done()
			return
		}
		serve(w, r)
	})
	synctest.Test(t, func(t *testing.T) {
		list, err := d.ReleasesFor(t.Context(), FrameworkStrata, false)
		if err != nil || len(list.Releases) != 2 || !list.Releases[0].Installable || list.Releases[1].Installable || !strings.Contains(list.Releases[1].UnavailableReason, "超时") {
			t.Fatal(list, err)
		}
	})
}

func TestStrataSelection(t *testing.T) {
	d := testDownloader(t)
	for driver, want := range map[string]string{"575.50": "", "575.51": "cuda12", "580.64.99": "cuda12", "580.65": "cuda13", "600.1": "cuda13"} {
		d.Host = releaseHost{GPUs: []hostprobe.GPUInfo{{Vendor: "NVIDIA", DriverVersion: driver}}}
		if target := d.strataTarget(); target.variant != want || (target.reason == "") != (want != "") {
			t.Fatal(driver, target)
		}
	}
	d.Host = releaseHost{GPUs: []hostprobe.GPUInfo{{Vendor: "AMD", ComputeCap: "gfx1201"}}}
	target := d.strataTarget()
	if target.matches(strataPackage{Backend: "hip", Archs: []string{"gfx1100"}}) || !target.matches(strataPackage{Backend: "hip", Archs: []string{"gfx1200", "gfx1201"}}) {
		t.Fatal(target)
	}
	d.HostArch = "arm64"
	if d.strataTarget().reason != strataPlatformReason {
		t.Fatal("不应在 arm64 上提供 Strata 在线安装")
	}
}

func TestStrataCUDAArchitectures(t *testing.T) {
	d := testDownloader(t)
	d.Host = releaseHost{GPUs: []hostprobe.GPUInfo{{Vendor: "NVIDIA", DriverVersion: "580.65", ComputeCap: "6.1"}}}
	target := d.strataTarget()
	for arch, ok := range map[string]bool{"sm_60": true, "sm_61": true, "sm_62": false, "sm_52": false, "compute_52": true, "compute_89": false} {
		if target.matches(strataPackage{Backend: "cuda", Variant: "cuda12", Archs: []string{arch}}) != ok {
			t.Error(arch)
		}
	}
	base, _ := url.Parse("https://github.com/Niko1221/Strata/releases/download/v0.2.41/strata-feed.json")
	f := strataFeed{base: base}
	for _, pair := range [][3]string{{"cuda13", "sm_75", "580.65"}, {"cuda12", "sm_61", "575.51"}} {
		p := strataPackage{Version: "0.1.93", Platform: "linux-x86_64", URL: pair[0] + ".tar.gz", SHA256: strings.Repeat("a", 64), Size: 128, Backend: "cuda", Variant: pair[0], Archs: []string{pair[1], "sm_86"}}
		p.MinDriver.NVIDIA = pair[2]
		f.Engine.Packages = append(f.Engine.Packages, p)
	}
	for cc, want := range map[int]string{61: "cuda12", 89: "cuda13"} {
		target.caps = []int{cc}
		if a, _, err := d.strataAsset(f, target, "strata-engine"); err != nil || a.Name != want+".tar.gz" {
			t.Error(cc, a, err)
		}
	}
}

func TestStrataPackagesOneTimeout(t *testing.T) {
	d, _ := strataTestDownloader(t, "")
	v := FrameworkVersion{Framework: FrameworkStrata, InstallRoot: t.TempDir(), Source: map[string]any{"release": "v0.2.41"}}
	hits := 0
	d.HTTPClient.Transport = releaseTransport(func(_ http.ResponseWriter, r *http.Request) { hits++; <-r.Context().Done() })
	synctest.Test(t, func(t *testing.T) {
		start := time.Now()
		_, _, err := d.StrataEnginePackages(t.Context(), v, StrataShapes())
		if err == nil || hits != 1 || time.Since(start) > 35*time.Second {
			t.Fatal(err, hits, time.Since(start))
		}
	})
}

package framework

import (
	"net/http"
	"strings"
	"testing"
	"testing/synctest"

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

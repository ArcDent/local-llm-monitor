package web_test

import (
	"io/fs"
	"strings"
	"testing"

	"local-llm-monitor/web"
)

func TestDistFSContainsIndexHTML(t *testing.T) {
	data, err := fs.ReadFile(web.DistFS, "index.html")
	if err != nil {
		t.Fatalf("read embedded index.html: %v", err)
	}
	if !strings.Contains(string(data), "local-llm-monitor") {
		t.Fatalf("embedded index.html missing expected title")
	}
}

// 静态服务找不到文件时会回首页，图标丢了也不会报 404，所以直接查产物。
func TestDistFSContainsFavicon(t *testing.T) {
	icon, err := fs.ReadFile(web.DistFS, "favicon.svg")
	if err != nil {
		t.Fatalf("read embedded favicon.svg: %v", err)
	}
	if !strings.HasPrefix(string(icon), "<svg ") {
		t.Fatalf("embedded favicon.svg is not an SVG")
	}
	page, err := fs.ReadFile(web.DistFS, "index.html")
	if err != nil {
		t.Fatalf("read embedded index.html: %v", err)
	}
	if !strings.Contains(string(page), `href="/favicon.svg"`) {
		t.Fatalf("embedded index.html does not link favicon.svg")
	}
}

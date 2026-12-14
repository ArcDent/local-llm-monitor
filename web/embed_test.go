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

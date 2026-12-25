package takeover_test

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/api"
	"local-llm-monitor/internal/entry"
	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/platform"
	"local-llm-monitor/internal/strata"
	"local-llm-monitor/internal/takeover"
)

func TestManagementSwitchRestore(t *testing.T) {
	sw := takeover.SwitchFixture(t)
	m := &entry.Manager{Store: sw.Store, Paths: platform.Paths{DataDir: t.TempDir()}}
	actions := api.Actions{Entry: m, Instances: sw.Instances, LaunchWithReservation: func(ctx context.Context, id string, _ bool, start func(context.Context, string, string) (instance.RuntimeStatus, error)) (instance.RuntimeStatus, error) {
		return start(ctx, id, "")
	}}
	h := api.New(api.Deps{Actions: actions, Registry: sw.Registry, Switcher: sw, Strata: &strata.Manager{}, Downloader: &framework.Downloader{}}).Control()
	call := func(method, path, body string, status int) map[string]any {
		t.Helper()
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(method, "/api/v1"+path, strings.NewReader(body)))
		var obj map[string]any
		if json.Unmarshal(w.Body.Bytes(), &obj) != nil || w.Code != status || strings.Contains(w.Body.String(), "fake-secret") {
			t.Fatalf("%s 返回 %d：%v", path, w.Code, obj["error"])
		}
		return obj
	}
	p := call("POST", "/takeover/preview", `{"unit_name":"old.service"}`, 200)
	if p["blockers"] == nil || p["differences"] == nil || p["ignored"] == nil {
		t.Fatal("未返回预览列表")
	}
	body := `{"preview_id":"` + p["preview_id"].(string) + `","health_timeout_sec":2}`
	for _, action := range []string{"switch", "restore"} {
		j := call("POST", "/takeover/"+action, body, 202)
		id := j["id"].(string)
		if j["state"] != "running" {
			t.Fatal(j)
		}
		for deadline := time.Now().Add(5 * time.Second); j["state"] == "running" && time.Now().Before(deadline); {
			time.Sleep(5 * time.Millisecond)
			j = call("GET", "/tasks/"+id, "", 200)
		}
		if j["state"] != "done" {
			t.Fatal(j)
		}
		if action == "switch" {
			out := call("POST", "/instances/old/change-port", `{"start":true}`, 200)
			if out["state"] != "running" || out["revision_pending"] != false {
				t.Fatalf("换端口并启动后，状态为 %v，等待重启生效为 %v", out["state"], out["revision_pending"])
			}
		}
		body = `{"task_id":"` + id + `"}`
	}
}

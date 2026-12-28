package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/entry"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/telemetry"
)

func TestManagementConfig(t *testing.T) {
	a, v, model, live := recommendationAPI(t)
	ctx := t.Context()
	m := &managementUnits{ready: make(chan struct{})}
	locker := instance.NewOpLocker()
	dir := t.TempDir()
	a.Instances = instance.NewService(instance.Deps{Store: a.Store, Registry: a.Registry, Manager: m, UnitDir: dir, Locker: locker, ToolBinaryPath: "/bin/tool",
		ReadCmdline: func(uint32) ([]string, error) { return m.argv, nil },
		TailLogs:    func(context.Context, string) (string, error) { return "", nil },
		HTTPClient:  &http.Client{Transport: apiReleaseTransport(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(200) })},
	})
	a.Entry = &entry.Manager{Store: a.Store, Instances: a.Instances, Units: m, Locker: locker, Paths: a.FrameworksDir.Paths}
	command := func(port int) {
		plan, err := a.Instances.LaunchPlan(instance.InstanceConfig{Name: "demo", FrameworkVersionID: v.ID, ModelPath: model, ListenHost: "127.0.0.1", ListenPort: port, Args: []instance.ArgEntry{{Flag: "--metrics"}}}, v)
		if err != nil {
			t.Fatal(err)
		}
		m.argv = append([]string{plan.BinaryPath}, plan.Args...)
	}
	command(18000)
	h := a.management().Control()
	request := func(method, path string, body any) *httptest.ResponseRecorder {
		var b bytes.Buffer
		if body != nil {
			json.NewEncoder(&b).Encode(body)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(method, "/api/v1/instances"+path, &b))
		return w
	}
	call := func(method, path string, body any, want int) object {
		t.Helper()
		w := request(method, path, body)
		var data object
		if w.Code != want || (want == 204 && w.Body.Len() != 0) || (want != 204 && json.Unmarshal(w.Body.Bytes(), &data) != nil) || strings.Contains(w.Body.String(), "synthetic-value") {
			t.Fatalf("%s %s 状态 %d，预期 %d，或内容不符合约定：%v", method, path, w.Code, want, data["error"])
		}
		return data
	}
	create := object{"config": object{"name": "demo", "framework_version_id": v.ID, "model_path": model, "listen_host": "0.0.0.0", "env": []object{{"key": "HF_TOKEN", "value": "synthetic-value"}}}}
	preview := call("POST", "/preview", create, 200)
	a.LiveGPU.Update(telemetry.LiveGPUSnapshot{})
	if out := call("POST", "", create, 409); out["code"] != "resource_changed" || len(out["details"].(object)) != 3 || len(a.pendingLaunches) > 0 {
		t.Fatal(out)
	}
	live.UpdatedAt = time.Now().UnixMilli()
	a.LiveGPU.Update(live)
	create["ignore_resource_warning"] = true
	start := time.Now()
	summary := call("POST", "", create, 200)
	close(m.ready)
	id := summary["id"].(string)
	if time.Since(start) > 2*time.Second || summary["state"] != "starting" || len(a.pendingLaunches) != 1 || a.pendingLaunches[0].instanceID != id {
		t.Fatal("新建时未立即返回或未共用预留", summary)
	}
	for deadline := time.Now().Add(3 * time.Second); a.Instances.HasActiveLaunch(id) && time.Now().Before(deadline); {
		time.Sleep(time.Millisecond)
	}
	if !m.active.Load() || summary["address"] != "127.0.0.1:18000" || !reflect.DeepEqual(summary["model_ids"], []any{"demo"}) || !reflect.DeepEqual(preview, call("GET", "/"+id+"/command", nil, 200)) {
		t.Fatal(summary)
	}
	read := func() object { return call("GET", "/demo/config", nil, 200) }
	const path = "/demo/config"
	original := read()
	base := original["base_revision_id"]
	cfg := original["config"].(object)
	policy := cfg["restart_policy"].(object)
	if policy["start_limit_interval_sec"] != 945.0 || cfg["env"].([]any)[0].(object)["value"] != "[已隐藏]" || cfg["documentation"] == nil || cfg["companion_paths"] == nil || len(cfg) != 15 {
		t.Fatal(cfg)
	}
	if call("PATCH", path, original, 200)["current_revision_id"] != base || !reflect.DeepEqual(read(), original) {
		t.Fatal("原样保存改变了配置或修订")
	}
	patch := object{"base_revision_id": base, "config": object{"restart_policy": object{"restart_sec": 22}}, "summary": "调整间隔"}
	unit := filepath.Join(dir, "llm-demo.service")
	data, err := os.ReadFile(unit)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(unit, append(data, []byte("# manual\n")...), 0600); err != nil {
		t.Fatal(err)
	}
	manualErr := call("PATCH", path, patch, 409)
	details, _ := manualErr["details"].(object)
	diff, _ := details["diff"].(string)
	if manualErr["code"] != "manual_edit" || !strings.Contains(diff, "# manual") {
		t.Fatal("没有拒绝手改的服务文件或缺少差异内容", manualErr)
	}
	patch["overwrite_manual_edit"] = true
	second := call("PATCH", path, patch, 200)["current_revision_id"]
	policy["restart_sec"] = 22.0
	stored, err := a.Instances.Get(ctx, id)
	if err != nil || stored.Config.Env[0].Value != "synthetic-value" || !reflect.DeepEqual(read()["config"], cfg) || m.generation.Load() != 1 {
		t.Fatal("只改重启间隔时其他字段被改了或重启了进程", err)
	}
	revs := call("GET", "/demo/revisions", nil, 200)["revisions"].([]any)
	if len(revs) != 2 || revs[0].(object)["id"] != second || revs[0].(object)["summary"] != "调整间隔" || revs[1].(object)["started_ok"] != true {
		t.Fatal(revs)
	}
	for _, out := range []object{call("PATCH", path, patch, 409), call("POST", "/demo/rollback", object{"base_revision_id": base, "revision_id": base}, 409), call("DELETE", "/demo?base_revision_id="+base.(string), nil, 409)} {
		if out["code"] != "revision_conflict" {
			t.Fatal(out)
		}
	}
	done := make(chan *httptest.ResponseRecorder, 2)
	for _, desc := range []string{"a", "b"} {
		go func() {
			done <- request("PATCH", path, object{"base_revision_id": second, "config": object{"description": desc}})
		}()
	}
	a1, a2 := <-done, <-done
	if a1.Code == 409 {
		a1, a2 = a2, a1
	}
	if a1.Code != 200 || a2.Code != 409 {
		t.Fatal(a1.Code, a2.Code)
	}
	for _, env := range [][]object{{{"key": "HF_TOKEN", "value": "replacement"}}, {}} {
		call("PATCH", path, object{"base_revision_id": read()["base_revision_id"], "config": object{"env": env, "description": ""}}, 200)
		updated, err := a.Instances.Get(ctx, id)
		if err != nil || len(updated.Config.Env) != len(env) || len(env) > 0 && updated.Config.Env[0].Value != "replacement" || updated.Config.Description != "" {
			t.Fatal("替换或清空环境变量失败", err)
		}
	}
	if !reflect.DeepEqual(read()["config"].(object)["env"], []any{}) {
		t.Fatal("清空列表后应返回空数组")
	}
	rollback := func(target object) object {
		target["base_revision_id"] = read()["base_revision_id"]
		return call("POST", "/demo/rollback", target, 200)
	}
	rollback(object{"revision_id": second})
	if !reflect.DeepEqual(read()["config"], cfg) {
		t.Fatal("没有恢复到指定修订")
	}
	last := rollback(object{"last_healthy": true})
	policy["restart_sec"] = 15.0
	if !reflect.DeepEqual(read()["config"], cfg) || last["state"] != "running" || m.generation.Load() != 2 {
		t.Fatal("没有恢复到上次正常运行的修订", last)
	}
	items := []object{{"instance": "demo", "base_revision_id": last["current_revision_id"], "autostart": true, "start_order": 2}}
	order := call("PUT", "/autostart-order", object{"items": items}, 200)["instances"].([]any)
	if order[0].(object)["autostart"] != true || read()["config"].(object)["start_order"] != 2.0 {
		t.Fatal(order)
	}
	command(18001)
	changed := call("POST", "/demo/change-port", object{"start": false}, 200)
	if changed["address"] != "127.0.0.1:18001" {
		t.Fatal(changed)
	}
	command(18002)
	other := stored.Config
	other.Name, other.ListenPort = "other", 18002
	if _, err := a.Instances.Create(ctx, other, "第二个"); err != nil {
		t.Fatal(err)
	}
	const models = "/other/model-ids"
	ids := object{"model_ids": []string{"DEMO"}}
	call("PUT", "/demo/display-name", object{"display_name": "日常"}, 200)
	for _, owner := range []string{"", "other", "missing"} {
		if owner != "" {
			ids["move"] = object{"demo": owner}
		}
		out := call("PUT", models, ids, 409)
		if out["code"] != "model_id_taken" || !reflect.DeepEqual(out["details"].(object)["taken"], []any{object{"instance_id": id, "instance_name": "demo", "model_id": "demo"}}) {
			t.Fatal(out)
		}
	}
	ids["move"] = object{"demo": "demo"}
	if call("PUT", models, ids, 200)["model_ids"].([]any)[0] != "demo" {
		t.Fatal("没有沿用原标识")
	}
	ids["move"] = object{"demo": "other"}
	call("PUT", "/demo/model-ids", ids, 200)
	if !m.active.Load() {
		t.Fatal("删除前应该还在运行")
	}
	call("DELETE", "/demo?base_revision_id="+changed["current_revision_id"].(string), nil, 204)
	if got, err := a.Entry.ModelIDs(ctx, id); err != nil || len(got) > 0 || m.active.Load() {
		t.Fatal("没有停止实例或释放标识", got, err)
	}
	if _, err := os.Stat(model); err != nil {
		t.Fatal("删除了模型权重", err)
	}
	call("GET", path, nil, 404)
}

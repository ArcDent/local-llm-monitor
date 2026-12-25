package httpapi

import (
	"context"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"local-llm-monitor/internal/entry"
	"local-llm-monitor/internal/forward"
	"local-llm-monitor/internal/instance"
)

func TestEntryRoutes(t *testing.T) {
	a, call, i, binary := managedAPI(t)
	ctx := t.Context()
	endpoint := "/api/instances/" + i.ID
	if call("GET", "/api/forward", nil, 400)["error"] != noEntry.Error() {
		t.Fatal("缺少转发入口管理时没有说明原因")
	}
	paths := a.FrameworksDir.Paths
	units := &launchAPIManager{argv: []string{binary, "--model", "/demo.gguf", "--host", "127.0.0.1", "--port", "8123"}}
	locker := instance.NewOpLocker()
	free := true
	a.Instances = instance.NewService(instance.Deps{Store: a.Store, Registry: a.Registry, Manager: units, Locker: locker, ToolBinaryPath: "/bin/tool", UnitDir: filepath.Join(filepath.Dir(binary), "units"),
		ReservedListeners: func(ctx context.Context) ([]string, string, error) { return ReservedListeners(ctx, a.Store, 8765) },
		CheckPortFree:     func(string, int) (bool, error) { return free, nil }, TailLogs: func(context.Context, string) (string, error) { return "", nil },
	})
	a.Entry = &entry.Manager{Store: a.Store, Instances: a.Instances, Units: units, Locker: locker, Paths: paths, Binary: "/bin/tool"}
	if err := a.Store.SetSetting(ctx, "remote", `{"enabled":true,"listen":"127.0.0.1:9000"}`); err != nil {
		t.Fatal(err)
	}
	for _, addr := range []string{localAddr, "127.0.0.1:9000", "127.0.0.1:8123"} {
		v := call("PUT", "/api/forward", object{"config": entry.Config{Enabled: true, Listen: addr}}, 409)
		if v["code"] != "conflict" {
			t.Fatal(v)
		}
	}
	if call("PUT", "/api/forward", object{"config": entry.Config{Enabled: true, Listen: "0.0.0.0:8000"}}, 400)["code"] != "tls_required" {
		t.Fatal("允许未加密的监听")
	}
	v := call("GET", "/api/forward", nil, 200)
	if v["status"] != nil || v["service"] != "stopped" || v["suggested_listen"] != "127.0.0.1:8000" {
		t.Fatal(v)
	}
	call("PUT", endpoint+"/models", object{"model_ids": []string{"one"}}, 200)
	v = call("PUT", endpoint+"/models", object{"model_ids": []string{"other"}, "base_model_ids": []string{"stale"}}, 409)
	if v["code"] != "revision_conflict" || v["error"] != "模型标识刚在别处改过，请重新读取后再提交" {
		t.Fatal(v)
	}
	v = call("POST", "/api/forward/adopt", object{"instance_id": i.ID, "base_revision_id": "stale", "model_ids": []string{"one"}}, 409)
	if v["code"] != "revision_conflict" || v["error"] != "生产实例的配置刚在别处改过，请重新核对后再接过地址" {
		t.Fatal(v)
	}
	call("PUT", endpoint+"/display-name", object{"display_name": "日常"}, 200)
	path := forward.NewPaths(paths.DataDir, paths.RuntimeDir).Table
	table, err := forward.ReadTable(path)
	if err != nil || len(table.Targets) != 1 || table.Targets[0].Label != "日常" || table.Revision != 2 {
		t.Fatal(table, err)
	}
	free = false
	if call("POST", endpoint+"/start", nil, 409)["code"] != "port_in_use" {
		t.Fatal("没有端口占用提示")
	}
	free = true
	cfg := i.Config
	cfg.Name, cfg.ListenPort = "second", 0
	preview := call("POST", "/api/instances/preview", object{"config": cfg}, 200)
	if !strings.Contains(preview["command"].(string), `"--port" "18000"`) {
		t.Fatal(preview)
	}
	units.argv[6] = "18000"
	v = call("POST", "/api/instances", object{"config": cfg, "model_ids": []string{"ONE"}}, 409)
	if v["code"] != "model_id_taken" || !reflect.DeepEqual(v["taken"], []any{object{"model_id": "one", "label": "日常", "instance_id": i.ID}}) {
		t.Fatal(v)
	}
	v = call("POST", "/api/instances", object{"config": cfg, "model_ids": []string{"two"}}, 200)
	if !reflect.DeepEqual(v["model_ids"], []any{"two"}) {
		t.Fatal(v)
	}
	second := "/api/instances/" + v["instance"].(object)["ID"].(string)
	call("PUT", second+"/models", object{"model_ids": []string{"one"}, "move": true}, 400)
	v = call("PUT", second+"/models", object{"model_ids": []string{"new", "ONE"}, "move": object{"one": "previous"}}, 409)
	if v["code"] != "model_id_taken" || v["taken"].([]any)[0].(object)["model_id"] != "one" || !reflect.DeepEqual(call("GET", second, nil, 200)["model_ids"], []any{"two"}) {
		t.Fatal("归属已变时应拒绝整组修改", v)
	}
	v = call("PUT", second+"/models", object{"model_ids": []string{"ONE"}, "move": object{"one": i.ID}}, 200)
	if !reflect.DeepEqual(v["model_ids"], []any{"one"}) {
		t.Fatal("换给其他实例时应沿用原来的大小写", v)
	}
	if !reflect.DeepEqual(call("GET", endpoint, nil, 200)["model_ids"], []any{}) {
		t.Fatal("换给其他实例后仍有标识")
	}
	units.argv[6] = "18001"
	v = call("POST", second+"/port", object{"start": true}, 200)
	if v["revisions"] != nil || v["status"].(object)["State"] != "failed" || v["instance"].(object)["Config"].(object)["ListenPort"] != float64(18001) {
		t.Fatal(v)
	}
	if call("GET", second, nil, 200)["revisions"].([]any)[0].(object)["Summary"] != "换到端口 18001" {
		t.Fatal("修订摘要不符")
	}
	call("DELETE", second, nil, 200)
	table, err = forward.ReadTable(path)
	if err != nil || len(table.Targets) != 0 {
		t.Fatal(table, err)
	}
	call("PUT", "/api/forward", object{"config": entry.Config{Listen: "0.0.0.0:8000", KeyFile: "missing"}}, 200)
	// 用普通文件代替数据目录，让写表失败，标识仍应保存。
	a.Entry.Paths.DataDir = binary
	call("PUT", endpoint+"/models", object{"model_ids": []string{"saved"}}, 200)
	if !reflect.DeepEqual(call("GET", endpoint, nil, 200)["model_ids"], []any{"saved"}) {
		t.Fatal("写表失败丢失了模型标识")
	}
}

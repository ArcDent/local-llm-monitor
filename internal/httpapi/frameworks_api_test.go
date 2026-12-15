package httpapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/unitgen"
)

func apiSession(t *testing.T, a *Server, scope string) func(string, string, any, int) object {
	t.Helper()
	var session auth.Session
	var bearer string
	var err error
	if scope == auth.Local {
		session, bearer, err = a.Auth.ExchangeLoginCode(a.Auth.IssueLoginCode())
	} else {
		var token string
		token, err = a.Auth.EnableRemoteToken(t.Context())
		if err == nil {
			session, bearer, err = a.Auth.LoginWithToken(t.Context(), scope, token)
		}
	}
	if err != nil {
		t.Fatal(err)
	}
	h := a.Handler(scope, RemoteConfig{Listen: localAddr})
	return func(method, path string, body any, status int) object {
		t.Helper()
		raw, _ := json.Marshal(body)
		w := request(h, localAddr, method, path, string(raw), bearer, a.Auth.IssueCSRF(session.ID), "http://"+localAddr)
		if w.Code != status {
			t.Fatalf("%s %s 返回 %d，预期 %d，错误为 %s", method, path, w.Code, status, w.Body.String())
		}
		return expect(t, w, status)
	}
}

func TestDashboardSettingsAndFrameworkEndpoints(t *testing.T) {
	a := testAPI(t)
	local, remote := apiSession(t, a, auth.Local), apiSession(t, a, auth.Remote)
	const charts = "/api/settings/dashboard-charts"
	if !reflect.DeepEqual(local("GET", charts, nil, 200)["hidden"], []any{}) {
		t.Fatal("缺省隐藏列表不是空数组")
	}
	all := strings.Fields("generation_throughput prompt_throughput requests_processing requests_queued kv_ratio ttft itl vram memory cpu gpu power temp")
	saved := remote("PUT", charts, object{"hidden": append(all, "cpu", "vram")}, 200)
	if !reflect.DeepEqual(local("GET", charts, nil, 200), saved) || !reflect.DeepEqual(saved["hidden"], stringsToAny(all)) {
		t.Fatal(saved)
	}
	for _, bad := range []object{{"hidden": []string{"invalid"}}, {"hidden": []string{}, "other": true}, {"hidden": nil}, {}} {
		if local("PUT", charts, bad, 400)["code"] != "bad_request" {
			t.Fatal(bad)
		}
	}
	local("PUT", charts, object{"hidden": []string{}}, 200)
	if !reflect.DeepEqual(remote("GET", charts, nil, 200)["hidden"], []any{}) {
		t.Fatal("清空失败")
	}
	const dir = "/api/frameworks/dir"
	target := filepath.Join(a.FrameworksDir.Paths.DataDir, "custom")
	if remote("PUT", dir, object{"dir": target}, 200)["is_custom"] != true || local("GET", dir, nil, 200)["dir"] != target {
		t.Fatal("未保存框架目录")
	}
	if remote("GET", "/api/frameworks/discover", nil, 200)["truncated"] != false {
		t.Fatal("扫描超时")
	}
	local("PUT", dir, object{"dir": ""}, 200)
	if remote("GET", dir, nil, 200)["is_custom"] != false {
		t.Fatal("未恢复默认目录")
	}
	const downloads = "/api/frameworks/downloads"
	if !reflect.DeepEqual(remote("GET", downloads, nil, 200)["jobs"], []any{}) {
		t.Fatal("任务列表不是空数组")
	}
	if remote("POST", downloads, object{"tag": "b1", "asset_id": 42, "url": "https://github.com"}, 400)["code"] != "bad_request" {
		t.Fatal("接受了客户端 URL")
	}
	a.Downloader.HTTPClient = &http.Client{Transport: apiReleaseTransport(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/asset" {
			<-r.Context().Done()
			return
		}
		fmt.Fprintf(w, `[{"tag_name":"b1","assets":[{"id":42,"name":"llama-b1-bin-linux-x64.zip","size":1,"digest":"sha256:%064d","browser_download_url":"https://%s/asset"}]}]`, 0, r.Host)
	})}
	const releases = "/api/frameworks/releases"
	if remote("GET", releases, nil, 200)["cached"] != false || local("GET", releases, nil, 200)["cached"] != true || remote("GET", releases+"?refresh=1", nil, 200)["cached"] != false {
		t.Fatal("缓存状态不符")
	}
	job := remote("POST", downloads, object{"tag": "b1", "asset_id": 42}, 200)
	if local("DELETE", downloads+"/"+job["id"].(string), nil, 200)["state"] != "cancelled" {
		t.Fatal("下载未取消")
	}
}

type apiReleaseTransport http.HandlerFunc

func (f apiReleaseTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	w := httptest.NewRecorder()
	f(w, r)
	if err := r.Context().Err(); err != nil {
		return nil, err
	}
	return w.Result(), nil
}

func stringsToAny(s []string) []any {
	out := make([]any, len(s))
	for i := range s {
		out[i] = s[i]
	}
	return out
}

type apiManager struct {
	systemd.Manager
	binary string
}

func (m apiManager) VerifyUnit(context.Context, string) error              { return nil }
func (m apiManager) DaemonReload(context.Context) error                    { return nil }
func (m apiManager) EnableUnit(context.Context, string) error              { return nil }
func (m apiManager) DisableUnit(context.Context, string) error             { return nil }
func (m apiManager) StopUnit(context.Context, string, time.Duration) error { return nil }
func (m apiManager) GetUnitProperties(context.Context, string) (systemd.UnitProperties, error) {
	return systemd.UnitProperties{ExecStart: [][]string{{m.binary, "--model", "/demo.gguf", "--host", "127.0.0.1", "--port", "8123"}}}, nil
}

func managedAPI(t *testing.T) (*Server, func(string, string, any, int) object, instance.Instance, string) {
	t.Helper()
	a := testAPI(t)
	remote := apiSession(t, a, auth.Remote)
	dir := t.TempDir()
	binary := filepath.Join(dir, "llama-server")
	if err := os.WriteFile(binary, []byte("#!/bin/sh\necho 'version: 12977'\n"), 0700); err != nil {
		t.Fatal(err)
	}
	v := remote("POST", "/api/frameworks", object{"binary_path": binary}, 200)
	id := v["id"].(string)
	path := "/api/frameworks/" + id
	diff := remote("POST", path+"/refresh?force=1", nil, 200)
	if diff["changed"] != true {
		t.Fatal("强制刷新没有重新探测")
	}
	cat, _ := framework.LoadParamCatalog("llama.cpp")
	a.Instances = instance.NewService(instance.Deps{Store: a.Store, Registry: a.Registry, Catalog: cat, Manager: apiManager{binary: binary}, UnitDir: filepath.Join(dir, "units"), ToolBinaryPath: "/bin/tool"})
	cfg := instance.InstanceConfig{Name: "demo", FrameworkVersionID: id, ModelPath: "/demo.gguf", ListenHost: "127.0.0.1", ListenPort: 8123, WorkingDir: dir}
	i, err := a.Instances.Create(t.Context(), cfg, "创建")
	if err != nil {
		t.Fatal(err)
	}
	return a, remote, i, binary
}

func TestRemoteRenameMatchesLocalRule(t *testing.T) {
	a, remote, i, _ := managedAPI(t)
	local := apiSession(t, a, auth.Local)
	cfg := i.Config
	cfg.Name = "renamed"
	// 已托管实例按固定 unit 命名规则本机与远程均禁止改名，不再触发远程专属 403 local_only。
	localResp := local("PUT", "/api/instances/"+i.ID, object{"config": cfg}, 400)
	remoteResp := remote("PUT", "/api/instances/"+i.ID, object{"config": cfg}, 400)
	if localResp["code"] != "operation_failed" || remoteResp["code"] != "operation_failed" || localResp["error"] != remoteResp["error"] {
		t.Fatalf("本机与远程改名返回不一致: local=%v remote=%v", localResp, remoteResp)
	}
	if !strings.Contains(remoteResp["error"].(string), "不能改名") {
		t.Fatalf("缺少不能改名提示: %v", remoteResp)
	}
}

func TestRemoteBusinessOperations(t *testing.T) {
	_, remote, i, binary := managedAPI(t)
	cfg := i.Config
	path := "/api/frameworks/" + cfg.FrameworkVersionID
	endpoint := "/api/instances/" + i.ID
	cfg.WorkingDir = "/tmp"
	cfg.Env = []unitgen.EnvPair{{Key: "EXAMPLE", Value: "1"}}
	remote("PUT", endpoint, object{"config": cfg}, 200)
	rolledBack := remote("POST", endpoint+"/rollback", object{"revision_id": i.CurrentRevisionID}, 200)
	const order = "/api/instances/autostart-order"
	item := object{"InstanceID": i.ID, "StartOrder": 2, "Autostart": true}
	remote("PUT", order, object{"items": []object{item}}, 400)
	item["BaseRevisionID"] = i.CurrentRevisionID
	if got := remote("PUT", order, object{"items": []object{item}}, 409); got["code"] != "revision_conflict" {
		t.Fatal(got)
	}
	item["BaseRevisionID"] = rolledBack["CurrentRevisionID"]
	remote("PUT", order, object{"items": []object{item}}, 200)
	remote("DELETE", endpoint, nil, 200)
	remote("DELETE", path, nil, 200)
	if _, err := os.Stat(binary); err != nil {
		t.Fatal("删除登记不应删除程序")
	}
	for _, scope := range []string{"local", "remote"} {
		if !reflect.DeepEqual(remote("POST", "/api/settings/tokens/"+scope+"/reset", nil, 200), object{"ok": true}) {
			t.Fatal("重置不应回显令牌")
		}
	}
	remote("GET", "/api/frameworks", nil, 401)
}

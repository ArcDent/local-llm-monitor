package httpapi

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"local-llm-monitor/internal/api"
	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/entry"
	"local-llm-monitor/internal/forward"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/systemd"
)

func TestManagementSettingsUseWebSession(t *testing.T) {
	a := testAPI(t)
	const path = "/api/settings/api"
	const keys = path + "/keys"
	h := a.Handler(auth.Local, RemoteConfig{Listen: localAddr})
	expect(t, request(h, localAddr, "GET", path, "", "", "", ""), 401)
	expect(t, request(h, localAddr, "GET", "/api/alerts", "", "", "", ""), 401)
	sess, token, err := a.Auth.ExchangeLoginCode(a.Auth.IssueLoginCode())
	if err != nil {
		t.Fatal(err)
	}
	const body = `{"name":"test","scope":"read","domains":[]}`
	expect(t, request(h, localAddr, "POST", keys, body, token, "", "http://"+localAddr), 403)
	csrf := a.Auth.IssueCSRF(sess.ID)
	expect(t, request(h, localAddr, "POST", keys, body, token, csrf, "http://wrong"), 403)
	created := expect(t, request(h, localAddr, "POST", keys, body, token, csrf, "http://"+localAddr), 200)
	if created["secret"] == nil {
		t.Fatal("没有给出管理密钥")
	}
	expect(t, request(h, localAddr, "POST", keys, body, token, csrf, "http://"+localAddr), 403)
	expect(t, request(h, localAddr, "GET", "/api/v1/info", "", token, "", ""), 404)
	remote := apiSession(t, a, auth.Remote)
	if v := remote("GET", "/api/alerts", nil, 200); v["complete"] != false || v["checked_at"] != float64(0) {
		t.Fatal(v)
	}
	id := created["key"].(object)["id"].(string)
	remote("PUT", keys+"/"+id, object{"name": "new", "scope": "full"}, 200)
	remote("DELETE", keys+"/"+id, nil, 200)
	if len(remote("GET", path, nil, 200)["keys"].([]any)) != 0 {
		t.Fatal("吊销后仍在列表里")
	}
}

func TestManagementReservedListeners(t *testing.T) {
	a := testAPI(t)
	ctx := t.Context()
	if err := a.Store.SetSetting(ctx, "api", `{"enabled":true,"addresses":["127.0.0.1","100.64.0.10"],"port":18000}`); err != nil {
		t.Fatal(err)
	}
	list, _, err := ReservedListeners(ctx, a.Store, 8765)
	if err != nil || !slices.Contains(list, "100.64.0.10:18000") {
		t.Fatal(list, err)
	}
	svc := instance.NewService(instance.Deps{Store: a.Store, ReservedListeners: func(ctx context.Context) ([]string, string, error) { return ReservedListeners(ctx, a.Store, 8765) }})
	if p, err := svc.FreePort(ctx, 18000, 18010); err != nil || p != 18001 {
		t.Fatal(p, err)
	}
	if err := svc.CheckEntryListen(ctx, "127.0.0.1:18000", ""); err == nil || err.Error() != "和 WebUI 或管理 API 的监听地址 127.0.0.1:18000 冲突，请换一个地址" {
		t.Fatal("统一端口没有正确说明监听地址冲突", err)
	}
	call := apiSession(t, a, auth.Local)
	for _, addr := range []string{"100.64.0.10:18000", "0.0.0.0:18000"} {
		out := call("POST", "/api/settings/remote", RemoteConfig{Enabled: true, Listen: addr}, 409)
		if out["code"] != "conflict" || out["error"] != "和管理 API 的监听地址冲突，请换一个地址或端口" {
			t.Fatal(out)
		}
	}
	if cfg, err := loadRemote(ctx, a.Store); err != nil || cfg.Enabled {
		t.Fatal("冲突后不应修改远程访问设置", cfg, err)
	}
	if err := a.Store.SetSetting(ctx, "forward", `{"enabled":true,"listen":"100.127.254.253:18002"}`); err != nil {
		t.Fatal(err)
	}
	wantAPI := object{"config": api.Config{Enabled: true, Port: 18002, Addresses: []string{"100.127.254.253"}}}
	if out := call("PUT", "/api/settings/api", wantAPI, 409); out["code"] != "conflict" {
		t.Fatal("统一端口开启时管理 API 不应使用它的地址", out)
	}
	if err := a.Store.SetSetting(ctx, "forward", `{"enabled":false,"listen":"100.127.254.253:18002"}`); err != nil {
		t.Fatal(err)
	}
	call("PUT", "/api/settings/api", wantAPI, 200)
	if saved, err := api.Load(ctx, a.Store); err != nil || !saved.Enabled || saved.Port != 18002 {
		t.Fatal("统一端口关闭时管理 API 应能使用它的地址", saved, err)
	}
	a.listeners.bind = func(string, string) (net.Listener, error) {
		ctx, cancel := context.WithCancel(t.Context())
		return idleListener{nil, ctx, cancel}, nil
	}
	if err := a.Start(ctx, 8765); err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	a.Entry = &entry.Manager{Locker: instance.NewOpLocker()}
	const remoteAddr = "127.0.0.1:18003"
	lease, err := a.Entry.Locker.Acquire(instance.ResourceKeys{ListenAddrs: []string{remoteAddr}}, "修改管理 API 监听")
	if err != nil {
		t.Fatal(err)
	}
	var conflict *instance.ConflictError
	if token, err := a.ConfigureRemote(ctx, RemoteConfig{Enabled: true, Listen: remoteAddr}); !errors.As(err, &conflict) || token != "" {
		t.Fatal("地址锁被占用时应返回冲突", token, err)
	}
	if cfg, err := loadRemote(ctx, a.Store); err != nil || cfg.Enabled {
		t.Fatal("地址锁冲突后不应修改远程访问设置", cfg, err)
	}
	lease.Release()
	if token, err := a.ConfigureRemote(ctx, RemoteConfig{Enabled: true, Listen: remoteAddr}); err != nil || token == "" {
		t.Fatal("放开地址锁后应能修改远程访问设置", token, err)
	}
	if cfg, err := loadRemote(ctx, a.Store); err != nil || !cfg.Enabled || cfg.Listen != remoteAddr {
		t.Fatal("放开地址锁后未保存远程访问设置", cfg, err)
	}
}

type managementUnits struct {
	launchAPIManager
	generation atomic.Int32
	active     atomic.Bool
	ready      chan struct{}
}

func (m *managementUnits) StartUnit(ctx context.Context, _ string, _ time.Duration) error {
	select {
	case <-m.ready:
	case <-ctx.Done():
		return ctx.Err()
	}
	m.generation.Add(1)
	m.active.Store(true)
	return nil
}
func (m *managementUnits) StopUnit(context.Context, string, time.Duration) error {
	m.active.Store(false)
	return nil
}
func (m *managementUnits) GetUnitProperties(ctx context.Context, name string) (systemd.UnitProperties, error) {
	p, err := m.launchAPIManager.GetUnitProperties(ctx, name)
	if m.active.Load() {
		p.ActiveState = "active"
		p.InvocationID = strings.Repeat("a", int(m.generation.Load()))
		p.MainPID = 1234
	}
	return p, err
}
func TestManagementLaunchSharesWebReservations(t *testing.T) {
	a, v, model, _ := recommendationAPI(t)
	cfg := instance.InstanceConfig{Name: "demo", FrameworkVersionID: v.ID, ModelPath: model, WorkingDir: filepath.Dir(model), ListenHost: "127.0.0.1", ListenPort: 8123,
		Args: []instance.ArgEntry{{Flag: "--ctx-size", Value: "4096"}, {Flag: "--parallel", Value: "1"}, {Flag: "--metrics"}}}
	plan, err := a.Instances.LaunchPlan(cfg, v)
	if err != nil {
		t.Fatal(err)
	}
	m := &managementUnits{launchAPIManager: launchAPIManager{argv: append([]string{plan.BinaryPath}, plan.Args...)}, ready: make(chan struct{}, 1)}
	free := true
	locker := instance.NewOpLocker()
	a.Instances = instance.NewService(instance.Deps{Store: a.Store, Registry: a.Registry, Manager: m, UnitDir: t.TempDir(), Locker: locker, ToolBinaryPath: "/bin/tool",
		CheckPortFreeForCgroup: func(string, int, string) (bool, error) { return free, nil }, ReadCmdline: func(uint32) ([]string, error) { return m.argv, nil },
		TailLogs: func(context.Context, string) (string, error) { return "", nil }, TailInvocationLogs: func(context.Context, string, string) (string, error) { return "", nil },
		HTTPClient: &http.Client{Transport: apiReleaseTransport(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(200) })},
	})
	a.Entry = &entry.Manager{Store: a.Store, Instances: a.Instances, Units: m, Locker: locker, Paths: a.FrameworksDir.Paths}
	i, err := a.Instances.Create(t.Context(), cfg, "首次保存")
	if err != nil {
		t.Fatal(err)
	}
	free = false
	h := a.management().Control()
	run := func(action string, want int) object {
		t.Helper()
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("POST", "/api/v1/instances/demo/"+action, nil))
		var body object
		if w.Code != want || json.Unmarshal(w.Body.Bytes(), &body) != nil {
			t.Fatalf("%s 返回 %d %s", action, w.Code, w.Body.String())
		}
		return body
	}
	blocked := func(reason string) {
		t.Helper()
		if err := a.Store.Write(t.Context(), func(tx *sql.Tx) error {
			_, err := tx.Exec(`UPDATE instances SET next_start_blocked_reason=? WHERE id=?`, reason, i.ID)
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}
	blocked("配置无效，请核对 api_key=['sk-x', 'sk-y']")
	if out := run("start", 409); out["code"] != "conflict" || out["error"] != "配置无效，请核对 api_key=[已隐藏]" {
		t.Fatal(out)
	}
	blocked("")
	if run("start", 409)["code"] != "port_in_use" || len(a.pendingLaunches) != 0 {
		t.Fatal("没有拦下端口冲突或释放预留")
	}
	free = true
	for n, verb := range []string{"start", "restart"} {
		if run(verb, 200)["state"] != "starting" || len(a.pendingLaunches) != 1 || a.pendingLaunches[0].instanceID != i.ID {
			t.Fatal("没有共用网页启动预留")
		}
		if _, err = forward.ReadTable(forward.NewPaths(a.Entry.Paths.DataDir, a.Entry.Paths.RuntimeDir).Table); err != nil {
			t.Fatal("没有更新转发表", err)
		}
		m.ready <- struct{}{}
		deadline := time.Now().Add(3 * time.Second)
		for a.Instances.HasActiveLaunch(i.ID) && time.Now().Before(deadline) {
			time.Sleep(time.Millisecond)
		}
		if run("start", 200)["state"] != "running" || m.generation.Load() != int32(n+1) {
			t.Fatal("对运行中的生产实例再次启动不应提交作业")
		}
	}
	if run("stop", 200)["state"] != "stopped" || len(a.pendingLaunches) != 0 {
		t.Fatal("停止后没有释放资源预留")
	}
}

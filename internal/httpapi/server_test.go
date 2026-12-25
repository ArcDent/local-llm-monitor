package httpapi

import (
	"context"
	"database/sql"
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

	"local-llm-monitor/internal/api"
	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/platform"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/takeover"
	"local-llm-monitor/internal/telemetry"
	"local-llm-monitor/internal/testutil"
	"local-llm-monitor/internal/unitgen"
)

const localAddr = "127.0.0.1:8765"

func testAPI(t *testing.T) *Server {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	p, _ := platform.ResolvePathsWithEnv(func(key string) string { return filepath.Join(root, key) }, root)
	db, e := store.Open(p.DBPath)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { db.Close() })
	b := telemetry.NewEventBroker(db)
	m, e := auth.NewManager(context.Background(), p, db, b.DisconnectGeneration)
	if e != nil {
		t.Fatal(e)
	}
	cat, _ := framework.LoadParamCatalog("llama.cpp")
	reg := framework.NewRegistry(db, cat)
	dirs := &framework.FrameworkDirManager{Paths: p, Store: db}
	downloader := &framework.Downloader{Dirs: dirs, Registry: reg, HostOS: "linux", HostArch: "amd64"}
	t.Cleanup(downloader.Close)
	return NewServer(Deps{Auth: m, Store: db, Broker: b, Host: hostprobe.NewProber(hostprobe.Config{}), Registry: reg,
		FrameworksDir: dirs, Downloader: downloader, Discoverer: &framework.Discoverer{Dirs: dirs, Registry: reg}, Instances: instance.NewService(instance.Deps{Store: db, Registry: reg, Catalog: cat}), Switcher: takeover.NewSwitcher(takeover.SwitchDeps{DiscoverDeps: takeover.DiscoverDeps{Store: db}})})
}

func request(h http.Handler, addr, method, path, body, bearer, csrf, origin string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, "http://"+addr+path, strings.NewReader(body))
	r.Header.Set("Cookie", "session="+bearer)
	if bearer != "" {
		r.Header.Set("Authorization", "Bearer "+bearer)
	}
	r.Header.Set("X-CSRF-Token", csrf)
	r.Header.Set("Origin", origin)
	r.Header.Set("Forwarded", "for=127.0.0.1")
	r.Header.Set("X-Real-IP", "127.0.0.1")
	r.Header.Set("X-Forwarded-For", "127.0.0.1")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func expect(t *testing.T, w *httptest.ResponseRecorder, status int) map[string]any {
	t.Helper()
	if w.Code != status || w.Header().Get("Set-Cookie") != "" || w.Header().Get("Access-Control-Allow-Origin") != "" || w.Header().Get("X-Frame-Options") != "DENY" || !strings.Contains(w.Header().Get("Content-Security-Policy"), "frame-ancestors 'none'") {
		t.Fatalf("响应状态 %d，预期 %d，或安全响应头不符", w.Code, status)
	}
	var data map[string]any
	json.Unmarshal(w.Body.Bytes(), &data)
	if status >= 400 && (data["error"] == nil || data["code"] == nil) {
		t.Fatal("缺少错误字段")
	}
	return data
}

func TestListenerAuth(t *testing.T) {
	a := testAPI(t)
	h := a.Handler(auth.Local, RemoteConfig{Listen: localAddr})
	origin := "http://" + localAddr
	for _, path := range []string{"/", "/assets/main.js", "/api/host", "/api/events"} {
		for _, bad := range []string{"evil.test:8765", "[::1]:8765", "localhost:80", "127.0.0.1"} {
			expect(t, request(h, bad, "GET", path, "", "", "", ""), 403)
		}
	}
	for _, p := range []string{"/", "/instances/x"} {
		expect(t, request(h, "localhost:8765", "GET", p, "", "", "", ""), 200)
	}
	expect(t, request(h, localAddr, "POST", "/api/host/reprobe", "", "", "", ""), 401)
	for _, p := range []string{"/api/events", "/api/instances", "/api/auth/me"} {
		expect(t, request(h, localAddr, "GET", p, "", "", "", ""), 401)
	}
	code := a.Auth.IssueLoginCode()
	body := `{"code":"` + code + `"}`
	for _, bad := range []string{"", "null", "https://" + localAddr, "http://evil.test"} {
		expect(t, request(h, localAddr, "POST", "/api/auth/login", body, "", "", bad), 403)
	}
	data := expect(t, request(h, localAddr, "POST", "/api/auth/login", body, "", "", origin), 200)
	bearer, csrf := data["session_token"].(string), data["csrf_token"].(string)
	r := httptest.NewRequest("GET", origin+"/api/host", nil)
	r.Header.Set("Cookie", "session_token="+bearer)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	expect(t, w, 401)
	for _, p := range []string{"/api/auth/me", "/api/host", "/api/instances", "/api/frameworks", "/api/settings/remote", "/api/takeover/jobs", "/api/telemetry/range?range=15m&max_points=10", "/api/telemetry/breakdown"} {
		w := request(h, localAddr, "GET", p, "", bearer, "", "")
		expect(t, w, 200)
		for _, secret := range []string{code, bearer, csrf, "token_hash"} {
			if strings.Contains(w.Body.String(), secret) {
				t.Fatal(p)
			}
		}
	}
	for _, method := range []string{"POST", "PUT", "PATCH", "DELETE"} {
		expect(t, request(h, localAddr, method, "/api/auth/csrf", "", bearer, csrf, "http://evil.test"), 403)
	}
	w = request(h, localAddr, "POST", "/api/auth/csrf", "", bearer, csrf, origin)
	rotation := expect(t, w, 200)
	next := w.Header().Get("X-Next-CSRF-Token")
	if next == "" || next == csrf || next != rotation["csrf_token"] {
		t.Fatal("未轮换")
	}
	expect(t, request(h, localAddr, "POST", "/api/auth/logout", "", bearer, csrf, origin), 403)
	expect(t, request(h, localAddr, "POST", "/api/auth/logout", "", bearer, next, origin), 200)
	expect(t, request(h, localAddr, "GET", "/api/host", "", bearer, "", ""), 401)
}

func TestRemoteIsolation(t *testing.T) {
	a := testAPI(t)
	ctx := context.Background()
	token, e := a.Auth.EnableRemoteToken(ctx)
	if e != nil {
		t.Fatal(e)
	}
	h := a.Handler(auth.Remote, RemoteConfig{Listen: "100.64.0.10:443", AllowedHosts: []string{"monitor.test"}, TLSCert: "cert"})
	addr := "monitor.test"
	origin := "https://" + addr
	expect(t, request(h, localAddr, "GET", "/", "", "", "", ""), 403)
	expect(t, request(h, addr, "POST", "/api/auth/login", `{"code":"`+a.Auth.IssueLoginCode()+`"}`, "", "", origin), 401)
	_, local, e := a.Auth.ExchangeLoginCode(a.Auth.IssueLoginCode())
	if e != nil {
		t.Fatal(e)
	}
	expect(t, request(h, addr, "GET", "/api/host", "", local, "", ""), 401)
	data := expect(t, request(h, addr, "POST", "/api/auth/login", `{"token":"`+token+`"}`, "", "", origin), 200)
	b := data["session_token"].(string)
	s, e := a.Auth.ValidateSession(ctx, auth.Remote, b)
	if e != nil {
		t.Fatal(e)
	}
	for _, key := range []string{"binary_path", "env", "framework_version_id", "model_path"} {
		w := request(h, addr, "POST", "/api/takeover/switch", fmt.Sprintf(`{"proposal_id":"a","%s":"hidden-secret"}`, key), b, a.Auth.IssueCSRF(s.ID), origin)
		expect(t, w, 400)
		if strings.Contains(w.Body.String(), "hidden-secret") {
			t.Fatal("错误泄露输入")
		}
	}
	e = a.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO framework_versions(id,framework,version,binary_path,lib_paths_json,binary_digest,
 capabilities_json,unknown_flags_json,probe_status,probe_error,created_at,updated_at) VALUES('v','llama.cpp','1','/bin/llama','[]','','{}','[]','ready','',0,0);
 INSERT INTO instances(id,name,unit_name,framework_version_id,model_path,companion_paths_json,listen_host,listen_port,api_key_file,args_json,env_json,working_dir,restart_policy_json,autostart,start_order,source,original_unit_name,last_unit_rev,last_unit_sha256,created_at,updated_at) VALUES('one','one','llm-one.service','v','m','[]','localhost',8000,'/test/key','[]','[{"Key":"API_KEY","Value":"hidden-secret"}]','/tmp','{}',0,0,'','',1,'',0,0);
 INSERT INTO revisions(id,instance_id,rev_num,summary,config_json,start_succeeded,created_at) VALUES('r','one',1,'','{}',0,0); UPDATE instances SET current_revision_id='r' WHERE id='one';`)
		return err
	})
	if e != nil {
		t.Fatal(e)
	}
	stale := expect(t, request(h, addr, "PUT", "/api/instances/one", `{"config":{},"base_revision_id":"old"}`, b, a.Auth.IssueCSRF(s.ID), origin), 409)
	if stale["code"] != "revision_conflict" || stale["error"] != "实例配置已在其他页面更新，请刷新后重试" {
		t.Fatal(stale)
	}
	w := request(h, addr, "GET", "/api/instances/one/command-preview", "", b, "", "")
	expect(t, w, 200)
	if !strings.Contains(w.Body.String(), "--api-key-file") || strings.Contains(w.Body.String(), "hidden-secret") {
		t.Fatal("预览不符合密钥约定")
	}
}

type streamWriter struct {
	*httptest.ResponseRecorder
	flushed chan struct{}
}

func (w streamWriter) Flush() {
	w.ResponseRecorder.Flush()
	select {
	case w.flushed <- struct{}{}:
	default:
	}
}

func TestStreamReset(t *testing.T) {
	a := testAPI(t)
	ts := time.Now().UnixMilli() - 1000
	ctx := context.Background()
	s, b, err := a.Auth.ExchangeLoginCode(a.Auth.IssueLoginCode())
	if err != nil {
		t.Fatal(err)
	}
	h := a.Handler(auth.Local, RemoteConfig{Listen: localAddr})
	origin := "http://" + localAddr
	ticket := expect(t, request(h, localAddr, "POST", "/api/auth/sse-ticket", "", b, "", origin), 200)["ticket"].(string)
	id, _ := a.Store.EnsureSeries(ctx, "host", "host", "cpu")
	if err = a.Store.InsertSamples2s(ctx, []store.Sample2s{{SeriesID: id, TS: ts, Value: new(1.0)}}); err != nil {
		t.Fatal(err)
	}
	if err := a.Store.Write(ctx, func(tx *sql.Tx) error { _, e := tx.Exec(`INSERT INTO instances(id) VALUES('i')`); return e }); err != nil {
		t.Fatal(err)
	}
	req := store.Request{InstanceID: "i", InvocationID: "run", TaskID: 1, FinishedTS: ts}
	if err := a.Store.InsertRequest(ctx, req); err != nil {
		t.Fatal(err)
	}
	w := streamWriter{httptest.NewRecorder(), make(chan struct{}, 5)}
	done := make(chan struct{})
	path := "/api/events?since=1&ticket=" + ticket
	go func() { defer close(done); h.ServeHTTP(w, httptest.NewRequest("GET", origin+path, nil)) }()
	wait := func(c chan struct{}) {
		select {
		case <-c:
		case <-time.After(2 * time.Second):
			t.Fatal("实时推送超时")
		}
	}
	wait(w.flushed)
	a.Broker.Publish(telemetry.Event{TS: ts, Requests: []store.Request{req}, Metrics: []telemetry.Metric{{Metric: "cpu"}}})
	a.Broker.Publish(telemetry.Event{TS: ts + 1, Requests: []store.Request{req, {InstanceID: "i", InvocationID: "run", TaskID: 2, FinishedTS: ts}}, Metrics: []telemetry.Metric{{Metric: "mem"}}})
	wait(w.flushed)
	wait(w.flushed)
	expect(t, request(h, localAddr, "GET", path, "", b, "", ""), 401)
	_, err = a.Auth.ResetToken(ctx, s.Scope)
	if err != nil {
		t.Fatal(err)
	}
	wait(done)
	if strings.Count(w.Body.String(), `"TaskID":1`) != 1 || strings.Count(w.Body.String(), `"TaskID":2`) != 1 || strings.Count(w.Body.String(), fmt.Sprintf(`"TS":%d`, ts)) != 1 || !strings.Contains(w.Body.String(), fmt.Sprintf(`"TS":%d`, ts+1)) || strings.Contains(w.Body.String(), ticket) {
		t.Fatal("补查与实时流未正确合并")
	}
}

func TestConflictAndDefaultPort(t *testing.T) {
	a := testAPI(t)
	h := a.Handler(auth.Local, RemoteConfig{Listen: "127.0.0.1:80"})
	expect(t, request(h, "localhost:80", "POST", "/api/auth/login", `{"code":"`+a.Auth.IssueLoginCode()+`"}`, "", "", "http://localhost"), 200)
	for code, err := range map[string]error{"manual_edit": &instance.ManualEditError{Report: unitgen.ManualEditReport{Diff: "+RestartSec=9\n+Environment=TOKEN=hidden-secret"}, Diff: "-RestartSec=2\n+WorkingDirectory=/srv/app\n+Environment=API_KEY=hidden-secret"}, "conflict": &instance.ConflictError{Owner: "切换"}} {
		w := httptest.NewRecorder()
		apiError(w, err)
		var obj map[string]any
		json.Unmarshal(w.Body.Bytes(), &obj)
		if w.Code != 409 || obj["code"] != code || strings.Contains(w.Body.String(), "hidden-secret") || code == "manual_edit" && (obj["manual_edit"] == nil || !strings.Contains(obj["manual_edit"].(map[string]any)["Diff"].(string), "RestartSec=9") || !strings.Contains(w.Body.String(), "RestartSec") || !strings.Contains(w.Body.String(), "/srv/app")) {
			t.Fatal(code)
		}
	}
	j := safeJob(takeover.SwitchJob{ErrorMessage: "回退失败，请运行 systemctl --user enable --now llama-chatbot.service，Bearer secret-tok", TailLogs: "line1\nAPI_KEY=super-secret\nline2"})
	if !strings.Contains(j.ErrorMessage, "systemctl --user enable --now llama-chatbot.service") || strings.Contains(j.ErrorMessage, "secret-tok") || !strings.Contains(j.TailLogs, "line2") || strings.Contains(j.TailLogs, "super-secret") {
		t.Fatalf("切换诊断脱敏不符合预期: %+v", j)
	}
}

func TestBreakdownCurrentSamples(t *testing.T) {
	a := testAPI(t)
	ctx := t.Context()
	now := time.Now().UnixMilli()
	a.LiveGPU = &telemetry.LiveGPUStore{}
	a.LiveGPU.Update(telemetry.LiveGPUSnapshot{UpdatedAt: now, Cards: []telemetry.LiveGPUCard{
		{StableID: "A", Monitored: true, TelemetrySupported: true, FreeVRAMBytes: 20, Processes: []telemetry.LiveGPUProcess{{UsedVRAMBytes: 5}}},
		{StableID: "B", Monitored: true, TelemetrySupported: true, FreeVRAMBytes: 30},
	}})
	for _, metric := range []struct {
		kind, id, name string
		n              float64
	}{{"host", "host", "other_vram_bytes", 5}, {"gpu", "0", "vram_free_bytes", 20}, {"gpu", "1", "vram_free_bytes", 30}, {"instance", "one", "memory_bytes", 512}} {
		id, e := a.Store.EnsureSeries(ctx, metric.kind, metric.id, metric.name)
		if e != nil {
			t.Fatal(e)
		}
		if e = a.Store.InsertSamples2s(ctx, []store.Sample2s{{SeriesID: id, TS: now, Value: &metric.n}}); e != nil {
			t.Fatal(e)
		}
	}
	_, b, e := a.Auth.ExchangeLoginCode(a.Auth.IssueLoginCode())
	if e != nil {
		t.Fatal(e)
	}
	h := a.Handler(auth.Local, RemoteConfig{Listen: localAddr})
	w := request(h, localAddr, "GET", "/api/telemetry/breakdown", "", b, "", "")
	obj := expect(t, w, 200)
	if obj["FreeVRAMBytes"] != float64(50) || obj["OtherVRAMBytes"] != float64(5) || !strings.Contains(w.Body.String(), `"MeasuredBytes":512`) {
		t.Fatal("明细没有使用最近一轮采集结果")
	}
}

func TestRestoreMaskedSecrets(t *testing.T) {
	orig := instance.InstanceConfig{
		Env:  []unitgen.EnvPair{{Key: "HF_TOKEN", Value: "real-hf"}, {Key: "CUDA_VISIBLE_DEVICES", Value: "0"}},
		Args: []instance.ArgEntry{{Flag: "--hf-token", Value: "arg-secret"}, {Flag: "--ctx-size", Value: "16384"}, {Flag: "--api-key", Values: []string{"first", "second"}}},
	}
	masked := orig
	masked.Env = append([]unitgen.EnvPair(nil), orig.Env...)
	masked.Args = append([]instance.ArgEntry(nil), orig.Args...)
	clean(&masked)
	if masked.Env[0].Value != "[已隐藏]" || masked.Args[0].Value != "[已隐藏]" || masked.Args[2].Value != "[已隐藏]" || masked.Args[2].Values != nil {
		t.Fatal("敏感字段未脱敏")
	}
	_ = api.RestoreMasked(&masked, orig, false)
	if !reflect.DeepEqual(masked, orig) {
		t.Fatal("未完整恢复已隐藏的参数和环境变量")
	}
	dup := instance.InstanceConfig{Env: []unitgen.EnvPair{{Key: "HF_TOKEN", Value: "first"}, {Key: "HF_TOKEN", Value: "second"}}}
	one := instance.InstanceConfig{Env: []unitgen.EnvPair{{Key: "HF_TOKEN", Value: "[已隐藏]"}}}
	if err := api.RestoreMasked(&one, dup, false); err == nil || !strings.Contains(err.Error(), "有好几项，没法判断要保留哪一个") {
		t.Fatal("同名敏感项数量变化时应报错", err)
	}
	both := instance.InstanceConfig{Env: []unitgen.EnvPair{{Key: "HF_TOKEN", Value: "[已隐藏]"}, {Key: "HF_TOKEN", Value: "[已隐藏]"}}}
	if err := api.RestoreMasked(&both, dup, false); err != nil || !reflect.DeepEqual(both, dup) {
		t.Fatal("同名敏感项未按顺序还原", both, err)
	}
	mixed := instance.InstanceConfig{Args: []instance.ArgEntry{{Flag: "--api-key", Values: []string{"[已隐藏]", "new"}}}}
	if err := api.RestoreMasked(&mixed, orig, false); err == nil {
		t.Fatal("多值参数混入已隐藏占位值时应报错")
	}
}

func TestTokenCountsVisible(t *testing.T) {
	diff := safeDiff(`+Environment="MY_SECRET_TEXT=private hidden-secret"
+ExecStart="llama-server" "--hf-token" "hidden-secret" "--image-min-tokens" "256"`)
	if strings.Contains(diff, "hidden-secret") || !strings.Contains(diff, `"--image-min-tokens" "256"`) {
		t.Fatal(diff)
	}

	for _, flag := range strings.Fields("--image-min-tokens --image-max-tokens --n-predict --tokens") {
		if sensitive(flag) {
			t.Error(flag)
		}
	}
	for _, flag := range strings.Fields("-hft --hf-token --api-key --api-key-file --access-token-a --auth-token-foo --test-token PASSWORD SECRET Bearer TOKEN") {
		if !sensitive(flag) {
			t.Error(flag)
		}
	}
}

type snapshotRunner struct{}

func (snapshotRunner) Run(_ context.Context, name string, _ ...string) ([]byte, error) {
	if name == "nvidia-smi" {
		return testutil.LoadFixture("nvidia-smi.xml")
	}
	return []byte("yes"), nil
}

func gpuTestProber(t *testing.T) *hostprobe.Prober {
	t.Helper()
	return gpuTestProberWithVersion(t, "Linux version test")
}

func gpuTestProberWithVersion(t *testing.T, version string) *hostprobe.Prober {
	t.Helper()
	dir := t.TempDir()
	for name, data := range map[string]string{"version": version, "os-release": "NAME=Linux"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	return hostprobe.NewProber(hostprobe.Config{
		ProcRoot: "../testutil/fixtures", SysRoot: "../testutil/fixtures/sys", Runner: snapshotRunner{},
		System: hostprobe.SystemEnv{User: "test", LingerDir: dir, OSReleasePath: dir + "/os-release", ProcVersionPath: dir + "/version"},
	})
}

func addBreakdownSample(t *testing.T, a *Server, kind, id, metric string, ts int64, value float64) {
	t.Helper()
	sid, err := a.Store.EnsureSeries(t.Context(), kind, id, metric)
	if err != nil {
		t.Fatal(err)
	}
	if err = a.Store.InsertSamples2s(t.Context(), []store.Sample2s{{SeriesID: sid, TS: ts, Value: &value}}); err != nil {
		t.Fatal(err)
	}
}

func TestBreakdownFallbackAndEstimates(t *testing.T) {
	a := testAPI(t)
	ctx := t.Context()
	dir := t.TempDir()
	for name, data := range map[string]string{"model": "weights", "proj": "companion"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	a.Host = gpuTestProber(t)
	snapshot, err := a.Host.ProbeAll(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var free, used uint64
	for _, g := range snapshot.GPUs {
		free += g.FreeVRAMBytes
		for _, proc := range g.Processes {
			used += proc.UsedVRAMBytes
		}
	}
	if free == 0 || used == 0 {
		t.Fatal("测试硬件数据缺失")
	}
	now := time.Now().UnixMilli()
	addBreakdownSample(t, a, "host", "host", "other_vram_bytes", now-7000, 1)
	addBreakdownSample(t, a, "gpu", "0", "vram_free_bytes", now-7000, 2)
	get := func() telemetry.ResourceBreakdown {
		result, e := a.breakdown(ctx)
		if e != nil {
			t.Fatal(e)
		}
		return result.(telemetry.ResourceBreakdown)
	}
	r := get()
	if r.GPUScope.State != "unavailable" || r.FreeVRAMBytes != nil || r.OtherVRAMBytes != nil {
		t.Fatal(r)
	}
	a.LiveGPU = &telemetry.LiveGPUStore{}
	a.LiveGPU.Update(telemetry.LiveGPUSnapshot{UpdatedAt: now, Cards: []telemetry.LiveGPUCard{{
		StableID: snapshot.GPUs[0].StableID, TelemetrySupported: true, Monitored: true, FreeVRAMBytes: 123,
		Processes: []telemetry.LiveGPUProcess{{UsedVRAMBytes: 42}, {InstanceID: "one", UsedVRAMBytes: 8 << 20}},
	}}})
	err = a.Store.Write(ctx, func(tx *sql.Tx) error {
		_, e := tx.Exec(`INSERT INTO instances(id,model_path,working_dir,companion_paths_json,args_json) VALUES('one','model',?,'["proj"]','[{"flag":"--ctx-size","value":"16"},{"flag":"-np","value":"2"},{"flag":"-ngl","value":"all"},{"flag":"-ctk","value":"q8_0"},{"flag":"--cache-type-v","value":"f16"}]')`, dir)
		return e
	})
	if err != nil {
		t.Fatal(err)
	}
	addBreakdownSample(t, a, "host", "host", "other_vram_bytes", now, 42)
	addBreakdownSample(t, a, "instance", "one", "vram_bytes", now, 8<<20)
	r = get()
	v := r.Instances[0].VRAM
	if r.GPUScope.State != "ok" || r.FreeVRAMBytes == nil || *r.FreeVRAMBytes != 123 || r.OtherVRAMBytes == nil || *r.OtherVRAMBytes != 42 {
		t.Fatal(r)
	}
	if !v.Weights.Estimated || v.Weights.Bytes != 16 || !v.KV.Estimated || v.KV.Bytes == 0 || v.KV.Bytes+v.Weights.Bytes+v.OtherOverheadBytes != 8<<20 {
		t.Fatal(r)
	}
	if err = os.Remove(filepath.Join(dir, "model")); err != nil {
		t.Fatal(err)
	}
	v = get().Instances[0].VRAM
	if v.Weights.Estimated || v.KV.Estimated {
		t.Fatal("缺失模型显示为估计值", v)
	}
}

func TestDeleteConflictMessage(t *testing.T) {
	for _, tc := range []struct{ key, owner, message string }{
		{"", "实例正在启动加载中，请等待启动完成后再删除", "实例正在启动加载中，请等待启动完成后再删除"},
		{"unit:demo", "启动 demo", "已有操作正在进行"},
	} {
		err := &instance.ConflictError{Key: tc.key, Owner: tc.owner}
		w := httptest.NewRecorder()
		apiError(w, err)
		var got map[string]string
		if json.Unmarshal(w.Body.Bytes(), &got) != nil || w.Code != 409 || got["error"] != tc.message || got["owner"] != tc.owner || tc.key == "" && err.Error() != tc.owner {
			t.Fatal(err, w.Code, w.Body.String())
		}
	}
}

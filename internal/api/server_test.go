package api

import (
	"context"
	"crypto/tls"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/entry"
	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/modelmeta"
	"local-llm-monitor/internal/platform"
	"local-llm-monitor/internal/recommend"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/strata"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/takeover"
	"local-llm-monitor/internal/telemetry"
	"local-llm-monitor/internal/unitgen"
)

const address = "127.0.0.1:8766"
const settingsPath = "/api/settings/api"
const keyPath = settingsPath + "/keys"
const batch = "00112233445566778899aabbccddeeff"

type units struct {
	systemd.Manager
	properties systemd.UnitProperties
	err        error
	stops      int
	observe    func(string, string, string)
}

func (m *units) WatchStops(_ string, record func(string, string, string)) { m.observe = record }
func (m *units) GetUnitProperties(context.Context, string) (systemd.UnitProperties, error) {
	return m.properties, m.err
}
func (m *units) StopUnit(context.Context, string, time.Duration) error {
	m.stops++
	m.properties = systemd.UnitProperties{ActiveState: "inactive"}
	return nil
}
func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func fixture(t *testing.T) (*Server, *units) {
	t.Helper()
	root := t.TempDir()
	db, err := store.Open(filepath.Join(root, "private", "db"))
	check(t, err)
	t.Cleanup(func() { db.Close() })
	catalog, err := framework.LoadParamCatalog("llama.cpp")
	check(t, err)
	registry := framework.NewRegistry(db, catalog)
	m := &units{properties: systemd.UnitProperties{InvocationID: batch, ActiveState: "active", StartedAt: 1234, ExecStart: [][]string{{"/private-bin", "--private"}}}}
	locker := instance.NewOpLocker()
	svc := instance.NewService(instance.Deps{Store: db, Registry: registry, Manager: m, Locker: locker, TailInvocationLogs: func(context.Context, string, string) (string, error) {
		return "CUDA out of memory\nBearer secret-example\n/private-path", nil
	}})
	paths := platform.Paths{DataDir: root, RuntimeDir: root, SystemdUserDir: root, SecretsDir: filepath.Join(root, "secrets")}
	manager := &entry.Manager{Store: db, Instances: svc, Units: m, Locker: locker, Paths: paths}
	check(t, db.Write(t.Context(), func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO framework_versions VALUES('v','llama.cpp','b13302','/private-bin','[]','test','{}','[]','ready','/private-path api_key=secret-example',1,1)`)
		if err != nil {
			return err
		}
		i := instance.Instance{ID: "i1", DisplayName: "日常", UnitName: "llm-demo.service", CurrentRevisionID: "r1", LastUnitRev: 1, Config: instance.InstanceConfig{
			Name: "demo", FrameworkVersionID: "v", ModelPath: "/private-path/model.gguf", APIKeyFile: "/private-keyfile", WorkingDir: "/private-working-dir", ListenHost: "127.0.0.1", ListenPort: 8123,
			Args: []instance.ArgEntry{{Flag: "--private", Value: "hidden-value"}}, Env: []unitgen.EnvPair{{Key: "PRIVATE_ENV", Value: "hidden-value"}},
		}}
		if err = instance.RecordRevision(t.Context(), tx, i, "首次保存"); err != nil {
			return err
		}
		_, err = tx.Exec(`INSERT INTO model_ids VALUES('chat','i1',1);
   INSERT INTO switch_jobs(id,direction,source_unit,target_unit,source_was_enabled,listen_host,listen_port,state,step,error_message,tail_logs,created_at,updated_at,finished_at)
   VALUES('task','switch','old.service','llm-demo.service',1,'127.0.0.1',8123,'completed','verify','Bearer secret-example','/private-path',1,2,2)`)
		return err
	}))
	s := New(Deps{Version: "v-test", Store: db, Registry: registry, LiveGPU: &telemetry.LiveGPUStore{}, Broker: telemetry.NewEventBroker(db),
		WebListeners: func(context.Context) ([]string, error) { return []string{"127.0.0.1:8765", "[::]:8777"}, nil },
		Snapshot: func() hostprobe.HostSnapshot {
			return hostprobe.HostSnapshot{Ready: true, CPU: hostprobe.CPUInfo{Model: "cpu", LogicalThreads: 8}, Memory: hostprobe.MemoryInfo{TotalBytes: 1000, AvailableBytes: 500}}
		},
		Diagnose: func(ctx context.Context, i instance.Instance, st instance.RuntimeStatus) recommend.OOMDiagnosis {
			if !st.TailLogsFromInvocation {
				st.TailLogs, _ = svc.InvocationLogsStrict(ctx, i.UnitName, st.InvocationID)
			}
			return recommend.DiagnoseOOM(recommend.OOMDiagnoseInput{Logs: st.TailLogs})
		},
		Actions: Actions{Instances: svc, Entry: manager, ClearReservation: func(string) {}, LaunchWithReservation: func(_ context.Context, id string, restart bool, _ func(context.Context, string, string) (instance.RuntimeStatus, error)) (instance.RuntimeStatus, error) {
			if id != "i1" {
				t.Fatal("没有按编号启动")
			}
			m.properties.ActiveState, m.properties.InvocationID = "active", batch
			return instance.RuntimeStatus{State: "running"}, nil
		}},
		Switcher: takeover.NewSwitcher(takeover.SwitchDeps{DiscoverDeps: takeover.DiscoverDeps{Store: db}}), Downloader: &framework.Downloader{}, Strata: &strata.Manager{},
	})
	t.Cleanup(func() { s.mu.Lock(); s.reconcile(Config{}, nil); s.mu.Unlock(); s.drains.Wait() })
	return s, m
}
func call(h http.Handler, method, path, body, token, host string, headers ...string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Host = host
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	for _, k := range headers {
		req.Header.Add(k, "")
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	return w
}
func expect(t *testing.T, w *httptest.ResponseRecorder, status int, code string) object {
	t.Helper()
	var body object
	check(t, json.Unmarshal(w.Body.Bytes(), &body))
	if w.Code != status || code != "" && (body["code"] != code || body["error"] == nil) {
		t.Fatalf("应返回 %d %s，得到 %d %v", status, code, w.Code, body["code"])
	}
	if w.Header().Get("Cache-Control") != "no-store" || w.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatal("不能缓存或允许网页跨站请求")
	}
	return body
}
func issue(t *testing.T, s *Server, name, scope string, domains ...string) (string, string) {
	t.Helper()
	data, err := json.Marshal(keyInput{name, scope, domains})
	check(t, err)
	out := expect(t, call(s.Control(), "POST", keyPath, string(data), "", "ctl"), 200, "")
	token, id := out["secret"].(string), out["key"].(object)["id"].(string)
	if !regexp.MustCompile(`^llmon_[a-z0-9]{8}_[A-Za-z0-9_-]{43}$`).MatchString(token) || token[6:14] != id {
		t.Fatal("管理密钥格式不对")
	}
	return token, id
}
func journal(t *testing.T, script string) {
	t.Helper()
	dir := t.TempDir()
	check(t, os.WriteFile(filepath.Join(dir, "journalctl"), []byte("#!/bin/sh\n"+script), 0700))
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
}
func TestOperationsDocumented(t *testing.T) {
	data, err := os.ReadFile("../../docs/api-reference.md")
	check(t, err)
	doc := string(data)
	for _, op := range Operations {
		key := "`" + op.Method + " " + op.Path
		if !strings.Contains(doc, key+"`") && !strings.Contains(doc, key+"?") {
			t.Errorf("docs/api-reference.md 缺少 %s %s", op.Method, op.Path)
		}
	}
}

func TestReleaseSourceUnavailable(t *testing.T) {
	s, _ := fixture(t)
	s.Downloader.HTTPClient = &http.Client{Transport: &http.Transport{DialContext: func(context.Context, string, string) (net.Conn, error) { return nil, errors.New("模拟断网") }}}
	h := s.Control()
	for _, tc := range []struct{ method, path, body string }{
		{"GET", "releases?framework=llama.cpp", ""}, {"GET", "releases?framework=vllm", ""}, {"POST", "downloads", `{"framework":"llama.cpp","tag":"b1","asset_id":1}`},
	} {
		msg := expect(t, call(h, tc.method, "/api/v1/frameworks/"+tc.path, tc.body, "", "ctl"), 503, "unavailable")["error"].(string)
		if !strings.Contains(msg, "模拟断网") || strings.Contains(msg, "请核对请求") {
			t.Error(msg)
		}
	}
}

func TestOperationsByScope(t *testing.T) {
	s, _ := fixture(t)
	journal(t, "echo log")
	s.Switcher.ProcRoot = t.TempDir()
	s.Host = hostprobe.NewProber(hostprobe.Config{ProcRoot: s.Switcher.ProcRoot})
	s.ModelDirs = &modelmeta.DirManager{Store: s.Store}
	s.FrameworksDir = &framework.FrameworkDirManager{Store: s.Store, Paths: platform.Paths{FrameworksDir: t.TempDir()}}
	s.Discoverer = &framework.Discoverer{Dirs: s.FrameworksDir, Registry: s.Registry}
	h := s.handler(address)
	for _, scope := range []string{"read", "operate", "full"} {
		token, _ := issue(t, s, scope, scope)
		for _, op := range Operations {
			t.Run(scope+"/"+op.Method+op.Path, func(t *testing.T) {
				need := "read"
				if op.Method == "POST" && slices.Contains([]string{"/instances/{id}/start", "/instances/{id}/stop", "/instances/{id}/restart"}, op.Path) {
					need = "operate"
				} else if op.Method != "GET" || !slices.Contains([]string{"/info", "/alerts", "/instances", "/instances/{id}", "/instances/{id}/logs", "/host", "/metrics/latest", "/metrics/range", "/metrics/breakdown", "/frameworks", "/forward", "/tasks", "/tasks/{id}"}, op.Path) {
					need = "full"
				}
				if op.Scope != need || op.Description == "" || op.handle == nil {
					t.Fatalf("操作表不完整 %s %s", op.Method, op.Path)
				}
				id := "demo"
				if strings.HasPrefix(op.Path, "/tasks/") {
					id = "takeover:task"
				}
				endpoint := "/api/v1" + strings.ReplaceAll(op.Path, "{id}", id)
				if need == "full" {
					endpoint = "/api/v1" + strings.ReplaceAll(op.Path, "{id}", "missing")
					if op.Path == "/frameworks/releases" {
						endpoint += "?framework=unsupported"
					}
					w := call(h, op.Method, endpoint, "", token, address)
					if scope != "full" {
						if expect(t, w, 403, "forbidden")["details"].(object)["need"] != "full" {
							t.Fatal("没有要求完全权限")
						}
					} else if strings.Contains(op.Path, "{id}") {
						expect(t, w, 404, "not_found")
					} else if op.Method == "PUT" && op.Path == "/models/dirs" {
						expect(t, w, 428, "revision_required")
					} else if op.Method == "GET" && op.Path != "/strata/models" && op.Path != "/frameworks/releases" {
						expect(t, w, 200, "")
					} else {
						expect(t, w, 400, "bad_request")
					}
					return
				}
				w := call(h, op.Method, endpoint, "", token, address)
				if scope == "read" && need == "operate" {
					v := expect(t, w, 403, "forbidden")
					if v["details"].(object)["need"] != "operate" || v["error"] != "这把密钥的权限是「只读」，这个操作需要「看和启停」" {
						t.Fatal("拒绝原因不对")
					}
				} else {
					expect(t, w, 200, "")
				}
				for _, bad := range []string{"/private-bin", "/private-keyfile", "/private-path/model.gguf", "/private-working-dir", "--private", "PRIVATE_ENV", "hidden-value", "secret-example", token, digest(token)} {
					if strings.Contains(w.Body.String(), bad) {
						t.Fatal("返回中包含结构化配置或密钥")
					}
				}
			})
		}
	}
}

func TestKeyChangedDuringRead(t *testing.T) {
	s, m := fixture(t)
	h := s.handler(address)
	const host = "a.example.org"
	issue(t, s, "其他", "read", host)
	for _, tc := range []struct {
		change, code string
		status       int
	}{
		{`{"name":"手机","scope":"read","domains":["a.example.org"]}`, "forbidden", 403},
		{`{"name":"手机","scope":"operate"}`, "domain_not_allowed", 403},
		{"", "invalid_key", 401},
	} {
		token, id := issue(t, s, tc.code, "operate", host)
		body, writer := io.Pipe()
		req := httptest.NewRequest("POST", "/api/v1/instances/demo/stop", body)
		req.Host = host
		req.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		done := make(chan struct{})
		go func() { h.ServeHTTP(w, req); close(done) }()
		_, err := io.WriteString(writer, "{}")
		check(t, err)
		if tc.change == "" {
			expect(t, call(s.Control(), "DELETE", keyPath+"/"+id, "", "", "ctl"), 200, "")
		} else {
			expect(t, call(s.Control(), "PUT", keyPath+"/"+id, strings.Replace(tc.change, "手机", tc.code, 1), "", "ctl"), 200, "")
		}
		writer.Close()
		<-done
		expect(t, w, tc.status, tc.code)
	}
	if m.stops != 0 {
		t.Fatal("收完请求体时已没有权限，仍停止了生产实例")
	}
}

func TestNextStartAction(t *testing.T) {
	s, _ := fixture(t)
	h := s.Control()
	const path = "/api/v1/instances"
	for _, tc := range []struct{ reason, action string }{
		{"", ""},
		{framework.StrataModelReason, "resave"},
		{"框架版本不再支持参数 --old", "edit"},
	} {
		check(t, s.Store.Write(t.Context(), func(tx *sql.Tx) error {
			_, err := tx.Exec(`UPDATE instances SET next_start_blocked_reason=? WHERE id='i1'`, tc.reason)
			return err
		}))
		list := expect(t, call(h, "GET", path, "", "", "ctl"), 200, "")
		detail := expect(t, call(h, "GET", path+"/i1", "", "", "ctl"), 200, "")
		for _, row := range []object{list["instances"].([]any)[0].(object), detail} {
			if row["next_start_action"] != tc.action || row["next_start_blocked_reason"] != tc.reason {
				t.Fatal(tc, row)
			}
		}
	}
}

func TestRevisionSummary(t *testing.T) {
	s, m := fixture(t)
	check(t, s.Store.Write(t.Context(), func(tx *sql.Tx) error {
		_, err := tx.Exec(`UPDATE revisions SET rev_num=3,created_at=2000 WHERE id='r1'`)
		return err
	}))
	i, err := s.Instances.Get(t.Context(), "i1")
	check(t, err)
	for _, tc := range []struct {
		started int64
		healthy string
		pending bool
	}{{1000, "r0", true}, {1000, "r1", false}, {2000, "r0", false}, {3000, "r0", false}, {0, "r0", false}} {
		m.properties.StartedAt, i.LastHealthyRevisionID = tc.started, tc.healthy
		out, err := s.summary(t.Context(), i, false)
		check(t, err)
		if out["revision"] != 3 || out["revision_pending"] != tc.pending {
			t.Fatal(tc, out)
		}
	}
}
func TestKeyLifecycleAndDomains(t *testing.T) {
	s, _ := fixture(t)
	h, local := s.handler(address), s.Control()
	token, id := issue(t, s, "手机", "read", "a.example.org")
	other, _ := issue(t, s, "其他", "full", "a.example.org")
	const info = "/api/v1/info"
	get := func(token, host string, headers ...string) *httptest.ResponseRecorder {
		return call(h, "GET", info, "", token, host, headers...)
	}
	if info := expect(t, call(local, "GET", info, "", "", "ctl"), 200, ""); info["key"] != nil || info["api_version"] != "v1" {
		t.Fatal("本机调用不应返回密钥身份")
	}
	missing := get("", address)
	expect(t, missing, 401, "invalid_key")
	if !strings.Contains(missing.Body.String(), "Authorization: Bearer <管理密钥>") {
		t.Fatal("管理密钥提示里的尖括号被转义")
	}
	expect(t, get(token, address, "Authorization"), 401, "invalid_key")
	expect(t, get(token, address, "Origin"), 403, "origin_not_allowed")
	for _, header := range []string{"X-Forwarded-For", "Forwarded", "X-Real-IP", "CF-Connecting-IP", "Via"} {
		expect(t, get(token, address, header), 403, "domain_not_allowed")
	}
	expect(t, get(token, "localhost:8766"), 200, "")
	expect(t, call(s.handler("192.168.1.2:8766"), "GET", info, "", token, "localhost:8766"), 421, "wrong_host")
	for _, host := range []string{"localhost:8765", "127.0.0.1", "127.0.0.1:8765", "other.example.org", "a.example.org:bad"} {
		expect(t, get(token, host), 421, "wrong_host")
	}
	expect(t, get(token, "A.EXAMPLE.ORG:443", "Via"), 200, "")
	before, err := s.keys(t.Context())
	check(t, err)
	first := before[slices.IndexFunc(before, func(k key) bool { return k.ID == id })]
	if first.hash != digest(token) || first.Used == 0 || first.From != "192.0.2.1" {
		t.Fatal("摘要或最近使用信息不对")
	}
	updated := call(local, "PUT", keyPath+"/"+id, `{"name":"新手机","scope":"operate","domains":["b.example.org"]}`, "", "ctl")
	expect(t, updated, 200, "")
	expect(t, get(token, "a.example.org"), 403, "domain_not_allowed")
	expect(t, get(other, "a.example.org"), 200, "")
	identity := expect(t, get(token, "b.example.org"), 200, "")["key"].(object)
	if len(identity) != 3 || identity["name"] != "新手机" || identity["scope"] != "operate" {
		t.Fatal("密钥身份没有更新")
	}
	expect(t, call(h, "POST", "/api/v1/instances/demo/stop", "", token, address), 200, "")
	status := call(local, "GET", settingsPath, "", "", "ctl")
	for _, w := range []*httptest.ResponseRecorder{updated, status} {
		v := expect(t, w, 200, "")
		if v["secret"] != nil || strings.Contains(w.Body.String(), token) || strings.Contains(w.Body.String(), digest(token)) {
			t.Fatal("更新或列出密钥时不应返回明文或摘要")
		}
	}
	after, err := s.keys(t.Context())
	check(t, err)
	if after[slices.IndexFunc(after, func(k key) bool { return k.ID == id })].Used != first.Used {
		t.Fatal("一分钟内重复写入最近使用时间")
	}
	expect(t, call(local, "DELETE", keyPath+"/"+id, "", "", "ctl"), 200, "")
	expect(t, get(token, address), 401, "invalid_key")
	expect(t, get(other, "b.example.org"), 421, "wrong_host")
}

func TestStandardPortHosts(t *testing.T) {
	s, _ := fixture(t)
	token, _ := issue(t, s, "手机", "read")
	for _, tc := range []struct {
		name, addr, host, header, code string
		tls                            bool
		status                         int
	}{
		{"明文80/IPv4", "127.0.0.1:80", "127.0.0.1", "", "", false, 200},
		{"明文80/localhost", "127.0.0.1:80", "localhost", "", "", false, 200},
		{"明文80/IPv6", "[::1]:80", "[::1]", "", "", false, 200},
		{"加密443/IPv4", "127.0.0.1:443", "127.0.0.1", "", "", true, 200},
		{"加密443/localhost", "127.0.0.1:443", "localhost", "", "", true, 200},
		{"加密443/IPv6", "[::1]:443", "[::1]", "", "", true, 200},
		{"明文443/IPv4", "127.0.0.1:443", "127.0.0.1", "", "wrong_host", false, 421},
		{"明文443/localhost", "127.0.0.1:443", "localhost", "", "wrong_host", false, 421},
		{"明文443/IPv6", "[::1]:443", "[::1]", "", "wrong_host", false, 421},
		{"加密80/IPv4", "127.0.0.1:80", "127.0.0.1", "", "wrong_host", true, 421},
		{"加密80/localhost", "127.0.0.1:80", "localhost", "", "wrong_host", true, 421},
		{"加密80/IPv6", "[::1]:80", "[::1]", "", "wrong_host", true, 421},
		{"8766/IPv4", "127.0.0.1:8766", "127.0.0.1", "", "wrong_host", false, 421},
		{"8766/localhost", "127.0.0.1:8766", "localhost", "", "wrong_host", false, 421},
		{"8766/IPv6", "[::1]:8766", "[::1]", "", "wrong_host", false, 421},
		{"80带代理头/IPv4", "127.0.0.1:80", "127.0.0.1", "X-Forwarded-For", "domain_not_allowed", false, 403},
		{"80带代理头/localhost", "127.0.0.1:80", "localhost", "X-Forwarded-For", "domain_not_allowed", false, 403},
		{"80带代理头/IPv6", "[::1]:80", "[::1]", "X-Forwarded-For", "domain_not_allowed", false, 403},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest("GET", "/api/v1/info", nil)
			req.Host = tc.host
			req.Header.Set("Authorization", "Bearer "+token)
			if tc.tls {
				req.TLS = &tls.ConnectionState{}
			}
			if tc.header != "" {
				req.Header.Set(tc.header, "10.0.0.1")
			}
			w := httptest.NewRecorder()
			s.handler(tc.addr).ServeHTTP(w, req)
			expect(t, w, tc.status, tc.code)
		})
	}
}
func TestKeyValidationAndLimits(t *testing.T) {
	s, _ := fixture(t)
	h := s.handler(address)
	token, _ := issue(t, s, "one", "full")
	for _, in := range []keyInput{{"", "full", nil}, {strings.Repeat("字", 41), "read", nil}, {"agent", "admin", nil}, {"agent", "read", strings.Fields(strings.Repeat("test.org ", 11))}} {
		b, _ := json.Marshal(in)
		expect(t, call(s.Control(), "POST", keyPath, string(b), "", "ctl"), 400, "bad_request")
	}
	for _, d := range []string{"https://example.com", "*.example.com", "127.0.0.1", "::1", "example.com:80", "example.com/test", "Example.com", "a..b", "-abc"} {
		body := fmt.Sprintf(`{"name":"app","scope":"read","domains":[%q]}`, d)
		expect(t, call(s.Control(), "POST", keyPath, body, "", "ctl"), 400, "bad_request")
	}
	expect(t, call(s.Control(), "POST", keyPath, `{"name":"one","scope":"read"}`, "", "ctl"), 409, "conflict")
	for _, p := range []string{settingsPath, keyPath, "/api/auth/login", "/", "/api/v1/instances/demo/oom-diagnosis"} {
		expect(t, call(h, "GET", p, "", token, address), 404, "not_found")
	}
	for _, body := range []string{"null", "[]", "{\"unknown\":true}", "{}{}", "{}" + strings.Repeat(" ", 1<<20)} {
		expect(t, call(h, "POST", "/api/v1/instances/demo/stop", body, token, address), 400, "bad_request")
	}
	bad := func() *httptest.ResponseRecorder { return call(h, "GET", "/api/v1/info", "", "bad", address) }
	for range 30 {
		expect(t, bad(), 401, "invalid_key")
	}
	w := bad()
	expect(t, w, 429, "too_many_failures")
	if w.Header().Get("Retry-After") == "" {
		t.Fatal("缺少重试时间")
	}
	expect(t, call(s.handler("[::1]:8766"), "GET", "/api/v1/info", "", "bad", "[::1]:8766"), 429, "too_many_failures")
	expect(t, call(h, "GET", "/api/v1/info", "", token, address), 200, "")
}
func TestSummaryAndInvocation(t *testing.T) {
	s, m := fixture(t)
	local := s.Control()
	const base = "/api/v1/instances/"
	get := func(id string) object { return expect(t, call(local, "GET", base+id, "", "", "ctl"), 200, "") }
	m.properties.ActiveState = "failed"
	detail := get("demo")
	if !reflect.DeepEqual(detail, get("i1")) || detail["failure"].(object)["kind"] != "vram_oom" || detail["model"] != "model.gguf" || detail["requires_key"] != true || detail["started_at"] != float64(1234) {
		t.Fatal("生产实例摘要或失败诊断不对")
	}
	if tail := detail["failure"].(object)["log_tail"]; tail != "CUDA out of memory\nBearer [已隐藏]\n/private-path" {
		t.Fatal("失败日志应保留路径并隐藏密钥", tail)
	}
	m.properties.ActiveState = "active"
	for _, action := range []string{"start", "stop", "restart"} {
		expect(t, call(local, "POST", base+"demo/"+action, `{"invocation_id":"old"}`, "", "ctl"), 409, "state_changed")
	}
	if m.stops != 0 {
		t.Fatal("停止了新的启动批次")
	}
	expect(t, call(local, "POST", base+"i1/stop", `{"invocation_id":"`+batch+`"}`, "", "ctl"), 200, "")
	if m.stops != 1 {
		t.Fatal("没有停止当前启动批次")
	}
}

func TestCommandRevision(t *testing.T) {
	s, m := fixture(t)
	token, _ := issue(t, s, "手机", "operate")
	h := s.handler(address)
	launches := 0
	s.LaunchWithReservation = func(ctx context.Context, id string, _ bool, op func(context.Context, string, string) (instance.RuntimeStatus, error)) (instance.RuntimeStatus, error) {
		launches++
		return op(ctx, id, "")
	}
	post := func(verb, body string, status int, code string) object {
		t.Helper()
		return expect(t, call(h, "POST", "/api/v1/instances/demo/"+verb, body, token, address), status, code)
	}
	for _, verb := range []string{"start", "stop", "restart"} {
		for _, body := range []string{`{"base_revision_id":"old"}`, `{"base_revision_id":"old","invocation_id":"old"}`} {
			out := post(verb, body, 409, "revision_conflict")
			if out["error"] != revisionMessage || out["details"].(object)["current_revision_id"] != "r1" {
				t.Fatal(verb, out)
			}
		}
		post(verb, `{"base_revision_id":"r1","invocation_id":"old"}`, 409, "state_changed")
	}
	post("start", `{"base_revision_id":"r1"}`, 200, "")
	if launches != 0 || m.stops != 0 {
		t.Fatal("修订冲突或重复启动不应预留资源、启停生产实例")
	}
	post("stop", `{"base_revision_id":"r1","invocation_id":"`+batch+`"}`, 200, "")
	if m.stops != 1 {
		t.Fatal("没有停止当前修订")
	}
}

func TestMissingResourceMessages(t *testing.T) {
	s, _ := fixture(t)
	h := s.Control()
	for _, tc := range []struct{ method, path, body, want string }{
		{"GET", "/api/v1/instances/missing", "", "找不到这个生产实例，请核对服务名或编号"},
		{"GET", "/api/v1/tasks/missing", "", "找不到这个任务，请核对任务编号"},
		{"PUT", keyPath + "/missing", `{"name":"agent","scope":"read"}`, "找不到这把管理密钥，可能已经吊销"},
		{"DELETE", keyPath + "/missing", "", "找不到这把管理密钥，可能已经吊销"},
	} {
		out := expect(t, call(h, tc.method, tc.path, tc.body, "", "ctl"), 404, "not_found")
		if out["error"] != tc.want {
			t.Error(tc.path, out)
		}
	}
}

func TestUnexpectedErrorIsLoggedAndScrubbed(t *testing.T) {
	var logs strings.Builder
	defer slog.SetDefault(slog.Default())
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	w := httptest.NewRecorder()
	r := httptest.NewRequest("GET", "/api/v1/info", nil)
	r.Pattern = "GET /api/v1/info"
	reply(w, r, nil, errors.New("读取失败 Bearer secret-example"))
	out := expect(t, w, 503, "unavailable")
	if out["error"] != "管理 API 暂时无法完成操作，请检查本机服务状态后重试" || !strings.Contains(logs.String(), "level=WARN") || !strings.Contains(logs.String(), "读取失败 Bearer [已隐藏]") || strings.Contains(logs.String(), "secret-example") {
		t.Fatal("未分类的错误应只在本机日志中保留脱敏后的原因")
	}
}
func TestConfigProjection(t *testing.T) {
	fields := map[string]string{}
	for kind, names := range map[string]string{"只读": "Name FrameworkVersionID ModelPath ListenHost ListenPort APIKeyFile Autostart", "排除": "CompanionPaths Args Env WorkingDir RestartPolicy StartOrder Source OriginalUnitName Description Documentation"} {
		for _, name := range strings.Fields(names) {
			fields[name] = kind
		}
	}
	typ := reflect.TypeFor[instance.InstanceConfig]()
	for i := range typ.NumField() {
		if fields[typ.Field(i).Name] == "" {
			t.Errorf("没有标明字段 %s 能否对外返回", typ.Field(i).Name)
		}
	}
	if len(fields) != typ.NumField() {
		t.Fatal("生产实例配置字段已变动")
	}
}

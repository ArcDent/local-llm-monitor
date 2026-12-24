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
	"runtime"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/takeover"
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
	if got, err := a.Recommend.FrameworksDir(t.Context()); err != nil || got != target {
		t.Fatal("推荐配置没有使用自定义框架目录", got, err)
	}
	if remote("GET", "/api/frameworks/discover", nil, 200)["truncated"] != false {
		t.Fatal("扫描超时")
	}
	local("PUT", dir, object{"dir": ""}, 200)
	if remote("GET", dir, nil, 200)["is_custom"] != false {
		t.Fatal("未恢复默认目录")
	}
	if got, err := a.Recommend.FrameworksDir(t.Context()); err != nil || got != a.FrameworksDir.Paths.FrameworksDir {
		t.Fatal("推荐配置没有恢复默认框架目录", got, err)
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

func TestFrameworkDownloadsRemovedVersionIDs(t *testing.T) {
	a := testAPI(t)
	call := apiSession(t, a, auth.Local)
	const path = "/api/frameworks/downloads"
	if got := call("GET", path, nil, 200); !reflect.DeepEqual(got["removed_version_ids"], []any{}) {
		t.Fatal(got)
	}
	if err := a.Store.Write(t.Context(), func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO framework_versions(id,probe_status) VALUES('v3','removed'),('v2','ready'),('v1','removed')`)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	got := call("GET", path, nil, 200)
	if !reflect.DeepEqual(got["jobs"], []any{}) || !reflect.DeepEqual(got["removed_version_ids"], []any{"v1", "v3"}) {
		t.Fatal(got)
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

func TestDisplayNameHTTP(t *testing.T) {
	a, remote, i, _ := managedAPI(t)
	path := "/api/instances/" + i.ID + "/display-name"
	got := remote("PUT", path, object{"display_name": "日常聊天"}, 200)
	listed := remote("GET", "/api/instances", nil, 200)["instances"].([]any)[0].(object)["instance"].(object)
	if got["DisplayName"] != "日常聊天" || listed["DisplayName"] != "日常聊天" || listed["Config"].(object)["Name"] != "demo" {
		t.Fatal(got, listed)
	}
	refused := remote("DELETE", "/api/frameworks/"+i.Config.FrameworkVersionID, nil, 400)
	if !strings.Contains(refused["error"].(string), "日常聊天") {
		t.Fatal("框架版本被占用的提示没有用显示名称", refused)
	}
	remote("PUT", path, object{}, 400)
	remote("PUT", path, object{"display_name": strings.Repeat("长", 41)}, 400)
	remote("PUT", "/api/instances/missing/display-name", object{"display_name": "x"}, 404)
	h := a.Handler(auth.Local, RemoteConfig{Listen: localAddr})
	session, bearer, err := a.Auth.ExchangeLoginCode(a.Auth.IssueLoginCode())
	if err != nil {
		t.Fatal(err)
	}
	const body, origin = `{"display_name":"x"}`, "http://" + localAddr
	expect(t, request(h, localAddr, "PUT", path, body, "", "", origin), 401)
	expect(t, request(h, localAddr, "PUT", path, body, bearer, "", origin), 403)
	expect(t, request(h, localAddr, "PUT", path, body, bearer, a.Auth.IssueCSRF(session.ID), "http://evil.example"), 403)
	if i, err = a.Instances.Get(t.Context(), i.ID); err != nil || i.DisplayName != "日常聊天" {
		t.Fatal("被拒绝的请求改动了显示名称", i.DisplayName, err)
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

func TestFrameworkProviders(t *testing.T) {
	a := testAPI(t)
	remote := apiSession(t, a, auth.Remote)
	bin := t.TempDir()
	t.Setenv("PATH", bin)
	providers := func() []any {
		p := remote("GET", "/api/frameworks/providers", nil, 200)["providers"].([]any)
		if len(p) != 5 {
			t.Fatal(p)
		}
		strata := p[4].(object)
		reason, ok := strata["unavailable_reason"].(string)
		available := runtime.GOOS == "linux" && runtime.GOARCH == "amd64"
		if strata["id"] != "strata" || strata["name"] != "Strata" || strata["install_kind"] != "bundle" ||
			strata["supports_instances"] != true || !ok || (reason == "") != available {
			t.Fatal(strata)
		}
		return p[:4]
	}
	for i, raw := range providers() {
		p := raw.(object)
		name := []string{"llama.cpp", "SGLang", "KTransformers", "vLLM"}[i]
		kind := []string{"binary", "venv", "venv", "venv"}[i]
		reason, ok := p["unavailable_reason"].(string)
		if p["id"] != strings.ToLower(name) || p["name"] != name || p["install_kind"] != kind ||
			p["supports_instances"] != true || !ok || (reason == "") != (i == 0) ||
			p["uv_available"] != false || p["uv_path"] != "" || p["python_available"] != false || p["python_version"] != "" {
			t.Fatal(p)
		}
	}
	for name, body := range map[string]string{"uv": "exit 1", "python3": "echo 'Python 3.12.4'"} {
		if err := os.WriteFile(filepath.Join(bin, name), []byte("#!/bin/sh\n"+body+"\n"), 0700); err != nil {
			t.Fatal(err)
		}
	}
	for _, raw := range providers() {
		p := raw.(object)
		if p["uv_available"] != true || p["uv_path"] != filepath.Join(bin, "uv") || p["python_available"] != true || p["python_version"] != "3.12.4" || p["unavailable_reason"] != "" {
			t.Fatal(p)
		}
	}
}

const vllmTestPython = `#!/bin/sh
case "$1" in */bin/vllm) exec /bin/sh "$@";; esac
`

func TestFrameworkRegisterVenv(t *testing.T) {
	call := apiSession(t, testAPI(t), auth.Remote)
	root := t.TempDir()
	for path, data := range map[string]string{
		"pyvenv.cfg": "", "bin/python": vllmTestPython + "exit 1\n", "bin/vllm": "#!/bin/sh\necho '  --model MODEL  model path'\n",
		"lib/python3.11/site-packages/vllm-1.2.dist-info/METADATA": "Name: vllm\nVersion: 1.2\n",
	} {
		path = filepath.Join(root, path)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(data), 0700); err != nil {
			t.Fatal(err)
		}
	}
	const endpoint = "/api/frameworks"
	v := call("POST", endpoint, object{"framework": "vllm", "install_root": root}, 200)
	if v["framework"] != "vllm" || v["install_kind"] != "venv" || v["version"] != "1.2" {
		t.Fatal(v)
	}
	for _, bad := range []object{
		{"framework": "vllm"}, {"framework": "other", "install_root": root},
		{"framework": "vllm", "install_root": root, "lib_paths": []string{}},
		{"framework": "vllm", "install_root": root, "binary_path": "/other"},
		{"framework": "vllm", "install_root": root, "source": "client"},
		{"binary_path": "/other", "install_root": root},
	} {
		call("POST", endpoint, bad, 400)
	}
}

func TestInstanceRejectsUnsupportedFrameworkHTTP(t *testing.T) {
	a, call, i, _ := managedAPI(t)
	if err := a.Store.Write(t.Context(), func(tx *sql.Tx) error {
		_, err := tx.Exec(`UPDATE framework_versions SET framework='unknown' WHERE id=?`, i.Config.FrameworkVersionID)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	endpoint := "/api/instances/" + i.ID
	for _, resp := range []object{
		call("GET", endpoint+"/command-preview", nil, 400),
		call("PUT", endpoint, object{"config": i.Config}, 400),
		call("POST", endpoint+"/start", nil, 400),
		call("POST", endpoint+"/restart", nil, 400),
		call("POST", endpoint+"/rollback", object{"revision_id": i.CurrentRevisionID}, 400),
	} {
		if !strings.Contains(resp["error"].(string), "unknown") {
			t.Fatal(resp)
		}
	}
}

type previewManager struct {
	systemd.Manager
	unit systemd.UnitProperties
}

func (m previewManager) GetUnitProperties(context.Context, string) (systemd.UnitProperties, error) {
	return m.unit, nil
}

func TestFrameworkRejectsTakeoverPreviewAndSwitch(t *testing.T) {
	a, call, i, binary := managedAPI(t)
	root := t.TempDir()
	for file, data := range map[string]string{
		"10/status": fmt.Sprintf("Uid: %d\n", os.Getuid()), "10/cmdline": "llama-server\x00--model\x00demo.gguf\x00",
		"10/environ": "", "10/cgroup": "0::/old.service\n", "net/tcp": "", "old.service": "[Service]\nExecStart=" + binary + "\n",
	} {
		path := filepath.Join(root, file)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(binary, root+"/10/exe"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(root, root+"/10/cwd"); err != nil {
		t.Fatal(err)
	}
	mgr := previewManager{unit: systemd.UnitProperties{MainPID: 10, ControlGroup: "/old.service", ActiveState: "active", FragmentPath: root + "/old.service"}}
	a.Switcher = takeover.NewSwitcher(takeover.SwitchDeps{DiscoverDeps: takeover.DiscoverDeps{ProcRoot: root, Store: a.Store, Manager: mgr},
		Registry: a.Registry, Instances: a.Instances, Locker: instance.NewOpLocker()})
	const endpoint = "/api/takeover/proposals"
	req := object{"unit_name": "old.service"}
	p := call("POST", endpoint, req, 200)
	if err := a.Store.Write(t.Context(), func(tx *sql.Tx) error {
		_, err := tx.Exec(`UPDATE framework_versions SET framework='ktransformers' WHERE id=?`, i.Config.FrameworkVersionID)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	for _, resp := range []object{
		call("POST", endpoint, req, 400),
		call("POST", "/api/takeover/switch", object{"proposal_id": p["proposal_id"]}, 400),
	} {
		if resp["error"] != "接管只支持 llama.cpp 框架版本" {
			t.Fatal(resp)
		}
	}
	var proposals int
	if err := a.Store.DB().QueryRowContext(t.Context(), `SELECT count(*) FROM takeover_proposals`).Scan(&proposals); err != nil || proposals != 1 {
		t.Fatal("拒绝接管后只应保留最初的 llama.cpp 提案", proposals, err)
	}
	if jobs, err := a.Switcher.ListJobs(t.Context()); err != nil || len(jobs) != 0 {
		t.Fatal(jobs, err)
	}
}

func TestFrameworkDiscoveryFilter(t *testing.T) {
	a := testAPI(t)
	call := apiSession(t, a, auth.Local)
	root := t.TempDir()
	a.Discoverer.CommonDirs = []string{root}
	a.Discoverer.PathEnv = ""
	a.Discoverer.ProcRoot = ""
	for path, body := range map[string]string{"pyvenv.cfg": "", "bin/python": vllmTestPython + "exit 1\n", "bin/vllm": "#!/bin/sh\necho '  --model MODEL  path'\n", "lib/python3.12/site-packages/vllm-1.dist-info/METADATA": "Name: vllm\nVersion: 1\n"} {
		p := filepath.Join(root, path)
		if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0700); err != nil {
			t.Fatal(err)
		}
	}
	v := call("POST", "/api/frameworks", object{"framework": "vllm", "install_root": root}, 200)
	const path = "/api/frameworks/discover?framework="
	call("GET", path+"other", nil, 400)
	if got := call("GET", path+"sglang", nil, 200)["candidates"].([]any); len(got) != 0 {
		t.Fatal(got)
	}
	got := call("GET", path+"vllm", nil, 200)["candidates"].([]any)
	if len(got) != 1 || got[0].(object)["registered_id"] != v["id"] || got[0].(object)["registered_version"] != "1" {
		t.Fatal(got)
	}
}

func TestFrameworkPythonReleaseRoutes(t *testing.T) {
	a := testAPI(t)
	call := apiSession(t, a, auth.Local)
	t.Setenv("PATH", t.TempDir())
	a.Downloader.HTTPClient = &http.Client{Transport: apiReleaseTransport(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/simple/sglang/" {
			t.Error(r.URL)
		}
		fmt.Fprint(w, `{"files":[{"filename":"sglang-0.7.0-py3-none-any.whl"}]}`)
	})}
	const list = "/api/frameworks/releases?framework="
	const jobs = "/api/frameworks/downloads"
	call("GET", list+"bogus", nil, 400)
	got := call("GET", list+"sglang&refresh=1", nil, 200)
	if got["framework"] != "sglang" || got["cached"] != false || len(got["index_presets"].([]any)) < 2 {
		t.Fatal(got)
	}
	for _, bad := range []object{{"framework": "vllm", "tag": "1", "asset_id": 2}, {"tag": "b1", "asset_id": 1, "index_preset": "tuna"}, {"framework": "invalid", "version": "1"}, {"framework": "vllm", "tag": "1", "version": "2"}, {"framework": "sglang", "version": "1", "arbitrary": true}} {
		call("POST", jobs, bad, 400)
	}
	msg := call("POST", jobs, object{"framework": "sglang", "version": "0.7.0", "index_preset": "official"}, 400)
	if msg["error"] != "本机未检测到 uv，暂不支持在线安装 Python 推理框架，请先安装 uv" {
		t.Fatal(msg)
	}
}

func TestFrameworkDownloadPythonHTTP(t *testing.T) {
	a := testAPI(t)
	call := apiSession(t, a, auth.Remote)
	dir := t.TempDir()
	a.Downloader.UVPath = dir + "/uv"
	a.Downloader.PythonPath = dir + "/python"
	if err := os.WriteFile(a.Downloader.PythonPath, []byte("#!/bin/sh\necho 'Python 3.11.8'\n"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(a.Downloader.UVPath, []byte(`#!/bin/sh
if [ "$1" = venv ]; then
 mkdir -p "$6/bin"; touch "$6/pyvenv.cfg"
 cat > "$6/bin/python" <<'PYTHON'
`+vllmTestPython+`echo '{"vllm":"1.0"}'
PYTHON
 printf '#!/bin/sh\necho "  --model MODEL  path"\n' > "$6/bin/vllm"
 chmod +x "$6/bin/python" "$6/bin/vllm"
fi
`), 0700); err != nil {
		t.Fatal(err)
	}
	a.Downloader.HTTPClient = &http.Client{Transport: apiReleaseTransport(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"files":[{"filename":"vllm-1.0-py3-none-any.whl"}]}`)
	})}
	const path = "/api/frameworks/downloads"
	bad := call("POST", path, object{"framework": "vllm", "tag": "1.0", "index_preset": "custom", "custom_index_url": "https://private@example.org/?key=hidden", "confirm_custom_index": true}, 400)
	if strings.Contains(fmt.Sprint(bad), "private") || strings.Contains(fmt.Sprint(bad), "hidden") {
		t.Fatal(bad)
	}
	j := call("POST", path, object{"framework": "vllm", "tag": "1.0", "index_preset": "tuna"}, 200)
	if j["framework"] != "vllm" || j["state"] != "queued" || j["source_summary"] != "tuna" {
		t.Fatal(j)
	}
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
		if a.Downloader.Jobs()[0].FinishedAt != 0 {
			break
		}
	}
	jobs := call("GET", path+"?framework=vllm", nil, 200)["jobs"].([]any)
	if len(jobs) != 1 || jobs[0].(object)["state"] != "completed" || jobs[0].(object)["cleanup_pending"] != false {
		t.Fatal(jobs)
	}
	if jobs := call("GET", path+"?framework=sglang", nil, 200)["jobs"].([]any); len(jobs) != 0 {
		t.Fatal(jobs)
	}
	call("GET", path+"?framework=invalid", nil, 400)
}

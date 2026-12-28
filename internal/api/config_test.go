package api

import (
	"database/sql"
	"encoding/json"
	"log/slog"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/unitgen"
)

func TestConfigRoundTrip(t *testing.T) {
	excluded := map[string]string{"Source": "记录由工具新建还是接管，不能由调用方指定", "OriginalUnitName": "只在恢复接管前的服务时使用"}
	c := instance.InstanceConfig{
		Name: "one", FrameworkVersionID: "ver", ModelPath: "model", CompanionPaths: []string{"comp"},
		ListenHost: "localhost", ListenPort: 8123, APIKeyFile: "path", WorkingDir: "dir",
		Args:          []instance.ArgEntry{{Flag: "--multi", Values: []string{"one", "two"}}, {Flag: "--hf-token", Value: "synthetic-value"}},
		Env:           []unitgen.EnvPair{{Key: "HF_TOKEN", Value: "synthetic-value"}},
		RestartPolicy: instance.RestartPolicy{RestartSec: 1, StartLimitIntervalSec: 2, StartLimitBurst: 3, TimeoutStopSec: 4, HealthTimeoutSec: 5, UMask: "0077"},
		Autostart:     true, StartOrder: 7, Description: "text", Documentation: []string{"doc"}, Source: "takeover", OriginalUnitName: "old",
	}
	visible := visibleConfig(c)
	for _, pair := range [][2]any{{c, visible}, {c.RestartPolicy, visible.RestartPolicy}} {
		src, dst := reflect.ValueOf(pair[0]), reflect.TypeOf(pair[1])
		for j := range src.NumField() {
			name := src.Type().Field(j).Name
			f, ok := dst.FieldByName(name)
			if excluded[name] != "" && src.Type() == reflect.TypeFor[instance.InstanceConfig]() {
				if ok {
					t.Errorf("不能对外返回 %s", name)
				}
			} else if !ok || f.Tag.Get("json") == "" || src.Field(j).IsZero() {
				t.Errorf("请补上 %s 的双向转换和非零样例，或者写明排除原因", name)
			}
		}
	}
	b, err := json.Marshal(visible)
	check(t, err)
	if strings.Contains(string(b), "synthetic-value") || strings.Count(string(b), masked) != 2 {
		t.Fatal("敏感参数或环境变量未隐藏")
	}
	var decoded config
	check(t, json.Unmarshal(b, &decoded))
	decoded.Args[1].Flag = "--other-token"
	if _, err := decoded.internal(c); err == nil || !strings.Contains(err.Error(), "--other-token") {
		t.Fatal("参数改名后不能沿用原来的值")
	}
	check(t, json.Unmarshal(b, &decoded))
	got, err := decoded.internal(c)
	check(t, err)
	if !reflect.DeepEqual(got, c) {
		t.Fatal("读写配置丢失了字段")
	}
	proxy := instance.InstanceConfig{Env: []unitgen.EnvPair{
		{Key: "HTTP_PROXY", Value: "http://user:pass@10.0.0.1:8080"},
		{Key: "https_proxy", Value: "https://user:pass@10.0.0.1:8443"},
		{Key: "ALL_PROXY", Value: "socks5://user:pass@10.0.0.1:1080"},
	}}
	maskedProxy := proxy
	MaskConfig(&maskedProxy)
	for _, pair := range maskedProxy.Env {
		if pair.Value != masked {
			t.Fatalf("带用户信息的代理环境变量 %s 未隐藏：%q", pair.Key, pair.Value)
		}
	}
	for _, strict := range []bool{false, true} {
		restored := maskedProxy
		restored.Env = append([]unitgen.EnvPair(nil), maskedProxy.Env...)
		if err := RestoreMasked(&restored, proxy, strict); err != nil || !reflect.DeepEqual(restored, proxy) {
			t.Fatalf("代理环境变量未还原 (strict=%v): %v %v", strict, restored, err)
		}
	}
	plain := instance.InstanceConfig{Env: []unitgen.EnvPair{
		{Key: "HTTP_PROXY", Value: "http://10.0.0.1:8080"},
		{Key: "https_proxy", Value: "https://10.0.0.1:8443"},
		{Key: "ALL_PROXY", Value: "socks5://10.0.0.1:1080"},
	}}
	shown := plain
	MaskConfig(&shown)
	if !reflect.DeepEqual(shown, plain) {
		t.Fatalf("不带用户信息的代理环境变量不应隐藏：%v", shown)
	}
}

func TestManualEditDiff(t *testing.T) {
	const diff = `-ExecStart=/demo --api-key synthetic-key
-ExecStart=/demo --api-key "synthetic-arg-first \
-# 注释
-  synthetic-arg-last" --max-tokens 128
+Environment="HF_TOKEN=synthetic token"
+Environment="HTTPS_PROXY=https://synthetic:password@example.org"
+Authorization: Bearer synthetic-bearer`
	const clean = `-ExecStart=/demo --api-key [已隐藏]
-ExecStart=/demo --api-key [已隐藏] --max-tokens 128
+Environment="HF_TOKEN=[已隐藏]"
+Environment="HTTPS_PROXY=https://[已隐藏]@example.org"
+Authorization: Bearer [已隐藏]`
	const dropIn = "/demo.service.d/extra.conf"
	const report = `+++ ` + dropIn + ` (drop-in)
+Environment=HTTP_PROXY=synthetic:pass@proxy.invalid:8080
+Environment='HF_TOKEN=synthetic-one synthetic-two'
+Environment='DB_PASSWORD=synthetic-env-first \
+; 注释
+  synthetic-env-last'
+Environment=HTTP_PROXY=synthetic-user:synthetic-proxy-first \
+  # 注释
+  synthetic-proxy-last@proxy.invalid:8080
+ExecStart=/demo --hf-token \
+    synthetic-three`
	const cleanReport = `+++ ` + dropIn + ` (drop-in)
+Environment=HTTP_PROXY=[已隐藏]@proxy.invalid:8080
+Environment='HF_TOKEN=[已隐藏]'
+Environment='DB_PASSWORD=[已隐藏]'
+Environment=HTTP_PROXY=[已隐藏]@proxy.invalid:8080
+ExecStart=/demo --hf-token \
+    [已隐藏]`
	const combined = clean + "\n强制覆盖时将停用以下覆盖文件：\n" + dropIn
	const path = "/instances/{id}/config"
	r := httptest.NewRequest("PATCH", "/api/v1/instances/demo/config", nil)
	for _, tc := range []struct {
		diff, report string
		paths        []string
		want         any
	}{
		{diff, "", nil, object{"diff": clean}},
		{diff, "旧差异", nil, object{"diff": clean + "\n旧差异"}},
		{diff, report, []string{dropIn}, object{"diff": combined + "\n" + cleanReport}},
		{diff, "", []string{dropIn}, object{"diff": combined}},
		{"", diff, nil, object{"diff": clean}},
		{"", "", nil, nil},
	} {
		edit := &instance.ManualEditError{Diff: tc.diff}
		edit.Report.Diff = tc.report
		edit.Report.DropInPaths = tc.paths
		w := httptest.NewRecorder()
		reply(w, r, nil, fullError(path, edit))
		out := expect(t, w, 409, "manual_edit")
		details, ok := out["details"]
		if ok != (tc.want != nil) || !reflect.DeepEqual(details, tc.want) || strings.Contains(w.Body.String(), "synthetic") {
			t.Fatal("人工修改差异的来源或脱敏结果不对")
		}
	}
	w := httptest.NewRecorder()
	reply(w, r, nil, fullError(path, instance.ErrFrameworkChanged))
	expect(t, w, 409, "conflict")
}

func TestConfigRequests(t *testing.T) {
	s, _ := fixture(t)
	h := s.handler(address)
	token, id := issue(t, s, "自动调整", "full")
	const path = "/api/v1/instances"
	run := func(method, suffix, body string, status int, code string) object {
		t.Helper()
		return expect(t, call(h, method, path+suffix, body, token, address), status, code)
	}
	if got := run("GET", "/demo/config", "", 200, ""); got["base_revision_id"] != "r1" || got["last_healthy_revision_id"] != "" {
		t.Fatal("没有成功启动记录时最近成功修订应为空")
	}
	check(t, s.Store.Write(t.Context(), func(tx *sql.Tx) error {
		_, err := tx.Exec(`UPDATE instances SET last_healthy_revision_id=current_revision_id WHERE id='i1'`)
		return err
	}))
	if got := run("GET", "/demo/config", "", 200, ""); got["last_healthy_revision_id"] != "r1" {
		t.Fatal("配置中缺少最近成功修订")
	}
	for _, tc := range [][3]string{{"PATCH", "/demo/config", `{"config":{}}`}, {"POST", "/i1/rollback", `{"last_healthy":true}`}, {"DELETE", "/i1", ""}} {
		if run(tc[0], tc[1], tc[2], 428, "revision_required")["error"] != "请先读取这个生产实例，把 current_revision_id 填进 base_revision_id" {
			t.Fatal(tc)
		}
	}
	for field, want := range map[string]string{
		`"restart_policy":{"restart_sec":null}`: "restart_sec", `"args":null`: "args",
		`"env":[{"key":"HF_TOKEN","value":"[已隐藏]"}]`:  "HF_TOKEN",
		`"args":[{"flag":"--other","value":"[已隐藏]"}]`: "--other",
		`"restart_policy":{"burst":5}`:                "burst", `"args":[{"flag":"--a","mystery":0}]`: "mystery", `"Source":"x"`: "Source",
	} {
		out := run("PATCH", "/demo/config", `{"base_revision_id":"r1","config":{`+field+`}}`, 400, "bad_request")
		if !strings.Contains(out["error"].(string), want) {
			t.Error(field, out)
		}
	}
	for _, flag := range []string{"--hf-token", "HF_TOKEN"} {
		field := `"args":[{"flag":"--hf-token","value":"[已隐藏]"}]`
		if flag == "HF_TOKEN" {
			field = `"env":[{"key":"HF_TOKEN","value":"[已隐藏]"}]`
		}
		out := run("POST", "", `{"config":{"name":"two","framework_version_id":"v","model_path":"/demo",`+field+`}}`, 400, "bad_request")
		if !strings.Contains(out["error"].(string), flag) {
			t.Fatal(out)
		}
	}
	var logs strings.Builder
	defer slog.SetDefault(slog.Default())
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	out := run("PUT", "/demo/display-name", `{"display_name":"新的名字"}`, 200, "")
	if out["display_name"] != "新的名字" || strings.Contains(logs.String(), "新的名字") || strings.Contains(logs.String(), token) {
		t.Fatal("改显示名称失败或日志写入了请求内容")
	}
	for _, part := range []string{id, "自动调整", "i1", "display-name"} {
		if !strings.Contains(logs.String(), part) {
			t.Fatal("日志缺少", part)
		}
	}
	if out := run("PUT", "/demo/model-ids", `{"model_ids":["next"],"base_model_ids":["stale"]}`, 409, "revision_conflict"); out["error"] != "模型标识刚在别处改过，请重新读取后再提交" {
		t.Fatal(out)
	}
}

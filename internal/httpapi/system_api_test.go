package httpapi

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"local-llm-monitor/internal/api"
	"local-llm-monitor/internal/entry"
	"local-llm-monitor/internal/strata"
)

func TestManagementWebCoverage(t *testing.T) {
	routes := map[string]bool{}
	testAPI(t).routes(func(pattern string, _ func(http.ResponseWriter, *http.Request)) { routes[pattern] = true })
	// 登录、跨站令牌和事件流在进入路由表之前处理。
	src, err := os.ReadFile("server.go")
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range regexp.MustCompile(`r.Method == "(\w+)" && p == "(/api/[^\"]+)"`).FindAllStringSubmatch(string(src), -1) {
		routes[m[1]+" "+m[2]] = true
	}
	aliases := map[string]string{
		"PUT /instances/{id}/models": "PUT /instances/{id}/model-ids", "POST /instances/{id}/port": "POST /instances/{id}/change-port",
		"PUT /instances/{id}": "PATCH /instances/{id}/config", "GET /instances/{id}/command-preview": "GET /instances/{id}/command",
		"GET /instances/{id}/oom-diagnosis": "GET /instances/{id}", "GET /frameworks/discover": "GET /frameworks/installed",
		"DELETE /frameworks/downloads/{id}": "POST /tasks/{id}/cancel", "POST /strata/jobs": "POST /strata/prepare",
		"DELETE /strata/jobs/{id}": "POST /tasks/{id}/cancel", "POST /strata/jobs/{id}/retry": "POST /tasks/{id}/retry",
		"GET /models/scan": "GET /models", "POST /recommendations": "POST /models/recommend", "POST /recommendations/estimate": "POST /models/estimate",
		"GET /takeover/jobs": "GET /tasks", "GET /takeover/jobs/{id}": "GET /tasks/{id}",
		"POST /takeover/proposals": "POST /takeover/preview", "POST /takeover/restore/{id}": "POST /takeover/restore",
		"GET /telemetry/range": "GET /metrics/range", "GET /telemetry/breakdown": "GET /metrics/breakdown",
	}
	ops := map[string]bool{}
	for _, op := range api.Operations {
		ops[op.Method+" "+op.Path] = true
	}
	for route := range routes {
		key := strings.Replace(route, " /api/", " /", 1)
		if !ops[key] && !ops[aliases[key]] && api.WebOnly[route] == "" {
			t.Error("未提供管理 API，也没说明原因", route)
		}
	}
	for route := range api.WebOnly {
		if !routes[route] {
			t.Error("网页未注册", route)
		}
	}
}

func systemCall(t *testing.T, a *Server) func(string, string, any, int) object {
	h := a.management().Control()
	return func(method, path string, body any, status int) object {
		t.Helper()
		var b bytes.Buffer
		if body != nil {
			json.NewEncoder(&b).Encode(body)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(method, "/api/v1"+path, &b))
		if w.Code != status || strings.Contains(w.Body.String(), "private-value") {
			t.Fatalf("%s %s 返回 %d，预期 %d 或包含私密信息", method, path, w.Code, status)
		}
		if status == 204 {
			if w.Body.Len() != 0 {
				t.Fatal(path)
			}
			return nil
		}
		var data object
		if err := json.Unmarshal(w.Body.Bytes(), &data); err != nil {
			t.Fatal(err)
		}
		return data
	}
}

func TestManagementDownload(t *testing.T) {
	a := testAPI(t)
	a.Entry = &entry.Manager{}
	a.Strata = &strata.Manager{}
	a.Downloader.HTTPClient = &http.Client{Transport: apiReleaseTransport(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/asset" {
			<-r.Context().Done()
			return
		}
		fmt.Fprintf(w, `[{"tag_name":"b1","html_url":"https://x:private-value@github.com/release?sig=private-value","assets":[{"id":42,"name":"llama-b1-bin-linux-x64.zip","size":1,"digest":"sha256:%064d","browser_download_url":"https://github.com/asset?sig=private-value"}]}]`, 0)
	})}
	call := systemCall(t, a)
	call("GET", "/frameworks/releases?framework=llama.cpp&refresh=true", nil, 200)
	j := call("POST", "/frameworks/downloads", object{"tag": "b1", "asset_id": 42}, 202)
	path := "/tasks/" + j["id"].(string)
	if j["kind"] != "download" || call("GET", path, nil, 200)["id"] != j["id"] || call("POST", path+"/cancel", nil, 200)["state"] != "cancelled" {
		t.Fatal(j)
	}
	for _, op := range []string{"cancel", "retry"} {
		if call("POST", path+"/"+op, nil, 409)["code"] != "conflict" {
			t.Error(op)
		}
	}
}

func TestManagementModelsAndSettings(t *testing.T) {
	a, v, model, live := recommendationAPI(t)
	call := systemCall(t, a)
	p := call("GET", "/frameworks/"+v.ID, nil, 200)["params"].([]any)
	if len(p) == 0 || len(p[0].(object)) != 10 {
		t.Fatal("参数目录字段不符")
	}
	in := object{"model_path": model, "framework_version_id": v.ID}
	if len(call("POST", "/models/recommend", in, 200)["tiers"].([]any)) != 3 {
		t.Fatal("档位不全")
	}
	in["env"] = []object{{"key": "HF_TOKEN", "value": "private-value"}}
	if call("POST", "/models/estimate", in, 200)["usage"] == nil {
		t.Fatal("缺少占用估算")
	}
	for _, body := range []object{{"dirs": []string{}}, {"dirs": []string{}, "base_revision": ""}} {
		out := call("PUT", "/models/dirs", body, 428)
		if out["code"] != "revision_required" || !strings.Contains(out["error"].(string), "/models/dirs") {
			t.Fatal(out)
		}
	}
	dirs := object{"base_revision": "0", "dirs": []string{filepath.Dir(model)}}
	call("PUT", "/models/dirs", dirs, 200)
	if call("PUT", "/models/dirs", dirs, 409)["code"] != "revision_conflict" || call("GET", "/models", nil, 200)["models"].([]any)[0].(object)["path"] != model {
		t.Fatal("目录修订或扫描有误")
	}
	call("POST", "/host/reprobe", nil, 200)
	g := call("PUT", "/settings/gpus", object{"id": live.Cards[0].StableID, "monitored": false}, 200)["gpus"].([]any)[0].(object)
	if g["monitored"] != false || g["id"] != live.Cards[0].StableID {
		t.Fatal(g)
	}
	if len(call("PUT", "/settings/dashboard-charts", object{"hidden": []string{"cpu", "cpu"}}, 200)["hidden"].([]any)) != 1 {
		t.Fatal("未去重")
	}
	call("DELETE", "/frameworks/"+v.ID, nil, 204)
	call("GET", "/frameworks/"+v.ID, nil, 404)
}

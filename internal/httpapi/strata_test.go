package httpapi

import (
	"database/sql"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/strata"
)

func TestStrataRoutes(t *testing.T) {
	a := testAPI(t)
	a.Strata = &strata.Manager{Registry: a.Registry}
	remote := apiSession(t, a, auth.Remote)
	if jobs := remote("GET", "/api/strata/jobs", nil, 200)["jobs"].([]any); len(jobs) != 0 {
		t.Fatal(jobs)
	}
	remote("GET", "/api/strata/models?version_id=missing", nil, 404)
	remote("POST", "/api/strata/scan", object{"version_id": "v", "path": "/m", "unexpected": true}, 400)
	remote("POST", "/api/strata/jobs", object{}, 400)
	remote("POST", "/api/strata/jobs/missing/retry", nil, 404)
	remote("DELETE", "/api/strata/jobs/missing", nil, 404)
}

func TestStrataInstanceInfoHTTP(t *testing.T) {
	a, call, i, _ := managedAPI(t)
	const list = "/api/instances"
	detail := list + "/" + i.ID
	if _, ok := call("GET", detail, nil, 200)["strata"]; ok {
		t.Fatal("llama.cpp 生产实例不应返回 strata")
	}

	path := filepath.Join(t.TempDir(), "strata-m.json")
	const config = `{"exe":"component:strata-engine","arch":"hy4-flash","args":["--ctx","8192"]}`
	if err := os.WriteFile(path, []byte(config), 0600); err != nil {
		t.Fatal(err)
	}
	if err := a.Store.Write(t.Context(), func(tx *sql.Tx) error {
		if _, err := tx.Exec(`UPDATE framework_versions SET framework='strata' WHERE id=?`, i.Config.FrameworkVersionID); err != nil {
			return err
		}
		_, err := tx.Exec(`UPDATE instances SET model_path=? WHERE id=?`, path, i.ID)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	want := object{"engine": "hy4_gguf", "context_flag": "--ctx"}
	for endpoint, info := range map[string]object{
		list:   call("GET", list, nil, 200)["instances"].([]any)[0].(object),
		detail: call("GET", detail, nil, 200),
	} {
		if !reflect.DeepEqual(info["strata"], want) {
			t.Errorf("%s 返回 strata=%v，预期 %v", endpoint, info["strata"], want)
		}
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if _, ok := call("GET", detail, nil, 200)["strata"]; ok {
		t.Fatal("模型配置已删除，不应返回 strata")
	}
}

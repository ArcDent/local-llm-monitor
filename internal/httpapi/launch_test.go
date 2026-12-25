package httpapi

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/unitgen"
)

type launchAPIManager struct {
	apiManager
	argv []string
}

func (m launchAPIManager) GetUnitProperties(context.Context, string) (systemd.UnitProperties, error) {
	return systemd.UnitProperties{ExecStart: [][]string{m.argv}, ActiveState: "inactive"}, nil
}

func (m launchAPIManager) StartUnit(context.Context, string, time.Duration) error {
	return errors.New("启动失败：api_key=synthetic-value")
}

func TestLaunchRoutes(t *testing.T) {
	a := testAPI(t)
	call := apiSession(t, a, auth.Remote)
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "bin"), 0700); err != nil {
		t.Fatal(err)
	}
	for file, body := range map[string]string{
		"pyvenv.cfg": "", "bin/python": vllmTestPython + `echo '{"vllm":"0.28.0"}'`,
		"bin/vllm": "#!/bin/sh\necho '  --config FILE  config\n  --uvicorn-log-level LEVEL  log level\n  --hf-token TOKEN  auth'\n",
	} {
		if err := os.WriteFile(filepath.Join(root, file), []byte(body), 0700); err != nil {
			t.Fatal(err)
		}
	}
	version := call("POST", "/api/frameworks", object{"framework": "vllm", "install_root": root}, 200)
	v, err := a.Registry.Get(t.Context(), version["id"].(string))
	if err != nil {
		t.Fatal(err)
	}
	cfg := instance.InstanceConfig{
		Name: "demo", FrameworkVersionID: v.ID, ModelPath: "/models/demo", ListenHost: "127.0.0.1", ListenPort: 8123,
		APIKeyFile: "/keys/inference", WorkingDir: root,
		Args: []instance.ArgEntry{{Flag: "--hf-token", Value: "synthetic-value"}},
		Env:  []unitgen.EnvPair{{Key: "HF_TOKEN", Value: "synthetic-value"}, {Key: "HTTP_PROXY", Value: "user:synthetic-value@host:8080"}},
	}
	const runtimeRoot = "/run/user/1000"
	argv := []string{v.InstallRoot + "/bin/python", v.BinaryPath, "serve", cfg.ModelPath, "--host", cfg.ListenHost, "--port", "8123", "--config", runtimeRoot + "/llm-monitor-runtime/llm-demo/config.yaml", "--uvicorn-log-level", "warning", "--hf-token", "synthetic-value"}
	a.Instances = instance.NewService(instance.Deps{
		Store: a.Store, Registry: a.Registry, Manager: launchAPIManager{argv: argv}, UnitDir: filepath.Join(root, "units"), RuntimeRootDir: runtimeRoot,
		TailLogs: func(context.Context, string) (string, error) { return "加载失败：Bearer synthetic-value", nil },
	})
	const instances = "/api/instances"
	for _, path := range []string{instances, instances + "/preview"} {
		if call("POST", path, object{}, 400)["code"] != "bad_request" {
			t.Fatal("未拒绝空配置", path)
		}
	}
	checkClean := func(response object) {
		t.Helper()
		if strings.Contains(fmt.Sprint(response), "synthetic-value") {
			t.Fatal("返回了未脱敏的参数、环境变量或日志")
		}
	}
	preview := call("POST", instances+"/preview", object{"config": cfg}, 200)
	checkClean(preview)
	command := preview["command"].(string)
	if preview["log_level_warning"] != true || !strings.Contains(command, `"--config"`) || !strings.Contains(command, `"warning"`) || strings.Contains(command, "--hf-token") || strings.Contains(command, cfg.APIKeyFile) {
		t.Fatal(preview)
	}
	bad := cfg
	bad.Args = []instance.ArgEntry{{Flag: "--uvicorn-log-level", Value: "info"}}
	checkClean(call("POST", instances, object{"config": bad}, 400))
	bad.Args = []instance.ArgEntry{{Flag: "--api-key", Value: "synthetic-value"}}
	checkClean(call("POST", instances, object{"config": bad}, 400))
	created := call("POST", instances, object{"config": cfg, "summary": "首次启动"}, 200)
	checkClean(created)
	i, st := created["instance"].(object), created["status"].(object)
	if st["State"] != "failed" || !strings.Contains(st["Reason"].(string), "[已隐藏]") || !strings.Contains(st["TailLogs"].(string), "[已隐藏]") || st["ExecStart"] != nil {
		t.Fatal(st)
	}
	endpoint := instances + "/" + i["ID"].(string)
	renamed := cfg
	renamed.Env = []unitgen.EnvPair{{Key: "https_proxy", Value: "[已隐藏]"}}
	if got := call("PUT", endpoint, object{"config": renamed, "base_revision_id": i["CurrentRevisionID"]}, 400); !strings.Contains(got["error"].(string), "没有可还原的值") {
		t.Fatal(got)
	}
	checkClean(call("POST", instances, object{"config": cfg}, 409))
	for _, path := range []string{instances, endpoint, endpoint + "/revisions"} {
		checkClean(call("GET", path, nil, 200))
	}
	stored := call("GET", endpoint+"/command-preview", nil, 200)
	checkClean(stored)
	if stored["command"] != command || stored["log_level_warning"] != true {
		t.Fatal("已保存命令与创建前预览不一致", stored)
	}
	async := call("POST", endpoint+"/start?async=1", nil, 200)
	checkClean(async)
	if async["State"] != "failed" || async["TailLogs"] != st["TailLogs"] {
		t.Fatal(async)
	}
	checkClean(call("POST", endpoint+"/start", nil, 400))
}

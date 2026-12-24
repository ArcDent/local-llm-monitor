package httpapi

import (
	"database/sql"
	"errors"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/unitgen"
)

func TestFinishLaunchReservationRunningWithError(t *testing.T) {
	bound := false
	finishLaunchReservation(func(id, state string) {
		bound = id == "one" && state == "running"
	}, func() { t.Fatal("生产实例仍在运行，不能提前释放预留") }, "one", "running", errors.New("健康修订保存失败"))
	if !bound {
		t.Fatal("没有绑定已就绪的生产实例")
	}
}

func TestCreateRejectsMaskedCredentialsHTTP(t *testing.T) {
	a, v, model, _ := recommendationAPI(t)
	call := apiSession(t, a, auth.Local)
	cfg := instance.InstanceConfig{Name: "demo", FrameworkVersionID: v.ID, ModelPath: model, WorkingDir: filepath.Dir(model), ListenHost: "127.0.0.1", ListenPort: 8123,
		Env: []unitgen.EnvPair{{Key: "LABEL", Value: "[已隐藏]"}}, Args: []instance.ArgEntry{{Flag: "--alias", Value: "[已隐藏]"}, {Flag: "--metrics"}}}
	plan, err := a.Instances.LaunchPlan(cfg, v)
	if err != nil {
		t.Fatal(err)
	}
	a.Instances = instance.NewService(instance.Deps{Store: a.Store, Registry: a.Registry, Manager: launchAPIManager{argv: append([]string{plan.BinaryPath}, plan.Args...)}, UnitDir: t.TempDir(), ToolBinaryPath: "/bin/tool"})
	const path = "/api/instances"
	checkRejected := func(key, flag string) {
		t.Helper()
		cfg.Env[0].Key, cfg.Args[0].Flag = key, flag
		got := call("POST", path, object{"config": cfg, "ignore_resource_warning": true}, 400)
		if !strings.Contains(got["error"].(string), "脱敏占位值") || len(a.pendingLaunches) != 0 {
			t.Fatal(got, a.pendingLaunches)
		}
	}
	checkRejected("HF_TOKEN", "--alias")
	checkRejected("LABEL", "--hf-token")
	cfg.Args[0].Flag = "--alias"
	created := call("POST", path, object{"config": cfg, "ignore_resource_warning": true}, 200)
	saved, err := a.Instances.Get(t.Context(), created["instance"].(object)["ID"].(string))
	if err != nil || saved.Config.Env[0].Value != "[已隐藏]" || saved.Config.Args[0].Value != "[已隐藏]" {
		t.Fatal("非敏感字段应保留原值", err)
	}
}

func TestPreviewMetricsOnlyForNewInstanceHTTP(t *testing.T) {
	a, v, model, _ := recommendationAPI(t)
	call := apiSession(t, a, auth.Local)
	cfg := instance.InstanceConfig{Name: "one", FrameworkVersionID: v.ID, ModelPath: model, ListenHost: "127.0.0.1", ListenPort: 8123}
	if err := a.Store.Write(t.Context(), func(tx *sql.Tx) error {
		return instance.RecordRevision(t.Context(), tx, instance.Instance{ID: "one", CurrentRevisionID: "r1", LastUnitRev: 1, Config: cfg}, "保存已有配置")
	}); err != nil {
		t.Fatal(err)
	}
	create := call("POST", "/api/instances/preview", object{"config": cfg}, 200)["command"].(string)
	stored := call("GET", "/api/instances/one/command-preview", nil, 200)["command"].(string)
	if strings.Count(create, `"--metrics"`) != 1 || strings.Contains(stored, "--metrics") {
		t.Fatal("只有新建预览应补上 --metrics", create, stored)
	}
}

func TestInstanceNextStartActionHTTP(t *testing.T) {
	a, call, i, _ := managedAPI(t)
	for _, tc := range []struct{ reason, want string }{
		{"", ""},
		{"框架版本的启动方式已变化，重新保存配置后才能启动", "resave"},
		{`框架版本的运行库路径已变化，api_key="synthetic-value；其他限制"`, "edit"},
	} {
		if err := a.Store.Write(t.Context(), func(tx *sql.Tx) error {
			_, err := tx.Exec(`UPDATE instances SET next_start_blocked_reason=? WHERE id=?`, tc.reason, i.ID)
			return err
		}); err != nil {
			t.Fatal(err)
		}
		info := call("GET", "/api/instances/"+i.ID, nil, 200)
		if got, ok := info["next_start_action"]; ok != (tc.want != "") || ok && got != tc.want {
			t.Errorf("启动限制 %q 返回 %v，期望 %q", tc.reason, got, tc.want)
		}
		if tc.want == "edit" {
			reason := info["instance"].(object)["NextStartBlockedReason"].(string)
			if !strings.Contains(reason, "[已隐藏]") || strings.Contains(reason, "；") {
				t.Fatalf("此用例应在脱敏后看不到第二条限制，实际为 %q", reason)
			}
		}
	}
}

func TestInstanceSensitiveEnvRoundTripHTTP(t *testing.T) {
	a, call, i, _ := managedAPI(t)
	cfg := i.Config
	for _, key := range []string{"APIKEY", "MY_APIKEY", "AUTHTOKEN", "ACCESSTOKEN"} {
		cfg.Env = append(cfg.Env, unitgen.EnvPair{Key: key, Value: "synthetic-" + key})
	}
	masked := cfg
	masked.Args = []instance.ArgEntry{{Flag: "--max-total-tokens", Value: "8192"}, {Flag: "--image-min-tokens", Value: "256"}}
	clean(&masked)
	for _, pair := range masked.Env {
		if pair.Value != "[已隐藏]" {
			t.Fatal("环境变量未脱敏", pair.Key)
		}
	}
	if masked.Args[0].Value != "8192" || masked.Args[1].Value != "256" {
		t.Fatal("普通参数不应脱敏", masked.Args)
	}
	const path = "/api/instances"
	endpoint := path + "/" + i.ID
	updated := call("PUT", endpoint, object{"config": cfg}, 200)
	listed := call("GET", path, nil, 200)["instances"].([]any)[0].(object)["instance"].(object)
	detail := call("GET", endpoint, nil, 200)
	revisions := call("GET", endpoint+"/revisions", nil, 200)
	for _, row := range []object{updated, listed, detail["instance"].(object), detail["revisions"].([]any)[0].(object), revisions["revisions"].([]any)[0].(object)} {
		env := row["Config"].(object)["Env"].([]any)
		for j, pair := range cfg.Env {
			if env[j].(object)["Key"] != pair.Key || env[j].(object)["Value"] != "[已隐藏]" {
				t.Fatal("生产实例或历史修订未脱敏", pair.Key)
			}
		}
	}
	edit := detail["instance"].(object)["Config"].(object)
	edit["Description"] = "只修改描述"
	call("PUT", endpoint, object{"config": edit}, 200)
	saved, err := a.Instances.Get(t.Context(), i.ID)
	if err != nil || !slices.Equal(saved.Config.Env, cfg.Env) {
		t.Fatal("用已脱敏的配置保存时未恢复原值", err)
	}
}

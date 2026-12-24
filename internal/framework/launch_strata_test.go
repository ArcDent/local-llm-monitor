package framework

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

func TestStrataLaunchPlan(t *testing.T) {
	path := writeStrataConfig(t, "m.json", `{"exe":"component:strata-engine","args":["--native","/m.gguf"],"args_written":[],"open_browser":true,"cwd":"/old","api_key":"none","port":9,"host":"old"}`)
	m, err := LoadStrataModel(path)
	if err != nil {
		t.Fatal(err)
	}
	v := FrameworkVersion{Framework: FrameworkStrata, InstallRoot: "/opt/strata"}
	v.Capabilities = map[string]ParamDef{}
	in := LaunchInput{Strata: &StrataLaunch{Model: m, HomeDir: "/data/home", StateDir: "/data/instances/demo"},
		ListenHost: "127.0.0.1", ListenPort: 8080, RuntimeConfigPath: "/run/config.json", APIKeyFile: "/data/key",
		Env: []LaunchEnv{{"STRATA_CUSTOM", "1"}}}
	for _, a := range []struct{ name, layer, kind, value string }{
		{"--max-context", LayerEngine, "int", "8192"}, {"--parallel", LayerServer, "int", "2"},
		{"max_queue", LayerConfig, "int", "4"}, {"queue_timeout", LayerConfig, "float", "1.5"},
		{"drafting", LayerConfig, "string", "off"},
		{"STRATA_KV_GROW", LayerEnv, "string", "0"},
	} {
		v.Capabilities[a.name] = ParamDef{Canonical: a.name, Layer: a.layer, ValueType: a.kind}
		in.Args = append(in.Args, LaunchArg{Flag: a.name, Value: a.value})
	}
	want := `{"args":["--native","/m.gguf"],"cwd":"/opt/strata/control","drafting":"off","exe":"component:strata-engine","log":"/data/instances/demo/engine.log","max_queue":4,"queue_timeout":1.5,"user_args":["--max-context","8192"]}`
	args := strings.Fields("/opt/strata/control/serve/server.py --engine strata --config /run/config.json --host 127.0.0.1 --port 8080 --parallel 2")
	for range 2 {
		p, err := BuildLaunchPlan(v, nil, in)
		if err != nil || p.RuntimeConfigBase != want || !slices.Equal(p.Args, args) || p.BinaryPath != "/opt/strata/control/python/bin/python3" || !p.UsesRuntimeConfigKey || RequiresWarningLogWithAPIKey(v) {
			t.Fatal(p, err)
		}
		if !slices.Equal(p.Env, []LaunchEnv{{"HOME", "/data/home"}, {"STRATA_COMPONENTS_DIR", "/opt/strata/components"}, {"STRATA_INSTALL_DIR", "/data/install"}, {"STRATA_CONTROL_INSTALL", "1"}, {"STRATA_NO_PRESET", "1"}, {"STRATA_NO_ACQUIRE", "1"}, {"STRATA_NO_HANDOVER", "1"}, {"STRATA_CUSTOM", "1"}, {"STRATA_KV_GROW", "0"}}) {
			t.Fatal(p.Env)
		}
	}
}

func TestStrataLaunchConfigSwitches(t *testing.T) {
	catalog, err := LoadParamCatalog(FrameworkStrata)
	if err != nil {
		t.Fatal(err)
	}
	v := FrameworkVersion{Framework: FrameworkStrata, InstallRoot: "/opt/strata"}
	in := LaunchInput{Strata: &StrataLaunch{Model: StrataModel{Engine: StrataEngineMain}}, RuntimeConfigPath: "/run/config.json",
		Args: []LaunchArg{{Flag: "answer_room", Value: "false"}, {Flag: "sampling.loop_cd_thinking", Value: "true"}, {Flag: "drafting", Value: "false"}}}
	p, err := BuildLaunchPlan(v, catalog, in)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`"answer_room":false`, `"sampling":{"loop_cd_thinking":true}`, `"drafting":"false"`} {
		if !strings.Contains(p.RuntimeConfigBase, want) {
			t.Errorf("运行时配置缺少 %s，实际为 %s", want, p.RuntimeConfigBase)
		}
	}
}

func TestStrataLaunchSampling(t *testing.T) {
	catalog, err := LoadParamCatalog(FrameworkStrata)
	if err != nil {
		t.Fatal(err)
	}
	v := FrameworkVersion{Framework: FrameworkStrata, InstallRoot: "/opt/strata"}
	const original = `{"temperature":0.7,"min_p":0.05,"repeat_penalty":1.1}`
	for _, tc := range []struct {
		base string
		args []LaunchArg
		want string
	}{
		{original, []LaunchArg{{Flag: "sampling.temperature", Value: "0.3"}, {Flag: "sampling.repetition_penalty", Value: "1.2"}},
			`{"min_p":0.05,"repetition_penalty":1.2,"temperature":0.3}`},
		{"", []LaunchArg{{Flag: "sampling.repeat_last_n", Value: "32"}}, `{"penalty_last_n":32}`},
		{original, nil, original},
	} {
		m := StrataModel{Engine: StrataEngineQwen35MoE, Config: map[string]json.RawMessage{}}
		if tc.base != "" {
			m.Config["sampling"] = json.RawMessage(tc.base)
		}
		in := LaunchInput{Strata: &StrataLaunch{Model: m}, Args: tc.args, RuntimeConfigPath: "/run/config.json"}
		p, err := BuildLaunchPlan(v, catalog, in)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(p.RuntimeConfigBase, `"sampling":`+tc.want) || strings.Contains(p.RuntimeConfigBase, `"sampling.`) {
			t.Errorf("期望 sampling 为 %s，实际运行时配置为 %s", tc.want, p.RuntimeConfigBase)
		}
		if string(m.Config["sampling"]) != tc.base {
			t.Errorf("模型配置的 sampling 被改写：%s", m.Config["sampling"])
		}
	}
}

func TestStrataLaunchEnv(t *testing.T) {
	const env = `{"STRATA_HALO_Q4":"1","STRATA_PLE_BATCH":2}`
	path := writeStrataConfig(t, "m.json", `{"exe":"component:strata-engine","args":["--native","/m.gguf"],"env":`+env+`}`)
	m, err := LoadStrataModel(path)
	if err != nil {
		t.Fatal(err)
	}
	catalog, err := LoadParamCatalog(FrameworkStrata)
	if err != nil {
		t.Fatal(err)
	}
	v := FrameworkVersion{Framework: FrameworkStrata, InstallRoot: "/opt/strata"}
	want := LaunchEnv{"STRATA_HALO_Q4", "0"}
	for _, in := range []LaunchInput{
		{Env: []LaunchEnv{want}},
		{Args: []LaunchArg{{Flag: want.Key, Value: want.Value}}},
	} {
		in.Strata = &StrataLaunch{Model: m}
		in.RuntimeConfigPath = "/run/config.json"
		p, err := BuildLaunchPlan(v, catalog, in)
		if err != nil || !strings.Contains(p.RuntimeConfigBase, `"env":{"STRATA_PLE_BATCH":2}`) || !slices.Contains(p.Env, want) {
			t.Error(p, err)
		}
		if string(m.Config["env"]) != env {
			t.Fatalf("模型配置的 env 被改写：%s", m.Config["env"])
		}
	}
}

func TestStrataLaunchHy4GGUFContext(t *testing.T) {
	path := writeStrataConfig(t, "m.json", `{"exe":"component:strata-engine","arch":"hy4-flash","args":["--context","8192"],"env":{"HY4_FLASH_DIRECT_CONTEXT":"8192"}}`)
	m, err := LoadStrataModel(path)
	if err != nil {
		t.Fatal(err)
	}
	v := FrameworkVersion{Framework: FrameworkStrata, InstallRoot: "/opt/strata"}
	v.Capabilities = map[string]ParamDef{"--context": {Layer: LayerEngine, ValueType: "int"}}
	in := LaunchInput{Strata: &StrataLaunch{Model: m}, RuntimeConfigPath: "/run/config.json"}
	in.Args = []LaunchArg{{Flag: "--context", Value: "4096"}}
	p, err := BuildLaunchPlan(v, nil, in)
	if err != nil || strings.Contains(p.RuntimeConfigBase, "HY4_FLASH_DIRECT_CONTEXT") || !strings.Contains(p.RuntimeConfigBase, `"user_args":["--context","4096"]`) {
		t.Error(p, err)
	}
	in.Args = nil
	p, err = BuildLaunchPlan(v, nil, in)
	if err != nil || !strings.Contains(p.RuntimeConfigBase, `"env":{"HY4_FLASH_DIRECT_CONTEXT":"8192"}`) {
		t.Error(p, err)
	}
}

func TestStrataLaunchRules(t *testing.T) {
	v := FrameworkVersion{Framework: FrameworkStrata, InstallRoot: t.TempDir()}
	v.Capabilities = map[string]ParamDef{"--expert-cache": {Engines: []string{StrataEngineMain}}, "private": {Protected: true}}
	launch := &StrataLaunch{Model: StrataModel{Engine: StrataEngineQwen35MoE}}
	check := func(in LaunchInput, reason string) {
		t.Helper()
		in.Strata = launch
		if err := ValidateFrameworkLaunchRules(v, nil, in); err == nil || !strings.Contains(err.Error(), reason) {
			t.Errorf("%+v 应拒绝并说明 %s，实际 %v", in, reason, err)
		}
	}
	for name := range strings.FieldsSeq("--api-key --no-api-key api_key api_keys telemetry_read_key STRATA_API_KEY STRATA_TELEMETRY_KEY HOME STRATA_COMPONENTS_DIR STRATA_INSTALL_DIR STRATA_CONTROL_INSTALL STRATA_NO_PRESET STRATA_NO_ACQUIRE STRATA_NO_HANDOVER --config --engine --host --port private") {
		check(LaunchInput{Args: []LaunchArg{{Flag: name}}}, name)
		check(LaunchInput{Env: []LaunchEnv{{name, "x"}}}, name)
	}
	for name := range strings.FieldsSeq("--lazy lazy_load --idle-unload idle_unload_s --replicas --split-serve --before-load before_load --mcp-config mcp_servers --layer-split --peer-device --gpu") {
		check(LaunchInput{Args: []LaunchArg{{Flag: name, Value: "0,1"}}}, "暂不支持")
	}
	check(LaunchInput{CompanionPaths: []string{"/v.gguf"}}, "视觉")
	check(LaunchInput{Args: []LaunchArg{{Flag: "--expert-cache"}}}, "--expert-cache 对这个模型不起作用，请删除")
	check(LaunchInput{Args: []LaunchArg{{Flag: "--expert-vram"}, {Flag: "--expert-slots"}}}, "互斥")
	launch.Model.Shape = "hy4"
	check(LaunchInput{}, "请先准备这个模型")
}

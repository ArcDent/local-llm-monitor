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

func TestStrataGPUBackend(t *testing.T) {
	v := FrameworkVersion{Framework: FrameworkStrata, InstallRoot: "/opt/strata"}
	for _, tc := range []struct{ backend, other, key string }{
		{"cuda", "HIP_VISIBLE_DEVICES", "CUDA_VISIBLE_DEVICES"},
		{"hip", "CUDA_VISIBLE_DEVICES", "HIP_VISIBLE_DEVICES"},
		{"hip", "CUDA_VISIBLE_DEVICES", "ROCR_VISIBLE_DEVICES"},
	} {
		m := StrataModel{Backend: tc.backend, Engine: StrataEngineMain}
		in := LaunchInput{Strata: &StrataLaunch{Model: m}, RuntimeConfigPath: "/run/config.json",
			Env: []LaunchEnv{{tc.other, "0,2"}, {tc.key, "1"}}}
		if err := ValidateFrameworkLaunchRules(v, nil, in); err != nil {
			t.Fatal(tc, err)
		}
		p, err := BuildLaunchPlan(v, nil, in)
		if err != nil || m.StrataGPU("", in.Env) != in.Env[1] || !slices.Contains(p.Env, in.Env[0]) || !slices.Contains(p.Env, in.Env[1]) {
			t.Fatal(tc, p.Env, err)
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

func TestStrataHy4OfficialConfig(t *testing.T) {
	// 0.2.41 的 hy4_flash.config 实际输出，替换了临时目录，exe 按 setup.py 写成引擎包引用。
	const config = `{"exe": "component:strata-engine", "cwd": "/data", "arch": "hy4-flash", "backend": "cuda", "model_name": "hy4-flash", "tokenizer": "/data/pack/tokenizer", "args": ["--native", "/data/a.gguf", "--pack", "/data/pack", "--context", "8192", "--expert-vram", "1"], "env": {"STRATA_MMQ_KQ": "1",
  "STRATA_HY4_FLASH_INDEXER": "1",
  "STRATA_HY4_FLASH_DENSE_ARENA": "1",
  "STRATA_HY4_FLASH_DEVICE_EPOCH": "1",
  "STRATA_HY4_FLASH_COMPACT_PAIR_GU": "1",
  "STRATA_HY4_FLASH_RESIDENT_PAIR_GU": "1",
  "STRATA_HY4_FLASH_PIN_EXPERT_MMAP": "1",
  "STRATA_HY4_FLASH_GRAPHS": "1",
  "STRATA_HY4_FLASH_TOKEN_GRAPH": "1",
  "STRATA_HY4_FLASH_ASYNC_MOE": "1",
  "STRATA_HY4_FLASH_HOT_CACHE": "1",
  "STRATA_HY4_FLASH_ASYNC_COMPACT_MISS": "1",
  "STRATA_HY4_FLASH_ASYNC_DEVICE_PLAN": "1",
  "STRATA_HY4_FLASH_ASYNC_ROUTER_PUBLISH": "1",
  "STRATA_HY4_FLASH_ASYNC_SHARED_STREAM": "1",
  "STRATA_HY4_FLASH_CPU_CACHE_FIRST": "1",
  "STRATA_HY4_FLASH_CPU_DIRECT_PARTS": "1", "STRATA_CPU_Q81_VECTOR_QUANT": "1", "STRATA_CPU_Q81_PAIR_GU": "1",
  "STRATA_HY4_FLASH_PREFILL_PIPELINE": "1",
  "STRATA_HY4_FLASH_PREFILL_RESIDENT_MMQ": "1",
  "STRATA_HY4_FLASH_PREFILL_ROW_PLAN": "1",
  "STRATA_HY4_FLASH_PREFILL_ROW_SCATTER": "1",
  "STRATA_HY4_FLASH_PREFILL_QUANT_REUSE": "1",
  "STRATA_HY4_FLASH_PREFILL_HOST_ASYNC": "1",
  "STRATA_HY4_FLASH_PREFILL_DIRECT_DMA": "1",
  "STRATA_HY4_FLASH_CPU_Q81_ALIGNED": "1",
  "STRATA_HY4_FLASH_PREFILL_LAYER_MAJOR": "1",
  "STRATA_HY4_FLASH_ASYNC_MAP_SYNC_ONCE": "0",
  "STRATA_HY4_FLASH_ASYNC_SHARED_EARLY": "0",
  "STRATA_HY4_FLASH_ASYNC_SINGLE_PHASE": "0", "HY4_FLASH_ASYNC_PARALLEL_PIPELINE": "0", "HY4_FLASH_ASYNC_STAGE_PIPELINE": "0",
  "STRATA_HY4_FLASH_HOT_CPU_COLD_FIRST": "0", "STRATA_CPU_Q81_PAIR_VNNI": "0",
  "STRATA_HY4_FLASH_CPU_NATIVE_Q8K": "0",
  "STRATA_HY4_FLASH_PREFILL_BORROW": "0",
  "STRATA_HY4_FLASH_CPU_SPLIT": "auto",
  "STRATA_HY4_FLASH_CPU_MISS_MAX": "16",
  "STRATA_HY4_FLASH_CPU_WORKERS": "32",
  "STRATA_HY4_FLASH_PREFILL_OFFLOAD_MMQ": "64",
  "STRATA_HY4_FLASH_PREFILL_GROUP_ROWS": "1024",
  "STRATA_HY4_FLASH_PREFILL_CHUNK": "1024",
  "STRATA_HY4_FLASH_PREFILL_SUPERCHUNK": "8192", "HY4_FLASH_ASYNC_STAGE_MAX_MISSES": "2", "HY4_FLASH_DIRECT_CONTEXT": "8192",
  "STRATA_HY4_FLASH_KV": "f16"}, "kv": "fp16", "gpu": [0], "parallel": 1, "mtp": false, "mtp_resident_bytes": 0, "drafting": "off", "split_engine": "off"}`
	m, err := LoadStrataModel(writeStrataConfig(t, "strata-hy4.json", config))
	if err != nil {
		t.Fatal(err)
	}
	v := FrameworkVersion{Framework: FrameworkStrata, InstallRoot: "/opt/strata"}
	in := LaunchInput{Strata: &StrataLaunch{Model: m}, RuntimeConfigPath: "/run/config.json"}
	if err := ValidateFrameworkLaunchRules(v, nil, in); err != nil {
		t.Fatal(err)
	}
	p, err := BuildLaunchPlan(v, nil, in)
	if err != nil || !slices.Contains(p.Env, LaunchEnv{"CUDA_VISIBLE_DEVICES", "0"}) || strings.Contains(p.RuntimeConfigBase, `"gpu":`) {
		t.Fatal(p, err)
	}
	m.Config["split_engine"] = json.RawMessage(`"on"`)
	if err := ValidateFrameworkLaunchRules(v, nil, in); err == nil {
		t.Fatal("不能开启多卡拆分")
	}
}

func TestStrataEffectiveOptions(t *testing.T) {
	cat, err := LoadParamCatalog(FrameworkStrata)
	if err != nil {
		t.Fatal(err)
	}
	v := FrameworkVersion{Framework: FrameworkStrata, InstallRoot: "/opt/strata"}
	m := StrataModel{Engine: StrataEngineMain, Config: map[string]json.RawMessage{}}
	in := LaunchInput{RuntimeConfigPath: "/run/config.json", Strata: &StrataLaunch{Model: m}}
	check := func(reason string, args ...LaunchArg) {
		t.Helper()
		in.Args = args
		err := ValidateFrameworkLaunchRules(v, cat, in)
		if reason == "" && err != nil || reason != "" && (err == nil || !strings.Contains(err.Error(), reason)) {
			t.Fatalf("期望 %q，得到 %v", reason, err)
		}
	}
	check("--spec-min-p", LaunchArg{Flag: "--spec-min-p", Value: "0.5"}, LaunchArg{Flag: "drafting", Value: "off"})
	timeout := LaunchArg{Flag: "--queue-timeout", Value: "30"}
	check("--max-queue", timeout)
	m.Config["max_queue"] = json.RawMessage(`0`)
	check("", timeout)
	m.Config["max_queue"], m.Config["queue_timeout"] = json.RawMessage(`null`), json.RawMessage(`30`)
	check("--max-queue")
	check("", LaunchArg{Flag: "--max-queue", Value: "0"})
	delete(m.Config, "queue_timeout")
	in.Strata.Model.Engine = StrataEngineQwen35MoE
	in.Strata.Model.Args = []string{"--max-context", "32768"}
	check("--max-context", LaunchArg{Flag: "--ctx", Value: "8192"})
	in.Strata.Model.Engine = StrataEngineGlimmer
	in.Strata.Model.Args = []string{"--ctx", "8192", "--parallel", "1"}
	m.Config["gpu"] = json.RawMessage(`2`)
	m.Config["env"] = json.RawMessage(`{"CUDA_VISIBLE_DEVICES":"2"}`)
	in.Env = []LaunchEnv{{"CUDA_VISIBLE_DEVICES", "1"}}
	check("", LaunchArg{Flag: "--gpu", Value: "0"}, LaunchArg{Flag: "--parallel", Value: "4"})
	p, err := BuildLaunchPlan(v, cat, in)
	if err != nil || !strings.Contains(p.RuntimeConfigBase, `"user_args":["--parallel","4"]`) || !slices.Contains(p.Args, "--parallel") {
		t.Fatal(p, err)
	}
	if slices.Contains(p.Args, "--gpu") || strings.Contains(p.RuntimeConfigBase, "VISIBLE_DEVICES") || strings.Contains(p.RuntimeConfigBase, `"gpu":`) ||
		!slices.Contains(p.Env, LaunchEnv{"CUDA_VISIBLE_DEVICES", "0"}) || slices.Contains(p.Env, in.Env[0]) {
		t.Fatal(p, err)
	}
}

package framework

import (
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
)

func TestInstanceProvidersAndPolicies(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	providers := DetectProviders(t.Context())
	if len(providers) != 5 || (FrameworkVersion{Framework: "unknown"}).CheckInstanceSupport() == nil {
		t.Fatal(providers)
	}
	for _, p := range providers {
		if !p.SupportsInstances || (FrameworkVersion{Framework: p.ID}).CheckInstanceSupport() != nil {
			t.Error(p.ID)
		}
	}
	for id, want := range map[string][2]int{
		FrameworkLlamaCpp: {180, 945}, FrameworkSGLang: {600, 2205}, FrameworkVLLM: {600, 2205}, FrameworkKTransformers: {1200, 4005}, FrameworkStrata: {1200, 4005}, "unknown": {180, 945},
	} {
		p := DefaultRestartPolicy(id)
		if p.HealthTimeoutSec != want[0] || p.StartLimitIntervalSec != want[1] || p.RestartSec != 15 || p.StartLimitBurst != 3 || p.TimeoutStopSec != 60 || p.UMask != "0077" {
			t.Errorf("%s: %+v", id, p)
		}
	}
}

func TestRegistryCatalogFor(t *testing.T) {
	llama, err := LoadParamCatalog(FrameworkLlamaCpp)
	if err != nil {
		t.Fatal(err)
	}
	r := NewRegistry(nil, llama)
	for _, id := range []string{"", FrameworkLlamaCpp} {
		if c, err := r.CatalogFor(id); err != nil || c != llama {
			t.Fatal("没有复用传入的 llama.cpp 参数目录", err)
		}
	}
	if _, err := r.CatalogFor("unknown"); err == nil {
		t.Fatal("接受了未知框架")
	}
	var wg sync.WaitGroup
	for _, id := range []string{FrameworkSGLang, FrameworkKTransformers, FrameworkVLLM} {
		for range 4 {
			wg.Go(func() {
				c, err := r.CatalogFor(id)
				again, _ := r.CatalogFor(id)
				if err != nil || c != again || !c.IsProtected("--config") || c.IsProtected("--admin-api-key") != (id != FrameworkVLLM) || c.IsProtected("--kt-weight-path") != (id == FrameworkKTransformers) {
					t.Errorf("%s 参数目录缓存或受保护字段不符: %v", id, err)
				}
			})
		}
	}
	wg.Wait()
}

func TestWarningLogVersions(t *testing.T) {
	for _, tc := range []struct {
		id, versions string
		want         bool
	}{
		{FrameworkLlamaCpp, "b13302", false}, {FrameworkKTransformers, "1.0.0 2.1.0", true},
		{FrameworkSGLang, "0.4.x 0.5.9 v0.9.0 0.99.0.post1 1.0.0a1 1.0.0-alpha.1 1.0.0b2 1.0.0beta3 1.0.0rc1 1.0.0RC1.post2 1.0.0.dev0 invalid 2.0.0junk 9999999999999999999999.0.0", true},
		{FrameworkSGLang, "1.0.0 1.0.0.post1 1.0.1 v2.0.0dev0 1.0.1alpha1", false},
		{FrameworkVLLM, "0.8.5 0.11.0 0.28.9 0.28.10rc1 0.29.0.dev1 0.29.0rc2.dev0+cu128 invalid", true},
		{FrameworkVLLM, "0.29.0 v0.29.1.post1 0.30.0.dev0 1.0.0+cu128", false},
	} {
		for version := range strings.FieldsSeq(tc.versions) {
			v := FrameworkVersion{Framework: tc.id, ProbeResult: ProbeResult{Version: version}}
			if RequiresWarningLogWithAPIKey(v) != tc.want {
				t.Error(tc.id, version)
			}
		}
	}
	v := FrameworkVersion{Framework: FrameworkVLLM, Components: map[string]string{"vllm": "0.29.0"}}
	if RequiresWarningLogWithAPIKey(v) {
		t.Fatal("未读取组件版本")
	}
}

func TestLlamaLaunchCompatibility(t *testing.T) {
	v := FrameworkVersion{BinaryPath: "/opt/llama-server", LibPaths: []string{"/a", "/b"}}
	v.Capabilities = map[string]ParamDef{"--log-colors": {ValueType: "bool"}, "--api-key-file": {}, "--mmproj": {}}
	in := LaunchInput{ModelPath: "model", ListenHost: "::1", ListenPort: 8000, APIKeyFile: "/key", CompanionPaths: []string{"proj"},
		Args: []LaunchArg{{Flag: "--control-vector-layer-range", Values: []string{"3", "6"}}, {Flag: "--log-colors"}, {Flag: "--alias"}, {Flag: "--extra", Value: "x"}, {Flag: "--switch"}}, Env: []LaunchEnv{{"X", "a"}}}
	catalog, _ := LoadParamCatalog(FrameworkLlamaCpp)
	plan, err := BuildLaunchPlan(v, catalog, in)
	want := []string{"--model", "model", "--host", "::1", "--port", "8000", "--api-key-file", "/key", "--mmproj", "proj", "--control-vector-layer-range", "3", "6", "--log-colors", "--alias", "", "--extra", "x", "--switch"}
	if err != nil || plan.BinaryPath != v.BinaryPath || !slices.Equal(plan.Args, want) || !slices.Equal(plan.Env, []LaunchEnv{{"LD_LIBRARY_PATH", "/a:/b"}, {"X", "a"}}) || plan.UsesRuntimeConfigKey || plan.LogLevelWarning {
		t.Fatal(plan, err)
	}
	v.Framework = FrameworkLlamaCpp
	delete(v.Capabilities, "--mmproj")
	if err := ValidateFrameworkLaunchRules(v, catalog, in); err == nil {
		t.Fatal("未校验 --mmproj 能力")
	}
	v.UnknownFlags = []UnknownFlag{{Flag: "--mmproj"}}
	if err := ValidateFrameworkLaunchRules(v, catalog, in); err != nil {
		t.Fatal(err)
	}
}

func TestAppendUserArgsOptionalValue(t *testing.T) {
	var optional ParamDef
	if err := json.Unmarshal([]byte(`{"value_type":"string","optional_value":true}`), &optional); err != nil {
		t.Fatal(err)
	}
	catalog := &ParamCatalog{byFlag: map[string]*ParamDef{
		"--hf-token": &optional, "--plain": {ValueType: "string"}, "--shared": {ValueType: "string"},
	}}
	var v FrameworkVersion
	v.Capabilities = map[string]ParamDef{"--probed": optional, "--shared": optional}
	user := []LaunchArg{{Flag: "--hf-token"}, {Flag: "--hf-token", Value: "example"}, {Flag: "--plain"}, {Flag: "--probed"}, {Flag: "--shared"}}
	want := []string{"--hf-token", "--hf-token", "example", "--plain", "", "--probed", "--shared"}
	if got := appendUserArgs(nil, v, catalog, user); !slices.Equal(got, want) {
		t.Fatalf("启动参数为 %q，期望 %q", got, want)
	}
}

func TestPythonLaunchPlans(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(root+"/bin", 0700); err != nil {
		t.Fatal(err)
	}
	sg, vl := root+"/bin/sglang", root+"/bin/vllm"
	for _, script := range []string{sg, vl} {
		if err := os.WriteFile(script, nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	for _, tc := range []struct {
		id, mode, version, model string
		warning                  bool
		want                     []string
	}{
		{FrameworkSGLang, "script", "0.5.9", "m", true, []string{sg, "serve", "--model-path", "m", "--host", "::", "--port", "80", "--config", "/rt/config.yaml", "--log-level", "warning", "--enable-metrics"}},
		{FrameworkSGLang, "module", "1.0.0", "m", false, []string{"-I", "-m", "sglang.launch_server", "--model-path", "m", "--host", "::", "--port", "80", "--config", "/rt/config.yaml", "--enable-metrics"}},
		{FrameworkKTransformers, "script", "1.0.0", "m", true, []string{sg, "serve", "--model-path", "m", "--host", "::", "--port", "80", "--kt-weight-path", root, "--config", "/rt/config.yaml", "--log-level", "warning", "--enable-metrics"}},
		{FrameworkVLLM, "script", "0.11.0", "m", true, []string{vl, "serve", "m", "--host", "::", "--port", "80", "--config", "/rt/config.yaml", "--uvicorn-log-level", "warning"}},
		{FrameworkVLLM, "module", "0.29.0", "-m", false, []string{"-I", "-m", "vllm.entrypoints.cli.main", "serve", "--model", "-m", "--host", "::", "--port", "80", "--config", "/rt/config.yaml"}},
	} {
		v := FrameworkVersion{Framework: tc.id, InstallRoot: root, Source: map[string]any{"launch_mode": tc.mode}}
		v.Version = tc.version
		if tc.mode == "module" {
			v.InstallRoot, v.BinaryPath = "", root+"/bin/python"
		}
		in := LaunchInput{ModelPath: tc.model, ListenHost: "::", ListenPort: 80, APIKeyFile: "/key", RuntimeConfigPath: "/rt/config.yaml", Args: []LaunchArg{{Flag: "--dtype", Value: "auto"}}, Env: []LaunchEnv{{"PYTHONPATH", "/data"}}}
		if tc.id == FrameworkKTransformers {
			in.CompanionPaths = []string{root}
		}
		catalog, _ := LoadParamCatalog(tc.id)
		plan, err := BuildLaunchPlan(v, catalog, in)
		env := []LaunchEnv{{"PYTHONPATH", "/data"}}
		if tc.id == FrameworkVLLM && tc.warning {
			env = append(env, LaunchEnv{"VLLM_LOGGING_LEVEL", "WARNING"})
		}
		if err != nil || plan.BinaryPath != root+"/bin/python" || !slices.Equal(plan.Args, append(tc.want, "--dtype", "auto")) || !slices.Equal(plan.Env, env) || !plan.UsesRuntimeConfigKey || plan.LogLevelWarning != tc.warning {
			t.Fatal(tc.id, plan, err)
		}
		plan.Env[0].Value = "changed"
		if in.Env[0].Value != "/data" {
			t.Fatal("启动计划改写了输入环境变量")
		}
		in.RuntimeConfigPath = ""
		if _, err := BuildLaunchPlan(v, catalog, in); err == nil {
			t.Error("缺少运行时配置路径", tc.id)
		}
	}
}

func TestLaunchOptionRules(t *testing.T) {
	for _, tc := range []struct{ id, env, flags string }{
		{FrameworkLlamaCpp, "LLAMA_API_KEY LLAMA_ARG_API_KEY LLAMA_ARG_API_PREFIX LLAMA_ARG_SSL_KEY_FILE LLAMA_ARG_SSL_CERT_FILE LLAMA_ARG_CONTROL_VECTOR_LAYER_RANGE", "--api-prefix --ssl-key-file --ssl-cert-file"},
		{FrameworkSGLang, "SGLANG_API_KEY SGLANG_ADMIN_API_KEY", "--config --admin-api-key --ssl-keyfile --ssl-certfile --log-level"},
		{FrameworkKTransformers, "SGLANG_API_KEY SGLANG_ADMIN_API_KEY", "--kt-weight-path --ssl-keyfile --ssl-certfile --log-level"},
		{FrameworkVLLM, "VLLM_API_KEY VLLM_LOGGING_LEVEL", "--root-path --ssl-keyfile --ssl-certfile --uvicorn-log-level"},
	} {
		v := FrameworkVersion{Framework: tc.id}
		catalog, _ := LoadParamCatalog(tc.id)
		for name := range strings.FieldsSeq(tc.env + " " + tc.flags) {
			in := LaunchInput{APIKeyFile: "/key"}
			if strings.HasPrefix(name, "--") {
				in.Args = []LaunchArg{{Flag: name, Value: "debug"}}
			} else {
				in.Env = []LaunchEnv{{name, "INFO"}}
			}
			if err := ValidateFrameworkLaunchRules(v, catalog, in); err == nil || !strings.Contains(err.Error(), name) || strings.Contains(err.Error(), "INFO") {
				t.Error(tc.id, name, err)
			}
		}
	}
}

func TestLaunchRequiresHTTPPort(t *testing.T) {
	for flag, blocked := range map[string][]string{
		"--uds":       {FrameworkVLLM},
		"--grpc":      {FrameworkVLLM},
		"--headless":  {FrameworkVLLM},
		"--grpc-mode": {FrameworkSGLang, FrameworkKTransformers},
	} {
		want := flag + " 会让推理框架不在监听端口提供 HTTP 接口，健康检查和指标采集无法工作，不能设置"
		for _, id := range []string{FrameworkLlamaCpp, FrameworkVLLM, FrameworkSGLang, FrameworkKTransformers} {
			v := FrameworkVersion{Framework: id}
			in := LaunchInput{Args: []LaunchArg{{Flag: flag}}}
			err := ValidateFrameworkLaunchRules(v, nil, in)
			if !slices.Contains(blocked, id) {
				if err != nil {
					t.Errorf("%s 误拦了 %s：%v", id, flag, err)
				}
				continue
			}
			if err == nil || err.Error() != want {
				t.Errorf("%s 未按预期拒绝 %s：%v", id, flag, err)
			}
			in.Args[0].Flag += "-other"
			if err := ValidateFrameworkLaunchRules(v, nil, in); err != nil {
				t.Errorf("%s 误拦了 %s：%v", id, in.Args[0].Flag, err)
			}
		}
	}
}

func TestExplicitLaunchOptions(t *testing.T) {
	for _, id := range []string{FrameworkSGLang, FrameworkKTransformers, FrameworkVLLM} {
		v := FrameworkVersion{Framework: id, InstallRoot: t.TempDir()}
		catalog, _ := LoadParamCatalog(id)
		in := LaunchInput{APIKeyFile: "/key", RuntimeConfigPath: "/rt/config.yaml", Args: []LaunchArg{{Flag: v.logLevelFlag(), Value: "error"}}}
		if id == FrameworkVLLM {
			in.Env = []LaunchEnv{{"VLLM_LOGGING_LEVEL", "CRITICAL"}}
		} else {
			in.Args = append(in.Args, LaunchArg{Flag: "--enable-metrics"})
		}
		plan, err := BuildLaunchPlan(v, catalog, in)
		if err != nil || !slices.Equal(plan.Env, in.Env) || !plan.LogLevelWarning || plan.Args[1] != "serve" || slices.Contains(plan.Args, "warning") || strings.Count(strings.Join(plan.Args, " "), "--enable-metrics") != len(in.Args)-1 {
			t.Fatal(id, plan, err)
		}
		v.Capabilities = map[string]ParamDef{"--config": {}, "--enable-metrics": {}}
		in.Args, in.Env = nil, nil
		plan, err = BuildLaunchPlan(v, catalog, in)
		if id == FrameworkVLLM {
			if err != nil || slices.Contains(plan.Args, v.logLevelFlag()) || !slices.Equal(plan.Env, []LaunchEnv{{"VLLM_LOGGING_LEVEL", "WARNING"}}) {
				t.Fatal("未通过环境变量限制 vLLM 日志级别", plan, err)
			}
		} else if err == nil || !strings.Contains(err.Error(), "--log-level") {
			t.Fatal("缺少日志级别参数仍允许带密钥启动", plan, err)
		}
		in.APIKeyFile = ""
		in.Args = []LaunchArg{{Flag: v.logLevelFlag(), Value: "debug"}}
		plan, err = BuildLaunchPlan(v, catalog, in)
		if err != nil || plan.UsesRuntimeConfigKey || plan.LogLevelWarning || slices.Contains(plan.Args, "--config") || len(plan.Env) != 0 {
			t.Fatal(id, plan, err)
		}
	}
}

func TestCompanionWeights(t *testing.T) {
	dir, empty, hf := t.TempDir(), t.TempDir(), t.TempDir()
	gguf, other := filepath.Join(dir, "weight.GGUF"), filepath.Join(dir, "weight.bin")
	for _, path := range []string{gguf, other, filepath.Join(hf, "model.safetensors")} {
		if err := os.WriteFile(path, nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(filepath.Join(empty, "not-a-file.gguf"), 0700); err != nil {
		t.Fatal(err)
	}
	v := FrameworkVersion{Framework: FrameworkKTransformers}
	v.Capabilities = map[string]ParamDef{"--enable-metrics": {}}
	catalog, _ := LoadParamCatalog(v.Framework)
	in := LaunchInput{CompanionPaths: []string{dir}, WorkingDir: filepath.Dir(dir)}
	if err := ValidateFrameworkLaunchRules(v, catalog, in); err == nil || !strings.Contains(err.Error(), "--kt-weight-path") {
		t.Fatal("未校验 --kt-weight-path 能力")
	}
	v.UnknownFlags = []UnknownFlag{{Flag: "--kt-weight-path"}}
	for _, tc := range []struct {
		method, path string
		ok           bool
	}{
		{" gguf ", gguf, false}, {"GGUF", dir, false}, {"LLAMAFILE", dir, true}, {"LLAMAFILE", filepath.Base(dir), true},
		{"LLAMAFILE", gguf, false}, {"LLAMAFILE", empty, false}, {"LLAMAFILE", hf, false},
		{"AMXINT4", gguf, false}, {"FP8", empty, false}, {"FP8", hf, true}, {"FP8", dir, false},
		{"", dir, true}, {"", empty, false}, {"", gguf, false}, {"", other, false}, {"", dir + "/missing", false},
	} {
		in.Args = []LaunchArg{{Flag: "--kt-method", Value: tc.method}}
		in.CompanionPaths = []string{tc.path}
		if err := ValidateFrameworkLaunchRules(v, catalog, in); (err == nil) != tc.ok {
			t.Error(tc, err)
		} else if (tc.method == "LLAMAFILE" || tc.method == "") && tc.path == gguf && err.Error() != "LLAMAFILE 计算方法需要包含 .gguf 文件的目录，请填写该文件所在目录" {
			t.Error(err)
		}
	}
	in = LaunchInput{CompanionPaths: []string{gguf, dir}}
	if err := ValidateFrameworkLaunchRules(v, catalog, in); err == nil {
		t.Fatal("接受了多条 KTransformers 配套权重路径")
	}
	for _, id := range []string{FrameworkSGLang, FrameworkVLLM} {
		if err := ValidateFrameworkLaunchRules(FrameworkVersion{Framework: id}, nil, LaunchInput{CompanionPaths: []string{dir}}); err == nil {
			t.Error(id)
		}
	}
}

func TestLlamaAutoMetrics(t *testing.T) {
	v := FrameworkVersion{Framework: FrameworkLlamaCpp}
	v.Capabilities = map[string]ParamDef{"--metrics": {}}
	for _, tc := range []struct {
		auto              bool
		flags             string
		metrics, conflict bool
	}{
		{false, "", false, false}, {true, "", true, false}, {true, "--metrics", true, false},
		{true, "--no-metrics --no-slots", false, false}, {false, "--no-slots", false, false},
		{true, "--no-slots", false, true}, {false, "--metrics --no-slots", false, true},
	} {
		in := LaunchInput{AutoMetrics: tc.auto}
		for flag := range strings.FieldsSeq(tc.flags) {
			in.Args = append(in.Args, LaunchArg{Flag: flag})
		}
		plan, err := BuildLaunchPlan(v, nil, in)
		if tc.conflict {
			if err == nil || !strings.Contains(err.Error(), "--no-slots") || ValidateFrameworkLaunchRules(v, nil, in) == nil {
				t.Error(tc, err)
			}
			continue
		}
		if err != nil || slices.Contains(plan.Args, "--metrics") != tc.metrics || strings.Count(strings.Join(plan.Args, " "), "--metrics") > 1 {
			t.Error(tc, plan, err)
		}
	}
	delete(v.Capabilities, "--metrics")
	if plan, err := BuildLaunchPlan(v, nil, LaunchInput{AutoMetrics: true}); err != nil || slices.Contains(plan.Args, "--metrics") {
		t.Fatal("未探测到 --metrics 仍自动添加", plan, err)
	}
}

func TestRequiredLaunchCapabilities(t *testing.T) {
	key := LaunchInput{APIKeyFile: "/key", RuntimeConfigPath: "/run/config.yaml"}
	for _, tc := range []struct {
		id, flag string
		in       LaunchInput
	}{
		{FrameworkLlamaCpp, "--api-key-file", key},
		{FrameworkLlamaCpp, "--mmproj", LaunchInput{CompanionPaths: []string{"proj"}}},
		{FrameworkSGLang, "--config", key}, {FrameworkKTransformers, "--config", key}, {FrameworkVLLM, "--config", key},
		{FrameworkSGLang, "--log-level", key}, {FrameworkKTransformers, "--log-level", key},
		{FrameworkSGLang, "--enable-metrics", LaunchInput{}}, {FrameworkKTransformers, "--enable-metrics", LaunchInput{}},
		{FrameworkKTransformers, "--kt-weight-path", LaunchInput{ModelPath: "hf", Args: []LaunchArg{{Flag: "--kt-method", Value: "BF16"}}}},
		{FrameworkKTransformers, "--kt-weight-path", LaunchInput{CompanionPaths: []string{"expert"}}},
	} {
		v := FrameworkVersion{Framework: tc.id}
		v.Capabilities = map[string]ParamDef{"--model": {}, "--api-key-file": {}, "--config": {}, "--log-level": {}, "--enable-metrics": {}, "--mmproj": {}, "--kt-weight-path": {}}
		delete(v.Capabilities, tc.flag)
		_, buildErr := BuildLaunchPlan(v, nil, tc.in)
		for _, err := range []error{buildErr, ValidateFrameworkLaunchRules(v, nil, tc.in), ValidateRequiredLaunchCapabilities(v, nil, tc.in)} {
			if err == nil || !strings.Contains(err.Error(), tc.flag) {
				t.Errorf("%s 未拦截缺失的 %s: %v", tc.id, tc.flag, err)
			}
		}
	}
}

func TestVLLMWarningLogWithKey(t *testing.T) {
	v := FrameworkVersion{Framework: FrameworkVLLM}
	v.Version = "0.29.0.dev1"
	v.Capabilities = map[string]ParamDef{"--config": {}, "--uvicorn-log-level": {}}
	in := LaunchInput{APIKeyFile: "/key", RuntimeConfigPath: "/run/config.yaml"}
	plan, err := BuildLaunchPlan(v, nil, in)
	if err != nil || !slices.Equal(plan.Env, []LaunchEnv{{"VLLM_LOGGING_LEVEL", "WARNING"}}) || !slices.Equal(plan.Args[len(plan.Args)-2:], []string{"--uvicorn-log-level", "warning"}) {
		t.Fatal(plan, err)
	}
	delete(v.Capabilities, "--uvicorn-log-level")
	in.Env = []LaunchEnv{{"VLLM_LOGGING_LEVEL", "ERROR"}}
	if plan, err := BuildLaunchPlan(v, nil, in); err != nil || !slices.Equal(plan.Env, in.Env) || slices.Contains(plan.Args, "--uvicorn-log-level") {
		t.Fatal(plan, err)
	}
	in.Args = []LaunchArg{{Flag: "--uvicorn-log-level", Value: "debug"}}
	if _, err := BuildLaunchPlan(v, nil, in); err == nil {
		t.Fatal("未限制显式指定的接口日志级别")
	}
	in.Args = nil
	in.Env[0].Value = "INFO"
	if _, err := BuildLaunchPlan(v, nil, in); err == nil {
		t.Fatal("未限制显式指定的 vLLM 日志级别")
	}
}

func TestKTNativeMethodWeights(t *testing.T) {
	v := FrameworkVersion{Framework: FrameworkKTransformers}
	v.Capabilities = map[string]ParamDef{"--enable-metrics": {}, "--kt-weight-path": {}}
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "config.json"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{"BF16", "FP8", "GPTQ_INT4", "AMXINT4", "AMXINT8"} {
		if !IsNativeKTMethod(method) {
			t.Error(method)
		}
		in := LaunchInput{ModelPath: root, WorkingDir: filepath.Dir(root), Args: []LaunchArg{{Flag: "--kt-method", Value: method}}}
		for _, path := range []string{root, filepath.Base(root)} {
			if path != root {
				in.CompanionPaths = []string{path}
			}
			if err := ValidateFrameworkLaunchRules(v, nil, in); err != nil {
				t.Fatal(method, err)
			}
			plan, err := BuildLaunchPlan(v, nil, in)
			i := slices.Index(plan.Args, "--kt-weight-path")
			if err != nil || i < 0 || plan.Args[i+1] != path || slices.Contains(plan.Args[i+1:], "--kt-weight-path") {
				t.Fatal(method, plan, err)
			}
		}
	}
	for _, method := range []string{"GGUF", "LLAMAFILE", "FP8_PERCHANNEL", ""} {
		in := LaunchInput{ModelPath: root, Args: []LaunchArg{{Flag: "--kt-method", Value: method}}}
		plan, err := BuildLaunchPlan(v, nil, in)
		if IsNativeKTMethod(method) || slices.Contains(plan.Args, "--kt-weight-path") {
			t.Fatal(method, plan)
		}
		if method == "GGUF" {
			if err == nil || !strings.Contains(err.Error(), "LLAMAFILE") || ValidateFrameworkLaunchRules(v, nil, in) == nil {
				t.Fatal("未提示改用 LLAMAFILE", err)
			}
		} else if err != nil {
			t.Fatal(method, err)
		}
	}
}

func TestArgparseHelpSkipsExamples(t *testing.T) {
	help := "`sglang serve MODEL` with no other arguments runs the CLI Guide: ..." + `
--dry-run prints the command without launching it.

--- Help for Standard Language Model Server ---
usage: sglang serve [-h] --model-path MODEL_PATH
  -h, --help            show this help message and exit
  --model-path MODEL_PATH
  --hf-token [HF_TOKEN]
                        passed individually. (default: None)

When passing JSON CLI arguments, the following sets of arguments are equivalent:
   --json-arg '{"key1": "value1", "key2": {"key3": "value2"}}'
   --json-arg.key1 value1 --json-arg.key2.key3 value2

Additionally, list elements can be passed individually using +:
   --json-arg '{"key4": ["value3", "value4", "value5"]}'
   --json-arg.key4+ value3 --json-arg.key4+='value4,value5'`
	got := slices.Sorted(maps.Keys(argparseHelp(help, &ParamCatalog{})))
	want := []string{"--help", "--hf-token", "--model-path", "-h"}
	if !slices.Equal(got, want) {
		t.Fatalf("帮助中的参数为 %q，期望 %q", got, want)
	}
}

func TestPythonNumberFormatFromWrappedHelp(t *testing.T) {
	for _, tc := range []struct{ fw, flag, format, next string }{
		{FrameworkSGLang, "--context-length", "human", "--max-total-tokens"},
		{FrameworkVLLM, "--max-model-len", "human_auto", "--max-num-seqs"},
	} {
		c, err := LoadParamCatalog(tc.fw)
		if err != nil {
			t.Fatal(err)
		}
		help := "  " + tc.flag + ` LEN  Maximum context length.

                        Parse human-
                        readable integers like '1k', '2M', etc.`
		if tc.format == "human_auto" {
			help += `
                        Also accepts -1 or
                        'auto' as a special value.`
		}
		help += "\n  " + tc.next + " COUNT  An ordinary integer."
		got := mergeHelp("1", c, argparseHelp(help, c)).Capabilities
		if got[tc.flag].NumberFormat != tc.format || got[tc.next].NumberFormat != "" {
			t.Fatal(tc.fw, got)
		}
		plain := mergeHelp("1", c, argparseHelp("  "+tc.flag+" LEN  Maximum length.", c))
		if plain.Capabilities[tc.flag].NumberFormat != "" {
			t.Fatal("帮助没有声明数值写法", tc.flag)
		}
	}
}

func TestDiagnosticFlagsKnownButNotLaunchable(t *testing.T) {
	for _, fw := range []string{FrameworkSGLang, FrameworkKTransformers, FrameworkVLLM, FrameworkLlamaCpp} {
		c, err := LoadParamCatalog(fw)
		if err != nil {
			t.Fatal(err)
		}
		help := "  -h, --help  Show help and exit\n  --version  Show version and exit"
		flags := []string{"--help", "-h", "--version"}
		entries := argparseHelp(help, c)
		if fw == FrameworkLlamaCpp {
			flags = append(flags, "--usage", "--cache-list", "-cl", "--completion-bash", "--list-devices")
			entries, _ = helpFlagDescriptions(help)
		}
		v := FrameworkVersion{Framework: fw, ProbeResult: mergeHelp("1", c, entries)}
		if len(v.UnknownFlags) != 0 || v.KnownCount != 2 || !v.Capabilities["-h"].Protected {
			t.Fatal(fw, v.ProbeResult)
		}
		for _, flag := range flags {
			in := LaunchInput{Args: []LaunchArg{{Flag: flag}}}
			_, err := BuildLaunchPlan(v, c, in)
			if !c.IsProtected(flag) || err == nil || !strings.Contains(err.Error(), "删除 "+flag) {
				t.Error(fw, flag, err)
			}
		}
	}
}

func TestArgparseHelpChoices(t *testing.T) {
	catalog, err := LoadParamCatalog(FrameworkVLLM)
	if err != nil {
		t.Fatal(err)
	}
	entries := argparseHelp(`  --tool-call-parser {apertus,beam,cohere_command3} or name registered in --tool-parser-plugin
                        Select the tool call parser depending on the model
  --plain {a,b}
  --x {a,b}, -y {a,b}`, catalog)
	entry := entries["--tool-call-parser"]
	parser := mergeHelp("0.35.0", catalog, entries).Capabilities["--tool-call-parser"]
	if !entry.takesValue || len(entry.enumValues) != 0 || parser.ValueType != "string" || len(parser.EnumValues) != 0 {
		t.Error("--tool-call-parser 应允许插件注册的名称", parser)
	}
	for _, flag := range []string{"--plain", "--x", "-y"} {
		if got := entries[flag]; !got.takesValue || !slices.Equal(got.enumValues, []string{"a", "b"}) {
			t.Error("应保留参数及别名的可选值", flag, got)
		}
	}
}

func TestPythonProbeKeepsCatalogChoices(t *testing.T) {
	for _, id := range []string{FrameworkKTransformers, FrameworkSGLang, FrameworkVLLM} {
		catalog, err := LoadParamCatalog(id)
		if err != nil {
			t.Fatal(err)
		}
		def, ok := catalog.Lookup("--kv-cache-dtype")
		if !ok {
			t.Fatal(id, "目录缺少 --kv-cache-dtype")
		}
		want := slices.Clone(def.EnumValues)
		entries := argparseHelp("  --kv-cache-dtype TYPE  cache\n  --kt-method {LLAMAFILE,FP8_PERCHANNEL}  method", catalog)
		result := mergeHelp("1", catalog, entries)
		d := result.Capabilities["--kv-cache-dtype"]
		if id == FrameworkVLLM {
			if d.ValueType != "string" || len(d.EnumValues) != 0 {
				t.Error("不应限制 vLLM 的 fp8 等缓存类型", d)
			}
		} else if d.ValueType != "enum" || len(want) == 0 || !slices.Equal(d.EnumValues, want) {
			t.Error(id, d)
		}
		if id == FrameworkKTransformers {
			method := result.Capabilities["--kt-method"]
			if method.ValueType != "enum" || !slices.Equal(method.EnumValues, []string{"LLAMAFILE", "FP8_PERCHANNEL"}) {
				t.Error(method)
			}
		}
	}
}

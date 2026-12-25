package instance

import (
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/unitgen"
)

func config() InstanceConfig {
	return InstanceConfig{Name: "test-1", FrameworkVersionID: "fw", ModelPath: "/models/a.gguf", ListenHost: "127.0.0.1", ListenPort: 8200, WorkingDir: "/tmp"}
}

func capabilities(t *testing.T) (framework.FrameworkVersion, *framework.ParamCatalog) {
	t.Helper()
	c, err := framework.LoadParamCatalog("llama.cpp")
	if err != nil {
		t.Fatal(err)
	}
	v := framework.FrameworkVersion{ID: "fw", ProbeStatus: "ready"}
	v.Capabilities = map[string]framework.ParamDef{}
	for _, flag := range strings.Fields("-ot --override-tensor --override-kv --lora --ctx-size -c --top-p --fit --fit-target --metrics --log-file --threads --jinja --no-jinja") {
		d, _ := c.Lookup(flag)
		v.Capabilities[flag] = *d
	}
	v.UnknownFlags = []framework.UnknownFlag{{Flag: "--future"}}
	return v, c
}

func TestValidateConfig(t *testing.T) {
	v, c := capabilities(t)
	cfg := config()
	cfg.Args = []ArgEntry{
		{Flag: "-ot", Value: "A"}, {Flag: "--override-tensor", Value: "B"}, {Flag: "-ot", Value: "C"}, {Flag: "--future", Value: "ok"},
		{Flag: "--lora", Value: "a"}, {Flag: "--lora", Value: "b"}, {Flag: "--override-kv", Value: "one"}, {Flag: "--override-kv", Value: "two"},
	}
	original := slices.Clone(cfg.Args)
	if err := ValidateConfig(cfg, v, c); err != nil || !reflect.DeepEqual(cfg.Args, original) {
		t.Fatalf("可重复参数或本机未知参数: %v %v", err, cfg.Args)
	}
	for _, flag := range strings.Fields("--port --host --model -m --mmproj -mm --api-key --api-key-file") {
		cfg.Args = []ArgEntry{{Flag: flag, Value: "value"}}
		if err := ValidateConfig(cfg, v, c); err == nil || !strings.Contains(err.Error(), "专用") {
			t.Errorf("%s: %v", flag, err)
		}
	}
	for _, bad := range [][]ArgEntry{
		{{Flag: "-t", Value: "2"}}, {{Flag: "--absent", Value: ""}}, {{Flag: "--ctx-size", Value: "1"}, {Flag: "-c", Value: "2"}}, {{Flag: "--future", Value: ""}, {Flag: "--future", Value: ""}}, {{Flag: "--jinja", Value: ""}, {Flag: "--no-jinja", Value: ""}},
		{{Flag: "--ctx-size", Value: "-1"}}, {{Flag: "-c", Value: "1.2"}}, {{Flag: "--top-p", Value: "1.1"}}, {{Flag: "--top-p", Value: "NaN"}}, {{Flag: "--fit", Value: "yes"}},
		{{Flag: "--metrics", Value: "--port"}}, {{Flag: "-ot", Value: "line\nbreak"}},
	} {
		cfg.Args = bad
		if err := ValidateConfig(cfg, v, c); err == nil || !strings.Contains(err.Error(), bad[0].Flag) {
			t.Errorf("%v: %v", bad, err)
		}
	}
	for _, edit := range []func(*InstanceConfig){
		func(x *InstanceConfig) { x.Name = "../abc" },
		func(x *InstanceConfig) { x.ModelPath = "" },
		func(x *InstanceConfig) { x.FrameworkVersionID = "" },
		func(x *InstanceConfig) { x.ListenPort = 65536 },
		func(x *InstanceConfig) { x.ListenHost = "" },
		func(x *InstanceConfig) { x.APIKeyFile = "x\x00" },
		func(x *InstanceConfig) { x.CompanionPaths = []string{"x\r"} },
		func(x *InstanceConfig) { x.WorkingDir = "x\n" },
		func(x *InstanceConfig) { x.Env = []unitgen.EnvPair{{Key: "X", Value: "x\x7f"}} },
		func(x *InstanceConfig) { x.Env = []unitgen.EnvPair{{Key: "LLAMA_API_KEY", Value: "x"}} },
		func(x *InstanceConfig) { x.Env = []unitgen.EnvPair{{Key: "LLAMA_ARG_API_KEY", Value: "x"}} },
		func(x *InstanceConfig) { x.Description = "bad\nline" },
		func(x *InstanceConfig) { x.Description = `bad\` },
		func(x *InstanceConfig) { x.Documentation = []string{"https://ok", "bad\nline"} },
		func(x *InstanceConfig) { x.Documentation = []string{`https://bad\`} },
	} {
		x := config()
		edit(&x)
		if err := ValidateConfig(x, v, c); err == nil {
			t.Errorf("接受了非法配置 %+v", x)
		}
	}
	d, _ := c.Lookup("--threads")
	d.Conflicts = []string{"--ctx-size"}
	cfg.Args = []ArgEntry{{Flag: "-c", Value: "8"}, {Flag: "--threads", Value: "2"}}
	if err := ValidateConfig(cfg, v, c); err == nil {
		t.Error("忽略了参数互斥")
	}
	v.ProbeStatus = "failed"
	if err := ValidateConfig(config(), v, c); err == nil {
		t.Error("允许未就绪的框架")
	}
}

func TestValidateCompanionFlag(t *testing.T) {
	v, c := capabilities(t)
	cfg := config()
	cfg.CompanionPaths = []string{"proj"}
	if err := ValidateConfig(cfg, v, c); err == nil || !strings.Contains(err.Error(), "--mmproj") {
		t.Fatal(err)
	}
	v.UnknownFlags = append(v.UnknownFlags, framework.UnknownFlag{Flag: "--mmproj"})
	check(t, ValidateConfig(cfg, v, c))
}

func TestValidateConfigKeepsExistingLlamaOptions(t *testing.T) {
	catalog, err := framework.LoadParamCatalog("llama.cpp")
	check(t, err)
	v := framework.FrameworkVersion{ID: "fw", ProbeStatus: "ready"}
	v.Capabilities = map[string]framework.ParamDef{}
	for _, def := range catalog.All() {
		for _, flag := range append(append([]string{def.Canonical}, def.Aliases...), def.Negated...) {
			v.Capabilities[flag] = def
		}
	}
	cfg := config()
	cfg.Args = []ArgEntry{
		{Flag: "--ctx-size", Value: "32768"}, {Flag: "--parallel", Value: "-1"}, {Flag: "--fit", Value: "on"},
		{Flag: "--fit-target", Value: "1024"}, {Flag: "--cache-type-k", Value: "q8_0"},
		{Flag: "-ot", Value: "blk.*.ffn_.*=CPU"}, {Flag: "--jinja", Value: ""},
		{Flag: "--device", Value: "none"}, {Flag: "--tensor-split", Value: "3,1"},
		{Flag: "--mcp-servers-json", Value: `{"mcpServers":{}}`},
	}
	for _, gpu := range []string{"auto", "all", "99"} {
		for _, format := range []string{"auto", "deepseek"} {
			args := slices.Clone(cfg.Args)
			cfg.Args = append(args, ArgEntry{Flag: "--n-gpu-layers", Value: gpu}, ArgEntry{Flag: "--reasoning-format", Value: format})
			check(t, ValidateConfig(cfg, v, catalog))
			cfg.Args = args
		}
	}
	for _, value := range []string{"on", "off", "enabled", "disabled", "true", "false", "1", "0"} {
		cfg.Args = []ArgEntry{{Flag: "--fit", Value: value}}
		check(t, ValidateConfig(cfg, v, catalog))
	}
	for _, flag := range []string{"--log-colors", "--flash-attn", "-fa"} {
		for _, value := range []string{"on", "off", "auto", "1", "0", "true", "false", "enabled", "disabled", "-1"} {
			cfg.Args = []ArgEntry{{Flag: flag, Value: value}}
			check(t, ValidateConfig(cfg, v, catalog))
		}
	}
	cfg.Args = []ArgEntry{{Flag: "--log-colors", Value: "auto"}, {Flag: "--spec-type", Value: "draft-simple"}, {Flag: "--spec-type", Value: "draft-mtp"}}
	check(t, ValidateConfig(cfg, v, catalog))
	for _, arg := range []ArgEntry{
		{Flag: "--flash-attn", Value: "ON"}, {Flag: "-fa", Value: "Auto"}, {Flag: "--flash-attn", Value: ""}, {Flag: "--log-colors", Value: "other"}, {Flag: "--log-colors", Value: "Auto"}, {Flag: "--log-colors", Value: ""},
		{Flag: "--fit-target", Value: "abc"}, {Flag: "-fitt", Value: ""}, {Flag: "--fit-target", Value: "1,-2"}, {Flag: "--fit-target", Value: "1.5"}, {Flag: "--fit-target", Value: "1//2"}, {Flag: "--fit-target", Value: "1,"},
	} {
		cfg.Args = []ArgEntry{arg}
		if err := ValidateConfig(cfg, v, catalog); err == nil || !strings.Contains(err.Error(), arg.Flag) {
			t.Errorf("未拒绝非法取值 %v: %v", arg, err)
		}
	}
	for flag, reason := range map[string]string{
		"--control-vector-layer-range": "需要 2 个独立参数值",
		"--help":                       "删除 --help",
		"--api-prefix":                 "自定义接口前缀", "--ssl-key-file": "推理接口 HTTPS", "--ssl-cert-file": "推理接口 HTTPS",
	} {
		cfg.Args = []ArgEntry{{Flag: flag, Value: "1 2"}}
		if err := ValidateConfig(cfg, v, catalog); err == nil || !strings.Contains(err.Error(), reason) || !strings.Contains(err.Error(), flag) {
			t.Errorf("未说明 %s 的限制: %v", flag, err)
		}
	}
	for _, value := range []string{"0", "1024,2048", "1024/2048"} {
		cfg.Args = []ArgEntry{{Flag: "--fit-target", Value: value}}
		check(t, ValidateConfig(cfg, v, catalog))
	}
	for _, flag := range []string{"--cache-type-k", "--cache-type-v"} {
		for _, value := range []string{"f32", "f16", "bf16", "f8_e4m3", "q8_0", "q4_0", "q4_1", "q5_0", "q5_1", "iq4_nl"} {
			cfg.Args = []ArgEntry{{Flag: flag, Value: value}}
			check(t, ValidateConfig(cfg, v, catalog))
		}
	}
}

func TestLegacyLogColorsHasNoEmptyArgument(t *testing.T) {
	v, catalog := capabilities(t)
	v.Capabilities["--log-colors"] = framework.ParamDef{Canonical: "--log-colors", ValueType: "bool"}
	cfg := config()
	cfg.Args = []ArgEntry{{Flag: "--log-colors", Value: ""}, {Flag: "-c", Value: "4096"}}
	check(t, ValidateConfig(cfg, v, catalog))
	s := NewService(Deps{Catalog: catalog})
	spec, err := s.unitSpec(Instance{Config: cfg}, v, nil)
	check(t, err)
	args := spec.Args
	if !slices.Equal(args[len(args)-3:], []string{"--log-colors", "-c", "4096"}) {
		t.Fatal("旧版无值开关多出空参数", args)
	}
	cfg.Args[0].Value = "on"
	if err := ValidateConfig(cfg, v, catalog); err == nil {
		t.Fatal("旧版无值开关接受了 on")
	}
	def, _ := catalog.Lookup("--log-colors")
	v.Capabilities["--log-colors"] = *def
	check(t, ValidateConfig(cfg, v, catalog))
	spec, err = s.unitSpec(Instance{Config: cfg}, v, nil)
	check(t, err)
	args = spec.Args
	if !slices.Equal(args[len(args)-4:], []string{"--log-colors", "on", "-c", "4096"}) {
		t.Fatal("新版枚举参数没有正确传值", args)
	}
}

func TestValidateConfigEnvironmentAndTimeoutLimits(t *testing.T) {
	v, c := capabilities(t)
	for key, reason := range map[string]string{
		"LLAMA_ARG_API_PREFIX": "接口前缀", "LLAMA_ARG_SSL_KEY_FILE": "HTTPS",
		"LLAMA_ARG_SSL_CERT_FILE": "HTTPS", "LLAMA_ARG_CONTROL_VECTOR_LAYER_RANGE": "两个独立参数值",
	} {
		cfg := config()
		cfg.Env = []unitgen.EnvPair{{Key: key, Value: "value"}}
		if err := ValidateConfig(cfg, v, c); err == nil || !strings.Contains(err.Error(), key) || !strings.Contains(err.Error(), reason) {
			t.Errorf("未拦截 %s: %v", key, err)
		}
	}
	cfg := config()
	cfg.RestartPolicy = RestartPolicy{HealthTimeoutSec: 86400, TimeoutStopSec: 86400, RestartSec: 86400, StartLimitIntervalSec: 86400}
	check(t, ValidateConfig(cfg, v, c))
	for _, p := range []RestartPolicy{
		{HealthTimeoutSec: -1}, {HealthTimeoutSec: 86401}, {HealthTimeoutSec: int(^uint(0) >> 1)},
		{RestartSec: 86401}, {TimeoutStopSec: 86401}, {StartLimitIntervalSec: 86401},
	} {
		cfg.RestartPolicy = p
		if err := ValidateConfig(cfg, v, c); err == nil {
			t.Errorf("接受了越界秒数 %+v", p)
		}
	}
}

func TestValidateRemovedEnvironment(t *testing.T) {
	v, c := capabilities(t)
	v.RemovedEnvVars = map[string]string{"LLAMA_ARG_DRAFT_MIN": "--draft-min"}
	cfg := config()
	cfg.Env = []unitgen.EnvPair{{Key: "LLAMA_ARG_DRAFT_MIN", Value: "not-for-display"}}
	if err := ValidateConfig(cfg, v, c); err == nil || err.Error() != "实例环境变量 LLAMA_ARG_DRAFT_MIN 对应新版本已移除的参数 --draft-min，请删除该环境变量后重试" {
		t.Fatal(err)
	}
}

func TestPythonLaunchRules(t *testing.T) {
	for _, fw := range []string{"sglang", "ktransformers", "vllm"} {
		v := framework.FrameworkVersion{Framework: fw, ID: "fw", ProbeStatus: "ready"}
		v.Capabilities = map[string]framework.ParamDef{"--kt-weight-path": {}, "--kt-method": {}, "--enable-metrics": {}}
		reject := func(cfg InstanceConfig, want string) {
			t.Helper()
			if err := ValidateConfig(cfg, v, nil); err == nil || !strings.Contains(err.Error(), want) {
				t.Errorf("%s 应拒绝 %s，实际为 %v", fw, want, err)
			}
		}
		cfg := config()
		key := "SGLANG_API_KEY"
		if fw == "vllm" {
			key = "VLLM_API_KEY"
		}
		cfg.Env = []unitgen.EnvPair{{Key: key, Value: "synthetic"}}
		reject(cfg, "专用文件")
		cfg.Env = nil
		cfg.Args = []ArgEntry{{Flag: "--config", Value: "/tmp/config"}}
		reject(cfg, "专用字段")
		cfg.Args = nil
		cfg.CompanionPaths = []string{t.TempDir()}
		if fw != "ktransformers" {
			reject(cfg, "配套权重")
			continue
		}
		cfg.Args = []ArgEntry{{Flag: "--kt-method", Value: "GGUF"}}
		reject(cfg, "LLAMAFILE")
		cfg.Args[0].Value = "LLAMAFILE"
		reject(cfg, ".gguf")
		cfg.Args[0].Value = "BF16"
		check(t, os.WriteFile(filepath.Join(cfg.CompanionPaths[0], "config.json"), nil, 0600))
		check(t, ValidateConfig(cfg, v, nil))
		cfg.Args[0].Flag = "--kt-weight-path"
		reject(cfg, "专用字段")
	}
}

func TestVariadicLaunch(t *testing.T) {
	for fw, count := range map[string]int{"sglang": 21, "ktransformers": 16, "vllm": 13} {
		c, err := framework.LoadParamCatalog(fw)
		check(t, err)
		v := framework.FrameworkVersion{ID: "fw", Framework: fw, InstallRoot: "/venv", ProbeStatus: "ready"}
		v.Capabilities = map[string]framework.ParamDef{"--enable-metrics": {}}
		cfg := config()
		cfg.ModelPath = "/models/test model"
		base := []string{"/venv/bin/sglang", "serve", "--model-path", cfg.ModelPath, "--host", "127.0.0.1", "--port", "8200", "--enable-metrics"}
		if fw == "vllm" {
			base = []string{"/venv/bin/vllm", "serve", cfg.ModelPath, "--host", "127.0.0.1", "--port", "8200"}
		}
		for _, d := range c.All() {
			if strings.Contains(d.Description, "目前只能填一个值") || strings.HasSuffix(d.Description, "；") {
				t.Error(fw, d.Canonical, d.Description)
			}
			if !d.Variadic {
				continue
			}
			count--
			v.Capabilities[d.Canonical] = d
			for _, arg := range []ArgEntry{
				{Flag: d.Canonical, Values: []string{"0", "1"}},
				{Flag: d.Canonical, Value: "one value"},
			} {
				cfg.Args = []ArgEntry{arg}
				check(t, ValidateConfig(cfg, v, c))
				in, err := cfg.launchInput(fw)
				check(t, err)
				plan, err := framework.BuildLaunchPlan(v, c, in)
				check(t, err)
				want := append(slices.Clone(base), arg.Flag)
				if arg.Values != nil {
					want = append(want, "0", "1")
				} else {
					want = append(want, "one value")
				}
				if !slices.Equal(plan.Args, want) {
					t.Errorf("%s %s 的启动参数为 %q，期望 %q", fw, arg.Flag, plan.Args, want)
				}
			}
		}
		if count != 0 {
			t.Errorf("%s 多值参数条数与预期相差 %d", fw, count)
		}
	}
}

func TestValidateVariadicValues(t *testing.T) {
	const flag = "--numa-bind-nodes"
	c, err := framework.LoadParamCatalog("vllm")
	check(t, err)
	d, _ := c.Lookup(flag)
	v := framework.FrameworkVersion{ID: "fw", Framework: "vllm", ProbeStatus: "ready"}
	v.Capabilities = map[string]framework.ParamDef{flag: *d}
	cfg := config()
	for _, arg := range []ArgEntry{
		{Flag: flag}, {Flag: flag, Values: []string{}}, {Flag: flag, Value: "0", Values: []string{"1"}},
		{Flag: flag, Value: "-h"}, {Flag: flag, Values: []string{"0", "--port"}}, {Flag: flag, Values: []string{"0", "1\n2"}},
	} {
		cfg.Args = []ArgEntry{arg}
		if err := ValidateConfig(cfg, v, c); err == nil || !strings.Contains(err.Error(), flag) {
			t.Error(arg, err)
		}
	}
	probed := *d
	probed.ValueType = "int"
	v.Capabilities[flag] = probed
	cfg.Args = []ArgEntry{{Flag: flag, Values: []string{"0", "-1"}}}
	check(t, ValidateConfig(cfg, v, c))
	cfg.Args[0].Values[1] = "1.5"
	if err := ValidateConfig(cfg, v, c); err == nil {
		t.Fatal("没有检查第二个值的类型")
	}
}

func TestNumberFormatLaunch(t *testing.T) {
	const flag = "--max-model-len"
	c, err := framework.LoadParamCatalog("vllm")
	check(t, err)
	d, _ := c.Lookup(flag)
	v := framework.FrameworkVersion{ID: "fw", Framework: "vllm", ProbeStatus: "ready"}
	cfg := config()
	for _, format := range []string{"", "human", "human_auto"} {
		probed := *d
		probed.NumberFormat = format
		v.Capabilities = map[string]framework.ParamDef{flag: probed}
		for value, valid := range map[string]bool{
			"32000": true, "32k": format != "", "32K": format != "", "25.6k": format != "",
			"auto": format == "human_auto", "-1": format == "human_auto", "1.5K": false,
		} {
			cfg.Args = []ArgEntry{{Flag: flag, Value: value}}
			if err := ValidateConfig(cfg, v, c); (err == nil) != valid {
				t.Error(format, value, err)
			}
			if valid {
				in, err := cfg.launchInput(v.Framework)
				check(t, err)
				plan, err := framework.BuildLaunchPlan(v, c, in)
				check(t, err)
				if !slices.Equal(plan.Args[len(plan.Args)-2:], []string{flag, value}) {
					t.Error("启动命令没有保留原文", plan.Args)
				}
			}
		}
	}
}

func TestLaunchInputMetricsAndCapabilities(t *testing.T) {
	v, catalog := capabilities(t)
	v.Framework = framework.FrameworkLlamaCpp
	cfg := config()
	s := NewService(Deps{Catalog: catalog, RuntimeRootDir: "/run/user/1000"})
	for _, source := range []string{"", "managed", "takeover"} {
		cfg.Source = source
		args, err := s.CommandArgs(cfg, v)
		check(t, err)
		if slices.Contains(args, "--metrics") {
			t.Fatal(source, args)
		}
		initial := cfg
		initial.addInitialMetrics(v)
		if (len(initial.Args) == 1) != (source != "takeover") {
			t.Fatal(source, initial.Args)
		}
	}
	cfg.Source = "managed"
	for _, flag := range []string{"--metrics", "--no-metrics", "--no-slots"} {
		cfg.Args = []ArgEntry{{Flag: flag}}
		cfg.addInitialMetrics(v)
		if len(cfg.Args) != 1 || cfg.Args[0].Flag != flag {
			t.Fatal(flag, cfg.Args)
		}
	}
	v.Capabilities["--no-slots"] = framework.ParamDef{Canonical: "--no-slots", ValueType: "bool"}
	check(t, ValidateConfig(cfg, v, catalog))
	delete(v.Capabilities, "--metrics")
	cfg.Args = nil
	cfg.addInitialMetrics(v)
	if len(cfg.Args) != 0 {
		t.Fatal("不支持指标参数的框架版本仍追加了参数", cfg.Args)
	}
	cfg = config()
	cfg.APIKeyFile = "/keys/inference"
	cfg.Args = []ArgEntry{{Flag: "--kt-method", Value: "BF16"}}
	v.Framework = framework.FrameworkKTransformers
	v.Capabilities = map[string]framework.ParamDef{"--kt-method": {}}
	_, planErr := s.LaunchPlan(cfg, v)
	for _, err := range []error{ValidateConfig(cfg, v, nil), planErr} {
		for _, flag := range []string{"--config", "--log-level", "--enable-metrics", "--kt-weight-path"} {
			if err == nil || !strings.Contains(err.Error(), flag) {
				t.Errorf("缺少 %s 未拦截: %v", flag, err)
			}
		}
	}
}

func TestOptionalStringDoesNotAcceptFlag(t *testing.T) {
	a := ArgEntry{Flag: "--optional"}
	d := &framework.ParamDef{OptionalValue: true, ValueType: "string"}
	for _, value := range []string{"-m", "--port=8080"} {
		if err := a.validateValues(d, []string{value}); err == nil || !strings.Contains(err.Error(), "当成另一个参数") {
			t.Fatal(value, err)
		}
	}
	check(t, a.validateValues(d, a.AllValues()))
	check(t, a.validateValues(d, []string{"normal"}))
}

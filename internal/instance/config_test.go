package instance

import (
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
		{"-ot", "A"}, {"--override-tensor", "B"}, {"-ot", "C"}, {"--future", "ok"},
		{"--lora", "a"}, {"--lora", "b"}, {"--override-kv", "one"}, {"--override-kv", "two"},
	}
	original := slices.Clone(cfg.Args)
	if err := ValidateConfig(cfg, v, c); err != nil || !slices.Equal(cfg.Args, original) {
		t.Fatalf("可重复参数或本机未知参数: %v %v", err, cfg.Args)
	}
	for _, flag := range strings.Fields("--port --host --model -m --mmproj -mm --api-key --api-key-file") {
		cfg.Args = []ArgEntry{{flag, "value"}}
		if err := ValidateConfig(cfg, v, c); err == nil || !strings.Contains(err.Error(), "专用") {
			t.Errorf("%s: %v", flag, err)
		}
	}
	for _, bad := range [][]ArgEntry{
		{{"-t", "2"}}, {{"--absent", ""}}, {{"--ctx-size", "1"}, {"-c", "2"}}, {{"--future", ""}, {"--future", ""}}, {{"--jinja", ""}, {"--no-jinja", ""}},
		{{"--ctx-size", "-1"}}, {{"-c", "1.2"}}, {{"--top-p", "1.1"}}, {{"--top-p", "NaN"}}, {{"--fit", "yes"}},
		{{"--metrics", "--port"}}, {{"-ot", "line\nbreak"}},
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
	cfg.Args = []ArgEntry{{"-c", "8"}, {"--threads", "2"}}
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
		{"--ctx-size", "32768"}, {"--parallel", "-1"}, {"--fit", "on"},
		{"--fit-target", "1024"}, {"--cache-type-k", "q8_0"},
		{"-ot", "blk.*.ffn_.*=CPU"}, {"--jinja", ""},
		{"--device", "none"}, {"--tensor-split", "3,1"},
		{"--mcp-servers-json", `{"mcpServers":{}}`},
	}
	for _, gpu := range []string{"auto", "all", "99"} {
		for _, format := range []string{"auto", "deepseek"} {
			args := slices.Clone(cfg.Args)
			cfg.Args = append(args, ArgEntry{"--n-gpu-layers", gpu}, ArgEntry{"--reasoning-format", format})
			check(t, ValidateConfig(cfg, v, catalog))
			cfg.Args = args
		}
	}
	for _, value := range []string{"on", "off", "enabled", "disabled", "true", "false", "1", "0"} {
		cfg.Args = []ArgEntry{{"--fit", value}}
		check(t, ValidateConfig(cfg, v, catalog))
	}
	for _, flag := range []string{"--log-colors", "--flash-attn", "-fa"} {
		for _, value := range []string{"on", "off", "auto", "1", "0", "true", "false", "enabled", "disabled", "-1"} {
			cfg.Args = []ArgEntry{{flag, value}}
			check(t, ValidateConfig(cfg, v, catalog))
		}
	}
	cfg.Args = []ArgEntry{{"--log-colors", "auto"}, {"--spec-type", "draft-simple"}, {"--spec-type", "draft-mtp"}}
	check(t, ValidateConfig(cfg, v, catalog))
	for _, arg := range []ArgEntry{
		{"--flash-attn", "ON"}, {"-fa", "Auto"}, {"--flash-attn", ""}, {"--log-colors", "other"}, {"--log-colors", "Auto"}, {"--log-colors", ""},
		{"--fit-target", "abc"}, {"-fitt", ""}, {"--fit-target", "1,-2"}, {"--fit-target", "1.5"}, {"--fit-target", "1//2"}, {"--fit-target", "1,"},
	} {
		cfg.Args = []ArgEntry{arg}
		if err := ValidateConfig(cfg, v, catalog); err == nil || !strings.Contains(err.Error(), arg.Flag) {
			t.Errorf("未拒绝非法取值 %v: %v", arg, err)
		}
	}
	for flag, reason := range map[string]string{
		"--control-vector-layer-range": "暂不支持需要两个独立参数值的 --control-vector-layer-range",
		"--api-prefix":                 "自定义接口前缀", "--ssl-key-file": "推理接口 HTTPS", "--ssl-cert-file": "推理接口 HTTPS",
	} {
		cfg.Args = []ArgEntry{{flag, "1 2"}}
		if err := ValidateConfig(cfg, v, catalog); err == nil || !strings.Contains(err.Error(), reason) || !strings.Contains(err.Error(), flag) {
			t.Errorf("未说明 %s 的限制: %v", flag, err)
		}
	}
	for _, value := range []string{"0", "1024,2048", "1024/2048"} {
		cfg.Args = []ArgEntry{{"--fit-target", value}}
		check(t, ValidateConfig(cfg, v, catalog))
	}
	for _, flag := range []string{"--cache-type-k", "--cache-type-v"} {
		for _, value := range []string{"f32", "f16", "bf16", "f8_e4m3", "q8_0", "q4_0", "q4_1", "q5_0", "q5_1", "iq4_nl"} {
			cfg.Args = []ArgEntry{{flag, value}}
			check(t, ValidateConfig(cfg, v, catalog))
		}
	}
}

func TestLegacyLogColorsHasNoEmptyArgument(t *testing.T) {
	v, catalog := capabilities(t)
	v.Capabilities["--log-colors"] = framework.ParamDef{Canonical: "--log-colors", ValueType: "bool"}
	cfg := config()
	cfg.Args = []ArgEntry{{"--log-colors", ""}, {"-c", "4096"}}
	check(t, ValidateConfig(cfg, v, catalog))
	s := NewService(Deps{Catalog: catalog})
	args := s.unitSpec(Instance{Config: cfg}, v, nil).Args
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
	args = s.unitSpec(Instance{Config: cfg}, v, nil).Args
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

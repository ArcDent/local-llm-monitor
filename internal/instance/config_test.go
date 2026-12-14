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
		{{"--fit-target", "1,-1"}}, {{"--metrics", "--port"}}, {{"-ot", "line\nbreak"}},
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

func TestValidateRemotePatch(t *testing.T) {
	v, c := capabilities(t)
	cfg := config()
	cfg.Args = []ArgEntry{{"--lora", "a"}, {"--future", ""}, {"-c", "80"}, {"--lora", "b"}}
	next := cfg
	next.Args = slices.Clone(cfg.Args)
	next.Args[2].Value = "90"
	if err := ValidateRemotePatch(cfg, next, v, c); err != nil {
		t.Fatal(err)
	}
	for _, edit := range []func(*InstanceConfig){
		func(x *InstanceConfig) { x.FrameworkVersionID = "other" },
		func(x *InstanceConfig) { x.ModelPath = "other" },
		func(x *InstanceConfig) { x.CompanionPaths = []string{"a"} },
		func(x *InstanceConfig) { x.ListenHost = "localhost" },
		func(x *InstanceConfig) { x.ListenPort++ },
		func(x *InstanceConfig) { x.APIKeyFile = "other" },
		func(x *InstanceConfig) { x.WorkingDir = "other" },
		func(x *InstanceConfig) { x.Env = []unitgen.EnvPair{{Key: "X"}} },
		func(x *InstanceConfig) { x.RestartPolicy.RestartSec++ },
		func(x *InstanceConfig) { x.Source = "other" },
		func(x *InstanceConfig) { x.OriginalUnitName = "other" },
		func(x *InstanceConfig) { x.Description = "remote-desc" },
		func(x *InstanceConfig) { x.Documentation = []string{"https://example.org"} },
		func(x *InstanceConfig) { x.Args = x.Args[1:] },
		func(x *InstanceConfig) { x.Args[1].Value = "new" },
		func(x *InstanceConfig) { x.Args = append(x.Args, ArgEntry{"--log-file", "new"}) },
		func(x *InstanceConfig) { x.Args[0], x.Args[3] = x.Args[3], x.Args[0] },
	} {
		x := cfg
		x.Args = slices.Clone(cfg.Args)
		edit(&x)
		if err := ValidateRemotePatch(cfg, x, v, c); err == nil || !strings.Contains(err.Error(), "仅本机") {
			t.Errorf("远程修改 %+v: %v", x, err)
		}
	}
	delete(v.Capabilities, "-c")
	v.UnknownFlags = append(v.UnknownFlags, framework.UnknownFlag{Flag: "-c"})
	if err := ValidateRemotePatch(cfg, next, v, c); err == nil {
		t.Error("未知参数不能由内置白名单放行")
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

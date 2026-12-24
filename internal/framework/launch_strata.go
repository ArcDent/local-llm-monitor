package framework

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

func strataEnvironment(paths StrataPaths, home string) []LaunchEnv {
	dirs := StrataDirs{Base: filepath.Dir(home)}
	return []LaunchEnv{
		{"HOME", home}, {"STRATA_COMPONENTS_DIR", paths.ComponentsDir}, {"STRATA_INSTALL_DIR", dirs.Install()},
		{"STRATA_CONTROL_INSTALL", "1"}, {"STRATA_NO_PRESET", "1"}, {"STRATA_NO_ACQUIRE", "1"}, {"STRATA_NO_HANDOVER", "1"},
	}
}

func strataParam(v FrameworkVersion, catalog *ParamCatalog, name string) ParamDef {
	if catalog != nil {
		if d, ok := catalog.Lookup(name); ok {
			return *d
		}
	}
	return v.Capabilities[name]
}

func unsupportedStrataOption(name, value string) bool {
	switch strings.ReplaceAll(strings.TrimPrefix(name, "--"), "-", "_") {
	case "lazy", "lazy_load", "idle_unload", "idle_unload_s", "min_free_vram_mib", "replicas", "replica_cpus",
		"replica_load_tokens", "replica_shared_arena", "split_serve", "split_engine",
		"before_load", "before_load_timeout_s", "before_load_ignore_failure", "before_load_strict",
		"mcp", "mcp_config", "mcp_servers", "layer_split", "gpu_roles", "gpu_order", "gpus", "batch_groups",
		"pipeline_windows", "split_skip_if_fits", "peer_device", "peer_slots", "peer_reserve_mib", "peer_adapt_swaps", "peer_prefill_rows":
		return true
	case "gpu", "CUDA_VISIBLE_DEVICES", "HIP_VISIBLE_DEVICES", "ROCR_VISIBLE_DEVICES":
		return strings.Contains(value, ",")
	}
	return false
}

func validateStrataLaunch(v FrameworkVersion, catalog *ParamCatalog, in LaunchInput) error {
	if len(in.CompanionPaths) > 0 {
		return fmt.Errorf("Strata 的视觉部分已写在模型配置里，请删除配套权重路径")
	}
	if in.Strata == nil {
		return fmt.Errorf("请选择已准备好的 Strata 模型配置")
	}
	m := in.Strata.Model
	paths := v.StrataPaths()
	if m.Shape != "" && installedStrataEngine(paths.ShapeEngineDir(m.Shape), strataComponentID(m.Shape)).binary == "" {
		return fmt.Errorf("缺少 Strata 独立引擎包 %s，请先准备这个模型", m.Shape)
	}
	fixed := strataEnvironment(paths, in.Strata.HomeDir)
	check := func(name, value string) error {
		if unsupportedStrataOption(name, value) {
			return fmt.Errorf("Strata 生产实例暂不支持 %s，请删除", name)
		}
		switch name {
		case "--api-key", "--no-api-key", "api-key", "api_key", "api_keys", "telemetry_read_key", "STRATA_API_KEY", "STRATA_TELEMETRY_KEY":
			return fmt.Errorf("不能设置 %s，请通过专用字段指定 API 密钥文件", name)
		case "--host", "--port", "--engine", "--config", "host", "port", "exe", "cwd", "log", "args", "user_args", "env",
			"--native", "--model", "--pack", "--ple-gguf", "--tokenizer":
			return fmt.Errorf("%s 只能通过专用字段设置", name)
		}
		d := strataParam(v, catalog, name)
		if d.Protected || v.Capabilities[name].Protected || slices.ContainsFunc(fixed, func(e LaunchEnv) bool { return name == e.Key }) {
			return fmt.Errorf("%s 由工具设置，请删除", name)
		}
		if !d.SupportsEngine(m.Engine) || !v.Capabilities[name].SupportsEngine(m.Engine) {
			return fmt.Errorf("%s 对这个模型不起作用，请删除", name)
		}
		return nil
	}
	for _, arg := range in.Args {
		if err := check(arg.Flag, arg.Value); err != nil {
			return err
		}
	}
	for _, e := range in.Env {
		if err := check(e.Key, e.Value); err != nil {
			return err
		}
	}
	if in.hasArg("--expert-vram") && in.hasArg("--expert-slots") {
		return fmt.Errorf("--expert-vram 和 --expert-slots 互斥，请只保留一个")
	}
	for k, value := range m.Config {
		if unsupportedStrataOption(k, string(value)) && string(value) != "false" && string(value) != "null" && string(value) != "0" {
			return fmt.Errorf("Strata 生产实例暂不支持模型配置中的 %s，请重新准备模型", k)
		}
	}
	for i, arg := range m.Args {
		if !strings.HasPrefix(arg, "--") {
			continue
		}
		var value string
		if i+1 < len(m.Args) {
			value = m.Args[i+1]
		}
		if unsupportedStrataOption(arg, value) {
			return fmt.Errorf("Strata 生产实例暂不支持模型配置中的 %s，请重新准备模型", arg)
		}
	}
	return nil
}

func buildStrataLaunchPlan(v FrameworkVersion, catalog *ParamCatalog, in LaunchInput) (LaunchPlan, error) {
	if !filepath.IsAbs(in.RuntimeConfigPath) {
		return LaunchPlan{}, fmt.Errorf("Strata 启动时必须提供运行时配置文件的绝对路径")
	}
	s := in.Strata
	paths := v.StrataPaths()
	fixed := strataEnvironment(paths, s.HomeDir)
	plan := LaunchPlan{
		BinaryPath: paths.Python, UsesRuntimeConfigKey: in.APIKeyFile != "",
		Args: []string{paths.ServerScript, "--engine", "strata", "--config", in.RuntimeConfigPath, "--host", in.ListenHost, "--port", strconv.Itoa(in.ListenPort)},
		Env:  append(fixed, in.Env...),
	}
	cfg := make(map[string]any, len(s.Model.Config))
	for k, raw := range s.Model.Config {
		cfg[k] = raw
	}
	delete(cfg, "open_browser")
	// 控制包会把 args 与旧快照的差异当作手改值，覆盖本次指定的 user_args。
	delete(cfg, "args_written")
	cfg["cwd"], cfg["log"] = paths.ControlDir, s.LogPath()
	engine := []string{}
	var sampling map[string]json.RawMessage
	for _, a := range in.Args {
		d := strataParam(v, catalog, a.Flag)
		switch d.Layer {
		case LayerEngine:
			engine = appendUserArgs(engine, v, catalog, []LaunchArg{a})
		case LayerServer:
			plan.Args = appendUserArgs(plan.Args, v, catalog, []LaunchArg{a})
		case LayerEnv:
			plan.Env = append(plan.Env, LaunchEnv{a.Flag, a.Value})
		case LayerConfig:
			var err error
			switch {
			case d.ValueType == "int":
				cfg[d.Canonical], err = strconv.Atoi(a.Value)
			case d.ValueType == "float":
				cfg[d.Canonical], err = strconv.ParseFloat(a.Value, 64)
			case d.ValueType == "enum" && slices.Equal(d.EnumValues, []string{"true", "false"}):
				cfg[d.Canonical] = a.Value == "true"
			default:
				cfg[d.Canonical] = a.Value
			}
			if key, ok := strings.CutPrefix(d.Canonical, "sampling."); ok && err == nil {
				if raw, ok := cfg["sampling"].(json.RawMessage); ok && json.Unmarshal(raw, &sampling) != nil {
					return LaunchPlan{}, fmt.Errorf("Strata 模型配置中的 sampling 必须是对象")
				}
				if sampling == nil {
					sampling = make(map[string]json.RawMessage)
				}
				for _, alias := range d.Aliases {
					delete(sampling, strings.TrimPrefix(alias, "sampling."))
				}
				sampling[key], err = json.Marshal(cfg[d.Canonical])
				delete(cfg, d.Canonical)
				cfg["sampling"] = sampling
			}
			if err != nil {
				return LaunchPlan{}, fmt.Errorf("%s 需要有效数字，请修改", a.Flag)
			}
		default:
			return LaunchPlan{}, fmt.Errorf("Strata 暂不支持 %s，请删除", a.Flag)
		}
	}
	cfg["user_args"] = engine
	// 控制包会用运行时配置的 env 覆盖进程环境。
	var env map[string]json.RawMessage
	if raw, ok := s.Model.Config["env"]; ok && json.Unmarshal(raw, &env) == nil {
		originalLen := len(env)
		for _, e := range plan.Env[len(fixed):] {
			delete(env, e.Key)
		}
		if s.Model.Engine == StrataEngineHy4GGUF && in.hasArg("--context") {
			delete(env, "HY4_FLASH_DIRECT_CONTEXT")
		}
		if len(env) != originalLen {
			cfg["env"] = env
		}
	}
	data, err := json.Marshal(cfg)
	if err != nil {
		return LaunchPlan{}, fmt.Errorf("无法生成 Strata 运行时配置，请检查模型配置和参数：%w", err)
	}
	plan.RuntimeConfigBase = string(data)
	return plan, nil
}

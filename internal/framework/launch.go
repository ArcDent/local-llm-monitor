package framework

import (
	"cmp"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

type LaunchArg struct {
	Flag   string
	Value  string
	Values []string
}

type LaunchEnv struct {
	Key, Value string
}

type LaunchInput struct {
	ModelPath         string
	CompanionPaths    []string
	WorkingDir        string
	AutoMetrics       bool // 新建 llama.cpp 生产实例时开启，接管时保留原参数。
	ListenHost        string
	ListenPort        int
	APIKeyFile        string
	RuntimeConfigPath string
	Args              []LaunchArg
	Env               []LaunchEnv
	Strata            *StrataLaunch // 仅 Strata 使用。
}

type LaunchPlan struct {
	BinaryPath           string
	Args                 []string
	Env                  []LaunchEnv
	UsesRuntimeConfigKey bool
	RuntimeConfigBase    string // Strata 不含密钥的模型配置 JSON，启动前与密钥合并后写到运行时目录。
	LogLevelWarning      bool
}

var launchVersion = regexp.MustCompile(`(?i)^v?(\d+\.\d+\.\d+)` +
	`([-_.]?(?:alpha|a|beta|b|rc|c|pre|preview)[-_.]?\d*)?` +
	`(-\d+|[-_.]?(?:post|rev|r)[-_.]?\d*)?([-_.]?dev[-_.]?\d*)?` +
	`(?:\+[a-z0-9]+(?:[-_.][a-z0-9]+)*)?$`)

// 这些版本会在 info 日志中打印含密钥的启动参数。
func RequiresWarningLogWithAPIKey(v FrameworkVersion) bool {
	var fixed []int
	switch v.Framework {
	case FrameworkKTransformers:
		return true
	case FrameworkSGLang:
		fixed = []int{1, 0, 0}
	case FrameworkVLLM:
		fixed = []int{0, 29, 0}
	default:
		return false
	}
	version := cmp.Or(strings.TrimSpace(v.Version), v.Components[v.Framework])
	match := launchVersion.FindStringSubmatch(strings.TrimSpace(version))
	if match == nil {
		return true
	}
	var release [3]int
	for i, part := range strings.Split(match[1], ".") {
		n, err := strconv.Atoi(part)
		if err != nil {
			return true
		}
		release[i] = n
	}
	if order := slices.Compare(release[:], fixed); order != 0 {
		return order < 0
	}
	// 同一发行号下，预发布和正式版之前的开发版仍需保护，正式版的修订版不需要。
	return match[2] != "" || match[3] == "" && match[4] != ""
}

func (v FrameworkVersion) supportsFlag(flag string) bool {
	if _, ok := v.Capabilities[flag]; ok {
		return true
	}
	return slices.ContainsFunc(v.UnknownFlags, func(f UnknownFlag) bool { return f.Flag == flag })
}

func safeLogLevel(level string) bool {
	switch strings.ToLower(level) {
	case "warning", "error", "critical":
		return true
	}
	return false
}

func validateWarningLog(v FrameworkVersion, catalog *ParamCatalog, in LaunchInput) error {
	if v.Framework == FrameworkVLLM {
		// 未设置时由启动计划写入 WARNING，不依赖可选的接口日志参数。
		for _, e := range in.Env {
			if e.Key == "VLLM_LOGGING_LEVEL" && !safeLogLevel(e.Value) {
				return fmt.Errorf("该框架版本带密钥启动时，VLLM_LOGGING_LEVEL 须至少为 WARNING，或删除该变量由系统自动设置")
			}
		}
	}
	flag := v.logLevelFlag()
	for _, arg := range in.Args {
		name := v.Capabilities[arg.Flag].Canonical
		if name == "" && catalog != nil {
			if def, ok := catalog.Lookup(arg.Flag); ok {
				name = def.Canonical
			}
		}
		if (arg.Flag == flag || name == flag) && !safeLogLevel(arg.Value) {
			return fmt.Errorf("该框架版本带密钥启动时，%s 日志级别须至少为 warning，或删除该参数由系统自动设置", flag)
		}
	}
	return nil
}

// ValidateRequiredLaunchCapabilities 刷新框架版本时也要检查已保存的启动参数，不读取模型权重。
func ValidateRequiredLaunchCapabilities(v FrameworkVersion, catalog *ParamCatalog, in LaunchInput) error {
	if v.Framework != FrameworkStrata {
		for _, arg := range in.Args {
			def := v.Capabilities[arg.Flag]
			if catalog != nil {
				if d, ok := catalog.Lookup(arg.Flag); ok && d.Protected {
					def = *d
				}
			}
			if !def.Protected {
				continue
			}
			switch def.Canonical {
			case "--help", "--version", "--cache-list", "--completion-bash", "--list-devices":
				return fmt.Errorf("推理框架会显示信息后退出，请从启动参数中删除 %s", arg.Flag)
			}
			return fmt.Errorf("%s 只能通过专用字段设置", arg.Flag)
		}
	}
	// 刷新后帮助里可能只剩未收录参数，这不等于尚未探测。
	probed := len(v.Capabilities) > 0 || v.ProbeStatus == "ready" && len(v.UnknownFlags) > 0
	var missing []string
	require := func(flag string) {
		if probed && !v.supportsFlag(flag) {
			missing = append(missing, flag)
		}
	}
	if in.APIKeyFile != "" {
		if v.Framework == FrameworkLlamaCpp {
			require("--api-key-file")
		} else {
			require("--config")
		}
		if RequiresWarningLogWithAPIKey(v) {
			if v.Framework != FrameworkVLLM {
				require(v.logLevelFlag())
			}
			if err := validateWarningLog(v, catalog, in); err != nil {
				return err
			}
		}
	}
	switch v.Framework {
	case FrameworkLlamaCpp:
		if len(in.CompanionPaths) > 0 {
			require("--mmproj")
		}
		if in.hasArg("--no-slots") && (in.hasArg("--metrics") || in.autoLlamaMetrics(v)) {
			return fmt.Errorf("llama.cpp 开启指标采集时不能同时使用 --metrics 和 --no-slots，请移除 --no-slots")
		}
	case FrameworkSGLang, FrameworkKTransformers:
		require("--enable-metrics")
		if v.Framework == FrameworkKTransformers {
			method := in.ktMethod()
			if method == "GGUF" {
				return fmt.Errorf("GGUF 是权重格式，不是 --kt-method 计算方法，请使用 LLAMAFILE")
			}
			if len(in.CompanionPaths) > 0 || IsNativeKTMethod(method) {
				require("--kt-weight-path")
			}
		}
	}
	if len(missing) > 0 {
		return fmt.Errorf("当前框架版本不支持启动所需参数 %s", strings.Join(missing, "、"))
	}
	return nil
}

func validateLaunchOptions(v FrameworkVersion, catalog *ParamCatalog, in LaunchInput) error {
	if err := v.CheckInstanceSupport(); err != nil {
		return err
	}
	if v.Framework == FrameworkStrata {
		return validateStrataLaunch(v, catalog, in)
	}
	for _, e := range in.Env {
		switch v.Framework {
		case FrameworkLlamaCpp:
			switch e.Key {
			case "LLAMA_API_KEY", "LLAMA_ARG_API_KEY":
				return fmt.Errorf("禁止通过环境变量 %s 传入 API 密钥，请使用专用文件字段", e.Key)
			case "LLAMA_ARG_API_PREFIX":
				return fmt.Errorf("当前健康检查和指标采集暂不支持自定义接口前缀，不能设置环境变量 %s", e.Key)
			case "LLAMA_ARG_SSL_KEY_FILE", "LLAMA_ARG_SSL_CERT_FILE":
				return fmt.Errorf("当前健康检查和指标采集暂不支持推理接口 HTTPS，不能设置环境变量 %s", e.Key)
			case "LLAMA_ARG_CONTROL_VECTOR_LAYER_RANGE":
				if e.Value != "" {
					return fmt.Errorf("暂不支持需要两个独立参数值的环境变量 %s", e.Key)
				}
			}
		case FrameworkSGLang, FrameworkKTransformers:
			if e.Key == "SGLANG_API_KEY" || e.Key == "SGLANG_ADMIN_API_KEY" {
				return fmt.Errorf("禁止通过环境变量 %s 传入 API 密钥，请使用专用文件字段", e.Key)
			}
		case FrameworkVLLM:
			if e.Key == "VLLM_API_KEY" {
				return fmt.Errorf("禁止通过环境变量 %s 传入 API 密钥，请使用专用文件字段", e.Key)
			}
		}
	}
	for _, arg := range in.Args {
		flag := arg.Flag
		switch {
		case v.Framework == FrameworkLlamaCpp && flag == "--api-prefix", v.Framework == FrameworkVLLM && flag == "--root-path":
			return fmt.Errorf("当前健康检查和指标采集暂不支持自定义接口前缀 %s", flag)
		case v.Framework == FrameworkVLLM && (flag == "--uds" || flag == "--grpc" || flag == "--headless"),
			(v.Framework == FrameworkSGLang || v.Framework == FrameworkKTransformers) && flag == "--grpc-mode":
			return fmt.Errorf("%s 会让推理框架不在监听端口提供 HTTP 接口，健康检查和指标采集无法工作，不能设置", flag)
		case v.Framework == FrameworkLlamaCpp && (flag == "--ssl-key-file" || flag == "--ssl-cert-file"),
			v.Framework != FrameworkLlamaCpp && (flag == "--ssl-keyfile" || flag == "--ssl-certfile"):
			return fmt.Errorf("当前健康检查和指标采集暂不支持推理接口 HTTPS，不能设置 %s", flag)
		}
	}
	return ValidateRequiredLaunchCapabilities(v, catalog, in)
}

func ValidateFrameworkLaunchRules(v FrameworkVersion, catalog *ParamCatalog, in LaunchInput) error {
	if err := validateLaunchOptions(v, catalog, in); err != nil || len(in.CompanionPaths) == 0 {
		return err
	}
	switch v.Framework {
	case FrameworkLlamaCpp:
		return nil
	case FrameworkKTransformers:
		if len(in.CompanionPaths) > 1 {
			return fmt.Errorf("KTransformers 最多允许一条配套权重路径")
		}
		path := in.CompanionPaths[0]
		if !filepath.IsAbs(path) && in.WorkingDir != "" {
			path = filepath.Join(in.WorkingDir, path)
		}
		return validateKTWeights(path, in.ktMethod())
	default:
		return fmt.Errorf("当前推理框架不使用配套权重字段")
	}
}

func (in LaunchInput) ktMethod() string {
	for _, arg := range in.Args {
		if arg.Flag == "--kt-method" {
			return strings.ToUpper(strings.TrimSpace(arg.Value))
		}
	}
	return ""
}

// IsNativeKTMethod 判断专家权重是否可以直接使用主权重目录。
func IsNativeKTMethod(method string) bool {
	switch strings.ToUpper(strings.TrimSpace(method)) {
	case "BF16", "FP8", "GPTQ_INT4", "AMXINT4", "AMXINT8":
		return true
	}
	return false
}

func validateKTWeights(path, method string) error {
	info, err := os.Stat(path)
	if err != nil {
		return fmt.Errorf("无法访问 KTransformers 配套权重：%w", err)
	}
	gguf := method == "" || method == "LLAMAFILE"
	if !info.IsDir() {
		if gguf {
			return fmt.Errorf("LLAMAFILE 计算方法需要包含 .gguf 文件的目录，请填写该文件所在目录")
		}
		return fmt.Errorf("%s 计算方法需要配套权重目录，不能使用单文件", method)
	}
	if !gguf && !IsNativeKTMethod(method) {
		return nil
	}
	entries, err := os.ReadDir(path)
	if err != nil {
		return fmt.Errorf("无法读取配套权重目录：%w", err)
	}
	for _, entry := range entries {
		name := entry.Name()
		match := strings.EqualFold(filepath.Ext(name), ".gguf")
		if !gguf {
			match = name == "config.json" || strings.EqualFold(filepath.Ext(name), ".safetensors")
		}
		if match {
			if f, err := os.Stat(filepath.Join(path, name)); err == nil && f.Mode().IsRegular() {
				return nil
			}
		}
	}
	if gguf {
		return fmt.Errorf("LLAMAFILE 配套权重目录须至少包含一个 .gguf 常规文件")
	}
	return fmt.Errorf("%s 配套权重目录须包含 .safetensors 文件或 config.json", method)
}

func (v FrameworkVersion) logLevelFlag() string {
	if v.Framework == FrameworkVLLM {
		return "--uvicorn-log-level"
	}
	return "--log-level"
}

func (in LaunchInput) hasArg(flag string) bool {
	return slices.ContainsFunc(in.Args, func(a LaunchArg) bool { return a.Flag == flag })
}

func (in LaunchInput) autoLlamaMetrics(v FrameworkVersion) bool {
	return in.AutoMetrics && !in.hasArg("--metrics") && !in.hasArg("--no-metrics") && v.supportsFlag("--metrics")
}

func appendUserArgs(args []string, v FrameworkVersion, catalog *ParamCatalog, user []LaunchArg) []string {
	for _, a := range user {
		args = append(args, a.Flag)
		var def *ParamDef
		if catalog != nil {
			def, _ = catalog.Lookup(a.Flag)
		}
		// 多值参数以目录为准；同一拼写在旧版本中可能是无值开关。
		if probed, ok := v.Capabilities[a.Flag]; ok && probed.ValueType != "" &&
			(def == nil || def.Arity <= 1 && !def.Variadic && (def.ValueType != probed.ValueType || probed.OptionalValue)) {
			def = &probed
		}
		if def != nil && (def.Arity > 1 || def.Variadic && a.Values != nil) {
			args = append(args, a.Values...)
		} else if def != nil && def.OptionalValue && a.Value == "" {
			continue
		} else if def != nil && def.ValueType != "bool" || def == nil && a.Value != "" {
			args = append(args, a.Value)
		}
	}
	return args
}

// 预览和进程比对只重建命令，不重新读取配套权重。
func BuildLaunchPlan(v FrameworkVersion, catalog *ParamCatalog, in LaunchInput) (LaunchPlan, error) {
	if v.Framework == "" && v.InstallKind == "" {
		v.Framework = FrameworkLlamaCpp
	}
	if err := validateLaunchOptions(v, catalog, in); err != nil {
		return LaunchPlan{}, err
	}
	if v.Framework == FrameworkStrata {
		return buildStrataLaunchPlan(v, catalog, in)
	}
	var plan LaunchPlan
	if v.Framework == FrameworkLlamaCpp {
		plan.BinaryPath = v.BinaryPath
		plan.Args = []string{"--model", in.ModelPath}
		if len(v.LibPaths) > 0 {
			plan.Env = append(plan.Env, LaunchEnv{Key: "LD_LIBRARY_PATH", Value: strings.Join(v.LibPaths, string(os.PathListSeparator))})
		}
	} else {
		root := cmp.Or(v.InstallRoot, filepath.Dir(filepath.Dir(v.BinaryPath)))
		plan.BinaryPath = filepath.Join(root, "bin", "python")
		plan.Args = pythonLaunchArgs(v, root, in.ModelPath)
	}
	plan.Env = append(plan.Env, in.Env...)
	plan.Args = append(plan.Args, "--host", in.ListenHost, "--port", strconv.Itoa(in.ListenPort))
	if v.Framework == FrameworkLlamaCpp {
		if in.APIKeyFile != "" {
			plan.Args = append(plan.Args, "--api-key-file", in.APIKeyFile)
		}
		for _, path := range in.CompanionPaths {
			plan.Args = append(plan.Args, "--mmproj", path)
		}
		if in.autoLlamaMetrics(v) {
			plan.Args = append(plan.Args, "--metrics")
		}
	} else {
		if v.Framework == FrameworkKTransformers {
			if len(in.CompanionPaths) == 1 {
				plan.Args = append(plan.Args, "--kt-weight-path", in.CompanionPaths[0])
			} else if len(in.CompanionPaths) == 0 && in.ModelPath != "" && IsNativeKTMethod(in.ktMethod()) && v.supportsFlag("--kt-weight-path") {
				plan.Args = append(plan.Args, "--kt-weight-path", in.ModelPath)
			}
		}
		if in.APIKeyFile != "" {
			if !filepath.IsAbs(in.RuntimeConfigPath) {
				return LaunchPlan{}, fmt.Errorf("带密钥启动时必须提供运行时配置文件的绝对路径")
			}
			plan.UsesRuntimeConfigKey = true
			plan.Args = append(plan.Args, "--config", in.RuntimeConfigPath)
			if RequiresWarningLogWithAPIKey(v) {
				plan.LogLevelWarning = true
				if v.Framework == FrameworkVLLM && !slices.ContainsFunc(in.Env, func(e LaunchEnv) bool { return e.Key == "VLLM_LOGGING_LEVEL" }) {
					plan.Env = append(plan.Env, LaunchEnv{Key: "VLLM_LOGGING_LEVEL", Value: "WARNING"})
				}
				flag := v.logLevelFlag()
				if !in.hasArg(flag) && (len(v.Capabilities) == 0 || v.supportsFlag(flag)) {
					plan.Args = append(plan.Args, flag, "warning")
				}
			}
		}
		if v.Framework != FrameworkVLLM && !in.hasArg("--enable-metrics") {
			plan.Args = append(plan.Args, "--enable-metrics")
		}
	}
	plan.Args = appendUserArgs(plan.Args, v, catalog, in.Args)
	return plan, nil
}

func pythonLaunchArgs(v FrameworkVersion, root, model string) []string {
	entry, module := "sglang", "sglang.launch_server"
	if v.Framework == FrameworkVLLM {
		entry, module = "vllm", "vllm.entrypoints.cli.main"
	}
	args := []string{filepath.Join(root, "bin", entry), "serve"}
	if v.Source["launch_mode"] == "module" {
		args = []string{"-I", "-m", module}
		if v.Framework == FrameworkVLLM {
			args = append(args, "serve")
		}
	}
	if v.Framework != FrameworkVLLM {
		return append(args, "--model-path", model)
	}
	if strings.HasPrefix(model, "-") {
		args = append(args, "--model")
	}
	return append(args, model)
}

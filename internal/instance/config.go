package instance

import (
	"fmt"
	"math"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/unitgen"
)

type ArgEntry struct {
	Flag   string   `json:"flag"`
	Value  string   `json:"value"`
	Values []string `json:"values,omitempty"`
}

// AllValues 让旧配置的单值和新配置的数组按相同的顺序参与校验和估算。
func (a ArgEntry) AllValues() []string {
	if a.Values != nil {
		return a.Values
	}
	return []string{a.Value}
}

type RestartPolicy struct {
	RestartSec, StartLimitIntervalSec, StartLimitBurst, TimeoutStopSec, HealthTimeoutSec int
	UMask                                                                                string
}

type InstanceConfig struct {
	Name, FrameworkVersionID, ModelPath string
	CompanionPaths                      []string
	ListenHost                          string
	ListenPort                          int
	APIKeyFile                          string
	Args                                []ArgEntry
	Env                                 []unitgen.EnvPair
	WorkingDir                          string
	RestartPolicy                       RestartPolicy
	Autostart                           bool
	StartOrder                          int
	Source, OriginalUnitName            string
	Description                         string
	Documentation                       []string
}

// ModelPaths 按生产实例的工作目录解析主权重和配套权重，不修改启动参数。
func (cfg InstanceConfig) ModelPaths() (string, []string) {
	paths := append([]string{cfg.ModelPath}, cfg.CompanionPaths...)
	for i, path := range paths {
		if !filepath.IsAbs(path) {
			paths[i] = filepath.Join(cfg.WorkingDir, path)
		}
	}
	return paths[0], paths[1:]
}

var instanceName = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*$`)

const maxPolicySeconds = 86400

func (s *Service) catalogFor(fw string) *framework.ParamCatalog {
	if s.d.Registry != nil {
		catalog, _ := s.d.Registry.CatalogFor(fw)
		return catalog
	}
	if s.d.Catalog != nil && (fw == "" || fw == framework.FrameworkLlamaCpp) {
		return s.d.Catalog
	}
	catalog, _ := framework.LoadParamCatalog(fw)
	return catalog
}

func (cfg *InstanceConfig) addInitialMetrics(v framework.FrameworkVersion) {
	if _, supported := v.Capabilities["--metrics"]; !supported || v.Framework != framework.FrameworkLlamaCpp || cfg.Source == "takeover" {
		return
	}
	for _, arg := range cfg.Args {
		switch arg.Flag {
		case "--metrics", "--no-metrics", "--no-slots":
			return
		}
	}
	cfg.Args = append(slices.Clip(cfg.Args), ArgEntry{Flag: "--metrics"})
}

func (cfg InstanceConfig) launchInput(fw string) (framework.LaunchInput, error) {
	in := framework.LaunchInput{
		ModelPath: cfg.ModelPath, CompanionPaths: cfg.CompanionPaths, APIKeyFile: cfg.APIKeyFile,
		ListenHost: cfg.ListenHost, ListenPort: cfg.ListenPort,
		WorkingDir: cfg.WorkingDir,
	}
	for _, arg := range cfg.Args {
		in.Args = append(in.Args, framework.LaunchArg(arg))
	}
	for _, pair := range cfg.Env {
		in.Env = append(in.Env, framework.LaunchEnv(pair))
	}
	if fw == framework.FrameworkStrata {
		if !filepath.IsAbs(cfg.ModelPath) {
			return in, fmt.Errorf("请选择 Strata 模型配置的绝对路径")
		}
		model, err := framework.LoadStrataModel(cfg.ModelPath)
		if err != nil {
			return in, err
		}
		in.Strata = &framework.StrataLaunch{Model: model}
	}
	return in, nil
}

func (p RestartPolicy) validate() error {
	if p.RestartSec < 0 || p.StartLimitBurst < 0 || p.StartLimitIntervalSec < 0 || p.TimeoutStopSec < 0 || p.HealthTimeoutSec < 0 {
		return fmt.Errorf("重启和超时设置不能为负数")
	}
	if max(p.RestartSec, p.StartLimitIntervalSec, p.TimeoutStopSec, p.HealthTimeoutSec) > maxPolicySeconds {
		return fmt.Errorf("重启间隔、启动限制周期、停止和健康检查超时不能超过 %d 秒", maxPolicySeconds)
	}
	return nil
}

func ValidateConfig(cfg InstanceConfig, v framework.FrameworkVersion, catalog *framework.ParamCatalog) error {
	// 旧调用方只传参数能力，不含框架标识和安装形态。登记记录始终带安装形态。
	if v.Framework == "" && v.InstallKind == "" {
		v.Framework = framework.FrameworkLlamaCpp
	}
	if !instanceName.MatchString(cfg.Name) {
		return fmt.Errorf("实例名只能用小写字母、数字和连字符，不能以连字符开头")
	}
	if cfg.FrameworkVersionID == "" || v.ID != cfg.FrameworkVersionID || v.ProbeStatus != "ready" {
		return fmt.Errorf("所选框架版本未就绪")
	}
	if cfg.ModelPath == "" || cfg.ListenHost == "" || cfg.ListenPort < 1 || cfg.ListenPort > 65535 {
		return fmt.Errorf("请填写模型路径、监听地址和 1 到 65535 的端口")
	}
	if err := cfg.RestartPolicy.validate(); err != nil {
		return err
	}
	if catalog == nil {
		var err error
		catalog, err = framework.LoadParamCatalog(v.Framework)
		if err != nil {
			return err
		}
	}
	paths := []string{cfg.ModelPath, cfg.WorkingDir, cfg.APIKeyFile, cfg.ListenHost, cfg.OriginalUnitName, cfg.RestartPolicy.UMask, cfg.Description}
	paths = append(paths, cfg.CompanionPaths...)
	paths = append(paths, cfg.Documentation...)
	if _, err := unitgen.ExpectedDBusArgv(v.BinaryPath, paths); err != nil {
		return fmt.Errorf("实例路径或专用字段: %w", err)
	}
	if strings.HasSuffix(cfg.Description, `\`) {
		return fmt.Errorf("Description 不能以续行符结尾")
	}
	for _, doc := range cfg.Documentation {
		if strings.HasSuffix(doc, `\`) {
			return fmt.Errorf("Documentation 不能以续行符结尾")
		}
	}
	for _, e := range cfg.Env {
		if err := v.CheckRemovedEnv(e.Key); err != nil {
			return err
		}
		if _, err := unitgen.FormatEnvironment(e.Key, e.Value); err != nil {
			return err
		}
	}
	// 框架规则会调用 ValidateRequiredLaunchCapabilities 校验自动附加的参数。
	in, err := cfg.launchInput(v.Framework)
	if err != nil {
		return err
	}
	if err := framework.ValidateFrameworkLaunchRules(v, catalog, in); err != nil {
		return err
	}
	seen := map[string]string{}
	for _, a := range cfg.Args {
		values := a.AllValues()
		if _, err := unitgen.ExpectedDBusArgv(a.Flag, values); err != nil {
			return fmt.Errorf("%s: %w", a.Flag, err)
		}
		if _, ok := v.Capabilities[a.Flag]; !ok && !unknown(v, a.Flag) {
			return fmt.Errorf("当前框架版本不支持参数 %s", a.Flag)
		}
		name := a.Flag
		def, known := paramDefinition(v, catalog, a.Flag)
		if a.Values != nil && (!known || !def.Variadic && def.Arity <= 1) {
			return fmt.Errorf("%s 不接受多值数组", a.Flag)
		}
		if known {
			name = def.Canonical
			if err := a.validateValues(def, values); err != nil {
				return err
			}
		}
		if prev, ok := seen[name]; ok && !catalog.IsRepeatable(a.Flag) {
			return fmt.Errorf("%s 和 %s 不能重复设置", prev, a.Flag)
		}
		seen[name] = a.Flag
	}
	for _, flag := range seen {
		if d, ok := catalog.Lookup(flag); ok {
			for _, other := range d.Conflicts {
				if def, ok := catalog.Lookup(other); ok {
					other = def.Canonical
				}
				if prev, ok := seen[other]; ok {
					return fmt.Errorf("%s 和 %s 互斥", flag, prev)
				}
			}
		}
	}
	return nil
}

func unknown(v framework.FrameworkVersion, flag string) bool {
	return slices.ContainsFunc(v.UnknownFlags, func(f framework.UnknownFlag) bool { return f.Flag == flag })
}

func paramDefinition(v framework.FrameworkVersion, catalog *framework.ParamCatalog, flag string) (*framework.ParamDef, bool) {
	def, known := catalog.Lookup(flag)
	if known && def.Arity > 1 {
		return def, true
	}
	// 同一拼写在不同版本中可能是无值开关或带值参数；类型相同时保留最新目录数值范围，但优先使用该版本实测枚举取值。
	if probed, ok := v.Capabilities[flag]; ok {
		if !known {
			return &probed, probed.ValueType != ""
		}
		if probed.ValueType != "" && def.ValueType != probed.ValueType {
			probed.Variadic = def.Variadic
			return &probed, true
		}
		merged := *def
		merged.NumberFormat = probed.NumberFormat
		if def.ValueType == "enum" && probed.EnumValues != nil {
			merged.EnumValues = probed.EnumValues
		}
		return &merged, true
	}
	return def, known
}

func (a ArgEntry) validateValues(d *framework.ParamDef, values []string) error {
	if d.Variadic {
		if a.Value != "" && a.Values != nil {
			return fmt.Errorf("%s 不能混填单值和多个值，请只保留一种写法", a.Flag)
		}
		if len(values) == 0 || slices.Contains(values, "") {
			return fmt.Errorf("%s 至少需要一个值，请填写后再保存，不要留空项", a.Flag)
		}
	}
	if d.Arity > 1 && (a.Value != "" || len(a.Values) != d.Arity) {
		return fmt.Errorf("%s 需要 %d 个独立参数值，不能混填单值", a.Flag, d.Arity)
	}
	optionalString := d.OptionalValue && d.ValueType == "string"
	variadicText := d.Variadic && d.ValueType != "int" && d.ValueType != "float"
	var prev int
	for i, value := range values {
		if (variadicText || optionalString) && strings.HasPrefix(value, "-") {
			return fmt.Errorf("推理框架会把以 - 开头的值当成另一个参数，请修改 %s 的值", a.Flag)
		}
		if d.Arity > 1 {
			n, err := strconv.Atoi(value)
			if err != nil || !validValue(d, value) {
				return fmt.Errorf("%s 需要有效整数", a.Flag)
			}
			if d.Ordered && i > 0 && prev > n {
				return fmt.Errorf("%s 的起始层号不能大于结束层号", a.Flag)
			}
			prev = n
		} else if !validValue(d, value) {
			if d.NumberFormat != "" {
				return fmt.Errorf("%s 的数值无效，请填写整数或带单位的数，如 32k、32K，只有小写单位允许小数", a.Flag)
			}
			return fmt.Errorf("%s 的值不符合类型、范围或枚举限制", a.Flag)
		}
	}
	return nil
}

func validValue(d *framework.ParamDef, value string) bool {
	if d.NumberFormat != "" {
		n, ok := framework.ParseHumanInt(value, d.NumberFormat)
		return ok && (n == -1 || (d.Min == nil || float64(n) >= *d.Min) && (d.Max == nil || float64(n) <= *d.Max))
	}
	if d.ValueType == "string" && d.Canonical == "--fit-target" {
		for item := range strings.SplitSeq(strings.ReplaceAll(value, "/", ","), ",") {
			if _, err := strconv.ParseUint(item, 10, 63); err != nil {
				return false
			}
		}
		return true
	}
	switch d.ValueType {
	case "bool":
		return value == ""
	case "enum":
		return slices.Contains(d.EnumValues, value)
	case "int", "float", "list":
		values := []string{value}
		if d.ValueType == "list" {
			if d.Min == nil && d.Max == nil {
				return true
			}
			values = strings.Split(value, ",")
		}
		for _, s := range values {
			n, err := strconv.ParseFloat(s, 64)
			if d.ValueType == "int" {
				_, err = strconv.Atoi(s)
			}
			if err != nil || math.IsNaN(n) || math.IsInf(n, 0) || d.Min != nil && n < *d.Min || d.Max != nil && n > *d.Max {
				return false
			}
		}
	}
	return true
}

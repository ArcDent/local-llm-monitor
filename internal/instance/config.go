package instance

import (
	"fmt"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/unitgen"
)

type ArgEntry struct {
	Flag  string `json:"flag"`
	Value string `json:"value"`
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

var instanceName = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*$`)

func ValidateConfig(cfg InstanceConfig, v framework.FrameworkVersion, catalog *framework.ParamCatalog) error {
	if !instanceName.MatchString(cfg.Name) {
		return fmt.Errorf("实例名只能用小写字母、数字和连字符，不能以连字符开头")
	}
	if cfg.FrameworkVersionID == "" || v.ID != cfg.FrameworkVersionID || v.ProbeStatus != "ready" {
		return fmt.Errorf("所选框架版本未就绪")
	}
	if cfg.ModelPath == "" || cfg.ListenHost == "" || cfg.ListenPort < 1 || cfg.ListenPort > 65535 {
		return fmt.Errorf("请填写模型路径、监听地址和 1 到 65535 的端口")
	}
	p := cfg.RestartPolicy
	if p.RestartSec < 0 || p.StartLimitBurst < 0 || p.StartLimitIntervalSec < 0 || p.TimeoutStopSec < 0 || p.HealthTimeoutSec < 0 {
		return fmt.Errorf("重启和超时设置不能为负数")
	}
	paths := []string{cfg.ModelPath, cfg.WorkingDir, cfg.APIKeyFile, cfg.ListenHost, cfg.OriginalUnitName, p.UMask, cfg.Description}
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
		if e.Key == "LLAMA_API_KEY" || e.Key == "LLAMA_ARG_API_KEY" {
			return fmt.Errorf("禁止通过环境变量传入 API key，请使用专用文件字段")
		}
		if _, err := unitgen.FormatEnvironment(e.Key, e.Value); err != nil {
			return err
		}
	}
	if _, ok := v.Capabilities["--mmproj"]; len(cfg.CompanionPaths) > 0 && !ok && !unknown(v, "--mmproj") {
		return fmt.Errorf("当前框架版本不支持参数 --mmproj")
	}
	seen := map[string]string{}
	for _, a := range cfg.Args {
		if _, err := unitgen.ExpectedDBusArgv(a.Flag, []string{a.Value}); err != nil {
			return fmt.Errorf("%s: %w", a.Flag, err)
		}
		if catalog.IsProtected(a.Flag) {
			return fmt.Errorf("%s 只能通过专用字段设置", a.Flag)
		}
		if _, ok := v.Capabilities[a.Flag]; !ok && !unknown(v, a.Flag) {
			return fmt.Errorf("当前框架版本不支持参数 %s", a.Flag)
		}
		name := a.Flag
		if def, ok := catalog.Lookup(a.Flag); ok {
			name = def.Canonical
			if !validValue(def, a.Value) {
				return fmt.Errorf("%s 的值不符合类型、范围或枚举限制", a.Flag)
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

func validValue(d *framework.ParamDef, value string) bool {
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

func ValidateRemotePatch(current, proposed InstanceConfig, v framework.FrameworkVersion, c *framework.ParamCatalog) error {
	if current.Name != proposed.Name ||
		current.FrameworkVersionID != proposed.FrameworkVersionID ||
		current.ModelPath != proposed.ModelPath ||
		!slices.Equal(current.CompanionPaths, proposed.CompanionPaths) ||
		current.ListenHost != proposed.ListenHost ||
		current.ListenPort != proposed.ListenPort ||
		current.APIKeyFile != proposed.APIKeyFile ||
		current.WorkingDir != proposed.WorkingDir ||
		!slices.Equal(current.Env, proposed.Env) ||
		current.RestartPolicy != proposed.RestartPolicy ||
		current.Source != proposed.Source ||
		current.OriginalUnitName != proposed.OriginalUnitName ||
		current.Description != proposed.Description ||
		!slices.Equal(current.Documentation, proposed.Documentation) ||
		current.Autostart != proposed.Autostart ||
		current.StartOrder != proposed.StartOrder {
		return fmt.Errorf("仅本机可修改推理参数以外的实例设置")
	}
	// 比较受限条目的有序子序列，保留重复参数的次数和顺序。
	local := func(args []ArgEntry) []ArgEntry {
		var result []ArgEntry
		for _, a := range args {
			if !c.IsRemoteEditable(a.Flag) || unknown(v, a.Flag) {
				result = append(result, a)
			}
		}
		return result
	}
	if !slices.Equal(local(current.Args), local(proposed.Args)) {
		return fmt.Errorf("仅本机可修改未列入远程白名单的参数")
	}
	return ValidateConfig(proposed, v, c)
}

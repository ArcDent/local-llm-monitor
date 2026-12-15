package takeover

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/unitgen"
)

type ModelsINI struct {
	Global []instance.ArgEntry
	Models map[string][]instance.ArgEntry
}

// llama.cpp 路由预设文件专用键，不对应 llama-server 命令行参数，展开单模型参数时跳过。
var presetOnlyKeys = map[string]bool{
	"load-on-startup": true,
}

func presetBool(value string) (bool, bool) {
	switch strings.ToLower(value) {
	case "1", "true", "yes", "on", "enabled":
		return true, true
	case "0", "false", "no", "off", "disabled":
		return false, true
	}
	return false, false
}

func ParseModelsINI(data []byte) (ModelsINI, error) {
	ini := ModelsINI{Models: map[string]args{}}
	section := ""
	for line := range strings.SplitSeq(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, ";") {
			continue
		}
		if strings.HasPrefix(line, "[") && strings.HasSuffix(line, "]") {
			section = strings.TrimSpace(line[1 : len(line)-1])
			if _, ok := ini.Models[section]; ok || section == "" {
				return ini, errors.New("模型段重复或为空")
			}
			ini.Models[section] = nil
			continue
		}
		key, v, ok := strings.Cut(line, "=")
		key = strings.TrimSpace(key)
		if !ok || section == "" || key == "" {
			return ini, errors.New("预设必须在段内使用 参数=值")
		}
		rawKey := strings.TrimLeft(key, "-")
		if presetOnlyKeys[rawKey] {
			continue
		}
		key = "--" + rawKey
		v = strings.TrimSpace(v)
		if key == "--api-key" {
			return ModelsINI{}, errors.New("预设不能含明文 API key")
		}
		def, known := catalog.Lookup(key)
		if !known {
			if short, ok := catalog.Lookup("-" + rawKey); ok && short.ValueType == "bool" {
				def, key = short, "-"+rawKey
			}
		}
		if def != nil && def.ValueType == "bool" {
			on, valid := presetBool(v)
			if !valid {
				return ini, errors.New("预设布尔值无效")
			}
			negated := slices.Contains(def.Negated, key)
			if negated {
				on = !on
			}
			if on && negated {
				key = def.Canonical
			} else if !on && !negated {
				if len(def.Negated) == 0 {
					return ini, fmt.Errorf("无法还原 %s=false", key)
				}
				key = def.Negated[len(def.Negated)-1]
			}
			v = ""
		}
		ini.Models[section] = append(ini.Models[section], instance.ArgEntry{Flag: key, Value: v})
	}
	ini.Global = ini.Models["*"]
	delete(ini.Models, "*")
	return ini, nil
}

func merge(layers ...args) args {
	var out args
	for _, layer := range layers {
		for _, a := range layer {
			if !catalog.IsRepeatable(a.Flag) {
				out = slices.DeleteFunc(out, func(b instance.ArgEntry) bool {
					da, _ := catalog.Lookup(a.Flag)
					db, _ := catalog.Lookup(b.Flag)
					return a.Flag == b.Flag || da != nil && da == db
				})
			}
			out = append(out, a)
		}
	}
	return out
}

type PreviewDeps struct {
	DiscoverDeps
	Registry *framework.Registry
}

type FieldCheck struct{ Flag, Expected, Actual, Source string }
type TakeoverPreview struct {
	Config                             instance.InstanceConfig
	BinaryPath                         string
	LibPaths                           []string
	ExternalFieldChecks, ModelArgDiffs []FieldCheck
	Blockers, IgnoredDirectives        []string
	Equivalent                         bool
}

var unsupportedArgs = map[string]struct{ env, reason string }{
	"--api-prefix":                 {"LLAMA_ARG_API_PREFIX", "健康检查和冒烟请求无法使用自定义路径前缀"},
	"--ssl-key-file":               {"LLAMA_ARG_SSL_KEY_FILE", "健康检查和冒烟请求无法使用 HTTPS"},
	"--ssl-cert-file":              {"LLAMA_ARG_SSL_CERT_FILE", "健康检查和冒烟请求无法使用 HTTPS"},
	"--control-vector-layer-range": {"LLAMA_ARG_CONTROL_VECTOR_LAYER_RANGE", "无法按两个独立参数传入起止层号"},
}

func (v *TakeoverPreview) checkUnsupportedEnv(p process, unitEnv map[string]bool) {
	for _, flag := range slices.Sorted(maps.Keys(unsupportedArgs)) {
		rule := unsupportedArgs[flag]
		if p.env[rule.env] != "" || unitEnv[rule.env] || slices.ContainsFunc(v.Config.Env, func(e unitgen.EnvPair) bool {
			return e.Key == rule.env && e.Value != ""
		}) {
			v.Blockers = append(v.Blockers, "接管暂不支持 "+rule.env+"（对应 "+flag+"），"+rule.reason)
		}
	}
}

func inference(a args, dir string) args {
	var out args
	for _, x := range a {
		flag := canonicalFlag(x.Flag)
		if strings.HasPrefix(flag, "--models-") {
			continue
		}
		switch flag {
		case "--host", "--port", "--alias", "--api-key", "--api-key-file":
			continue
		case "--model", "--mmproj":
			x.Flag = flag
			x.Value = absolute(dir, x.Value)
		}
		out = append(out, x)
	}
	return out
}

func (v *TakeoverPreview) compare(want, actual args, source string) {
	group := func(a args) map[string][]string {
		m := map[string][]string{}
		for _, x := range a {
			flag := canonicalFlag(x.Flag)
			m[flag] = append(m[flag], x.Value)
		}
		return m
	}
	left, right := group(want), group(inference(actual, v.Config.WorkingDir))
	keys := maps.Clone(left)
	maps.Copy(keys, right)
	for _, k := range slices.Sorted(maps.Keys(keys)) {
		if !slices.Equal(left[k], right[k]) {
			v.ModelArgDiffs = append(v.ModelArgDiffs, FieldCheck{k, fmt.Sprintf("%q", left[k]), fmt.Sprintf("%q", right[k]), source})
		}
	}
}

func (v *TakeoverPreview) checkFile(path string, dir bool) {
	if st, err := os.Stat(path); err != nil || st.IsDir() != dir {
		v.Blockers = append(v.Blockers, "路径不可用: "+path)
	}
}

func supportedFlag(ver framework.FrameworkVersion, flag string) string {
	supported := func(name string) bool {
		_, ok := ver.Capabilities[name]
		return ok || slices.ContainsFunc(ver.UnknownFlags, func(x framework.UnknownFlag) bool { return x.Flag == name })
	}
	if supported(flag) {
		return flag
	}
	canonical := canonicalFlag(flag)
	if supported(canonical) {
		return canonical
	}
	if def, ok := catalog.Lookup(flag); ok && def.ValueType == "bool" {
		alternatives := def.Aliases
		if slices.Contains(def.Negated, flag) {
			alternatives = def.Negated
		}
		for _, alt := range alternatives {
			if supported(alt) {
				return alt
			}
		}
	}
	return ""
}

func (v *TakeoverPreview) checkFlags(ctx context.Context, reg *framework.Registry, flags args) {
	var ver framework.FrameworkVersion
	if reg != nil {
		list, err := reg.List(ctx)
		if err != nil {
			v.Blockers = append(v.Blockers, "无法查询框架版本")
			return
		}
		for _, x := range list {
			if x.BinaryPath == v.BinaryPath {
				ver = x
				break
			}
		}
	}
	if ver.ID == "" {
		r, err := framework.ProbeBinary(ctx, v.BinaryPath, v.LibPaths, framework.DefaultProbeTimeout)
		if err != nil {
			v.Blockers = append(v.Blockers, "无法探测框架参数")
			return
		}
		ver.ProbeResult = r
	} else if ver.ProbeStatus != "ready" || !equalLibPaths(ver.LibPaths, v.LibPaths) {
		v.Blockers = append(v.Blockers, "已登记框架不可用或运行库路径不同")
	}
	v.Config.FrameworkVersionID = ver.ID
	for _, a := range flags {
		if flag := supportedFlag(ver, a.Flag); flag == "" {
			v.Blockers = append(v.Blockers, "不支持参数 "+a.Flag)
		} else if flag != a.Flag {
			for i, entry := range v.Config.Args {
				if entry.Flag == a.Flag {
					v.Config.Args[i].Flag = flag
				}
			}
		}
		if def, ok := catalog.Lookup(a.Flag); ok {
			switch def.ValueType {
			case "file_path", "dir_path":
				v.checkFile(absolute(v.Config.WorkingDir, a.Value), def.ValueType == "dir_path")
			case "path_list":
				for path := range strings.SplitSeq(a.Value, ",") {
					file, _, _ := strings.Cut(path, ":")
					v.checkFile(absolute(v.Config.WorkingDir, file), false)
				}
			}
		}
	}
}

func BuildPreview(ctx context.Context, target DiscoveredService, d PreviewDeps) (TakeoverPreview, error) {
	var v TakeoverPreview
	p, ok := readProcess(d.proc(), target.PID)
	u, err := d.Manager.GetUnitProperties(ctx, target.UnitName)
	if err != nil || !ok || p.UnitName != target.UnitName || !p.independent(u) {
		return v, errors.New("原服务进程或归属已变更")
	}
	v.BinaryPath = p.BinaryPath
	v.LibPaths = p.LibPaths
	c := &v.Config
	c.Name = strings.TrimSuffix(p.UnitName, ".service")
	c.Source = "takeover"
	c.OriginalUnitName = p.UnitName
	c.WorkingDir = p.WorkingDir
	c.ListenHost = p.ListenHost
	c.ListenPort = p.ListenPort
	if _, err := CheckPortFree(d.proc(), c.ListenHost, c.ListenPort); err != nil {
		v.Blockers = append(v.Blockers, "无法核对监听地址或端口表: "+err.Error())
	}
	c.APIKeyFile = p.APIKeyFile
	c.Args = args{}
	if !target.TakeoverEligible {
		v.Blockers = append(v.Blockers, target.IneligibleReason)
	}
	c.RestartPolicy.UMask = p.umask
	policyChanged := v.auditUnit(p, append([]string{u.FragmentPath}, u.DropInPaths...))
	if p.env["LLAMA_API_KEY"] != "" || p.env["LLAMA_ARG_API_KEY"] != "" || value(p.argv, "--api-key") != "" {
		v.Blockers = append(v.Blockers, "明文 API key 不能迁移，请改用 --api-key-file")
		v.Config.Env = nil
		return v, nil
	}
	a := p.argv
	aliasArg := argument(a, "--alias")
	alias := aliasArg.Value
	if alias == "" {
		alias = p.env["LLAMA_ARG_ALIAS"]
	}
	if p.Mode == "router" {
		data, e := os.ReadFile(p.preset)
		ini, parseErr := ParseModelsINI(data)
		if e != nil || parseErr != nil || len(ini.Models) != 1 || p.modelsDir != "" {
			v.Blockers = append(v.Blockers, "无法还原单模型预设")
			return v, nil
		}
		for name, model := range ini.Models {
			alias = name
			a = merge(ini.Global, model, p.argv)
		}
	} else if value(a, "--model") == "" && p.env["LLAMA_ARG_MODEL"] != "" {
		a = append(a, instance.ArgEntry{Flag: "--model", Value: p.env["LLAMA_ARG_MODEL"]})
	}
	want := inference(a, p.WorkingDir)
	c.ModelPath = value(want, "--model")
	if c.ModelPath == "" {
		v.Blockers = append(v.Blockers, "缺少本地模型文件")
	}
	var flags args
	for _, x := range want {
		switch x.Flag {
		case "--model":
		case "--mmproj":
			c.CompanionPaths = append(c.CompanionPaths, x.Value)
		default:
			c.Args = append(c.Args, x)
		}
		if rule, blocked := unsupportedArgs[x.Flag]; blocked {
			v.Blockers = append(v.Blockers, "接管暂不支持 "+x.Flag+"，"+rule.reason)
		} else {
			flags = append(flags, x)
		}
	}
	if alias != "" {
		aliasArg.Value = alias
		c.Args = append(c.Args, aliasArg)
		flags = append(flags, aliasArg)
	}
	modelName := alias
	if modelName == "" {
		modelName = c.ModelPath
	}
	external := args{
		{Flag: "--host", Value: c.ListenHost}, {Flag: "--port", Value: strconv.Itoa(c.ListenPort)},
		{Flag: "--api-key-file", Value: c.APIKeyFile}, {Flag: "--alias", Value: modelName},
	}
	expected := []string{target.ListenHost, strconv.Itoa(target.ListenPort), target.APIKeyFile, modelName}
	if len(target.Models) == 1 {
		expected[3] = absoluteIfModel(target.Models[0], p.WorkingDir, alias)
	}
	for i, x := range external {
		v.ExternalFieldChecks = append(v.ExternalFieldChecks, FieldCheck{x.Flag, expected[i], x.Value, "主进程"})
		if expected[i] != x.Value {
			v.Blockers = append(v.Blockers, "对外字段已变更: "+x.Flag)
		}
		if x.Value != "" && x.Flag != "--alias" {
			flags = append(flags, x)
		}
	}
	if p.Mode == "router" {
		models, err := d.models(ctx, p)
		if err != nil || len(models) != 1 || models[0].ID != alias {
			v.Blockers = append(v.Blockers, "无法核对路由模型")
		} else {
			v.compare(want, parseArgs(models[0].Status.Args), "/models")
		}
		children, err := processes(d.proc())
		if err != nil {
			return v, err
		}
		for _, child := range children {
			if child.parent == p.PID {
				v.compare(want, child.argv, "子进程 "+strconv.Itoa(child.PID))
			}
		}
	}
	v.checkFile(c.WorkingDir, true)
	for _, path := range p.LibPaths {
		v.checkFile(path, true)
	}
	v.checkFlags(ctx, d.Registry, flags)
	v.Equivalent = !policyChanged && len(v.ModelArgDiffs) == 0 && len(v.Blockers) == 0
	return v, nil
}

func absoluteIfModel(path, dir, alias string) string {
	if alias == "" {
		return absolute(dir, path)
	}
	return path
}

// 兼容升级前旧框架登记记录中带尾部斜杠的绝对运行库路径，保留顺序与重复项。
func equalLibPaths(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if filepath.Clean(a[i]) != filepath.Clean(b[i]) {
			return false
		}
	}
	return true
}

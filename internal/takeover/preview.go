package takeover

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"os"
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
		arg := instance.ArgEntry{Flag: key, Value: v}
		if def != nil && def.Arity > 1 {
			arg.Value, arg.Values = "", strings.Fields(v)
		}
		ini.Models[section] = append(ini.Models[section], arg)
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

var unsupportedArgs = map[string]struct {
	env, reason string
	envOnly     bool
}{
	"--api-prefix":                 {"LLAMA_ARG_API_PREFIX", "健康检查和冒烟请求无法使用自定义路径前缀", false},
	"--ssl-key-file":               {"LLAMA_ARG_SSL_KEY_FILE", "健康检查和冒烟请求无法使用 HTTPS", false},
	"--ssl-cert-file":              {"LLAMA_ARG_SSL_CERT_FILE", "健康检查和冒烟请求无法使用 HTTPS", false},
	"--control-vector-layer-range": {"LLAMA_ARG_CONTROL_VECTOR_LAYER_RANGE", "无法按两个独立参数传入起止层号", true},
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
			if x.Value != "" || len(x.Values) == 0 {
				m[flag] = append(m[flag], strconv.Quote(x.Value))
			}
			if len(x.Values) != 0 {
				// 保留每次传参的边界，不能把两次缺值拼成一组完整层号。
				m[flag] = append(m[flag], fmt.Sprintf("%q", x.Values))
			}
		}
		return m
	}
	format := func(values []string) string { return "[" + strings.Join(values, " ") + "]" }
	left, right := group(want), group(inference(actual, v.Config.WorkingDir))
	keys := maps.Clone(left)
	maps.Copy(keys, right)
	for _, k := range slices.Sorted(maps.Keys(keys)) {
		if !slices.Equal(left[k], right[k]) {
			v.ModelArgDiffs = append(v.ModelArgDiffs, FieldCheck{k, format(left[k]), format(right[k]), source})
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

func (v *TakeoverPreview) presetArgs(ver framework.FrameworkVersion, preset, argv args) args {
	const flag = "--log-colors"
	isLogColors := func(a instance.ArgEntry) bool { return a.Flag == flag }
	i := slices.IndexFunc(preset, isLogColors)
	def, known := ver.Capabilities[flag]
	if i < 0 || !known || slices.ContainsFunc(argv, isLogColors) {
		return merge(preset, argv)
	}
	raw := preset[i].Value
	if def.ValueType == "bool" {
		on, ok := presetBool(raw)
		if !ok {
			v.Blockers = append(v.Blockers, fmt.Sprintf("目标框架版本的 --log-colors 为无值开关，无法无损还原预设值 %s", raw))
		} else if on {
			preset[i].Value = ""
		} else {
			preset = slices.Delete(preset, i, i+1)
		}
	} else if raw == "" || len(def.EnumValues) > 0 && !slices.Contains(def.EnumValues, raw) {
		v.Blockers = append(v.Blockers, "目标框架版本的 --log-colors 不支持预设值 "+raw)
	}
	return merge(preset, argv)
}

func (v *TakeoverPreview) checkFlags(ver framework.FrameworkVersion, flags args) {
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
			if def.Arity > 1 {
				if len(a.Values) != def.Arity || a.Value != "" {
					v.Blockers = append(v.Blockers, fmt.Sprintf("%s 需要 %d 个独立参数值", a.Flag, def.Arity))
					continue
				}
				var prev int
				for i, value := range a.Values {
					n, err := strconv.Atoi(value)
					if err != nil {
						v.Blockers = append(v.Blockers, a.Flag+" 需要有效整数")
						break
					}
					if def.Ordered && i > 0 && prev > n {
						v.Blockers = append(v.Blockers, a.Flag+" 的起始层号不能大于结束层号")
						break
					}
					prev = n
				}
			}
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

func (d DiscoverDeps) checkSourcePort(host string, port int, group string) error {
	if err := VerifyPortOwnedByCgroup(d.proc(), d.groups(), host, port, group); err != nil {
		return fmt.Errorf("无法核对来源服务端口归属: %w", err)
	}
	return nil
}

func takeoverVersion(ctx context.Context, registry *framework.Registry, id, path string) (framework.FrameworkVersion, error) {
	var v framework.FrameworkVersion
	if id != "" {
		var err error
		v, err = registry.Get(ctx, id)
		if err != nil {
			return v, err
		}
	} else if registry != nil {
		// 预览时未登记的程序可能在确认切换前被登记。
		list, err := registry.List(ctx)
		if err != nil {
			return v, err
		}
		for _, x := range list {
			if x.BinaryPath == path {
				v = x
				break
			}
		}
	}
	if v.ID != "" && v.Framework != framework.FrameworkLlamaCpp {
		return v, errors.New("接管只支持 llama.cpp 框架版本")
	}
	return v, nil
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
	if p.duplicateLDLibraryPath {
		v.IgnoredDirectives = append(v.IgnoredDirectives, "进程环境中有多条 LD_LIBRARY_PATH，已采用第一条，忽略其余条目")
	}
	ver, err := takeoverVersion(ctx, d.Registry, "", v.BinaryPath)
	if err != nil {
		return v, err
	}
	c := &v.Config
	c.Name = strings.TrimSuffix(p.UnitName, ".service")
	c.Source = "takeover"
	c.OriginalUnitName = p.UnitName
	c.WorkingDir = p.WorkingDir
	c.ListenHost = p.ListenHost
	c.ListenPort = p.ListenPort
	if err := d.checkSourcePort(c.ListenHost, c.ListenPort, u.ControlGroup); err != nil {
		v.Blockers = append(v.Blockers, err.Error())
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
	if ver.ID == "" {
		ver.ProbeResult, err = framework.ProbeBinary(ctx, v.BinaryPath, v.LibPaths, framework.DefaultProbeTimeout)
		if err != nil {
			v.Blockers = append(v.Blockers, "无法探测框架参数")
			return v, nil
		}
	} else if ver.ProbeStatus != "ready" || !equalLibPaths(ver.LibPaths, v.LibPaths, ver.RealPath, c.WorkingDir) {
		v.Blockers = append(v.Blockers, "已登记框架不可用或运行库路径不同")
	}
	c.FrameworkVersionID = ver.ID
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
			a = v.presetArgs(ver, merge(ini.Global, model), p.argv)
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
		if rule, blocked := unsupportedArgs[x.Flag]; blocked && !rule.envOnly {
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
	v.checkFlags(ver, flags)
	v.Equivalent = !policyChanged && len(v.ModelArgDiffs) == 0 && len(v.Blockers) == 0
	return v, nil
}

func absoluteIfModel(path, dir, alias string) string {
	if alias == "" {
		return absolute(dir, path)
	}
	return path
}

// 登记可能已展开软链或保留尾部斜杠。只在比对时解析，不改写快照中的路径和顺序。
func equalLibPaths(a, b []string, exeRealPath, workingDir string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] == b[i] {
			continue
		}
		left, ok := framework.ResolveRuntimePath(a[i], exeRealPath, workingDir)
		right, valid := framework.ResolveRuntimePath(b[i], exeRealPath, workingDir)
		if !ok || !valid || left != right {
			return false
		}
	}
	return true
}

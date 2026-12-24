package framework

import (
	"cmp"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

type strataEngine struct {
	strataPackage
	ID, Entrypoint string
	binary         string
}

func readStrataEngine(dir, id string) (strataEngine, error) {
	var e strataEngine
	data, err := os.ReadFile(filepath.Join(dir, "engine-component.json"))
	if err != nil || json.Unmarshal(data, &e) != nil || e.ID != id || e.Version == "" || e.Platform != "" && e.Platform != "linux-x86_64" ||
		(e.Entrypoint != "strata" && (id == "strata-engine" || e.Entrypoint != id)) {
		return e, fmt.Errorf("请检查 %s 的 engine-component.json，包名、版本号或程序入口缺失或不符", dir)
	}
	e.binary = filepath.Join(dir, e.Entrypoint)
	_, err = resolveExecutable(e.binary)
	return e, err
}

func installedStrataEngine(dir, id string) strataEngine {
	return strataTarget{}.installedEngine(dir, id)
}

func (t strataTarget) installedEngine(dir, id string) strataEngine {
	var best strataEngine
	entries, _ := os.ReadDir(dir)
	for _, entry := range entries {
		if !entry.IsDir() || strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		e, err := readStrataEngine(filepath.Join(dir, entry.Name()), id)
		if err != nil {
			continue
		}
		if e.Backend != "" && (t.variant != "" || len(t.archs) > 0) && !t.matches(e.strataPackage) {
			continue
		}
		if best.Version == "" || slices.Compare(versionNumbers(e.Version), versionNumbers(best.Version)) > 0 {
			best = e
		}
	}
	return best
}

// 扫描本机时只读包内文件，不运行候选程序。
func (p StrataPaths) strataLayout() (strataEngine, string, error) {
	data, err := os.ReadFile(filepath.Join(p.ControlDir, "VERSION"))
	control := strings.TrimSpace(string(data))
	if err != nil || control == "" {
		return strataEngine{}, "", errors.New("缺少 Strata 控制包版本号，请检查 control/VERSION")
	}
	for _, path := range []string{p.SetupScript, p.ServerScript, p.Python} {
		if st, err := os.Stat(path); err != nil || !st.Mode().IsRegular() || path == p.Python && st.Mode().Perm()&0111 == 0 {
			return strataEngine{}, "", fmt.Errorf("Strata 控制包不完整，请检查 %s 及其权限", path)
		}
	}
	e := installedStrataEngine(p.MainEngineDir(), "strata-engine")
	if e.binary == "" {
		return e, "", errors.New("找不到 Strata 主引擎包，请检查 components/engine/<包名>/ 下的 engine-component.json 和可执行程序 strata")
	}
	return e, control, nil
}

var strataFlag = regexp.MustCompile(`--[a-zA-Z][a-zA-Z0-9_-]*`)
var strataIgnored = regexp.MustCompile(`ignoring (--[\w-]+)[^\n]*\(not an option of this engine\)`)
var strataVersion = regexp.MustCompile(`\b\d+(?:\.\d+)+\b`)

func strataCommand(ctx context.Context, exe string, args ...string) (string, error) {
	out, err := RunIsolatedTool(ctx, IsolatedRunOptions{BinaryPath: exe, LibPaths: []string{filepath.Dir(exe)}}, args...)
	return out.Stdout + "\n" + out.Stderr, err
}

func (v *FrameworkVersion) addStrataHelp(c *ParamCatalog, layer string, flags []string) {
	unknown := map[string]bool{}
	for _, u := range v.UnknownFlags {
		unknown[u.Flag] = true
	}
	for _, flag := range flags {
		def, ok := c.Lookup(flag)
		if !ok {
			if !unknown[flag] {
				v.UnknownFlags = append(v.UnknownFlags, UnknownFlag{Flag: flag, Description: "来自 Strata 帮助的未收录参数"})
				unknown[flag] = true
			}
			continue
		}
		if layer == LayerServer && def.Layer == LayerServer {
			v.Capabilities[flag] = *def
		}
	}
	slices.SortFunc(v.UnknownFlags, func(a, b UnknownFlag) int { return strings.Compare(a.Flag, b.Flag) })
}

func (v *FrameworkVersion) probeStrataEngine(ctx context.Context, c *ParamCatalog, e strataEngine) error {
	out, err := strataCommand(ctx, e.binary, "--help")
	var exit *exec.ExitError
	// 部分独立引擎没有帮助命令，不能把报错里的 --help 当成新参数。
	if e.ID != "strata-engine" && errors.As(err, &exit) && (strings.Contains(out, "unknown arg --help") || strings.Contains(out, "unknown option --help") || strings.Contains(out, "ncx: no command")) {
		out, err = "", nil
	}
	if err != nil {
		return fmt.Errorf("无法读取 %s 的参数，请检查引擎包：%w", e.ID, err)
	}
	flags := strataEngineFlags(out, strataComponents[e.ID].Engine)
	v.addStrataHelp(c, LayerEngine, flags)
	v.Components[e.ID] = e.Version
	return nil
}

func strataEngineFlags(out, engine string) []string {
	// 独立引擎把多个参数列在用法示例中，主引擎和 q4_lite 则分栏列出参数和说明。
	if engine != StrataEngineMain {
		return strataFlag.FindAllString(out, -1)
	}
	var flags []string
	for line := range strings.SplitSeq(out, "\n") {
		text := strings.TrimLeft(line, " \t")
		if len(line)-len(text) > 2 || !strings.HasPrefix(text, "--") {
			continue
		}
		if gap := helpColumnGap.FindStringIndex(text); gap != nil {
			text = text[:gap[0]]
		}
		flags = append(flags, strataFlag.FindAllString(text, -1)...)
	}
	return flags
}

func (v *FrameworkVersion) probeQwen36(ctx context.Context) {
	file, err := os.CreateTemp("", "strata-*.gguf")
	if err != nil {
		return
	}
	defer os.Remove(file.Name())
	le := binary.LittleEndian
	data := le.AppendUint32([]byte("GGUF"), 3)
	data = le.AppendUint64(le.AppendUint64(data, 0), 1)
	putString := func(s string) { data = append(le.AppendUint64(data, uint64(len(s))), s...) }
	putString("general.architecture")
	data = le.AppendUint32(data, 8) // GGUF 字符串类型。
	putString("qwen35moe")
	_, err = file.Write(append(data, make([]byte, 64)...))
	if closeErr := file.Close(); err != nil || closeErr != nil {
		return
	}
	args := []string{"--serve", "--native", file.Name()}
	candidates := map[string]bool{}
	for _, flag := range slices.Sorted(maps.Keys(v.Capabilities)) {
		def := v.Capabilities[flag]
		if def.Layer != LayerEngine || def.Protected || !strings.HasPrefix(flag, "--") {
			continue
		}
		candidates[flag] = true
		if flag == "--serve" || flag == "--native" {
			continue
		}
		args = append(args, flag)
		if def.ValueType == "bool" || slices.Contains(def.Negated, flag) {
			continue
		}
		value := "1"
		switch {
		case len(def.EnumValues) != 0:
			value = def.EnumValues[0]
		case def.ValueType == "path":
			value = file.Name()
		case (def.ValueType == "int" || def.ValueType == "float") && def.Min != nil:
			value = strconv.FormatFloat(max(1, *def.Min), 'f', -1, 64)
		}
		for range max(1, def.Arity) {
			args = append(args, value)
		}
	}
	out, err := strataCommand(ctx, v.BinaryPath, args...)
	// 缺少层数说明引擎已经读完全部参数。提前退出时保留目录声明，不能把没读到的参数算作支持。
	if !strings.Contains(out, "missing qwen35moe.") || ctx.Err() != nil || errors.Is(err, context.DeadlineExceeded) {
		return
	}
	for _, m := range strataIgnored.FindAllStringSubmatch(out, -1) {
		if candidates[m[1]] {
			candidates[m[1]] = false
		}
	}
	for flag, supported := range candidates {
		def := v.Capabilities[flag]
		if def.SupportsEngine(StrataEngineQwen35MoE) == supported {
			continue
		}
		switch {
		case supported:
			def.Engines = append(slices.Clone(def.Engines), StrataEngineQwen35MoE)
		case len(def.Engines) == 0:
			def.Engines = []string{StrataEngineMain, StrataEngineGlimmer, StrataEngineHy4, StrataEngineHy4GGUF,
				StrataEngineInkling, StrataEngineLing, StrataEngineNemoChonk, StrataEngineDeepSeek}
		default:
			i := slices.Index(def.Engines, StrataEngineQwen35MoE)
			def.Engines = slices.Delete(slices.Clone(def.Engines), i, i+1)
			// 空列表表示所有引擎，不能用它表示唯一支持的引擎也不认识该参数。
			if len(def.Engines) == 0 {
				delete(v.Capabilities, flag)
				continue
			}
		}
		v.Capabilities[flag] = def
	}
}

func strataReleaseTag(root string) string {
	// 控制包和主引擎包都只记组件版本号，手工登记从版本目录名读取 Release 号。
	suffix, ok := strings.CutPrefix(filepath.Base(root), "strata-")
	tag, _, _ := strings.Cut(suffix, "-")
	if ok && strataTag.MatchString(tag) {
		return "v" + strings.TrimPrefix(tag, "v")
	}
	return ""
}

func strataDisplayVersion(tag, engine string) string {
	return cmp.Or(strings.TrimPrefix(tag, "v"), engine)
}

func (v *FrameworkVersion) probeStrata(ctx context.Context, c *ParamCatalog) error {
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	p := v.StrataPaths()
	main, control, err := p.strataLayout()
	if err != nil {
		return err
	}
	v.BinaryPath = main.binary
	out, err := strataCommand(ctx, v.BinaryPath, "--version")
	if err != nil {
		return fmt.Errorf("无法读取 Strata 主引擎版本，请检查引擎包：%w", err)
	}
	if strataVersion.FindString(out) != main.Version {
		return errors.New("Strata 主引擎版本与 engine-component.json 不一致，请检查主引擎包")
	}
	tag, _ := v.Source["release"].(string)
	if tag == "" {
		tag = strataReleaseTag(v.InstallRoot)
		v.setSource("release", tag)
	}
	v.ProbeResult = ProbeResult{Version: strataDisplayVersion(tag, main.Version), Capabilities: map[string]ParamDef{}, UnknownFlags: []UnknownFlag{}}
	v.Components = map[string]string{"strata-control": control}
	// 引擎的帮助不完整，只有服务脚本的参数需要与帮助取交集。
	for flag, def := range c.byFlag {
		if def.Layer == LayerEngine || def.Layer == LayerConfig || def.Layer == LayerEnv {
			v.Capabilities[flag] = *def
		}
	}
	if err := v.probeStrataEngine(ctx, c, main); err != nil {
		return err
	}
	v.probeQwen36(ctx)
	out, err = strataCommand(ctx, p.Python, "-B", p.ServerScript, "--help")
	if err != nil {
		return fmt.Errorf("无法读取 Strata 服务脚本参数，请检查控制包：%w", err)
	}
	entries := argparseHelp(out, &ParamCatalog{})
	if len(entries) == 0 {
		return errors.New("服务脚本帮助里没有参数，请检查 Strata 控制包")
	}
	v.addStrataHelp(c, LayerServer, slices.Sorted(maps.Keys(entries)))
	for _, shape := range StrataShapes() {
		e := installedStrataEngine(p.ShapeEngineDir(shape), strataComponentID(shape))
		if e.binary != "" {
			if err := v.probeStrataEngine(ctx, c, e); err != nil {
				return err
			}
		}
	}
	v.countKnown()
	return nil
}

func strataComponentID(shape string) string {
	for id, c := range strataComponents {
		if c.Shape == shape {
			return id
		}
	}
	return ""
}

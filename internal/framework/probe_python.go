package framework

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const metadataScript = `import importlib.metadata, json, sys
versions = {}
for name in sys.argv[1:]:
    try:
        versions[name] = importlib.metadata.version(name)
    except importlib.metadata.PackageNotFoundError:
        pass
print(json.dumps(versions))`

func venvPackages(ctx context.Context, root string, names ...string) (map[string]string, error) {
	short, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	out, err := runProbe(short, filepath.Join(root, "bin/python"), nil, append([]string{"-I", "-c", metadataScript}, names...)...)
	var packages map[string]string
	if err == nil && json.Unmarshal([]byte(out), &packages) == nil {
		return packages, nil
	}
	if short.Err() != nil || errors.Is(err, errProbeLimit) {
		return nil, err
	}
	// Python 未能读取版本号时，直接读安装包的元数据。
	files, err := fs.Glob(os.DirFS(root), "lib/python*/site-packages/*.dist-info/METADATA")
	if err != nil {
		return nil, err
	}
	packages = make(map[string]string)
	for _, file := range files {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		name, version, err := readMetadata(filepath.Join(root, file))
		if err != nil {
			return nil, err
		}
		packages[name] = version
	}
	return packages, nil
}

func (a Adapter) venvBinary(root string) (string, error) {
	entry := a.ID
	if a.ID == FrameworkKTransformers {
		entry = FrameworkSGLang
	}
	for _, name := range []string{entry, "python"} {
		bin := filepath.Join(root, "bin", name)
		if st, err := os.Stat(bin); err == nil && st.Mode().IsRegular() && st.Mode().Perm()&0111 != 0 {
			return bin, nil
		}
	}
	return "", fmt.Errorf("%s 虚拟环境找不到可执行的 bin/python 或 bin/%s", a.Name, entry)
}

func (a Adapter) probeVenv(ctx context.Context, root string, v *FrameworkVersion) error {
	budget := map[string]time.Duration{FrameworkSGLang: 60 * time.Second, FrameworkKTransformers: 90 * time.Second, FrameworkVLLM: 120 * time.Second}
	ctx, cancel := context.WithTimeout(ctx, budget[a.ID])
	defer cancel()
	if st, err := os.Stat(filepath.Join(root, "pyvenv.cfg")); err != nil || !st.Mode().IsRegular() {
		return fmt.Errorf("%s 虚拟环境缺少 pyvenv.cfg", a.Name)
	}
	python := filepath.Join(root, "bin/python")
	if st, err := os.Stat(python); err != nil || !st.Mode().IsRegular() || st.Mode().Perm()&0111 == 0 {
		return fmt.Errorf("%s 虚拟环境找不到可执行的 bin/python", a.Name)
	}
	var err error
	v.BinaryPath, err = a.venvBinary(root)
	if err != nil {
		return err
	}
	pkg := a.ID
	if a.ID == FrameworkKTransformers {
		pkg = "sglang-kt"
	}
	names := []string{pkg}
	if a.ID == FrameworkKTransformers {
		names = append(names, "kt-kernel", "sglang")
	}
	packages, err := venvPackages(ctx, root, names...)
	if err != nil {
		return err
	}
	required := []string{pkg}
	if a.ID == FrameworkKTransformers {
		if _, mixed := packages["sglang"]; mixed && packages[pkg] != "" {
			return fmt.Errorf("KTransformers 虚拟环境不能同时安装普通 sglang 与 sglang-kt，请使用独立的虚拟环境")
		}
		required = append(required, "kt-kernel")
	}
	v.Components = make(map[string]string)
	var missing []string
	for _, name := range required {
		if packages[name] == "" {
			missing = append(missing, name)
		}
		v.Components[name] = packages[name]
	}
	if len(missing) > 0 {
		return fmt.Errorf("%s 虚拟环境缺少必需包：%s", a.Name, strings.Join(missing, "、"))
	}

	mode := "script"
	var help string
	if a.ID == FrameworkKTransformers {
		// KTransformers 自带的 sglang serve 会加载图像生成部分，缺可选依赖就退出。
		mode = "module"
	} else {
		script, helpFlag := filepath.Join(root, "bin", a.ID), "--help"
		if a.ID == FrameworkVLLM {
			helpFlag = "--help=all"
		}
		// 与生产实例使用同一解释器，不能依赖入口脚本首行指定的路径。
		help, err = runProbe(ctx, python, nil, script, "serve", helpFlag)
		if err != nil && a.ID == FrameworkSGLang && ctx.Err() == nil && !errors.Is(err, errProbeLimit) {
			if _, statErr := os.Stat(script); os.IsNotExist(statErr) || missingServe.MatchString(err.Error()) {
				mode = "module"
			}
		}
	}
	if mode == "module" {
		help, err = runProbe(ctx, python, nil, "-I", "-m", "sglang.launch_server", "--help")
	}
	if err != nil {
		var exit *exec.ExitError
		if !errors.As(err, &exit) {
			return err
		}
		var detail string
		if text := strings.TrimSpace(help); text != "" {
			last := strings.TrimSpace(text[strings.LastIndexByte(text, '\n')+1:])
			detail = fmt.Sprintf("，%.600s", last)
		}
		return fmt.Errorf("%s 没能列出启动参数：%w%s", a.Name, exit, detail)
	}
	catalog, err := LoadParamCatalog(a.ID)
	if err != nil {
		return err
	}
	entries := argparseHelp(help, catalog)
	if len(entries) == 0 {
		return fmt.Errorf("未从 %s 帮助中读到参数", a.Name)
	}
	if a.ID == FrameworkKTransformers {
		if _, ok := entries["--kt-method"]; !ok {
			return fmt.Errorf("KTransformers 帮助缺少 --kt-method")
		}
		if _, ok := entries["--kt-weight-path"]; !ok {
			return fmt.Errorf("KTransformers 帮助缺少 --kt-weight-path")
		}
	}
	v.ProbeResult = mergeHelp(packages[pkg], catalog, entries)
	v.setSource("launch_mode", mode)
	return nil
}

var missingServe = regexp.MustCompile(`(?i)\b(?:invalid choice:|unrecognized arguments:|(?:no such|unknown|unrecognized|invalid|unsupported) (?:sub)?command:?)\s*['"]?serve\b`)
var argparseAlias = regexp.MustCompile(`,\s+(-{1,2}[A-Za-z])`)

func argparseHelp(help string, catalog *ParamCatalog) map[string]helpEntry {
	entries := map[string]helpEntry{}
	var flags, parts, choices []string
	var takesValue bool
	const indent = "  "
	finish := func() {
		desc := strings.Join(strings.Fields(strings.Join(parts, " ")), " ")
		var known *ParamDef
		for _, flag := range flags {
			if def, ok := catalog.Lookup(flag); ok {
				known = def
				break
			}
		}
		for _, flag := range flags {
			if known != nil {
				catalog.byFlag[flag] = known
			}
			entries[flag] = helpEntry{desc, takesValue, choices}
		}
		flags, parts, choices = nil, nil, nil
	}
	for line := range strings.SplitSeq(help, "\n") {
		text := strings.TrimLeft(line, " \t")
		// 数值写法可能跟在参数说明的下一段。
		if strings.TrimSpace(text) == "" {
			continue
		}
		depth := len(line) - len(text)
		if len(flags) > 0 && depth > len(indent) {
			parts = append(parts, text)
			continue
		}
		finish()
		if !strings.HasPrefix(line, indent+"-") || flagPattern.FindStringIndex(text) == nil {
			continue
		}
		heading := text
		if gap := helpColumnGap.FindStringIndex(text); gap != nil {
			heading = text[:gap[0]]
			parts = append(parts, text[gap[1]:])
		}
		takesValue = false
		for item := range strings.SplitSeq(argparseAlias.ReplaceAllString(heading, "\n$1"), "\n") {
			if name := flagPattern.FindString(item); name != "" && strings.HasPrefix(item, name) {
				flags = append(flags, name)
				takesValue = takesValue || len(item) > len(name)
				if len(choices) == 0 {
					hint := item[len(name):]
					// 花括号后还有文字时，列出的值并不完整。
					if _, tail, found := strings.Cut(hint, "}"); !found || strings.TrimSpace(tail) == "" {
						choices = helpChoices(hint)
					}
				}
			}
		}
	}
	finish()
	return entries
}

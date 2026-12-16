package framework

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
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
	// 有些环境只提供入口脚本，直接读安装包的元数据。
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

func (a Adapter) probeVenv(ctx context.Context, root string, v *FrameworkVersion) error {
	budget := map[string]time.Duration{FrameworkSGLang: 60 * time.Second, FrameworkKTransformers: 90 * time.Second, FrameworkVLLM: 120 * time.Second}
	ctx, cancel := context.WithTimeout(ctx, budget[a.ID])
	defer cancel()
	if st, err := os.Stat(filepath.Join(root, "pyvenv.cfg")); err != nil || !st.Mode().IsRegular() {
		return fmt.Errorf("%s 虚拟环境缺少 pyvenv.cfg", a.Name)
	}
	entry, pkg := a.ID, a.ID
	if a.ID == FrameworkKTransformers {
		entry, pkg = "sglang", "sglang-kt"
	}
	v.BinaryPath = ""
	for _, name := range []string{entry, "python"} {
		bin := filepath.Join(root, "bin", name)
		if st, err := os.Stat(bin); err == nil && st.Mode().IsRegular() && st.Mode().Perm()&0111 != 0 {
			v.BinaryPath = bin
			break
		}
	}
	if v.BinaryPath == "" {
		return fmt.Errorf("%s 虚拟环境找不到可执行的 bin/python 或 bin/%s", a.Name, entry)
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

	var help string
	if a.ID == FrameworkVLLM {
		help, err = runProbe(ctx, filepath.Join(root, "bin/vllm"), nil, "serve", "--help=all")
	} else {
		help, err = runProbe(ctx, filepath.Join(root, "bin/sglang"), nil, "serve", "--help")
		if err != nil && ctx.Err() == nil && !errors.Is(err, errProbeLimit) {
			help, err = runProbe(ctx, filepath.Join(root, "bin/python"), nil, "-I", "-m", "sglang.launch_server", "--help")
		}
	}
	if err != nil {
		return err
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
	return nil
}

var argparseAlias = regexp.MustCompile(`,\s+(-{1,2}[A-Za-z])`)

func argparseHelp(help string, catalog *ParamCatalog) map[string]helpEntry {
	entries := map[string]helpEntry{}
	var flags, parts []string
	var takesValue bool
	indent := -1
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
			entries[flag] = helpEntry{desc, takesValue}
		}
		flags, parts = nil, nil
	}
	for line := range strings.SplitSeq(help, "\n") {
		text := strings.TrimLeft(line, " \t")
		depth := len(line) - len(text)
		if len(flags) > 0 && depth > indent && text != "" {
			parts = append(parts, text)
			continue
		}
		finish()
		if flagPattern.FindStringIndex(text) == nil || !strings.HasPrefix(text, "-") {
			continue
		}
		indent = depth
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
			}
		}
	}
	finish()
	return entries
}

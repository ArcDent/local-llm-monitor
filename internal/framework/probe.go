package framework

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"syscall"
	"time"
)

const DefaultProbeTimeout = 10 * time.Second

// 修改帮助条目提取规则时递增，已登记的框架版本会在下次刷新时重探测。
const helpParserVersion = "6"
const versionParserVersion = "2"

type UnknownFlag struct {
	Flag           string `json:"flag"`
	TakesValue     bool   `json:"takes_value,omitempty"`
	RemoteEditable bool   `json:"remote_editable"`
	Description    string `json:"description"`
}

// Capabilities is keyed by the exact flag spellings advertised by --help.
type ProbeResult struct {
	Version        string              `json:"version"`
	Capabilities   map[string]ParamDef `json:"capabilities"`
	KnownCount     int                 `json:"known_count"`
	UnknownFlags   []UnknownFlag       `json:"unknown_flags"`
	RemovedEnvVars map[string]string   `json:"removed_env_vars,omitempty"`
}

func (p ProbeResult) CheckRemovedEnv(name string) error {
	if flag, ok := p.RemovedEnvVars[name]; ok {
		return fmt.Errorf("实例环境变量 %s 对应新版本已移除的参数 %s，请删除该环境变量后重试", name, flag)
	}
	return nil
}

func (p *ProbeResult) countKnown() {
	names := make(map[string]bool)
	for _, def := range p.Capabilities {
		names[def.Canonical] = true
	}
	p.KnownCount = len(names)
}

func ProbeBinary(ctx context.Context, binaryPath string, libPaths []string, timeout time.Duration) (ProbeResult, error) {
	catalog, err := LoadParamCatalog("llama.cpp")
	if err != nil {
		return ProbeResult{}, err
	}
	return probeBinary(ctx, binaryPath, libPaths, timeout, catalog)
}

var buildPattern = regexp.MustCompile(`(?im)^\s*version:\s*[^(\r\n]*\(\s*build\s+(\d+)\b`)
var versionPattern = regexp.MustCompile(`(?im)^\s*(?:version:\s*|llama\.cpp\s+)(b?\d+)(?:\s|$|\()`)
var flagPattern = regexp.MustCompile(`--?[A-Za-z][A-Za-z0-9_.-]*`)
var flagHeadingPattern = regexp.MustCompile(`^--?[A-Za-z][A-Za-z0-9_.-]*(?:[ \t]*,[ \t]*--?[A-Za-z][A-Za-z0-9_.-]*)*`)

func probeBinary(ctx context.Context, binaryPath string, libPaths []string, timeout time.Duration, catalog *ParamCatalog) (ProbeResult, error) {
	if timeout <= 0 {
		timeout = DefaultProbeTimeout
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	versionOutput, err := runProbe(ctx, binaryPath, libPaths, "--version")
	if err != nil {
		return ProbeResult{}, err
	}
	var version string
	for line := range strings.SplitSeq(versionOutput, "\n") {
		match := buildPattern.FindStringSubmatch(line)
		if match == nil {
			match = versionPattern.FindStringSubmatch(line)
		}
		if match == nil {
			continue
		}
		build := "b" + strings.TrimPrefix(strings.ToLower(match[1]), "b")
		if version != "" && version != build {
			return ProbeResult{}, fmt.Errorf("%s 的构建号冲突：%s 和 %s", binaryPath, version, build)
		}
		version = build
	}
	if version == "" {
		return ProbeResult{}, fmt.Errorf("无法从 %s 的 --version 输出读取构建号", binaryPath)
	}
	help, err := runProbe(ctx, binaryPath, libPaths, "--help")
	if err != nil {
		return ProbeResult{}, err
	}
	entries, removed := helpFlagDescriptions(help)
	result := mergeHelp(version, catalog, entries)
	result.RemovedEnvVars = removed
	return result, nil
}

func mergeHelp(version string, catalog *ParamCatalog, entries map[string]helpEntry) ProbeResult {
	result := ProbeResult{Version: version, Capabilities: map[string]ParamDef{}, UnknownFlags: []UnknownFlag{}}
	for flag, entry := range entries {
		if def, ok := catalog.Lookup(flag); ok {
			capability := *def
			if (def.Canonical == "--log-colors" || def.Canonical == "--flash-attn") && !entry.takesValue {
				capability.ValueType, capability.EnumValues, capability.Arity = "bool", nil, 0
			}
			result.Capabilities[flag] = capability
		} else {
			result.UnknownFlags = append(result.UnknownFlags, UnknownFlag{Flag: flag, TakesValue: entry.takesValue, Description: entry.description})
		}
	}
	result.countKnown()
	sort.Slice(result.UnknownFlags, func(i, j int) bool { return result.UnknownFlags[i].Flag < result.UnknownFlags[j].Flag })
	return result
}

var helpColumnGap = regexp.MustCompile(`[ \t]{2,}|\t`)
var helpEnv = regexp.MustCompile(`\benv:\s*(LLAMA_ARG_[A-Z0-9_]+)\b`)
var removedHelp = regexp.MustCompile(`^REMOVED\b|(?i)^(?:\[removed\]|\(removed\)|deprecated and removed\b|removed(?:$|[.:;]))|\b(?:argument|flag|option|parameter) (?:(?:is|was|has been) )?removed\b|\bremoved[,:;.]? use --[\w.-]+ instead\b`)

type helpEntry struct {
	description string
	takesValue  bool
}

func helpFlagDescriptions(help string) (map[string]helpEntry, map[string]string) {
	descriptions := map[string]helpEntry{}
	var removed map[string]string
	var flags, parts []string
	var takesValue bool
	headingIndent := -1
	finish := func() {
		description := strings.Join(strings.Fields(strings.Join(parts, " ")), " ")
		// 有些版本仍列出旧拼写，但传入这些参数会直接退出。
		if len(flags) > 0 && removedHelp.MatchString(description) {
			for _, match := range helpEnv.FindAllStringSubmatch(description, -1) {
				if removed == nil {
					removed = map[string]string{}
				}
				name := match[1]
				flag := "--" + strings.ReplaceAll(strings.ToLower(strings.TrimPrefix(name, "LLAMA_ARG_")), "_", "-")
				if !slices.Contains(flags, flag) {
					flag = flags[0]
				}
				removed[name] = flag
			}
			flags, parts = nil, nil
			return
		}
		if description == "" {
			description = "来自程序帮助的未收录参数"
		}
		if runes := []rune(description); len(runes) > 280 {
			description = string(runes[:279]) + "…"
		}
		for _, flag := range flags {
			descriptions[flag] = helpEntry{description, takesValue}
		}
		flags, parts = nil, nil
	}
	for _, line := range strings.Split(help, "\n") {
		left := strings.TrimLeft(line, " \t")
		text := strings.TrimSpace(left)
		indent := len(line) - len(left)
		if text == "" {
			finish()
			continue
		}
		heading := flagHeadingPattern.FindString(left)
		if strings.HasPrefix(text, "-----") || heading == "" && strings.HasSuffix(text, ":") && (headingIndent < 0 || indent <= headingIndent) {
			finish()
			headingIndent = -1
			continue
		}
		if heading != "" && (headingIndent < 0 || indent <= headingIndent) {
			finish()
			flags = flagPattern.FindAllString(heading, -1)
			headingIndent = indent
			// 参数提示与说明分栏；长标题的说明会从下一行开始。
			rest := left[len(heading):]
			if gap := helpColumnGap.FindStringIndex(rest); gap != nil {
				parts = append(parts, rest[gap[1]:])
				rest = rest[:gap[0]]
			}
			takesValue = strings.TrimSpace(rest) != ""
		} else if len(flags) > 0 && indent > headingIndent {
			parts = append(parts, text)
		} else {
			finish()
		}
	}
	finish()
	return descriptions, removed
}

var errProbeLimit = errors.New("探测输出超过 4 MiB")

type probeOutput struct {
	buf      bytes.Buffer
	cancel   context.CancelFunc
	overflow bool
}

func (o *probeOutput) Write(data []byte) (int, error) {
	if o.buf.Len()+len(data) > 4<<20 {
		o.overflow = true
		o.cancel()
		return 0, errProbeLimit
	}
	return o.buf.Write(data)
}

func runProbe(ctx context.Context, binaryPath string, libPaths []string, args ...string) (string, error) {
	dir, err := os.MkdirTemp("", "llm-probe-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(dir)
	dir, err = filepath.EvalSymlinks(dir)
	if err != nil {
		return "", err
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd := exec.Command(binaryPath, args...)
	cmd.Dir = dir
	cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + dir, "TMPDIR=" + dir, "LC_ALL=C", "PYTHONUTF8=1"}
	if len(libPaths) > 0 {
		paths := strings.Join(libPaths, string(os.PathListSeparator))
		if existing := os.Getenv("LD_LIBRARY_PATH"); existing != "" {
			paths += string(os.PathListSeparator) + existing
		}
		cmd.Env = append(cmd.Env, "LD_LIBRARY_PATH="+paths)
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	out := &probeOutput{cancel: cancel}
	cmd.Stdout, cmd.Stderr = out, out
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if err := cmd.Start(); err != nil {
		return "", err
	}
	// 父进程先退出时，子进程仍可能持有输出管道。
	stop := context.AfterFunc(ctx, func() { _ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) })
	err = cmd.Wait()
	stop()
	if out.overflow {
		return "", errProbeLimit
	}
	if ctx.Err() != nil {
		return "", fmt.Errorf("探测 %s 超时或已取消: %w", binaryPath, ctx.Err())
	}
	if err != nil {
		summary := strings.TrimSpace(out.buf.String())
		if len(summary) > 2048 {
			summary = summary[:2048] + "…"
		}
		return "", fmt.Errorf("运行 %s %s 失败: %w；%s；可配置运行库路径（LD_LIBRARY_PATH）后重试", binaryPath, args[0], err, summary)
	}
	return out.buf.String(), nil
}

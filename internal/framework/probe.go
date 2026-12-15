package framework

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strings"
	"syscall"
	"time"
)

const DefaultProbeTimeout = 10 * time.Second

// 修改帮助条目提取规则时递增，已登记的框架版本会在下次刷新时重探测。
const helpParserVersion = "5"

type UnknownFlag struct {
	Flag           string `json:"flag"`
	RemoteEditable bool   `json:"remote_editable"`
	Description    string `json:"description"`
}

// Capabilities is keyed by the exact flag spellings advertised by --help.
type ProbeResult struct {
	Version      string              `json:"version"`
	Capabilities map[string]ParamDef `json:"capabilities"`
	UnknownFlags []UnknownFlag       `json:"unknown_flags"`
}

func ProbeBinary(ctx context.Context, binaryPath string, libPaths []string, timeout time.Duration) (ProbeResult, error) {
	catalog, err := LoadParamCatalog("llama.cpp")
	if err != nil {
		return ProbeResult{}, err
	}
	return probeBinary(ctx, binaryPath, libPaths, timeout, catalog)
}

var versionPattern = regexp.MustCompile(`(?im)(?:\bversion:\s*|\bllama\.cpp\s+)(b?\d+)\b`)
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
	match := versionPattern.FindStringSubmatch(versionOutput)
	if len(match) == 0 {
		return ProbeResult{}, fmt.Errorf("无法从 %s 的 --version 输出读取版本号", binaryPath)
	}
	version := "b" + strings.TrimPrefix(match[1], "b")
	help, err := runProbe(ctx, binaryPath, libPaths, "--help")
	if err != nil {
		return ProbeResult{}, err
	}
	result := ProbeResult{Version: version, Capabilities: map[string]ParamDef{}, UnknownFlags: []UnknownFlag{}}
	for flag, entry := range helpFlagDescriptions(help) {
		if def, ok := catalog.Lookup(flag); ok {
			capability := *def
			if (def.Canonical == "--log-colors" || def.Canonical == "--flash-attn") && !entry.takesValue {
				capability.ValueType, capability.EnumValues = "bool", nil
			}
			result.Capabilities[flag] = capability
		} else {
			result.UnknownFlags = append(result.UnknownFlags, UnknownFlag{Flag: flag, Description: entry.description})
		}
	}
	sort.Slice(result.UnknownFlags, func(i, j int) bool { return result.UnknownFlags[i].Flag < result.UnknownFlags[j].Flag })
	return result, nil
}

var helpColumnGap = regexp.MustCompile(`[ \t]{2,}|\t`)
var removedHelp = regexp.MustCompile(`^REMOVED\b|(?i)^(?:\[removed\]|\(removed\)|deprecated and removed\b|removed(?:$|[.:;]))|\b(?:argument|flag|option|parameter) (?:(?:is|was|has been) )?removed\b|\bremoved[,:;.]? use --[\w.-]+ instead\b`)

type helpEntry struct {
	description string
	takesValue  bool
}

func helpFlagDescriptions(help string) map[string]helpEntry {
	descriptions := map[string]helpEntry{}
	var flags, parts []string
	var takesValue bool
	headingIndent := -1
	finish := func() {
		description := strings.Join(strings.Fields(strings.Join(parts, " ")), " ")
		// 有些版本仍列出旧拼写，但传入这些参数会直接退出。
		if removedHelp.MatchString(description) {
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
	return descriptions
}

func runProbe(ctx context.Context, binaryPath string, libPaths []string, flag string) (string, error) {
	cmd := exec.CommandContext(ctx, binaryPath, flag)
	cmd.Env = os.Environ()
	if len(libPaths) > 0 {
		paths := strings.Join(libPaths, string(os.PathListSeparator))
		if existing := os.Getenv("LD_LIBRARY_PATH"); existing != "" {
			paths += string(os.PathListSeparator) + existing
		}
		cmd.Env = append(cmd.Env, "LD_LIBRARY_PATH="+paths)
	}
	// Kill the process group so a shell's sleeping children cannot keep probe pipes open.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return "", fmt.Errorf("探测 %s %s 超时或已取消: %w", binaryPath, flag, ctx.Err())
		}
		summary := strings.TrimSpace(stderr.String())
		if len(summary) > 2048 {
			summary = summary[:2048] + "…"
		}
		return "", fmt.Errorf("运行 %s %s 失败: %w；%s；可配置运行库路径（LD_LIBRARY_PATH）后重试", binaryPath, flag, err, summary)
	}
	return stdout.String() + "\n" + stderr.String(), nil
}

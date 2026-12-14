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
var flagPattern = regexp.MustCompile(`--?[A-Za-z][A-Za-z0-9_-]*`)
var flagHeadingPattern = regexp.MustCompile(`^--?[A-Za-z][A-Za-z0-9_-]*(?:[ \t]*,[ \t]*--?[A-Za-z][A-Za-z0-9_-]*)*`)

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
	flags := make(map[string]bool)
	for _, line := range strings.Split(help, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, "-") {
			continue
		}
		heading := flagHeadingPattern.FindString(line)
		for _, flag := range flagPattern.FindAllString(heading, -1) {
			flags[flag] = true
		}
	}
	result := ProbeResult{Version: version, Capabilities: map[string]ParamDef{}, UnknownFlags: []UnknownFlag{}}
	for flag := range flags {
		if def, ok := catalog.Lookup(flag); ok {
			result.Capabilities[flag] = *def
		} else {
			result.UnknownFlags = append(result.UnknownFlags, UnknownFlag{Flag: flag, Description: "工具不了解此参数的含义，禁止远程修改"})
		}
	}
	sort.Slice(result.UnknownFlags, func(i, j int) bool { return result.UnknownFlags[i].Flag < result.UnknownFlags[j].Flag })
	return result, nil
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

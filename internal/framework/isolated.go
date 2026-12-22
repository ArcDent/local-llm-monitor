package framework

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

type IsolatedRunOptions struct {
	BinaryPath string
	LibPaths   []string
	ExtraEnv   []string // 仅传入工具需要的安全环境变量，如 CUDA_VISIBLE_DEVICES=0。
	Timeout    time.Duration
	MaxOutput  int // 每路输出的字节上限，默认 4 MiB。
}

type IsolatedRunResult struct {
	Stdout string
	Stderr string
}

func isolatedCommand(dir, binaryPath string, args ...string) (*exec.Cmd, error) {
	dir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return nil, err
	}
	cmd := exec.Command(binaryPath, args...)
	cmd.Dir = dir
	cmd.Env = []string{"PATH=/usr/bin:/bin", "HOME=" + dir, "TMPDIR=" + dir, "LC_ALL=C", "PYTHONUTF8=1"}
	return cmd, nil
}

var toolEnvKey = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

func validToolEnv(entry string) bool {
	key, _, ok := strings.Cut(entry, "=")
	if !ok || !toolEnvKey.MatchString(key) {
		return false
	}
	switch key {
	case "PATH", "HOME", "TMPDIR", "LC_ALL", "ENV", "BASH_ENV":
		return false
	}
	return !strings.HasPrefix(key, "LLAMA_ARG_") && !strings.HasPrefix(key, "PYTHON") &&
		!strings.HasPrefix(key, "LD_") && !strings.HasPrefix(key, "DYLD_")
}

// RunIsolatedTool 在独立临时目录内运行配套工具，不继承本机环境变量。默认超时为 15 秒。
func RunIsolatedTool(ctx context.Context, opts IsolatedRunOptions, args ...string) (IsolatedRunResult, error) {
	var result IsolatedRunResult
	exe, err := resolveExecutable(opts.BinaryPath)
	if err != nil {
		return result, err
	}
	libs, err := resolveLibraryPaths(exe, opts.LibPaths)
	if err != nil {
		return result, err
	}
	for _, entry := range opts.ExtraEnv {
		if !validToolEnv(entry) {
			return result, errors.New("配套工具的环境变量无效或不允许设置")
		}
	}
	dir, err := os.MkdirTemp("", "llm-tool-")
	if err != nil {
		return result, err
	}
	defer os.RemoveAll(dir)
	cmd, err := isolatedCommand(dir, exe, args...)
	if err != nil {
		return result, err
	}
	if len(libs) > 0 {
		cmd.Env = append(cmd.Env, "LD_LIBRARY_PATH="+strings.Join(libs, string(os.PathListSeparator)))
	}
	cmd.Env = append(cmd.Env, opts.ExtraEnv...)
	if opts.Timeout <= 0 {
		opts.Timeout = 15 * time.Second
	}
	if opts.MaxOutput <= 0 {
		opts.MaxOutput = defaultMaxOutput
	}
	ctx, cancel := context.WithTimeout(ctx, opts.Timeout)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return result, err
	}
	stdout := &probeOutput{cancel: cancel, limit: opts.MaxOutput}
	stderr := &probeOutput{cancel: cancel, limit: opts.MaxOutput}
	cmd.Stdout, cmd.Stderr = stdout, stderr
	err = runProcessGroup(ctx, cmd)
	if stdout.overflow || stderr.overflow {
		return result, fmt.Errorf("工具%w（每路最多 %d 字节）", errProbeLimit, opts.MaxOutput)
	}
	result.Stdout, result.Stderr = stdout.buf.String(), stderr.buf.String()
	if ctx.Err() != nil {
		return result, fmt.Errorf("运行 %s 超时或已取消: %w", exe, ctx.Err())
	}
	return result, err
}

func resolveExecutable(path string) (string, error) {
	if !filepath.IsAbs(path) {
		return "", errors.New("可执行文件必须使用绝对路径")
	}
	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(real)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0111 == 0 {
		return "", fmt.Errorf("不是可执行的普通文件：%s", path)
	}
	return real, nil
}

// SiblingToolPath 以框架程序的真实目录为准，工具的符号链接也必须指向该目录内的文件。
func SiblingToolPath(v FrameworkVersion, toolName string) (string, error) {
	if !filepath.IsLocal(toolName) || filepath.Base(toolName) != toolName || toolName == "." {
		return "", errors.New("配套工具名称必须是单个文件名")
	}
	exe, err := resolveExecutable(v.BinaryPath)
	if err != nil {
		return "", err
	}
	dir := filepath.Dir(exe)
	tool, err := resolveExecutable(filepath.Join(dir, toolName))
	if err != nil {
		return "", err
	}
	if filepath.Dir(tool) != dir {
		return "", fmt.Errorf("配套工具 %s 与框架程序不在同一目录", toolName)
	}
	return tool, nil
}

package framework_test

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"local-llm-monitor/internal/framework"
)

func TestRunIsolatedTool(t *testing.T) {
	t.Setenv("LLAMA_ARG_MODEL", "not-inherited")
	t.Setenv("LD_LIBRARY_PATH", "/not-inherited")
	tool := writeBinary(t, t.TempDir()+"/llama-fit-params", `
test "$PWD" = "$HOME" && test "$PWD" = "$TMPDIR" || exit 1
test "$PATH" = /usr/bin:/bin && test "$PYTHONUTF8" = 1 && test "$LC_ALL" = C || exit 2
test -z "${LLAMA_ARG_MODEL+x}" || exit 3
printf '%s' "$PWD"
printf '%s|%s|%s' "$CUDA_VISIBLE_DEVICES" "$LD_LIBRARY_PATH" "$1" >&2`)
	opts := framework.IsolatedRunOptions{
		BinaryPath: tool, LibPaths: []string{"$ORIGIN", "lib"}, ExtraEnv: []string{"CUDA_VISIBLE_DEVICES=2,0"},
	}
	result, err := framework.RunIsolatedTool(t.Context(), opts, "a b")
	if err != nil {
		t.Fatal(err)
	}
	dir, err := filepath.EvalSymlinks(filepath.Dir(tool))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(filepath.Base(result.Stdout), "llm-tool-") || result.Stderr != "2,0|"+dir+":"+dir+"/lib|a b" {
		t.Fatalf("工具输出或环境不符: %+v", result)
	}
	if _, err := os.Stat(result.Stdout); !os.IsNotExist(err) {
		t.Fatalf("临时目录未清理: %s, %v", result.Stdout, err)
	}
}

func TestRunIsolatedToolRejectsInvalidInputs(t *testing.T) {
	dir := t.TempDir()
	tool := writeBinary(t, dir+"/tool", "exit 0")
	for _, entry := range []string{"=value", "NO_VALUE", "LLAMA_ARG_MODEL=x", "LD_PRELOAD_EXTRA=x", "PYTHONPATH=x", "HOME=/", "LD_LIBRARY_PATH=/"} {
		opts := framework.IsolatedRunOptions{BinaryPath: tool, ExtraEnv: []string{entry}}
		if _, err := framework.RunIsolatedTool(t.Context(), opts); err == nil {
			t.Errorf("不应允许环境变量 %q", entry)
		}
	}
	for _, path := range []string{"true", dir, dir + "/missing"} {
		if _, err := framework.RunIsolatedTool(t.Context(), framework.IsolatedRunOptions{BinaryPath: path}); err == nil {
			t.Errorf("不应执行 %q", path)
		}
	}
}

func processAlive(pid int) bool {
	err := syscall.Kill(pid, 0)
	if err == syscall.ESRCH {
		return false
	}
	if pid < 0 {
		return err != syscall.EPERM
	}
	cmd := exec.Command("ps", "-o", "stat=", "-p", strconv.Itoa(pid))
	out, _ := cmd.Output()
	if cmd.ProcessState == nil {
		return true
	}
	stat := strings.TrimSpace(string(out))
	return stat != "" && !strings.HasPrefix(stat, "Z")
}

func TestRunIsolatedToolStopsProcessGroup(t *testing.T) {
	tool := writeBinary(t, t.TempDir()+"/tool", `
sleep 30 &
echo "$$ $!" > "$1"
case "$2" in
  timeout|cancel) : > "$1.ready" ;;
  stdout) printf 12345 ;;
  stderr) printf 12345 >&2 ;;
esac
wait`)
	for _, mode := range []string{"timeout", "cancel", "stdout", "stderr"} {
		t.Run(mode, func(t *testing.T) {
			pidFile := t.TempDir() + "/pids"
			opts := framework.IsolatedRunOptions{BinaryPath: tool, Timeout: 5 * time.Second, MaxOutput: 4}
			ctx := t.Context()
			var stop func()
			switch mode {
			case "timeout":
				deadline := newManualDeadline()
				ctx, stop = deadline, deadline.expire
			case "cancel":
				ctx, stop = context.WithCancel(ctx)
				defer stop()
			}
			started := time.Now()
			done := make(chan error, 1)
			go func() {
				_, err := framework.RunIsolatedTool(ctx, opts, pidFile, mode)
				done <- err
			}()
			if stop != nil {
				waitForProbe(t, pidFile+".ready")
				stop()
			}
			err := <-done
			switch mode {
			case "timeout":
				if !errors.Is(err, context.DeadlineExceeded) {
					t.Fatal(err)
				}
			case "cancel":
				if !errors.Is(err, context.Canceled) {
					t.Fatal(err)
				}
			default:
				if err == nil || !strings.Contains(err.Error(), "输出超过限制") {
					t.Fatal(err)
				}
			}
			if time.Since(started) > 5*time.Second {
				t.Fatal("工具未及时退出")
			}
			pids, err := os.ReadFile(pidFile)
			if err != nil {
				t.Fatal(err)
			}
			var leader, child int
			if _, err := fmt.Sscan(string(pids), &leader, &child); err != nil {
				t.Fatal(err)
			}
			if processAlive(-leader) || processAlive(child) {
				t.Fatalf("进程组 %d 或子进程 %d 仍存在", leader, child)
			}
		})
	}
	opts := framework.IsolatedRunOptions{BinaryPath: "/bin/sleep", Timeout: time.Millisecond}
	if _, err := framework.RunIsolatedTool(t.Context(), opts, "1"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
}

func TestSiblingToolPath(t *testing.T) {
	root := t.TempDir()
	bin := filepath.Join(root, "bin")
	if err := os.Mkdir(bin, 0700); err != nil {
		t.Fatal(err)
	}
	server := writeBinary(t, bin+"/llama-server", "exit 0")
	tool := writeBinary(t, bin+"/fit", "exit 0")
	outside := writeBinary(t, root+"/llama-fit-params", "exit 1")
	v := framework.FrameworkVersion{BinaryPath: root + "/llama-server"}
	for link, target := range map[string]string{
		v.BinaryPath: server, bin + "/llama-fit-params": "fit", bin + "/escape": outside,
	} {
		if err := os.Symlink(target, link); err != nil {
			t.Fatal(err)
		}
	}
	want, err := filepath.EvalSymlinks(tool)
	if err != nil {
		t.Fatal(err)
	}
	got, err := framework.SiblingToolPath(v, "llama-fit-params")
	if err != nil || got != want {
		t.Fatalf("同目录工具 = %q, %v, want %q", got, err, want)
	}
	if err := os.WriteFile(bin+"/data", nil, 0600); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"../llama-fit-params", outside, "./fit", "escape", "missing", "data", "."} {
		if path, err := framework.SiblingToolPath(v, name); err == nil {
			t.Errorf("不应接受 %q: %s", name, path)
		}
	}
}

package hostprobe_test

import (
	"context"
	"errors"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"local-llm-monitor/internal/hostprobe"
)

func systemEnv(t *testing.T, version string, systemd, linger bool) hostprobe.SystemEnv {
	t.Helper()
	root := t.TempDir()
	env := hostprobe.SystemEnv{
		OSReleasePath: filepath.Join(root, "os-release"), ProcVersionPath: filepath.Join(root, "version"),
		LingerDir: filepath.Join(root, "linger"), User: "llmmon-test",
	}
	writeFile(t, env.OSReleasePath, []byte("NAME=Fedora\nPRETTY_NAME=\"Fedora Linux 43 (Workstation Edition)\"\n"))
	writeFile(t, env.ProcVersionPath, []byte(version))
	if linger {
		writeFile(t, filepath.Join(env.LingerDir, env.User), nil)
	}
	env.Runner = commandFunc(func(_ context.Context, name string, args ...string) ([]byte, error) {
		switch {
		case name == "systemctl" && reflect.DeepEqual(args, []string{"--user", "show", "--property=Version", "--value"}):
			if systemd {
				return []byte("258\n"), nil
			}
			return nil, errors.New("user manager unavailable")
		case name == "loginctl" && reflect.DeepEqual(args, []string{"show-user", env.User, "--property=Linger", "--value"}):
			return []byte("no\n"), nil
		default:
			t.Fatalf("unexpected system command: %s %v", name, args)
			return nil, nil
		}
	})
	return env
}

func TestProbeSystemEnvironment(t *testing.T) {
	for _, tc := range []struct {
		name, version, kernel, warning string
		systemd, linger, wsl           bool
	}{
		{"Linux", "Linux version 6.17.8-test (builder)\n", "6.17.8-test", "", true, true, false},
		{"no systemd", "Linux version 6.17.8-test", "6.17.8-test", "systemd 用户实例不可用", false, true, false},
		{"no linger", "Linux version 6.17.8-test", "6.17.8-test", "注销后", true, false, false},
		{"WSL2", "Linux version 6.6.87.2-microsoft-standard-WSL2 (builder)", "6.6.87.2-microsoft-standard-WSL2", "逐进程显存和 GPU 利用率", true, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := hostprobe.ProbeSystem(context.Background(), systemEnv(t, tc.version, tc.systemd, tc.linger))
			if err != nil {
				t.Fatal(err)
			}
			if got.Distro != "Fedora Linux 43 (Workstation Edition)" || got.Kernel != tc.kernel || got.SystemdUserAvailable != tc.systemd || got.LingerEnabled != tc.linger || got.IsWSL2 != tc.wsl {
				t.Fatalf("system = %+v", got)
			}
			if tc.warning == "" && len(got.Warnings) != 0 || tc.warning != "" && !strings.Contains(strings.Join(got.Warnings, "\n"), tc.warning) {
				t.Fatalf("warnings = %v, want %q", got.Warnings, tc.warning)
			}
		})
	}
}

func TestProbeSystemLoginctlLinger(t *testing.T) {
	env := systemEnv(t, "Linux version 6.17.8-test", true, false)
	runner := env.Runner
	env.Runner = commandFunc(func(ctx context.Context, name string, args ...string) ([]byte, error) {
		if name == "loginctl" {
			return []byte("yes\n"), nil
		}
		return runner.Run(ctx, name, args...)
	})
	got, err := hostprobe.ProbeSystem(context.Background(), env)
	if err != nil || !got.LingerEnabled || len(got.Warnings) != 0 {
		t.Fatalf("loginctl linger = %+v, err = %v", got, err)
	}
}

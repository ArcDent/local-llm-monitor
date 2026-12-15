package platform_test

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"local-llm-monitor/internal/platform"
)

func TestResolvePaths(t *testing.T) {
	env := map[string]string{"XDG_RUNTIME_DIR": "/run/user/1000"}
	get := func(k string) string { return env[k] }
	want := platform.Paths{
		ConfigDir: "/home/tester/.config/local-llm-monitor", SecretsDir: "/home/tester/.config/local-llm-monitor/secrets",
		FrameworksDir: "/home/tester/.local/share/local-llm-monitor/frameworks",
		DataDir:       "/home/tester/.local/share/local-llm-monitor", DBPath: "/home/tester/.local/share/local-llm-monitor/monitor.db",
		RuntimeDir: "/run/user/1000/local-llm-monitor", LockPath: "/run/user/1000/local-llm-monitor/serve.lock",
		ControlSocketPath: "/run/user/1000/local-llm-monitor/ctl.sock", SystemdUserDir: "/home/tester/.config/systemd/user",
	}
	got, err := platform.ResolvePathsWithEnv(get, "/home/tester")
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("paths = %+v, %v", got, err)
	}
	env["XDG_CONFIG_HOME"], env["XDG_DATA_HOME"] = "/config", "/data"
	got, err = platform.ResolvePathsWithEnv(get, "/home/tester")
	if err != nil || got.ConfigDir != "/config/local-llm-monitor" || got.DBPath != "/data/local-llm-monitor/monitor.db" || got.FrameworksDir != "/data/local-llm-monitor/frameworks" || got.SystemdUserDir != "/config/systemd/user" {
		t.Fatalf("XDG paths = %+v, %v", got, err)
	}
	if got.LockPath != want.LockPath || got.ControlSocketPath != want.ControlSocketPath {
		t.Fatal("data home changed runtime paths")
	}
	env["XDG_CONFIG_HOME"], env["XDG_DATA_HOME"] = "relative", "relative"
	got, err = platform.ResolvePathsWithEnv(get, "/home/tester")
	if err != nil || got.ConfigDir != want.ConfigDir || got.DataDir != want.DataDir {
		t.Fatalf("relative XDG values must be ignored: %+v, %v", got, err)
	}
	delete(env, "XDG_RUNTIME_DIR")
	if _, err := platform.ResolvePathsWithEnv(get, "/home/tester"); err == nil || !strings.Contains(err.Error(), "XDG_RUNTIME_DIR") {
		t.Fatalf("missing runtime: %v", err)
	}
	t.Setenv("XDG_RUNTIME_DIR", "/run/user/1000")
	if _, err := platform.ResolvePaths(); err != nil {
		t.Fatal(err)
	}
}

func TestPrivateDirectoriesAndFiles(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "secrets")
	if err := platform.EnsurePrivateDir(dir); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(dir)
	if err != nil || info.Mode().Perm() != 0700 {
		t.Fatalf("directory = %v, %v", info, err)
	}
	path := filepath.Join(dir, "test-token.json")
	if err := os.WriteFile(path, []byte("synthetic"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := platform.VerifyPrivateFile(path); err != nil {
		t.Fatal(err)
	}
	for _, mode := range []os.FileMode{0644, 0400} {
		if err := os.Chmod(path, mode); err != nil {
			t.Fatal(err)
		}
		if err := platform.VerifyPrivateFile(path); err == nil || !strings.Contains(err.Error(), "chmod 600") {
			t.Fatalf("file mode %o: %v", mode, err)
		}
	}
	if err := os.Chmod(path, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := platform.VerifyPrivateFile(path); err == nil || !strings.Contains(err.Error(), "chmod 700") {
		t.Fatalf("parent mode: %v", err)
	}
	if err := platform.EnsurePrivateDir(dir); err == nil || !strings.Contains(err.Error(), "chmod 700") {
		t.Fatalf("existing directory mode: %v", err)
	}
}

func TestAtomicPrivateFileReplacement(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "secrets")
	path := filepath.Join(dir, "token.json")
	for _, value := range []string{"first synthetic value", "replacement"} {
		if err := platform.WritePrivateFileAtomic(path, []byte(value)); err != nil {
			t.Fatal(err)
		}
		if err := platform.VerifyPrivateFile(path); err != nil {
			t.Fatal(err)
		}
		data, err := os.ReadFile(path)
		if err != nil || string(data) != value {
			t.Fatalf("content = %q, %v", data, err)
		}
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 {
		t.Fatalf("temporary files remain: %v, %v", entries, err)
	}
	if err := os.Chmod(dir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := platform.WritePrivateFileAtomic(path, []byte("must not replace")); err == nil {
		t.Fatal("accepted non-private parent")
	}
	data, err := os.ReadFile(path)
	if err != nil || string(data) != "replacement" {
		t.Fatalf("failed write changed content: %q, %v", data, err)
	}
}

func TestPrivatePathsRejectSymlinksAndForeignOwner(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "file")
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	if err := platform.VerifyPrivateFile(link); err == nil {
		t.Fatal("accepted symlink as secret file")
	}
	if os.Getuid() != 0 {
		t.Skip("验证异属主需要 root；不修改本机用户或系统配置")
	}
	if err := os.Chown(path, 12345, -1); err != nil {
		t.Fatal(err)
	}
	if err := platform.VerifyPrivateFile(path); err == nil || !strings.Contains(err.Error(), "UID") {
		t.Fatalf("foreign file owner: %v", err)
	}
	if err := os.Chown(dir, 12345, -1); err != nil {
		t.Fatal(err)
	}
	if err := platform.EnsurePrivateDir(dir); err == nil || !strings.Contains(err.Error(), "UID") {
		t.Fatalf("foreign directory owner: %v", err)
	}
}

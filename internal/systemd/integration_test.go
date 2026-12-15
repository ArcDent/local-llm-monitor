//go:build linux_integration

package systemd

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"local-llm-monitor/internal/testutil"
)

func TestPrivateUserManager(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	testutil.AcquireSystemdLock(t, ctx)
	// 即使测试机装有会话总线，也只允许这次测试走用户管理器私有连接。
	t.Setenv("DBUS_SESSION_BUS_ADDRESS", "unix:path="+filepath.Join(t.TempDir(), "no-bus"))
	mgrCtx, mgrCancel := context.WithCancel(context.Background())
	t.Cleanup(mgrCancel)
	m, err := NewManager(mgrCtx)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { m.Close() })
	path := installTestService(t, m)
	name := filepath.Base(path)
	if err := m.VerifyUnit(ctx, path); err != nil {
		t.Fatal(err)
	}
	if err := m.DaemonReload(ctx); err != nil {
		t.Fatal(err)
	}
	read := func() UnitProperties {
		t.Helper()
		p, err := m.GetUnitProperties(ctx, name)
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	p := read()
	if p.Name != name || p.FragmentPath != path || p.UnitFileState == "" {
		t.Fatalf("加载属性: %+v", p)
	}
	if p.TimeoutStopUSec != 7_000_000 || !slices.Contains(p.DropInPaths, path+".d/override.conf") {
		t.Fatalf("覆盖文件未生效: %+v", p)
	}
	if len(p.ExecStart) != 1 || !slices.Equal(p.ExecStart[0], []string{"/bin/sleep", "300"}) {
		t.Fatalf("启动命令: %q", p.ExecStart)
	}
	if err := m.StartUnit(ctx, name, 10*time.Second); err != nil {
		t.Fatal(err)
	}
	first := read()
	if first.ActiveState != "active" || first.SubState != "running" || first.MainPID == 0 || first.ControlGroup == "" || len(first.InvocationID) != 32 || first.NRestarts != 0 {
		t.Fatalf("启动属性: %+v", first)
	}
	if err := m.RestartUnit(ctx, name, 15*time.Second); err != nil {
		t.Fatal(err)
	}
	if second := read(); second.ActiveState != "active" || second.MainPID == first.MainPID || second.InvocationID == first.InvocationID {
		t.Fatalf("重启属性: %+v", second)
	}
	if err := m.StopUnit(ctx, name, 10*time.Second); err != nil {
		t.Fatal(err)
	}
	if p = read(); p.ActiveState != "inactive" || p.MainPID != 0 {
		t.Fatalf("停止属性: %+v", p)
	}
}

func installTestService(t *testing.T, m Manager) string {
	t.Helper()
	runtime := os.Getenv("XDG_RUNTIME_DIR")
	if runtime == "" {
		t.Fatal("测试需要用户管理器的 XDG_RUNTIME_DIR")
	}
	dir := filepath.Join(runtime, "systemd", "user")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	f, err := os.CreateTemp(dir, "llmmon-test-*.service")
	if err != nil {
		t.Fatal(err)
	}
	path := f.Name()
	override := filepath.Join(path+".d", "override.conf")
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if err := m.StopUnit(ctx, filepath.Base(path), 10*time.Second); err != nil {
			t.Error(err)
		}
		for _, p := range []string{override, path + ".d", path} {
			if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
				t.Error(err)
			}
		}
		if err := m.DaemonReload(ctx); err != nil {
			t.Error(err)
		}
	})
	_, err = f.WriteString("[Service]\nType=exec\nExecStart=/bin/sleep 300\nTimeoutStopSec=5\n")
	if closeErr := f.Close(); closeErr != nil {
		t.Fatal(closeErr)
	}
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path+".d", 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(override, []byte("[Service]\nTimeoutStopSec=7\n"), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

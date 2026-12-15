//go:build linux_integration

package instance

import (
	"context"
	"crypto/rand"
	"errors"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/testutil"
	"local-llm-monitor/internal/unitgen"
)

// 用测试二进制替代尚未接入的 wait-ready 命令，记录 B 进入 ExecStartPost 时 A 是否已就绪。
func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == "wait-ready" {
		os.Exit(waitReady())
	}
	os.Exit(m.Run())
}

func waitReady() int {
	if os.Getenv("FAKE_LLAMA_LOAD_DELAY") == "" {
		if _, err := os.Stat("a-ready"); err == nil {
			if os.WriteFile("b-after-a", nil, 0600) != nil {
				return 1
			}
		}
		return 0
	}
	client := http.Client{Timeout: time.Second}
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(30 * time.Millisecond) {
		res, err := client.Get("http://" + os.Getenv("FAKE_LLAMA_ADDR") + "/health")
		if err != nil {
			continue
		}
		res.Body.Close()
		if res.StatusCode == 503 {
			if os.WriteFile("a-loading", nil, 0600) != nil {
				return 1
			}
		}
		if res.StatusCode == 200 {
			if os.WriteFile("a-ready", nil, 0600) != nil {
				return 1
			}
			return 0
		}
	}
	return 1
}

func TestLinuxHosting(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
	defer cancel()
	testutil.AcquireSystemdLock(t, ctx)
	runtime := os.Getenv("XDG_RUNTIME_DIR")
	if runtime == "" {
		t.Fatal("需要 XDG_RUNTIME_DIR")
	}
	dir := t.TempDir()
	unitDir := filepath.Join(runtime, "systemd", "user")
	bin, err := exec.LookPath("fake-llama-server")
	if err != nil {
		bin = filepath.Join(dir, "fake-llama-server")
		if out, err := exec.CommandContext(ctx, "go", "build", "-o", bin, "../testutil/cmd/fake-llama-server").CombinedOutput(); err != nil {
			t.Fatalf("编译替身: %v: %s", err, out)
		}
	}
	st, err := store.Open(filepath.Join(dir, "db", "monitor.db"))
	check(t, err)
	t.Cleanup(func() { st.Close() })
	cat, err := framework.LoadParamCatalog("llama.cpp")
	check(t, err)
	reg := framework.NewRegistry(st, cat)
	v, err := reg.Register(ctx, bin, nil)
	check(t, err)
	mgrCtx, mgrCancel := context.WithCancel(context.Background())
	t.Cleanup(mgrCancel)
	m, err := systemd.NewManager(mgrCtx)
	check(t, err)
	t.Cleanup(func() { m.Close() })
	tool, err := os.Executable()
	check(t, err)
	prefix := "llmmon-test-" + strings.ToLower(rand.Text()) + "-"
	s := NewService(Deps{Store: st, Registry: reg, Catalog: cat, Manager: m, UnitDir: unitDir, ToolBinaryPath: tool, UnitPrefix: prefix})
	create := func(name string, order int, delay string) Instance {
		t.Helper()
		l, err := net.Listen("tcp4", "127.0.0.1:0")
		check(t, err)
		addr := l.Addr().String()
		port := l.Addr().(*net.TCPAddr).Port
		check(t, l.Close())
		cfg := config()
		cfg.Name = name
		cfg.ListenPort = port
		cfg.FrameworkVersionID = v.ID
		cfg.WorkingDir = dir
		cfg.RestartPolicy = RestartPolicy{TimeoutStopSec: 5, HealthTimeoutSec: 12}
		cfg.StartOrder = order
		cfg.Autostart = true
		cfg.Env = []unitgen.EnvPair{{Key: "FAKE_LLAMA_ADDR", Value: addr}, {Key: "FAKE_LLAMA_LOAD_DELAY", Value: delay}}
		unit := prefix + name + ".service"
		path := filepath.Join(unitDir, unit)
		t.Cleanup(func() {
			clean, stop := context.WithTimeout(context.Background(), 20*time.Second)
			defer stop()
			if _, err := os.Stat(path); err == nil {
				if err := m.StopUnit(clean, unit, 8*time.Second); err != nil {
					t.Error(err)
				}
				if err := m.DisableUnit(clean, unit); err != nil {
					t.Error(err)
				}
			}
			for _, p := range []string{path + ".d/override.conf", path + ".d", path} {
				if err := os.Remove(p); err != nil && !os.IsNotExist(err) {
					t.Error(err)
				}
			}
			if err := m.DaemonReload(clean); err != nil {
				t.Error(err)
			}
		})
		i, err := s.Create(ctx, cfg, "集成测试")
		check(t, err)
		return i
	}
	a := create("a", 1, "2s")
	b := create("b", 2, "")
	started := make(chan error, 1)
	go func() { _, err := s.Start(ctx, a.ID); started <- err }()
	for {
		if _, err := os.Stat(filepath.Join(dir, "a-loading")); err == nil {
			break
		}
		select {
		case err := <-started:
			t.Fatalf("A 没有进入加载阶段: %v", err)
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(20 * time.Millisecond):
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "a-ready")); !os.IsNotExist(err) {
		t.Fatal("提交 B 作业前 A 已就绪，不能验证顺序")
	}
	_, err = s.Start(ctx, b.ID)
	check(t, err)
	select {
	case err = <-started:
		check(t, err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if _, err := os.Stat(filepath.Join(dir, "b-after-a")); err != nil {
		t.Fatal("B 未等 A 健康就绪就开始启动")
	}
	check(t, s.Stop(ctx, b.ID))
	check(t, s.Stop(ctx, a.ID))
	check(t, s.SetAutostartOrder(ctx, []AutostartOrderItem{{InstanceID: a.ID}}))
	_, err = s.Start(ctx, b.ID)
	check(t, err)
	status, err := s.Status(ctx, a.ID)
	check(t, err)
	if status.State != "stopped" {
		t.Fatalf("B 拉起了 A: %+v", status)
	}
	path := filepath.Join(unitDir, b.UnitName)
	text := read(t, path)
	if strings.Contains(text, a.UnitName) || strings.Contains(text, "Wants=") {
		t.Fatal(text)
	}
	check(t, os.WriteFile(path, []byte(text+"# manual\n"), 0600))
	_, err = s.SaveConfig(ctx, b.ID, b.Config, SaveOptions{})
	var edits *ManualEditError
	if !errors.As(err, &edits) || !edits.Report.BodyMismatch || !strings.Contains(edits.Diff, "manual") {
		t.Fatalf("手改未拦截: %v", err)
	}
	check(t, os.WriteFile(path, []byte(text), 0600))
	check(t, os.Mkdir(path+".d", 0700))
	check(t, os.WriteFile(path+".d/override.conf", []byte("[Service]\nTimeoutStopSec=7\n"), 0600))
	check(t, m.DaemonReload(ctx))
	_, err = s.SaveConfig(ctx, b.ID, b.Config, SaveOptions{})
	if !errors.As(err, &edits) || len(edits.Report.DropInPaths) != 1 {
		t.Fatalf("覆盖文件未拦截: %v", err)
	}
}

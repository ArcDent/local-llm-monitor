//go:build linux_integration

package takeover

import (
	"context"
	"crypto/rand"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/testutil"
	"local-llm-monitor/internal/testutil/fakellama"
)

type interrupted struct{ systemd.Manager }

func (interrupted) EnableUnit(context.Context, string) error { panic("interrupted before enable") }
func TestLinuxTakeover(t *testing.T) {
	lockCtx, releaseLock := context.WithTimeout(t.Context(), 5*time.Minute)
	defer releaseLock()
	testutil.AcquireSystemdLock(t, lockCtx)
	for _, scenario := range []string{"switch_restore", "auth_rollback", "recover"} {
		t.Run(scenario, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
			defer cancel()
			d, old, managed, port := linuxFixture(t, ctx, scenario == "auth_rollback")
			s := NewSwitcher(d)
			var p Proposal
			var err error
			propCtx, propCancel := context.WithTimeout(ctx, 10*time.Second)
			defer propCancel()
			for {
				p, err = s.CreateProposal(propCtx, old)
				if err == nil {
					break
				}
				select {
				case <-propCtx.Done():
					t.Fatalf("等待创建接管快照超时: %v (last=%v)", propCtx.Err(), err)
				case <-time.After(100 * time.Millisecond):
				}
			}
			req := ConfirmRequest{ProposalID: p.ID, ConfirmDiffs: true, HealthTimeoutSec: 10}
			assertLive := func(on, off string) {
				t.Helper()
				a, e := d.Manager.GetUnitProperties(ctx, on)
				check(t, e)
				b, e := d.Manager.GetUnitProperties(ctx, off)
				check(t, e)
				if a.ActiveState != "active" || !strings.HasPrefix(a.UnitFileState, "enabled") || b.ActiveState == "active" || b.UnitFileState != "disabled" {
					t.Fatalf("%s %s/%s, %s %s/%s", on, a.ActiveState, a.UnitFileState, off, b.ActiveState, b.UnitFileState)
				}
				check(t, VerifyPortOwnedByCgroup("/proc", "/sys/fs/cgroup", "127.0.0.1", port, a.ControlGroup))
			}
			switch scenario {
			case "recover":
				broken := d
				broken.Manager = interrupted{d.Manager}
				func() {
					defer func() {
						if recover() != "interrupted before enable" {
							t.Fatal("未中断收尾")
						}
					}()
					NewSwitcher(broken).StartSwitch(ctx, req)
				}()
				jobs, e := NewSwitcher(d).RecoverPendingJobs(ctx)
				check(t, e)
				if len(jobs) != 1 || jobs[0].State != "completed" {
					t.Fatal(jobs)
				}
				assertLive(managed, old)
			case "auth_rollback":
				j, _ := s.StartSwitch(ctx, req)
				if j.State != "rolled_back" || !strings.Contains(j.ErrorMessage, "auth") {
					t.Fatal(j)
				}
				assertLive(old, managed)
			default:
				j, e := s.StartSwitch(ctx, req)
				check(t, e)
				if j.State != "completed" {
					t.Fatal(j)
				}
				assertLive(managed, old)
				j, e = s.StartRestore(ctx, j.InstanceID)
				check(t, e)
				if j.State != "completed" {
					t.Fatal(j)
				}
				assertLive(old, managed)
			}
			_, err = os.Stat(filepath.Join(os.Getenv("XDG_RUNTIME_DIR"), "systemd/user", old))
			check(t, err)
		})
	}
}

// 现有替身不读 --api-key-file。仅旧路由用同一 Handler 读取测试文件，新实例仍执行未开启鉴权的原替身。
func TestMain(m *testing.M) {
	if filepath.Base(os.Args[0]) != "llama-server" {
		os.Exit(m.Run())
	}
	if slices.Contains(os.Args, "--models-preset") {
		k, err := os.ReadFile("key")
		if err != nil {
			os.Exit(1)
		}
		h := fakellama.NewServer(fakellama.Config{APIKey: string(k), Args: os.Args})
		_ = http.ListenAndServe(os.Getenv("FAKE_LLAMA_ADDR"), h)
		os.Exit(1)
	}
	_ = syscall.Exec(filepath.Join(filepath.Dir(os.Args[0]), "fake-llama-server"), os.Args, os.Environ())
	os.Exit(1)
}

func linuxFixture(t *testing.T, ctx context.Context, auth bool) (SwitchDeps, string, string, int) {
	t.Helper()
	runtime := os.Getenv("XDG_RUNTIME_DIR")
	if runtime == "" {
		t.Fatal("需要 systemd 用户会话")
	}
	dir := t.TempDir()
	units := filepath.Join(runtime, "systemd/user")
	check(t, os.MkdirAll(units, 0700))
	const prefix = "llmmon-test-"
	old := prefix + strings.ToLower(rand.Text()) + ".service"
	managed := prefix + old
	mgrCtx, mgrCancel := context.WithCancel(context.Background())
	t.Cleanup(mgrCancel)
	m, e := systemd.NewManager(mgrCtx)
	check(t, e)
	t.Cleanup(func() {
		defer m.Close()
		clean, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		for _, name := range []string{managed, old} {
			path := filepath.Join(units, name)
			if _, err := os.Stat(path); err == nil {
				if err = m.StopUnit(clean, name, 8*time.Second); err != nil {
					t.Error(err)
				}
				if err = m.DisableUnit(clean, name); err != nil {
					t.Error(err)
				}
				if err = os.Remove(path); err != nil {
					t.Error(err)
				}
			}
		}
		if err := m.DaemonReload(clean); err != nil {
			t.Error(err)
		}
	})
	fake, e := exec.LookPath("fake-llama-server")
	if e != nil {
		fake = dir + "/fake-llama-server"
		check(t, exec.CommandContext(ctx, "go", "build", "-o", fake, "../testutil/cmd/fake-llama-server").Run())
	}
	extra := ""
	if auth {
		if fake != dir+"/fake-llama-server" {
			check(t, os.Symlink(fake, dir+"/fake-llama-server"))
		}
		fake, e = os.Executable()
		check(t, e)
		write(t, dir+"/key", rand.Text())
		extra = " --api-key-file " + dir + "/key"
	}
	data, e := os.ReadFile(fake)
	check(t, e)
	check(t, os.WriteFile(dir+"/llama-server", data, 0700))
	write(t, dir+"/model", "")
	write(t, dir+"/preset", "[fixture-model]\nmodel="+dir+"/model\n")
	l, e := net.Listen("tcp4", "127.0.0.1:0")
	check(t, e)
	port := l.Addr().(*net.TCPAddr).Port
	check(t, l.Close())
	write(t, filepath.Join(units, old), fmt.Sprintf(`[Service]
Type=exec
WorkingDirectory=%[1]s
Environment=FAKE_LLAMA_ADDR=127.0.0.1:%[2]d
ExecStart=%[1]s/llama-server --models-preset %[1]s/preset --host 127.0.0.1 --port %[2]d%[3]s
Restart=on-failure
[Install]
WantedBy=default.target
`, dir, port, extra))
	check(t, m.DaemonReload(ctx))
	check(t, m.EnableUnit(ctx, old))
	check(t, m.DaemonReload(ctx))
	check(t, m.StartUnit(ctx, old, 10*time.Second))
	st, e := store.Open(dir + "/db/test.db")
	check(t, e)
	t.Cleanup(func() { st.Close() })
	reg := framework.NewRegistry(st, catalog)
	locker := instance.NewOpLocker()
	svc := instance.NewService(instance.Deps{Store: st, Manager: m, Registry: reg, Catalog: catalog, Locker: locker, UnitDir: units, UnitPrefix: prefix})
	return SwitchDeps{DiscoverDeps: DiscoverDeps{Store: st, Manager: m}, Registry: reg, Instances: svc, Locker: locker, UnitPrefix: prefix}, old, managed, port
}

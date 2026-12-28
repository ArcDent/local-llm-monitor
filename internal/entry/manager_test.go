package entry

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"local-llm-monitor/internal/forward"
	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/platform"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/systemd"
)

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

type units struct {
	systemd.Manager
	dir, fail       string
	ops             []string
	enabled, active bool
	instance        systemd.UnitProperties
	onRestart       func()
}

func (u *units) VerifyUnit(context.Context, string) error { return nil }
func (u *units) DaemonReload(context.Context) error       { u.ops = append(u.ops, "reload"); return nil }
func (u *units) EnableUnit(_ context.Context, name string) error {
	if name == forward.UnitName {
		u.enabled = true
		u.ops = append(u.ops, "enable")
	}
	return nil
}
func (u *units) DisableUnit(_ context.Context, name string) error {
	if name == forward.UnitName {
		if u.fail == "disable" {
			return errors.New("取消自启失败")
		}
		u.enabled = false
		u.ops = append(u.ops, "disable")
	}
	return nil
}
func (u *units) StopUnit(_ context.Context, name string, _ time.Duration) error {
	if name == forward.UnitName {
		if u.fail == "stop" {
			return errors.New("停止失败")
		}
		u.active = false
		u.ops = append(u.ops, "stop")
	} else {
		u.instance = systemd.UnitProperties{ActiveState: "inactive"}
	}
	return nil
}
func (u *units) StartUnit(_ context.Context, name string, _ time.Duration) error {
	if name == forward.UnitName {
		u.ops = append(u.ops, "start")
		if u.fail == "prepare" {
			return errors.New("入口启动失败")
		}
		u.active = true
	} else {
		if u.fail == "occupied" {
			u.ops = append(u.ops, "instance")
		}
		if u.fail == "restart" || u.fail == "rollback" {
			if u.fail == "restart" {
				u.fail = ""
			}
			return errors.New("生产实例启动失败")
		}
		u.instance = systemd.UnitProperties{ActiveState: "active", MainPID: 42, ControlGroup: "/test", InvocationID: rand.Text()}
	}
	return nil
}
func (u *units) RestartUnit(ctx context.Context, name string, d time.Duration) error {
	if u.onRestart != nil {
		u.onRestart()
	}
	return u.StartUnit(ctx, name, d)
}

var words = regexp.MustCompile(`"(?:[^"\\]|\\.)*"`)

func (u *units) GetUnitProperties(_ context.Context, name string) (systemd.UnitProperties, error) {
	if name == forward.UnitName {
		p := systemd.UnitProperties{ActiveState: "inactive"}
		if u.enabled {
			p.UnitFileState = "enabled"
		}
		if u.active {
			p.ActiveState = "active"
		}
		return p, nil
	}
	p := u.instance
	b, err := os.ReadFile(filepath.Join(u.dir, name))
	if err != nil {
		return p, err
	}
	_, cmd, _ := strings.Cut(string(b), "\nExecStart=")
	cmd, _, _ = strings.Cut(cmd, "\n")
	var args []string
	for _, w := range words.FindAllString(cmd, -1) {
		v, err := strconv.Unquote(w)
		if err != nil {
			return p, err
		}
		args = append(args, v)
	}
	p.ExecStart = [][]string{args}
	return p, nil
}

func setup(t *testing.T) (*Manager, *units, instance.Instance) {
	t.Helper()
	root := t.TempDir()
	paths, err := platform.ResolvePathsWithEnv(func(k string) string { return filepath.Join(root, k) }, root)
	check(t, err)
	db, err := store.Open(paths.DBPath)
	check(t, err)
	t.Cleanup(func() { check(t, db.Close()) })
	cat, err := framework.LoadParamCatalog("llama.cpp")
	check(t, err)
	reg := framework.NewRegistry(db, cat)
	binary := filepath.Join(root, "llama-server")
	check(t, os.WriteFile(binary, []byte("#!/bin/sh\necho 'version: 12977'\n"), 0700))
	v, err := reg.Register(t.Context(), binary, nil)
	check(t, err)
	u := &units{dir: paths.SystemdUserDir}
	m := &Manager{Store: db, Units: u, Paths: paths, Locker: instance.NewOpLocker(), Binary: "/bin/my tool", Version: "v2"}
	m.Instances = instance.NewService(instance.Deps{Store: db, Registry: reg, Locker: m.Locker, Manager: u, UnitDir: u.dir, ToolBinaryPath: "/bin/tool",
		ReadCmdline: func(uint32) ([]string, error) {
			p, err := u.GetUnitProperties(t.Context(), "llm-one.service")
			if err != nil {
				return nil, err
			}
			return p.ExecStart[0], nil
		},
		HTTPClient: &http.Client{Transport: roundTrip(func(*http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: 200, Body: http.NoBody}, nil
		})},
		CheckPortFree: func(_ string, port int) (bool, error) { return port != 8000, nil },
		CheckPortFreeForCgroup: func(_ string, port int, cg string) (bool, error) {
			if !u.active || port != 8200 {
				return true, nil
			}
			if u.fail == "occupied" {
				return false, nil
			}
			table, err := forward.ReadTable(m.paths().Table)
			return table.Listen != "127.0.0.1:8200", err
		},
		TailLogs:           func(context.Context, string) (string, error) { return "", nil },
		TailInvocationLogs: func(context.Context, string, string) (string, error) { return "", nil },
	})
	key := filepath.Join(root, "instance.key")
	check(t, os.WriteFile(key, []byte("# 注释\n\n"+rand.Text()+"\n"), 0600))
	i, err := m.Instances.Create(t.Context(), instance.InstanceConfig{Name: "one", ModelPath: "/model", ListenHost: "127.0.0.1", ListenPort: 8200, FrameworkVersionID: v.ID, APIKeyFile: key, WorkingDir: root}, "初始")
	check(t, err)
	u.ops = nil
	m.readStatus = func(context.Context, string) (forward.Status, error) {
		if !u.active {
			return forward.Status{}, errors.New("未运行")
		}
		table, err := forward.ReadTable(m.paths().Table)
		st := forward.Status{Version: "v1", Revision: table.Revision, Listen: table.Listen, State: forward.ListenOK}
		if u.fail == "listen" {
			st.State = forward.ListenWaiting
		}
		return st, err
	}
	return m, u, i
}

func TestModelsAndTable(t *testing.T) {
	ctx := t.Context()
	m, _, a := setup(t)
	cfg := a.Config
	cfg.Name, cfg.ListenPort = "two", 8201
	b, err := m.Instances.Create(ctx, cfg, "")
	check(t, err)
	ids := []string{"Chat:1", "Org/m-1.0_test"}
	check(t, m.Replace(ctx, a.ID, ids, nil, nil))
	for _, base := range [][]string{{"Chat:1"}, {"Chat:1", "Org/m-1.0_test", "extra"}, {"Chat:1", "wrong"}, {}} {
		if err := m.Replace(ctx, a.ID, []string{"changed"}, base, nil); !errors.Is(err, ErrModelsChanged) {
			t.Fatal("模型标识已变化但未拒绝", base, err)
		}
		got, err := m.ModelIDs(ctx, a.ID)
		check(t, err)
		if !slices.Equal(got, ids) {
			t.Fatal("冲突后修改了模型标识", got)
		}
	}
	check(t, m.Replace(ctx, a.ID, []string{"temp"}, []string{"org/m-1.0_test", "CHAT:1"}, nil))
	check(t, m.Replace(ctx, a.ID, ids, nil, nil))
	for _, bad := range [][]string{{""}, {"/bad"}, {"two words"}, {strings.Repeat("a", 129)}, {"a", "A"}, {"a", "a"}} {
		if m.Replace(ctx, a.ID, bad, nil, nil) == nil {
			t.Fatal("接受了无效标识", bad)
		}
	}
	for _, name := range []string{"Chat:1", "chat:1"} {
		var taken *TakenError
		err = m.Replace(ctx, b.ID, []string{"other", name}, nil, nil)
		if !errors.As(err, &taken) || !slices.Equal(taken.Taken, []Model{{ids[0], a.ID, a.Label(), a.Config.Name}}) {
			t.Fatal(err)
		}
	}
	check(t, m.Sync(ctx))
	path := m.paths().Table
	before, err := os.Stat(path)
	check(t, err)
	var wg sync.WaitGroup
	for range 5 {
		wg.Go(func() {
			if err := m.Sync(ctx); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	after, err := os.Stat(path)
	check(t, err)
	table, err := forward.ReadTable(path)
	check(t, err)
	if !os.SameFile(before, after) || after.Mode().Perm() != 0600 || table.Revision != 1 || len(table.Targets) != 1 || !slices.Equal(table.Targets[0].Models, ids) {
		t.Fatal(table)
	}
	for _, bad := range []string{"{", `{"format":999,"revision":99}`} {
		check(t, os.WriteFile(path, []byte(bad), 0600))
		check(t, m.Sync(ctx))
		table, err = forward.ReadTable(path)
		check(t, err)
		if table.Revision != 1 || len(table.Targets) != 1 || !slices.Equal(table.Targets[0].Models, ids) {
			t.Fatal("没有从数据库重建转发表", table)
		}
	}
	check(t, m.Replace(ctx, b.ID, []string{"chat:1"}, nil, map[string]string{"chat:1": a.ID}))
	got, err := m.ModelIDs(ctx, a.ID)
	check(t, err)
	if !slices.Equal(got, ids[1:]) {
		t.Fatal(got)
	}
	check(t, m.Instances.Delete(ctx, a.ID))
	got, err = m.ModelIDs(ctx, a.ID)
	check(t, err)
	if got == nil || len(got) != 0 || !errors.Is(m.Replace(ctx, a.ID, ids[1:], nil, nil), sql.ErrNoRows) {
		t.Fatal(got)
	}
	check(t, m.Sync(ctx))
	table, err = forward.ReadTable(path)
	check(t, err)
	if table.Revision != 2 || len(table.Targets) != 1 || table.Targets[0].InstanceID != b.ID || !slices.Equal(table.Targets[0].Models, []string{"Chat:1"}) {
		t.Fatal(table)
	}
}

func TestReadKeyErrorsHidePath(t *testing.T) {
	path := filepath.Join(t.TempDir(), "synthetic-key-file")
	if _, err := readKey(path); err == nil || err.Error() != "找不到统一端口密钥文件，请检查路径配置" {
		t.Fatalf("文件缺失时应只提示检查路径配置，得到 %v", err)
	}
	if os.Getuid() != 0 {
		check(t, os.WriteFile(path, nil, 0000))
		if _, err := readKey(path); err == nil || err.Error() != "无法读取统一端口密钥文件，请检查文件权限" {
			t.Fatalf("文件不可读时应只提示检查文件权限，得到 %v", err)
		}
	}
}

func TestEntryService(t *testing.T) {
	ctx := t.Context()
	m, u, i := setup(t)
	info, err := m.Info(ctx)
	check(t, err)
	if info.Service != "stopped" || info.SuggestedListen != "127.0.0.1:8001" || info.Status != nil {
		t.Fatal(info)
	}
	cfg := Config{Listen: info.SuggestedListen, Enabled: true, KeyFile: i.Config.APIKeyFile}
	check(t, os.Chmod(cfg.KeyFile, 0644))
	if err = m.Configure(ctx, cfg); err == nil || !strings.Contains(err.Error(), "0600") {
		t.Fatal(err)
	}
	check(t, os.WriteFile(cfg.KeyFile, []byte("# 注释\n"), 0600))
	check(t, os.Chmod(cfg.KeyFile, 0600))
	if err = m.Configure(ctx, cfg); err == nil {
		t.Fatal("没有密钥仍能开启")
	}
	cfg.KeyFile = ""
	check(t, m.Configure(ctx, cfg))
	key, err := readKey(m.defaultKey())
	check(t, err)
	check(t, platform.VerifyPrivateFile(m.defaultKey()))
	data, err := os.ReadFile(m.unitPath())
	check(t, err)
	for _, want := range []string{"After=network-online.target", "StartLimitIntervalSec=0", "Type=exec", `ExecStart="/bin/my tool" forward`, "Restart=always", "RestartSec=2s", "TimeoutStopSec=70", "UMask=0077", "WantedBy=default.target"} {
		if !strings.Contains(string(data), want+"\n") {
			t.Fatal(want)
		}
	}
	if !slices.Equal(u.ops, []string{"reload", "enable", "start"}) || !u.active || !u.enabled {
		t.Fatal(u.ops)
	}
	u.ops = nil
	cfg.Listen = "127.0.0.1:8002"
	check(t, m.Configure(ctx, cfg))
	check(t, m.Sync(ctx))
	info, err = m.Info(ctx)
	check(t, err)
	out, err := json.Marshal(info)
	check(t, err)
	if !info.Applied || !info.Outdated || info.Status.Revision != 2 || info.Status.Listen != cfg.Listen || len(u.ops) != 0 || strings.Contains(string(out)+string(data), key) {
		t.Fatal("换地址、版本或密钥处理有误")
	}
	check(t, m.Replace(ctx, i.ID, []string{"new"}, nil, nil))
	info, err = m.Info(ctx)
	check(t, err)
	if info.Applied || info.Status.Revision != 2 {
		t.Fatal("数据库已改变但文件尚未更新，不能显示已生效")
	}
	m.Binary = "/bin/new"
	u.active = false
	info, err = m.Info(ctx)
	check(t, err)
	if !strings.Contains(info.ServiceReason, "转发表还没有更新") {
		t.Fatal(info.ServiceReason)
	}
	check(t, m.ReconcileOnStart(ctx))
	check(t, m.UpdateUnit(ctx, false))
	data, err = os.ReadFile(m.unitPath())
	check(t, err)
	if u.active || !strings.Contains(string(data), `ExecStart="/bin/new" forward`) || !slices.Equal(u.ops, []string{"reload"}) {
		t.Fatal(u.ops)
	}
	cfg.Enabled, cfg.Listen, cfg.KeyFile = false, "127.0.0.1:8200", m.defaultKey()
	check(t, os.Remove(cfg.KeyFile))
	check(t, m.Configure(ctx, cfg))
	if _, err := os.Stat(cfg.KeyFile); !os.IsNotExist(err) {
		t.Fatal("关闭入口时不应重建密钥文件")
	}
	if u.active || u.enabled || !slices.Equal(u.ops, []string{"reload", "stop", "disable"}) {
		t.Fatal(u.ops)
	}
}

func TestRecoverEnabledEntry(t *testing.T) {
	for _, action := range []string{"configure", "restart", "startup"} {
		t.Run(action, func(t *testing.T) {
			ctx := t.Context()
			m, u, _ := setup(t)
			cfg := Config{Enabled: true, Listen: "127.0.0.1:8001", KeyFile: m.defaultKey()}
			check(t, m.Configure(ctx, cfg))
			check(t, os.Remove(m.unitPath()))
			u.active, u.enabled, u.ops = false, false, nil
			info, err := m.Info(ctx)
			check(t, err)
			if info.Service != "stopped" || info.ServiceReason != "统一端口没在运行，请重新启动" {
				t.Error(info.Service, info.ServiceReason)
			}
			restarted := false
			u.onRestart = func() { restarted = true }
			switch action {
			case "configure":
				check(t, m.Configure(ctx, cfg))
			case "restart":
				check(t, m.Restart(ctx))
			case "startup":
				check(t, m.ReconcileOnStart(ctx))
			}
			_, err = os.Stat(m.unitPath())
			check(t, err)
			if restarted != (action == "restart") || !u.active || !u.enabled || !slices.Equal(u.ops, []string{"reload", "enable", "start"}) {
				t.Fatal(action, u.ops)
			}
		})
	}
}

func TestStartupSkipsDisabledEntry(t *testing.T) {
	m, u, _ := setup(t)
	check(t, m.ReconcileOnStart(t.Context()))
	if _, err := os.Stat(m.unitPath()); !os.IsNotExist(err) || len(u.ops) != 0 {
		t.Fatal(err, u.ops)
	}
}

func TestConfigureStoppedEntryKeepsSettingsOnFailure(t *testing.T) {
	ctx := t.Context()
	m, u, _ := setup(t)
	cfg := Config{Enabled: true, Listen: "127.0.0.1:8001", KeyFile: m.defaultKey()}
	check(t, m.Configure(ctx, cfg))
	u.active, u.fail = false, "prepare"
	cfg.Listen = "127.0.0.1:8002"
	if err := m.Configure(ctx, cfg); err == nil || err.Error() != "入口启动失败" {
		t.Fatal(err)
	}
	info, err := m.Info(ctx)
	check(t, err)
	if info.Config != cfg || u.active || !u.enabled {
		t.Fatal(info.Config, u.ops)
	}
}

func TestReadDuringRestart(t *testing.T) {
	ctx := t.Context()
	m, u, i := setup(t)
	check(t, m.Configure(ctx, Config{Enabled: true, Listen: "127.0.0.1:8001"}))
	entered, resume := make(chan struct{}), make(chan struct{})
	u.onRestart = func() { close(entered); <-resume }
	done := make(chan error, 1)
	go func() { done <- m.Restart(ctx) }()
	<-entered
	defer func() { close(resume); check(t, <-done) }()
	read := make(chan error, 1)
	go func() {
		_, err := m.Info(ctx)
		read <- errors.Join(err, m.CheckIdle(i.ID))
	}()
	select {
	case err := <-read:
		check(t, err)
	case <-time.After(5 * time.Second):
		t.Fatal("查询状态和修改生产实例不应等转发入口重启")
	}
}

func TestAdopt(t *testing.T) {
	const restartError = "生产实例在新地址上没有启动成功，请看它的日志"
	for _, failure := range []string{"done", "prepare", "restart", "listen", "verify", "rollback", "occupied"} {
		t.Run(failure, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				ctx := t.Context()
				m, u, i := setup(t)
				previous := []string{"old"}
				check(t, m.Replace(ctx, i.ID, previous, nil, nil))
				var original Config
				if failure == "verify" || failure == "occupied" {
					original = Config{Listen: "127.0.0.1:8090", Enabled: true, KeyFile: m.defaultKey()}
					check(t, m.Configure(ctx, original))
				}
				check(t, m.Sync(ctx))
				check(t, u.StartUnit(ctx, i.UnitName, 0))
				originalBatch := u.instance.InvocationID
				u.fail = failure
				var resume chan struct{}
				if failure == "restart" || failure == "rollback" {
					// 新地址启动失败后，恢复原地址时才会调用 RestartUnit。
					resume = make(chan struct{})
					u.onRestart = func() { <-resume }
				}
				var calls []time.Duration
				start := time.Now()
				m.transport = roundTrip(func(r *http.Request) (*http.Response, error) {
					data, err := m.Store.GetSetting(ctx, "forward_adopt")
					var b adoptionBackup
					if err != nil || json.Unmarshal([]byte(data), &b) != nil || b.InstanceID != i.ID || b.RevisionID != i.CurrentRevisionID || b.InvocationID != originalBatch || b.Config != original || b.StartedAt != start.UnixMilli() || !slices.Equal(b.Models, previous) {
						t.Error("接过地址前没记下原设置和启动批次", err)
					}
					key, err := readKey(i.Config.APIKeyFile)
					if err != nil || r.URL.String() != "http://127.0.0.1:8200/v1/models" || r.Header.Get("Authorization") != "Bearer "+key {
						t.Error("验证请求的地址或密钥不符")
					}
					if m.CheckIdle(i.ID) == nil || m.Configure(ctx, Config{}) == nil || m.Adopt(ctx, i, "", nil) == nil || m.Replace(ctx, "two", previous, nil, map[string]string{"old": i.ID}) != ErrBusy {
						t.Error("接过地址期间允许修改")
					}
					body := `{"data":[{"id":"chat"}]}`
					calls = append(calls, time.Since(start))
					if failure == "verify" || failure == "occupied" || time.Since(start) < 2*time.Second {
						body = `{"data":[]}`
					}
					return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
				})
				check(t, m.Adopt(ctx, i, "127.0.0.1:8200", []string{"chat"}))
				synctest.Wait()
				switch failure {
				case "restart", "rollback":
					info, err := m.Info(ctx)
					close(resume)
					check(t, err)
					job := info.Adopt
					if job.State != "running" || job.Step != "rollback" || job.FailedStep != "restart" || job.Error != restartError {
						t.Fatal("退回期间应显示失败步骤和原因", job)
					}
				case "listen":
					time.Sleep(31 * time.Second)
				case "done":
					time.Sleep(2 * time.Second)
				case "verify":
					time.Sleep(10 * time.Second)
				case "occupied":
					time.Sleep(15 * time.Second)
				}
				synctest.Wait()
				info, err := m.Info(ctx)
				check(t, err)
				got, err := m.Instances.Get(ctx, i.ID)
				check(t, err)
				table, err := forward.ReadTable(m.paths().Table)
				check(t, err)
				job := info.Adopt
				if _, err := m.Store.GetSetting(ctx, "forward_adopt"); !errors.Is(err, sql.ErrNoRows) {
					t.Fatal("操作结束后仍有恢复记录", err)
				}
				if job.FinishedAt == 0 || m.CheckIdle(i.ID) != nil {
					t.Fatal(job)
				}
				if failure == "verify" && job.FinishedAt-job.StartedAt != 10000 {
					t.Fatal("验证一直失败时应在 10 秒后回退", job)
				}
				if failure == "done" {
					if !slices.Equal(calls, []time.Duration{0, 500 * time.Millisecond, time.Second, 1500 * time.Millisecond, 2 * time.Second}) {
						t.Fatal("没有等到模型列表缓存过期", calls)
					}
					if job.State != "done" || job.Step != "verify" || job.FailedStep != "" || job.Error != "" || !u.active || !u.enabled || got.Config.ListenPort != 18000 || table.Listen != job.Listen || table.KeyFile != i.Config.APIKeyFile || !slices.Equal(table.Targets[0].Models, []string{"chat"}) {
						t.Fatal(job, table)
					}
					return
				}
				want, failedStep := "rolled_back", failure
				if failure == "occupied" {
					failedStep = "verify"
					if job.FinishedAt-job.StartedAt != 15000 || !strings.HasSuffix(strings.Join(u.ops, ","), "stop,reload,instance,reload,enable,start") {
						t.Fatal("入口没有先交还地址再重新启动", u.ops, job)
					}
				}
				if failure == "rollback" {
					want, failedStep = "failed", "restart"
					if job.Error != restartError+"；恢复失败：生产实例启动失败" {
						t.Fatal(job)
					}
				} else if failure == "prepare" {
					if u.instance.ActiveState != "active" || u.instance.InvocationID != originalBatch || got.LastHealthyRevisionID != i.LastHealthyRevisionID {
						t.Fatal("准备失败重启了原生产实例", job)
					}
				} else if u.instance.ActiveState != "active" || got.LastHealthyRevisionID != got.CurrentRevisionID {
					t.Fatal("未恢复运行", job)
				}
				if job.State != want || job.Step != "rollback" || job.FailedStep != failedStep || job.Error == "" || u.active != original.Enabled || u.enabled != original.Enabled || got.Config.ListenPort != 8200 || info.Config != original || table.Listen != original.Listen || !slices.Equal(table.Targets[0].Models, previous) {
					t.Fatal(job, table)
				}
			})
		})
	}
}

func TestAdoptKeyAndOverlappingAddress(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx := t.Context()
		m, u, i := setup(t)
		check(t, u.StartUnit(ctx, i.UnitName, 0))
		batch := u.instance.InvocationID
		check(t, m.save(ctx, Config{Listen: "0.0.0.0:8200"}, "", nil))
		check(t, os.Chmod(i.Config.APIKeyFile, 0644))
		check(t, m.Adopt(ctx, i, "127.0.0.1:8200", []string{"chat"}))
		synctest.Wait()
		got, err := m.Instances.Get(ctx, i.ID)
		check(t, err)
		if got.CurrentRevisionID != i.CurrentRevisionID || u.instance.InvocationID != batch || !strings.Contains(m.Adoption().Error, "0600") {
			t.Fatal(m.Adoption())
		}
		check(t, os.Chmod(i.Config.APIKeyFile, 0600))
		m.transport = roundTrip(func(*http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"data":[{"id":"chat"}]}`))}, nil
		})
		check(t, m.Adopt(ctx, i, "127.0.0.1:8200", []string{"chat"}))
		synctest.Wait()
		if m.Adoption().State != "done" {
			t.Fatal(m.Adoption())
		}
	})
}

func TestAdoptRevisionChanged(t *testing.T) {
	ctx := t.Context()
	m, u, i := setup(t)
	check(t, m.Replace(ctx, i.ID, []string{"old"}, nil, nil))
	check(t, u.StartUnit(ctx, i.UnitName, 0))
	next := i.Config
	next.Description = "更新"
	updated, err := m.Instances.SaveConfig(ctx, i.ID, next, instance.SaveOptions{BaseRevisionID: i.CurrentRevisionID})
	check(t, err)
	if err := m.Adopt(ctx, i, "127.0.0.1:8200", []string{"chat"}); !errors.Is(err, ErrAdoptChanged) {
		t.Fatal("修订不一致时应拒绝接过地址", err)
	}
	if _, err := m.Store.GetSetting(ctx, "forward_adopt"); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal("修订不一致时不应写入接过地址记录", err)
	}
	got, err := m.Instances.Get(ctx, i.ID)
	check(t, err)
	models, err := m.ModelIDs(ctx, i.ID)
	check(t, err)
	cfg, err := LoadConfig(ctx, m.Store.DB())
	check(t, err)
	if m.Adoption() != nil || m.CheckIdle("") != nil || got.CurrentRevisionID != updated.CurrentRevisionID || got.Config.ListenPort != 8200 || !slices.Equal(models, []string{"old"}) || cfg.Enabled {
		t.Fatal("修订不一致时不应改动生产实例或统一端口状态", got, models, cfg)
	}
}

func TestRecoverInterruptedAdoption(t *testing.T) {
	for _, mode := range []string{"original", "changed", "failed"} {
		t.Run(mode, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				ctx := t.Context()
				m, u, i := setup(t)
				check(t, u.StartUnit(ctx, i.UnitName, 0))
				b := adoptionBackup{i.ID, i.CurrentRevisionID, u.instance.InvocationID, "127.0.0.1:8200", Config{Listen: "127.0.0.1:8001"}, []string{"old"}, time.Now().UnixMilli()}
				data, err := json.Marshal(b)
				check(t, err)
				check(t, m.Store.SetSetting(ctx, "forward_adopt", string(data)))
				c, err := m.Instances.ChangePort(ctx, i)
				check(t, err)
				c.Release()
				check(t, m.save(ctx, Config{Enabled: true, Listen: b.Listen, KeyFile: i.Config.APIKeyFile}, i.ID, []string{"chat"}))
				check(t, m.Sync(ctx))
				if mode != "original" {
					check(t, m.start(ctx))
					check(t, u.StartUnit(ctx, i.UnitName, 0))
				}
				if mode == "failed" {
					u.fail = "rollback"
				}
				before := u.instance.InvocationID
				m.tableMu.Lock()
				err = m.ReconcileOnStart(ctx)
				busy := m.CheckIdle(i.ID) == ErrBusy && m.CheckIdle("") == ErrBusy
				m.tableMu.Unlock()
				check(t, err)
				if !busy {
					t.Fatal("退回时允许修改")
				}
				synctest.Wait()
				job := m.Adoption()
				got, err := m.Instances.Get(ctx, i.ID)
				check(t, err)
				cfg, err := LoadConfig(ctx, m.Store.DB())
				check(t, err)
				table, err := forward.ReadTable(m.paths().Table)
				check(t, err)
				if cfg != b.Config || got.Config.ListenPort != 8200 || u.active || u.enabled || !slices.Equal(table.Targets[0].Models, b.Models) || m.CheckIdle(i.ID) != nil {
					t.Fatal(cfg, got, job)
				}
				if mode == "failed" {
					if job.State != "failed" || !strings.Contains(job.Error, "生产实例启动失败") {
						t.Fatal(job)
					}
					return
				}
				if job.State != "rolled_back" || job.Error != "本工具中途重启，已退回原来的地址" || job.StartedAt != b.StartedAt || (before == u.instance.InvocationID) != (mode == "original") || u.instance.ActiveState != "active" {
					t.Fatal(job, u.instance)
				}
				if _, err = m.Store.GetSetting(ctx, "forward_adopt"); !errors.Is(err, sql.ErrNoRows) {
					t.Fatal(err)
				}
			})
		})
	}
}

func TestFinishInterruptedEntryChanges(t *testing.T) {
	for _, action := range []string{"configure", "startup"} {
		t.Run(action, func(t *testing.T) {
			ctx := t.Context()
			m, u, _ := setup(t)
			cfg := Config{Enabled: true, Listen: "127.0.0.1:8001", KeyFile: m.defaultKey()}
			check(t, m.Configure(ctx, cfg))
			u.enabled, u.active = false, false
			check(t, m.ReconcileOnStart(ctx))
			if !u.active || !u.enabled {
				t.Fatal("未补完开启", u.ops)
			}
			cfg.Enabled = false
			for _, fail := range []string{"stop", "disable"} {
				u.fail = fail
				if err := m.Configure(ctx, cfg); err == nil {
					t.Fatal(fail)
				}
				saved, err := LoadConfig(ctx, m.Store.DB())
				check(t, err)
				if saved.Enabled != (fail == "stop") || saved.Enabled != u.active || !u.enabled {
					t.Fatal(saved, u.ops)
				}
			}
			u.fail = ""
			for _, active := range []bool{false, true} {
				u.active, u.enabled = active, !active
				if action == "configure" {
					check(t, m.Configure(ctx, cfg))
				} else {
					check(t, m.ReconcileOnStart(ctx))
				}
				if u.enabled || u.active {
					t.Fatal("未补完关闭", u.ops)
				}
			}
		})
	}
}

package instance

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/unitgen"
)

func (m *manager) EnableUnit(_ context.Context, name string) error {
	m.calls = append(m.calls, "enable "+name)
	p := m.props[name]
	p.UnitFileState = "enabled"
	m.props[name] = p
	return nil
}

func TestDeleteRefusesPendingSwitch(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	s := NewService(d)
	i, err := s.Create(ctx, cfg, "initial")
	check(t, err)
	check(t, d.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO switch_jobs(id,instance_id,source_unit,target_unit,listen_host,listen_port) VALUES('job',?,'original',?,'127.0.0.1',8200)`, i.ID, i.UnitName)
		return err
	}))
	m.calls = nil
	if err := s.Delete(ctx, i.ID); err == nil || !strings.Contains(err.Error(), "未完成的接管或恢复任务") || len(m.calls) != 0 {
		t.Fatal("删除前未检查切换任务", err, m.calls)
	}
	check(t, d.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`UPDATE switch_jobs SET finished_at=1 WHERE id='job'`)
		return err
	}))
	check(t, s.Delete(ctx, i.ID))
}

func TestDeleteRefusesTransitionOrJobBeforeAnyWrite(t *testing.T) {
	for _, tc := range []struct {
		state, job, owner string
		late              bool
	}{
		{"activating", "", "实例正在启动加载中，请等待启动完成后再删除", false},
		{"deactivating", "", "实例正在停止中，请等待停止完成后再删除", true},
		{"inactive", "waiting", "实例存在进行中的 systemd 作业，请等待完成后再删除", false},
		{"active", "running", "实例存在进行中的 systemd 作业，请等待完成后再删除", true},
	} {
		t.Run(tc.state, func(t *testing.T) {
			ctx := t.Context()
			d, m, cfg := setup(t)
			s := NewService(d)
			cfg.Autostart = true
			a, err := s.Create(ctx, cfg, "a")
			check(t, err)
			cfg.Name, cfg.StartOrder, cfg.ListenPort = "b", 2, 8201
			b, err := s.Create(ctx, cfg, "b")
			check(t, err)
			p := m.props[a.UnitName]
			p.ActiveState = tc.state
			if tc.late {
				p.ActiveState, p.MainPID = "active", 42
			}
			m.props[a.UnitName] = p
			first := true
			m.listJobs = func(_ context.Context, name string) ([]systemd.ActiveJob, error) {
				if name != a.UnitName {
					t.Fatal(name)
				}
				if first && tc.late {
					first = false
					return nil, nil
				}
				p.ActiveState = tc.state
				m.props[name] = p
				if tc.job != "" {
					return []systemd.ActiveJob{{Unit: name, State: tc.job}}, nil
				}
				return nil, nil
			}
			m.calls = nil
			err = s.Delete(ctx, a.ID)
			var conflict *ConflictError
			if !errors.As(err, &conflict) || conflict.Owner != tc.owner || slices.Contains(m.calls, "stop") || slices.Contains(m.calls, "verify") || slices.Contains(m.calls, "reload") {
				t.Fatalf("删除未在写入前拒绝: %v, %v", err, m.calls)
			}
			for _, i := range []Instance{a, b} {
				got, err := s.Get(ctx, i.ID)
				check(t, err)
				report, err := unitgen.InspectManualEdits(filepath.Join(m.dir, i.UnitName), i.LastUnitRev, i.LastUnitSHA256, nil)
				check(t, err)
				if report.HasEdits() || got.DeletedAt != nil || got.CurrentRevisionID != i.CurrentRevisionID || m.props[i.UnitName].UnitFileState != "enabled" {
					t.Fatal("冲突影响了生产实例或后继", i.UnitName, m.calls)
				}
			}
		})
	}
}

func TestDeleteRechecksAfterSavingIntent(t *testing.T) {
	for _, change := range []string{"pending-start", "activating", "replacement"} {
		t.Run(change, func(t *testing.T) {
			ctx := t.Context()
			d, m, cfg := setup(t)
			s := NewService(d)
			i, err := s.Create(ctx, cfg, "initial")
			check(t, err)
			m.props[i.UnitName] = systemd.UnitProperties{ActiveState: "active", MainPID: 42, InvocationID: "original"}
			m.calls = nil
			m.listJobs = func(_ context.Context, name string) ([]systemd.ActiveJob, error) {
				if intentCount(t, s) == 0 {
					return nil, nil
				}
				p := m.props[name]
				switch change {
				case "pending-start":
					return []systemd.ActiveJob{{Unit: name, Type: "start", State: "waiting"}}, nil
				case "activating":
					p.ActiveState = "activating"
				case "replacement":
					p.InvocationID = "external"
				}
				m.props[name] = p
				return nil, nil
			}
			var conflict *ConflictError
			err = s.Delete(ctx, i.ID)
			if !errors.As(err, &conflict) || intentCount(t, s) != 0 || slices.Contains(m.calls, "stop") || slices.Contains(m.calls, "start") || slices.Contains(m.calls, "reload") {
				t.Fatal(err, m.calls)
			}
			got, err := s.Get(ctx, i.ID)
			check(t, err)
			if got.DeletedAt != nil || read(t, filepath.Join(m.dir, i.UnitName)) == "" {
				t.Fatal("冲突后仍删除了实例或单元文件")
			}
		})
	}
}

type restoreManager struct {
	*manager
	fail bool
}

func (m restoreManager) ResetFailedUnit(ctx context.Context, name string) error {
	return resetManager{m.manager}.ResetFailedUnit(ctx, name)
}

func (m restoreManager) StartUnit(ctx context.Context, name string, _ time.Duration) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	m.calls = append(m.calls, "start")
	if m.fail {
		return errors.New("启动失败")
	}
	p := m.props[name]
	p.MainPID, p.ActiveState = 44, "active"
	m.props[name] = p
	return nil
}

func TestDeleteRollbackRestartsOriginal(t *testing.T) {
	for _, fail := range []bool{false, true} {
		ctx := t.Context()
		d, m, cfg := setup(t)
		d.Manager = restoreManager{m, fail}
		s := NewService(d)
		cfg.Autostart = true
		i, err := s.Create(ctx, cfg, "initial")
		check(t, err)
		m.props[i.UnitName] = systemd.UnitProperties{ActiveState: "active", MainPID: 42, UnitFileState: "enabled"}
		i.DeletedAt = new(int64(1))
		ch, err := s.planDelete(ctx, i)
		check(t, err)
		m.calls = nil
		commitErr := errors.New("数据库提交失败")
		err = s.publish(ctx, []*unitChange{ch}, func() error {
			return d.Store.Write(ctx, func(tx *sql.Tx) error {
				if _, err := tx.Exec(`UPDATE instances SET deleted_at=1 WHERE id=?`, i.ID); err != nil {
					return err
				}
				return commitErr
			})
		})
		if !errors.Is(err, commitErr) || strings.Contains(err.Error(), "自动恢复失败，请手动检查运行状态") != fail {
			t.Fatal(err)
		}
		got, err := s.Get(ctx, i.ID)
		check(t, err)
		p := m.props[i.UnitName]
		if got.DeletedAt != nil || read(t, ch.path) != string(ch.before) || p.UnitFileState != "enabled" || (p.ActiveState == "active") == fail || !slices.Equal(m.calls[len(m.calls)-7:], []string{"reload", "read", "enable " + i.UnitName, "reload", "read", "reset:" + i.UnitName, "start"}) {
			t.Fatal("未按顺序恢复定义、自启与运行状态", m.calls, p)
		}
	}
}

type canceledStopManager struct {
	restoreManager
	cancel  context.CancelFunc
	stopped bool
}

func (m canceledStopManager) StopUnit(ctx context.Context, name string, _ time.Duration) error {
	m.calls = append(m.calls, "stop")
	if m.stopped {
		m.props[name] = systemd.UnitProperties{ActiveState: "inactive"}
	}
	m.cancel()
	return ctx.Err()
}

func TestDeleteCanceledStopChecksOriginalProcess(t *testing.T) {
	for _, stopped := range []bool{true, false} {
		d, m, cfg := setup(t)
		ctx, cancel := context.WithCancel(t.Context())
		t.Cleanup(cancel)
		d.Manager = canceledStopManager{restoreManager{m, false}, cancel, stopped}
		s := NewService(d)
		i, err := s.Create(ctx, cfg, "initial")
		check(t, err)
		m.props[i.UnitName] = systemd.UnitProperties{ActiveState: "active", MainPID: 42}
		m.calls = nil
		if err = s.Delete(ctx, i.ID); !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
		got, err := s.Get(t.Context(), i.ID)
		check(t, err)
		p := m.props[i.UnitName]
		if got.DeletedAt != nil || p.ActiveState != "active" || (p.MainPID == 44) != stopped || slices.Contains(m.calls, "start") != stopped || !slices.Contains(m.calls[slices.Index(m.calls, "stop")+1:], "read") {
			t.Fatal("取消删除后没有按原进程实际状态恢复", p, m.calls)
		}
	}
}

func TestDeleteCanceledStopWaitsForJobBeforeRestoring(t *testing.T) {
	for _, finishes := range []bool{true, false} {
		d, m, cfg := setup(t)
		ctx, cancel := context.WithCancel(t.Context())
		t.Cleanup(cancel)
		d.Manager = canceledStopManager{restoreManager{m, false}, cancel, false}
		s := NewService(d)
		i, err := s.Create(ctx, cfg, "initial")
		check(t, err)
		m.props[i.UnitName] = systemd.UnitProperties{ActiveState: "active", MainPID: 42}
		checks := 0
		m.listJobs = func(check context.Context, name string) ([]systemd.ActiveJob, error) {
			if ctx.Err() == nil {
				return nil, nil
			}
			if check.Err() != nil || name != i.UnitName {
				t.Fatal("未独立核对原单元的作业")
			}
			checks++
			if checks == 2 {
				m.props[name] = systemd.UnitProperties{ActiveState: "inactive"}
			}
			if checks >= 2 && finishes {
				return nil, nil
			}
			return []systemd.ActiveJob{{Unit: name, Type: "stop", State: "running"}}, nil
		}
		err = s.Delete(ctx, i.ID)
		if !errors.Is(err, context.Canceled) || !errors.Is(err, systemd.ErrJobStateUncertain) || checks < 2 || slices.Contains(m.calls, "start") != finishes {
			t.Errorf("停服作业结束=%v，核对 %d 次，撤销删除异常: %v, %v", finishes, checks, err, m.calls)
		}
	}
}

func TestAutostartOrderPreservesConcurrentProbeReason(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	s := NewService(d)
	cfg.Args = []ArgEntry{{Flag: "-c", Value: "42"}}
	i, err := s.Create(ctx, cfg, "initial")
	check(t, err)
	v, err := d.Registry.Get(ctx, cfg.FrameworkVersionID)
	check(t, err)
	original := read(t, v.BinaryPath)
	for n, script := range []string{"#!/bin/sh\necho 'llama.cpp b2'\n", original} {
		m.duringVerify = func(string) {
			check(t, os.WriteFile(v.BinaryPath, []byte(script), 0700))
			_, err := d.Registry.Refresh(ctx, v.ID, false)
			check(t, err)
		}
		check(t, s.SetAutostartOrder(ctx, []AutostartOrderItem{{InstanceID: i.ID, Autostart: true, StartOrder: n + 1}}))
		got, err := s.Get(ctx, i.ID)
		check(t, err)
		if got.Config.StartOrder != n+1 || strings.Contains(got.NextStartBlockedReason, "-c") != (n == 0) {
			t.Fatalf("调整自启顺序覆盖了刷新结果: %d, %q", n, got.NextStartBlockedReason)
		}
	}
}

func TestAutostartOrderPreservesBlockedSuccessor(t *testing.T) {
	for _, mode := range []string{"restore", "reorder", "refresh"} {
		t.Run(mode, func(t *testing.T) {
			ctx := t.Context()
			d, m, cfg := setup(t)
			s := NewService(d)
			v, err := d.Registry.Get(ctx, cfg.FrameworkVersionID)
			check(t, err)
			probe := func(help string) {
				t.Helper()
				check(t, os.WriteFile(v.BinaryPath, []byte("#!/bin/sh\necho 'llama.cpp b12977\n"+help+"'\n"), 0700))
				_, err := d.Registry.Refresh(ctx, v.ID, false)
				check(t, err)
			}
			probe("--log-colors                            color logs")
			create := func(name string, order int) Instance {
				t.Helper()
				cfg.Name, cfg.Autostart, cfg.StartOrder, cfg.ListenPort = name, true, order, 8200+order
				i, err := s.Create(ctx, cfg, name)
				check(t, err)
				return i
			}
			a, b := create("a", 1), create("b", 3)
			cfg.Args = []ArgEntry{{Flag: "--log-colors"}}
			c := create("c", 4)
			path := filepath.Join(m.dir, c.UnitName)
			_, body, _ := strings.Cut(read(t, path), "\n")
			probe("")
			c, err = s.Get(ctx, c.ID)
			check(t, err)
			if !strings.Contains(c.NextStartBlockedReason, "--log-colors") || !strings.Contains(body, `"--log-colors"`+"\n") || !strings.Contains(body, "After=network-online.target "+b.UnitName+"\n") {
				t.Fatal("未模拟出旧版无值开关被阻断的情形", c.NextStartBlockedReason, body)
			}
			check(t, m.DisableUnit(ctx, b.UnitName))
			check(t, m.DisableUnit(ctx, c.UnitName))
			m.calls = nil
			wantAfter := "After=network-online.target " + a.UnitName
			switch mode {
			case "restore":
				lease, err := d.Locker.Acquire(ResourceKeys{InstanceIDs: []string{"@autostart", b.ID}, Units: []string{b.UnitName}}, "恢复原服务")
				check(t, err)
				defer lease.Release()
				check(t, d.Store.Write(ctx, func(tx *sql.Tx) error {
					_, err := tx.Exec(`UPDATE instances SET autostart=0 WHERE id=?`, b.ID)
					return err
				}))
				check(t, s.RefreshAutostartChainLocked(ctx, b.ID))
				check(t, s.RefreshAutostartChainLocked(ctx, b.ID)) // 重试不应多出修订。
			case "reorder":
				check(t, s.SetAutostartOrder(ctx, []AutostartOrderItem{{InstanceID: c.ID, Autostart: true, StartOrder: 2}}))
			case "refresh":
				wantAfter = "After=network-online.target"
				check(t, s.RefreshAutostartChain(ctx))
			}
			got, err := s.Get(ctx, c.ID)
			check(t, err)
			_, after, _ := strings.Cut(read(t, path), "\n")
			if after != strings.Replace(body, "After=network-online.target "+b.UnitName, wantAfter, 1) {
				t.Errorf("刷新没有只改写前驱: %s", after)
			}
			for _, name := range []string{b.UnitName, c.UnitName} {
				if m.props[name].UnitFileState != "disabled" || slices.Contains(m.calls, "enable "+name) || slices.Contains(m.calls, "disable "+name) {
					t.Errorf("刷新改动了 %s 的实际自启状态: %v", name, m.calls)
				}
			}
			report, err := unitgen.InspectManualEdits(path, got.LastUnitRev, got.LastUnitSHA256, nil)
			check(t, err)
			if report.HasEdits() || got.LastUnitRev != c.LastUnitRev+1 || got.CurrentRevisionID == c.CurrentRevisionID || got.NextStartBlockedReason != c.NextStartBlockedReason {
				t.Fatal("单元摘要、修订或阻断原因不符", report, got)
			}
		})
	}
}

func (m *manager) DisableUnit(_ context.Context, name string) error {
	m.calls = append(m.calls, "disable "+name)
	p := m.props[name]
	p.UnitFileState = "disabled"
	m.props[name] = p
	return nil
}

func TestAutostartChainAndDelete(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	s := NewService(d)
	cfg.ModelPath = filepath.Join(t.TempDir(), "model")
	check(t, os.WriteFile(cfg.ModelPath, []byte("weights"), 0600))
	a, err := s.Create(ctx, cfg, "a")
	check(t, err)
	cfg.Name = "b"
	cfg.ListenPort++
	cfg.Autostart = true
	cfg.StartOrder = 2
	b, err := s.Create(ctx, cfg, "b")
	check(t, err)
	path := filepath.Join(m.dir, b.UnitName)
	assertAfter := func(want string) {
		t.Helper()
		text := read(t, path)
		if strings.Contains(text, "Wants=") || !strings.Contains(text, "After=network-online.target"+want+"\n") {
			t.Fatal(text)
		}
	}
	if m.props[b.UnitName].UnitFileState != "enabled" || m.calls[len(m.calls)-1] != "reload" {
		t.Fatal("未开启自启")
	}
	check(t, s.SetAutostartOrder(ctx, []AutostartOrderItem{{InstanceID: a.ID, Autostart: true, StartOrder: 1}}))
	assertAfter(" " + a.UnitName)
	_, err = s.SaveConfig(ctx, b.ID, cfg, SaveOptions{})
	check(t, err)
	assertAfter(" " + a.UnitName)
	before := read(t, path)
	check(t, os.WriteFile(path, []byte(before+"# hand\n"), 0600))
	var edits *ManualEditError
	if err := s.SetAutostartOrder(ctx, []AutostartOrderItem{{InstanceID: a.ID}}); !errors.As(err, &edits) || m.props[a.UnitName].UnitFileState != "enabled" {
		t.Fatalf("后继手改未拦截: %v", err)
	}
	check(t, os.WriteFile(path, []byte(before), 0600))
	check(t, s.SetAutostartOrder(ctx, []AutostartOrderItem{{InstanceID: a.ID}}))
	assertAfter("")
	if m.props[a.UnitName].UnitFileState != "disabled" {
		t.Fatal("未禁用自启")
	}
	cfg = a.Config
	cfg.Autostart = true
	_, err = s.SaveConfig(ctx, a.ID, cfg, SaveOptions{})
	check(t, err)
	assertAfter(" " + a.UnitName)
	check(t, s.RefreshAutostartChain(ctx))
	assertAfter(" " + a.UnitName)
	// 切回原服务的任务先在 systemd 禁用托管实例，再让实例包刷新顺序。
	check(t, m.DisableUnit(ctx, a.UnitName))
	cfg.Args = []ArgEntry{{Flag: "-c", Value: "32"}}
	_, err = s.SaveConfig(ctx, a.ID, cfg, SaveOptions{Remote: true})
	check(t, err)
	check(t, s.RefreshAutostartChain(ctx))
	assertAfter("")
	if m.props[a.UnitName].UnitFileState != "disabled" {
		t.Fatal("刷新顺序重新启用了已恢复原服务的实例")
	}
	check(t, s.SetAutostartOrder(ctx, []AutostartOrderItem{{InstanceID: a.ID, Autostart: true}}))
	assertAfter(" " + a.UnitName)
	check(t, d.Store.InsertRequest(ctx, store.Request{InstanceID: a.ID, TaskID: 1, InvocationID: "run", FinishedTS: 10}))
	m.calls = nil
	check(t, s.Delete(ctx, a.ID))
	assertAfter("")
	if !slices.Contains(m.calls, "stop") || !slices.Contains(m.calls, "disable "+a.UnitName) || !slices.Contains(m.calls, "reload") {
		t.Fatal(m.calls)
	}
	if _, err := os.Stat(filepath.Join(m.dir, a.UnitName)); !os.IsNotExist(err) || read(t, cfg.ModelPath) != "weights" {
		t.Fatal("服务定义或模型删除错误")
	}
	list, err := s.List(ctx, false)
	check(t, err)
	all, err := s.List(ctx, true)
	check(t, err)
	rev, err := s.ListRevisions(ctx, a.ID)
	check(t, err)
	if len(list) != 1 || len(all) != 2 || len(rev) == 0 || all[0].DeletedAt == nil {
		t.Fatal("未保留历史记录或软删失败")
	}
	if _, err := s.Start(ctx, a.ID); err == nil {
		t.Fatal("已删除实例仍可启动")
	}
}

func TestSaveSharedPortOrder(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	s := NewService(d)
	a, e := s.Create(ctx, cfg, "first")
	check(t, e)
	cfg.Name = "later"
	cfg.ListenHost = "127.0.0.2" // 同一端口只能在不重叠的地址上创建。
	cfg.Autostart = true
	cfg.StartOrder = 2
	b, e := s.Create(ctx, cfg, "second")
	check(t, e)
	a.Config.Autostart = true
	_, e = s.SaveConfig(ctx, a.ID, a.Config, SaveOptions{Remote: true})
	check(t, e)
	if !strings.Contains(read(t, filepath.Join(m.dir, b.UnitName)), a.UnitName) {
		t.Fatal("共享端口的后继未更新")
	}
}

func TestDeleteUndoReloadOrder(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	s := NewService(d)
	cfg.Autostart = true
	a, err := s.Create(ctx, cfg, "first")
	check(t, err)
	path := filepath.Join(m.dir, a.UnitName)
	initial := read(t, path)
	a.DeletedAt = new(int64(1))
	for _, edited := range []bool{false, true} {
		ch, e := s.planDelete(ctx, a)
		check(t, e)
		want := initial
		if edited {
			want += "# unrelated edit\n"
			check(t, os.WriteFile(path, []byte(want), 0600))
		}
		m.calls = nil
		err = s.publish(ctx, []*unitChange{ch}, func() error { return errors.New("commit failed") })
		if err == nil || read(t, path) != want || !slices.Equal(m.calls[len(m.calls)-4:], []string{"reload", "read", "enable " + a.UnitName, "reload"}) || edited && strings.Count(err.Error(), "已被手工修改") != 1 {
			t.Fatal(m.calls, err)
		}
	}
}

func TestAutostartOrderRejectsStaleBatch(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	s := NewService(d)
	a, err := s.Create(ctx, cfg, "first")
	check(t, err)
	cfg.Name, cfg.ListenPort, cfg.Autostart = "later", 8201, true
	b, err := s.Create(ctx, cfg, "second")
	check(t, err)
	items := []AutostartOrderItem{
		{InstanceID: a.ID, BaseRevisionID: a.CurrentRevisionID, StartOrder: 1, Autostart: true},
		{InstanceID: b.ID, BaseRevisionID: b.CurrentRevisionID, StartOrder: 2, Autostart: true},
	}
	cfg.Autostart = false
	current, err := s.SaveConfig(ctx, b.ID, cfg, SaveOptions{})
	check(t, err)
	first, second := filepath.Join(m.dir, a.UnitName), filepath.Join(m.dir, b.UnitName)
	beforeA, beforeB := read(t, first), read(t, second)
	m.calls = nil
	if err := s.SetAutostartOrder(ctx, items); !errors.Is(err, ErrRevisionConflict) {
		t.Fatal(err)
	}
	got, err := s.Get(ctx, b.ID)
	check(t, err)
	if got.Config.Autostart || got.CurrentRevisionID != current.CurrentRevisionID || len(m.calls) != 0 || read(t, first) != beforeA || read(t, second) != beforeB {
		t.Fatal("旧页面提交改变了实例或服务定义", got, m.calls)
	}
	check(t, s.Delete(ctx, b.ID))
	if err := s.SetAutostartOrder(ctx, items); !errors.Is(err, ErrRevisionConflict) {
		t.Fatal("旧页面仍能提交已删除的实例", err)
	}
}

func TestDeleteRewritesAfterForFailedSuccessor(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	s := NewService(d)
	cfg.Autostart, cfg.StartOrder = true, 1
	a, err := s.Create(ctx, cfg, "a")
	check(t, err)
	v, err := d.Registry.Get(ctx, cfg.FrameworkVersionID)
	check(t, err)
	bin := filepath.Join(t.TempDir(), "llama-server")
	check(t, os.WriteFile(bin, []byte(read(t, v.BinaryPath)), 0700))
	v, err = d.Registry.Register(ctx, bin, nil)
	check(t, err)
	cfg.Name, cfg.StartOrder, cfg.ListenPort, cfg.FrameworkVersionID = "b", 2, 8201, v.ID
	b, err := s.Create(ctx, cfg, "b")
	check(t, err)
	path := filepath.Join(m.dir, b.UnitName)
	_, body, _ := strings.Cut(read(t, path), "\n")
	check(t, d.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec("UPDATE framework_versions SET probe_status='failed' WHERE id=?", v.ID)
		return err
	}))
	check(t, s.Delete(ctx, a.ID))
	_, after, _ := strings.Cut(read(t, path), "\n")
	if after == body || after != strings.Replace(body, "After=network-online.target "+a.UnitName, "After=network-online.target", 1) {
		t.Fatal(after)
	}
}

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

type restoreManager struct {
	*manager
	fail bool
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
		if got.DeletedAt != nil || read(t, ch.path) != string(ch.before) || p.UnitFileState != "enabled" || (p.ActiveState == "active") == fail || !slices.Equal(m.calls[len(m.calls)-5:], []string{"reload", "enable " + i.UnitName, "reload", "read", "start"}) {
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

func TestAutostartOrderPreservesConcurrentProbeReason(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	s := NewService(d)
	cfg.Args = []ArgEntry{{"-c", "42"}}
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
	cfg.Args = []ArgEntry{{"-c", "32"}}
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
		if err == nil || read(t, path) != want || !slices.Equal(m.calls[len(m.calls)-3:], []string{"reload", "enable " + a.UnitName, "reload"}) || edited && strings.Count(err.Error(), "已被手工修改") != 1 {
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

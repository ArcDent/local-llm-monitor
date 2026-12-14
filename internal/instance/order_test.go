package instance

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"local-llm-monitor/internal/store"
)

func (m *manager) EnableUnit(_ context.Context, name string) error {
	m.calls = append(m.calls, "enable "+name)
	p := m.props[name]
	p.UnitFileState = "enabled"
	m.props[name] = p
	return nil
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
	_, e = s.SaveConfig(ctx, a.ID, a.Config, SaveOptions{})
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

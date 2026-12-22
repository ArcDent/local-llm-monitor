package instance

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/unitgen"
)

func intentCount(t *testing.T, s *Service) int {
	t.Helper()
	var count int
	check(t, s.d.Store.DB().QueryRow("SELECT count(*) FROM unit_publish_intents").Scan(&count))
	return count
}

func TestPublishRollsBackAfterRenameSyncFailure(t *testing.T) {
	for _, mode := range []string{"publish", "publish-and-undo"} {
		t.Run(mode, func(t *testing.T) {
			ctx := t.Context()
			d, m, cfg := setup(t)
			s := NewService(d)
			i, err := s.Create(ctx, cfg, "initial")
			check(t, err)
			path := filepath.Join(m.dir, i.UnitName)
			before := read(t, path)
			writes := 0
			defer func() { writeUnit = unitgen.WriteUnit }()
			writeUnit = func(path string, data []byte) error {
				check(t, unitgen.WriteUnit(path, data))
				writes++
				if writes == 1 || mode == "publish-and-undo" {
					return unitgen.ErrRenameSync
				}
				return nil
			}
			cfg.ListenPort++
			_, err = s.SaveConfig(ctx, i.ID, cfg, SaveOptions{})
			if !errors.Is(err, unitgen.ErrRenameSync) || writes != 2 || read(t, path) != before {
				t.Fatal(err, writes)
			}
			want := 0
			if mode == "publish-and-undo" {
				want = 1
			}
			if got := intentCount(t, s); got != want {
				t.Fatal("对账记录数", got)
			}
		})
	}
}

type lostEnableReply struct {
	*manager
	applied    bool
	restoreErr error
}

func (m lostEnableReply) EnableUnit(ctx context.Context, name string) error {
	if m.applied {
		m.manager.EnableUnit(ctx, name)
	}
	return context.DeadlineExceeded
}

func (m lostEnableReply) DisableUnit(ctx context.Context, name string) error {
	if m.restoreErr != nil {
		return m.restoreErr
	}
	return m.manager.DisableUnit(ctx, name)
}

func TestPublishRestoresAutostartAfterLostReply(t *testing.T) {
	for _, mode := range []string{"applied", "unchanged", "restore-failed"} {
		t.Run(mode, func(t *testing.T) {
			ctx := t.Context()
			d, m, cfg := setup(t)
			i, err := NewService(d).Create(ctx, cfg, "initial")
			check(t, err)
			m.props[i.UnitName] = systemd.UnitProperties{UnitFileState: "disabled"}
			lost := lostEnableReply{manager: m, applied: mode != "unchanged"}
			if mode == "restore-failed" {
				lost.restoreErr = errors.New("恢复自启失败")
			}
			d.Manager = lost
			s := NewService(d)
			cfg.Autostart = true
			_, err = s.SaveConfig(ctx, i.ID, cfg, SaveOptions{})
			if !errors.Is(err, context.DeadlineExceeded) || slices.Contains(m.calls, "disable "+i.UnitName) != (mode == "applied") {
				t.Fatal(err, m.calls)
			}
			if lost.restoreErr != nil {
				if !errors.Is(err, lost.restoreErr) || intentCount(t, s) != 1 || m.props[i.UnitName].UnitFileState != "enabled" {
					t.Fatal(err, m.calls)
				}
				d.Manager = m
				check(t, NewService(d).ReconcileUnitsOnStart(ctx))
			}
			if intentCount(t, s) != 0 || m.props[i.UnitName].UnitFileState != "disabled" {
				t.Fatal(m.calls, m.props[i.UnitName])
			}
		})
	}
}

func TestReconcileSkipsUnwrittenAndMissingUnits(t *testing.T) {
	d, m, _ := setup(t)
	s := NewService(d)
	ctx := t.Context()
	_, _, err := s.saveIntent(ctx, []*unitChange{
		{next: Instance{ID: "new", UnitName: "new.service", LastUnitRev: 1, LastUnitSHA256: "planned"}, toggle: true},
		{next: Instance{ID: "missing", UnitName: "missing.service", DeletedAt: new(int64(1))}, wasEnabled: true},
	})
	check(t, err)
	check(t, s.ReconcileUnitsOnStart(ctx))
	if len(m.calls) != 0 || intentCount(t, s) != 0 {
		t.Fatal("没有原文件的记录不应操作 systemd", m.calls)
	}
}

func TestReconcileRestoresAutostartBeforeRemovingNewUnit(t *testing.T) {
	d, m, cfg := setup(t)
	ctx := t.Context()
	failure := errors.New("禁用自启失败")
	d.Manager = lostEnableReply{manager: m, applied: true, restoreErr: failure}
	s := NewService(d)
	cfg.Autostart = true
	name := s.d.UnitPrefix + cfg.Name + ".service"
	path := filepath.Join(m.dir, name)
	_, err := s.Create(ctx, cfg, "initial")
	if !errors.Is(err, failure) || intentCount(t, s) != 1 || read(t, path) == "" || m.props[name].UnitFileState != "enabled" {
		t.Fatal(err, m.calls)
	}
	d.Manager = m
	check(t, NewService(d).ReconcileUnitsOnStart(ctx))
	if _, err := os.Stat(path); !os.IsNotExist(err) || m.props[name].UnitFileState != "disabled" || intentCount(t, s) != 0 {
		t.Fatal(err, m.calls)
	}
}

func TestReconcileClosesRowsBeforeProcessingBatches(t *testing.T) {
	d, m, _ := setup(t)
	s := NewService(d)
	check(t, os.MkdirAll(m.dir, 0700))
	path := filepath.Join(m.dir, "test.service")
	for _, pair := range [][2]string{{"first", "second"}, {"second", "third"}} {
		ch := &unitChange{next: Instance{ID: "test", UnitName: "test.service", LastUnitSHA256: fileDigest([]byte(pair[1]))}, before: []byte(pair[0])}
		_, _, err := s.saveIntent(t.Context(), []*unitChange{ch})
		check(t, err)
	}
	check(t, os.WriteFile(path, []byte("third"), 0600))
	d.Store.DB().SetMaxOpenConns(1)
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	check(t, s.ReconcileUnitsOnStart(ctx))
	if read(t, path) != "first" || intentCount(t, s) != 0 {
		t.Fatal("未按倒序回退并清除两批记录")
	}
}

func TestReconcileUnitsOnStart(t *testing.T) {
	for _, mode := range []string{"published", "committed", "edited", "deleted"} {
		t.Run(mode, func(t *testing.T) {
			d, m, cfg := setup(t)
			ctx := t.Context()
			s := NewService(d)
			cfg.Autostart = true
			i, err := s.Create(ctx, cfg, "first")
			check(t, err)
			path := filepath.Join(m.dir, i.UnitName)
			before := read(t, path)
			var ch *unitChange
			override := path + ".d/extra.conf"
			if mode == "deleted" {
				m.props[i.UnitName] = systemd.UnitProperties{UnitFileState: "enabled", ActiveState: "active", MainPID: 42}
				i.DeletedAt = new(int64(1))
				ch, err = s.planDelete(ctx, i)
			} else {
				if mode == "published" {
					check(t, os.MkdirAll(filepath.Dir(override), 0700))
					check(t, os.WriteFile(override, []byte("# original"), 0600))
				}
				next := i
				next.Config.ListenPort++
				ch, err = s.planUnit(ctx, next, i, nil, true, false, SaveOptions{ForceOverwrite: true})
			}
			check(t, err)
			batch := []*unitChange{ch}
			func() {
				defer func() {
					if recover() != "power loss" {
						t.Fatal("未模拟断电")
					}
				}()
				check(t, s.publish(ctx, batch, func() error {
					if mode == "committed" {
						check(t, s.recordChanges(ctx, batch))
					}
					panic("power loss")
				}))
			}()
			want := before
			switch mode {
			case "committed":
				want = ch.content
			case "edited":
				want = "# manual"
				check(t, os.WriteFile(path, []byte(want), 0600))
			case "deleted":
				if _, e := os.Stat(path); !os.IsNotExist(e) {
					t.Fatal(e)
				}
			}
			m.calls = nil
			for range 2 {
				check(t, NewService(d).ReconcileUnitsOnStart(ctx))
			}
			var count int
			check(t, d.Store.DB().QueryRow("SELECT count(*) FROM unit_publish_intents").Scan(&count))
			actual, err := s.Get(ctx, i.ID)
			check(t, err)
			if read(t, path) != want || count != 0 || actual.DeletedAt != nil || slices.Contains(m.calls, "start") || mode == "committed" && len(m.calls) > 0 {
				t.Fatal(m.calls, count, actual)
			}
			if mode == "published" && read(t, override) != "# original" {
				t.Fatal("覆盖文件未恢复")
			}
			if mode == "deleted" && m.props[i.UnitName].UnitFileState != "enabled" {
				t.Fatal(m.calls)
			}
		})
	}
}

type editAfterDisable struct{ lostEnableReply }

func (m editAfterDisable) DisableUnit(ctx context.Context, name string) error {
	if err := m.lostEnableReply.DisableUnit(ctx, name); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(m.dir, name), []byte("# manual edit"), 0600)
}

func TestRemoveNewUnitRechecksAfterAutostart(t *testing.T) {
	for _, mode := range []string{"undo", "reconcile"} {
		t.Run(mode, func(t *testing.T) {
			d, m, cfg := setup(t)
			cfg.Autostart = true
			editor := editAfterDisable{lostEnableReply{manager: m, applied: true}}
			d.Manager = editor
			if mode == "reconcile" {
				d.Manager = lostEnableReply{manager: m, applied: true, restoreErr: errors.New("自启恢复失败")}
			}
			s := NewService(d)
			_, err := s.Create(t.Context(), cfg, "first")
			if !errors.Is(err, context.DeadlineExceeded) {
				t.Fatal(err)
			}
			if mode == "reconcile" {
				s.d.Manager = editor
				err = s.ReconcileUnitsOnStart(t.Context())
			}
			path := filepath.Join(m.dir, "llm-test-1.service")
			if err == nil || !strings.Contains(err.Error(), "未删除") || read(t, path) != "# manual edit" || intentCount(t, s) != 1 {
				t.Fatal("恢复自启时的手改或对账记录丢失", err, m.calls)
			}
			if err := s.ReconcileUnitsOnStart(t.Context()); err == nil || intentCount(t, s) != 1 {
				t.Fatal("再次对账不应清除未解决的手改记录", err)
			}
		})
	}
}

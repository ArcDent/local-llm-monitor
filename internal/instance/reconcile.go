package instance

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"time"

	"local-llm-monitor/internal/unitgen"
)

type overrideMove struct{ Backup, Digest string }
type unitIntent struct {
	ID, Unit, NewDigest        string
	Revision                   int
	Before                     []byte // nil 表示写入前没有文件，空文件编码为非 nil 的空切片。
	Delete, WasEnabled, Toggle bool
	Overrides                  map[string]overrideMove
}

func fileDigest(data []byte) string {
	if data == nil {
		return ""
	}
	return fmt.Sprintf("%x", sha256.Sum256(data))
}

func (s *Service) saveIntent(ctx context.Context, changes []*unitChange) (string, []unitIntent, error) {
	id := rand.Text()
	batch := make([]unitIntent, len(changes))
	for n, ch := range changes {
		i := ch.next
		u := unitIntent{ID: i.ID, Unit: i.UnitName, Revision: i.LastUnitRev, Before: ch.before, WasEnabled: ch.wasEnabled, Toggle: ch.toggle, Delete: i.DeletedAt != nil, Overrides: map[string]overrideMove{}}
		if !u.Delete {
			u.NewDigest = i.LastUnitSHA256
		}
		for _, path := range ch.overrides {
			data, err := os.ReadFile(path)
			if err != nil {
				return "", nil, err
			}
			u.Overrides[path] = overrideMove{path + ".disabled-" + id, fileDigest(data)}
		}
		batch[n] = u
	}
	data, err := json.Marshal(batch)
	if err != nil {
		return "", nil, err
	}
	err = s.d.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `INSERT INTO unit_publish_intents(id,payload_json,updated_at) VALUES(?,?,?)`, id, string(data), time.Now().UnixMilli())
		return err
	})
	return id, batch, err
}

func (s *Service) clearIntent(ctx context.Context, id string) error {
	return s.d.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, "DELETE FROM unit_publish_intents WHERE id=?", id)
		return err
	})
}

func (s *Service) removeNewUnit(ctx context.Context, path, expectedDigest string, toggled, wasEnabled bool) error {
	if toggled {
		// 自启应答丢失时，先重载再核对。删除定义后就不能再按名称恢复自启。
		if err := s.d.Manager.DaemonReload(ctx); err != nil {
			return err
		}
		if err := s.restoreEnabled(ctx, filepath.Base(path), wasEnabled); err != nil {
			return err
		}
	}
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return unitgen.SyncDir(filepath.Dir(path))
	}
	if err != nil {
		return err
	}
	if fileDigest(data) != expectedDigest {
		slog.Warn("回退期间单元文件已被手工修改，未删除，请在本机核对", "文件", path)
		return fmt.Errorf("回退期间单元文件 %s 已变更，未删除", path)
	}
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return err
	}
	return unitgen.SyncDir(filepath.Dir(path))
}

func (s *Service) ReconcileUnitsOnStart(ctx context.Context) error {
	rows, err := s.d.Store.DB().QueryContext(ctx, "SELECT id,payload_json FROM unit_publish_intents ORDER BY rowid DESC")
	if err != nil {
		return err
	}
	type intentRow struct {
		id  string
		raw []byte
	}
	var intents []intentRow
	for rows.Next() {
		var row intentRow
		if err := rows.Scan(&row.id, &row.raw); err != nil {
			rows.Close()
			return err
		}
		intents = append(intents, row)
	}
	if err := rows.Close(); err != nil {
		return err
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, row := range intents {
		var batch []unitIntent
		if err := json.Unmarshal(row.raw, &batch); err != nil {
			return err
		}
		if err := s.reconcileBatch(ctx, batch); err != nil {
			return err
		}
		if err := s.clearIntent(ctx, row.id); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) reconcileBatch(ctx context.Context, batch []unitIntent) error {
	var revert []unitIntent
	for _, u := range batch {
		var committed bool
		err := s.d.Store.DB().QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM instances WHERE id=? AND
   (deleted_at IS NOT NULL OR (?=0 AND (last_unit_rev>? OR (last_unit_rev=? AND last_unit_sha256=?)))))`, u.ID, u.Delete, u.Revision, u.Revision, u.NewDigest).Scan(&committed)
		if err != nil {
			return err
		}
		if committed {
			continue
		}
		path := filepath.Join(s.d.UnitDir, u.Unit)
		if u.Delete && u.Before == nil {
			slog.Warn("删除前没有单元文件可恢复，请在本机核对", "文件", path)
			continue
		}
		data, err := os.ReadFile(path)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		switch fileDigest(data) {
		case fileDigest(u.Before):
		case u.NewDigest:
			if u.Before == nil {
				err = s.removeNewUnit(ctx, path, u.NewDigest, u.Toggle, u.WasEnabled)
			} else {
				err = unitgen.WriteUnit(path, u.Before)
			}
			if err != nil {
				return err
			}
		default:
			slog.Warn("单元文件已被手工修改，未覆盖，请在本机核对", "文件", path)
			if u.Before == nil {
				return fmt.Errorf("回退期间单元文件 %s 已变更，未删除", path)
			}
			continue
		}
		restoredOverride := false
		for original, move := range u.Overrides {
			data, err := os.ReadFile(move.Backup)
			if os.IsNotExist(err) {
				continue
			}
			if err != nil {
				return err
			}
			if _, err := os.Lstat(original); !os.IsNotExist(err) || fileDigest(data) != move.Digest {
				slog.Warn("覆盖文件已被手工修改，未覆盖，请在本机核对", "文件", original, "备份", move.Backup)
				continue
			}
			if err := unitgen.Rename(move.Backup, original); err != nil {
				return err
			}
			restoredOverride = true
		}
		if u.Before == nil && data == nil && !restoredOverride {
			continue
		}
		revert = append(revert, u)
	}
	if len(revert) == 0 {
		return nil
	}
	if err := s.d.Manager.DaemonReload(ctx); err != nil {
		return err
	}
	// 删除途中断电只恢复定义与自启，不能推断用户仍希望启动进程。
	for _, u := range revert {
		if u.Before != nil && (u.Delete || u.Toggle) {
			if err := s.restoreEnabled(ctx, u.Unit, u.WasEnabled); err != nil {
				return err
			}
		}
	}
	return s.d.Manager.DaemonReload(ctx)
}

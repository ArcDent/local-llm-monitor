package entry

import (
	"context"
	"database/sql"
	"errors"
	"regexp"
	"strings"

	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/store"
)

type Model struct {
	ModelID      string `json:"model_id"`
	InstanceID   string `json:"instance_id"`
	Label        string `json:"label,omitempty"`
	InstanceName string `json:"-"`
}

type TakenError struct{ Taken []Model }

func (e *TakenError) Error() string {
	if len(e.Taken) == 0 {
		return "模型标识的归属已变化，请刷新后重新确认"
	}
	return "模型标识已被其他生产实例使用，请换一个或确认换给当前实例"
}

var validModel = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._/:-]{0,127}$`)
var ErrModelsChanged = errors.New("模型标识刚在别处改过，请重新读取后再提交")

func (m *Manager) ModelIDs(ctx context.Context, id string) ([]string, error) {
	return modelIDs(ctx, m.Store.DB(), id)
}

func modelIDs(ctx context.Context, db queryer, id string) ([]string, error) {
	rows, err := db.QueryContext(ctx, `SELECT model_id FROM model_ids WHERE instance_id=? ORDER BY position`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := []string{}
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		ids = append(ids, name)
	}
	return ids, rows.Err()
}

// 新建时预查占用；换归属时在写入事务里核对，并把原来的大小写写回 ids 供接口返回。
func (m *Manager) checkModels(ctx context.Context, db queryer, id string, ids []string, move map[string]string) error {
	m.adoptMu.Lock()
	reserved := m.reserved
	m.adoptMu.Unlock()
	owners := map[string]string{}
	for name, owner := range move {
		owners[strings.ToLower(name)] = owner
	}
	seen := map[string]bool{}
	taken := &TakenError{Taken: []Model{}}
	for pos, name := range ids {
		if !validModel.MatchString(name) {
			return errors.New("模型标识须以英文字母或数字开头，只能用英文字母、数字和 . _ - / :，最长 128 个字符")
		}
		k := strings.ToLower(name)
		if seen[k] {
			return errors.New("模型标识不能重复，只差大小写也算重复")
		}
		seen[k] = true
		if reserved[k] {
			return ErrBusy
		}
		var owner Model
		err := db.QueryRowContext(ctx, `SELECT m.model_id,i.id,`+store.InstanceLabel+`,i.name FROM model_ids m JOIN instances i ON i.id=m.instance_id WHERE m.model_id=?`, name).Scan(&owner.ModelID, &owner.InstanceID, &owner.Label, &owner.InstanceName)
		from, moving := owners[k]
		if errors.Is(err, sql.ErrNoRows) {
			if moving {
				return taken
			}
			continue
		}
		if err != nil {
			return err
		}
		if moving && from == owner.InstanceID {
			ids[pos] = owner.ModelID
		} else if moving || owner.InstanceID != id {
			taken.Taken = append(taken.Taken, owner)
		}
	}
	if len(taken.Taken) > 0 {
		return taken
	}
	return nil
}

func replace(tx *sql.Tx, id string, ids []string, move bool) error {
	if err := tx.QueryRow(`SELECT 1 FROM instances WHERE id=? AND deleted_at IS NULL`, id).Scan(new(int)); err != nil {
		return err
	}
	if _, err := tx.Exec(`DELETE FROM model_ids WHERE instance_id=?`, id); err != nil {
		return err
	}
	q := `INSERT INTO model_ids(model_id,instance_id,position) VALUES(?,?,?)`
	if move {
		q += ` ON CONFLICT(model_id) DO UPDATE SET instance_id=excluded.instance_id,position=excluded.position`
	}
	for pos, name := range ids {
		if _, err := tx.Exec(q, name, id, pos); err != nil {
			return err
		}
	}
	return nil
}

func (m *Manager) Replace(ctx context.Context, id string, ids, base []string, move map[string]string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.CheckIdle(id); err != nil {
		return err
	}
	return m.Store.Write(ctx, func(tx *sql.Tx) error {
		if base != nil {
			current, err := modelIDs(ctx, tx, id)
			if err != nil {
				return err
			}
			remaining := make(map[string]bool, len(current))
			for _, name := range current {
				remaining[strings.ToLower(name)] = true
			}
			for _, name := range base {
				delete(remaining, strings.ToLower(name))
			}
			if len(current) != len(base) || len(remaining) != 0 {
				return ErrModelsChanged
			}
		}
		if err := m.checkModels(ctx, tx, id, ids, move); err != nil {
			return err
		}
		return replace(tx, id, ids, len(move) > 0)
	})
}

func (m *Manager) CreateAndLaunch(ctx context.Context, cfg instance.InstanceConfig, summary string, ids []string, waitForFailure bool) (instance.Instance, instance.RuntimeStatus, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.checkModels(ctx, m.Store.DB(), "", ids, nil); err != nil {
		return instance.Instance{}, instance.RuntimeStatus{}, err
	}
	i, st, err := m.Instances.CreateWithLaunch(ctx, cfg, summary, waitForFailure)
	if err == nil {
		err = m.Store.Write(context.WithoutCancel(ctx), func(tx *sql.Tx) error { return replace(tx, i.ID, ids, false) })
	}
	return i, st, err
}

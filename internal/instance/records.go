package instance

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"local-llm-monitor/internal/store"
)

type Instance struct {
	ID, UnitName, DisplayName                string
	Config                                   InstanceConfig
	CurrentRevisionID, LastHealthyRevisionID string
	LastUnitRev                              int
	LastUnitSHA256, NextStartBlockedReason   string
	DeletedAt                                *int64
	CreatedAt, UpdatedAt                     int64
}

// Label 返回界面和提示里用的名字，没有设置显示名称时就是服务名。
func (i Instance) Label() string {
	if i.DisplayName != "" {
		return i.DisplayName
	}
	return i.Config.Name
}

type Revision struct {
	ID, InstanceID string
	RevNum         int
	Summary        string
	Config         InstanceConfig
	StartSucceeded bool
	CreatedAt      int64
}

const instanceQuery = `SELECT id,unit_name,name,framework_version_id,model_path,companion_paths_json,
 listen_host,listen_port,api_key_file,args_json,env_json,working_dir,restart_policy_json,
 autostart,start_order,source,original_unit_name,current_revision_id,COALESCE(last_healthy_revision_id,''),
 last_unit_rev,last_unit_sha256,COALESCE(next_start_blocked_reason,''),deleted_at,created_at,updated_at,
 COALESCE(description,''),COALESCE(documentation_json,'[]'),COALESCE(display_name,'') FROM instances`

func scanInstance(row interface{ Scan(...any) error }) (Instance, error) {
	var i Instance
	c := &i.Config
	var paths, args, env, policy, docs string
	err := row.Scan(&i.ID, &i.UnitName, &c.Name, &c.FrameworkVersionID, &c.ModelPath, &paths,
		&c.ListenHost, &c.ListenPort, &c.APIKeyFile, &args, &env, &c.WorkingDir, &policy, &c.Autostart, &c.StartOrder,
		&c.Source, &c.OriginalUnitName, &i.CurrentRevisionID, &i.LastHealthyRevisionID, &i.LastUnitRev, &i.LastUnitSHA256,
		&i.NextStartBlockedReason, &i.DeletedAt, &i.CreatedAt, &i.UpdatedAt, &c.Description, &docs, &i.DisplayName)
	if err != nil {
		return i, err
	}
	if docs == "" {
		docs = "[]"
	}
	for _, field := range []struct {
		data string
		dest any
	}{{paths, &c.CompanionPaths}, {args, &c.Args}, {env, &c.Env}, {policy, &c.RestartPolicy}, {docs, &c.Documentation}} {
		if err := json.Unmarshal([]byte(field.data), field.dest); err != nil {
			return i, err
		}
	}
	if len(c.Documentation) == 0 {
		c.Documentation = nil
	}
	return i, nil
}

func (s *Service) Get(ctx context.Context, id string) (Instance, error) {
	return scanInstance(s.d.Store.DB().QueryRowContext(ctx, instanceQuery+" WHERE id=?", id))
}

const maxDisplayName = 40

// SetDisplayName 只改界面上的名字，不产生修订，也不动单元文件和正在运行的进程。传空或服务名就是恢复成服务名。
func (s *Service) SetDisplayName(ctx context.Context, id, name string) (Instance, error) {
	name = strings.TrimSpace(name)
	if utf8.RuneCountInString(name) > maxDisplayName {
		return Instance{}, fmt.Errorf("显示名称最长 %d 个字", maxDisplayName)
	}
	if strings.ContainsFunc(name, func(r rune) bool { return unicode.IsControl(r) || r == '\u2028' || r == '\u2029' }) {
		return Instance{}, errors.New("显示名称不能有换行等控制字符")
	}
	if name != "" && !strings.ContainsFunc(name, func(r rune) bool {
		return unicode.Is(unicode.L, r) || unicode.Is(unicode.N, r) || unicode.Is(unicode.P, r) || unicode.Is(unicode.S, r)
	}) {
		return Instance{}, errors.New("显示名称不能全是看不见的字符")
	}
	err := s.d.Store.Write(ctx, func(tx *sql.Tx) error {
		i, err := scanInstance(tx.QueryRowContext(ctx, instanceQuery+" WHERE id=? AND deleted_at IS NULL", id))
		if err != nil {
			return err
		}
		i.DisplayName = name
		if name == i.Config.Name {
			i.DisplayName = ""
		}
		if err := checkLabel(ctx, tx, i); err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, "UPDATE instances SET display_name=? WHERE id=?", i.DisplayName, id)
		return err
	})
	if err != nil {
		return Instance{}, err
	}
	return s.Get(ctx, id)
}

func checkLabel(ctx context.Context, tx *sql.Tx, i Instance) error {
	var taken bool
	if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM instances WHERE deleted_at IS NULL AND id<>? AND `+store.InstanceLabel+`=?)`, i.ID, i.Label()).Scan(&taken); err != nil {
		return err
	}
	if taken {
		return &ConflictError{Owner: fmt.Sprintf("已经有生产实例显示为「%s」，请换一个名称", i.Label())}
	}
	return nil
}

func (s *Service) GetByName(ctx context.Context, name string) (Instance, error) {
	return scanInstance(s.d.Store.DB().QueryRowContext(ctx, instanceQuery+" WHERE name=? AND deleted_at IS NULL", name))
}

func (s *Service) List(ctx context.Context, includeDeleted bool) ([]Instance, error) {
	q := instanceQuery
	if !includeDeleted {
		q += " WHERE deleted_at IS NULL"
	}
	rows, err := s.d.Store.DB().QueryContext(ctx, q+" ORDER BY start_order,name")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []Instance{}
	for rows.Next() {
		i, err := scanInstance(rows)
		if err != nil {
			return nil, err
		}
		list = append(list, i)
	}
	return list, rows.Err()
}

func (s *Service) RevisionInfo(ctx context.Context, revisionID string) (number int, createdAt int64, err error) {
	err = s.d.Store.DB().QueryRowContext(ctx, `SELECT rev_num,created_at FROM revisions WHERE id=?`, revisionID).Scan(&number, &createdAt)
	return
}

func (s *Service) ListRevisions(ctx context.Context, id string) ([]Revision, error) {
	rows, err := s.d.Store.DB().QueryContext(ctx, `SELECT id,instance_id,rev_num,summary,config_json,start_succeeded,created_at
 FROM revisions WHERE instance_id=? ORDER BY rev_num DESC`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []Revision{}
	for rows.Next() {
		var r Revision
		var data string
		if err := rows.Scan(&r.ID, &r.InstanceID, &r.RevNum, &r.Summary, &data, &r.StartSucceeded, &r.CreatedAt); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(data), &r.Config); err != nil {
			return nil, err
		}
		list = append(list, r)
	}
	return list, rows.Err()
}

var ErrFrameworkChanged = errors.New("所选框架版本已重新探测，请刷新并检查启动参数后再保存")

func checkPendingSwitch(ctx context.Context, db interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}, id string) error {
	var pending int
	if err := db.QueryRowContext(ctx, `SELECT COUNT(1) FROM switch_jobs WHERE instance_id=? AND finished_at IS NULL`, id).Scan(&pending); err != nil {
		return err
	}
	if pending > 0 {
		return errors.New("该生产实例存在未完成的接管或恢复任务，请等待完成后再删除")
	}
	return nil
}

func (s *Service) recordChanges(ctx context.Context, changes []*unitChange) error {
	return s.d.Store.Write(ctx, func(tx *sql.Tx) error {
		for _, ch := range changes {
			i := ch.next
			if ch.validatedAt != nil && ch.spec != nil && ch.spec.RuntimeConfigBase != "" {
				// 准备模型会替换同一路径的文件，但不会改变框架版本的更新时间。
				v, err := s.d.Registry.Get(ctx, i.Config.FrameworkVersionID)
				if err != nil {
					return err
				}
				current, err := s.unitSpec(i, v, nil)
				if err != nil || current.RuntimeConfigBase != ch.spec.RuntimeConfigBase || !slices.Equal(current.Env, ch.spec.Env) {
					return ErrRevisionConflict
				}
			}
			if i.DeletedAt != nil {
				if err := checkPendingSwitch(ctx, tx, i.ID); err != nil {
					return err
				}
				if _, err := tx.ExecContext(ctx, "UPDATE instances SET deleted_at=?,updated_at=?,autostart=0 WHERE id=?", *i.DeletedAt, *i.DeletedAt, i.ID); err != nil {
					return err
				}
			} else if err := recordRevision(ctx, tx, i, ch.summary, ch.validatedAt, ch.validatedAt == nil); err != nil {
				return err
			}
		}
		return nil
	})
}

func RecordRevision(ctx context.Context, tx *sql.Tx, i Instance, summary string) error {
	return recordRevision(ctx, tx, i, summary, nil, false)
}

func recordRevision(ctx context.Context, tx *sql.Tx, i Instance, summary string, validatedAt *int64, orderOnly bool) error {
	c := i.Config
	var status string
	var updatedAt int64
	if err := tx.QueryRowContext(ctx, "SELECT probe_status,updated_at FROM framework_versions WHERE id=?", c.FrameworkVersionID).Scan(&status, &updatedAt); err != nil {
		return err
	}
	if validatedAt != nil && updatedAt != *validatedAt {
		return ErrFrameworkChanged
	}
	if !orderOnly && status != "ready" {
		return errors.New("所选框架版本未就绪")
	}
	if i.LastUnitRev == 1 {
		// 准备服务期间别的实例可能刚改成这个名字，写入前再查一次。
		if err := checkLabel(ctx, tx, i); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, "INSERT INTO instances(id,name,unit_name,created_at) VALUES(?,?,?,?)", i.ID, c.Name, i.UnitName, i.CreatedAt); err != nil {
			return err
		}
	}
	var snapshot, paths, args, env, policy, docs string
	docList := c.Documentation
	if docList == nil {
		docList = []string{}
	}
	for _, field := range []struct {
		value  any
		output *string
	}{
		{c, &snapshot}, {c.CompanionPaths, &paths}, {c.Args, &args}, {c.Env, &env}, {c.RestartPolicy, &policy}, {docList, &docs},
	} {
		b, err := json.Marshal(field.value)
		if err != nil {
			return err
		}
		*field.output = string(b)
	}
	var maxRev int
	if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(rev_num), 0) FROM revisions WHERE instance_id=?`, i.ID).Scan(&maxRev); err != nil {
		return err
	}
	revNum := maxRev + 1
	if i.LastUnitRev > revNum {
		revNum = i.LastUnitRev
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO revisions(id,instance_id,rev_num,summary,config_json,start_succeeded,created_at)
 VALUES(?,?,?,?,?,0,?)`, i.CurrentRevisionID, i.ID, revNum, summary, snapshot, i.UpdatedAt); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `UPDATE instances SET framework_version_id=?,model_path=?,companion_paths_json=?,
 listen_host=?,listen_port=?,api_key_file=?,args_json=?,env_json=?,working_dir=?,restart_policy_json=?,
 autostart=?,start_order=?,source=?,original_unit_name=?,current_revision_id=?,last_unit_rev=?,last_unit_sha256=?,
 next_start_blocked_reason=CASE WHEN ? THEN next_start_blocked_reason ELSE ? END,updated_at=?,description=?,documentation_json=? WHERE id=?`,
		c.FrameworkVersionID, c.ModelPath, paths, c.ListenHost, c.ListenPort, c.APIKeyFile, args, env, c.WorkingDir, policy,
		c.Autostart, c.StartOrder, c.Source, c.OriginalUnitName, i.CurrentRevisionID, i.LastUnitRev, i.LastUnitSHA256,
		orderOnly, i.NextStartBlockedReason, i.UpdatedAt, c.Description, docs, i.ID)
	return err
}

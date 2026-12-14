package takeover

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"local-llm-monitor/internal/instance"
)

type SwitchJob struct {
	ID, ProposalID, Direction, SourceUnit, TargetUnit, InstanceID string
	SourceWasEnabled                                              bool
	ListenHost                                                    string
	ListenPort                                                    int
	State, Step, ErrorMessage, TailLogs                           string
	CreatedAt, UpdatedAt                                          int64
	FinishedAt                                                    *int64
}

const jobsSQL = `SELECT id,coalesce(proposal_id,''),direction,source_unit,target_unit,coalesce(instance_id,''),source_was_enabled,
 listen_host,listen_port,state,step,coalesce(error_message,''),coalesce(tail_logs,''),created_at,updated_at,finished_at FROM switch_jobs`

func scanJob(row interface{ Scan(...any) error }) (SwitchJob, error) {
	var j SwitchJob
	err := row.Scan(&j.ID, &j.ProposalID, &j.Direction, &j.SourceUnit, &j.TargetUnit, &j.InstanceID,
		&j.SourceWasEnabled, &j.ListenHost, &j.ListenPort, &j.State, &j.Step, &j.ErrorMessage, &j.TailLogs,
		&j.CreatedAt, &j.UpdatedAt, &j.FinishedAt)
	return j, err
}

func (s *Switcher) GetJob(ctx context.Context, id string) (SwitchJob, error) {
	return scanJob(s.Store.DB().QueryRowContext(ctx, jobsSQL+" WHERE id=?", id))
}

func (s *Switcher) ListJobs(ctx context.Context) ([]SwitchJob, error) { return s.jobs(ctx, "") }
func (s *Switcher) jobs(ctx context.Context, where string) ([]SwitchJob, error) {
	rows, err := s.Store.DB().QueryContext(ctx, jobsSQL+where+" ORDER BY created_at DESC")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var list []SwitchJob
	for rows.Next() {
		j, e := scanJob(rows)
		if e != nil {
			return nil, e
		}
		list = append(list, j)
	}
	return list, rows.Err()
}

type operation struct {
	*Switcher
	SwitchJob
	i               instance.Instance
	original        instance.InstanceConfig
	originalEnabled bool
	lease           *instance.OpLease
}

// 还原本次接管时的对外配置，不能用后来保存的托管端口、模型和鉴权文件。
func (o *operation) loadOriginal(ctx context.Context) error {
	var snapshot string
	err := o.Store.DB().QueryRowContext(ctx, `SELECT p.snapshot_json,j.source_was_enabled FROM switch_jobs j
 JOIN takeover_proposals p ON p.id=j.proposal_id WHERE j.instance_id=? AND j.direction='switch' AND j.state='completed'
 ORDER BY j.finished_at DESC LIMIT 1`, o.InstanceID).Scan(&snapshot, &o.originalEnabled)
	if err != nil {
		return err
	}
	var preview TakeoverPreview
	if err = json.Unmarshal([]byte(snapshot), &preview); err != nil {
		return err
	}
	if preview.Config.OriginalUnitName != o.TargetUnit {
		return errors.New("原服务与接管记录不符")
	}
	o.original = preview.Config
	o.ListenHost, o.ListenPort = o.original.ListenHost, o.original.ListenPort
	return nil
}

func (o *operation) insert(ctx context.Context) error {
	p, err := o.Manager.GetUnitProperties(ctx, o.SourceUnit)
	if err != nil {
		return errors.New("无法确认来源服务状态")
	}
	if target, e := o.Manager.GetUnitProperties(ctx, o.TargetUnit); e == nil && (target.ActiveState == "active" || target.ActiveState == "activating") {
		return errors.New("目标服务已在运行，不能重复切换")
	}
	o.SourceWasEnabled = strings.HasPrefix(p.UnitFileState, "enabled")
	if o.Direction == "restore" {
		o.SourceWasEnabled = o.SourceWasEnabled && o.i.Config.Autostart
	}
	o.State = "running"
	o.Step = "prepare"
	o.CreatedAt = time.Now().UnixMilli()
	o.UpdatedAt = o.CreatedAt
	return o.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `INSERT INTO switch_jobs(id,proposal_id,direction,source_unit,target_unit,instance_id,
 source_was_enabled,listen_host,listen_port,state,step,created_at,updated_at)
 VALUES(?,nullif(?,''),?,?,?,nullif(?,''),?,?,?,?,?,?,?)`,
			o.ID, o.ProposalID, o.Direction, o.SourceUnit, o.TargetUnit, o.InstanceID,
			o.SourceWasEnabled, o.ListenHost, o.ListenPort, o.State, o.Step, o.CreatedAt, o.UpdatedAt)
		return err
	})
}

func (o *operation) step(ctx context.Context, name string) error {
	o.Step = name
	o.UpdatedAt = time.Now().UnixMilli()
	return o.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, "UPDATE switch_jobs SET step=?,error_message=?,updated_at=? WHERE id=?", name, o.ErrorMessage, o.UpdatedAt, o.ID)
		return err
	})
}

// 在停止来源之前保存已校验的修订，让重启对账能找到同一份配置。
func (o *operation) record(ctx context.Context) error {
	i := &o.i
	i.CurrentRevisionID = rand.Text()
	i.UpdatedAt = time.Now().UnixMilli()
	if i.LastUnitRev == 1 {
		i.CreatedAt = i.UpdatedAt
	}
	i.NextStartBlockedReason = ""
	err := o.Store.Write(ctx, func(tx *sql.Tx) error {
		if e := instance.RecordRevision(ctx, tx, *i, "接管原服务"); e != nil {
			return e
		}
		_, e := tx.ExecContext(ctx, "UPDATE switch_jobs SET instance_id=? WHERE id=?", i.ID, o.ID)
		return e
	})
	if err == nil {
		o.InstanceID = i.ID
	}
	return err
}

func (o *operation) refreshChain(ctx context.Context) error {
	if err := o.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, "UPDATE instances SET autostart=0,updated_at=? WHERE id=?", time.Now().UnixMilli(), o.InstanceID)
		return err
	}); err != nil {
		return err
	}
	if !o.SourceWasEnabled && !o.i.Config.Autostart {
		return nil
	}
	return o.Instances.RefreshAutostartChainLocked(ctx, o.InstanceID)
}

func (o *operation) finish(ctx context.Context, state string) error {
	now := time.Now().UnixMilli()
	err := o.Store.Write(ctx, func(tx *sql.Tx) error {
		if state == "rolled_back" && o.Direction == "restore" {
			if _, e := tx.ExecContext(ctx, "UPDATE instances SET autostart=?,updated_at=? WHERE id=?", o.SourceWasEnabled, now, o.InstanceID); e != nil {
				return e
			}
		}
		if state == "completed" && o.Direction == "switch" {
			c := o.i.Config
			c.Autostart = true
			if _, e := tx.ExecContext(ctx, "UPDATE revisions SET start_succeeded=1,config_json=? WHERE id=?", encoded(c), o.i.CurrentRevisionID); e != nil {
				return e
			}
			if _, e := tx.ExecContext(ctx, "UPDATE instances SET autostart=1,last_healthy_revision_id=current_revision_id,updated_at=? WHERE id=?", now, o.InstanceID); e != nil {
				return e
			}
		}
		_, e := tx.ExecContext(ctx, `UPDATE switch_jobs SET state=?,step=?,error_message=?,tail_logs=?,updated_at=?,finished_at=? WHERE id=?`,
			state, o.Step, o.ErrorMessage, o.TailLogs, now, now, o.ID)
		return e
	})
	if err == nil {
		o.State = state
		o.FinishedAt = &now
		o.UpdatedAt = now
	}
	return err
}

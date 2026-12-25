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
	recovering      bool
	lease           *instance.OpLease
}

// 还原本次接管时的对外配置，不能用后来保存的托管端口、模型和鉴权文件。
func (o *operation) loadOriginal(ctx context.Context) error {
	var snapshot string
	err := o.Store.DB().QueryRowContext(ctx, `SELECT p.snapshot_json,j.source_was_enabled FROM switch_jobs j
 JOIN takeover_proposals p ON p.id=j.proposal_id WHERE j.instance_id=? AND j.direction='switch' AND j.state='completed'
 ORDER BY j.finished_at DESC,j.rowid DESC LIMIT 1`, o.InstanceID).Scan(&snapshot, &o.originalEnabled)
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

func (o *operation) checkSwitch(ctx context.Context, switchID string) error {
	var latest string
	err := o.Store.DB().QueryRowContext(ctx, `SELECT id FROM switch_jobs WHERE instance_id=?
 AND state='completed'
 ORDER BY finished_at DESC,rowid DESC LIMIT 1`, o.InstanceID).Scan(&latest)
	if err != nil {
		return err
	}
	if latest != switchID {
		return &instance.ConflictError{Owner: "这次切换已经恢复过，或者之后又切换过，请选最近一次切换"}
	}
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

// 自启变更另存修订，不改磁盘上的服务定义、文件修订号和下次启动阻断原因。
func (o *operation) recordAutostart(ctx context.Context, tx *sql.Tx, next *instance.Instance, state string, now int64) error {
	var enabled, healthy bool
	var summary string
	switch {
	case o.Direction == "switch" && state == "completed":
		enabled, healthy = true, true
		summary = "接管切换完成并开启开机自启"
	case o.Direction == "restore" && state == "completed":
		summary = "恢复原服务后关闭开机自启"
	case o.Direction == "restore" && state == "rolled_back":
		enabled = o.SourceWasEnabled
		summary = "回退后还原生产实例的开机自启设置"
	default:
		return nil
	}
	var snapshot string
	var current bool
	if err := tx.QueryRowContext(ctx, `SELECT i.autostart,r.config_json FROM instances i
 JOIN revisions r ON r.id=i.current_revision_id WHERE i.id=?`, next.ID).Scan(&current, &snapshot); err != nil {
		return err
	}
	if !healthy && current == enabled {
		return nil
	}
	var config instance.InstanceConfig
	if err := json.Unmarshal([]byte(snapshot), &config); err != nil {
		return err
	}
	config.Autostart = enabled
	next.Config = config
	next.CurrentRevisionID = rand.Text()
	next.UpdatedAt = now
	if _, err := tx.ExecContext(ctx, `INSERT INTO revisions(id,instance_id,rev_num,summary,config_json,start_succeeded,created_at)
 SELECT ?,?,MAX(rev_num)+1,?,?,?,? FROM revisions WHERE instance_id=?`,
		next.CurrentRevisionID, next.ID, summary, encoded(next.Config), healthy, now, next.ID); err != nil {
		return err
	}
	if healthy {
		next.LastHealthyRevisionID = next.CurrentRevisionID
	}
	if _, err := tx.ExecContext(ctx, `UPDATE instances SET autostart=?,current_revision_id=?,
 last_healthy_revision_id=CASE WHEN ? THEN ? ELSE last_healthy_revision_id END,updated_at=? WHERE id=?`,
		enabled, next.CurrentRevisionID, healthy, next.CurrentRevisionID, now, next.ID); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `INSERT INTO settings(key,value,updated_at) VALUES(?,?,?)
 ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`,
		pendingRefreshPrefix+o.ID, encoded(map[string]string{"instance_id": next.ID, "job_id": o.ID}), now)
	return err
}

func (o *operation) saveAutostart(ctx context.Context, state string) error {
	next := o.i
	if err := o.Store.Write(ctx, func(tx *sql.Tx) error {
		return o.recordAutostart(ctx, tx, &next, state, time.Now().UnixMilli())
	}); err != nil {
		return err
	}
	o.i = next
	return nil
}

func (o *operation) finish(ctx context.Context, state string) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	now := time.Now().UnixMilli()
	next := o.i
	err := o.Store.Write(ctx, func(tx *sql.Tx) error {
		// 刷新后继前的写入可能超时，终态和自启修订必须一起提交。
		if e := o.recordAutostart(ctx, tx, &next, state, now); e != nil {
			return e
		}
		_, e := tx.ExecContext(ctx, `UPDATE switch_jobs SET state=?,step=?,error_message=?,tail_logs=?,updated_at=?,finished_at=? WHERE id=?`,
			state, o.Step, o.ErrorMessage, o.TailLogs, now, now, o.ID)
		return e
	})
	if err == nil {
		o.i = next
		o.State = state
		o.FinishedAt = &now
		o.UpdatedAt = now
	}
	return err
}

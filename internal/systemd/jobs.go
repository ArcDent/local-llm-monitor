package systemd

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync/atomic"
	"time"
)

var ErrJobStateUncertain = errors.New("systemd 作业状态待核对")

func pending(state string) bool { return state == "waiting" || state == "running" }

func (m *manager) ListUnitJobs(ctx context.Context, name string) ([]ActiveJob, error) {
	ctx, cancel := withDefaultTimeout(ctx, defaultCallTimeout)
	defer cancel()
	jobs, err := m.conn.ListJobsContext(ctx)
	if err != nil {
		return nil, err
	}
	var active []ActiveJob
	for _, j := range jobs {
		if j.Unit == name && pending(j.Status) {
			active = append(active, ActiveJob{ID: j.Id, Unit: j.Unit, Type: j.JobType, State: j.Status})
		}
	}
	return active, nil
}

func (m *manager) StartUnit(ctx context.Context, name string, timeout time.Duration) error {
	return m.runJob(ctx, name, timeout, "start", m.conn.StartUnitContext)
}

func (m *manager) RestartUnit(ctx context.Context, name string, timeout time.Duration) error {
	return m.runJob(ctx, name, timeout, "restart", m.conn.RestartUnitContext)
}

func (m *manager) StopUnit(ctx context.Context, name string, timeout time.Duration) error {
	return m.runJob(ctx, name, timeout, "stop", m.conn.StopUnitContext)
}

type submitJob func(context.Context, string, string, chan<- string) (int, error)

type submittedJob struct {
	id           uint32
	unit, action string
	connGen      uint64
}

func (m *manager) runJob(ctx context.Context, name string, timeout time.Duration, action string, submit submitJob) error {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return err
	}

	// 超时后的迟到信号也不能阻塞分发。
	done := make(chan string, 1)
	job := submittedJob{unit: name, action: action, connGen: atomic.LoadUint64(&m.connGen)}
	id, err := submit(ctx, name, "replace", done)
	if err != nil {
		cause := fmt.Errorf("提交 %s 作业: %w", name, err)
		if ctx.Err() != nil && !errors.Is(err, ctx.Err()) {
			cause = errors.Join(cause, ctx.Err())
		}
		if errors.Is(cause, context.Canceled) || errors.Is(cause, context.DeadlineExceeded) {
			return m.reconcileJob(ctx, job, cause)
		}
		return cause
	}
	job.id = uint32(id)
	target := "active"
	if action == "stop" {
		target = "inactive"
	}
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		var result string
		select {
		case <-ctx.Done():
			return m.reconcileJob(ctx, job, fmt.Errorf("等待 %s 作业 %d: %w", name, id, ctx.Err()))
		case result = <-done:
		case <-tick.C:
			result = m.pollJob(ctx, name, target)
			// 读属性期间收到的作业结果优先于旧进程的状态。
			select {
			case result = <-done:
			default:
				if result == "" {
					continue
				}
			}
		}
		if result != "done" {
			return fmt.Errorf("%s 作业 %d: %s", name, id, result)
		}
		return nil
	}
}

func (m *manager) reconcileJob(ctx context.Context, job submittedJob, cause error) error {
	check, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	err := m.cancelPending(check, job)
	p, propErr := m.GetUnitProperties(check, job.unit)
	if err != nil || propErr != nil {
		return fmt.Errorf("%w，%w: %w", cause, ErrJobStateUncertain, errors.Join(err, propErr))
	}
	stopped := (p.ActiveState == "inactive" || p.ActiveState == "failed") && p.MainPID == 0
	running := p.ActiveState == "active" && p.MainPID != 0 && strings.Trim(p.InvocationID, "0") != ""
	if stopped || running {
		return cause
	}
	return fmt.Errorf("%w，%w: 状态 %s，主进程 %d，调用编号 %s", cause, ErrJobStateUncertain, p.ActiveState, p.MainPID, p.InvocationID)
}

func (m *manager) cancelPending(ctx context.Context, job submittedJob) error {
	if job.id == 0 {
		jobs, err := m.ListUnitJobs(ctx, job.unit)
		if err != nil {
			return err
		}
		return fmt.Errorf("未收到作业编号，单元有 %d 个活跃作业", len(jobs))
	}
	jobs, err := m.conn.ListJobsContext(ctx)
	if err != nil {
		return err
	}
	found := false
	for _, j := range jobs {
		if j.Id != job.id && j.Unit != job.unit {
			continue
		}
		if j.Id != job.id || j.Unit != job.unit || j.JobType != job.action || !pending(j.Status) {
			return fmt.Errorf("当前作业 %d (%s %s %s) 与提交记录不符", j.Id, j.Unit, j.JobType, j.Status)
		}
		found = true
	}
	if job.connGen == 0 || job.connGen != atomic.LoadUint64(&m.connGen) {
		return errors.New("连接已变更")
	}
	if !found {
		return nil
	}
	return m.conn.CancelJobContext(ctx, job.id)
}

func (m *manager) pollJob(ctx context.Context, name, target string) string {
	props, err := m.conn.GetUnitPropertiesContext(ctx, name)
	if err != nil {
		return ""
	}
	// 重启排队期间旧进程也可能是 active，作业未移除时不能据此判定完成。
	job, _ := props["Job"].([]any)
	if len(job) == 0 || job[0] != uint32(0) {
		return ""
	}
	switch props["ActiveState"] {
	case target:
		return "done"
	case "failed":
		return "failed"
	}
	return ""
}

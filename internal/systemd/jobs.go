package systemd

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"

	sd "github.com/coreos/go-systemd/v22/dbus"
)

var ErrJobStateUncertain = errors.New("systemd 作业状态待核对")
var ErrJobNotSubmitted = errors.New("未提交 systemd 作业")
var ErrJobOutcomeInferred = errors.New("仅从单元状态推断启动成功，未收到原作业完成信号")

func pending(state string) bool { return state == "waiting" || state == "running" }

func (m *manager) ListUnitJobs(ctx context.Context, name string) ([]ActiveJob, error) {
	ctx, cancel := withDefaultTimeout(ctx, defaultCallTimeout)
	defer cancel()
	var jobs []sd.JobStatus
	err := m.call(ctx, func(b bus) error { var e error; jobs, e = b.ListJobsContext(ctx); return e })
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
	return m.runJob(ctx, name, timeout, "start", bus.StartUnitContext)
}

func (m *manager) RestartUnit(ctx context.Context, name string, timeout time.Duration) error {
	return m.runJob(ctx, name, timeout, "restart", bus.RestartUnitContext)
}

func (m *manager) StopUnit(ctx context.Context, name string, timeout time.Duration) error {
	return m.runJob(ctx, name, timeout, "stop", bus.StopUnitContext)
}

type submitJob func(bus, context.Context, string, string, chan<- string) (int, error)

type submittedJob struct {
	id           uint32
	unit, action string
	connGen      uint64
	invocationID string
	replaced     bool
}

func (m *manager) onOriginalConnection(job submittedJob) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return job.connGen != 0 && m.connGen == job.connGen && connected(m.conn)
}

func (m *manager) runJob(ctx context.Context, name string, timeout time.Duration, action string, submit submitJob) error {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return fmt.Errorf("%w：%w", ErrJobNotSubmitted, err)
	}

	// 超时后的迟到信号也不能阻塞分发。
	done := make(chan string, 1)
	b, gen, err := m.connection(ctx)
	if err == nil {
		err = ctx.Err()
	}
	if err != nil {
		return fmt.Errorf("%w：%w", ErrJobNotSubmitted, err)
	}
	job := submittedJob{unit: name, action: action, connGen: gen}
	id, err := submit(b, ctx, name, "replace", done)
	if err != nil {
		if disconnected(b, err) {
			m.mu.Lock()
			m.dropLocked(gen)
			m.mu.Unlock()
			// 未收到作业编号时不能确定请求是否已被接受。
			err = fmt.Errorf("%w：%w", ErrDisconnected, err)
		}
		cause := fmt.Errorf("提交 %s 作业: %w", name, err)
		if ctx.Err() != nil && !errors.Is(err, ctx.Err()) {
			cause = errors.Join(cause, ctx.Err())
		}
		if errors.Is(cause, ErrDisconnected) || errors.Is(cause, context.Canceled) || errors.Is(cause, context.DeadlineExceeded) {
			return m.reconcileJob(ctx, job, done, cause)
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
	var grace <-chan time.Time
	for {
		var result string
		select {
		case <-ctx.Done():
			cause := fmt.Errorf("等待 %s 作业 %d: %w", name, id, ctx.Err())
			if grace != nil {
				cause = errors.Join(cause, ErrJobStateUncertain)
			}
			return m.reconcileJob(ctx, job, done, cause)
		case result = <-done:
		case <-grace:
			return fmt.Errorf("%s 作业 %d: %w", name, id, ErrJobOutcomeInferred)
		case <-tick.C:
			result = m.pollJob(ctx, &job, target)
			// 读属性期间收到的作业结果优先于旧进程的状态。
			select {
			case result = <-done:
			default:
				if result == "" {
					continue
				}
				if result == "done" && action != "stop" && !job.replaced {
					// 同一连接上，属性查询可能先于 JobRemoved 转发完成。
					if !m.onOriginalConnection(job) {
						return fmt.Errorf("%s 作业 %d: %w", name, id, ErrJobOutcomeInferred)
					}
					tick.Stop()
					grace = time.After(200 * time.Millisecond)
					continue
				}
			}
		}
		if result == "canceled" || job.replaced {
			return fmt.Errorf("%s 作业 %d: %s，%w", name, id, result, ErrJobStateUncertain)
		}
		if result != "done" {
			return fmt.Errorf("%s 作业 %d: %s", name, id, result)
		}
		return nil
	}
}

func (m *manager) reconcileJob(ctx context.Context, job submittedJob, done <-chan string, cause error) error {
	check, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	m.mu.Lock()
	inspector := m
	if m.connGen == 0 && connected(m.conn) {
		// 关闭期间只在原连接上做最后一次只读核对，不能再提交撤销。
		inspector = &manager{conn: m.conn, connGen: 1}
		job.connGen = 0
	}
	m.mu.Unlock()
	canceledBySelf, err := inspector.cancelPendingChecked(check, job)
	p, propErr := inspector.GetUnitProperties(check, job.unit)
	if err != nil || propErr != nil {
		return fmt.Errorf("%w，%w: %w", cause, ErrJobStateUncertain, errors.Join(err, propErr))
	}
	var signal string
	select {
	case signal = <-done:
	default:
	}
	if signal == "canceled" && !canceledBySelf {
		return fmt.Errorf("%w，%w: 作业收到外部 canceled 信号", cause, ErrJobStateUncertain)
	}
	stopped := !job.replaced && (p.ActiveState == "inactive" || p.ActiveState == "failed") && p.MainPID == 0
	running := !job.replaced && p.ActiveState == "active" && p.MainPID != 0 && strings.Trim(p.InvocationID, "0") != ""
	if running && job.action != "stop" {
		// 启动作业超时后，不能把刚出现的外部进程交给失败清理。
		running = p.InvocationID == job.invocationID && m.onOriginalConnection(job)
	}
	if stopped || running {
		return cause
	}
	return fmt.Errorf("%w，%w: 状态 %s，主进程 %d，调用编号 %s", cause, ErrJobStateUncertain, p.ActiveState, p.MainPID, p.InvocationID)
}

func (m *manager) cancelPending(ctx context.Context, job submittedJob) error {
	_, err := m.cancelPendingChecked(ctx, job)
	return err
}

func (m *manager) cancelPendingChecked(ctx context.Context, job submittedJob) (bool, error) {
	if job.id == 0 {
		jobs, err := m.ListUnitJobs(ctx, job.unit)
		if err != nil {
			return false, err
		}
		return false, fmt.Errorf("未收到作业编号，单元有 %d 个活跃作业", len(jobs))
	}
	var jobs []sd.JobStatus
	err := m.call(ctx, func(b bus) error { var e error; jobs, e = b.ListJobsContext(ctx); return e })
	if err != nil {
		return false, err
	}
	found := false
	for _, j := range jobs {
		if j.Id != job.id && j.Unit != job.unit {
			continue
		}
		if j.Id != job.id || j.Unit != job.unit || j.JobType != job.action || !pending(j.Status) {
			return false, fmt.Errorf("当前作业 %d (%s %s %s) 与提交记录不符", j.Id, j.Unit, j.JobType, j.Status)
		}
		found = true
	}
	if !found {
		return false, nil
	}
	m.mu.Lock()
	if job.connGen == 0 || job.connGen != m.connGen || !connected(m.conn) {
		m.mu.Unlock()
		return false, errors.New("连接已变更，未撤销原作业")
	}
	b := m.conn
	m.mu.Unlock()
	err = b.CancelJobContext(ctx, job.id)
	if err != nil && disconnected(b, err) {
		m.mu.Lock()
		m.dropLocked(job.connGen)
		m.mu.Unlock()
		return false, fmt.Errorf("%w：%w", ErrDisconnected, err)
	}
	return err == nil, err
}

func (m *manager) pollJob(ctx context.Context, job *submittedJob, target string) string {
	var props map[string]any
	err := m.call(ctx, func(b bus) error { var e error; props, e = b.GetUnitPropertiesContext(ctx, job.unit); return e })
	if err != nil {
		return ""
	}
	// 重启排队期间旧进程也可能是 active，作业未移除时不能据此判定完成。
	current, _ := props["Job"].([]any)
	if len(current) == 0 {
		return ""
	}
	if current[0] != uint32(0) {
		if current[0] != job.id {
			job.replaced = true
		} else if job.action != "stop" && props["ActiveState"] == "activating" && job.invocationID == "" {
			id, _ := props["InvocationID"].([]byte)
			job.invocationID = hex.EncodeToString(id)
		}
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

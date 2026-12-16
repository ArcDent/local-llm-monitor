package instance

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/unitgen"
)

type RuntimeStatus struct {
	systemd.UnitProperties
	State, Reason, TailLogs string
	CrashLoop               bool
}

func readCmdline(pid uint32) ([]string, error) {
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/cmdline", pid))
	if err != nil {
		return nil, err
	}
	return strings.Split(strings.TrimSuffix(string(b), "\x00"), "\x00"), nil
}

func journalTail(ctx context.Context, name string) (string, error) {
	b, err := exec.CommandContext(ctx, "journalctl", "--user", "-u", name, "-n", "30", "--no-pager", "-o", "cat").Output()
	return strings.TrimSpace(string(b)), err
}

func (s *Service) tail(ctx context.Context, name string) string {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	logs, err := s.d.TailLogs(ctx, name)
	if err != nil {
		return "读取日志失败: " + err.Error()
	}
	return logs
}

func (s *Service) Status(ctx context.Context, id string) (RuntimeStatus, error) {
	i, err := s.Get(ctx, id)
	if err != nil {
		return RuntimeStatus{}, err
	}
	if i.DeletedAt != nil {
		return RuntimeStatus{State: "stopped"}, nil
	}
	p, err := s.d.Manager.GetUnitProperties(ctx, i.UnitName)
	if err != nil {
		return RuntimeStatus{}, err
	}
	st := RuntimeStatus{UnitProperties: p, State: "stopped"}
	switch p.ActiveState {
	case "active", "reloading":
		st.State = "running"
	case "activating":
		st.State = "starting"
	case "failed":
		st.State = "failed"
		st.CrashLoop = int(p.NRestarts) >= i.Config.RestartPolicy.defaults().StartLimitBurst
	}
	if f, ok := s.failures.Load(id); ok {
		failed := f.(RuntimeStatus)
		if st.State == "stopped" || failed.InvocationID == p.InvocationID && failed.MainPID == p.MainPID {
			st.State, st.Reason, st.TailLogs = "failed", failed.Reason, failed.TailLogs
		}
	}
	if st.State == "failed" && st.TailLogs == "" {
		st.TailLogs = s.tail(ctx, i.UnitName)
	}
	return st, nil
}

func (s *Service) lockInstance(ctx context.Context, id, op string) (Instance, *OpLease, error) {
	i, err := s.Get(ctx, id)
	if err != nil {
		return i, nil, err
	}
	var keys ResourceKeys
	keys.add(i)
	lease, err := s.d.Locker.Acquire(keys, op+" "+i.Config.Name)
	if err != nil {
		return i, nil, err
	}
	current, err := s.Get(ctx, id)
	if err == nil && current.DeletedAt != nil {
		err = sql.ErrNoRows
	}
	if err == nil && current.CurrentRevisionID != i.CurrentRevisionID {
		err = fmt.Errorf("实例配置已更新，请重试")
	}
	if err != nil {
		lease.Release()
		return i, nil, err
	}
	return current, lease, nil
}

func (s *Service) Stop(ctx context.Context, id string) error {
	i, lease, err := s.lockInstance(ctx, id, "停止")
	if err != nil {
		return err
	}
	defer lease.Release()
	return s.stopLocked(ctx, i)
}

func (s *Service) stopLocked(ctx context.Context, i Instance) error {
	err := s.d.Manager.StopUnit(ctx, i.UnitName, time.Duration(i.Config.RestartPolicy.defaults().TimeoutStopSec+5)*time.Second)
	if err == nil {
		s.failures.Delete(i.ID)
	} else if jobInterrupted(err) {
		_, err = s.recheckJob(ctx, i.UnitName, err)
	}
	return err
}

func (s *Service) unitState(ctx context.Context, name string) (systemd.UnitProperties, bool, error) {
	var jobs []systemd.ActiveJob
	var jobErr error
	if inspector, ok := s.d.Manager.(systemd.JobInspector); ok {
		jobs, jobErr = inspector.ListUnitJobs(ctx, name)
	}
	// 停服作业可能刚从队列消失，此时要读退出后的进程状态。
	p, err := s.d.Manager.GetUnitProperties(ctx, name)
	return p, len(jobs) > 0, errors.Join(jobErr, err)
}

func jobInterrupted(err error) bool {
	return errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) || errors.Is(err, systemd.ErrJobStateUncertain)
}

func unitStopped(p systemd.UnitProperties) bool {
	return p.MainPID == 0 && (p.ActiveState == "inactive" || p.ActiveState == "failed")
}

func (s *Service) recheckJob(ctx context.Context, name string, cause error) (systemd.UnitProperties, error) {
	check, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	p, pending, err := s.unitState(check, name)
	if !errors.Is(cause, systemd.ErrJobStateUncertain) && (err != nil || pending || p.ActiveState == "activating" || p.ActiveState == "deactivating") {
		cause = errors.Join(cause, systemd.ErrJobStateUncertain)
	}
	return p, errors.Join(cause, err)
}

func (s *Service) Start(ctx context.Context, id string) (RuntimeStatus, error) {
	return s.start(ctx, id, false)
}

func (s *Service) Restart(ctx context.Context, id string) (RuntimeStatus, error) {
	return s.start(ctx, id, true)
}

func (s *Service) start(ctx context.Context, id string, restart bool) (RuntimeStatus, error) {
	i, lease, err := s.lockInstance(ctx, id, "启动")
	if err != nil {
		return RuntimeStatus{}, err
	}
	defer lease.Release()
	return s.startLocked(ctx, i, restart)
}

func (s *Service) startLocked(ctx context.Context, i Instance, restart bool) (st RuntimeStatus, err error) {
	v, err := s.d.Registry.Get(ctx, i.Config.FrameworkVersionID)
	if err != nil {
		return st, err
	}
	if err := v.CheckInstanceSupport(); err != nil {
		return st, err
	}
	stopOnFailure := false
	defer func() {
		if err != nil && st.State != "running" {
			st.State, st.Reason, st.TailLogs = "failed", err.Error(), s.tail(ctx, i.UnitName)
			if stopOnFailure {
				err = errors.Join(err, s.stopLocked(context.WithoutCancel(ctx), i))
			}
			if st.MainPID != 0 {
				s.failures.Store(i.ID, st)
			}
		}
	}()
	if _, err = s.d.Registry.RefreshIfChanged(ctx, i.Config.FrameworkVersionID); err != nil {
		return st, err
	}
	currentInstance, err := s.Get(ctx, i.ID)
	if err != nil {
		return st, err
	}
	if currentInstance.NextStartBlockedReason != "" {
		return st, errors.New(currentInstance.NextStartBlockedReason)
	}
	v, err = s.d.Registry.Get(ctx, i.Config.FrameworkVersionID)
	if err != nil {
		return st, err
	}
	if err := ValidateConfig(i.Config, v, s.d.Catalog); err != nil {
		return st, err
	}
	spec := s.unitSpec(i, v, nil)
	m := s.d.Manager
	p, err := m.GetUnitProperties(ctx, i.UnitName)
	if err != nil {
		return st, err
	}
	if _, err := inspect(filepath.Join(s.d.UnitDir, i.UnitName), i, p, ""); err != nil {
		return st, err
	}
	if err := compare(spec, p); err != nil {
		return st, err
	}
	run := m.StartUnit
	opCtx := ctx
	if restart {
		if unitStopped(p) {
			run = m.RestartUnit
		} else {
			if err = ctx.Err(); err != nil {
				return st, err
			}
			// 停止作业一经提交便不可靠地撤销；脱离调用方取消并在 systemd 停止时限外预留通知余量，避免断连把实例留在停机状态。
			opCtx = context.WithoutCancel(ctx)
			budget := time.Duration(spec.TimeoutStopSec) * time.Second
			if p.TimeoutStopUSec != 0 {
				budget = time.Duration(min(p.TimeoutStopUSec, uint64(maxPolicySeconds)*1_000_000)) * time.Microsecond
			}
			stopBudget := budget + 15*time.Second
			stopCtx, cancel := context.WithTimeout(opCtx, stopBudget)
			err = m.StopUnit(stopCtx, i.UnitName, stopBudget)
			cancel()
			if err != nil {
				var actual systemd.UnitProperties
				actual, err = s.recheckJob(opCtx, i.UnitName, err)
				stillOld := actual.MainPID == p.MainPID && actual.InvocationID == p.InvocationID &&
					actual.MainPID != 0 && (actual.ActiveState == "active" || actual.ActiveState == "reloading")
				if stillOld {
					st = RuntimeStatus{UnitProperties: actual, State: "running"}
					return st, err
				}
				if errors.Is(err, systemd.ErrJobStateUncertain) || !unitStopped(actual) {
					return st, err
				}
				// 旧进程已经退出，继续执行启动作业而不是把生产实例留在停止状态。
				err = nil
			}
		}
	}
	defer func() {
		if st.State == "running" || !jobInterrupted(err) {
			return
		}
		var actual systemd.UnitProperties
		actual, err = s.recheckJob(ctx, i.UnitName, err)
		if errors.Is(err, systemd.ErrJobStateUncertain) {
			// 作业归属不明时，不能按单元名停止其他操作启动的进程。
			stopOnFailure = false
			return
		}
		// 作业或健康检查超时时，只停止这次启动的新进程，不给仍在运行的旧进程记失败。
		same := actual.MainPID == p.MainPID && actual.InvocationID == p.InvocationID
		if same && actual.MainPID != 0 {
			if actual.ActiveState == "active" || actual.ActiveState == "reloading" {
				st = RuntimeStatus{UnitProperties: actual, State: "running"}
			}
		} else if st.MainPID == 0 {
			st.UnitProperties = actual
			stopOnFailure = actual.MainPID != 0 && !same
		}
	}()
	// systemd 的 wait-ready 和随后直接请求 /health 共用一次就绪等待时间。
	timeout := time.Duration(spec.HealthTimeoutSec) * time.Second
	readyCtx, cancel := context.WithTimeout(opCtx, timeout)
	defer cancel()
	if err = run(readyCtx, i.UnitName, timeout); err != nil {
		return st, err
	}
	st.UnitProperties, err = m.GetUnitProperties(readyCtx, i.UnitName)
	if err != nil {
		return st, err
	}
	if st.ActiveState != "active" || st.MainPID == 0 {
		return st, fmt.Errorf("%s 没有运行中的主进程", i.UnitName)
	}
	samePreExisting := p.MainPID != 0 && st.MainPID == p.MainPID && st.InvocationID == p.InvocationID
	stopOnFailure = !samePreExisting
	if samePreExisting {
		st.State = "running"
	}
	if err = s.health(readyCtx, spec); err != nil {
		return st, err
	}
	current, err := m.GetUnitProperties(opCtx, i.UnitName)
	if err != nil {
		return st, err
	}
	if current.ActiveState != "active" || current.MainPID != st.MainPID || current.InvocationID != st.InvocationID {
		return st, fmt.Errorf("健康检查期间主进程已退出或重启")
	}
	if err = s.CompareRuntimeCmdline(opCtx, i, st.MainPID); err != nil {
		return st, err
	}
	stopOnFailure = false
	st.State = "running"
	s.failures.Delete(i.ID)
	writeCtx, writeCancel := context.WithTimeout(opCtx, 10*time.Second)
	defer writeCancel()
	err = s.d.Store.Write(writeCtx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(writeCtx, "UPDATE revisions SET start_succeeded=1 WHERE id=?", i.CurrentRevisionID); err != nil {
			return err
		}
		_, err := tx.ExecContext(writeCtx, "UPDATE instances SET last_healthy_revision_id=?,updated_at=? WHERE id=?", i.CurrentRevisionID, time.Now().UnixMilli(), i.ID)
		return err
	})
	if err != nil {
		return st, fmt.Errorf("生产实例已正常运行，但保存健康修订失败: %w", err)
	}
	return st, nil
}

func (s *Service) health(ctx context.Context, spec unitgen.UnitSpec) error {
	endpoint := url.URL{Scheme: "http", Host: net.JoinHostPort(spec.ProbeHost, strconv.Itoa(spec.ListenPort)), Path: "/health"}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint.String(), nil)
	if err != nil {
		return err
	}
	tick := time.NewTicker(200 * time.Millisecond)
	defer tick.Stop()
	for {
		if ctx.Err() != nil {
			return fmt.Errorf("/health 检查未通过: %w", ctx.Err())
		}
		resp, err := s.d.HTTPClient.Do(req)
		if err == nil {
			resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return nil
			}
			err = fmt.Errorf("HTTP %d", resp.StatusCode)
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("/health 检查未通过 (%v): %w", err, ctx.Err())
		case <-tick.C:
		}
	}
}

func (s *Service) CompareRuntimeCmdline(ctx context.Context, i Instance, pid uint32) error {
	v, err := s.d.Registry.Get(ctx, i.Config.FrameworkVersionID)
	if err != nil {
		return err
	}
	spec := s.unitSpec(i, v, nil)
	actual, err := s.d.ReadCmdline(pid)
	if err != nil {
		return err
	}
	return unitgen.CompareRuntimeCmdline(append([]string{spec.BinaryPath}, spec.Args...), actual)
}

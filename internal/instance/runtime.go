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
	}
	return err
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
	stopOnFailure := false
	defer func() {
		if err != nil {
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
	v, err := s.d.Registry.Get(ctx, i.Config.FrameworkVersionID)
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
	limit := spec.HealthTimeoutSec
	if restart {
		run = m.RestartUnit
		limit += spec.TimeoutStopSec
	}
	timeout := time.Duration(limit+30) * time.Second
	jobCtx, cancel := context.WithTimeout(ctx, timeout)
	err = run(jobCtx, i.UnitName, timeout)
	cancel()
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
			check, done := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
			defer done()
			if actual, e := m.GetUnitProperties(check, i.UnitName); e == nil {
				st.UnitProperties = actual
				// 超时后仍是旧进程时，不要把未完成的重启变成停服。
				stopOnFailure = actual.MainPID != 0 && (actual.MainPID != p.MainPID || actual.InvocationID != p.InvocationID)
			}
		}
		return st, err
	}
	st.UnitProperties, err = m.GetUnitProperties(ctx, i.UnitName)
	if err != nil {
		return st, err
	}
	if st.ActiveState != "active" || st.MainPID == 0 {
		return st, fmt.Errorf("%s 没有运行中的主进程", i.UnitName)
	}
	stopOnFailure = true
	if err = s.health(ctx, spec); err != nil {
		return st, err
	}
	current, err := m.GetUnitProperties(ctx, i.UnitName)
	if err != nil {
		return st, err
	}
	if current.ActiveState != "active" || current.MainPID != st.MainPID || current.InvocationID != st.InvocationID {
		return st, fmt.Errorf("健康检查期间主进程已退出或重启")
	}
	if err = s.CompareRuntimeCmdline(ctx, i, st.MainPID); err != nil {
		return st, err
	}
	stopOnFailure = false
	err = s.d.Store.Write(ctx, func(tx *sql.Tx) error {
		if _, err := tx.ExecContext(ctx, "UPDATE revisions SET start_succeeded=1 WHERE id=?", i.CurrentRevisionID); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, "UPDATE instances SET last_healthy_revision_id=?,updated_at=? WHERE id=?", i.CurrentRevisionID, time.Now().UnixMilli(), i.ID)
		return err
	})
	if err == nil {
		st.State = "running"
		s.failures.Delete(i.ID)
	}
	return st, err
}

func (s *Service) health(ctx context.Context, spec unitgen.UnitSpec) error {
	ctx, cancel := context.WithTimeout(ctx, time.Duration(spec.HealthTimeoutSec)*time.Second)
	defer cancel()
	endpoint := url.URL{Scheme: "http", Host: net.JoinHostPort(spec.ProbeHost, strconv.Itoa(spec.ListenPort)), Path: "/health"}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint.String(), nil)
	if err != nil {
		return err
	}
	tick := time.NewTicker(200 * time.Millisecond)
	defer tick.Stop()
	for {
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

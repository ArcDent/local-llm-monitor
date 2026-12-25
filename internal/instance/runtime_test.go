package instance

import (
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"local-llm-monitor/internal/systemd"
)

func (m *manager) StartUnit(_ context.Context, name string, _ time.Duration) error {
	m.calls = append(m.calls, "start")
	if m.props[name].ActiveState != "active" {
		m.props[name] = systemd.UnitProperties{ActiveState: "active", MainPID: 42, InvocationID: rand.Text()}
	}
	return nil
}

func (m *manager) RestartUnit(ctx context.Context, name string, timeout time.Duration) error {
	m.calls = append(m.calls, "restart")
	return m.StartUnit(ctx, name, timeout)
}

func (m *manager) StopUnit(_ context.Context, name string, _ time.Duration) error {
	m.calls = append(m.calls, "stop")
	m.props[name] = systemd.UnitProperties{ActiveState: "inactive"}
	return nil
}

type transport func(*http.Request) (*http.Response, error)

func (f transport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestStopRecordingFailure(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	v, err := d.Registry.Get(ctx, cfg.FrameworkVersionID)
	check(t, err)
	d.ReadCmdline = func(uint32) ([]string, error) {
		return []string{v.BinaryPath, "--model", cfg.ModelPath, "--host", cfg.ListenHost, "--port", "8200", "--metrics"}, nil
	}
	d.HTTPClient = &http.Client{Transport: transport(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Body: http.NoBody}, nil
	})}
	s := NewService(d)
	i, err := s.Create(ctx, cfg, "初始")
	check(t, err)
	check(t, d.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`CREATE TRIGGER no_stop_record BEFORE INSERT ON settings WHEN NEW.key LIKE 'stop:%'
 BEGIN SELECT RAISE(FAIL,'disk full'); END`)
		return err
	}))
	m.props[i.UnitName] = systemd.UnitProperties{ActiveState: "active", MainPID: 31, InvocationID: "original"}
	st, err := s.Restart(ctx, i.ID)
	check(t, err)
	if st.State != "running" || st.InvocationID == "original" {
		t.Fatal(st)
	}
	check(t, s.Stop(ctx, i.ID))
	if !unitStopped(m.props[i.UnitName]) {
		t.Fatal(m.calls)
	}
}

type resetManager struct{ *manager }

func (m resetManager) ResetFailedUnit(_ context.Context, name string) error {
	m.calls = append(m.calls, "reset:"+name)
	if m.props[name].ActiveState != "failed" {
		return errors.New("没有失败记录")
	}
	return nil
}

func TestStartWithRevision(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	d.Manager = resetManager{m}
	v, err := d.Registry.Get(ctx, cfg.FrameworkVersionID)
	check(t, err)
	d.ReadCmdline = func(uint32) ([]string, error) {
		return []string{v.BinaryPath, "--model", cfg.ModelPath, "--host", cfg.ListenHost, "--port", "8201", "--metrics"}, nil
	}
	d.HTTPClient = &http.Client{Transport: transport(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Body: http.NoBody}, nil
	})}
	s := NewService(d)
	old, err := s.Create(ctx, cfg, "初始")
	check(t, err)
	next := old.Config
	next.ListenPort = 8201
	current, err := s.SaveConfig(ctx, old.ID, next, SaveOptions{})
	check(t, err)
	for _, tc := range []struct {
		name, state, job string
		run              func(context.Context, string, string) (RuntimeStatus, error)
	}{
		{"start", "failed", "start", s.StartWithRevision},
		{"async", "inactive", "start", s.StartAsyncWithRevision},
		{"restart", "failed", "restart", s.RestartWithRevision},
		{"restart-running", "active", "start", s.RestartWithRevision},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m.props[current.UnitName] = systemd.UnitProperties{ActiveState: tc.state}
			m.calls = nil
			st, err := tc.run(ctx, current.ID, old.CurrentRevisionID)
			if !errors.Is(err, ErrRevisionConflict) || st.State != "" || len(m.calls) != 0 || s.HasActiveLaunch(current.ID) {
				t.Fatal("过期修订不应进入启动检查或提交作业", st, err, m.calls)
			}
			st, err = tc.run(ctx, current.ID, current.CurrentRevisionID)
			job := slices.Index(m.calls, tc.job)
			if err != nil || st.State != "running" || job < 1 || m.calls[job-1] != "reset:"+current.UnitName {
				t.Fatal(st, err, m.calls)
			}
		})
	}
}

func TestStartAndRollback(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	cfg.RestartPolicy.HealthTimeoutSec = 1
	cfg.RestartPolicy.StartLimitBurst = 3
	cfg.Args = []ArgEntry{{Flag: "--alias", Value: "$model"}}
	v, err := d.Registry.Get(ctx, cfg.FrameworkVersionID)
	check(t, err)
	raw := []string{v.BinaryPath, "--model", cfg.ModelPath, "--host", cfg.ListenHost, "--port", "8200", "--alias", "$model", "--metrics"}
	d.ReadCmdline = func(pid uint32) ([]string, error) {
		if pid != 42 {
			t.Fatalf("读取了错误的 PID %d", pid)
		}
		return raw, nil
	}
	d.TailLogs = func(context.Context, string) (string, error) { return "load error", nil }
	attempts := 0
	fail := false
	d.HTTPClient = &http.Client{Transport: transport(func(r *http.Request) (*http.Response, error) {
		if r.URL.String() != "http://127.0.0.1:8200/health" {
			t.Fatal(r.URL)
		}
		attempts++
		code := 200
		if attempts == 1 || fail {
			code = 503
		}
		return &http.Response{StatusCode: code, Body: http.NoBody}, nil
	})}
	s := NewService(d)
	a, err := s.Create(ctx, cfg, "a")
	check(t, err)
	lock, err := d.Locker.Acquire(ResourceKeys{ListenAddrs: []string{"127.0.0.1:8200"}}, "切换")
	check(t, err)
	var conflict *ConflictError
	if _, err := s.Start(ctx, a.ID); !errors.As(err, &conflict) {
		t.Fatal(err)
	}
	lock.Release()
	m.mismatch = true
	if failed, err := s.Start(ctx, a.ID); err == nil || failed.State != "failed" || failed.TailLogs == "" || slices.Contains(m.calls, "start") {
		t.Fatal("启动前忽略了命令行不符")
	}
	m.mismatch = false
	status, err := s.Start(ctx, a.ID)
	check(t, err)
	if status.State != "running" || attempts != 2 {
		t.Fatal(status, attempts)
	}
	cfg.Args = []ArgEntry{{Flag: "--alias", Value: "broken"}}
	_, err = s.SaveConfig(ctx, a.ID, cfg, SaveOptions{})
	check(t, err)
	if _, err := s.Restart(ctx, a.ID); err == nil || !strings.Contains(err.Error(), "cmdline") {
		t.Fatalf("进程实际参数不符: %v", err)
	}
	if m.props[a.UnitName].ActiveState != "inactive" {
		t.Fatal("参数不符进程未停止")
	}
	fail = true
	raw[len(raw)-2] = "broken"
	status, err = s.Restart(ctx, a.ID)
	if !errors.Is(err, context.DeadlineExceeded) || status.State != "failed" || status.TailLogs != "load error" || status.Reason == "" {
		t.Fatalf("健康失败: %+v %v", status, err)
	}
	observed, err := s.Status(ctx, a.ID)
	check(t, err)
	if m.props[a.UnitName].ActiveState != "inactive" || observed.State != "failed" || observed.Reason != status.Reason {
		t.Fatal("健康超时后仍显示运行中")
	}
	revs, err := s.ListRevisions(ctx, a.ID)
	check(t, err)
	if revs[0].StartSucceeded || !revs[1].StartSucceeded {
		t.Fatal(revs)
	}
	fail = false
	raw[len(raw)-2] = "$model"
	m.calls = nil
	restored, err := s.RollbackToLastHealthy(ctx, a.ID, SaveOptions{})
	check(t, err)
	if !slices.Contains(m.calls, "restart") || restored.Config.Args[0].Value != "$model" || restored.LastHealthyRevisionID != restored.CurrentRevisionID {
		t.Fatalf("未用健康修订重启: %+v", restored)
	}
	m.props[a.UnitName] = systemd.UnitProperties{ActiveState: "failed", NRestarts: 3}
	status, err = s.Status(ctx, a.ID)
	check(t, err)
	if status.State != "failed" || !status.CrashLoop || status.TailLogs == "" {
		t.Fatal(status)
	}
	m.props[a.UnitName] = systemd.UnitProperties{ActiveState: "activating"}
	status, err = s.Status(ctx, a.ID)
	check(t, err)
	if status.State != "starting" {
		t.Fatal(status)
	}
	check(t, s.Stop(ctx, a.ID))
	status, err = s.Status(ctx, a.ID)
	check(t, err)
	if status.State != "stopped" {
		t.Fatal(status)
	}
}

func TestUpgradeBlocksStart(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	d.HTTPClient = &http.Client{Transport: transport(func(*http.Request) (*http.Response, error) { t.Fatal("不应提交重启或探测"); return nil, nil })}
	s := NewService(d)
	cfg.Args = []ArgEntry{{Flag: "-c", Value: "42"}}
	a, err := s.Create(ctx, cfg, "initial")
	check(t, err)
	path := filepath.Join(filepath.Dir(m.dir), "llama-server")
	check(t, os.WriteFile(path, []byte("#!/bin/sh\necho 'llama.cpp b123'\n"), 0700))
	m.props[a.UnitName] = systemd.UnitProperties{ActiveState: "active", MainPID: 42}
	if _, err := s.Restart(ctx, a.ID); err == nil || !strings.Contains(err.Error(), "-c") || slices.Contains(m.calls, "start") || slices.Contains(m.calls, "stop") || slices.Contains(m.calls, "restart") {
		t.Fatalf("升级丢失参数未拦截: %v", err)
	}
}

func TestStartRejectsChangedProcess(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	v, err := d.Registry.Get(ctx, cfg.FrameworkVersionID)
	check(t, err)
	d.TailLogs = func(context.Context, string) (string, error) { return "restarted", nil }
	d.ReadCmdline = func(uint32) ([]string, error) {
		return []string{v.BinaryPath, "--model", cfg.ModelPath, "--host", cfg.ListenHost, "--port", "8200", "--metrics"}, nil
	}
	d.HTTPClient = &http.Client{Transport: transport(func(*http.Request) (*http.Response, error) {
		m.props["llm-test-1.service"] = systemd.UnitProperties{ActiveState: "active", MainPID: 43}
		return &http.Response{StatusCode: 200, Body: http.NoBody}, nil
	})}
	s := NewService(d)
	i, err := s.Create(ctx, cfg, "a")
	check(t, err)
	if _, err = s.Start(ctx, i.ID); err == nil {
		t.Fatal("把另一个进程的健康结果记给了原启动批次")
	}
	if slices.Contains(m.calls, "stop") || m.props[i.UnitName].MainPID != 43 || m.props[i.UnitName].ActiveState != "active" {
		t.Fatalf("替换后的进程被启动清理停止: calls=%v status=%+v", m.calls, m.props[i.UnitName])
	}
}

type interruptedStart struct {
	*manager
	cancel context.CancelFunc
}

func (m interruptedStart) StartUnit(ctx context.Context, _ string, _ time.Duration) error {
	m.cancel()
	return ctx.Err()
}

func (m interruptedStart) RestartUnit(ctx context.Context, name string, _ time.Duration) error {
	m.props[name] = systemd.UnitProperties{ActiveState: "active", MainPID: 44, InvocationID: "replacement"}
	m.cancel()
	return errors.Join(ctx.Err(), systemd.ErrJobStateUncertain)
}

func TestInterruptedStartChecksJobsBeforeCleanup(t *testing.T) {
	for _, restart := range []bool{false, true} {
		d, m, cfg := setup(t)
		ctx, cancel := context.WithCancel(t.Context())
		t.Cleanup(cancel)
		d.Manager = interruptedStart{m, cancel}
		d.TailLogs = func(context.Context, string) (string, error) { return "", nil }
		s := NewService(d)
		i, err := s.Create(ctx, cfg, "initial")
		check(t, err)
		m.props[i.UnitName] = systemd.UnitProperties{ActiveState: "inactive"}
		checked := false
		m.listJobs = func(check context.Context, name string) ([]systemd.ActiveJob, error) {
			deadline, ok := check.Deadline()
			checked = name == i.UnitName && check.Err() == nil && ok && time.Until(deadline) <= 5*time.Second
			if restart {
				return nil, nil
			}
			return []systemd.ActiveJob{{Unit: name, Type: "start", State: "waiting"}}, nil
		}
		run := s.Start
		if restart {
			run = s.Restart
		}
		st, err := run(ctx, i.ID)
		if !checked || !errors.Is(err, context.Canceled) || !errors.Is(err, systemd.ErrJobStateUncertain) || !strings.Contains(st.Reason, "状态待核对") || slices.Contains(m.calls, "stop") {
			t.Errorf("重启=%v，未核对排队作业或误停了其他进程: %v, %v, %v", restart, st, err, m.calls)
		}
	}
}

type interruptedStop struct {
	*manager
	state string
	err   error
}

func (m interruptedStop) StopUnit(_ context.Context, name string, _ time.Duration) error {
	m.calls = append(m.calls, "stop")
	m.props[name] = systemd.UnitProperties{ActiveState: m.state}
	return m.err
}

func (m interruptedStop) StartUnit(context.Context, string, time.Duration) error {
	m.calls = append(m.calls, "start")
	return errors.New("停服作业仍待核对")
}

func TestInterruptedStopDoesNotSubmitAnotherJob(t *testing.T) {
	for _, tc := range []struct {
		restart, pending bool
		state            string
		cause            error
	}{
		{false, true, "inactive", context.Canceled},
		{true, false, "inactive", errors.Join(systemd.ErrJobStateUncertain, context.DeadlineExceeded)},
		{true, false, "deactivating", context.DeadlineExceeded},
	} {
		ctx := t.Context()
		d, m, cfg := setup(t)
		d.Manager = interruptedStop{m, tc.state, tc.cause}
		s := NewService(d)
		i, err := s.Create(ctx, cfg, "initial")
		check(t, err)
		m.props[i.UnitName] = systemd.UnitProperties{ActiveState: "active", MainPID: 42}
		m.listJobs = func(context.Context, string) ([]systemd.ActiveJob, error) {
			if tc.pending {
				return []systemd.ActiveJob{{Unit: i.UnitName, Type: "stop", State: "running"}}, nil
			}
			return nil, nil
		}
		if tc.restart {
			_, err = s.Restart(ctx, i.ID)
		} else {
			err = s.Stop(ctx, i.ID)
		}
		if !errors.Is(err, tc.cause) || !errors.Is(err, systemd.ErrJobStateUncertain) || slices.Contains(m.calls, "start") {
			t.Errorf("停服状态 %s 未核实就继续操作: %v, %v", tc.state, err, m.calls)
		}
	}
}

type timeoutManager struct {
	*manager
	t        *testing.T
	startErr error
}

func (m timeoutManager) StartUnit(ctx context.Context, name string, timeout time.Duration) error {
	deadline, ok := ctx.Deadline()
	if !ok || time.Until(deadline) > 16*time.Second || timeout != 16*time.Second {
		m.t.Fatal("启动作业没有给 wait-ready 预留收尾时间", timeout)
	}
	m.props[name] = systemd.UnitProperties{ActiveState: "active", MainPID: 33, InvocationID: "new"}
	return m.startErr
}

func (m timeoutManager) StopUnit(ctx context.Context, name string, timeout time.Duration) error {
	if m.props[name].InvocationID == "old" {
		m.calls = append(m.calls, "stop")
		return context.DeadlineExceeded
	}
	return m.manager.StopUnit(ctx, name, timeout)
}

func TestRestartTimeoutKeepsRunningProcess(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	d.Manager = timeoutManager{m, t, context.DeadlineExceeded}
	s := NewService(d)
	i, err := s.Create(ctx, cfg, "initial")
	check(t, err)
	m.props[i.UnitName] = systemd.UnitProperties{ActiveState: "active", MainPID: 42, InvocationID: "old"}
	m.calls = nil
	if _, err := s.Restart(ctx, i.ID); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	st, err := s.Status(ctx, i.ID)
	check(t, err)
	if st.State != "running" || st.MainPID != 42 || st.InvocationID != "old" || st.Reason != "" || !slices.Equal(m.calls, []string{"read", "stop", "read", "read"}) {
		t.Fatal(st, m.calls)
	}
}

type slowRestartManager struct {
	*slowStartManager
	t *testing.T
}

func (m slowRestartManager) StopUnit(ctx context.Context, name string, timeout time.Duration) error {
	deadline, ok := ctx.Deadline()
	if !ok || timeout < time.Minute || time.Until(deadline) < 59*time.Second {
		m.t.Fatal("未使用独立的停止超时", timeout, deadline)
	}
	time.Sleep(500 * time.Millisecond)
	return m.manager.StopUnit(ctx, name, timeout)
}

func TestRestartSeparatesStopAndReadiness(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx := t.Context()
		d, m, cfg := setup(t)
		v, err := d.Registry.Get(ctx, cfg.FrameworkVersionID)
		check(t, err)
		slow := &slowStartManager{manager: m}
		d.Manager = slowRestartManager{slow, t}
		cfg.RestartPolicy.TimeoutStopSec = 5 // 实际生效的 systemd 停止时限为 60 秒。
		cfg.RestartPolicy.HealthTimeoutSec = 1
		d.ReadCmdline = func(uint32) ([]string, error) {
			return []string{v.BinaryPath, "--model", cfg.ModelPath, "--host", cfg.ListenHost, "--port", "8200", "--metrics"}, nil
		}
		d.HTTPClient = &http.Client{Transport: transport(func(r *http.Request) (*http.Response, error) {
			if deadline, ok := r.Context().Deadline(); !ok || !deadline.Equal(slow.deadline) || time.Until(deadline) != 350*time.Millisecond {
				t.Fatal("重启时健康检查另起了一轮等待", deadline, slow.deadline)
			}
			return &http.Response{StatusCode: 200, Body: http.NoBody}, nil
		})}
		s := NewService(d)
		i, err := s.Create(ctx, cfg, "initial")
		check(t, err)
		m.props[i.UnitName] = systemd.UnitProperties{ActiveState: "active", MainPID: 41, TimeoutStopUSec: 60_000_000}
		m.calls = nil
		st, err := s.Restart(ctx, i.ID)
		check(t, err)
		if st.State != "running" || st.MainPID != 42 || m.props[i.UnitName].MainPID != 42 || !slices.Equal(m.calls, []string{"read", "stop", "start", "read", "read"}) {
			t.Fatal(st, m.calls)
		}
	})
}

type slowStartManager struct {
	*manager
	deadline time.Time
}

func (m *slowStartManager) StartUnit(ctx context.Context, name string, timeout time.Duration) error {
	jobDeadline, _ := ctx.Deadline()
	m.deadline = jobDeadline.Add(-15 * time.Second)
	time.Sleep(650 * time.Millisecond)
	return m.manager.StartUnit(ctx, name, timeout)
}

func TestStartJobMarginDoesNotExtendHealthDeadline(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx := t.Context()
		d, m, cfg := setup(t)
		slow := &slowStartManager{manager: m}
		d.Manager = slow
		cfg.RestartPolicy.HealthTimeoutSec = 1
		d.TailLogs = func(context.Context, string) (string, error) {
			if slices.Contains(m.calls, "stop") {
				t.Fatal("停服前未抓取日志")
			}
			return "startup error", nil
		}
		probes := 0
		d.HTTPClient = &http.Client{Transport: transport(func(r *http.Request) (*http.Response, error) {
			probes++
			if probes == 2 {
				if deadline, ok := r.Context().Deadline(); !ok || time.Until(deadline) != 200*time.Millisecond || !time.Now().Equal(slow.deadline) {
					t.Fatal("超时收尾只能短暂复查一次就绪状态", deadline)
				}
				return &http.Response{StatusCode: 503, Body: http.NoBody}, nil
			}
			if deadline, ok := r.Context().Deadline(); !ok || !deadline.Equal(slow.deadline) || time.Until(deadline) != 350*time.Millisecond {
				t.Fatalf("健康检查另起了等待时间: %v, 作业截止时间 %v", deadline, slow.deadline)
			}
			<-r.Context().Done()
			return nil, r.Context().Err()
		})}
		s := NewService(d)
		i, err := s.Create(ctx, cfg, "initial")
		check(t, err)
		st, err := s.Start(ctx, i.ID)
		if !errors.Is(err, context.DeadlineExceeded) || probes != 2 || time.Since(slow.deadline) != 0 {
			t.Fatal("启动和健康检查未共用一秒超时", err, time.Since(slow.deadline))
		}
		got, err := s.Status(ctx, i.ID)
		check(t, err)
		if st.MainPID != 42 || !slices.Contains(m.calls, "stop") || got.State != "failed" || got.TailLogs != "startup error" {
			t.Fatal(st, got, m.calls)
		}
	})
}

func TestStartTimeoutLeavesUnconfirmedProcessRunning(t *testing.T) {
	for _, cause := range []error{
		errors.Join(systemd.ErrJobNotSubmitted, systemd.ErrDisconnected, context.DeadlineExceeded),
		context.DeadlineExceeded,
	} {
		ctx := t.Context()
		d, m, cfg := setup(t)
		d.Manager = timeoutManager{m, t, cause}
		cfg.RestartPolicy.HealthTimeoutSec = 1
		d.TailLogs = func(context.Context, string) (string, error) { return "", nil }
		s := NewService(d)
		i, err := s.Create(ctx, cfg, "start")
		check(t, err)
		m.calls = nil
		st, err := s.Start(ctx, i.ID)
		wantInvocation := "new"
		if errors.Is(cause, systemd.ErrJobNotSubmitted) {
			wantInvocation = ""
		}
		if !errors.Is(err, cause) || st.MainPID != 0 || st.InvocationID != wantInvocation || st.FailedInvocationID != "" || slices.Contains(m.calls, "stop") {
			t.Fatal(st, err, m.calls)
		}
		if errors.Is(cause, systemd.ErrJobNotSubmitted) && !slices.Equal(m.calls, []string{"read"}) {
			t.Fatal("未提交的作业不应进入中断复查", m.calls)
		}
		got, err := s.Status(ctx, i.ID)
		check(t, err)
		if got.MainPID != 33 {
			t.Fatal(got)
		}
		if errors.Is(cause, systemd.ErrJobNotSubmitted) {
			if got.State != "running" || got.InvocationID != "new" {
				t.Fatal(got)
			}
		} else if got.State != "failed" || !got.NeedsReview || got.InvocationID != "new" || got.FailedInvocationID != "" || !strings.Contains(got.Reason, "待人工核对") {
			t.Fatal("提交后超时不能确认新进程的归属", got)
		}
	}
}

func TestRestartPersistsHealthAfterDisconnect(t *testing.T) {
	d, m, cfg := setup(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	d.Manager = canceledStopManager{restoreManager{m, false}, cancel, true}
	v, err := d.Registry.Get(ctx, cfg.FrameworkVersionID)
	check(t, err)
	d.ReadCmdline = func(uint32) ([]string, error) {
		return []string{v.BinaryPath, "--model", cfg.ModelPath, "--host", cfg.ListenHost, "--port", "8200", "--metrics"}, nil
	}
	d.HTTPClient = &http.Client{Transport: transport(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Body: http.NoBody}, nil
	})}
	s := NewService(d)
	i, err := s.Create(ctx, cfg, "initial")
	check(t, err)
	m.props[i.UnitName] = systemd.UnitProperties{ActiveState: "active", MainPID: 41}
	_, err = s.Restart(ctx, i.ID)
	check(t, err)
	st, err := s.Status(t.Context(), i.ID)
	check(t, err)
	got, err := s.Get(t.Context(), i.ID)
	check(t, err)
	revs, err := s.ListRevisions(t.Context(), i.ID)
	check(t, err)
	if ctx.Err() == nil || st.State != "running" || st.MainPID != 44 || got.LastHealthyRevisionID != i.CurrentRevisionID || !revs[0].StartSucceeded {
		t.Fatal(st, got.LastHealthyRevisionID, revs)
	}
}

func TestStartKeepsExistingProcessOnHealthFailure(t *testing.T) {
	d, m, cfg := setup(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	d.HTTPClient = &http.Client{Transport: transport(func(*http.Request) (*http.Response, error) {
		cancel()
		return &http.Response{StatusCode: 503, Body: http.NoBody}, nil
	})}
	s := NewService(d)
	i, err := s.Create(ctx, cfg, "initial")
	check(t, err)
	m.props[i.UnitName] = systemd.UnitProperties{ActiveState: "active", MainPID: 42, InvocationID: "old"}
	st, err := s.Start(ctx, i.ID)
	if !errors.Is(err, context.Canceled) || !strings.Contains(err.Error(), "/health") || slices.Contains(m.calls, "stop") || st.State != "failed" || !st.NeedsReview {
		t.Fatal(st, err, m.calls)
	}
	st, err = s.Status(t.Context(), i.ID)
	check(t, err)
	if st.State != "failed" || !st.NeedsReview || st.InvocationID != "old" || st.ActiveState != "active" {
		t.Fatal(st)
	}
}

func TestStartKeepsExistingProcessOnCmdlineMismatch(t *testing.T) {
	d, m, cfg := setup(t)
	d.HTTPClient = &http.Client{Transport: transport(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Body: http.NoBody}, nil
	})}
	d.ReadCmdline = func(uint32) ([]string, error) { return []string{"wrong"}, nil }
	s := NewService(d)
	i, err := s.Create(t.Context(), cfg, "initial")
	check(t, err)
	m.props[i.UnitName] = systemd.UnitProperties{ActiveState: "active", MainPID: 42, InvocationID: "old"}
	started, err := s.StartAsync(t.Context(), i.ID)
	check(t, err)
	if started.State != "failed" || !started.NeedsReview || !strings.Contains(started.Reason, "cmdline") {
		t.Fatal(started)
	}
	st, err := s.Status(t.Context(), i.ID)
	check(t, err)
	if st.State != "failed" || !st.NeedsReview || st.InvocationID != "old" || st.ActiveState != "active" || slices.Contains(m.calls, "stop") {
		t.Fatal(st, m.calls)
	}
}

func TestStartWaitReadyTimeoutRechecksBeforeCleanup(t *testing.T) {
	for _, mode := range []string{"late-success", "late-ready", "job-timeout", "ready", "replaced", "pending", "uncertain", "inferred"} {
		t.Run(mode, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				d, m, cfg := setup(t)
				cfg.RestartPolicy.HealthTimeoutSec = 1
				d.LaunchFastFailWindow = 20 * time.Second
				v, err := d.Registry.Get(t.Context(), cfg.FrameworkVersionID)
				check(t, err)
				d.ReadCmdline = func(uint32) ([]string, error) {
					return []string{v.BinaryPath, "--model", cfg.ModelPath, "--host", cfg.ListenHost, "--port", "8200", "--metrics"}, nil
				}
				d.Manager = launchManager{m, func(ctx context.Context, name string, timeout time.Duration) error {
					// 主进程启动后，wait-ready 才开始自己的 1 秒倒计时。
					time.Sleep(100 * time.Millisecond)
					m.props[name] = systemd.UnitProperties{ActiveState: "activating", MainPID: 42, InvocationID: "started"}
					time.Sleep(time.Second)
					if ctx.Err() != nil || timeout != 16*time.Second {
						t.Error("wait-ready 返回前启动作业就已过期", ctx.Err(), timeout)
					}
					m.props[name] = systemd.UnitProperties{ActiveState: "active", MainPID: 42, InvocationID: "started"}
					switch mode {
					case "late-success", "late-ready":
						return nil
					case "inferred":
						return systemd.ErrJobOutcomeInferred
					}
					<-ctx.Done()
					if mode == "uncertain" {
						return errors.Join(ctx.Err(), systemd.ErrJobStateUncertain)
					}
					return ctx.Err()
				}}
				m.listJobs = func(_ context.Context, name string) ([]systemd.ActiveJob, error) {
					if mode == "pending" {
						return []systemd.ActiveJob{{ID: 91, Unit: name, Type: "restart", State: "waiting"}}, nil
					}
					return nil, nil
				}
				d.TailInvocationLogs = func(_ context.Context, name, id string) (string, error) {
					if mode == "replaced" {
						m.props[name] = systemd.UnitProperties{ActiveState: "active", MainPID: 42, InvocationID: "replacement"}
					}
					return id, nil
				}
				d.TailLogs = func(context.Context, string) (string, error) { return "history", nil }
				d.HTTPClient = &http.Client{Transport: transport(func(r *http.Request) (*http.Response, error) {
					if r.Context().Err() != nil {
						t.Error("收尾复查沿用了过期的就绪时限")
					}
					code := 503
					if mode == "ready" || mode == "late-ready" {
						code = 200
					}
					return &http.Response{StatusCode: code, Body: http.NoBody}, nil
				})}
				s := NewService(d)
				i, st, err := s.CreateAndLaunch(t.Context(), cfg, "")
				check(t, err)
				got, err := s.Status(t.Context(), i.ID)
				check(t, err)
				if mode == "late-ready" {
					if st.State != "running" || got.State != "running" || slices.Contains(m.calls, "stop") {
						t.Fatal("作业在余量内成功且健康检查通过，不应停服或报错", st, got, m.calls)
					}
					return
				}
				cleanup := mode == "late-success" || mode == "job-timeout"
				if st.State != "failed" || got.State != "failed" || st.NeedsReview == cleanup || got.NeedsReview != st.NeedsReview ||
					slices.Contains(m.calls, "stop") != cleanup || unitStopped(m.props[i.UnitName]) != cleanup {
					t.Fatal(st, got, m.calls)
				}
				if mode == "replaced" && (got.InvocationID != "replacement" || got.FailedInvocationID != "started" || !got.TailLogsFromInvocation || got.TailLogs != "started") {
					t.Fatal("失败诊断混入了替换批次", got)
				}
				if cleanup {
					if got.InvocationID != "" || got.FailedInvocationID != "started" || got.TailLogs != "started" {
						t.Fatal("自动停止后仍沿用了失败的启动批次", got)
					}
					check(t, s.StopIfCurrent(t.Context(), i.ID, &got.InvocationID, nil))
				}
			})
		})
	}
}

func TestCommandRevisionDuringLaunch(t *testing.T) {
	d, m, cfg := setup(t)
	started := make(chan struct{})
	d.Manager = launchManager{m, func(ctx context.Context, _ string, _ time.Duration) error {
		close(started)
		<-ctx.Done()
		return ctx.Err()
	}}
	s := NewService(d)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	i, err := s.Create(ctx, cfg, "初始")
	check(t, err)
	old := "old"
	for _, restart := range []bool{false, true} {
		_, err = s.LaunchChecked(ctx, i.ID, i.CurrentRevisionID, restart, &old, &old)
		if err != StaleRevision(i.CurrentRevisionID) || s.HasActiveLaunch(i.ID) {
			t.Fatal("资源预留后没有在启动锁内核对修订", err)
		}
	}
	_, err = s.LaunchChecked(ctx, i.ID, i.CurrentRevisionID, false, nil, &i.CurrentRevisionID)
	check(t, err)
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("未提交启动作业")
	}
	if err := s.StopIfCurrent(ctx, i.ID, nil, &old); err != StaleRevision(i.CurrentRevisionID) || !s.HasActiveLaunch(i.ID) {
		t.Fatal("旧修订不应中断加载", err)
	}
	check(t, s.StopIfCurrent(ctx, i.ID, nil, &i.CurrentRevisionID))
	if s.HasActiveLaunch(i.ID) || !slices.Contains(m.calls, "stop") {
		t.Fatal("没有中断加载", m.calls)
	}
}

type changedBatch struct {
	*manager
	reads int
}

func (m *changedBatch) GetUnitProperties(ctx context.Context, name string) (systemd.UnitProperties, error) {
	m.reads++
	if m.reads == 2 {
		m.props[name] = systemd.UnitProperties{ActiveState: "active", MainPID: 51, InvocationID: "new"}
	}
	return m.manager.GetUnitProperties(ctx, name)
}

func TestStopAndRestartRecheckBatch(t *testing.T) {
	for _, restart := range []bool{false, true} {
		synctest.Test(t, func(t *testing.T) {
			ctx := t.Context()
			d, m, cfg := setup(t)
			s := NewService(d)
			i, err := s.Create(ctx, cfg, "")
			check(t, err)
			s.d.Manager = &changedBatch{manager: m}
			old := "old"
			m.props[i.UnitName] = systemd.UnitProperties{ActiveState: "active", MainPID: 50, InvocationID: old}
			if restart {
				_, err = s.LaunchChecked(ctx, i.ID, "", true, &old, nil)
				check(t, err)
				synctest.Wait()
				got, err := s.Status(ctx, i.ID)
				check(t, err)
				if got.State != "running" || got.InvocationID != "new" || got.StartWarning != ErrStateChanged.Error() {
					t.Fatal(got)
				}
			} else if err = s.StopIfCurrent(ctx, i.ID, &old, nil); !errors.Is(err, ErrStateChanged) {
				t.Fatal(err)
			}
			if slices.Contains(m.calls, "stop") || slices.Contains(m.calls, "start") {
				t.Fatal(m.calls)
			}
		})
	}
}

func TestFailedStopDoesNotHideExit(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx := t.Context()
		d, m, cfg := setup(t)
		d.Manager = timeoutManager{m, t, nil}
		s := NewService(d)
		i, err := s.Create(ctx, cfg, "")
		check(t, err)
		m.props[i.UnitName] = systemd.UnitProperties{ActiveState: "active", MainPID: 42, InvocationID: "old"}
		_, err = s.LaunchChecked(ctx, i.ID, "", true, nil, nil)
		check(t, err)
		synctest.Wait()
		got, err := s.Status(ctx, i.ID)
		check(t, err)
		if got.State != "running" || got.StartWarning != "重启没有成功，仍在运行原来的进程："+context.DeadlineExceeded.Error() {
			t.Fatal(got)
		}
		for _, cause := range []error{nil, context.DeadlineExceeded, systemd.ErrJobNotSubmitted} {
			if cause != nil {
				if cause == systemd.ErrJobNotSubmitted {
					s.d.Manager = interruptedStop{m, "inactive", cause}
				}
				if err = s.Stop(ctx, i.ID); !errors.Is(err, cause) {
					t.Fatal(err)
				}
			}
			s.observedStop(i.UnitName, "old", "exited")
			why, _, err := s.stopReason(ctx, i.UnitName, "old")
			if err != nil || why != "exited" {
				t.Fatal(cause, why, err)
			}
		}
		check(t, s.RecordStop(ctx, i.UnitName, "new"))
		check(t, s.ForgetStop(ctx, i.UnitName, "old"))
		why, _, err := s.stopReason(ctx, i.UnitName, "new")
		if err != nil || why != "requested" {
			t.Fatal(why, err)
		}
	})
}

package instance

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/systemd"
)

func (m *manager) StartUnit(_ context.Context, name string, _ time.Duration) error {
	m.calls = append(m.calls, "start")
	m.props[name] = systemd.UnitProperties{ActiveState: "active", MainPID: 42}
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

func TestStartAndRollback(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	cfg.RestartPolicy.HealthTimeoutSec = 1
	cfg.RestartPolicy.StartLimitBurst = 3
	cfg.Args = []ArgEntry{{"--alias", "$model"}}
	v, err := d.Registry.Get(ctx, cfg.FrameworkVersionID)
	check(t, err)
	raw := []string{v.BinaryPath, "--model", cfg.ModelPath, "--host", cfg.ListenHost, "--port", "8200", "--alias", "$model"}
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
	cfg.Args = []ArgEntry{{"--alias", "broken"}}
	_, err = s.SaveConfig(ctx, a.ID, cfg, SaveOptions{})
	check(t, err)
	if _, err := s.Restart(ctx, a.ID); err == nil || !strings.Contains(err.Error(), "cmdline") {
		t.Fatalf("进程实际参数不符: %v", err)
	}
	if m.props[a.UnitName].ActiveState != "inactive" {
		t.Fatal("参数不符进程未停止")
	}
	fail = true
	raw[len(raw)-1] = "broken"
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
	raw[len(raw)-1] = "$model"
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
	cfg.Args = []ArgEntry{{"-c", "42"}}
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
		return []string{v.BinaryPath, "--model", cfg.ModelPath, "--host", cfg.ListenHost, "--port", "8200"}, nil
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
}

type timeoutManager struct {
	*manager
	t *testing.T
}

func (m timeoutManager) StartUnit(ctx context.Context, name string, timeout time.Duration) error {
	deadline, ok := ctx.Deadline()
	if !ok || time.Until(deadline) > time.Second || timeout != time.Second {
		m.t.Fatal("启动作业没有使用就绪截止时间", timeout)
	}
	m.props[name] = systemd.UnitProperties{ActiveState: "active", MainPID: 33, InvocationID: "new"}
	return context.DeadlineExceeded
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
	d.Manager = timeoutManager{m, t}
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
	ctx := t.Context()
	d, m, cfg := setup(t)
	v, err := d.Registry.Get(ctx, cfg.FrameworkVersionID)
	check(t, err)
	slow := &slowStartManager{manager: m}
	d.Manager = slowRestartManager{slow, t}
	cfg.RestartPolicy.TimeoutStopSec = 5 // 实际生效的 systemd 停止时限为 60 秒。
	cfg.RestartPolicy.HealthTimeoutSec = 1
	d.ReadCmdline = func(uint32) ([]string, error) {
		return []string{v.BinaryPath, "--model", cfg.ModelPath, "--host", cfg.ListenHost, "--port", "8200"}, nil
	}
	d.HTTPClient = &http.Client{Transport: transport(func(r *http.Request) (*http.Response, error) {
		if deadline, ok := r.Context().Deadline(); !ok || !deadline.Equal(slow.deadline) || time.Until(deadline) > 400*time.Millisecond {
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
}

type slowStartManager struct {
	*manager
	deadline time.Time
}

func (m *slowStartManager) StartUnit(ctx context.Context, name string, timeout time.Duration) error {
	m.deadline, _ = ctx.Deadline()
	time.Sleep(650 * time.Millisecond)
	return m.manager.StartUnit(ctx, name, timeout)
}

func TestStartAndHealthShareDeadline(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	slow := &slowStartManager{manager: m}
	d.Manager = slow
	cfg.RestartPolicy.HealthTimeoutSec = 1
	d.TailLogs = func(context.Context, string) (string, error) { return "", nil }
	probed := false
	d.HTTPClient = &http.Client{Transport: transport(func(r *http.Request) (*http.Response, error) {
		probed = true
		if deadline, ok := r.Context().Deadline(); !ok || !deadline.Equal(slow.deadline) {
			t.Fatalf("健康检查另起了等待时间: %v, 作业截止时间 %v", deadline, slow.deadline)
		}
		<-r.Context().Done()
		return nil, r.Context().Err()
	})}
	s := NewService(d)
	i, err := s.Create(ctx, cfg, "initial")
	check(t, err)
	_, err = s.Start(ctx, i.ID)
	if !errors.Is(err, context.DeadlineExceeded) || !probed || time.Since(slow.deadline) > 400*time.Millisecond {
		t.Fatal("启动和健康检查未共用一秒超时", err, time.Since(slow.deadline))
	}
}

func TestStartTimeoutKeepsFailure(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	d.Manager = timeoutManager{m, t}
	cfg.RestartPolicy.HealthTimeoutSec = 1
	d.TailLogs = func(context.Context, string) (string, error) {
		if slices.Contains(m.calls, "stop") {
			t.Fatal("停服前未抓取日志")
		}
		return "startup error", nil
	}
	s := NewService(d)
	i, e := s.Create(ctx, cfg, "start")
	check(t, e)
	st, e := s.Start(ctx, i.ID)
	if !errors.Is(e, context.DeadlineExceeded) || st.MainPID != 33 || st.InvocationID != "new" || !slices.Contains(m.calls, "stop") {
		t.Fatal(st, e)
	}
	got, e := s.Status(ctx, i.ID)
	check(t, e)
	if got.State != "failed" || got.TailLogs != "startup error" {
		t.Fatal(got)
	}
}

package instance

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/unitgen"
)

func launchVenv(t *testing.T, registry *framework.Registry, fw string) framework.FrameworkVersion {
	t.Helper()
	root := t.TempDir()
	check(t, os.Mkdir(filepath.Join(root, "bin"), 0700))
	check(t, os.WriteFile(filepath.Join(root, "pyvenv.cfg"), nil, 0600))
	entry, packages := "sglang", `{"sglang":"0.5.0"}`
	help := "  --log-level LEVEL  logging\n  --enable-metrics  metrics\n  --tp-size N  parallelism"
	switch fw {
	case framework.FrameworkKTransformers:
		packages = `{"sglang-kt":"0.7.2","kt-kernel":"0.7.1"}`
		help += "\n  --kt-method NAME  method\n  --kt-weight-path PATH  weights"
	case framework.FrameworkVLLM:
		entry, packages = "vllm", `{"vllm":"0.28.0"}`
		help = "  --uvicorn-log-level LEVEL  logging\n  --tensor-parallel-size N  parallelism"
	}
	help += "\n  --config PATH  config file"
	python := "#!/bin/sh\nif [ \"$*\" = '-I -m sglang.launch_server --help' ]; then exec /bin/sh \"${0%/*}/sglang\"; elif [ \"$1\" = -I ]; then echo '" + packages + "'; else exec /bin/sh \"$@\"; fi\n"
	check(t, os.WriteFile(filepath.Join(root, "bin/python"), []byte(python), 0700))
	check(t, os.WriteFile(filepath.Join(root, "bin", entry), []byte("#!/bin/sh\necho '"+help+"'\n"), 0700))
	v, err := registry.RegisterVersion(t.Context(), framework.RegisterRequest{Framework: fw, InstallRoot: root})
	check(t, err)
	return v
}

func TestCreateAndLaunchFrameworks(t *testing.T) {
	for fw, health := range map[string]int{"llama.cpp": 180, "sglang": 600, "ktransformers": 1200, "vllm": 600} {
		t.Run(fw, func(t *testing.T) {
			ctx := t.Context()
			d, m, cfg := setup(t)
			d.UnitPrefix, d.RuntimeRootDir = "custom-", "/run/user/1010"
			v, err := d.Registry.Get(ctx, cfg.FrameworkVersionID)
			check(t, err)
			cfg.APIKeyFile = "/keys/inference"
			cfg.ModelPath = "/models/my $model 50%"
			cfg.Env = []unitgen.EnvPair{{Key: "CUDA_VISIBLE_DEVICES", Value: "0"}}
			cfg.Args = []ArgEntry{{Flag: "--metrics"}}
			python := fw != framework.FrameworkLlamaCpp
			logFlag := "--log-level"
			if python {
				v = launchVenv(t, d.Registry, fw)
				cfg.FrameworkVersionID = v.ID
				cfg.Args = []ArgEntry{{Flag: "--tp-size", Value: "1"}}
				if fw == framework.FrameworkVLLM {
					cfg.Args[0].Flag, logFlag = "--tensor-parallel-size", "--uvicorn-log-level"
				}
				if fw == framework.FrameworkKTransformers {
					cfg.WorkingDir = t.TempDir()
					weights := filepath.Join(cfg.WorkingDir, "experts")
					check(t, os.Mkdir(weights, 0700))
					check(t, os.WriteFile(filepath.Join(weights, "part.gguf"), nil, 0600))
					cfg.CompanionPaths = []string{"experts"}
					cfg.Args = append(cfg.Args, ArgEntry{Flag: "--kt-method", Value: "LLAMAFILE"})
				}
				bad := cfg
				bad.Args = []ArgEntry{{Flag: logFlag, Value: "info"}}
				if err := ValidateConfig(bad, v, nil); err == nil || !strings.Contains(err.Error(), "warning") {
					t.Fatal("接受了会打印密钥的日志级别", err)
				}
			}
			var raw []string
			d.ReadCmdline = func(uint32) ([]string, error) { return raw, nil }
			d.HTTPClient = &http.Client{Transport: transport(func(*http.Request) (*http.Response, error) {
				return &http.Response{StatusCode: http.StatusOK, Body: http.NoBody}, nil
			})}
			s := NewService(d)
			plan, err := s.LaunchPlan(cfg, v)
			check(t, err)
			raw = append([]string{plan.BinaryPath}, plan.Args...)
			args, err := s.CommandArgs(cfg, v)
			check(t, err)
			cmd, warn, err := s.PreviewCommand(ctx, cfg)
			check(t, err)
			want, err := unitgen.FormatExecStart(plan.BinaryPath, args)
			check(t, err)
			if cmd != want || !slices.Equal(args, plan.Args) || warn != python || plan.UsesRuntimeConfigKey != python {
				t.Fatal("命令预览与启动计划不一致", cmd, plan)
			}
			i, st, err := s.CreateAndLaunch(ctx, cfg, "")
			check(t, err)
			if st.State != "running" || i.Config.Source != "managed" || s.hasActiveLaunch(i.ID) {
				t.Fatal(i, st)
			}
			stored, err := s.Get(ctx, i.ID)
			check(t, err)
			revs, err := s.ListRevisions(ctx, i.ID)
			check(t, err)
			policy := RestartPolicy{HealthTimeoutSec: health, TimeoutStopSec: 60, StartLimitBurst: 3, RestartSec: 15, StartLimitIntervalSec: 3 * (health + 60 + 15 + 60), UMask: "0077"}
			if stored.LastHealthyRevisionID != i.CurrentRevisionID || stored.Config.RestartPolicy != policy || len(revs) != 1 || !revs[0].StartSucceeded || revs[0].Summary != "开启生产" {
				t.Fatal(stored, revs)
			}
			text := read(t, filepath.Join(m.dir, i.UnitName))
			for _, line := range []string{"ExecStart=" + cmd, "StartLimitBurst=3", "RestartSec=15", "TimeoutStopSec=60", fmt.Sprintf("StartLimitIntervalSec=%d", policy.StartLimitIntervalSec), fmt.Sprintf("--timeout %d;", health), `Environment="CUDA_VISIBLE_DEVICES=0"`} {
				if !strings.Contains(text, line) {
					t.Fatalf("服务定义缺少 %s", line)
				}
			}
			if python {
				dir := "llm-monitor-runtime/custom-" + cfg.Name
				for _, line := range []string{"RuntimeDirectory=" + dir, `ExecStartPre="` + v.InstallRoot + `/bin/python"`, `"--config" "/run/user/1010/` + dir + `/config.yaml"`, `"` + logFlag + `" "warning"`} {
					if !strings.Contains(text, line) {
						t.Fatal("运行时配置或日志级别不符", line)
					}
				}
				entry := []string{v.InstallRoot + "/bin/python", v.BinaryPath, "serve"}
				if fw == framework.FrameworkKTransformers {
					entry = []string{entry[0], "-I", "-m", "sglang.launch_server"}
				}
				if !slices.Equal(raw[:len(entry)], entry) || strings.Contains(cmd, cfg.APIKeyFile) || strings.Contains(cmd, "--api-key") {
					t.Fatal("Python 命令不符合密钥约定", cmd)
				}
				if fw == framework.FrameworkVLLM && !strings.Contains(text, `Environment="VLLM_LOGGING_LEVEL=WARNING"`) || fw != framework.FrameworkVLLM && !slices.Contains(args, "--enable-metrics") || fw == framework.FrameworkKTransformers && !slices.Contains(args, "--kt-weight-path") {
					t.Fatal("未使用框架指定的环境变量或参数", plan)
				}
			} else if raw[0] != v.BinaryPath || !strings.Contains(cmd, `"--api-key-file" "/keys/inference"`) || strings.Contains(text, "RuntimeDirectory=") {
				t.Fatal("llama.cpp 应直接读取密钥文件", cmd)
			}
			dbus, err := unitgen.ExpectedDBusArgv(raw[0], raw[1:])
			check(t, err)
			if len(st.ExecStart) != 1 || !slices.Equal(st.ExecStart[0], dbus) {
				t.Fatal("D-Bus 参数不符", st.ExecStart)
			}
			check(t, s.CompareRuntimeCmdline(ctx, i, 42))
			raw[0] = "/wrong"
			if s.CompareRuntimeCmdline(ctx, i, 42) == nil {
				t.Fatal("运行中进程可执行文件不符却通过了检查")
			}
			m.calls, m.mismatch = nil, true
			if _, err := s.StartAsync(ctx, i.ID); err == nil || slices.Contains(m.calls, "start") || s.hasActiveLaunch(i.ID) {
				t.Fatal("D-Bus 命令不符时不应提交启动作业", err)
			}
		})
	}
}

func TestLaunchDefaultsAndPreviewRoot(t *testing.T) {
	d, _, cfg := setup(t)
	s := NewService(d)
	if s.d.HTTPClient.Timeout != 10*time.Second || s.d.LaunchFastFailWindow != 3*time.Second {
		t.Fatal("单次探测或快返等待时间不符")
	}
	p := RestartPolicy{StartLimitBurst: 4, HealthTimeoutSec: 900, RestartSec: 7, TimeoutStopSec: 25}
	if got := p.defaultsFor("sglang").StartLimitIntervalSec; got != 4*(900+25+7+60) {
		t.Fatal(got)
	}
	p.StartLimitBurst = int(^uint(0) >> 1)
	if got := p.defaults().StartLimitIntervalSec; got != maxPolicySeconds {
		t.Fatal(got)
	}
	v := launchVenv(t, d.Registry, "sglang")
	cfg.FrameworkVersionID, cfg.APIKeyFile = v.ID, "/keys/inference"
	t.Setenv("XDG_RUNTIME_DIR", "")
	cmd, warn, err := s.PreviewCommand(t.Context(), cfg)
	check(t, err)
	if !warn || !strings.Contains(cmd, "/run/user/runtime/llm-monitor-runtime/llm-test-1/config.yaml") {
		t.Fatal(cmd)
	}
	if _, err := s.Create(t.Context(), cfg, ""); err == nil || !strings.Contains(err.Error(), "XDG_RUNTIME_DIR") {
		t.Fatal("预览用的占位路径写入了服务定义", err)
	}
	t.Setenv("XDG_RUNTIME_DIR", "/run/user/1000")
	plan, err := s.LaunchPlan(cfg, v)
	check(t, err)
	if !slices.Contains(plan.Args, "/run/user/1000/llm-monitor-runtime/llm-test-1/config.yaml") {
		t.Fatal(plan)
	}
}

func TestLaunchPortConflicts(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	var probeErr error
	free, calls := false, 0
	d.CheckPortFree = func(host string, port int) (bool, error) {
		calls++
		if host != cfg.ListenHost || port != cfg.ListenPort {
			t.Fatal(host, port)
		}
		return free, probeErr
	}
	s := NewService(d)
	if _, _, err := s.CreateAndLaunch(ctx, cfg, ""); err == nil || !strings.Contains(err.Error(), "其他进程") {
		t.Fatal(err)
	}
	free, probeErr = true, errors.New("无法读监听表")
	if _, err := s.Create(ctx, cfg, ""); !errors.Is(err, probeErr) {
		t.Fatal(err)
	}
	list, err := s.List(ctx, true)
	check(t, err)
	if calls != 2 || len(list) != 0 || len(m.calls) != 0 {
		t.Fatal(calls, list, m.calls)
	}
	probeErr = nil
	i, err := s.Create(ctx, cfg, "")
	check(t, err)
	cfg.ListenPort++
	if _, err := s.Create(ctx, cfg, ""); err == nil || !strings.Contains(err.Error(), cfg.Name) {
		t.Fatal("允许同名覆盖", err)
	}
	cfg.ListenPort--
	cfg.Name = "other"
	for _, host := range []string{"localhost", "127.0.0.1", "::ffff:127.0.0.1", "0.0.0.0", "::"} {
		cfg.ListenHost = host
		if _, _, err := s.CreateAndLaunch(ctx, cfg, ""); err == nil || !strings.Contains(err.Error(), i.Config.Name) {
			t.Fatal(host, err)
		}
	}
	if calls != 3 {
		t.Fatal("同库监听冲突应在系统探测之前拦截", calls)
	}
	check(t, s.Delete(ctx, i.ID))
	_, err = s.Create(ctx, cfg, "")
	check(t, err)
}

func TestInitialMetricsPersistOnlyOnCreation(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	s := NewService(d)
	cfg.Args = []ArgEntry{{Flag: "--alias", Value: "demo"}}
	i, err := s.Create(ctx, cfg, "")
	check(t, err)
	revs, err := s.ListRevisions(ctx, i.ID)
	check(t, err)
	if args := revs[0].Config.Args; len(args) != 2 || args[1].Flag != "--metrics" || !strings.Contains(read(t, filepath.Join(m.dir, i.UnitName)), `"--alias" "demo" "--metrics"`) {
		t.Fatal("首个修订与服务定义的指标参数不符", args)
	}
	changed, err := s.SaveConfig(ctx, i.ID, cfg, SaveOptions{})
	check(t, err)
	if len(changed.Config.Args) != 1 {
		t.Fatal("保存时重新添加了用户删除的参数", changed.Config.Args)
	}
	v, err := d.Registry.Get(ctx, cfg.FrameworkVersionID)
	check(t, err)
	binary := read(t, v.BinaryPath)
	for _, help := range []string{strings.ReplaceAll(binary, "--metrics", "--test-unused"), binary} {
		check(t, os.WriteFile(v.BinaryPath, []byte(help), 0700))
		plan, err := s.preflight(ctx, changed)
		check(t, err)
		if slices.Contains(plan.spec.Args, "--metrics") {
			t.Fatal("刷新框架版本后改变了修订命令", plan.spec.Args)
		}
	}
	cfg.Source, cfg.Name, cfg.ListenPort = "takeover", "taken", 8201
	taken, err := s.Create(ctx, cfg, "")
	check(t, err)
	if len(taken.Config.Args) != 1 || strings.Contains(read(t, filepath.Join(m.dir, taken.UnitName)), "--metrics") {
		t.Fatal("接管不应添加指标参数", taken.Config.Args)
	}
}

type launchManager struct {
	*manager
	start func(context.Context, string, time.Duration) error
}

func (m launchManager) StartUnit(ctx context.Context, name string, timeout time.Duration) error {
	return m.start(ctx, name, timeout)
}

func TestCreateAndLaunchFastFailure(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	d.Manager = launchManager{m, func(context.Context, string, time.Duration) error {
		return errors.New("启动作业失败")
	}}
	d.TailLogs = func(context.Context, string) (string, error) { return "模型权重不可读", nil }
	s := NewService(d)
	i, st, err := s.CreateAndLaunch(ctx, cfg, "首次启动")
	check(t, err)
	if st.State != "failed" || st.Reason != "启动作业失败" || st.TailLogs != "模型权重不可读" || s.hasActiveLaunch(i.ID) {
		t.Fatal(st)
	}
	got, err := s.Status(ctx, i.ID)
	check(t, err)
	revs, err := s.ListRevisions(ctx, i.ID)
	check(t, err)
	if got.State != st.State || got.Reason != st.Reason || got.TailLogs != st.TailLogs || len(revs) != 1 || revs[0].StartSucceeded || revs[0].Summary != "首次启动" || len(revs[0].Config.Args) != 1 || revs[0].Config.Args[0].Flag != "--metrics" {
		t.Fatal(got, revs)
	}
}

func TestStopDuringLaunch(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	m.props["llm-test-1.service"] = systemd.UnitProperties{ActiveState: "failed", InvocationID: "previous"}
	d.LaunchFastFailWindow = 20 * time.Millisecond
	started := make(chan context.Context, 1)
	d.Manager = launchManager{m, func(ctx context.Context, _ string, _ time.Duration) error {
		started <- ctx
		<-ctx.Done()
		return ctx.Err()
	}}
	d.TailLogs = func(context.Context, string) (string, error) {
		t.Error("主动停止不应抓取失败日志")
		return "", nil
	}
	s := NewService(d)
	i, st, err := s.CreateAndLaunch(ctx, cfg, "")
	check(t, err)
	if st.State != "starting" || !s.hasActiveLaunch(i.ID) {
		t.Fatal(st)
	}
	var running context.Context
	select {
	case running = <-started:
	case <-time.After(time.Second):
		t.Fatal("未提交启动作业")
	}
	value, _ := s.launches.Load(i.ID)
	h := value.(*launchHandle)
	h.mu.Lock()
	phase, before := h.phase, h.beforeInvocationID
	h.mu.Unlock()
	if phase != launchSubmitted || before != "previous" {
		t.Fatal("未记录异步启动阶段和原批次", phase, before)
	}
	m.props[i.UnitName] = systemd.UnitProperties{ActiveState: "inactive", SubState: "dead"}
	st, err = s.Status(ctx, i.ID)
	check(t, err)
	if st.State != "starting" || st.ActiveState != "inactive" || st.SubState != "dead" {
		t.Fatal(st)
	}
	m.props[i.UnitName] = systemd.UnitProperties{ActiveState: "activating", SubState: "start-post"}
	st, err = s.Status(ctx, i.ID)
	check(t, err)
	if st.State != "starting" || st.SubState != "start-post" {
		t.Fatal(st)
	}
	conflict := func(err error) {
		t.Helper()
		var busy *ConflictError
		if !errors.As(err, &busy) || !strings.Contains(busy.Owner, "加载中") {
			t.Fatal("加载期间未报告操作冲突", err)
		}
	}
	_, err = s.SaveConfig(ctx, i.ID, cfg, SaveOptions{})
	conflict(err)
	_, err = s.RollbackToRevision(ctx, i.ID, i.CurrentRevisionID, SaveOptions{})
	conflict(err)
	_, err = s.RollbackToLastHealthy(ctx, i.ID, SaveOptions{})
	conflict(err)
	conflict(s.Delete(ctx, i.ID))
	for _, start := range []func(context.Context, string) (RuntimeStatus, error){s.Start, s.Restart, s.StartAsync} {
		_, err = start(ctx, i.ID)
		conflict(err)
	}
	stop, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	check(t, s.Stop(stop, i.ID))
	st, err = s.Status(ctx, i.ID)
	check(t, err)
	if running.Err() == nil || s.hasActiveLaunch(i.ID) || !slices.Contains(m.calls, "stop") || st.State != "stopped" || st.Reason != "" || st.TailLogs != "" {
		t.Fatal("主动停止后仍在启动或留下了失败状态", st, m.calls)
	}
	if _, ok := s.failures.Load(i.ID); ok {
		t.Fatal("主动停止被记成失败")
	}
}

func TestAsyncLaunchSurvivesRequestCancellation(t *testing.T) {
	d, m, cfg := setup(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	resume := make(chan struct{})
	d.Manager = launchManager{m, func(job context.Context, name string, timeout time.Duration) error {
		cancel()
		select {
		case <-job.Done():
			return job.Err()
		case <-resume:
			return m.StartUnit(job, name, timeout)
		}
	}}
	d.HTTPClient = &http.Client{Transport: transport(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Body: http.NoBody}, nil
	})}
	v, err := d.Registry.Get(ctx, cfg.FrameworkVersionID)
	check(t, err)
	d.ReadCmdline = func(uint32) ([]string, error) {
		return []string{v.BinaryPath, "--model", cfg.ModelPath, "--host", cfg.ListenHost, "--port", "8200", "--metrics"}, nil
	}
	s := NewService(d)
	i, err := s.Create(ctx, cfg, "")
	check(t, err)
	st, err := s.StartAsync(ctx, i.ID)
	check(t, err)
	value, ok := s.launches.Load(i.ID)
	close(resume)
	if ctx.Err() == nil || !ok || st.State != "starting" {
		t.Fatal(st)
	}
	h := value.(*launchHandle)
	select {
	case <-h.done:
	case <-time.After(2 * time.Second):
		t.Fatal("请求取消后后台启动未完成")
	}
	got, err := s.Get(t.Context(), i.ID)
	check(t, err)
	if h.err != nil || h.status.State != "running" || got.LastHealthyRevisionID != i.CurrentRevisionID {
		t.Fatal(h.status, h.err, got)
	}
}

func TestStopDuringAsyncHealthCheck(t *testing.T) {
	d, m, cfg := setup(t)
	probing := make(chan struct{})
	d.HTTPClient = &http.Client{Transport: transport(func(r *http.Request) (*http.Response, error) {
		close(probing)
		<-r.Context().Done()
		return nil, r.Context().Err()
	})}
	s := NewService(d)
	i, err := s.Create(t.Context(), cfg, "")
	check(t, err)
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	result := make(chan RuntimeStatus, 1)
	go func() {
		st, err := s.StartAsync(ctx, i.ID)
		if err != nil {
			t.Error(err)
		}
		result <- st
	}()
	select {
	case <-probing:
	case <-ctx.Done():
		t.Fatal("未进入健康检查")
	}
	pending, err := s.Status(ctx, i.ID)
	check(t, err)
	if pending.State != "starting" || pending.ActiveState != "active" || pending.MainPID != 42 {
		t.Fatal("健康检查未完成就报告运行中", pending)
	}
	check(t, s.Stop(ctx, i.ID))
	st := <-result
	revs, err := s.ListRevisions(ctx, i.ID)
	check(t, err)
	if st.State != "stopped" || st.Reason != "" || revs[0].StartSucceeded || strings.Count(strings.Join(m.calls, ","), "stop") != 1 {
		t.Fatal(st, revs, m.calls)
	}
}

func TestLaunchFailureEvidence(t *testing.T) {
	for _, tc := range []struct {
		name, group string
		readErr     error
		want        uint64
	}{
		{"已有控制组", "/worker", nil, 2},
		{"首次启动", "", nil, 7},
		{"控制组已回收", "/worker", os.ErrNotExist, 7},
		{"基线不可读", "/worker", os.ErrPermission, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d, m, cfg := setup(t)
			const name = "llm-test-1.service"
			m.props[name] = systemd.UnitProperties{ActiveState: "inactive", InvocationID: "previous", ControlGroup: tc.group}
			d.Manager = launchManager{m, func(_ context.Context, unit string, _ time.Duration) error {
				m.props[unit] = systemd.UnitProperties{ActiveState: "failed", InvocationID: "failed-launch", ControlGroup: "/worker"}
				return errors.New("启动作业失败")
			}}
			d.ReadCgroupOOMKill = func(cg string) (uint64, error) {
				if cg != "/worker" {
					t.Errorf("控制组为 %q", cg)
				}
				if m.props[name].InvocationID == "previous" {
					if tc.readErr != nil {
						return 0, tc.readErr
					}
					return 5, nil
				}
				return 7, nil
			}
			d.TailInvocationLogs = func(ctx context.Context, unit, id string) (string, error) {
				deadline, ok := ctx.Deadline()
				if !ok || time.Until(deadline) > 3*time.Second || unit != name || id != "failed-launch" {
					t.Errorf("启动日志查询不符: %s %s %v", unit, id, deadline)
				}
				return "Killed Bearer synthetic-value", nil
			}
			d.TailLogs = func(context.Context, string) (string, error) {
				t.Error("混入了其他启动的日志")
				return "", nil
			}
			s := NewService(d)
			i, st, err := s.CreateAndLaunch(t.Context(), cfg, "")
			check(t, err)
			if st.ControlGroup != "/worker" || st.State != "failed" || st.InvocationID != "failed-launch" || st.OOMKillDelta != tc.want || !st.TailLogsFromInvocation || !strings.Contains(st.TailLogs, "Killed") || strings.Contains(st.TailLogs, "synthetic-value") {
				t.Fatal(st)
			}
			m.props[name] = systemd.UnitProperties{ActiveState: "inactive"}
			cached, err := s.Status(t.Context(), i.ID)
			check(t, err)
			if cached.State != "failed" || cached.InvocationID != "" || cached.FailedInvocationID != st.InvocationID || cached.OOMKillDelta != tc.want || cached.TailLogs != st.TailLogs || !cached.TailLogsFromInvocation {
				t.Fatal(cached)
			}
		})
	}
}

func TestFailureKeepsRevisionAcrossSaveAndRollback(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	d.Manager = launchManager{m, func(_ context.Context, name string, _ time.Duration) error {
		m.props[name] = systemd.UnitProperties{ActiveState: "failed", InvocationID: "first-failure"}
		return errors.New("启动作业失败")
	}}
	d.TailInvocationLogs = func(_ context.Context, _, id string) (string, error) { return id, nil }
	s := NewService(d)
	first, err := s.Create(ctx, cfg, "")
	check(t, err)
	cfg.ModelPath = "/models/failed.gguf"
	cfg.Args = []ArgEntry{{Flag: "--control-vector-layer-range", Values: []string{"2", "18"}}}
	broken, err := s.SaveConfig(ctx, first.ID, cfg, SaveOptions{})
	check(t, err)
	st, err := s.StartAsync(ctx, first.ID)
	check(t, err)
	assertFailure := func(st RuntimeStatus) {
		t.Helper()
		if st.State != "failed" || st.FailedInvocationID != "first-failure" || st.FailedRevisionID != broken.CurrentRevisionID || st.FailedConfig == nil ||
			st.FailedConfig.ModelPath != "/models/failed.gguf" || len(st.FailedConfig.Args) != 1 || !slices.Equal(st.FailedConfig.Args[0].Values, []string{"2", "18"}) || !st.TailLogsFromInvocation || st.TailLogs != "first-failure" {
			t.Fatal("失败诊断未绑定启动时的修订", st, st.FailedConfig)
		}
		data, err := json.Marshal(st)
		check(t, err)
		if strings.Contains(string(data), `"FailedConfig"`) || strings.Contains(string(data), `"ModelPath"`) || !strings.Contains(string(data), `"failed_revision_id":"`+broken.CurrentRevisionID+`"`) || !strings.Contains(string(data), `"failed_invocation_id":"first-failure"`) {
			t.Fatal("诊断接口应输出批次和修订号，不输出配置快照", string(data))
		}
		st.FailedConfig.Args[0].Values[0] = "changed"
	}
	assertFailure(st)
	cfg.ModelPath = "/models/next.gguf"
	_, err = s.SaveConfig(ctx, first.ID, cfg, SaveOptions{})
	check(t, err)
	st, err = s.Status(ctx, first.ID)
	check(t, err)
	assertFailure(st)
	_, err = s.RollbackToRevision(ctx, first.ID, first.CurrentRevisionID, SaveOptions{})
	check(t, err)
	st, err = s.Status(ctx, first.ID)
	check(t, err)
	assertFailure(st)
	m.props[first.UnitName] = systemd.UnitProperties{ActiveState: "active", InvocationID: "external"}
	st, err = s.Status(ctx, first.ID)
	check(t, err)
	if st.State != "running" {
		t.Fatal(st)
	}
	s.observedStop(first.UnitName, "external", "exited")
	m.props[first.UnitName] = systemd.UnitProperties{ActiveState: "inactive"}
	st, err = s.Status(ctx, first.ID)
	check(t, err)
	if st.State != "stopped" || st.StopReason != "exited" || st.FailedInvocationID != "" {
		t.Fatal("旧启动失败盖住了新批次的停止原因", st)
	}
}

func TestSaveAndRollbackCheckListenAddress(t *testing.T) {
	ctx := t.Context()
	d, _, cfg := setup(t)
	var probes []string
	free := true
	d.CheckPortFree = func(host string, port int) (bool, error) {
		probes = append(probes, fmt.Sprintf("%s:%d", host, port))
		return free, nil
	}
	s := NewService(d)
	first, err := s.Create(ctx, cfg, "first")
	check(t, err)
	cfg.ListenHost = "127.0.0.2"
	changed, err := s.SaveConfig(ctx, first.ID, cfg, SaveOptions{})
	check(t, err)
	other := first.Config
	other.Name = "other"
	second, err := s.Create(ctx, other, "second")
	check(t, err)
	if !slices.Equal(probes, []string{"127.0.0.1:8200", "127.0.0.2:8200", "127.0.0.1:8200"}) {
		t.Fatal(probes)
	}
	free, probes = false, nil
	save := func() error { _, err := s.SaveConfig(ctx, first.ID, first.Config, SaveOptions{}); return err }
	rollback := func() error {
		_, err := s.RollbackToRevision(ctx, first.ID, first.CurrentRevisionID, SaveOptions{})
		return err
	}
	for _, op := range []func() error{save, rollback} {
		if err := op(); err == nil || !strings.Contains(err.Error(), other.Name) {
			t.Fatal("未拦截同库地址冲突", err)
		}
	}
	if len(probes) != 0 {
		t.Fatal("同库冲突不应继续探测", probes)
	}
	check(t, s.Delete(ctx, second.ID))
	for _, op := range []func() error{save, rollback} {
		if err := op(); err == nil || !strings.Contains(err.Error(), "其他进程") {
			t.Fatal("未拦截系统监听冲突", err)
		}
	}
	cfg.ListenPort++
	if _, err := s.SaveConfig(ctx, first.ID, cfg, SaveOptions{}); err == nil || !strings.Contains(err.Error(), "8201") {
		t.Fatal(err)
	}
	if !slices.Equal(probes, []string{"127.0.0.1:8200", "127.0.0.1:8200", "127.0.0.2:8201"}) {
		t.Fatal(probes)
	}
	_, err = s.SaveConfig(ctx, first.ID, changed.Config, SaveOptions{BaseRevisionID: changed.CurrentRevisionID})
	check(t, err)
	if len(probes) != 3 {
		t.Fatal("监听地址未变不应探测自身", probes)
	}
}

func TestSaveAndRollbackExcludeOwnListener(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	var hosts []string
	external := false
	d.CheckPortFree = func(string, int) (bool, error) { return true, nil }
	d.CheckPortFreeForCgroup = func(host string, port int, group string) (bool, error) {
		if group != "/worker" || port != 8200 {
			t.Fatal("未按生产实例控制组排除自身监听", group, port)
		}
		hosts = append(hosts, host)
		return !external, nil
	}
	s := NewService(d)
	i, err := s.Create(ctx, cfg, "")
	check(t, err)
	m.props[i.UnitName] = systemd.UnitProperties{ActiveState: "active", MainPID: 42, ControlGroup: "/worker"}
	cfg.ListenHost = "0.0.0.0"
	var conflict *ConflictError
	external = true
	if _, err = s.SaveConfig(ctx, i.ID, cfg, SaveOptions{}); !errors.As(err, &conflict) {
		t.Fatal("保存未拒绝外部监听", err)
	}
	external = false
	_, err = s.SaveConfig(ctx, i.ID, cfg, SaveOptions{})
	check(t, err)
	external = true
	if _, err = s.RollbackToRevision(ctx, i.ID, i.CurrentRevisionID, SaveOptions{}); !errors.As(err, &conflict) {
		t.Fatal("回退未拒绝外部监听", err)
	}
	external = false
	_, err = s.RollbackToRevision(ctx, i.ID, i.CurrentRevisionID, SaveOptions{})
	check(t, err)
	if !slices.Equal(hosts, []string{"0.0.0.0", "0.0.0.0", "127.0.0.1", "127.0.0.1"}) {
		t.Fatal(hosts)
	}
}

type slowPreflight struct {
	*manager
	reads            atomic.Int32
	entered, release chan struct{}
}

func (m *slowPreflight) GetUnitProperties(ctx context.Context, name string) (systemd.UnitProperties, error) {
	if m.reads.Add(1) == 2 { // 第一次是创建时核对写入的单元。
		close(m.entered)
		select {
		case <-ctx.Done():
			return systemd.UnitProperties{}, ctx.Err()
		case <-m.release:
			return systemd.UnitProperties{}, errors.New("预检失败")
		case <-time.After(2 * time.Second):
			return systemd.UnitProperties{}, errors.New("预检阻塞了快返")
		}
	}
	return m.manager.GetUnitProperties(ctx, name)
}

func TestCreateAndLaunchPreflightCanStopOrFailAfterReturn(t *testing.T) {
	for _, mode := range []string{"stop", "fail"} {
		t.Run(mode, func(t *testing.T) {
			d, m, cfg := setup(t)
			slow := &slowPreflight{manager: m, entered: make(chan struct{}), release: make(chan struct{})}
			d.Manager, d.LaunchFastFailWindow = slow, 10*time.Millisecond
			d.TailLogs = func(context.Context, string) (string, error) { return "preflight", nil }
			s := NewService(d)
			ctx, cancel := context.WithTimeout(t.Context(), time.Second)
			defer cancel()
			i, st, err := s.CreateAndLaunch(ctx, cfg, "first")
			check(t, err)
			value, ok := s.launches.Load(i.ID)
			if st.State != "starting" || !ok || ctx.Err() != nil {
				t.Fatal(st, ok, ctx.Err())
			}
			select {
			case <-slow.entered:
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			h := value.(*launchHandle)
			if mode == "stop" {
				check(t, s.Stop(ctx, i.ID))
			} else {
				close(slow.release)
			}
			select {
			case <-h.done:
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			got, err := s.Status(ctx, i.ID)
			check(t, err)
			if slices.Contains(m.calls, "start") || s.hasActiveLaunch(i.ID) || got.State != h.status.State {
				t.Fatal(m.calls, got, h.status)
			}
			if mode == "stop" && (!h.stopConfirmed || got.State != "stopped" || h.err != nil) ||
				mode == "fail" && (got.State != "failed" || got.Reason != "预检失败" || got.TailLogs != "preflight") {
				t.Fatal(got, h.err)
			}
		})
	}
}

type launchStopManager struct {
	launchManager
	stop func(context.Context, string, time.Duration) error
}

func (m launchStopManager) StopUnit(ctx context.Context, name string, timeout time.Duration) error {
	return m.stop(ctx, name, timeout)
}

func TestStopWaitsForSubmittedStart(t *testing.T) {
	d, m, cfg := setup(t)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	started, canceled, release, stopping := make(chan struct{}), make(chan struct{}), make(chan struct{}), make(chan struct{})
	d.LaunchFastFailWindow = 10 * time.Millisecond
	d.Manager = launchStopManager{launchManager{m, func(job context.Context, name string, timeout time.Duration) error {
		close(started)
		<-job.Done()
		close(canceled)
		select {
		case <-release:
		case <-ctx.Done():
			return ctx.Err()
		}
		return m.StartUnit(job, name, timeout)
	}}, func(ctx context.Context, name string, timeout time.Duration) error {
		close(stopping)
		return m.StopUnit(ctx, name, timeout)
	}}
	s := NewService(d)
	i, st, err := s.CreateAndLaunch(ctx, cfg, "")
	check(t, err)
	if st.State != "starting" {
		t.Fatal(st)
	}
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	result := make(chan error, 1)
	go func() { result <- s.StopIfCurrent(ctx, i.ID, &st.InvocationID, nil) }()
	select {
	case <-canceled:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	select {
	case <-stopping:
		t.Error("启动提交尚未返回就提交了停服")
	case <-time.After(30 * time.Millisecond):
	}
	close(release)
	check(t, <-result)
	if !unitStopped(m.props[i.UnitName]) || slices.Index(m.calls, "start") >= slices.Index(m.calls, "stop") {
		t.Fatal(m.calls, m.props)
	}
}

func TestStopDuringCmdlineCheck(t *testing.T) {
	for _, mode := range []string{"confirmed", "rejected", "still-running"} {
		t.Run(mode, func(t *testing.T) {
			d, m, cfg := setup(t)
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			checking, stopped := make(chan struct{}), make(chan struct{})
			stopErr := errors.New("停服作业被拒绝")
			d.Manager = launchStopManager{launchManager{m, m.StartUnit}, func(ctx context.Context, name string, timeout time.Duration) error {
				defer close(stopped)
				switch mode {
				case "rejected":
					return stopErr
				case "still-running":
					return nil
				default:
					return m.StopUnit(ctx, name, timeout)
				}
			}}
			d.LaunchFastFailWindow = 10 * time.Millisecond
			d.HTTPClient = &http.Client{Transport: transport(func(*http.Request) (*http.Response, error) {
				return &http.Response{StatusCode: 200, Body: http.NoBody}, nil
			})}
			v, err := d.Registry.Get(ctx, cfg.FrameworkVersionID)
			check(t, err)
			d.ReadCmdline = func(uint32) ([]string, error) {
				close(checking)
				select {
				case <-stopped:
				case <-ctx.Done():
					return nil, ctx.Err()
				}
				return []string{v.BinaryPath, "--model", cfg.ModelPath, "--host", cfg.ListenHost, "--port", "8200", "--metrics"}, nil
			}
			s := NewService(d)
			i, _, err := s.CreateAndLaunch(ctx, cfg, "")
			check(t, err)
			select {
			case <-checking:
			case <-ctx.Done():
				t.Fatal(ctx.Err())
			}
			value, _ := s.launches.Load(i.ID)
			h := value.(*launchHandle)
			stopResult := s.Stop(ctx, i.ID)
			got, err := s.Status(ctx, i.ID)
			check(t, err)
			revs, err := s.ListRevisions(ctx, i.ID)
			check(t, err)
			if revs[0].StartSucceeded || !h.stopping() || h.stopConfirmed != (mode == "confirmed") || got.State != h.status.State {
				t.Fatal(got, h.status, revs)
			}
			if mode == "confirmed" {
				if stopResult != nil || h.err != nil || got.State != "stopped" {
					t.Fatal(stopResult, h.err, got)
				}
			} else if stopResult == nil || h.err == nil || got.State != "failed" || got.MainPID != 42 || got.ActiveState != "active" || !strings.Contains(got.Reason, "待人工核对") {
				t.Fatal("停服未确认却清空了错误", stopResult, h.err, got)
			}
			if mode == "rejected" && (!errors.Is(h.err, stopErr) || !strings.Contains(got.Reason, stopErr.Error())) {
				t.Fatal(h.err, got)
			}
		})
	}
}

func TestStartChecksPreflightCommandAfterRegistryChange(t *testing.T) {
	d, m, cfg := setup(t)
	ctx := t.Context()
	v, err := d.Registry.Get(ctx, cfg.FrameworkVersionID)
	check(t, err)
	d.ReadCmdline = func(uint32) ([]string, error) {
		return []string{v.BinaryPath, "--model", cfg.ModelPath, "--host", cfg.ListenHost, "--port", "8200", "--metrics"}, nil
	}
	d.HTTPClient = &http.Client{Transport: transport(func(*http.Request) (*http.Response, error) {
		check(t, d.Store.Write(ctx, func(tx *sql.Tx) error {
			_, err := tx.Exec("UPDATE framework_versions SET binary_path='/updated' WHERE id=?", v.ID)
			return err
		}))
		return &http.Response{StatusCode: 200, Body: http.NoBody}, nil
	})}
	s := NewService(d)
	i, err := s.Create(ctx, cfg, "")
	check(t, err)
	st, err := s.Start(ctx, i.ID)
	check(t, err)
	if st.State != "running" || slices.Contains(m.calls, "stop") {
		t.Fatal(st, m.calls)
	}
	if err := s.CompareRuntimeCmdline(ctx, i, 42); err == nil || errors.Is(err, ErrCmdlineVerifyUnavailable) {
		t.Fatal("独立核对应使用新的登记命令", err)
	}
	i.Config.FrameworkVersionID = "missing"
	if err := s.CompareRuntimeCmdline(ctx, i, 42); !errors.Is(err, ErrCmdlineVerifyUnavailable) || !errors.Is(err, sql.ErrNoRows) {
		t.Fatal(err)
	}
}

func TestAsyncHealthTimeoutChecksOwnershipBeforeStop(t *testing.T) {
	for _, mode := range []string{"owned", "inferred", "replaced", "no-invocation", "ready-after-timeout"} {
		t.Run(mode, func(t *testing.T) {
			t.Parallel()
			d, m, cfg := setup(t)
			cfg.RestartPolicy.HealthTimeoutSec = 1
			d.Manager = launchManager{m, func(ctx context.Context, name string, timeout time.Duration) error {
				p := systemd.UnitProperties{ActiveState: "active", MainPID: 42, InvocationID: "current"}
				if mode == "no-invocation" {
					p.InvocationID = "0000"
				}
				m.props[name] = p
				if mode == "inferred" {
					return systemd.ErrJobOutcomeInferred
				}
				return nil
			}}
			probes := 0
			d.HTTPClient = &http.Client{Transport: transport(func(req *http.Request) (*http.Response, error) {
				probes++
				if probes == 1 {
					<-req.Context().Done()
					if mode == "replaced" {
						m.props["llm-test-1.service"] = systemd.UnitProperties{ActiveState: "active", MainPID: 42, InvocationID: "external"}
					}
					return nil, req.Context().Err()
				}
				code := 503
				if mode == "ready-after-timeout" {
					code = 200
				}
				return &http.Response{StatusCode: code, Body: http.NoBody}, nil
			})}
			d.TailLogs = func(context.Context, string) (string, error) { return "history", nil }
			d.TailInvocationLogs = func(context.Context, string, string) (string, error) { return "new", nil }
			s := NewService(d)
			i, st, err := s.CreateAndLaunch(t.Context(), cfg, "")
			check(t, err)
			got, err := s.Status(t.Context(), i.ID)
			check(t, err)
			if st.State != "failed" || got.State != "failed" || st.Reason != got.Reason || !strings.Contains(st.Reason, "/health") || slices.Contains(m.calls, "stop") != (mode == "owned") {
				t.Fatal(st, got, m.calls)
			}
			if mode == "owned" {
				if !unitStopped(got.UnitProperties) || !st.TailLogsFromInvocation {
					t.Fatal(st, got)
				}
			} else if got.MainPID != 42 || !strings.Contains(st.Reason, "待人工核对") {
				t.Fatal(st, got)
			}
			if mode == "inferred" && (!strings.Contains(st.Reason, systemd.ErrJobOutcomeInferred.Error()) || st.TailLogsFromInvocation) {
				t.Fatal(st)
			}
		})
	}
}

func TestInvocationLogsStrictDoesNotUseHistory(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	history, strict := 0, 0
	d.TailLogs = func(context.Context, string) (string, error) { history++; return "old OOM", nil }
	d.TailInvocationLogs = func(_ context.Context, _, id string) (string, error) {
		strict++
		if id == "ok" {
			return "Bearer synthetic-value", nil
		}
		return "partial OOM", os.ErrPermission
	}
	d.Manager = launchManager{m, func(_ context.Context, name string, _ time.Duration) error {
		m.props[name] = systemd.UnitProperties{ActiveState: "failed", InvocationID: "new"}
		return errors.New("启动失败")
	}}
	s := NewService(d)
	for _, id := range []string{"", "unreadable"} {
		if logs, ok := s.InvocationLogsStrict(ctx, "unit", id); ok || logs != "" {
			t.Fatal(logs, ok)
		}
	}
	if logs, ok := s.InvocationLogsStrict(ctx, "unit", "ok"); !ok || logs == "" || strings.Contains(logs, "synthetic-value") {
		t.Fatal(logs, ok)
	}
	if history != 0 || strict != 2 {
		t.Fatal(history, strict)
	}
	if got := s.InvocationLogs(ctx, "unit", "unreadable"); got != "old OOM" {
		t.Fatal(got)
	}
	i, st, err := s.CreateAndLaunch(ctx, cfg, "")
	check(t, err)
	cached, err := s.Status(ctx, i.ID)
	check(t, err)
	if st.TailLogsFromInvocation || cached.TailLogsFromInvocation || st.TailLogs != "old OOM" || cached.TailLogs != st.TailLogs || history != 2 || strict != 4 {
		t.Fatal(st, cached, history, strict)
	}
	s.d.TailInvocationLogs = nil
	if logs, ok := s.InvocationLogsStrict(ctx, "unit", "ok"); logs != "" || ok || history != 2 {
		t.Fatal(logs, ok, history)
	}
}

func TestRetryReportsStartingDuringPreflight(t *testing.T) {
	d, m, cfg := setup(t)
	slow := &slowPreflight{manager: m, entered: make(chan struct{}), release: make(chan struct{})}
	d.Manager, d.LaunchFastFailWindow = slow, 10*time.Millisecond
	d.TailLogs = func(context.Context, string) (string, error) { return "preflight", nil }
	s := NewService(d)
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	i, err := s.Create(ctx, cfg, "")
	check(t, err)
	m.props[i.UnitName] = systemd.UnitProperties{ActiveState: "failed", InvocationID: "previous"}
	st, err := s.StartAsync(ctx, i.ID)
	check(t, err)
	select {
	case <-slow.entered:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	value, ok := s.launches.Load(i.ID)
	if !ok || st.State != "starting" {
		t.Fatal(st, ok)
	}
	h := value.(*launchHandle)
	for range 2 {
		got, err := s.Status(ctx, i.ID)
		check(t, err)
		h.mu.Lock()
		phase := h.phase
		h.mu.Unlock()
		if got.State != "starting" || got.ActiveState != "failed" || got.InvocationID != "previous" || phase != launchPreflight {
			t.Fatal("预检期间读到了上次失败终态", got)
		}
	}
	close(slow.release)
	<-h.done
	got, err := s.Status(ctx, i.ID)
	check(t, err)
	if h.phase != launchFinished || s.HasActiveLaunch(i.ID) || got.State != "failed" || got.Reason != "预检失败" || got.FailedInvocationID != "" || got.InvocationID != "previous" {
		t.Fatal(got, h.phase)
	}
	m.props[i.UnitName] = systemd.UnitProperties{ActiveState: "failed", InvocationID: "external", NRestarts: 100}
	got, err = s.Status(ctx, i.ID)
	check(t, err)
	if got.State != "failed" || !got.CrashLoop || got.InvocationID != "external" || got.FailedInvocationID != "external" || got.Reason != "" || got.FailedRevisionID != "" {
		t.Fatal("工具外重新启动后套用了上次预检失败的记录", got)
	}
}

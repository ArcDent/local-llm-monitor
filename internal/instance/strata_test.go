package instance

import (
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"testing/synctest"
	"time"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/unitgen"
)

func TestStrataPreservesPythonUnits(t *testing.T) {
	// 使用接入 Strata 前生成的完整服务定义摘要，避免升级后误报需要重新保存。
	for fw, want := range map[string]string{
		framework.FrameworkSGLang:        "29173d09f8433e632f4b920c6a2be18a119e4f10f2cc3922fc4c8366fd28fc83",
		framework.FrameworkKTransformers: "321b586175972577d0f156e561e2e54e77568281f201f7b5c9ae82f0cc3cebd0",
		framework.FrameworkVLLM:          "28a19fc2f1298ab24453da45802f2f350274f47d1dcd595e7d33c74794e63ff4",
	} {
		s := NewService(Deps{RuntimeRootDir: "/run/user/1000", ToolBinaryPath: "/opt/tool"})
		v := framework.FrameworkVersion{Framework: fw, InstallRoot: "/opt/" + fw}
		cfg := config()
		cfg.APIKeyFile = "/data/inference.key"
		spec, err := s.unitSpec(Instance{ID: "demo", Config: cfg}, v, nil)
		check(t, err)
		_, got, _, err := unitgen.RenderInstanceUnit(spec)
		check(t, err)
		if got != want {
			t.Errorf("%s 服务定义发生变化：%s", fw, got)
		}
	}
}

func TestStrataLifecycle(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	p := framework.NewStrataPaths(t.TempDir())
	bin := filepath.Join(p.MainEngineDir(), "main")
	for path, data := range map[string]string{
		filepath.Join(p.ControlDir, "VERSION"): "0.1.93", p.ServerScript: "", p.SetupScript: "",
		p.Python: "#!/bin/sh\necho '  --config FILE  config'\n",
		filepath.Join(bin, "engine-component.json"): `{"id":"strata-engine","version":"0.1.93","entrypoint":"strata"}`,
		filepath.Join(bin, "strata"): `#!/bin/sh
case "$1" in
--version) echo '0.1.93';;
--help) echo '  --max-context N  context' >&2;;
--serve) echo 'missing qwen35moe.block_count' >&2; exit 1;;
esac
`,
	} {
		check(t, os.MkdirAll(filepath.Dir(path), 0700))
		check(t, os.WriteFile(path, []byte(data), 0700))
	}
	v, err := d.Registry.RegisterVersion(ctx, framework.RegisterRequest{Framework: framework.FrameworkStrata, InstallRoot: p.Root})
	check(t, err)
	d.StrataDirs.Base, d.RuntimeRootDir = t.TempDir(), t.TempDir()
	cfg.FrameworkVersionID = v.ID
	cfg.ModelPath = filepath.Join(d.StrataDirs.Install(), "m.json")
	cfg.Args = []ArgEntry{{Flag: "--max-context", Value: "8192"}}
	check(t, os.MkdirAll(d.StrataDirs.Install(), 0700))
	model := `{"exe":"component:strata-engine","args":["--native","/m.gguf","--max-context","512","--spec","2"]}`
	check(t, os.WriteFile(cfg.ModelPath, []byte(model), 0600))
	loaded := `{"loaded":false}`
	d.HTTPClient = &http.Client{Transport: transport(func(*http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(loaded))}, nil
	})}
	d.Manager = launchManager{m, func(ctx context.Context, name string, timeout time.Duration) error {
		check(t, m.StartUnit(ctx, name, timeout))
		props := m.props[name]
		props.ControlGroup = "/demo"
		m.props[name] = props
		return nil
	}}
	d.TailInvocationLogs = func(context.Context, string, string) (string, error) { return "控制包日志", nil }
	d.TailLogs = func(context.Context, string) (string, error) { return "", nil }
	var raw []string
	d.ReadCmdline = func(uint32) ([]string, error) { return raw, nil }
	engine := CgroupProcess{PID: 43, Exe: v.BinaryPath, Cmdline: []string{v.BinaryPath, "--serve", "--native", "/m.gguf", "--max-context", "512", "--max-context", "8192", "--spec", "3"}}
	d.ReadCgroupProcesses = func(cg string) ([]CgroupProcess, error) {
		if cg != "/demo" {
			t.Fatal(cg)
		}
		return []CgroupProcess{{PID: 44, Exe: v.StrataPaths().ComponentsDir + "-old/strata", Cmdline: engine.Cmdline}, engine}, nil
	}
	s := NewService(d)
	cmd, warn, err := s.PreviewCreateCommand(ctx, cfg)
	check(t, err)
	i, err := s.Create(ctx, cfg, "")
	check(t, err)
	unit := read(t, filepath.Join(m.dir, i.UnitName))
	if warn || !strings.Contains(unit, "\nExecStart="+cmd+"\n") || !strings.Contains(cmd, "config.json") || !strings.Contains(unit, "ExecStartPre=") {
		t.Fatal(cmd)
	}
	spec, err := s.unitSpec(i, v, nil)
	check(t, err)
	raw = append([]string{spec.BinaryPath}, spec.Args...)
	if s.probeHealth(ctx, spec) == nil {
		t.Fatal("模型没加载时不能通过健康检查")
	}
	loaded = `{"loaded":true}`
	st, err := s.Start(ctx, i.ID)
	check(t, err)
	if st.State != "running" {
		t.Fatal(st)
	}
	next := cfg
	next.Args = []ArgEntry{{Flag: "--max-context", Value: "4096"}}
	_, err = s.SaveConfig(ctx, i.ID, next, SaveOptions{})
	check(t, err)
	if st, err = s.Restart(ctx, i.ID); err != nil || st.State != "running" || unitStopped(m.props[i.UnitName]) {
		t.Fatal(st, err)
	}
	current, err := s.Status(ctx, i.ID)
	check(t, err)
	if !strings.Contains(st.StartWarning, "--max-context") || st.Reason != "" || current.StartWarning != st.StartWarning || current.Reason != "" {
		t.Fatal("启动结果和本次运行状态应单独提示未生效的参数")
	}
	props := m.props[i.UnitName]
	props.InvocationID = "external"
	m.props[i.UnitName] = props
	current, err = s.Status(ctx, i.ID)
	check(t, err)
	if current.StartWarning != "" {
		t.Fatal("其他启动批次不应显示上一次的提示")
	}
	check(t, s.Stop(ctx, i.ID))
	_, err = s.RollbackToRevision(ctx, i.ID, i.CurrentRevisionID, SaveOptions{})
	check(t, err)
	st, err = s.Start(ctx, i.ID)
	check(t, err)
	if st.State != "running" {
		t.Fatal("回退后未能按原参数启动", st)
	}
	previous := st.InvocationID
	check(t, s.Stop(ctx, i.ID))
	dir := d.StrataDirs.Instance(cfg.Name)
	check(t, os.MkdirAll(dir, 0700))
	check(t, os.WriteFile(filepath.Join(dir, "engine.log"), []byte("旧行\n"+strings.Repeat("加载中\n", 59)+"CUDA out of memory Bearer synthetic-value\n"), 0600))
	engine.Cmdline[3] = "/wrong.gguf"
	st, err = s.Start(ctx, i.ID)
	if err == nil || !strings.Contains(st.Reason, "--native") || !unitStopped(m.props[i.UnitName]) || !st.TailLogsFromInvocation {
		t.Fatal(st, err)
	}
	if !strings.HasPrefix(st.TailLogs, "控制包日志\n[Strata 引擎日志 engine.log]") || strings.Count(st.TailLogs, "加载中") != 59 || strings.Contains(st.TailLogs, "旧行") || strings.Contains(st.TailLogs, "synthetic-value") || !strings.Contains(st.TailLogs, "CUDA out of memory") {
		t.Fatal(st.TailLogs)
	}
	if logs, ok := s.InvocationLogsStrict(ctx, i.UnitName, previous); !ok || logs != "控制包日志" {
		t.Fatal("旧批次混入本次启动的引擎日志", logs)
	}
	engine.Exe = "/unrelated/strata"
	synctest.Test(t, func(t *testing.T) {
		if st, err = s.Start(t.Context(), i.ID); !errors.Is(err, ErrCmdlineVerifyUnavailable) || !st.NeedsReview || unitStopped(m.props[i.UnitName]) {
			t.Fatal(st, err)
		}
	})
	check(t, s.Stop(ctx, i.ID))
	verifyCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	s.d.ReadCgroupProcesses = func(string) ([]CgroupProcess, error) {
		cancel()
		return nil, nil
	}
	if st, err = s.Start(verifyCtx, i.ID); !errors.Is(err, context.Canceled) || !st.NeedsReview || unitStopped(m.props[i.UnitName]) {
		t.Fatal("取消引擎核对不应停止健康的生产实例", st, err)
	}
	check(t, s.Stop(ctx, i.ID))
	if !processGone(&os.PathError{Op: "read", Err: syscall.ESRCH}) || processGone(os.ErrPermission) {
		t.Fatal("进程退出和读取失败应分开处理")
	}
	before := read(t, filepath.Join(m.dir, i.UnitName))
	m.duringVerify = func(string) {
		check(t, os.WriteFile(cfg.ModelPath, []byte(strings.Replace(model, "/m.gguf", "/other.gguf", 1)), 0600))
		_, e := d.Store.DB().Exec(`UPDATE instances SET next_start_blocked_reason=? WHERE id=?`, framework.StrataModelReason, i.ID)
		check(t, e)
	}
	if _, err = s.SaveConfig(ctx, i.ID, next, SaveOptions{}); !errors.Is(err, ErrRevisionConflict) {
		t.Fatal(err)
	}
	saved, err := s.Get(ctx, i.ID)
	if err != nil || saved.NextStartBlockedReason != framework.StrataModelReason || read(t, filepath.Join(m.dir, i.UnitName)) != before {
		t.Fatal(saved, err)
	}
	m.duringVerify = nil
	_, err = d.Store.DB().Exec(`UPDATE instances SET next_start_blocked_reason='' WHERE id=?`, i.ID)
	check(t, err)
	check(t, os.WriteFile(cfg.ModelPath, []byte(model), 0600))
	m.mismatch = true
	if _, err = s.Start(ctx, i.ID); err == nil || err.Error() != framework.StrataModelReason {
		t.Fatal(err)
	}
	saved, err = s.Get(ctx, i.ID)
	check(t, err)
	if saved.NextStartBlockedReason != framework.StrataModelReason || framework.NextStartAction(saved.NextStartBlockedReason) != "resave" {
		t.Fatal(saved.NextStartBlockedReason)
	}
	m.mismatch = false
	_, err = s.SaveConfig(ctx, i.ID, cfg, SaveOptions{})
	check(t, err)
	check(t, os.WriteFile(cfg.ModelPath, []byte(strings.Replace(model, "/m.gguf", "/new.gguf", 1)), 0600))
	if _, err = s.Start(ctx, i.ID); err == nil || err.Error() != framework.StrataModelReason {
		t.Fatal(err)
	}
	check(t, s.Delete(ctx, i.ID))
	if _, err = os.Stat(dir); !os.IsNotExist(err) {
		t.Fatal("删除后仍有引擎日志", err)
	}
}

func TestStrataEngineRetryAndWarning(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		n := 0
		s := NewService(Deps{ReadCgroupProcesses: func(string) ([]CgroupProcess, error) {
			n++
			switch n {
			case 1:
				return nil, os.ErrPermission
			case 2:
				return nil, nil
			}
			return []CgroupProcess{{PID: 2, Exe: "/opt/components/strata", Cmdline: strings.Fields("strata --native /m.gguf --parallel 1 --vram-gib 23")}}, nil
		}})
		plan := startPlan{componentsDir: "/opt/components"}
		plan.spec.RuntimeConfigBase = `{"exe":"component:strata-engine","args":["--native","/m.gguf"],"user_args":["--spec-min-p","0.5","--parallel","4","--vram-reserve-mib","1024"]}`
		warning, err := s.verifyStrataEngine(t.Context(), plan.before, plan)
		if err != nil || !strings.Contains(warning, "--parallel、--spec-min-p、--vram-reserve-mib") || strings.Contains(warning, "1024") {
			t.Fatal(warning, err)
		}
		s.d.ReadCgroupProcesses = func(string) ([]CgroupProcess, error) { return nil, os.ErrPermission }
		start := time.Now()
		ctx, cancel := context.WithTimeout(t.Context(), time.Millisecond)
		defer cancel()
		if _, err = s.verifyStrataEngine(ctx, plan.before, plan); !errors.Is(err, context.DeadlineExceeded) || time.Since(start) != time.Millisecond {
			t.Fatal(err, time.Since(start))
		}
		start = time.Now()
		if _, err = s.verifyStrataEngine(t.Context(), plan.before, plan); !errors.Is(err, ErrCmdlineVerifyUnavailable) || time.Since(start) != 10*time.Second {
			t.Fatal(err, time.Since(start))
		}
	})
}

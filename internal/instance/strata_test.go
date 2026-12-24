package instance

import (
	"context"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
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
	if st, err = s.Restart(ctx, i.ID); err == nil || !strings.Contains(st.Reason, "--max-context") || !unitStopped(m.props[i.UnitName]) {
		t.Fatal(st, err)
	}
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
	if st, err = s.Start(ctx, i.ID); err == nil || !strings.Contains(st.Reason, "没有") || !unitStopped(m.props[i.UnitName]) {
		t.Fatal(st, err)
	}
	check(t, os.WriteFile(cfg.ModelPath, []byte(strings.Replace(model, "/m.gguf", "/new.gguf", 1)), 0600))
	if _, err = s.Start(ctx, i.ID); err == nil || !strings.Contains(err.Error(), "重新保存配置") {
		t.Fatal(err)
	}
	check(t, s.Delete(ctx, i.ID))
	if _, err = os.Stat(dir); !os.IsNotExist(err) {
		t.Fatal("删除后仍有引擎日志", err)
	}
}

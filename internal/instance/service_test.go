package instance

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/testutil"
	"local-llm-monitor/internal/unitgen"
)

type manager struct {
	systemd.Manager
	dir          string
	props        map[string]systemd.UnitProperties
	calls        []string
	mismatch     bool
	verifyErr    error
	duringVerify func(string)
	listJobs     func(context.Context, string) ([]systemd.ActiveJob, error)
}

func (m *manager) ListUnitJobs(ctx context.Context, name string) ([]systemd.ActiveJob, error) {
	if m.listJobs == nil {
		return nil, nil
	}
	return m.listJobs(ctx, name)
}

func (m *manager) VerifyUnit(_ context.Context, path string) error {
	m.calls = append(m.calls, "verify")
	if _, err := os.Stat(path); err != nil {
		return err
	}
	if m.duringVerify != nil {
		m.duringVerify(path)
	}
	return m.verifyErr
}

func (m *manager) DaemonReload(context.Context) error {
	m.calls = append(m.calls, "reload")
	return nil
}

var quoted = regexp.MustCompile(`"(?:[^"\\]|\\.)*"`)

func (m *manager) GetUnitProperties(_ context.Context, name string) (systemd.UnitProperties, error) {
	m.calls = append(m.calls, "read")
	p := m.props[name]
	data, err := os.ReadFile(filepath.Join(m.dir, name))
	if err != nil {
		return p, err
	}
	_, cmd, _ := strings.Cut(string(data), "\nExecStart=")
	cmd, _, _ = strings.Cut(cmd, "\n")
	var args []string
	for _, word := range quoted.FindAllString(cmd, -1) {
		a, err := strconv.Unquote(word)
		if err != nil {
			return p, err
		}
		args = append(args, strings.ReplaceAll(a, "%%", "%"))
	}
	if m.mismatch {
		args = append(args, "--extra")
	}
	p.ExecStart = [][]string{args}
	return p, nil
}

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func read(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	check(t, err)
	return string(data)
}

func setup(t *testing.T) (Deps, *manager, InstanceConfig) {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "db", "monitor.db"))
	check(t, err)
	t.Cleanup(func() { st.Close() })
	c, err := framework.LoadParamCatalog("llama.cpp")
	check(t, err)
	registry := framework.NewRegistry(st, c)
	path := filepath.Join(dir, "llama-server")
	help, err := testutil.LoadFixture("llama-b12977-help.txt")
	check(t, err)
	check(t, os.WriteFile(path, []byte("#!/bin/sh\ncat <<'EOF'\n"+string(help)+"\n--control-vector-layer-range START END    layers\nEOF\n"), 0700))
	v, err := registry.Register(t.Context(), path, []string{"/lib/llama"})
	check(t, err)
	cfg := config()
	cfg.FrameworkVersionID = v.ID
	m := &manager{dir: filepath.Join(dir, "units"), props: map[string]systemd.UnitProperties{}}
	// Linux 上 journalctl 查不到这次启动也算成功，会用空内容盖过用例里的 TailLogs。
	noJournal := func(context.Context, string, string) (string, error) {
		return "", errors.New("测试不读本机日志")
	}
	return Deps{Store: st, Registry: registry, Catalog: c, Manager: m, Locker: NewOpLocker(), UnitDir: m.dir, ToolBinaryPath: "/bin/tool", TailInvocationLogs: noJournal}, m, cfg
}

func TestPreviewCreateCommandInitialMetrics(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	s := NewService(d)
	cfg.Args = []ArgEntry{{Flag: "--alias", Value: "demo"}}
	cmd, _, err := s.PreviewCreateCommand(ctx, cfg)
	check(t, err)
	i, err := s.Create(ctx, cfg, "")
	check(t, err)
	if !strings.Contains(cmd, `"--metrics"`) || !strings.Contains(read(t, filepath.Join(m.dir, i.UnitName)), "\nExecStart="+cmd+"\n") {
		t.Fatal("新建预览与首次创建的启动命令不符", cmd)
	}
	saved, _, err := s.PreviewCommand(ctx, cfg)
	check(t, err)
	if strings.Contains(saved, `"--metrics"`) {
		t.Fatal("已有配置不应补充指标参数", saved)
	}
	for _, flag := range []string{"--no-metrics", "--no-slots"} {
		cfg.Args = []ArgEntry{{Flag: flag}}
		cmd, _, err := s.PreviewCreateCommand(ctx, cfg)
		check(t, err)
		if !strings.Contains(cmd, flag) || strings.Contains(cmd, `"--metrics"`) {
			t.Fatal("新建预览未保留用户的显式选择", flag, cmd)
		}
	}
}

func TestSaveRevision(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	s := NewService(d)
	cfg.CompanionPaths = []string{"/model/proj"}
	cfg.APIKeyFile = "/path/key"
	cfg.Env = []unitgen.EnvPair{{Key: "X", Value: "$HOME"}}
	cfg.Args = []ArgEntry{{Flag: "-ot", Value: "one"}, {Flag: "-ot", Value: "two"}, {Flag: "--metrics", Value: ""}, {Flag: "-c", Value: "80"}}
	a, err := s.Create(ctx, cfg, "初始")
	check(t, err)
	if a.UnitName != "llm-test-1.service" || !slices.Equal(m.calls, []string{"verify", "reload", "read"}) {
		t.Fatalf("%+v %v", a, m.calls)
	}
	text := read(t, filepath.Join(m.dir, a.UnitName))
	for _, want := range []string{`"--mmproj" "/model/proj"`, `"--api-key-file" "/path/key"`, `"-ot" "one" "-ot" "two" "--metrics" "-c" "80"`, `Environment="LD_LIBRARY_PATH=/lib/llama"`, `Environment="X=$HOME"`} {
		if !strings.Contains(text, want) {
			t.Fatalf("缺少 %s: %s", want, text)
		}
	}
	next := cfg
	next.Args = slices.Clone(cfg.Args)
	next.Args[3].Value = "100"
	b, err := s.SaveConfig(ctx, a.ID, next, SaveOptions{Summary: "调整上下文", Remote: true})
	check(t, err)
	got, err := s.GetByName(ctx, cfg.Name)
	check(t, err)
	list, err := s.List(ctx, false)
	check(t, err)
	if !reflect.DeepEqual(b, got) || !reflect.DeepEqual(list, []Instance{b}) || b.LastUnitRev != 2 || b.LastUnitSHA256 != fmt.Sprintf("%x", sha256.Sum256([]byte(read(t, filepath.Join(m.dir, a.UnitName))))) {
		t.Fatalf("实例与文件记录不一致 %+v %+v", b, got)
	}
	revs, err := s.ListRevisions(ctx, a.ID)
	check(t, err)
	if len(revs) != 2 || revs[0].ID != b.CurrentRevisionID || revs[0].Summary != "调整上下文" || revs[1].ID != a.CurrentRevisionID || !reflect.DeepEqual(revs[1].Config, cfg) {
		t.Fatalf("快照: %+v", revs)
	}
	restored, err := s.RollbackToRevision(ctx, a.ID, a.CurrentRevisionID, SaveOptions{})
	check(t, err)
	if restored.LastUnitRev != 3 || !reflect.DeepEqual(restored.Config, cfg) {
		t.Fatal(restored)
	}
	if _, err := s.RollbackToLastHealthy(ctx, a.ID, SaveOptions{}); err == nil {
		t.Error("没有成功记录却可以回退")
	}
	next.ModelPath = "other"
	changed, err := s.SaveConfig(ctx, a.ID, next, SaveOptions{Remote: true})
	check(t, err)
	if changed.Config.ModelPath != "other" {
		t.Fatal("远程会话未能通过专用字段修改模型路径")
	}
}

func TestDisplayName(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	s := NewService(d)
	a, err := s.Create(ctx, cfg, "a")
	check(t, err)
	other := cfg
	other.Name, other.ListenPort = "test-2", cfg.ListenPort+1
	b, err := s.Create(ctx, other, "b")
	check(t, err)
	path := filepath.Join(m.dir, a.UnitName)
	unit := read(t, path)
	m.calls = nil
	long := strings.Repeat("长", maxDisplayName)
	for _, name := range []string{"  日常 聊天  ", "\U0001F469\u200d\U0001F4BB", "❤\ufe0f", long} {
		got, err := s.SetDisplayName(ctx, a.ID, name)
		check(t, err)
		if got.DisplayName != strings.TrimSpace(name) || got.Label() != got.DisplayName || got.Config.Name != cfg.Name || got.CurrentRevisionID != a.CurrentRevisionID {
			t.Fatalf("改名结果不符: %+v", got)
		}
	}
	revs, err := s.ListRevisions(ctx, a.ID)
	check(t, err)
	if len(revs) != 1 || len(m.calls) != 0 || read(t, path) != unit {
		t.Fatal("改名不应产生修订、调用 systemd 或改动单元文件", len(revs), m.calls)
	}
	var conflict *ConflictError
	for _, name := range []string{long + "长", "两\n行", "制\t表", "分\u2028行", "\u200b", " \u200d\ufeff ", "\ufe0f", "\u0301"} {
		if _, err := s.SetDisplayName(ctx, a.ID, name); err == nil || errors.As(err, &conflict) {
			t.Fatalf("接受了不合法的显示名称 %q: %v", name, err)
		}
	}
	for _, name := range []string{"test-2", " test-2 "} {
		if _, err := s.SetDisplayName(ctx, a.ID, name); !errors.As(err, &conflict) {
			t.Fatal("和其他实例的服务名重复却没有拒绝", err)
		}
	}
	if _, err := s.SetDisplayName(ctx, b.ID, long); !errors.As(err, &conflict) {
		t.Fatal("和其他实例的显示名称重复却没有拒绝", err)
	}
	next := cfg
	next.Args = []ArgEntry{{Flag: "-c", Value: "100"}}
	saved, err := s.SaveConfig(ctx, a.ID, next, SaveOptions{})
	check(t, err)
	restored, err := s.RollbackToRevision(ctx, a.ID, a.CurrentRevisionID, SaveOptions{})
	check(t, err)
	if saved.DisplayName != long || restored.DisplayName != long {
		t.Fatal("保存或回退配置改动了显示名称", saved.DisplayName, restored.DisplayName)
	}
	// 别的实例让出服务名后也不能清空回去，否则两个实例显示同一个名字。
	if _, err := s.SetDisplayName(ctx, b.ID, cfg.Name); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SetDisplayName(ctx, a.ID, ""); !errors.As(err, &conflict) {
		t.Fatal("恢复服务名时没有检查重复", err)
	}
	if _, err := s.SetDisplayName(ctx, b.ID, " "); err != nil {
		t.Fatal(err)
	}
	if got, err := s.SetDisplayName(ctx, a.ID, cfg.Name); err != nil || got.DisplayName != "" || got.Label() != cfg.Name {
		t.Fatal("填回服务名应当等于清空", got.DisplayName, err)
	}
	_, err = s.SetDisplayName(ctx, a.ID, "临时")
	check(t, err)
	check(t, s.Delete(ctx, a.ID))
	if _, err := s.SetDisplayName(ctx, a.ID, "已删除"); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal("已删除的实例不能改名", err)
	}
	again, err := s.Create(ctx, cfg, "重建")
	check(t, err)
	if again.DisplayName != "" {
		t.Fatal("重新创建的实例带上了旧的显示名称", again.DisplayName)
	}
}

func TestDisplayNameTakenWhileCreating(t *testing.T) {
	ctx := t.Context()
	d, _, cfg := setup(t)
	s := NewService(d)
	a, err := s.Create(ctx, cfg, "a")
	check(t, err)
	other := cfg
	other.Name, other.ListenPort = "test-2", cfg.ListenPort+1
	// 端口检查在重名检查之后、写库之前。
	s.d.CheckPortFree = func(string, int) (bool, error) {
		_, err := s.SetDisplayName(ctx, a.ID, other.Name)
		return err == nil, err
	}
	var conflict *ConflictError
	if _, err := s.Create(ctx, other, "b"); !errors.As(err, &conflict) || !strings.Contains(err.Error(), other.Name) {
		t.Fatal("新建期间名字被占用却没有拒绝", err)
	}
	list, err := s.List(ctx, false)
	check(t, err)
	if len(list) != 1 || list[0].Label() != other.Name {
		t.Fatal(list)
	}
	if _, err := os.Stat(filepath.Join(d.UnitDir, d.UnitPrefix+other.Name+".service")); !os.IsNotExist(err) {
		t.Fatal("创建失败后留下了单元文件", err)
	}
}

func TestManualEditsAndFailedSave(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	s := NewService(d)
	a, err := s.Create(ctx, cfg, "a")
	check(t, err)
	path := filepath.Join(d.UnitDir, a.UnitName)
	first := read(t, path)
	cfg.Args = []ArgEntry{{Flag: "-c", Value: "100"}}
	b, err := s.SaveConfig(ctx, a.ID, cfg, SaveOptions{})
	check(t, err)
	second := read(t, path)
	cfg.Args[0].Value = "200"
	for _, text := range []string{second + "# manual\n", first} {
		check(t, os.WriteFile(path, []byte(text), 0600))
		_, err := s.SaveConfig(ctx, a.ID, cfg, SaveOptions{})
		var e *ManualEditError
		if !errors.As(err, &e) || !e.Report.RecordMismatch || !strings.Contains(e.Diff, `"200"`) || read(t, path) != text {
			t.Fatalf("未拦截或未展示待写内容: %v", err)
		}
	}
	check(t, os.WriteFile(path, []byte(second), 0600))
	check(t, os.Mkdir(path+".d", 0700))
	override := filepath.Join(path+".d", "override.conf")
	check(t, os.WriteFile(override, []byte("[Service]\nRestart=no\n"), 0600))
	m.props[a.UnitName] = systemd.UnitProperties{DropInPaths: []string{"/other.conf"}}
	_, err = s.SaveConfig(ctx, a.ID, cfg, SaveOptions{Remote: true})
	var e *ManualEditError
	if !errors.As(err, &e) || len(e.Report.DropInPaths) != 2 || !strings.Contains(e.Report.Diff, "Restart=no") {
		t.Fatalf("未返回覆盖文件: %v", err)
	}
	delete(m.props, a.UnitName)
	check(t, os.Remove(override))
	m.verifyErr = errors.New("校验失败")
	for pass := 0; pass < 2; pass++ {
		_, err := s.SaveConfig(ctx, a.ID, cfg, SaveOptions{})
		if err == nil || read(t, path) != second {
			t.Fatalf("校验失败时未还原文件: %v", err)
		}
		m.verifyErr = nil
		m.mismatch = true
	}
	m.mismatch = false
	got, err := s.Get(ctx, a.ID)
	check(t, err)
	if got.CurrentRevisionID != b.CurrentRevisionID {
		t.Fatal("拒绝的保存更新了修订")
	}
	check(t, os.WriteFile(path, []byte(first), 0600))
	check(t, os.WriteFile(override, []byte("[Service]\nRestart=no\n"), 0600))
	got, err = s.SaveConfig(ctx, a.ID, cfg, SaveOptions{Remote: true, ForceOverwrite: true})
	check(t, err)
	if _, err := os.Stat(override); !os.IsNotExist(err) || got.LastUnitRev != 3 {
		t.Fatal("确认覆盖后仍有生效的覆盖文件，或修订号错误")
	}
}

func TestManualEditDuringVerify(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	s := NewService(d)
	a, err := s.Create(ctx, cfg, "a")
	check(t, err)
	m.duringVerify = func(path string) { check(t, os.WriteFile(path, []byte("# edited while verifying"), 0600)) }
	_, err = s.SaveConfig(ctx, a.ID, cfg, SaveOptions{})
	var edits *ManualEditError
	if !errors.As(err, &edits) || read(t, filepath.Join(d.UnitDir, a.UnitName)) != "# edited while verifying" {
		t.Fatalf("校验失败后覆盖了并发手改: %v", err)
	}
}

func TestSaveConflictAndFrameworkRemovedDuringPublish(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	s := NewService(d)
	i, e := s.Create(ctx, cfg, "create")
	check(t, e)
	next, e := s.SaveConfig(ctx, i.ID, cfg, SaveOptions{BaseRevisionID: i.CurrentRevisionID})
	check(t, e)
	if _, e = s.SaveConfig(ctx, i.ID, cfg, SaveOptions{BaseRevisionID: i.CurrentRevisionID}); !errors.Is(e, ErrRevisionConflict) {
		t.Fatal(e)
	}
	if e = s.apply(ctx, &i, SaveOptions{BaseRevisionID: i.CurrentRevisionID}, nil, "", ""); !errors.Is(e, ErrRevisionConflict) {
		t.Fatal(e)
	}
	check(t, s.Delete(ctx, next.ID))
	m.duringVerify = func(string) { check(t, d.Registry.Remove(ctx, cfg.FrameworkVersionID)) }
	if _, e = s.Create(ctx, cfg, "recreate"); e == nil {
		t.Fatal("保存了已删除的框架")
	}
	if _, e = os.Stat(filepath.Join(d.UnitDir, i.UnitName)); !os.IsNotExist(e) {
		t.Fatal("残留服务文件", e)
	}
}

func TestRemoteSaveAndRollbackUseUnifiedValidation(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	s := NewService(d)
	initial, err := s.Create(ctx, cfg, "初始")
	check(t, err)
	help, err := testutil.LoadFixture("llama-b12977-help.txt")
	check(t, err)
	path := filepath.Join(t.TempDir(), "llama-server")
	check(t, os.WriteFile(path, []byte("#!/bin/sh\ncat <<'EOF'\n"+string(help)+"\n--future VALUE    future option\nEOF\n"), 0700))
	version, err := d.Registry.Register(ctx, path, nil)
	check(t, err)
	next := cfg
	next.FrameworkVersionID = version.ID
	next.ModelPath = "/models/other.gguf"
	next.CompanionPaths = []string{"/models/projector.gguf"}
	next.ListenHost, next.ListenPort = "0.0.0.0", 8300
	next.APIKeyFile, next.WorkingDir = "/keys/api-key", "/models"
	next.Env = []unitgen.EnvPair{{Key: "EXAMPLE", Value: "enabled"}}
	next.RestartPolicy.RestartSec = 3
	next.Description, next.Documentation = "远程保存", []string{"https://example.org/docs"}
	next.Autostart, next.StartOrder = true, 3
	next.Args = []ArgEntry{{Flag: "--log-file", Value: "/logs/llama.log"}, {Flag: "-ot", Value: "tensor=CPU"}, {Flag: "--future", Value: "value"}}
	saved, err := s.SaveConfig(ctx, initial.ID, next, SaveOptions{Remote: true})
	check(t, err)
	if !reflect.DeepEqual(saved.Config, next) || m.props[saved.UnitName].UnitFileState != "enabled" {
		t.Fatalf("远程专用字段、路径参数或未知参数未保存: %+v", saved.Config)
	}
	for _, remote := range []bool{false, true} {
		for _, edit := range []func(*InstanceConfig){
			func(c *InstanceConfig) { c.Args = []ArgEntry{{Flag: "--api-key", Value: "synthetic"}} },
			func(c *InstanceConfig) { c.Env = []unitgen.EnvPair{{Key: "LLAMA_API_KEY", Value: "synthetic"}} },
			func(c *InstanceConfig) { c.Env = []unitgen.EnvPair{{Key: "LLAMA_ARG_API_KEY", Value: "synthetic"}} },
		} {
			bad := next
			edit(&bad)
			before := read(t, filepath.Join(m.dir, saved.UnitName))
			if _, err := s.SaveConfig(ctx, saved.ID, bad, SaveOptions{Remote: remote}); err == nil {
				t.Fatalf("Remote=%v 绕过了受保护字段或密钥环境变量校验", remote)
			}
			if read(t, filepath.Join(m.dir, saved.UnitName)) != before {
				t.Fatal("被拒绝的配置修改了服务定义")
			}
		}
	}
	restored, err := s.RollbackToRevision(ctx, initial.ID, initial.CurrentRevisionID, SaveOptions{Remote: true})
	check(t, err)
	if !reflect.DeepEqual(restored.Config, initial.Config) || m.props[saved.UnitName].UnitFileState != "disabled" {
		t.Fatalf("远程回滚未恢复基础字段和开机自启: %+v", restored.Config)
	}
}

func TestSaveRejectsFrameworkRefreshDuringValidation(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	s := NewService(d)
	cfg.Args = []ArgEntry{{Flag: "-c", Value: "42"}}
	i, err := s.Create(ctx, cfg, "initial")
	check(t, err)
	path := filepath.Join(m.dir, i.UnitName)
	before := read(t, path)
	v, err := d.Registry.Get(ctx, cfg.FrameworkVersionID)
	check(t, err)
	m.duringVerify = func(string) {
		check(t, os.WriteFile(v.BinaryPath, []byte("#!/bin/sh\necho 'llama.cpp b2'\n"), 0700))
		_, err := d.Registry.Refresh(ctx, v.ID, false)
		check(t, err)
	}
	cfg.ModelPath = "other"
	if _, err := s.SaveConfig(ctx, i.ID, cfg, SaveOptions{}); !errors.Is(err, ErrFrameworkChanged) {
		t.Fatal("过期校验未报冲突", err)
	}
	got, err := s.Get(ctx, i.ID)
	check(t, err)
	if got.CurrentRevisionID != i.CurrentRevisionID || !strings.Contains(got.NextStartBlockedReason, "-c") || read(t, path) != before {
		t.Fatal("保存冲突未保留原修订和刷新后的阻断原因", got)
	}
}

func TestInstanceRejectsUnknownFramework(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	s := NewService(d)
	i, err := s.Create(ctx, cfg, "初始")
	check(t, err)
	path := filepath.Join(m.dir, i.UnitName)
	before := read(t, path)
	m.calls = nil
	check(t, d.Store.Write(ctx, func(tx *sql.Tx) error {
		if _, err := tx.Exec(`UPDATE framework_versions SET framework='unknown',binary_path='/missing' WHERE id=?`, cfg.FrameworkVersionID); err != nil {
			return err
		}
		_, err := tx.Exec(`UPDATE instances SET last_healthy_revision_id=current_revision_id WHERE id=?`, i.ID)
		return err
	}))
	v := framework.FrameworkVersion{ID: cfg.FrameworkVersionID, Framework: "unknown", ProbeStatus: "ready"}
	reject := func(op string, err error) {
		t.Helper()
		if err == nil || !strings.Contains(err.Error(), "unknown") {
			t.Fatalf("%s: %v", op, err)
		}
	}
	reject("校验", ValidateConfig(cfg, v, d.Catalog))
	_, err = s.CommandArgs(cfg, v)
	reject("命令预览", err)
	other := cfg
	other.Name = "other"
	other.ListenPort++
	_, err = s.Create(ctx, other, "新建")
	reject("新建", err)
	_, err = s.SaveConfig(ctx, i.ID, cfg, SaveOptions{})
	reject("保存", err)
	_, err = s.RollbackToRevision(ctx, i.ID, i.CurrentRevisionID, SaveOptions{})
	reject("回退修订", err)
	_, err = s.RollbackToLastHealthy(ctx, i.ID, SaveOptions{})
	reject("回退至上次启动成功", err)
	_, err = s.Start(ctx, i.ID)
	reject("启动", err)
	_, err = s.Restart(ctx, i.ID)
	reject("重启", err)
	if len(m.calls) != 0 || read(t, path) != before {
		t.Fatal("拒绝前已操作服务定义", m.calls)
	}
	if _, err := os.Stat(filepath.Join(m.dir, "llm-other.service")); !os.IsNotExist(err) {
		t.Fatal("新建时写入了服务定义", err)
	}
}

func TestLayerRangeRoundTrip(t *testing.T) {
	ctx := t.Context()
	d, m, cfg := setup(t)
	s := NewService(d)
	i, err := s.Create(ctx, cfg, "初始")
	check(t, err)
	v, err := d.Registry.Get(ctx, cfg.FrameworkVersionID)
	check(t, err)
	const flag = "--control-vector-layer-range"
	cfg.Args = []ArgEntry{{Flag: flag, Values: []string{"2", "18"}}}
	_, err = s.SaveConfig(ctx, i.ID, cfg, SaveOptions{})
	check(t, err)
	got, err := s.GetByName(ctx, cfg.Name)
	check(t, err)
	args, err := s.CommandArgs(got.Config, v)
	check(t, err)
	if !reflect.DeepEqual(got.Config.Args, cfg.Args) || !slices.Equal(args[len(args)-3:], []string{flag, "2", "18"}) || !strings.Contains(read(t, filepath.Join(m.dir, i.UnitName)), `"--control-vector-layer-range" "2" "18"`) {
		t.Fatal(args)
	}
	for _, bad := range []ArgEntry{
		{Flag: flag, Values: []string{"18", "2"}}, {Flag: flag, Values: []string{"1"}}, {Flag: flag, Values: []string{"1.2", "3"}},
		{Flag: flag, Value: "1", Values: []string{"2", "3"}}, {Flag: "--metrics", Values: []string{"1"}}, {Flag: "-c", Value: "3", Values: []string{"1"}},
	} {
		cfg.Args = []ArgEntry{bad}
		if err := ValidateConfig(cfg, v, d.Catalog); err == nil || !strings.Contains(err.Error(), bad.Flag) {
			t.Errorf("%+v: %v", bad, err)
		}
	}
}

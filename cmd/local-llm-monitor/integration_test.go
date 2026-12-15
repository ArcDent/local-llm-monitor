//go:build linux_integration

package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/platform"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/telemetry"
	"local-llm-monitor/internal/testutil"
	"local-llm-monitor/internal/unitgen"
)

// systemd 启动同一个测试二进制，生产命令不用增加测试专用选项。
func TestMain(m *testing.M) {
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "serve", "open", "status", "wait-ready":
			if v := os.Getenv("LLMMON_TEST_PORT"); v != "" {
				localPort, _ = strconv.Atoi(v)
			}
			os.Exit(run(os.Args[1:]))
		}
	}
	os.Exit(m.Run())
}

func TestLinuxToolLifecycle(t *testing.T) {
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithTimeout(t.Context(), 100*time.Second)
	defer cancel()
	testutil.AcquireSystemdLock(t, ctx)
	runtime := os.Getenv("XDG_RUNTIME_DIR")
	if !filepath.IsAbs(runtime) {
		t.Fatal("需要 systemd 用户运行目录")
	}
	mgrCtx, mgrCancel := context.WithCancel(context.Background())
	t.Cleanup(mgrCancel)
	m, err := systemd.NewManager(mgrCtx)
	check(err)
	t.Cleanup(func() { m.Close() })
	exe, err := os.Executable()
	check(err)
	root, err := os.MkdirTemp("/tmp", "llmmon-test-")
	check(err)
	t.Cleanup(func() { os.RemoveAll(root) })
	port := func() int {
		l, err := net.Listen("tcp4", "127.0.0.1:0")
		check(err)
		defer l.Close()
		return l.Addr().(*net.TCPAddr).Port
	}
	webPort := port()
	addr := fmt.Sprintf("http://127.0.0.1:%d", webPort)
	env := map[string]string{"XDG_CONFIG_HOME": root + "/c", "XDG_DATA_HOME": root + "/d", "XDG_RUNTIME_DIR": root + "/r", "LLMMON_TEST_PORT": strconv.Itoa(webPort)}
	for k, v := range env {
		t.Setenv(k, v)
	}
	p, err := platform.ResolvePaths()
	check(err)
	// 用户管理器只从自己的搜索目录加载 unit。测试只在那里放带随机前缀的文件。
	check(os.MkdirAll(root+"/r/systemd", 0700))
	check(os.Symlink(filepath.Join(runtime, "systemd/private"), root+"/r/systemd/private"))
	check(os.MkdirAll(root+"/c/systemd", 0700))
	unitDir := filepath.Join(runtime, "systemd/user")
	check(os.MkdirAll(unitDir, 0700))
	check(os.Symlink(unitDir, p.SystemdUserDir))
	prefix := "llmmon-test-" + strings.ToLower(rand.Text()) + "-"
	name, unit := prefix+"tool.service", prefix+"model.service"
	tool := toolService{paths: p, manager: m, name: name, binary: exe, out: io.Discard}
	drop := filepath.Join(unitDir, name+".d")
	t.Cleanup(func() {
		clean, stop := context.WithTimeout(context.Background(), 30*time.Second)
		defer stop()
		for _, u := range []string{name, unit} {
			path := filepath.Join(unitDir, u)
			if _, e := os.Stat(path); e == nil {
				m.StopUnit(clean, u, 10*time.Second)
				m.DisableUnit(clean, u)
				os.Remove(path)
			}
		}
		os.Remove(drop + "/test.conf")
		os.Remove(drop)
		m.DaemonReload(clean)
	})
	check(os.Mkdir(drop, 0700))
	settings := "[Service]\n"
	for k, v := range env {
		line, err := unitgen.FormatEnvironment(k, v)
		check(err)
		settings += "Environment=" + line + "\n"
	}
	check(os.WriteFile(drop+"/test.conf", []byte(settings), 0600))
	bin, err := exec.LookPath("fake-llama-server")
	if err != nil {
		bin = root + "/fake-llama-server"
		build := exec.CommandContext(ctx, "go", "build", "-o", bin, "../../internal/testutil/cmd/fake-llama-server")
		build.Stderr = os.Stderr
		check(build.Run())
	}
	db, err := store.Open(p.DBPath)
	check(err)
	defer db.Close()
	cat, err := framework.LoadParamCatalog("llama.cpp")
	check(err)
	reg := framework.NewRegistry(db, cat)
	v, err := reg.Register(ctx, bin, nil)
	check(err)
	inst := instance.NewService(instance.Deps{Store: db, Registry: reg, Catalog: cat, Manager: m, UnitDir: p.SystemdUserDir, ToolBinaryPath: exe, UnitPrefix: prefix})
	modelPort := port()
	for modelPort == webPort {
		modelPort = port()
	}
	i, err := inst.Create(ctx, instance.InstanceConfig{Name: "model", ModelPath: root + "/fake.gguf", FrameworkVersionID: v.ID, ListenHost: "127.0.0.1", ListenPort: modelPort, WorkingDir: root, RestartPolicy: instance.RestartPolicy{HealthTimeoutSec: 10, TimeoutStopSec: 5}, Env: []unitgen.EnvPair{{Key: "FAKE_LLAMA_ADDR", Value: fmt.Sprintf("127.0.0.1:%d", modelPort)}}}, "测试")
	check(err)
	_, err = inst.Start(ctx, i.ID)
	check(err)
	pid := func(unit string) uint32 {
		info, err := m.GetUnitProperties(ctx, unit)
		check(err)
		if info.MainPID == 0 || info.ActiveState != "active" {
			t.Fatal(unit, "没有运行")
		}
		return info.MainPID
	}
	modelPID := pid(unit)
	wait := func(ok func(context.Context) bool) {
		t.Helper()
		waitCtx, waitCancel := context.WithTimeout(ctx, 15*time.Second)
		defer waitCancel()
		for waitCtx.Err() == nil {
			if ok(waitCtx) {
				return
			}
			select {
			case <-waitCtx.Done():
			case <-time.After(100 * time.Millisecond):
			}
		}
		t.Fatalf("等待工具就绪超时: %v", waitCtx.Err())
	}
	ready := func(waitCtx context.Context) bool { return exec.CommandContext(waitCtx, exe, "status").Run() == nil }
	check(tool.install(ctx, "", true))
	wait(ready)
	first := pid(name)
	stat, err := os.Stat(p.ControlSocketPath)
	check(err)
	if stat.Mode().Perm() != 0600 || stat.Mode()&os.ModeSocket == 0 {
		t.Fatal("控制套接字权限不符")
	}
	check(platform.EnsurePrivateDir(p.RuntimeDir))
	short, stop := context.WithTimeout(ctx, 3*time.Second)
	defer stop()
	second := exec.CommandContext(short, exe, "serve")
	second.Env = append(os.Environ(), "XDG_DATA_HOME="+root+"/second")
	output, err := second.CombinedOutput()
	if err == nil || short.Err() != nil || !bytes.Contains(output, []byte("已有一份")) {
		t.Fatal("重复启动未立即拒绝")
	}
	after, err := os.Stat(p.ControlSocketPath)
	check(err)
	if !os.SameFile(stat, after) || !ready(ctx) || pid(name) != first {
		t.Fatal("首份服务受影响")
	}
	if _, err = os.Stat(root + "/second"); !os.IsNotExist(err) {
		t.Fatal("第二份服务接触了数据目录")
	}
	client := http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{}}
	defer client.CloseIdleConnections()
	get := func(b string) int {
		r, err := http.NewRequestWithContext(ctx, "GET", addr+"/api/auth/me", nil)
		check(err)
		if b != "" {
			r.Header.Set("Authorization", "Bearer "+b)
		}
		res, err := client.Do(r)
		check(err)
		defer res.Body.Close()
		return res.StatusCode
	}
	if get("") != 401 {
		t.Fatal("回环请求绕过了认证")
	}
	out, err := exec.CommandContext(ctx, exe, "open").Output()
	check(err)
	code, ok := strings.CutPrefix(strings.TrimSpace(string(out)), addr+"/#code=")
	if !ok {
		t.Fatal("open 没有返回登录码")
	}
	req, err := http.NewRequestWithContext(ctx, "POST", addr+"/api/auth/login", strings.NewReader(`{"code":"`+code+`"}`))
	check(err)
	req.Header.Set("Origin", addr)
	res, err := client.Do(req)
	check(err)
	var login struct {
		Token string `json:"session_token"`
	}
	err = json.NewDecoder(res.Body).Decode(&login)
	res.Body.Close()
	check(err)
	if res.StatusCode != 200 || login.Token == "" || get(login.Token) != 200 {
		t.Fatal("登录失败")
	}
	latest := func(waitCtx context.Context) int64 {
		var ts int64
		check(db.DB().QueryRowContext(waitCtx, "SELECT coalesce(max(ts),0) FROM samples_2s").Scan(&ts))
		return ts
	}
	wait(func(waitCtx context.Context) bool { return latest(waitCtx) != 0 })
	check(m.RestartUnit(ctx, name, 20*time.Second))
	wait(ready)
	if pid(name) == first || pid(unit) != modelPID || get(login.Token) != 200 {
		t.Fatal("升级影响了生产实例或登录会话")
	}
	check(m.StopUnit(ctx, name, 20*time.Second))
	gap := time.Now().UnixMilli()
	select {
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	case <-time.After(4200 * time.Millisecond):
	}
	check(m.StartUnit(ctx, name, 20*time.Second))
	wait(ready)
	wait(func(waitCtx context.Context) bool { return latest(waitCtx) > gap })
	q := telemetry.QueryService{Store: db}
	history, err := q.QueryRange(ctx, telemetry.RangeQuery{Range: "15m", MaxPoints: 450, EndTS: gap + 6000})
	check(err)
	missing := false
	for _, s := range history.Series {
		for _, pt := range s.Points {
			if pt.TS == gap+2000 && pt.Missing {
				missing = true
			}
		}
	}
	if !missing {
		t.Fatal("升级停机期未标记缺失")
	}
	check(tool.uninstall(ctx, nil, strings.NewReader("")))
	if _, err = os.Stat(filepath.Join(unitDir, name)); !os.IsNotExist(err) {
		t.Fatal("工具服务未删除")
	}
	if pid(unit) != modelPID {
		t.Fatal("默认卸载重启了生产实例")
	}
	for _, f := range []string{filepath.Join(unitDir, unit), p.DBPath} {
		_, err = os.Stat(f)
		check(err)
	}
}

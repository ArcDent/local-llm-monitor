//go:build linux_integration

package unitgen

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/testutil"
)

func TestRealUnitRoundTrip(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	testutil.AcquireSystemdLock(t, ctx)
	dir := t.TempDir()
	binary := buildStandIn(t, dir)
	tool := filepath.Join(dir, "tool 'quoted' \"x\" \\ %h ${HOME} `false`; 模型")
	if err := os.Symlink(binary, tool); err != nil {
		t.Fatal(err)
	}
	args := []string{"a b", `single'quote`, `double"quote`, `a\b\`, "%h%u%%", "$HOME", "${HOME}", "$$", ";", "a;b", "\t", "a\tb", "模型路径", ""}
	spec := instanceSpec()
	spec.BinaryPath, spec.Args, spec.WorkingDir = binary, args, dir
	spec.ToolBinaryPath, spec.ProbeHost = tool, "fe80::1%eth0"
	spec.AfterUnits, spec.Env = nil, nil
	spec.TimeoutStopSec = 5
	wantEnv := map[string]string{}
	for i, v := range args {
		key := "LLMMON_TEST_" + strconv.Itoa(i)
		spec.Env = append(spec.Env, EnvPair{key, v})
		wantEnv[key] = v
	}
	content, _, _, err := RenderInstanceUnit(spec)
	if err != nil {
		t.Fatal(err)
	}
	mgrCtx, mgrCancel := context.WithCancel(context.Background())
	t.Cleanup(mgrCancel)
	m, err := systemd.NewManager(mgrCtx)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { m.Close() })
	path := installRenderedUnit(t, m, content)
	name := filepath.Base(path)
	if err := m.VerifyUnit(ctx, path); err != nil {
		t.Fatalf("校验失败: %v\n%s", err, content)
	}
	if err := m.DaemonReload(ctx); err != nil {
		t.Fatal(err)
	}
	p, err := m.GetUnitProperties(ctx, name)
	if err != nil || len(p.ExecStart) != 1 {
		t.Fatalf("未加载启动命令: %+v %v", p, err)
	}
	expected, err := ExpectedDBusArgv(binary, args)
	if err != nil {
		t.Fatal(err)
	}
	if err := ComparePreStart(expected, p.ExecStart[0]); err != nil {
		t.Fatal(err)
	}
	want := append([]string{binary}, args...)
	for _, withTool := range []bool{true, false} {
		previousPID := p.MainPID
		if withTool {
			err = m.StartUnit(ctx, name, 15*time.Second)
		} else {
			if err := os.Remove(tool); err != nil {
				t.Fatal(err)
			}
			err = m.RestartUnit(ctx, name, 15*time.Second)
		}
		if err != nil {
			t.Fatal(err)
		}
		p, err = m.GetUnitProperties(ctx, name)
		if err != nil || p.ActiveState != "active" || p.MainPID == 0 || p.MainPID == previousPID {
			t.Fatalf("工具存在=%t: %+v, %v", withTool, p, err)
		}
		got := readStandIn(t, ctx, filepath.Join(dir, fmt.Sprintf("%d.json", p.MainPID)))
		if !slices.Equal(got.Args, want) || !reflect.DeepEqual(got.Env, wantEnv) {
			t.Fatalf("工具存在=%t，替身收到: %+v，预期 %q %q", withTool, got, want, wantEnv)
		}
		cmdline, err := os.ReadFile(fmt.Sprintf("/proc/%d/cmdline", p.MainPID))
		if err != nil {
			t.Fatal(err)
		}
		// 只移除内核追加的最后一个 NUL，保留结尾的空参数。
		actual := strings.Split(string(bytes.TrimSuffix(cmdline, []byte{0})), "\x00")
		if err := CompareRuntimeCmdline(want, actual); err != nil {
			t.Fatal(err)
		}
		if withTool {
			post := readStandIn(t, ctx, filepath.Join(dir, "post.json"))
			wantPost := []string{tool, "wait-ready", "--host", spec.ProbeHost, "--port", "8080", "--main-pid", fmt.Sprint(p.MainPID), "--timeout", "180"}
			if !slices.Equal(post.Args, wantPost) {
				t.Fatalf("就绪工具收到 %q，预期 %q", post.Args, wantPost)
			}
		}
	}
}

func installRenderedUnit(t *testing.T, m systemd.Manager, content string) string {
	t.Helper()
	runtime := os.Getenv("XDG_RUNTIME_DIR")
	if runtime == "" {
		t.Fatal("测试需要用户管理器的 XDG_RUNTIME_DIR")
	}
	dir := filepath.Join(runtime, "systemd", "user")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	f, err := os.CreateTemp(dir, "llmmon-test-*.service")
	if err != nil {
		t.Fatal(err)
	}
	path := f.Name()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		if err := m.StopUnit(ctx, filepath.Base(path), 10*time.Second); err != nil {
			t.Error(err)
		}
		if err := os.Remove(path); err != nil {
			t.Error(err)
		}
		if err := m.DaemonReload(ctx); err != nil {
			t.Error(err)
		}
	})
	_, err = f.WriteString(content)
	if closeErr := f.Close(); closeErr != nil {
		t.Fatal(closeErr)
	}
	if err != nil {
		t.Fatal(err)
	}
	return path
}

func TestMain(m *testing.M) {
	_, isMain := os.LookupEnv("LLMMON_TEST_0")
	isPost := len(os.Args) > 1 && os.Args[1] == "wait-ready"
	if isMain || isPost {
		runStandIn(isPost)
		return
	}
	os.Exit(m.Run())
}

func runStandIn(post bool) {
	name := fmt.Sprintf("%d.json", os.Getpid())
	if post {
		name = "post.json"
	}
	env := map[string]string{}
	for i := 0; i < len(os.Args)-1; i++ {
		key := fmt.Sprintf("LLMMON_TEST_%d", i)
		if v, ok := os.LookupEnv(key); ok {
			env[key] = v
		}
	}
	data, err := json.Marshal(struct {
		Args []string
		Env  map[string]string
	}{os.Args, env})
	if err != nil {
		panic(err)
	}
	if err := os.WriteFile(name+".tmp", data, 0600); err != nil {
		panic(err)
	}
	if err := os.Rename(name+".tmp", name); err != nil {
		panic(err)
	}
	if !post {
		time.Sleep(5 * time.Minute)
	}
}

func buildStandIn(t *testing.T, dir string) string {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(dir, "test server")
	if err := os.Symlink(exe, bin); err != nil {
		t.Fatal(err)
	}
	return bin
}

type observation struct {
	Args []string
	Env  map[string]string
}

func readStandIn(t *testing.T, ctx context.Context, path string) observation {
	t.Helper()
	var got observation
	waitCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	for {
		data, err := os.ReadFile(path)
		if err == nil {
			if err := json.Unmarshal(data, &got); err != nil {
				t.Fatal(err)
			}
			return got
		}
		if !os.IsNotExist(err) {
			t.Fatal(err)
		}
		select {
		case <-waitCtx.Done():
			t.Fatalf("等待替身输出 %s 超时: %v", path, waitCtx.Err())
		case <-time.After(20 * time.Millisecond):
		}
	}
}

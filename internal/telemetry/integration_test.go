//go:build linux_integration

package telemetry

import (
	"context"
	"database/sql"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/testutil"
)

func TestLinuxCgroupAndJournalResume(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	testutil.AcquireSystemdLock(t, ctx)
	inst, props, url := startFakeUnit(t, ctx)
	db := openStore(t)
	check(t, db.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, "UPDATE instances SET unit_name=? WHERE id='i'", inst.UnitName)
		return err
	}))
	c := NewInstanceCollector(InstanceCollectorDeps{})
	for {
		s, err := c.CollectOnce(ctx, inst, props, nil, time.Now())
		check(t, err)
		if !s.Missing && s.CPUPct != nil && s.MemoryBytes != nil && *s.MemoryBytes > 0 {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal(s, ctx.Err())
		case <-time.After(50 * time.Millisecond):
		}
	}
	start := func() func() {
		child, stop := context.WithCancel(ctx)
		done := make(chan error, 1)
		go func() { done <- NewLogFollower(LogFollowerDeps{Store: db}).Run(child) }()
		return func() {
			stop()
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Error("等待日志跟随器退出超时")
			}
		}
	}
	request := func() {
		req, err := http.NewRequestWithContext(ctx, "POST", url+"/v1/chat/completions", strings.NewReader(`{"max_tokens":4}`))
		check(t, err)
		resp, err := http.DefaultClient.Do(req)
		check(t, err)
		defer resp.Body.Close()
		if resp.StatusCode != 200 {
			t.Fatal(resp.Status)
		}
	}
	count := func() int {
		var n int
		check(t, db.DB().QueryRowContext(ctx, `SELECT count(*) FROM requests WHERE instance_id='i' AND ttft_no_queue=1 AND ttft_ms>0 AND itl_ms>0 AND predicted_tokens=4`).Scan(&n))
		return n
	}
	stop := start()
	// 等待首个完整请求，避免把子进程刚启动当成 journalctl 已经开始跟随。
	for count() == 0 {
		request()
		select {
		case <-ctx.Done():
			t.Fatalf("等待首个完整请求写入超时: %v", ctx.Err())
		case <-time.After(400 * time.Millisecond):
		}
	}
	stop()
	n := count()
	cursor, err := db.GetSetting(ctx, "journal_cursor")
	check(t, err)
	request()
	stop = start()
	defer stop()
	for count() == n {
		select {
		case <-ctx.Done():
			t.Fatalf("等待离线请求补入超时: %v", ctx.Err())
		case <-time.After(50 * time.Millisecond):
		}
	}
	next, err := db.GetSetting(ctx, "journal_cursor")
	check(t, err)
	if cursor == "" || cursor == next || count() != n+1 {
		t.Fatal("离线请求没有按游标准确补入")
	}
}

func startFakeUnit(t *testing.T, ctx context.Context) (instance.Instance, systemd.UnitProperties, string) {
	t.Helper()
	runtime := os.Getenv("XDG_RUNTIME_DIR")
	if runtime == "" {
		t.Fatal("需要 systemd 用户管理器和 XDG_RUNTIME_DIR")
	}
	bin, err := exec.LookPath("fake-llama-server")
	if err != nil {
		bin = filepath.Join(t.TempDir(), "fake-llama-server")
		if out, err := exec.CommandContext(ctx, "go", "build", "-o", bin, "../testutil/cmd/fake-llama-server").CombinedOutput(); err != nil {
			t.Fatalf("编译替身: %v: %s", err, out)
		}
	}
	mgrCtx, mgrCancel := context.WithCancel(context.Background())
	t.Cleanup(mgrCancel)
	m, err := systemd.NewManager(mgrCtx)
	check(t, err)
	t.Cleanup(func() { m.Close() })
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	check(t, err)
	addr := listener.Addr().String()
	inst := testInstance()
	inst.Config.ListenPort = listener.Addr().(*net.TCPAddr).Port
	check(t, listener.Close())
	dir := filepath.Join(runtime, "systemd", "user")
	check(t, os.MkdirAll(dir, 0700))
	unit, err := os.CreateTemp(dir, "llm-telemetry-*.service")
	check(t, err)
	inst.UnitName = filepath.Base(unit.Name())
	t.Cleanup(func() {
		clean, stop := context.WithTimeout(context.Background(), 15*time.Second)
		defer stop()
		if err := m.StopUnit(clean, inst.UnitName, 8*time.Second); err != nil {
			t.Error(err)
		}
		if err := os.Remove(unit.Name()); err != nil {
			t.Error(err)
		}
		if err := m.DaemonReload(clean); err != nil {
			t.Error(err)
		}
	})
	_, err = unit.WriteString("[Service]\nType=exec\nExecStart=" + bin + "\nEnvironment=FAKE_LLAMA_ADDR=" + addr + "\nStandardOutput=journal\n")
	check(t, unit.Close())
	check(t, err)
	check(t, m.DaemonReload(ctx))
	check(t, m.StartUnit(ctx, inst.UnitName, 8*time.Second))
	props, err := m.GetUnitProperties(ctx, inst.UnitName)
	check(t, err)
	if props.ControlGroup == "" || props.InvocationID == "" {
		t.Fatal(props)
	}
	return inst, props, "http://" + addr
}

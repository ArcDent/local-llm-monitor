package main

import (
	"bytes"
	"context"
	"database/sql"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/platform"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/systemd"
)

type managerStub struct {
	systemd.Manager
	calls []string
}

func (m *managerStub) add(op string) error                           { m.calls = append(m.calls, op); return nil }
func (m *managerStub) DaemonReload(context.Context) error            { return m.add("reload") }
func (m *managerStub) EnableUnit(_ context.Context, n string) error  { return m.add("enable " + n) }
func (m *managerStub) DisableUnit(_ context.Context, n string) error { return m.add("disable " + n) }
func (m *managerStub) StartUnit(_ context.Context, n string, _ time.Duration) error {
	return m.add("start " + n)
}

func (m *managerStub) StopUnit(_ context.Context, n string, _ time.Duration) error {
	return m.add("stop " + n)
}

func TestToolLifecycle(t *testing.T) {
	root := t.TempDir()
	p, _ := platform.ResolvePathsWithEnv(func(key string) string { return filepath.Join(root, key) }, root)
	m := &managerStub{}
	var out bytes.Buffer
	ctx := context.Background()
	tool := toolService{paths: p, name: serviceName, manager: m, binary: filepath.Join(root, "my tool"), out: &out}
	if err := tool.install(ctx, "alice", false); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(p.SystemdUserDir, serviceName)
	content, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"Restart=on-failure", "RestartSec=2s", "StartLimitIntervalSec=300", "StartLimitBurst=10", "Type=exec", `ExecStart="` + tool.binary + `" serve`} {
		if !strings.Contains(string(content), want) {
			t.Fatal(want)
		}
	}
	if !strings.Contains(out.String(), "loginctl enable-linger alice") || !strings.Contains(out.String(), "local-llm-monitor open") {
		t.Fatal(out.String())
	}
	model := filepath.Join(p.DataDir, "retain.gguf")
	if err = os.MkdirAll(p.DataDir, 0700); err != nil {
		t.Fatal(err)
	}
	for _, f := range []string{p.DBPath, model} {
		if err = os.WriteFile(f, []byte("data"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err = tool.uninstall(ctx, nil, strings.NewReader("")); err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("未删除工具服务")
	}
	if _, err = os.Stat(p.DBPath); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(m.calls, ","); got != "reload,enable "+serviceName+",start "+serviceName+",stop "+serviceName+",disable "+serviceName+",reload" {
		t.Fatal(got)
	}
	if err = purge(p); err != nil {
		t.Fatal(err)
	}
	if _, err = os.Stat(model); err != nil {
		t.Fatal("误删模型")
	}
	if _, err = os.Stat(p.DBPath); !os.IsNotExist(err) {
		t.Fatal("数据库未清理")
	}
}

type healthStub func(*http.Request) (*http.Response, error)

func (f healthStub) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func TestWaitReady(t *testing.T) {
	n := 0
	rt := healthStub(func(r *http.Request) (*http.Response, error) {
		if limit, ok := r.Context().Deadline(); !ok || time.Until(limit) < 9*time.Second || time.Until(limit) > 10*time.Second {
			t.Fatal("单次健康探测预算不符")
		}
		if r.URL.String() != "http://127.0.0.1:8000/health" {
			t.Error(r.URL)
		}
		n++
		code := 503
		if n == 2 {
			select {
			case <-r.Context().Done():
				t.Fatal("慢于两秒的健康探测被提前取消")
			case <-time.After(2100 * time.Millisecond):
			}
			code = 200
		}
		return &http.Response{StatusCode: code, Body: io.NopCloser(strings.NewReader(""))}, nil
	})
	args := []string{"--host", "127.0.0.1", "--port", "8000", "--timeout", "20", "--main-pid", strconv.Itoa(os.Getpid())}
	if err := waitReady(t.Context(), args, rt); err != nil || n != 2 {
		t.Fatal(n, err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if waitReady(ctx, args, rt) == nil || n != 2 {
		t.Fatal("取消后仍在等待就绪")
	}
	args[7] = "2147483647"
	if waitReady(t.Context(), args, rt) == nil || n != 2 {
		t.Fatal("进程退出后仍然探测")
	}
}

func TestNoDaemon(t *testing.T) {
	t.Setenv("XDG_RUNTIME_DIR", t.TempDir())
	if err := command(t.Context(), []string{"status"}); err == nil || !strings.Contains(err.Error(), "请先启动") {
		t.Fatal(err)
	}
	if runtime.GOOS == "darwin" {
		if err := command(t.Context(), []string{"install"}); err == nil || !strings.Contains(err.Error(), "第一版只支持带 systemd 的 Linux 和开启了 systemd 的 WSL2") {
			t.Fatal(err)
		}
	}
}

func TestUninstallRequiresConfirmation(t *testing.T) {
	root := t.TempDir()
	p, _ := platform.ResolvePathsWithEnv(func(k string) string { return filepath.Join(root, k) }, root)
	db, err := store.Open(p.DBPath)
	if err != nil {
		t.Fatal(err)
	}
	err = db.Write(t.Context(), func(tx *sql.Tx) error {
		_, e := tx.Exec(`INSERT INTO framework_versions(id) VALUES('v');
 INSERT INTO instances(id,name,unit_name,framework_version_id,model_path,companion_paths_json,listen_host,listen_port,api_key_file,args_json,env_json,working_dir,restart_policy_json,autostart,start_order,source,original_unit_name,last_unit_rev,last_unit_sha256,created_at,updated_at,display_name) VALUES('one','one','llm-one.service','v','m','[]','localhost',8000,'','[]','[]','','{}',0,0,'','',1,'',0,0,'日常聊天');
 INSERT INTO revisions(id,instance_id) VALUES('r','one'); UPDATE instances SET current_revision_id='r';`)
		return e
	})
	db.Close()
	if err != nil {
		t.Fatal(err)
	}
	m := &managerStub{}
	var out bytes.Buffer
	tool := toolService{paths: p, name: serviceName, manager: m, out: &out}
	err = tool.uninstall(t.Context(), []string{"--delete-instances", "--purge-data"}, strings.NewReader("no\n"))
	if err == nil || !strings.Contains(out.String(), "日常聊天 llm-one.service") || strings.Join(m.calls, ",") != "stop "+serviceName+",start "+serviceName {
		t.Fatal("未列出实例或未确认就执行了卸载")
	}
}

func TestDeleteInstancesLocksBeforeDatabaseOpen(t *testing.T) {
	root := t.TempDir()
	p, _ := platform.ResolvePathsWithEnv(func(k string) string { return filepath.Join(root, k) }, root)
	lock, err := platform.AcquireLock(p.LockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Release()
	m := &managerStub{}
	tool := toolService{paths: p, name: serviceName, manager: m, out: io.Discard}
	if err = tool.uninstall(t.Context(), []string{"--delete-instances"}, strings.NewReader("yes\n")); err == nil {
		t.Fatal("绕过了运行锁")
	}
	if _, err = os.Stat(p.DBPath); !os.IsNotExist(err) {
		t.Fatal("拿锁前打开了数据库", err)
	}
}

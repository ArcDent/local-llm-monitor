package framework

import (
	"context"
	"errors"
	"os"
	"slices"
	"testing"
	"time"
)

func TestNextStartAction(t *testing.T) {
	for _, tc := range []struct{ reason, want string }{
		{libraryReason, "resave"},
		{modeReason, "resave"},
		{StrataModelReason, "resave"},
		{StrataModelReason + "；框架升级后缺失参数 --old，请修改实例参数后再启动", "edit"},
		{libraryReason + "；" + modeReason, "resave"},
		{libraryReason + "；框架升级后缺失参数 --old，请修改实例参数后再启动；" + modeReason, "edit"},
		{"框架版本的运行库路径已变化，请在实例详情页重新保存配置以更新服务定义；框架版本的启动方式已变化，请在实例详情页改动任意一项并保存，服务定义会随之更新", "resave"},
		{"其他启动限制", "edit"},
		{"", ""},
	} {
		if got := NextStartAction(tc.reason); got != tc.want {
			t.Errorf("启动限制 %q 的处理方式为 %q，期望 %q", tc.reason, got, tc.want)
		}
	}
}

func TestRefreshVariadicEnum(t *testing.T) {
	r := testDownloader(t).Registry
	cat, err := r.CatalogFor(FrameworkSGLang)
	if err != nil {
		t.Fatal(err)
	}
	help := "  --enable-metrics\n  --lora-target-modules {q_proj,k_proj}"
	v := FrameworkVersion{ID: "v", Framework: FrameworkSGLang, ProbeResult: mergeHelp("1", cat, argparseHelp(help, cat))}
	tx, err := r.st.DB().BeginTx(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err := tx.Exec(`INSERT INTO framework_versions(id,framework) VALUES('v','sglang');
		INSERT INTO instances(id,name,framework_version_id,args_json) VALUES
		('a','valid','v','[{"flag":"--lora-target-modules","values":["q_proj","k_proj"]}]'),
		('b','invalid','v','[{"flag":"--lora-target-modules","values":["q_proj","v_proj"]}]')`); err != nil {
		t.Fatal(err)
	}
	got, err := blockAffectedInstances(t.Context(), tx, v, cat, resultFlags(v.ProbeResult), false, false)
	if err != nil || !slices.Equal(got, []string{"invalid"}) {
		t.Fatal("刷新应只阻止第二个值不受支持的生产实例", got, err)
	}
}

func TestRefreshKeepsStrataModelReason(t *testing.T) {
	r := testDownloader(t).Registry
	bin := t.TempDir() + "/llama-server"
	if err := os.WriteFile(bin, []byte("#!/bin/sh\necho 'version: 1'\n"), 0700); err != nil {
		t.Fatal(err)
	}
	v, err := r.Register(t.Context(), bin, nil)
	if err != nil {
		t.Fatal(err)
	}
	db := r.st.DB()
	if _, err := db.Exec(`INSERT INTO instances(id,name,framework_version_id,next_start_blocked_reason) VALUES('i','test',?,?)`,
		v.ID, "框架升级后缺失参数 --old，请修改实例参数后再启动；"+StrataModelReason); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, err := r.Refresh(t.Context(), v.ID, true); err != nil {
			t.Fatal(err)
		}
		var got string
		if err := db.QueryRow(`SELECT next_start_blocked_reason FROM instances WHERE id='i'`).Scan(&got); err != nil || got != StrataModelReason {
			t.Fatal(got, err)
		}
	}
}

func TestRunRefreshRejectsReplacementAfterSnapshot(t *testing.T) {
	for _, scenario := range []struct{ name, command string }{
		{"success", "echo 'version: 2'"},
		{"failure", "exit 1"},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			r := testDownloader(t).Registry
			bin := t.TempDir() + "/llama-server"
			if err := os.WriteFile(bin, []byte("#!/bin/sh\necho 'version: 1'\n"), 0700); err != nil {
				t.Fatal(err)
			}
			v, err := r.Register(t.Context(), bin, nil)
			if err != nil {
				t.Fatal(err)
			}
			r.pathsMu.RLock()
			file := v.probeFiles()
			r.pathsMu.RUnlock()
			if err := os.WriteFile(bin+".new", []byte("#!/bin/sh\n"+scenario.command+"\n"), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(bin+".new", bin); err != nil {
				t.Fatal(err)
			}
			if _, err := r.runRefresh(t.Context(), v, file, true); !errors.Is(err, errProbeChanged) {
				t.Fatalf("替换后没有拒绝旧快照: %v", err)
			}
			got, err := r.Get(t.Context(), v.ID)
			if err != nil || got.UpdatedAt != v.UpdatedAt || got.ProbeStatus != "ready" || got.Version != "b1" {
				t.Fatal("旧快照改写了框架版本", got, err)
			}
		})
	}
}

func TestRefreshInitiatorRetriesOnlyOnce(t *testing.T) {
	r := testDownloader(t).Registry
	bin := t.TempDir() + "/llama-server"
	// 每次探测只在 --help 阶段替换一次程序，文件内容和摘要保持不变。
	const script = `#!/bin/sh
if [ "$1" = "--version" ]; then echo 'version: 1'; exit; fi
for next in "$0.first" "$0.second"; do
  [ -f "$next" ] || continue
  mv "$next" "$0" || exit 1
  break
done
echo '--metrics'
`
	if err := os.WriteFile(bin, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	v, err := r.Register(t.Context(), bin, nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, suffix := range []string{".first", ".second"} {
		if err := os.WriteFile(bin+suffix, []byte(script), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := r.Refresh(t.Context(), v.ID, true); !errors.Is(err, errProbeChanged) {
		t.Fatalf("连续两次替换后应停止重试: %v", err)
	}
	if _, err := os.Stat(bin + ".second"); !os.IsNotExist(err) {
		t.Fatal("发起方没有重试第二次探测", err)
	}
}

func TestRefreshCancellation(t *testing.T) {
	for _, scenario := range []string{"first", "all"} {
		t.Run(scenario, func(t *testing.T) {
			r := testDownloader(t).Registry
			bin := t.TempDir() + "/llama-server"
			if err := os.WriteFile(bin, []byte("#!/bin/sh\necho 'version: 1'\n"), 0700); err != nil {
				t.Fatal(err)
			}
			v, err := r.Register(t.Context(), bin, nil)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(bin, []byte(`#!/bin/sh
if [ "$1" = "--version" ]; then echo 'version: 2'; exit; fi
echo probe >> "$0.calls"
while [ ! -f "$0.resume" ]; do sleep 0.01; done
echo '--metrics'
`), 0700); err != nil {
				t.Fatal(err)
			}
			start := func() (context.CancelFunc, <-chan error) {
				ctx, cancel := context.WithCancel(t.Context())
				done := make(chan error, 1)
				go func() {
					diff, err := r.Refresh(ctx, v.ID, true)
					if err == nil && diff.Version.Version != "b2" {
						err = errors.New("等待方没有收到新版本")
					}
					done <- err
				}()
				return cancel, done
			}
			cancelA, a := start()
			defer cancelA()
			waitFile(t, bin+".calls")
			pending, _ := r.refreshing.Load(v.ID)
			call := pending.(*refreshCall)
			cancelB, b := start()
			defer cancelB()
			for deadline := time.Now().Add(3 * time.Second); ; {
				call.mu.Lock()
				joined := call.waiters == 2
				call.mu.Unlock()
				if joined {
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("两个生产实例未合并探测")
				}
				time.Sleep(time.Millisecond)
			}
			cancelA()
			select {
			case err := <-a:
				if !errors.Is(err, context.Canceled) {
					t.Fatal(err)
				}
			case <-time.After(2 * time.Second):
				t.Fatal("已取消的生产实例仍在等待探测")
			}
			if got, err := r.Get(t.Context(), v.ID); err != nil || got.ProbeStatus != "ready" || got.UpdatedAt != v.UpdatedAt {
				t.Fatal("取消首个等待方改写了共享框架版本", got, err)
			}
			if scenario == "all" {
				cancelB()
				if err := <-b; !errors.Is(err, context.Canceled) {
					t.Fatal(err)
				}
				select {
				case <-call.done:
				case <-time.After(2 * time.Second):
					t.Fatal("所有等待方取消后探测未停止")
				}
			} else {
				if err := os.WriteFile(bin+".resume", nil, 0600); err != nil {
					t.Fatal(err)
				}
				if err := <-b; err != nil {
					t.Fatal(err)
				}
			}
			if data, err := os.ReadFile(bin + ".calls"); err != nil || string(data) != "probe\n" {
				t.Fatal("应当只执行一次探测", string(data), err)
			}
			got, err := r.Get(t.Context(), v.ID)
			if err != nil || got.ProbeStatus != "ready" || got.ProbeError != "" ||
				scenario == "all" && got.UpdatedAt != v.UpdatedAt || scenario == "first" && got.Version != "b2" {
				t.Fatal(got, err)
			}
		})
	}
}

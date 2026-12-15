package framework_test

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/store"
)

func openRegistry(t *testing.T) (*framework.Registry, *store.Store) {
	t.Helper()
	st, err := store.Open(filepath.Join(t.TempDir(), "data", "monitor.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := st.Close(); err != nil {
			t.Error(err)
		}
	})
	catalog, err := framework.LoadParamCatalog("llama.cpp")
	if err != nil {
		t.Fatal(err)
	}
	return framework.NewRegistry(st, catalog), st
}

func TestRegistryPersistsRegistrationAndReusesInstallation(t *testing.T) {
	ctx := context.Background()
	registry, st := openRegistry(t)
	versions, err := registry.List(ctx)
	if err != nil || len(versions) != 0 {
		t.Fatalf("initial list: %+v, %v", versions, err)
	}
	binary := writeBinary(t, filepath.Join(t.TempDir(), "llama-server"), scriptOutput("12977", fixtureHelp(t)+"\n--future-flag N    unknown\n"))
	registered, err := registry.Register(ctx, binary, []string{"/cuda/lib"})
	if err != nil {
		t.Fatal(err)
	}
	if registered.ID == "" || registered.Framework != "llama.cpp" || registered.Version != "b12977" || registered.BinaryPath != binary || registered.BinaryDigest == "" || registered.ProbeStatus != "ready" {
		t.Fatalf("incomplete registration: %+v", registered)
	}
	second, err := registry.Register(ctx, binary, []string{"/different/lib"})
	if err != nil || second.ID != registered.ID || !reflect.DeepEqual(second.LibPaths, registered.LibPaths) {
		t.Fatalf("not idempotent: %+v, %v", second, err)
	}
	catalog, err := framework.LoadParamCatalog("llama.cpp")
	if err != nil {
		t.Fatal(err)
	}
	reloaded := framework.NewRegistry(st, catalog)
	persisted, err := reloaded.Get(ctx, registered.ID)
	if err != nil || !reflect.DeepEqual(persisted, registered) {
		t.Fatalf("not persisted: %+v, %v", persisted, err)
	}
	versions, err = reloaded.List(ctx)
	if err != nil || len(versions) != 1 || versions[0].ID != registered.ID {
		t.Fatalf("list: %+v, %v", versions, err)
	}
	if err := reloaded.Remove(ctx, registered.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := reloaded.Get(ctx, registered.ID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("removed item is still available: %v", err)
	}
	versions, err = reloaded.List(ctx)
	if err != nil || len(versions) != 0 {
		t.Fatalf("removed item listed: %+v, %v", versions, err)
	}
}

func TestRegistryRejectsUnrunnableBinary(t *testing.T) {
	registry, _ := openRegistry(t)
	binary := writeBinary(t, filepath.Join(t.TempDir(), "llama-server"), "echo 'libcuda.so missing' >&2; exit 127")
	if _, err := registry.Register(context.Background(), binary, nil); err == nil {
		t.Fatal("unrunnable version registered")
	}
	versions, err := registry.List(context.Background())
	if err != nil || len(versions) != 0 {
		t.Fatalf("failed registration persisted: %+v, %v", versions, err)
	}
}

func addInstance(t *testing.T, st *store.Store, frameworkID, name, args, reason string, deleted any) {
	t.Helper()
	err := st.Write(context.Background(), func(tx *sql.Tx) error {
		_, err := tx.Exec("INSERT INTO instances(id,name,framework_version_id,args_json,next_start_blocked_reason,deleted_at) VALUES(?,?,?,?,?,?)", name, name, frameworkID, args, reason, deleted)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestRegistryRefusesRemovalWhileNonDeletedInstancesUseVersion(t *testing.T) {
	ctx := context.Background()
	registry, st := openRegistry(t)
	binary := writeBinary(t, filepath.Join(t.TempDir(), "llama-server"), scriptOutput("12977", fixtureHelp(t)))
	v, err := registry.Register(ctx, binary, nil)
	if err != nil {
		t.Fatal(err)
	}
	addInstance(t, st, v.ID, "chatbot", `[]`, "", nil)
	addInstance(t, st, v.ID, "assistant", `[]`, "", nil)
	addInstance(t, st, v.ID, "deleted", `[]`, "", 1)
	err = registry.Remove(ctx, v.ID)
	if err == nil || !strings.Contains(err.Error(), "chatbot") || !strings.Contains(err.Error(), "assistant") || strings.Contains(err.Error(), "deleted") {
		t.Fatalf("missing active instance names: %v", err)
	}
	if _, err := registry.Get(ctx, v.ID); err != nil {
		t.Fatalf("in-use version removed: %v", err)
	}
	if err := st.Write(ctx, func(tx *sql.Tx) error { _, err := tx.Exec("UPDATE instances SET deleted_at=1"); return err }); err != nil {
		t.Fatal(err)
	}
	if err := registry.Remove(ctx, v.ID); err != nil {
		t.Fatalf("historical instances prevented removal: %v", err)
	}
	if _, err := registry.Get(ctx, v.ID); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("removed version available: %v", err)
	}
	next, err := registry.Register(ctx, binary, nil)
	if err != nil || next.ID == v.ID {
		t.Fatalf("re-register removed installation: %+v, %v", next, err)
	}
}

func TestRefreshDetectsRemovedFlagsAndBlocksOnlyAffectedInstances(t *testing.T) {
	ctx := context.Background()
	registry, st := openRegistry(t)
	help := fixtureHelp(t) + "\n--old-unknown N     unknown\n"
	binary := writeBinary(t, filepath.Join(t.TempDir(), "llama-server"), scriptOutput("12977", help))
	v, err := registry.Register(ctx, binary, nil)
	if err != nil {
		t.Fatal(err)
	}
	addInstance(t, st, v.ID, "chatbot", `[{"flag":"-c","value":"4096"}]`, "其他启动阻断", nil)
	addInstance(t, st, v.ID, "alias-user", `[{"flag":"-ot","value":"tensor=CPU"}]`, "", nil)
	addInstance(t, st, v.ID, "unknown-user", `[{"flag":"--old-unknown","value":"1"}]`, "", nil)
	addInstance(t, st, v.ID, "unaffected", `[{"flag":"--parallel","value":"2"}]`, "", nil)
	addInstance(t, st, v.ID, "deleted", `[{"flag":"-c","value":"4096"}]`, "历史记录", 1)
	otherBinary := writeBinary(t, filepath.Join(t.TempDir(), "llama-server"), scriptOutput("12977", help))
	other, err := registry.Register(ctx, otherBinary, nil)
	if err != nil {
		t.Fatal(err)
	}
	addInstance(t, st, other.ID, "other-version", `[{"flag":"-c","value":"4096"}]`, "", nil)
	unchanged, err := registry.RefreshIfChanged(ctx, v.ID)
	if err != nil || unchanged.Changed || len(unchanged.AddedFlags)+len(unchanged.RemovedFlags) != 0 {
		t.Fatalf("unchanged refresh: %+v, %v", unchanged, err)
	}
	var lines []string
	for _, line := range strings.Split(help, "\n") {
		if strings.Contains(line, "--ctx-size") || strings.Contains(line, "--n-cpu-moe") || strings.Contains(line, "--old-unknown") {
			continue
		}
		lines = append(lines, strings.Replace(line, "-ot, ", "", 1))
	}
	writeBinary(t, binary, scriptOutput("12978", strings.Join(lines, "\n")+"\n--top-p P        probability\n--new-unknown N     unknown\n"))
	diff, err := registry.RefreshIfChanged(ctx, v.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !diff.Changed || diff.Version.Version != "b12978" || diff.Version.BinaryDigest == v.BinaryDigest {
		t.Fatalf("changed refresh: %+v", diff)
	}
	if !reflect.DeepEqual(diff.AddedFlags, []string{"--new-unknown", "--top-p"}) || !reflect.DeepEqual(diff.RemovedFlags, []string{"--ctx-size", "--n-cpu-moe", "--old-unknown", "-c", "-ot"}) {
		t.Fatalf("flag differences: %+v", diff)
	}
	if !reflect.DeepEqual(diff.AffectedInstances, []string{"alias-user", "chatbot", "unknown-user"}) {
		t.Fatalf("affected instances: %v", diff.AffectedInstances)
	}
	for name, flag := range map[string]string{"chatbot": "-c", "alias-user": "-ot", "unknown-user": "--old-unknown"} {
		var reason string
		if err := st.DB().QueryRow("SELECT next_start_blocked_reason FROM instances WHERE name=?", name).Scan(&reason); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(reason, flag) || !strings.Contains(reason, "缺失参数") {
			t.Errorf("%s reason = %q", name, reason)
		}
		if name == "chatbot" && !strings.Contains(reason, "其他启动阻断") {
			t.Fatal("existing block reason overwritten")
		}
	}
	for name, want := range map[string]string{"unaffected": "", "deleted": "历史记录", "other-version": ""} {
		var reason string
		if err := st.DB().QueryRow("SELECT next_start_blocked_reason FROM instances WHERE name=?", name).Scan(&reason); err != nil || reason != want {
			t.Fatalf("unrelated %s modified: %q, %v", name, reason, err)
		}
	}
	persisted, err := registry.Get(ctx, v.ID)
	if err != nil || !reflect.DeepEqual(persisted, diff.Version) {
		t.Fatalf("refresh not persisted: %+v, %v", persisted, err)
	}
}

func TestRefreshCachesDigestAndReprobesLibraryChanges(t *testing.T) {
	ctx := context.Background()
	registry, _ := openRegistry(t)
	dir := t.TempDir()
	body := `if [ -f "$(dirname "$0")/unavailable" ]; then echo 'libcuda.so missing' >&2; exit 127; fi` + "\n" + scriptOutput("12977", fixtureHelp(t))
	binary := writeBinary(t, filepath.Join(dir, "llama-server"), body)
	v, err := registry.Register(ctx, binary, []string{"/runtime/lib"})
	if err != nil {
		t.Fatal(err)
	}
	gate := filepath.Join(dir, "unavailable")
	if err := os.WriteFile(gate, nil, 0600); err != nil {
		t.Fatal(err)
	}
	diff, err := registry.RefreshIfChanged(ctx, v.ID)
	if err != nil || diff.Changed {
		t.Fatalf("unchanged digest triggered probe: %+v, %v", diff, err)
	}
	if err := os.WriteFile(filepath.Join(dir, "libllama.so.1"), []byte("updated library"), 0600); err != nil {
		t.Fatal(err)
	}
	diff, err = registry.RefreshIfChanged(ctx, v.ID)
	if err == nil || !strings.Contains(err.Error(), "libcuda.so") {
		t.Fatalf("changed library did not trigger probe: %+v, %v", diff, err)
	}
	failed, err := registry.Get(ctx, v.ID)
	if err != nil || failed.ProbeStatus != "failed" || !strings.Contains(failed.ProbeError, "libcuda.so") || failed.BinaryDigest != v.BinaryDigest {
		t.Fatalf("failed probe not recorded or successful digest lost: %+v, %v", failed, err)
	}
	if err := os.Remove(gate); err != nil {
		t.Fatal(err)
	}
	diff, err = registry.RefreshIfChanged(ctx, v.ID)
	if err != nil || !diff.Changed || diff.Version.ProbeStatus != "ready" || diff.Version.ProbeError != "" || diff.Version.BinaryDigest == v.BinaryDigest {
		t.Fatalf("failed probe not retried: %+v, %v", diff, err)
	}
}

func TestRefreshRecordsTimeoutWithoutChangingInstanceProcessSettings(t *testing.T) {
	registry, st := openRegistry(t)
	binary := writeBinary(t, filepath.Join(t.TempDir(), "llama-server"), scriptOutput("12977", fixtureHelp(t)))
	v, err := registry.Register(context.Background(), binary, nil)
	if err != nil {
		t.Fatal(err)
	}
	addInstance(t, st, v.ID, "running", `[{"flag":"--ctx-size","value":"4096"}]`, "", nil)
	writeBinary(t, binary, "sleep 30\n"+scriptOutput("12978", fixtureHelp(t)))
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	_, err = registry.RefreshIfChanged(ctx, v.ID)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("timeout error: %v", err)
	}
	failed, err := registry.Get(context.Background(), v.ID)
	if err != nil || failed.ProbeStatus != "failed" || !strings.Contains(failed.ProbeError, "超时") {
		t.Fatalf("timeout state not persisted: %+v, %v", failed, err)
	}
	var args, reason string
	if err := st.DB().QueryRow("SELECT args_json,next_start_blocked_reason FROM instances WHERE name='running'").Scan(&args, &reason); err != nil {
		t.Fatal(err)
	}
	if args != `[{"flag":"--ctx-size","value":"4096"}]` || reason != "" {
		t.Fatalf("failed probe changed instance settings: %q, %q", args, reason)
	}
}

func TestRefreshCompanionAndRecovery(t *testing.T) {
	ctx := t.Context()
	r, db := openRegistry(t)
	full := scriptOutput("12977", fixtureHelp(t))
	path := writeBinary(t, filepath.Join(t.TempDir(), "llama-server"), full)
	v, err := r.Register(ctx, path, nil)
	if err != nil {
		t.Fatal(err)
	}
	addInstance(t, db, v.ID, "vision", `[{"flag":"-c"},{"flag":"-c"}]`, "", nil)
	if err = db.Write(ctx, func(tx *sql.Tx) error {
		_, e := tx.Exec(`UPDATE instances SET companion_paths_json='["proj"]'`)
		return e
	}); err != nil {
		t.Fatal(err)
	}
	for n, body := range []string{scriptOutput("12978", "--other N"), scriptOutput("12979", "--other N"), full} {
		writeBinary(t, path, body)
		diff, e := r.RefreshIfChanged(ctx, v.ID)
		if e != nil {
			t.Fatal(e)
		}
		var reason string
		if e = db.DB().QueryRow("SELECT next_start_blocked_reason FROM instances").Scan(&reason); e != nil {
			t.Fatal(e)
		}
		if n < 2 && (strings.Count(reason, "--mmproj") != 1 || strings.Count(reason, "-c") != 1 || len(diff.AffectedInstances) != 1) || n == 2 && reason != "" {
			t.Fatal(n, reason, diff.AffectedInstances)
		}
	}
}

func waitForProbe(t *testing.T, marker string) {
	t.Helper()
	for deadline := time.Now().Add(4 * time.Second); ; {
		if _, err := os.Stat(marker); err == nil {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("探测未开始", marker)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestSlowRefreshCannotOverwriteNewerProbe(t *testing.T) {
	ctx := t.Context()
	r, _ := openRegistry(t)
	dir := t.TempDir()
	path := writeBinary(t, filepath.Join(dir, "llama-server"), scriptOutput("1", "--old"))
	initial, err := r.Register(ctx, path, nil)
	if err != nil {
		t.Fatal(err)
	}
	writeBinary(t, path, `if [ "$1" = "--help" ]; then
  touch "$0.waiting"
  while [ ! -f "$0.resume" ]; do sleep 0.01; done
fi
`+scriptOutput("2", "--slow"))
	done := make(chan error, 1)
	go func() { _, e := r.RefreshIfChanged(ctx, initial.ID); done <- e }()
	waitForProbe(t, path+".waiting")
	next := writeBinary(t, filepath.Join(dir, "new"), scriptOutput("3", "--latest"))
	if err = os.Rename(next, path); err != nil {
		t.Fatal(err)
	}
	fresh, err := r.RefreshIfChanged(ctx, initial.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path+".resume", nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err = <-done; err == nil {
		t.Fatal("过期探测提交成功")
	}
	got, err := r.Get(ctx, initial.ID)
	if err != nil || got.Version != "b3" || got.BinaryDigest != fresh.Version.BinaryDigest {
		t.Fatal(got, err)
	}
}

func TestOldFailureCannotDisplaceNewProbe(t *testing.T) {
	ctx := t.Context()
	r, db := openRegistry(t)
	dir := t.TempDir()
	path := writeBinary(t, filepath.Join(dir, "llama-server"), scriptOutput("1", "--old"))
	v, err := r.Register(ctx, path, nil)
	if err != nil {
		t.Fatal(err)
	}
	addInstance(t, db, v.ID, "affected", `[{"flag":"--old"}]`, "", nil)
	writeBinary(t, path, `touch "$0.old"
while [ ! -f "$0.fail" ]; do sleep 0.01; done
exit 1`)
	old := make(chan error, 1)
	go func() { _, err := r.Refresh(ctx, v.ID, true); old <- err }()
	waitForProbe(t, path+".old")
	next := writeBinary(t, filepath.Join(dir, "new"), `if [ "$1" = "--help" ]; then
  touch "$0.new"
  while [ ! -f "$0.finish" ]; do sleep 0.01; done
fi
`+scriptOutput("3", "--latest"))
	if err = os.Rename(next, path); err != nil {
		t.Fatal(err)
	}
	fresh := make(chan error, 1)
	go func() { _, err := r.Refresh(ctx, v.ID, true); fresh <- err }()
	waitForProbe(t, path+".new")
	if err = os.WriteFile(path+".fail", nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := <-old; err == nil {
		t.Fatal("旧程序失败却报告成功")
	}
	if current, err := r.Get(ctx, v.ID); err != nil || current.UpdatedAt != v.UpdatedAt || current.ProbeStatus != "ready" {
		t.Error("旧程序探测失败覆盖了登记", current, err)
	}
	// 模拟先前通过摘要复核的失败写入在新探测期间才提交。
	if err := db.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`UPDATE framework_versions SET probe_status='failed',probe_error='old',updated_at=updated_at+1 WHERE id=?`, v.ID)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(path+".finish", nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := <-fresh; err != nil {
		t.Fatal(err)
	}
	current, err := r.Get(ctx, v.ID)
	if err != nil || current.ProbeStatus != "ready" || current.Version != "b3" || current.ProbeError != "" {
		t.Fatal(current, err)
	}
	var reason string
	if err := db.DB().QueryRow(`SELECT next_start_blocked_reason FROM instances WHERE id='affected'`).Scan(&reason); err != nil || !strings.Contains(reason, "--old") {
		t.Fatal("重试未更新受影响实例", reason, err)
	}
}

func TestRefreshReprobesCatalogChangesAndForcedRefresh(t *testing.T) {
	ctx := t.Context()
	r, db := openRegistry(t)
	dir := t.TempDir()
	path := writeBinary(t, filepath.Join(dir, "llama-server"), "echo probe >> \"$0.calls\"\n"+scriptOutput("12977", "--ctx-size N    context\n--future N    actual help\n"))
	v, err := r.Register(ctx, path, nil)
	if err != nil {
		t.Fatal(err)
	}
	key := "framework_catalog_digest:" + v.ID
	if got, err := db.GetSetting(ctx, key); err != nil || got != framework.CatalogDigest() {
		t.Fatalf("登记时未保存参数目录指纹: %s, %v", got, err)
	}
	for _, test := range []struct {
		name         string
		fingerprint  string
		force, stale bool
	}{
		{name: "missing fingerprint", stale: true},
		{name: "old catalog", fingerprint: "old", stale: true},
		{name: "matching catalog", fingerprint: framework.CatalogDigest()},
		{name: "forced stale result", fingerprint: framework.CatalogDigest(), force: true, stale: true},
		{name: "forced unchanged result", fingerprint: framework.CatalogDigest(), force: true},
		{name: "new fingerprint with identical result", fingerprint: "old"},
	} {
		t.Run(test.name, func(t *testing.T) {
			if test.fingerprint == "" {
				if err := db.Write(ctx, func(tx *sql.Tx) error {
					_, err := tx.Exec(`DELETE FROM settings WHERE key=?`, key)
					return err
				}); err != nil {
					t.Fatal(err)
				}
			} else {
				if err := db.SetSetting(ctx, key, test.fingerprint); err != nil {
					t.Fatal(err)
				}
			}
			if test.stale {
				if err := db.Write(ctx, func(tx *sql.Tx) error {
					_, err := tx.Exec(`UPDATE framework_versions SET capabilities_json='{"--ctx-size":{"canonical":"--ctx-size","common":false,"description":"old context"}}',unknown_flags_json='[{"flag":"--future","description":"old help","remote_editable":false}]' WHERE id=?`, v.ID)
					return err
				}); err != nil {
					t.Fatal(err)
				}
			}
			before, err := os.ReadFile(path + ".calls")
			if err != nil {
				t.Fatal(err)
			}
			diff, err := r.Refresh(ctx, v.ID, test.force)
			if err != nil {
				t.Fatal(err)
			}
			after, err := os.ReadFile(path + ".calls")
			if err != nil {
				t.Fatal(err)
			}
			wantProbe := test.force || test.fingerprint != framework.CatalogDigest()
			if (len(after) > len(before)) != wantProbe || wantProbe && strings.Count(string(after[len(before):]), "probe") != 2 {
				t.Fatalf("探测调用不符: %q -> %q", before, after)
			}
			if len(diff.AddedFlags) != 0 || len(diff.RemovedFlags) != 0 {
				t.Fatalf("仅说明和常用标记变化不应产生拼写差异: %+v", diff)
			}
			if diff.Changed != (test.force || test.stale) || diff.Version.BinaryDigest != v.BinaryDigest || !diff.Version.Capabilities["--ctx-size"].Common || len(diff.Version.UnknownFlags) != 1 || diff.Version.UnknownFlags[0].Description != "actual help" {
				t.Fatalf("目录刷新结果错误: %+v", diff)
			}
			persisted, err := r.Get(ctx, v.ID)
			if err != nil || !reflect.DeepEqual(persisted, diff.Version) {
				t.Fatalf("更新后的版本未持久化: %+v, %v", persisted, err)
			}
			fingerprint, err := db.GetSetting(ctx, key)
			if err != nil || fingerprint != framework.CatalogDigest() {
				t.Fatalf("目录指纹未保存: %q, %v", fingerprint, err)
			}
		})
	}
}

func TestConcurrentCatalogRefresh(t *testing.T) {
	t.Run("catalog", func(t *testing.T) { concurrentRefresh(t, false) })
	t.Run("forced", func(t *testing.T) { concurrentRefresh(t, true) })
}

func concurrentRefresh(t *testing.T, force bool) {
	ctx := t.Context()
	r, db := openRegistry(t)
	path := writeBinary(t, filepath.Join(t.TempDir(), "llama-server"), "echo probe >> \"$0.calls\"\nsleep 0.03\n"+scriptOutput("12977", "--ctx-size N    context"))
	v, err := r.Register(ctx, path, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !force {
		if err = db.SetSetting(ctx, "framework_catalog_digest:"+v.ID, "old"); err != nil {
			t.Fatal(err)
		}
	}
	start := make(chan struct{})
	done := make(chan error, 2)
	var results [2]framework.RefreshDiff
	for i := range 2 {
		go func() {
			<-start
			diff, err := r.Refresh(ctx, v.ID, force)
			results[i] = diff
			if err == nil && (diff.Version.ProbeStatus != "ready" || diff.Version.UpdatedAt <= v.UpdatedAt) {
				err = errors.New("未返回最新的探测结果")
			}
			done <- err
		}()
	}
	close(start)
	for range 2 {
		if err := <-done; err != nil {
			t.Error(err)
		}
	}
	if !reflect.DeepEqual(results[0], results[1]) || force && !results[0].Changed {
		t.Error("并发请求没有共享本轮结果", results)
	}
	if data, err := os.ReadFile(path + ".calls"); err != nil || strings.Count(string(data), "probe") != 4 {
		t.Fatalf("首次登记和并发刷新各应调用一次 --version 和 --help：%s %v", data, err)
	}
}

func TestRegistryReadsLegacyDescriptionsWithoutPersisting(t *testing.T) {
	ctx := t.Context()
	r, db := openRegistry(t)
	const caps = `{"--ctx-size":{"canonical":"--ctx-size"}}`
	const unknown = `[{"flag":"--old","description":"工具不了解此参数的含义，禁止远程修改"}]`
	if err := db.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO framework_versions VALUES('id','llama.cpp','b6000','/binary','[]','',?,?,'ready','',0,0)`, caps, unknown)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	v, err := r.Get(ctx, "id")
	if err != nil {
		t.Fatal(err)
	}
	list, err := r.List(ctx)
	if err != nil || len(list) != 1 || !reflect.DeepEqual(v, list[0]) || !v.Capabilities["--ctx-size"].Common || v.Capabilities["--ctx-size"].Description == "" || v.UnknownFlags[0].Description != "" {
		t.Fatal(v, list, err)
	}
	var a, b string
	if err := db.DB().QueryRow(`SELECT capabilities_json,unknown_flags_json FROM framework_versions`).Scan(&a, &b); err != nil || a != caps || b != unknown {
		t.Fatal("读取时改写了历史登记", err)
	}
}

func TestRefreshBlocksRemovedDraftFlag(t *testing.T) {
	ctx := t.Context()
	r, db := openRegistry(t)
	path := writeBinary(t, filepath.Join(t.TempDir(), "llama-server"), scriptOutput("6000", "--draft-max N    maximum draft\n--draft-min N    minimum draft"))
	v, err := r.Register(ctx, path, nil)
	if err != nil || len(v.Capabilities) != 2 {
		t.Fatal("旧版参数不应被过滤", v, err)
	}
	addInstance(t, db, v.ID, "draft", `[{"flag":"--draft-max","value":"4"}]`, "", nil)
	writeBinary(t, path, scriptOutput("12977", "--draft-max N    REMOVED: use --spec-draft-n-max\n--draft-min N    (REMOVED)"))
	diff, err := r.Refresh(ctx, v.ID, false)
	if err != nil || !reflect.DeepEqual(diff.AffectedInstances, []string{"draft"}) || len(diff.RemovedFlags) != 2 {
		t.Fatal(diff, err)
	}
	var reason string
	if err := db.DB().QueryRow(`SELECT next_start_blocked_reason FROM instances WHERE id='draft'`).Scan(&reason); err != nil || !strings.Contains(reason, "--draft-max") {
		t.Fatal(reason, err)
	}
}

func TestRefreshBlocksIncompatibleLogColors(t *testing.T) {
	ctx := t.Context()
	r, db := openRegistry(t)
	legacy := scriptOutput("6000", "--log-colors    enable colors")
	path := writeBinary(t, filepath.Join(t.TempDir(), "llama-server"), legacy)
	v, err := r.Register(ctx, path, nil)
	if err != nil {
		t.Fatal(err)
	}
	addInstance(t, db, v.ID, "legacy", `[{"flag":"--log-colors","value":""}]`, "", nil)
	addInstance(t, db, v.ID, "modern", `[{"flag":"--log-colors","value":"on"}]`, "", nil)
	for _, tc := range []struct{ body, blocked string }{
		{scriptOutput("12977", "--log-colors [on|off|auto]    log colors"), "legacy"},
		{legacy, "modern"},
	} {
		writeBinary(t, path, tc.body)
		diff, err := r.RefreshIfChanged(ctx, v.ID)
		if err != nil || !reflect.DeepEqual(diff.AffectedInstances, []string{tc.blocked}) || len(diff.RemovedFlags) != 0 {
			t.Fatal(diff, err)
		}
		for _, name := range []string{"legacy", "modern"} {
			var reason string
			err = db.DB().QueryRow(`SELECT next_start_blocked_reason FROM instances WHERE id=?`, name).Scan(&reason)
			if err != nil || strings.Contains(reason, "--log-colors") != (name == tc.blocked) {
				t.Fatal(name, reason, err)
			}
		}
	}
}

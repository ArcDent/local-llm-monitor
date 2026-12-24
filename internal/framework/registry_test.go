package framework_test

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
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

func TestRegistryDefaultFrameworkMetadata(t *testing.T) {
	r, _ := openRegistry(t)
	binary := writeBinary(t, filepath.Join(t.TempDir(), "llama-server"), scriptOutput("12977", fixtureHelp(t)))
	v, err := r.RegisterVersion(t.Context(), framework.RegisterRequest{BinaryPath: binary, Source: map[string]any{"tag": "b12977"}})
	if err != nil || v.Framework != framework.FrameworkLlamaCpp || v.InstallKind != "binary" || v.DigestVersion != 3 {
		t.Fatal(v, err)
	}
	got, err := r.Register(t.Context(), binary, nil)
	if err != nil || got.ID != v.ID || got.Source["tag"] != "b12977" {
		t.Fatal(got, err)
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
	writeBinary(t, binary, `test "$1" = "--version" || exit 1
: > "$0.started"
exec sleep 30`)
	ctx := newManualDeadline()
	done := make(chan error, 1)
	go func() {
		_, err := registry.RefreshIfChanged(ctx, v.ID)
		done <- err
	}()
	waitForProbe(t, binary+".started")
	ctx.expire()
	if err := <-done; !errors.Is(err, context.DeadlineExceeded) {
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

// 由测试决定什么时候到期，不受机器快慢影响。
type manualDeadline struct {
	context.Context
	done chan struct{}
}

func newManualDeadline() *manualDeadline {
	return &manualDeadline{Context: context.Background(), done: make(chan struct{})}
}

func (d *manualDeadline) Done() <-chan struct{} { return d.done }
func (d *manualDeadline) expire()               { close(d.done) }

func (d *manualDeadline) Err() error {
	select {
	case <-d.done:
		return context.DeadlineExceeded
	default:
		return nil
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
	go func() {
		diff, err := r.RefreshIfChanged(ctx, initial.ID)
		if err == nil && diff.Version.Version != "b3" {
			err = errors.New("发起方重试后没有拿到新版本")
		}
		done <- err
	}()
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
	if err = <-done; err != nil {
		t.Fatal(err)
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
	if err := <-old; err != nil {
		t.Fatal("发起方未能重试新程序", err)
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
		name             string
		fingerprint      string
		force, stale, v2 bool
	}{
		{name: "missing fingerprint", stale: true},
		{name: "old catalog", fingerprint: "old", stale: true},
		{name: "v2 digest and old catalog", fingerprint: "old", v2: true},
		{name: "matching catalog", fingerprint: framework.CatalogDigest()},
		{name: "forced stale result", fingerprint: framework.CatalogDigest(), force: true, stale: true},
		{name: "forced unchanged result", fingerprint: framework.CatalogDigest(), force: true},
		{name: "new fingerprint with identical result", fingerprint: "old"},
	} {
		t.Run(test.name, func(t *testing.T) {
			if test.v2 {
				if err := db.Write(ctx, func(tx *sql.Tx) error {
					_, err := tx.Exec(`UPDATE framework_version_meta SET digest_version=2 WHERE version_id=?`, v.ID)
					return err
				}); err != nil {
					t.Fatal(err)
				}
			}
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
		_, err := tx.Exec(`INSERT INTO framework_versions(id,framework,version,binary_path,lib_paths_json,binary_digest,
 capabilities_json,unknown_flags_json,probe_status,probe_error,created_at,updated_at) VALUES('id','llama.cpp','b6000','/binary','[]','',?,?,'ready','',0,0)`, caps, unknown)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	v, err := r.Get(ctx, "id")
	if err != nil {
		t.Fatal(err)
	}
	if v.InstallKind != "binary" || v.DigestVersion != 1 || v.Components != nil || v.Source != nil {
		t.Fatal("旧框架版本的默认值不正确", v)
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

func TestRefreshPersistsLlamaChoicesAndBlocksUnsupportedValue(t *testing.T) {
	ctx := t.Context()
	r, db := openRegistry(t)
	path := writeBinary(t, t.TempDir()+"/llama-server", scriptOutput("1", "--fit [on|off]  fit"))
	v, err := r.Register(ctx, path, nil)
	if err != nil || !reflect.DeepEqual(v.Capabilities["--fit"].EnumValues, []string{"on", "off"}) {
		t.Fatal(v, err)
	}
	addInstance(t, db, v.ID, "manual", `[{"flag":"--fit","value":"off"}]`, "", nil)
	addInstance(t, db, v.ID, "auto", `[{"flag":"--fit","value":"on"}]`, "", nil)
	writeBinary(t, path, scriptOutput("2", `-fit, --fit {on}  fit
--split-mode {none,layer,row,new}  split
-ctk, --cache-type-k TYPE  cache
                           allowed values: f16, q8_0 (default: f16)
--cache-type-v [f16|q4_0]  cache`))
	diff, err := r.RefreshIfChanged(ctx, v.ID)
	if err != nil || !reflect.DeepEqual(diff.AffectedInstances, []string{"manual"}) {
		t.Fatal(diff, err)
	}
	got, err := r.Get(ctx, v.ID)
	if err != nil {
		t.Fatal(err)
	}
	for flag, want := range map[string][]string{
		"--fit": {"on"}, "-fit": {"on"}, "--split-mode": {"none", "layer", "row"},
		"--cache-type-k": {"f16", "q8_0"}, "-ctk": {"f16", "q8_0"}, "--cache-type-v": {"f16", "q4_0"},
	} {
		if values := got.Capabilities[flag].EnumValues; !reflect.DeepEqual(values, want) {
			t.Errorf("%s 的取值为 %v，期望 %v", flag, values, want)
		}
	}
}

func testVenv(t *testing.T, python string, packages map[string]string) string {
	t.Helper()
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "bin"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(python, filepath.Join(root, "bin/python")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "pyvenv.cfg"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	for name, version := range packages {
		dir := filepath.Join(root, "lib/python3.12/site-packages", strings.ReplaceAll(name, "-", "_")+"-"+version+".dist-info")
		if err := os.MkdirAll(dir, 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "METADATA"), []byte("Name: "+name+"\nVersion: "+version+"\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

// 测试用 shell 模拟虚拟环境解释器，由它读取入口脚本而非执行脚本首行。
const pythonEntry = `case "$1" in */bin/sglang|*/bin/vllm) exec /bin/sh "$@";; esac
`

const pythonWithKT = pythonEntry + `test "$*" = "-I -m sglang.launch_server --help" || exit 1
exec /bin/sh "${0%/*}/sglang.launch_server"`

func TestRegistryPythonInstallations(t *testing.T) {
	r, _ := openRegistry(t)
	ctx := t.Context()
	python := writeBinary(t, filepath.Join(t.TempDir(), "python"), pythonWithKT)
	pkgs := map[string]string{"vllm": "0.12", "sglang": "0.5"}
	root := testVenv(t, python, pkgs)
	alias := filepath.Join(t.TempDir(), "current")
	if err := os.Symlink(root, alias); err != nil {
		t.Fatal(err)
	}
	register := func(id, path string, components map[string]string, version string) string {
		t.Helper()
		mode := "script"
		if id == "vllm" {
			writeBinary(t, path+"/bin/vllm", `echo '  --model MODEL   model'`)
		} else if id == "sglang" {
			writeBinary(t, path+"/bin/sglang", `echo '  --model-path MODEL   model'`)
		} else {
			mode = "module"
			writeBinary(t, path+"/bin/sglang.launch_server", `echo '  --kt-method NAME  method
  --kt-weight-path PATH  weights'`)
		}
		v, err := r.RegisterVersion(ctx, framework.RegisterRequest{Framework: id, InstallRoot: path, Source: map[string]any{"index": "local"}})
		real, _ := filepath.EvalSymlinks(path)
		if err != nil || v.Framework != id || v.InstallRoot != real || v.InstallKind != "venv" || v.ProbeStatus != "ready" || v.Version != version || !reflect.DeepEqual(v.Components, components) {
			t.Fatal(v, err)
		}
		got, err := r.Get(ctx, v.ID)
		if err != nil || !reflect.DeepEqual(got, v) || got.Source["index"] != "local" || got.Source["launch_mode"] != mode {
			t.Fatal(got, err)
		}
		return v.ID
	}
	vllm := map[string]string{"vllm": "0.12"}
	id := register("vllm", root, vllm, "0.12")
	if register("vllm", alias, vllm, "0.12") != id || register("vllm", testVenv(t, python, pkgs), vllm, "0.12") == id {
		t.Fatal("虚拟环境去重错误")
	}
	register("sglang", root, map[string]string{"sglang": "0.5"}, "0.5")
	kt := map[string]string{"sglang-kt": "0.7.2", "kt-kernel": "0.7.1"}
	register("ktransformers", testVenv(t, python, kt), kt, "0.7.2")
	if list, err := r.List(ctx); err != nil || len(list) != 4 {
		t.Fatal(list, err)
	}
}

func TestRegistryRejectsInvalidVenv(t *testing.T) {
	r, _ := openRegistry(t)
	python := writeBinary(t, filepath.Join(t.TempDir(), "python"), "exit 1")
	for _, tc := range []struct {
		id, packages, remove, want string
	}{
		{"ktransformers", "sglang-kt", "", "KTransformers 虚拟环境缺少必需包：kt-kernel"},
		{"ktransformers", "kt-kernel", "", "KTransformers 虚拟环境缺少必需包：sglang-kt"},
		{"ktransformers", "sglang-kt kt-kernel sglang", "", "KTransformers 虚拟环境不能同时安装普通 sglang 与 sglang-kt，请使用独立的虚拟环境"},
		{"sglang", "sglang-kt", "", "必需包：sglang"},
		{"vllm", "vllm", "pyvenv.cfg", "pyvenv.cfg"},
		{"vllm", "vllm", "bin/python", "bin/python"},
	} {
		pkgs := map[string]string{}
		for _, name := range strings.Fields(tc.packages) {
			pkgs[name] = "1.0"
		}
		root := testVenv(t, python, pkgs)
		if tc.remove == "bin/python" {
			writeBinary(t, root+"/bin/vllm", `echo '  --model MODEL   model'`)
		}
		if tc.remove != "" {
			if err := os.Remove(filepath.Join(root, tc.remove)); err != nil {
				t.Fatal(err)
			}
		}
		_, err := r.RegisterVersion(t.Context(), framework.RegisterRequest{Framework: tc.id, InstallRoot: root})
		if err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Errorf("%+v: %v", tc, err)
		}
	}
	if list, err := r.List(t.Context()); err != nil || len(list) != 0 {
		t.Fatal(list, err)
	}
}

func TestPythonHelpAndRefresh(t *testing.T) {
	ctx := t.Context()
	r, _ := openRegistry(t)
	t.Setenv("PROBE_PARENT", "hidden")
	python := writeBinary(t, t.TempDir()+"/python", pythonEntry+`test "$1 $2" = "-I -c" || exit 2
case "$3" in *importlib.metadata*) echo '{"vllm":"0.14"}';; *) exit 3;; esac`)
	root := testVenv(t, python, map[string]string{"vllm": "0.13"})
	bin := writeBinary(t, root+"/bin/vllm", `test "$*" = "serve --help=all" && test -z "$PROBE_PARENT" && test "$PWD" = "$HOME" || exit 2
cat <<'HELP'
usage: vllm serve [options]
  -tp N, --tensor-parallel-size N   parallel size
  --future {a,b}                   Original help
                                   with continuation
  --enable-future                 toggle
HELP`)
	req := framework.RegisterRequest{Framework: "vllm", InstallRoot: root}
	v, err := r.RegisterVersion(ctx, req)
	if err != nil || v.Version != "0.14" || v.KnownCount != 1 || !v.Capabilities["-tp"].Common || len(v.UnknownFlags) != 2 || v.UnknownFlags[0].TakesValue || !v.UnknownFlags[1].TakesValue || v.UnknownFlags[1].Description != "Original help with continuation" {
		t.Fatal(v, err)
	}
	writeBinary(t, bin, "exit 1")
	if again, err := r.RegisterVersion(ctx, req); err != nil || again.ID != v.ID {
		t.Fatal(again, err)
	}
	for _, body := range []string{"sleep 30 & wait", "echo '  --partial N  option'; head -c 4194305 /dev/zero"} {
		writeBinary(t, bin, body)
		started := time.Now()
		limited, cancel := context.WithTimeout(ctx, 2*time.Second)
		_, err = r.Refresh(limited, v.ID, true)
		cancel()
		if time.Since(started) > 5*time.Second {
			t.Fatal("探测超时后仍在等待子进程")
		}
		if err == nil || (strings.HasPrefix(body, "sleep") && !errors.Is(err, context.DeadlineExceeded)) || (strings.HasPrefix(body, "echo") && !strings.Contains(err.Error(), "4 MiB")) {
			t.Fatal(err)
		}
		got, err := r.Get(ctx, v.ID)
		if err != nil || !reflect.DeepEqual(got.ProbeResult, v.ProbeResult) {
			t.Fatal(got, err)
		}
	}
	writeBinary(t, python, pythonEntry+`echo '{"vllm":"0.15"}'`)
	writeBinary(t, bin, `echo '  --max-model-len LEN  limit'`)
	if _, err := r.RefreshIfChanged(ctx, v.ID); err != nil {
		t.Fatal(err)
	}
	got, err := r.Get(ctx, v.ID)
	if err != nil || got.Version != "0.15" || got.Components["vllm"] != "0.15" || !got.Capabilities["--max-model-len"].Common {
		t.Fatal(got, err)
	}
}

func TestRegistryPersistsPythonChoices(t *testing.T) {
	r, _ := openRegistry(t)
	python := writeBinary(t, t.TempDir()+"/python", pythonWithKT)
	for _, id := range []string{framework.FrameworkSGLang, framework.FrameworkKTransformers, framework.FrameworkVLLM} {
		t.Run(id, func(t *testing.T) {
			packages := map[string]string{id: "1.0.0"}
			entry, level := "sglang", "--log-level"
			help := "  --kv-cache-dtype {auto,fp8_e5m2}  cache"
			if id == framework.FrameworkKTransformers {
				entry = "sglang.launch_server"
				packages = map[string]string{"sglang-kt": "1.0.0", "kt-kernel": "1.0.0"}
				help += "\n  --kt-method {LLAMAFILE,BF16}  method\n  --kt-weight-path PATH  weights"
			} else if id == framework.FrameworkVLLM {
				entry, level = "vllm", "--uvicorn-log-level"
			}
			root := testVenv(t, python, packages)
			writeBinary(t, root+"/bin/"+entry, "echo '"+help+"\n  -l, "+level+" {error, warning, other}  level'")
			v, err := r.RegisterVersion(t.Context(), framework.RegisterRequest{Framework: id, InstallRoot: root})
			if err != nil {
				t.Fatal(err)
			}
			got, err := r.Get(t.Context(), v.ID)
			if err != nil {
				t.Fatal(err)
			}
			for flag, want := range map[string][]string{
				"--kv-cache-dtype": {"auto", "fp8_e5m2"}, level: {"warning", "error"}, "-l": {"warning", "error"},
			} {
				if d := got.Capabilities[flag]; d.ValueType != "enum" || !reflect.DeepEqual(d.EnumValues, want) {
					t.Errorf("%s 的取值为 %v，期望 %v", flag, d.EnumValues, want)
				}
			}
		})
	}
}

func TestSGLangFallbackAndKTHelp(t *testing.T) {
	r, _ := openRegistry(t)
	python := writeBinary(t, t.TempDir()+"/python", pythonEntry+`test "$*" = "-I -m sglang.launch_server --help" || exit 1
 echo '  --model-path MODEL  model'`)
	root := testVenv(t, python, map[string]string{"sglang": "1"})
	writeBinary(t, root+"/bin/sglang", `echo "error: invalid choice: 'serve'" >&2; exit 2`)
	v, err := r.RegisterVersion(t.Context(), framework.RegisterRequest{Framework: "sglang", InstallRoot: root})
	if err != nil || !v.Capabilities["--model-path"].Protected || v.Source["launch_mode"] != "module" || v.BinaryPath != v.InstallRoot+"/bin/sglang" {
		t.Fatal(v, err)
	}
	kt := testVenv(t, python, map[string]string{"sglang-kt": "2", "kt-kernel": "1"})
	writeBinary(t, kt+"/bin/sglang", `echo '  --model-path MODEL  model'`)
	if _, err := r.RegisterVersion(t.Context(), framework.RegisterRequest{Framework: "ktransformers", InstallRoot: kt}); err == nil || !strings.Contains(err.Error(), "--kt-") {
		t.Fatal(err)
	}
}

func TestBackgroundRefreshStaleVersions(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	r, db := openRegistry(t)
	var versions []framework.FrameworkVersion
	for i := range 4 {
		bin := writeBinary(t, t.TempDir()+"/llama-server", `if [ -f "$0.block" ]; then
  touch "$0.started"
  while [ -f "$0.block" ]; do sleep 0.02; done
fi
`+scriptOutput("1.1.1 (build 12977, commit abcdef0)", `--offline    offline
--predict N    count
--frequency-penalty N    frequency
--presence-penalty N    presence
--reasoning MODE    reasoning
--chat-template-file FILE    template`))
		v, err := r.Register(ctx, bin, nil)
		if err != nil {
			t.Fatal(err)
		}
		versions = append(versions, v)
		if i > 1 {
			addInstance(t, db, v.ID, v.ID, "[]", "", nil)
		}
		if err := os.WriteFile(bin+".block", nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.SetSetting(ctx, "framework_catalog_digest:"+versions[1].ID, "old"); err != nil {
		t.Fatal(err)
	}
	if err := db.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`UPDATE framework_versions SET version='b1',capabilities_json='{}' WHERE id=?`, versions[2].ID)
		if err != nil {
			return err
		}
		_, err = tx.Exec(`UPDATE framework_versions SET capabilities_json='{}',unknown_flags_json='[{"flag":"--offline","description":"工具不了解此参数的含义，禁止远程修改"}]' WHERE id=?`, versions[3].ID)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	wait := r.StartBackgroundRefresh(ctx)
	defer func() { cancel(); wait() }()
	for _, v := range versions[2:] {
		waitForProbe(t, v.BinaryPath+".started")
	}
	list, err := r.List(ctx)
	if err != nil || len(list) != 4 || len(list[3].UnknownFlags) != 1 || list[3].UnknownFlags[0].Description == "" {
		t.Fatal(list, err)
	}
	for i, v := range versions {
		if _, err := os.Stat(v.BinaryPath + ".started"); i < 2 && !os.IsNotExist(err) {
			t.Fatal("未优先处理被引用的版本或并发超过 2")
		}
		if err := os.Remove(v.BinaryPath + ".block"); err != nil {
			t.Fatal(err)
		}
	}
	wait()
	for i, v := range versions {
		got, err := r.Get(ctx, v.ID)
		if err != nil || got.Version != "b12977" || got.KnownCount != 6 || (i == 0) != (got.UpdatedAt == v.UpdatedAt) {
			t.Fatal(got, err)
		}
	}
}

func TestRefreshBlocksOnlyRemovedEnvironmentNames(t *testing.T) {
	ctx := t.Context()
	r, db := openRegistry(t)
	bin := writeBinary(t, t.TempDir()+"/llama-server", scriptOutput("12977", "--draft-max N    max"))
	v, err := r.Register(ctx, bin, nil)
	if err != nil {
		t.Fatal(err)
	}
	addInstance(t, db, v.ID, "running", "[]", "保留原限制", nil)
	addInstance(t, db, v.ID, "other", "[]", "", nil)
	if err := db.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`UPDATE instances SET env_json='[{"Key":"LLAMA_ARG_DRAFT_MAX","Value":"not-for-display"}]' WHERE id='running'`)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	writeBinary(t, bin, scriptOutput("13302", `--draft, --draft-n, --draft-max N    the argument has been removed. use --spec-draft-n-max
                                      (env: LLAMA_ARG_DRAFT_MAX)
--draft-min, --draft-n-min N        REMOVED: use --spec-draft-n-min (env: LLAMA_ARG_DRAFT_MIN)
--metrics                           enable metrics (env: LLAMA_ARG_METRICS)`))
	diff, err := r.RefreshIfChanged(ctx, v.ID)
	if err != nil || !reflect.DeepEqual(diff.AffectedInstances, []string{"running"}) {
		t.Fatal(diff, err)
	}
	list, err := r.List(ctx)
	if err != nil || len(list) != 1 || !reflect.DeepEqual(list[0].RemovedEnvVars, map[string]string{"LLAMA_ARG_DRAFT_MAX": "--draft-max", "LLAMA_ARG_DRAFT_MIN": "--draft-min"}) {
		t.Fatal(list, err)
	}
	checkReason := func(want string) {
		var reason string
		if err := db.DB().QueryRow(`SELECT next_start_blocked_reason FROM instances WHERE id='running'`).Scan(&reason); err != nil || reason != want {
			t.Fatal(reason, err)
		}
	}
	checkReason("保留原限制；实例环境变量 LLAMA_ARG_DRAFT_MAX 对应新版本已移除的参数 --draft-max，请删除该环境变量后重试")
	writeBinary(t, bin, scriptOutput("13303", "--draft-max N    max"))
	if _, err := r.RefreshIfChanged(ctx, v.ID); err != nil {
		t.Fatal(err)
	}
	checkReason("保留原限制")
}

func TestDigestUpgradeOnlySetsBaseline(t *testing.T) {
	ctx := t.Context()
	r, db := openRegistry(t)
	bin := writeBinary(t, t.TempDir()+"/llama-server", `[ ! -f "$0.deny" ] || exit 1
`+scriptOutput("12977", "--metrics"))
	v, err := r.Register(ctx, bin, nil)
	if err != nil {
		t.Fatal(err)
	}
	addInstance(t, db, v.ID, "running", `[{"flag":"--old"}]`, "", nil)
	if err := db.Write(ctx, func(tx *sql.Tx) error {
		if _, err := tx.Exec("DELETE FROM framework_version_meta WHERE version_id=?", v.ID); err != nil {
			return err
		}
		_, err := tx.Exec("UPDATE framework_versions SET binary_digest='v1' WHERE id=?", v.ID)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(bin+".deny", nil, 0600); err != nil {
		t.Fatal(err)
	}
	diff, err := r.RefreshIfChanged(ctx, v.ID)
	if err != nil || diff.Changed || len(diff.AffectedInstances) > 0 {
		t.Fatal(diff, err)
	}
	got, err := r.Get(ctx, v.ID)
	if err != nil || got.DigestVersion != 3 || got.BinaryDigest == "v1" || got.ProbeStatus != "ready" {
		t.Fatal(got, err)
	}
}

func TestKTransformersRefreshLaunchMode(t *testing.T) {
	ctx := t.Context()
	r, db := openRegistry(t)
	python := writeBinary(t, t.TempDir()+"/python", pythonWithKT)
	root := testVenv(t, python, map[string]string{"sglang-kt": "0.7.3", "kt-kernel": "0.7.3"})
	for _, entry := range []string{"sglang", "sglang.launch_server"} {
		writeBinary(t, root+"/bin/"+entry, `echo '  --enable-metrics  metrics
  --kt-method METHOD  method
  --kt-weight-path PATH  weights'`)
	}
	v, err := r.RegisterVersion(ctx, framework.RegisterRequest{Framework: framework.FrameworkKTransformers, InstallRoot: root})
	if err != nil {
		t.Fatal(err)
	}
	const blocked = "框架版本的启动方式已变化，重新保存配置后才能启动"
	const library = "框架版本的运行库路径已变化，重新保存配置后才能启动"
	const oldMode = "框架版本的启动方式已变化，请在实例详情页改动任意一项并保存，服务定义会随之更新"
	const oldLibrary = "框架版本的运行库路径已变化，请在实例详情页重新保存配置以更新服务定义"
	addInstance(t, db, v.ID, "kt", "[]", "", nil)
	addInstance(t, db, v.ID, "kt2", "[]", "限制一；"+oldMode+"；限制二；"+oldLibrary+"；限制三；"+blocked+"；"+library, nil)
	if err := db.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`UPDATE framework_version_meta SET digest_version=2,source_json='{"launch_mode":"script"}';
 UPDATE framework_versions SET binary_digest='v2'`)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	refresh := func(force bool, mode, wantReason string, affected ...string) {
		t.Helper()
		diff, err := r.Refresh(ctx, v.ID, force)
		if err != nil || diff.Changed != force || !slices.Equal(diff.AffectedInstances, affected) {
			t.Fatal(diff, err)
		}
		got, err := r.Get(ctx, v.ID)
		if err != nil || got.DigestVersion != 3 || got.BinaryDigest != v.BinaryDigest || got.Source["launch_mode"] != mode || !force && got.UpdatedAt != v.UpdatedAt {
			t.Fatal(got, err)
		}
		var reason string
		if err := db.DB().QueryRow(`SELECT next_start_blocked_reason FROM instances WHERE id='kt'`).Scan(&reason); err != nil || reason != wantReason {
			t.Fatal(reason, err)
		}
	}
	refresh(false, "script", "")
	refresh(true, "module", blocked, "kt", "kt2")
	refresh(true, "module", blocked)
	var reason string
	want := "限制一；" + blocked + "；限制二；" + library + "；限制三"
	if err := db.DB().QueryRow(`SELECT next_start_blocked_reason FROM instances WHERE id='kt2'`).Scan(&reason); err != nil || reason != want {
		t.Fatal("刷新后应原位替换旧提示并去重", reason, err)
	}
}

func TestSGLangRefreshFallsBackAfterEntryRemoval(t *testing.T) {
	r, db := openRegistry(t)
	python := writeBinary(t, t.TempDir()+"/python", pythonEntry+`test "$*" = "-I -m sglang.launch_server --help" || exit 1
 echo '  --model-path MODEL  model
  --enable-metrics  metrics'`)
	root := testVenv(t, python, map[string]string{"sglang": "1"})
	writeBinary(t, root+"/bin/sglang", "echo '  --model-path MODEL  model'")
	v, err := r.RegisterVersion(t.Context(), framework.RegisterRequest{Framework: "sglang", InstallRoot: root, Source: map[string]any{"installer": "uv"}})
	if err != nil || v.BinaryPath != v.InstallRoot+"/bin/sglang" {
		t.Fatal(v.BinaryPath, err)
	}
	addInstance(t, db, v.ID, "sg", "[]", "", nil)
	if err := os.Remove(v.BinaryPath); err != nil {
		t.Fatal(err)
	}
	diff, err := r.RefreshIfChanged(t.Context(), v.ID)
	if err != nil || !diff.Changed || diff.Version.BinaryPath != v.InstallRoot+"/bin/python" || diff.Version.ProbeStatus != "ready" || diff.Version.BinaryDigest == v.BinaryDigest || !reflect.DeepEqual(diff.AffectedInstances, []string{"sg"}) {
		t.Fatal(diff, err)
	}
	got, err := r.Get(t.Context(), v.ID)
	if err != nil || got.Source["launch_mode"] != "module" || got.Source["installer"] != "uv" {
		t.Fatal(got.Source, err)
	}
}

func TestRegistrySplitsOnlyLegacyLibraryLists(t *testing.T) {
	r, db := openRegistry(t)
	ctx := t.Context()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{"first", "second"} {
		if err := os.Mkdir(filepath.Join(root, dir), 0700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("LD_LIBRARY_PATH", "")
	bin := writeBinary(t, root+"/llama-server", `[ "$LD_LIBRARY_PATH" = "${0%/*}/first:${0%/*}/second" ] || exit 2
`+scriptOutput("123", "--metrics"))
	legacy := []string{"first:$ORIGIN/second"}
	if _, err := r.Register(ctx, bin, legacy); err == nil || !strings.Contains(err.Error(), "运行库路径") {
		t.Fatal("登记时接受了单项内的路径分隔符", err)
	}
	v, err := r.Register(ctx, bin, []string{"first", "$ORIGIN/second"})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`UPDATE framework_versions SET lib_paths_json='["first:$ORIGIN/second"]' WHERE id=?`, v.ID)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	v.LibPaths = legacy
	if sum, _, err := framework.ComputeVersionDigest(v, framework.DigestOptions{}); err != nil || sum != v.BinaryDigest {
		t.Fatal("旧登记未逐项计算运行库指纹", sum, err)
	}
	if err := os.WriteFile(root+"/second/libtest.so", []byte("library"), 0600); err != nil {
		t.Fatal(err)
	}
	diff, err := r.RefreshIfChanged(ctx, v.ID)
	if err != nil || !diff.Changed || diff.Version.BinaryDigest == v.BinaryDigest || !reflect.DeepEqual(diff.Version.LibPaths, []string{"first", "$ORIGIN/second"}) {
		t.Fatal("未探测到旧登记第二条运行库路径的变更", diff, err)
	}
}

func TestRegistryTracksFitParams(t *testing.T) {
	r, db := openRegistry(t)
	ctx := t.Context()
	dir := t.TempDir()
	bin := writeBinary(t, dir+"/llama-server", scriptOutput("123", "--metrics"))
	tool := writeBinary(t, dir+"/llama-fit-params", "echo first")
	source := map[string]any{"source_summary": "local"}
	v, err := r.RegisterVersion(ctx, framework.RegisterRequest{BinaryPath: bin, Source: source})
	if err != nil || source[framework.SourceFitParamsSHA256] != nil {
		t.Fatal("登记改写了请求", err)
	}
	check := func(got framework.FrameworkVersion, present bool) {
		t.Helper()
		stored, err := r.Get(ctx, v.ID)
		if err != nil || !reflect.DeepEqual(stored.Source, got.Source) || stored.Source["source_summary"] != "local" {
			t.Fatal(stored.Source, got.Source, err)
		}
		sum, ok := stored.Source[framework.SourceFitParamsSHA256]
		if ok != present {
			t.Fatal("配套工具摘要状态错误", stored.Source)
		}
		if present {
			if want, err := framework.FileSHA256(tool); err != nil || sum != want {
				t.Fatal("配套工具摘要与文件不符", sum, want, err)
			}
		}
	}
	check(v, true)
	if err := db.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`UPDATE framework_version_meta SET source_json='{"source_summary":"local"}' WHERE version_id=?`, v.ID)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	restored, err := r.RefreshIfChanged(ctx, v.ID)
	if err != nil || !restored.Changed {
		t.Fatal("未补回旧登记丢失的配套工具摘要", err)
	}
	check(restored.Version, true)
	for _, body := range []string{"echo changed", "", "echo added", "echo forced"} {
		if body == "" {
			if err := os.Remove(tool); err != nil {
				t.Fatal(err)
			}
		} else {
			writeBinary(t, tool, body)
		}
		var diff framework.RefreshDiff
		if body == "echo forced" {
			diff, err = r.Refresh(ctx, v.ID, true)
		} else {
			diff, err = r.RefreshIfChanged(ctx, v.ID)
		}
		if err != nil || !diff.Changed {
			t.Fatal(body, diff, err)
		}
		check(diff.Version, body != "")
	}
}

func TestRefreshBlocksMissingAutomaticFlagsAndClearsOwnReason(t *testing.T) {
	r, db := openRegistry(t)
	ctx := t.Context()
	python := writeBinary(t, t.TempDir()+"/python", pythonEntry+"exit 1")
	root := testVenv(t, python, map[string]string{"sglang": "1.0.0rc1"})
	const full = `echo '  --model-path MODEL  model
  --enable-metrics  metrics
  --config PATH  config
  --log-level LEVEL  log'`
	bin := writeBinary(t, root+"/bin/sglang", full)
	v, err := r.RegisterVersion(ctx, framework.RegisterRequest{Framework: framework.FrameworkSGLang, InstallRoot: root})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO instances(id,name,framework_version_id,api_key_file,next_start_blocked_reason) VALUES('a','a',?,'/key','其他启动阻断'),('b','b',?,'','')`, v.ID, v.ID)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	for _, body := range []string{`echo '  --model-path MODEL  model'`, full} {
		writeBinary(t, bin, body)
		diff, err := r.RefreshIfChanged(ctx, v.ID)
		if err != nil || body != full && !reflect.DeepEqual(diff.AffectedInstances, []string{"a", "b"}) || body == full && len(diff.AffectedInstances) != 0 {
			t.Fatal(diff, err)
		}
		for _, id := range []string{"a", "b"} {
			var reason string
			if err := db.DB().QueryRow("SELECT next_start_blocked_reason FROM instances WHERE id=?", id).Scan(&reason); err != nil {
				t.Fatal(err)
			}
			if strings.Contains(reason, "其他启动阻断") != (id == "a") || strings.Contains(reason, "--enable-metrics") != (body != full) || strings.Contains(reason, "--config") != (id == "a" && body != full) || strings.Contains(reason, "--log-level") != (id == "a" && body != full) {
				t.Error(id, reason)
			}
		}
	}
}

func TestRefreshValidatesStoredMetricsArgs(t *testing.T) {
	r, db := openRegistry(t)
	ctx := t.Context()
	bin := writeBinary(t, t.TempDir()+"/llama-server", scriptOutput("1", "--no-slots"))
	v, err := r.Register(ctx, bin, nil)
	if err != nil {
		t.Fatal(err)
	}
	addInstance(t, db, v.ID, "legacy", `[{"flag":"--no-slots"}]`, "", nil)
	addInstance(t, db, v.ID, "disabled", `[{"flag":"--no-slots"},{"flag":"--no-metrics"}]`, "", nil)
	addInstance(t, db, v.ID, "conflict", `[{"flag":"--metrics"},{"flag":"--no-slots"}]`, "", nil)
	addInstance(t, db, v.ID, "enabled", `[{"flag":"--metrics"}]`, "", nil)
	writeBinary(t, bin, scriptOutput("2", "--no-slots\n--metrics, --no-metrics"))
	diff, err := r.RefreshIfChanged(ctx, v.ID)
	if err != nil || !reflect.DeepEqual(diff.AffectedInstances, []string{"conflict"}) {
		t.Fatal(diff, err)
	}
	var reason string
	if err := db.DB().QueryRow(`SELECT next_start_blocked_reason FROM instances WHERE id='conflict'`).Scan(&reason); err != nil || !strings.Contains(reason, "--metrics 和 --no-slots") {
		t.Fatal(reason, err)
	}
	writeBinary(t, bin, scriptOutput("3", "--no-slots\n--no-metrics"))
	diff, err = r.RefreshIfChanged(ctx, v.ID)
	if err != nil || !reflect.DeepEqual(diff.AffectedInstances, []string{"conflict", "enabled"}) {
		t.Fatal(diff, err)
	}
}

func TestProbeUsesVenvPythonAndVerifiedEntry(t *testing.T) {
	r, _ := openRegistry(t)
	for _, id := range []string{"sglang", "ktransformers", "vllm"} {
		t.Run(id, func(t *testing.T) {
			entry, help, mode := "sglang", "--help", "script"
			pkgs := map[string]string{id: "1.0.0"}
			if id == "ktransformers" {
				mode = "module"
				pkgs = map[string]string{"sglang-kt": "0.7.3", "kt-kernel": "0.7.3"}
			} else if id == "vllm" {
				entry, help = "vllm", "--help=all"
			}
			check := `test "$1" = "${0%/*}/` + entry + `" && test "$2 $3" = "serve ` + help + `"`
			if mode == "module" {
				check = `test "$*" = "-I -m sglang.launch_server --help"`
			}
			python := writeBinary(t, t.TempDir()+"/python", check+` || exit 1
echo '  --host HOST   host
  --enable-metrics   metrics
  --kt-method METHOD   method
  --kt-weight-path PATH   weights'`)
			root := testVenv(t, python, pkgs)
			module := root + "/lib/python3.12/site-packages/sglang/launch_server.py"
			if err := os.MkdirAll(filepath.Dir(module), 0700); err != nil {
				t.Fatal(err)
			}
			writeBinary(t, module, "echo first")
			script := root + "/bin/" + entry
			if err := os.WriteFile(script, []byte("#!/bin/false\n"), 0700); err != nil {
				t.Fatal(err)
			}
			v, err := r.RegisterVersion(t.Context(), framework.RegisterRequest{Framework: id, InstallRoot: root})
			if err != nil || v.Source["launch_mode"] != mode || !v.Capabilities["--host"].Protected {
				t.Fatal(v, err)
			}
			writeBinary(t, module, "echo replaced")
			diff, err := r.RefreshIfChanged(t.Context(), v.ID)
			wantProbe := id == framework.FrameworkKTransformers
			if err != nil || diff.Changed != wantProbe || (diff.Version.UpdatedAt != v.UpdatedAt) != wantProbe {
				t.Fatal(id, diff, err)
			}
			if err := os.Remove(script); err != nil {
				t.Fatal(err)
			}
			plan, err := framework.BuildLaunchPlan(v, nil, framework.LaunchInput{})
			want := []string{v.InstallRoot + "/bin/" + entry, "serve"}
			if mode == "module" {
				want = []string{"-I", "-m", "sglang.launch_server"}
			}
			if err != nil || plan.BinaryPath != v.InstallRoot+"/bin/python" || !reflect.DeepEqual(plan.Args[:len(want)], want) {
				t.Fatal("启动计划擅自改变探测入口", plan, err)
			}
		})
	}
}

func TestProbeDoesNotHideScriptFailure(t *testing.T) {
	for _, id := range []string{"sglang", "ktransformers", "vllm"} {
		t.Run(id, func(t *testing.T) {
			r, _ := openRegistry(t)
			pkgs := map[string]string{id: "1.0.0"}
			entry, failure := "sglang", "ImportError: missing module"
			if id == "ktransformers" {
				pkgs = map[string]string{"sglang-kt": "1", "kt-kernel": "1"}
				failure = "No such command 'serve'"
			} else if id == "vllm" {
				entry, failure = "vllm", "No such command 'serve'"
			}
			script := `echo "` + failure + `" >&2; exit 2`
			module := `echo '  --host HOST  host
  --kt-method METHOD  method
  --kt-weight-path PATH  path'`
			if id == "ktransformers" {
				script, module = module, script
			}
			python := writeBinary(t, t.TempDir()+"/python", pythonEntry+"test \"$2\" = -m || exit 1\n"+module)
			root := testVenv(t, python, pkgs)
			writeBinary(t, root+"/bin/"+entry, script)
			if _, err := r.RegisterVersion(t.Context(), framework.RegisterRequest{Framework: id, InstallRoot: root}); err == nil || !strings.Contains(err.Error(), failure) {
				t.Fatal("探测失败后不应改用另一个入口", err)
			}
		})
	}
}

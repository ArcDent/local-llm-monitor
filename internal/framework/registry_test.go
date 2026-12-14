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
	for deadline := time.Now().Add(4 * time.Second); ; {
		if _, err = os.Stat(path + ".waiting"); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("旧探测未开始")
		}
		time.Sleep(10 * time.Millisecond)
	}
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

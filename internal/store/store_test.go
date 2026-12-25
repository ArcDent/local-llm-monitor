package store_test

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"local-llm-monitor/internal/store"
)

func openStore(t *testing.T) *store.Store {
	t.Helper()
	s, err := store.Open(filepath.Join(t.TempDir(), "data", "monitor.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := s.Close(); err != nil {
			t.Error(err)
		}
	})
	return s
}

func TestOpenCreatesWALSchemaAndConnectionPragmas(t *testing.T) {
	s := openStore(t)
	for pragma, want := range map[string]string{"journal_mode": "wal", "busy_timeout": "5000", "foreign_keys": "1", "synchronous": "2"} {
		var got string
		if err := s.DB().QueryRow("PRAGMA " + pragma).Scan(&got); err != nil || got != want {
			t.Fatalf("%s = %q, %v", pragma, got, err)
		}
	}
	for _, table := range []string{"framework_versions", "instances", "revisions", "takeover_proposals", "switch_jobs", "settings", "sessions", "series", "samples_2s", "samples_1m", "requests", "latency_1m", "unit_publish_intents", "gpu_scope_changes"} {
		var schema string
		if err := s.DB().QueryRow("SELECT sql FROM sqlite_master WHERE type='table' AND name=?", table).Scan(&schema); err != nil {
			t.Fatalf("table %s: %v", table, err)
		}
		if (table == "samples_2s" || table == "samples_1m" || table == "latency_1m") && !strings.Contains(strings.ToUpper(schema), "WITHOUT ROWID") {
			t.Fatalf("%s has a rowid", table)
		}
	}
	// Keep one connection busy so the next query checks a newly opened connection.
	first, err := s.DB().Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	var enabled int
	if err := s.DB().QueryRow("PRAGMA foreign_keys").Scan(&enabled); err != nil || enabled != 1 {
		t.Fatalf("new connection foreign_keys = %d, %v", enabled, err)
	}
}

func TestActiveSwitchJobsReserveEachResource(t *testing.T) {
	s := openStore(t)
	ctx := context.Background()
	insert := func(id, source, target, host string, port int) error {
		return s.Write(ctx, func(tx *sql.Tx) error {
			_, err := tx.Exec(`INSERT INTO switch_jobs(id,source_unit,target_unit,listen_host,listen_port) VALUES(?,?,?,?,?)`, id, source, target, host, port)
			return err
		})
	}
	if err := insert("a", "old.service", "new.service", "127.0.0.1", 8200); err != nil {
		t.Fatal(err)
	}
	for _, row := range []struct {
		source, target, host string
		port                 int
	}{
		{"old.service", "other.service", "127.0.0.2", 8201}, {"other.service", "new.service", "127.0.0.2", 8201}, {"other.service", "other-new.service", "127.0.0.1", 8200},
	} {
		if err := insert("blocked", row.source, row.target, row.host, row.port); err == nil {
			t.Fatal("active resource conflict accepted")
		}
	}
	if err := s.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec("UPDATE switch_jobs SET finished_at=1 WHERE id='a'")
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if err := insert("b", "old.service", "new.service", "127.0.0.1", 8200); err != nil {
		t.Fatal(err)
	}
}

func TestSettingsSamplesAndRequests(t *testing.T) {
	s := openStore(t)
	ctx := context.Background()
	if _, err := s.GetSetting(ctx, "missing"); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("missing setting: %v", err)
	}
	for _, value := range []string{"cursor-1", "cursor-2"} {
		if err := s.SetSetting(ctx, "journal_cursor", value); err != nil {
			t.Fatal(err)
		}
	}
	if got, err := s.GetSetting(ctx, "journal_cursor"); err != nil || got != "cursor-2" {
		t.Fatalf("setting = %q, %v", got, err)
	}
	id, err := s.EnsureSeries(ctx, "instance", "test-instance", "generation")
	if err != nil {
		t.Fatal(err)
	}
	again, err := s.EnsureSeries(ctx, "instance", "test-instance", "generation")
	if err != nil || again != id {
		t.Fatalf("series = %d, %v", again, err)
	}
	zero, delta := 0.0, 40.0
	samples := []store.Sample2s{
		{SeriesID: id, TS: 2000, Value: &zero, Delta: &delta, DTMs: 2000},
		{SeriesID: id, TS: 4000, Missing: true},
	}
	if err := s.InsertSamples2s(ctx, samples); err != nil {
		t.Fatal(err)
	}
	var value, increment sql.NullFloat64
	var missing bool
	if err := s.DB().QueryRow("SELECT value,delta,missing FROM samples_2s WHERE ts=4000").Scan(&value, &increment, &missing); err != nil || value.Valid || increment.Valid || !missing {
		t.Fatalf("missing sample = %v %v %v, %v", value, increment, missing, err)
	}
	if err := s.DB().QueryRow("SELECT value,delta,missing FROM samples_2s WHERE ts=2000").Scan(&value, &increment, &missing); err != nil || !value.Valid || value.Float64 != 0 || increment.Float64 != 40 || missing {
		t.Fatalf("valid zero = %v %v %v, %v", value, increment, missing, err)
	}
	if err := s.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec("INSERT INTO instances(id,name,unit_name) VALUES('test-instance','test','llm-test.service')")
		return err
	}); err != nil {
		t.Fatal(err)
	}
	ttft, itl, eval := 12.5, 20.0, 100.0
	request := store.Request{InstanceID: "test-instance", InvocationID: "invocation-a", TaskID: 1, FinishedTS: 6000, TTFTMs: &ttft, TTFTNoQueue: true, ITLMs: &itl, PromptTokens: 8, PredictedTokens: 5, EvalMs: &eval}
	for range 2 {
		if err := s.InsertRequest(ctx, request); err != nil {
			t.Fatal(err)
		}
	}
	request.InvocationID = "invocation-b"
	if err := s.InsertRequest(ctx, request); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := s.DB().QueryRow("SELECT count(*) FROM requests").Scan(&count); err != nil || count != 2 {
		t.Fatalf("requests = %d, %v", count, err)
	}
	request.InstanceID = "nonexistent"
	if err := s.InsertRequest(ctx, request); err == nil {
		t.Fatal("foreign key violation ignored")
	}
}

func TestWritesSerializeRollbackCancelAndClose(t *testing.T) {
	s := openStore(t)
	ctx := context.Background()
	var active atomic.Int32
	var wg sync.WaitGroup
	errs := make(chan error, 40)
	for range 40 {
		wg.Go(func() {
			errs <- s.Write(ctx, func(tx *sql.Tx) error {
				if active.Add(1) != 1 {
					t.Error("write callbacks overlap")
				}
				defer active.Add(-1)
				_, err := tx.Exec("INSERT INTO settings(key,value,updated_at) VALUES('counter','1',0) ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1")
				return err
			})
		})
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	if got, err := s.GetSetting(ctx, "counter"); err != nil || got != "40" {
		t.Fatalf("counter = %q, %v", got, err)
	}
	sentinel := errors.New("rollback")
	if err := s.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec("UPDATE settings SET value='wrong'")
		if err != nil {
			return err
		}
		return sentinel
	}); !errors.Is(err, sentinel) {
		t.Fatal(err)
	}
	if got, err := s.GetSetting(ctx, "counter"); err != nil || got != "40" {
		t.Fatalf("rollback counter = %q, %v", got, err)
	}
	entered, release, written := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	go func() { written <- s.Write(ctx, func(tx *sql.Tx) error { close(entered); <-release; return nil }) }()
	<-entered
	cancelled, cancel := context.WithTimeout(ctx, 20*time.Millisecond)
	defer cancel()
	if err := s.Write(cancelled, func(*sql.Tx) error { t.Error("cancelled write ran"); return nil }); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("queued cancellation: %v", err)
	}
	closed := make(chan error, 1)
	go func() { closed <- s.Close() }()
	close(release)
	if err := <-written; err != nil {
		t.Fatal(err)
	}
	if err := <-closed; err != nil {
		t.Fatal(err)
	}
	if err := s.Write(ctx, func(*sql.Tx) error { return nil }); !errors.Is(err, store.ErrClosed) {
		t.Fatalf("write after close: %v", err)
	}
}

func TestOpenLegacyFrameworkVersions(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "data")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "monitor.db")
	if err := os.WriteFile(path, nil, 0600); err != nil {
		t.Fatal(err)
	}
	old, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	_, err = old.Exec(`CREATE TABLE framework_versions (
 id TEXT PRIMARY KEY, framework TEXT, version TEXT, binary_path TEXT,
 lib_paths_json TEXT, binary_digest TEXT, capabilities_json TEXT, unknown_flags_json TEXT,
 probe_status TEXT, probe_error TEXT, created_at INTEGER, updated_at INTEGER);
CREATE TABLE instances (id TEXT PRIMARY KEY, name TEXT, unit_name TEXT, deleted_at INTEGER,
 framework_version_id TEXT REFERENCES framework_versions(id));
INSERT INTO framework_versions(id,framework,version,binary_path,lib_paths_json,binary_digest,
 capabilities_json,unknown_flags_json,probe_status,probe_error,created_at,updated_at)
 VALUES('v','llama.cpp','b12977','/llama-server','[]','old','{}','[]','ready','',1,2);
INSERT INTO instances(id,framework_version_id) VALUES('i','v');`)
	if err != nil {
		t.Fatal(err)
	}
	if err := old.Close(); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		s, err := store.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		var valid bool
		err = s.DB().QueryRow(`SELECT
 (SELECT count(*) FROM pragma_table_info('framework_versions'))=12 AND
 (SELECT count(*) FROM sqlite_master WHERE type='table' AND name IN
 ('framework_version_meta','framework_download_jobs','model_ids'))=3 AND
 EXISTS(SELECT 1 FROM pragma_table_list WHERE name='instance_speed_1m' AND wr=1) AND
 EXISTS(SELECT 1 FROM instances i JOIN framework_versions v ON i.framework_version_id=v.id
 WHERE i.id='i' AND v.id='v' AND v.version='b12977' AND v.binary_path='/llama-server'
 AND v.framework='llama.cpp' AND v.probe_status='ready' AND v.binary_digest='old') AND
 EXISTS(SELECT 1 FROM pragma_foreign_key_list('instances') WHERE "from"='framework_version_id'
 AND "table"='framework_versions' AND "to"='id') AND NOT EXISTS(SELECT 1 FROM pragma_foreign_key_check)`).Scan(&valid)
		if err != nil || !valid {
			t.Fatalf("升级后表结构、框架版本或生产实例引用不完整: %v", err)
		}
		if err := s.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestUpgradeActiveInstanceNames(t *testing.T) {
	path := filepath.Join(t.TempDir(), "data", "monitor.db")
	db, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	var ddl string
	if err = db.DB().QueryRow("SELECT sql FROM sqlite_master WHERE name='instances'").Scan(&ddl); err != nil {
		t.Fatal(err)
	}
	ddl = strings.Replace(ddl, "name TEXT, unit_name TEXT,", "name TEXT UNIQUE, unit_name TEXT UNIQUE,", 1)
	err = db.Write(t.Context(), func(tx *sql.Tx) error {
		_, e := tx.Exec(`DROP TABLE instances; ` + ddl + `;
 INSERT INTO instances(id,name,unit_name,deleted_at) VALUES('old','demo','llm-demo.service',1);
 INSERT INTO revisions(id,instance_id) VALUES('r','old'); UPDATE instances SET current_revision_id='r';`)
		return e
	})
	if err != nil {
		t.Fatal(err)
	}
	if err = db.Close(); err != nil {
		t.Fatal(err)
	}
	db, err = store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	insert := func(id, name, unit string) error {
		return db.Write(t.Context(), func(tx *sql.Tx) error {
			_, e := tx.Exec("INSERT INTO instances(id,name,unit_name) VALUES(?,?,?)", id, name, unit)
			return e
		})
	}
	if err = insert("new", "demo", "llm-demo.service"); err != nil {
		t.Fatal(err)
	}
	if insert("dup", "demo", "other") == nil || insert("dup", "other", "llm-demo.service") == nil {
		t.Fatal("在用名称或服务名不再唯一")
	}
	var shown string
	if err = db.DB().QueryRow("SELECT " + store.InstanceLabel + " FROM instances WHERE id='old' AND deleted_at=1 AND description='' AND documentation_json='[]' AND display_name=''").Scan(&shown); err != nil || shown != "demo" {
		t.Fatal("重建表后列错位", shown, err)
	}
	var rev string
	if err = db.DB().QueryRow("SELECT current_revision_id FROM instances JOIN revisions ON instances.id=revisions.instance_id WHERE instances.id='old'").Scan(&rev); err != nil || rev != "r" {
		t.Fatal(rev, err)
	}
}

func TestUpgradeInstanceUnitMetadataColumns(t *testing.T) {
	path := filepath.Join(t.TempDir(), "data", "monitor.db")
	db, err := store.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	err = db.Write(t.Context(), func(tx *sql.Tx) error {
		_, e := tx.Exec(`DROP TABLE instances;
CREATE TABLE instances (
 id TEXT PRIMARY KEY, name TEXT, unit_name TEXT,
 framework_version_id TEXT REFERENCES framework_versions(id), model_path TEXT,
 companion_paths_json TEXT, listen_host TEXT, listen_port INTEGER, api_key_file TEXT,
 args_json TEXT, env_json TEXT, working_dir TEXT, restart_policy_json TEXT,
 autostart INTEGER, start_order INTEGER, source TEXT, original_unit_name TEXT,
 current_revision_id TEXT REFERENCES revisions(id), last_healthy_revision_id TEXT REFERENCES revisions(id),
 last_unit_rev INTEGER, last_unit_sha256 TEXT, next_start_blocked_reason TEXT,
 deleted_at INTEGER, created_at INTEGER, updated_at INTEGER
);
INSERT INTO instances(id,name,unit_name) VALUES('legacy','demo','llm-demo.service');`)
		return e
	})
	if err != nil {
		t.Fatal(err)
	}
	if err = db.Close(); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		reopened, err := store.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		var desc, docs, shown, label string
		if err := reopened.DB().QueryRow("SELECT description, documentation_json, display_name, "+store.InstanceLabel+" FROM instances WHERE id='legacy'").Scan(&desc, &docs, &shown, &label); err != nil || desc != "" || docs != "[]" || shown != "" || label != "demo" {
			reopened.Close()
			t.Fatalf("迁移后列值异常: desc=%q docs=%q shown=%q label=%q err=%v", desc, docs, shown, label, err)
		}
		if err := reopened.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestCalibrationSchemaReopenAndUniqueInvocation(t *testing.T) {
	path := filepath.Join(t.TempDir(), "data", "monitor.db")
	open := func() *store.Store {
		s, err := store.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	insert := func(s *store.Store, instance, invocation string) error {
		return s.Write(t.Context(), func(tx *sql.Tx) error {
			_, err := tx.Exec(`INSERT INTO recommendation_calibrations
			 (hardware_key,framework,framework_digest,model_fingerprint,quant_key,params_key,instance_id,invocation_id,
			 predicted_vram_bytes,measured_vram_bytes,vram_delta_bytes,predicted_ram_bytes,measured_ram_bytes,ram_delta_bytes,created_at)
			 VALUES('gpu','llama.cpp','digest','model','q4','params',?,?,100,80,-20,30,40,10,123)`, instance, invocation)
			return err
		})
	}
	s := open()
	if err := insert(s, "a", "one"); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = open()
	defer s.Close()
	if err := insert(s, "a", "one"); err == nil || !strings.Contains(err.Error(), "UNIQUE") {
		t.Fatalf("duplicate: %v", err)
	}
	if err := insert(s, "b", "one"); err != nil {
		t.Fatal(err)
	}
	if err := insert(s, "a", "two"); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := s.DB().QueryRow(`SELECT COUNT(*) FROM recommendation_calibrations INDEXED BY recommendation_calibrations_lookup`).Scan(&n); err != nil || n != 3 {
		t.Fatalf("calibrations = %d, %v", n, err)
	}
}

package main

import (
	"context"
	"database/sql"
	"encoding/binary"
	"os"
	"path/filepath"
	"testing"
	"time"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/httpapi"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/modelmeta"
	"local-llm-monitor/internal/recommend"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/telemetry"
)

func TestTelemetrySchedulerUsesActiveLaunch(t *testing.T) {
	ctx, dir := t.Context(), t.TempDir()
	db, err := store.Open(filepath.Join(dir, "db", "monitor.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := db.Write(ctx, func(tx *sql.Tx) error {
		if _, err := tx.Exec(`INSERT INTO framework_versions VALUES ('v','llama.cpp','1',?,'[]','','{}','[]','ready','',1,1)`, filepath.Join(dir, "missing")); err != nil {
			return err
		}
		cfg := instance.InstanceConfig{Name: "one", FrameworkVersionID: "v", ModelPath: "/one.gguf", ListenHost: "127.0.0.1", ListenPort: 8123}
		return instance.RecordRevision(ctx, tx, instance.Instance{ID: "one", UnitName: "one.service", CurrentRevisionID: "r1", LastUnitRev: 1, Config: cfg}, "首次保存")
	}); err != nil {
		t.Fatal(err)
	}
	var scheduler *telemetry.Scheduler
	var active bool
	registry := framework.NewRegistry(db, nil)
	instances := instance.NewService(instance.Deps{Store: db, Registry: registry, Manager: &forwardStub{}, TailLogs: func(context.Context, string) (string, error) {
		// 预检失败后收集日志时，异步启动还没有结束。
		active = scheduler.HasActiveLaunch("one") && !scheduler.HasActiveLaunch("other")
		return "", nil
	}})
	api := httpapi.NewServer(httpapi.Deps{Store: db, Registry: registry, Instances: instances, Host: hostprobe.NewProber(hostprobe.Config{})})
	scheduler = newTelemetryScheduler(api, &managerStub{})
	if scheduler.HasActiveLaunch == nil {
		t.Fatal("遥测未接入生产实例启动状态")
	}
	if st, err := instances.StartAsync(ctx, "one"); err == nil || st.State != "failed" || !active || scheduler.HasActiveLaunch("one") {
		t.Fatal("遥测应只在启动作业存活时识别该生产实例为加载中", st, err)
	}
}

func TestIdleCalibrationAliasAndMissingInstances(t *testing.T) {
	ctx, dir := t.Context(), t.TempDir()
	db, err := store.Open(filepath.Join(dir, "db", "monitor.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := db.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO framework_versions VALUES ('v','sglang','1','/bin/python','[]','digest',
 '{"--max-total-tokens":{},"--context-length":{},"--max-running-requests":{},"--mem-fraction-static":{},"--enable-metrics":{}}','[]','ready','',1,1)`)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	const config = `{"model_type":"llama","num_hidden_layers":2,"num_attention_heads":4,"num_key_value_heads":2,"hidden_size":64,"torch_dtype":"bfloat16"}`
	const header = `{"output":{"dtype":"BF16","shape":[8],"data_offsets":[0,16]}}`
	data := append(binary.LittleEndian.AppendUint64(nil, uint64(len(header))), header...)
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(config), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "model.safetensors"), append(data, make([]byte, 16)...), 0600); err != nil {
		t.Fatal(err)
	}
	registry := framework.NewRegistry(db, nil)
	svc := &recommend.Service{Store: db, Parser: &modelmeta.Parser{}}
	live := &telemetry.LiveGPUStore{}
	live.Update(telemetry.LiveGPUSnapshot{UpdatedAt: time.Now().UnixMilli(), Cards: []telemetry.LiveGPUCard{{StableID: "GPU-test", TotalVRAMBytes: 32 << 30, FreeVRAMBytes: 24 << 30, TelemetrySupported: true}}})
	probe := func() (hostprobe.MemoryInfo, error) {
		return hostprobe.MemoryInfo{TotalBytes: 32 << 30, AvailableBytes: 16 << 30}, nil
	}
	for _, tc := range []struct {
		id, flag, revision string
		want               int
	}{
		{"canonical", "--mem-fraction-static", "", 1},
		{"alias", "--mem-fraction", "", 1},
		{"no-service", "--mem-fraction-static", "r1", 0},
	} {
		cfg := instance.InstanceConfig{FrameworkVersionID: "v", ModelPath: dir, Args: []instance.ArgEntry{
			{Flag: "--context-length", Value: "4096"}, {Flag: "--max-running-requests", Value: "1"}, {Flag: "--max-total-tokens", Value: "8192"}, {Flag: tc.flag, Value: "0.5"},
		}}
		obs := telemetry.IdleResourceObservation{Instance: instance.Instance{ID: "one", Config: cfg, CurrentRevisionID: tc.revision}, InvocationID: tc.id, RevisionID: tc.revision}
		if err := recordIdleCalibration(ctx, registry, svc, nil, hostprobe.HostSnapshot{}, live, probe, obs); err != nil {
			t.Fatal(tc.id, err)
		}
		var count int
		if err := db.DB().QueryRowContext(ctx, `SELECT count(*) FROM recommendation_calibrations WHERE invocation_id=?`, tc.id).Scan(&count); err != nil || count != tc.want {
			t.Error(tc.id, count, err)
		}
	}
}

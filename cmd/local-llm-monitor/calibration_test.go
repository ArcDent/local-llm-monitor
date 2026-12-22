package main

import (
	"context"
	"database/sql"
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/modelmeta"
	"local-llm-monitor/internal/platform"
	"local-llm-monitor/internal/recommend"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/telemetry"
	"local-llm-monitor/internal/testutil"
	"local-llm-monitor/internal/unitgen"
)

type calibrationManager struct {
	systemd.Manager
	invocation string
	pid        uint32
	err        error
}

func (m *calibrationManager) GetUnitProperties(context.Context, string) (systemd.UnitProperties, error) {
	return systemd.UnitProperties{ActiveState: "active", InvocationID: m.invocation, MainPID: m.pid}, m.err
}

func TestServicesCheckOwnControlGroupOnAddressChange(t *testing.T) {
	ctx := t.Context()
	db, err := store.Open(filepath.Join(t.TempDir(), "db", "monitor.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	m := &calibrationManager{err: errors.New("控制组查询失败")}
	instances, _, err := services(platform.Paths{SystemdUserDir: t.TempDir()}, db, m, "/bin/tool")
	if err != nil {
		t.Fatal(err)
	}
	cfg := instance.InstanceConfig{Name: "one", FrameworkVersionID: "v", ModelPath: "/models/one.gguf", ListenHost: "127.0.0.1", ListenPort: 8123}
	if err := db.Write(ctx, func(tx *sql.Tx) error {
		if _, err := tx.Exec(`INSERT INTO framework_versions VALUES ('v','llama.cpp','1','/bin/llama-server','[]','','{}','[]','ready','',1,1)`); err != nil {
			return err
		}
		return instance.RecordRevision(ctx, tx, instance.Instance{ID: "one", UnitName: "llm-one.service", CurrentRevisionID: "r1", LastUnitRev: 1, Config: cfg}, "首次保存")
	}); err != nil {
		t.Fatal(err)
	}
	cfg.ListenHost = "0.0.0.0"
	if _, err := instances.SaveConfig(ctx, "one", cfg, instance.SaveOptions{}); !errors.Is(err, m.err) || !strings.Contains(err.Error(), "无法确认生产实例的控制组") {
		t.Fatal("同端口切换到通配地址前应先查询本生产实例的控制组", err)
	}
}

func TestRecordIdleCalibration(t *testing.T) {
	ctx, root := t.Context(), t.TempDir()
	db, err := store.Open(filepath.Join(root, "db", "monitor.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	cat, err := framework.LoadParamCatalog(framework.FrameworkLlamaCpp)
	if err != nil {
		t.Fatal(err)
	}
	registry := framework.NewRegistry(db, cat)
	help, err := testutil.LoadFixture("llama-b12977-help.txt")
	if err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(root, "llama-server")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\ncat <<'EOF'\n"+string(help)+"\nEOF\n"), 0700); err != nil {
		t.Fatal(err)
	}
	v, err := registry.Register(ctx, bin, nil)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, "weights")
	if err := os.Mkdir(dir, 0700); err != nil {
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
	svc := &recommend.Service{Store: db, Parser: &modelmeta.Parser{}}
	meta, err := svc.Parser.Parse(ctx, dir, nil, modelmeta.ParseOptions{})
	if err != nil {
		t.Fatal(err)
	}
	cfg := instance.InstanceConfig{FrameworkVersionID: v.ID, WorkingDir: root, ModelPath: "weights",
		Args: []instance.ArgEntry{{Flag: "--ctx-size", Value: "4096"}, {Flag: "--n-gpu-layers", Value: "1"}, {Flag: "--parallel", Value: "1"}},
		Env:  []unitgen.EnvPair{{Key: "CUDA_VISIBLE_DEVICES", Value: "GPU-test"}}}
	snap := hostprobe.HostSnapshot{GPUs: []hostprobe.GPUInfo{{Name: "test", StableID: "GPU-test", TotalVRAMBytes: 16 << 30}},
		Memory: hostprobe.MemoryInfo{TotalBytes: 32 << 30, AvailableBytes: 16 << 30}}
	live := &telemetry.LiveGPUStore{}
	fresh := telemetry.LiveGPUSnapshot{UpdatedAt: time.Now().UnixMilli(), Cards: []telemetry.LiveGPUCard{{StableID: "GPU-test", FreeVRAMBytes: 12 << 30, TelemetrySupported: true}}}
	live.Update(fresh)
	probe := func() (hostprobe.MemoryInfo, error) { return snap.Memory, nil }
	obs := telemetry.IdleResourceObservation{Instance: instance.Instance{ID: "one", Config: cfg}, ObservedAt: time.Now().UnixMilli(),
		MeasuredVRAMBytes: 720 << 20, MeasuredRAMBytes: 650 << 20}
	m := &calibrationManager{}
	instances := instance.NewService(instance.Deps{Store: db, Manager: m, Registry: registry,
		ReadCmdline: func(uint32) ([]string, error) { return []string{bin, "--ctx-size", "2048"}, nil },
	})
	obs.Instance.CurrentRevisionID, obs.Instance.LastHealthyRevisionID, obs.RevisionID = "r1", "r1", "r1"
	obs.Instance.LastUnitRev = 1
	if err := db.Write(ctx, func(tx *sql.Tx) error {
		if err := instance.RecordRevision(ctx, tx, obs.Instance, "首次保存"); err != nil {
			return err
		}
		_, err := tx.Exec(`UPDATE instances SET last_healthy_revision_id='r1' WHERE id='one'`)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	// 第四次启动已有三条非零偏差，若基线读取历史校准，这次预计占用就会变大。
	for _, id := range []string{"first", "second", "third", "fourth", "fourth"} {
		obs.InvocationID, m.invocation = id, id
		if err := recordIdleCalibration(ctx, registry, svc, instances, snap, live, probe, obs); err != nil {
			t.Fatal(err)
		}
	}
	var count int
	if err := db.DB().QueryRowContext(ctx, `SELECT count(*) FROM recommendation_calibrations`).Scan(&count); err != nil || count != 4 {
		t.Fatal(count, err)
	}
	var got store.CalibrationRecord
	err = db.DB().QueryRowContext(ctx, `SELECT hardware_key,framework,framework_digest,model_fingerprint,quant_key,params_key,
 predicted_vram_bytes,measured_vram_bytes,vram_delta_bytes,predicted_ram_bytes,measured_ram_bytes,ram_delta_bytes,created_at
 FROM recommendation_calibrations WHERE instance_id=? AND invocation_id=?`, obs.Instance.ID, obs.InvocationID).Scan(
		&got.HardwareKey, &got.Framework, &got.FrameworkDigest, &got.ModelFingerprint, &got.QuantKey, &got.ParamsKey,
		&got.PredictedVRAMBytes, &got.MeasuredVRAMBytes, &got.VRAMDeltaBytes, &got.PredictedRAMBytes, &got.MeasuredRAMBytes, &got.RAMDeltaBytes, &got.CreatedAt)
	if err != nil {
		t.Fatal(err)
	}
	// 两层各分配一半权重与 KV 缓存，显存和系统内存各有 512 MiB 固定开销。
	const predicted = 512*recommend.MiB + 16/2 + 4096*256/2
	if got.HardwareKey != recommend.HardwareKey(snap) || got.Framework != v.Framework || got.FrameworkDigest != v.BinaryDigest || got.ModelFingerprint != meta.Fingerprint ||
		got.QuantKey != "BF16" || got.ParamsKey != recommend.CalibrationParamsKey(v.Framework, cfg.Args, cfg.Env) || got.CreatedAt != obs.ObservedAt ||
		got.PredictedVRAMBytes != predicted || got.MeasuredVRAMBytes != int64(obs.MeasuredVRAMBytes) || got.VRAMDeltaBytes != got.MeasuredVRAMBytes-predicted ||
		got.PredictedRAMBytes != predicted || got.MeasuredRAMBytes != int64(obs.MeasuredRAMBytes) || got.RAMDeltaBytes != got.MeasuredRAMBytes-predicted {
		t.Fatalf("空载校准记录不符: %+v", got)
	}
	est, err := svc.EstimateCustom(ctx, recommend.EstimateInput{RecommendInput: recommend.RecommendInput{Version: v, Model: meta, Host: snap, Live: fresh}, Args: cfg.Args, Env: cfg.Env})
	if err != nil || !est.CalibrationApplied || est.CalibrationSamples != 4 {
		t.Fatal("微调估算没有匹配本次校准记录", est, err)
	}
	for _, tc := range []struct{ id, current, healthy, revision, running string }{
		{"window", "r1", "r1", "r2", "window"},
		{"unswitched", "r1", "r0", "r1", "unswitched"},
		{"queued", "r0", "r0", "r0", "queued"},
		{"restarted", "r1", "r1", "r1", "new"},
		{"cmdline", "r1", "r1", "r1", "cmdline"},
		{"low-budget", "r1", "r1", "r1", "low-budget"},
	} {
		bad := obs
		bad.InvocationID, m.invocation = tc.id, tc.running
		bad.Instance.CurrentRevisionID, bad.Instance.LastHealthyRevisionID, bad.RevisionID = tc.current, tc.healthy, tc.revision
		if tc.id == "low-budget" {
			bad.Instance.Config.Args = cfg.Args[:2] // 未指定并发数。
		}
		if tc.id == "cmdline" {
			m.pid = 1234
		}
		if err := recordIdleCalibration(ctx, registry, svc, instances, snap, live, probe, bad); err != nil {
			t.Fatal(tc.id, err)
		}
		m.pid = 0
		if err := db.DB().QueryRowContext(ctx, `SELECT count(*) FROM recommendation_calibrations WHERE invocation_id=?`, tc.id).Scan(&count); err != nil || count != 0 {
			t.Fatal("不可靠的采样写入了校准记录", tc.id, err)
		}
	}
	dual, both := snap, fresh
	dual.GPUs = append(dual.GPUs, hostprobe.GPUInfo{Index: 1, Name: "test", StableID: "GPU-2", TotalVRAMBytes: 16 << 30})
	both.Cards = append(both.Cards, telemetry.LiveGPUCard{Index: 1, StableID: "GPU-2", FreeVRAMBytes: 12 << 30, TelemetrySupported: true})
	live.Update(both)
	pair := obs
	pair.Instance.Config.Env = nil
	pair.InvocationID, m.invocation = "dual", "dual"
	if err := recordIdleCalibration(ctx, registry, svc, instances, dual, live, probe, pair); err != nil {
		t.Fatal(err)
	}
	var dualKey string
	if err := db.DB().QueryRowContext(ctx, `SELECT params_key FROM recommendation_calibrations WHERE invocation_id='dual'`).Scan(&dualKey); err != nil || dualKey != recommend.CalibrationParamsKeyWithCards(v.Framework, cfg.Args, nil, 2) || dualKey == got.ParamsKey {
		t.Fatal("未指定 CUDA_VISIBLE_DEVICES 时应按实际选中的两张卡校准", dualKey, err)
	}

	wsl := snap
	wsl.System.IsWSL2 = true
	badMemory := func() (hostprobe.MemoryInfo, error) { return hostprobe.MemoryInfo{}, errors.New("meminfo unavailable") }
	for _, tc := range []struct {
		id    string
		snap  hostprobe.HostSnapshot
		live  telemetry.LiveGPUSnapshot
		probe func() (hostprobe.MemoryInfo, error)
	}{
		{"wsl", wsl, fresh, probe},
		{"stale", snap, telemetry.LiveGPUSnapshot{UpdatedAt: fresh.UpdatedAt - 7000, Cards: fresh.Cards}, probe},
		{"empty", snap, telemetry.LiveGPUSnapshot{UpdatedAt: fresh.UpdatedAt}, probe},
		{"zero", snap, telemetry.LiveGPUSnapshot{Cards: fresh.Cards}, probe},
		{"memory", snap, fresh, badMemory},
	} {
		live.Update(tc.live)
		obs.InvocationID, m.invocation = tc.id, tc.id
		if err := recordIdleCalibration(ctx, registry, svc, instances, tc.snap, live, tc.probe, obs); err != nil {
			t.Fatal(tc.id, err)
		}
	}
	for id, data := range map[string]string{
		"unknown": `{"model_type":"unknown"}`,
		"low":     config[:len(config)-1] + `,"quantization_config":{"weight_block_size":[0]}}`,
	} {
		if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
		obs.InvocationID, m.invocation = id, id
		if err := recordIdleCalibration(ctx, registry, svc, instances, snap, live, probe, obs); err != nil {
			t.Fatal(id, err)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(config), 0600); err != nil {
		t.Fatal(err)
	}
	for _, fw := range []string{framework.FrameworkSGLang, framework.FrameworkKTransformers} {
		if err := db.Write(ctx, func(tx *sql.Tx) error {
			_, err := tx.Exec(`UPDATE framework_versions SET framework=?, capabilities_json='{"--max-total-tokens":{},"--context-length":{},"--max-running-requests":{},"--mem-fraction-static":{}}' WHERE id=?`, fw, v.ID)
			return err
		}); err != nil {
			t.Fatal(err)
		}
		obs.Instance.Config.Args = []instance.ArgEntry{{Flag: "--context-length", Value: "4096"}, {Flag: "--max-running-requests", Value: "1"}, {Flag: "--mem-fraction-static", Value: "0.5"}}
		obs.InvocationID, m.invocation = fw, fw
		if err := recordIdleCalibration(ctx, registry, svc, instances, snap, live, probe, obs); err != nil {
			t.Fatal(err)
		}
	}
	obs.Instance.Config.Args = []instance.ArgEntry{{Flag: "--max-total-tokens", Value: "8192"}, {Flag: "--ctx-size", Value: "4096"},
		{Flag: "--context-length", Value: "4096"}, {Flag: "--max-running-requests", Value: "1"}}
	obs.InvocationID, m.invocation = "missing-ratio", "missing-ratio"
	if err := recordIdleCalibration(ctx, registry, svc, instances, snap, live, probe, obs); err != nil {
		t.Fatal(err)
	}
	if err := db.DB().QueryRowContext(ctx, `SELECT count(*) FROM recommendation_calibrations`).Scan(&count); err != nil || count != 5 {
		t.Fatal("不可靠的基线进入校准记录", count, err)
	}
	obs.Instance.Config.Args = append(obs.Instance.Config.Args, instance.ArgEntry{Flag: "--mem-fraction-static", Value: "0.5"})
	obs.InvocationID, m.invocation = "capped", "capped"
	if err := recordIdleCalibration(ctx, registry, svc, instances, snap, live, probe, obs); err != nil {
		t.Fatal(err)
	}
	var key string
	if err := db.DB().QueryRowContext(ctx, `SELECT params_key FROM recommendation_calibrations WHERE invocation_id='capped'`).Scan(&key); err != nil || key != recommend.CalibrationParamsKey(framework.FrameworkKTransformers, obs.Instance.Config.Args, cfg.Env) {
		t.Fatal("已封顶的校准应只计入当前推理框架的资源参数", key, err)
	}
}

func TestIdleCalibrationQueue(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		var wg sync.WaitGroup
		jobs := make(chan context.Context, 18)
		enqueue := queueIdleCalibrations(ctx, &wg, func(job context.Context, obs telemetry.IdleResourceObservation) error {
			jobs <- job
			deadline, ok := job.Deadline()
			if !ok || time.Until(deadline) != 5*time.Second || job.Err() != nil {
				t.Error("校准任务没有独立的 5 秒时限")
			}
			if obs.InvocationID == "slow" {
				<-job.Done()
			}
			return nil
		})
		tick, stop := context.WithCancel(ctx)
		if !enqueue(tick, telemetry.IdleResourceObservation{InvocationID: "slow"}) {
			t.Fatal("空队列拒绝了采样")
		}
		stop()
		synctest.Wait()
		start := time.Now()
		for i := range 17 {
			if enqueue(ctx, telemetry.IdleResourceObservation{InvocationID: "retry"}) != (i < 16) {
				t.Fatal("队列满时应通知采样方重试", i)
			}
		}
		synctest.Wait()
		if time.Since(start) != 0 || len(jobs) != 1 {
			t.Fatal("校准阻塞采样或启动了多个工作协程", len(jobs))
		}
		time.Sleep(5 * time.Second)
		synctest.Wait()
		if !enqueue(ctx, telemetry.IdleResourceObservation{InvocationID: "retry"}) {
			t.Fatal("队列腾出空间后仍无法提交同一批次")
		}
		synctest.Wait()
		cancel()
		wg.Wait()
		if len(jobs) != 18 || (<-jobs).Err() != context.DeadlineExceeded || (<-jobs).Err() != context.Canceled {
			t.Fatal("队列应只保留 16 条待处理采样，上一条超时后继续处理", len(jobs))
		}
	})
}

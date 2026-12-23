package httpapi

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/recommend"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/telemetry"
	"local-llm-monitor/internal/testutil"
	"local-llm-monitor/internal/unitgen"
)

func TestModelDirsAndScanHTTP(t *testing.T) {
	a := testAPI(t)
	call := apiSession(t, a, auth.Remote)
	const path = "/api/models/dirs"
	if got := call("GET", path, nil, 200); !reflect.DeepEqual(got["dirs"], []any{}) {
		t.Fatal(got)
	}
	if got := call("PUT", path, object{"dirs": nil}, 400); got["code"] != "bad_request" {
		t.Fatal(got)
	}
	dir := t.TempDir()
	for _, name := range []string{"main.gguf", "mmproj.gguf"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("data"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	saved := call("PUT", path, object{"dirs": []string{dir, dir}}, 200)
	scan := call("GET", "/api/models/scan", nil, 200)
	for _, result := range []object{saved, call("GET", path, nil, 200), scan} {
		if !reflect.DeepEqual(result["dirs"], []any{dir}) {
			t.Fatal(result)
		}
	}
	models := scan["models"].([]any)
	if len(models) != 2 || scan["truncated"] != false || !reflect.DeepEqual(scan["warnings"], []any{}) {
		t.Fatal(scan)
	}
	for i, name := range []string{"main.gguf", "mmproj.gguf"} {
		m := models[i].(object)
		if m["name"] != name || m["dir"] != dir || m["path"] != filepath.Join(dir, name) || m["format"] != "gguf" || m["role"] != []string{"model", "mmproj"}[i] || m["size_bytes"] != 4.0 || m["shard_count"] != 1.0 {
			t.Fatal(m)
		}
	}
}

func TestModelDirsRevisionConflictHTTP(t *testing.T) {
	a := testAPI(t)
	first, second := apiSession(t, a, auth.Local), apiSession(t, a, auth.Remote)
	const path = "/api/models/dirs"
	base := first("GET", path, nil, 200)["revision"]
	other := second("GET", path, nil, 200)["revision"]
	if base == nil || base == "" || base != other {
		t.Fatal("两个页面应读到同一个模型目录修订号", base, other)
	}
	dir := t.TempDir()
	saved := first("PUT", path, object{"dirs": []string{dir}, "base_revision": base}, 200)
	conflict := second("PUT", path, object{"dirs": []string{}, "base_revision": other}, 409)
	if conflict["code"] != "revision_conflict" || saved["revision"] == base || !reflect.DeepEqual(saved["dirs"], []any{dir}) || !reflect.DeepEqual(second("GET", path, nil, 200), saved) {
		t.Fatal(saved, conflict)
	}
}

func writeTestGGUF(t *testing.T, path string) {
	t.Helper()
	var buf bytes.Buffer
	put := func(v any) {
		if err := binary.Write(&buf, binary.LittleEndian, v); err != nil {
			t.Fatal(err)
		}
	}
	str := func(v string) { put(uint64(len(v))); buf.WriteString(v) }
	buf.WriteString("GGUF")
	put(uint32(3))
	put(uint64(1))
	put(uint64(6))
	str("general.architecture")
	put(uint32(8))
	str("llama")
	for name, value := range map[string]uint32{"block_count": 2, "attention.head_count": 4, "attention.head_count_kv": 2, "embedding_length": 64, "context_length": 32768} {
		str("llama." + name)
		put(uint32(4))
		put(value)
	}
	str("output.weight")
	put(uint32(1))
	put(uint64(8))
	put(uint32(1))
	put(uint64(0))
	buf.Write(make([]byte, (32-buf.Len()%32)%32+16))
	if err := os.WriteFile(path, buf.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
}

func recommendationAPI(t *testing.T) (*Server, framework.FrameworkVersion, string, telemetry.LiveGPUSnapshot) {
	t.Helper()
	a := testAPI(t)
	a.Host = gpuTestProber(t)
	snap, err := a.Host.ProbeAll(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	g := snap.GPUs[0]
	a.ProbeMemory = func() (hostprobe.MemoryInfo, error) { return snap.Memory, nil }
	live := telemetry.LiveGPUSnapshot{UpdatedAt: time.Now().UnixMilli(), Cards: []telemetry.LiveGPUCard{{
		StableID: g.StableID, TotalVRAMBytes: g.TotalVRAMBytes, FreeVRAMBytes: g.FreeVRAMBytes, TelemetrySupported: true, Monitored: false,
	}}}
	a.LiveGPU = &telemetry.LiveGPUStore{}
	a.LiveGPU.Update(live)
	help, err := testutil.LoadFixture("llama-b12977-help.txt")
	if err != nil {
		t.Fatal(err)
	}
	bin := filepath.Join(t.TempDir(), "llama-server")
	if err = os.WriteFile(bin, []byte("#!/bin/sh\ncat <<'EOF'\n"+string(help)+"\nEOF\n"), 0700); err != nil {
		t.Fatal(err)
	}
	v, err := a.Registry.Register(t.Context(), bin, nil)
	if err != nil {
		t.Fatal(err)
	}
	model := filepath.Join(t.TempDir(), "model.gguf")
	writeTestGGUF(t, model)
	return a, v, model, live
}

func TestRecommendationsAndEstimateHTTP(t *testing.T) {
	a, v, dir, live := recommendationAPI(t)
	writeTestGGUF(t, filepath.Join(filepath.Dir(dir), "mmproj.gguf"))
	call := apiSession(t, a, auth.Local)
	card := live.Cards[0]
	call("PUT", "/api/settings/gpus", object{"stable_id": card.StableID, "monitored": false}, 200)
	const path = "/api/recommendations"
	for _, p := range []string{path, path + "/estimate"} {
		if bad := call("POST", p, object{"model_path": dir}, 400); bad["code"] != "bad_request" {
			t.Fatal(bad)
		}
	}
	for _, tc := range []struct{ wsl, stale bool }{{}, {stale: true}, {wsl: true}} {
		if tc.wsl {
			a.Host = gpuTestProberWithVersion(t, "Linux version 6.6-microsoft-standard-WSL2")
			if _, err := a.Host.ProbeAll(t.Context()); err != nil {
				t.Fatal(err)
			}
		}
		live.UpdatedAt = time.Now().UnixMilli()
		if tc.stale {
			live.UpdatedAt -= 7000
		}
		a.LiveGPU.Update(live)
		wantFit := !tc.wsl && !tc.stale
		in := object{"framework_version_id": v.ID, "model_path": filepath.Base(dir), "working_dir": filepath.Dir(dir), "companion_paths": []string{"mmproj.gguf"}}
		got := call("POST", path, in, 200)
		tiers := got["tiers"].([]any)
		if len(tiers) != 3 || got["framework_version_id"] != v.ID || got["model"].(object)["total_weight_bytes"] != 32.0 || got["model"].(object)["companion_bytes"] != 16.0 {
			t.Fatal(got)
		}
		for n, id := range []string{"speed", "long_context", "concurrent"} {
			tier := tiers[n].(object)
			if tier["id"] != id || tier["fit"] != wantFit || !reflect.DeepEqual(tier["selected_gpu_ids"], []any{card.StableID}) {
				t.Fatal(tc, tier)
			}
		}
		in["args"] = []instance.ArgEntry{{Flag: "--ctx-size", Value: "1024"}, {Flag: "--parallel", Value: "1"}}
		in["env"] = []unitgen.EnvPair{{Key: "CUDA_VISIBLE_DEVICES", Value: card.StableID}}
		est := call("POST", path+"/estimate", in, 200)
		if est["fit"] != wantFit || est["usage"].(object)["vram_weights_bytes"] != 32.0 || est["usage"].(object)["vram_kv_bytes"] != float64(1024*256) || est["per_gpu"].([]any)[0].(object)["free_vram_bytes"] != float64(card.FreeVRAMBytes) {
			t.Fatal(tc, est)
		}
		for _, result := range []object{got, est} {
			if result["is_wsl2"] != tc.wsl || result["snapshot_stale"] != tc.stale || result["snapshot_ts"] != float64(live.UpdatedAt) {
				t.Fatal(tc, result)
			}
		}
	}
}

func TestRecommendationCPUInstanceAndMissingMemory(t *testing.T) {
	a, v, model, live := recommendationAPI(t)
	call := apiSession(t, a, auth.Local)
	ctx, now := t.Context(), live.UpdatedAt
	if err := a.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO instances(id,name,deleted_at) VALUES ('cpu','cpu-only',NULL), ('deleted','deleted',1), ('stopped','stopped',NULL), ('cached','cached',NULL), ('missing','missing',NULL), ('loading','loading',NULL), ('failed','failed',NULL);
 UPDATE instances SET display_name='日常聊天' WHERE id='cpu'`)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	addBreakdownSample(t, a, "instance", "cpu", "memory_anon_bytes", now, recommend.GiB)
	addBreakdownSample(t, a, "instance", "deleted", "memory_anon_bytes", now, recommend.GiB)
	for _, id := range []string{"stopped", "missing"} {
		addBreakdownSample(t, a, "instance", id, "memory_anon_bytes", now-2000, 2*recommend.GiB)
	}
	for _, id := range []string{"loading", "failed"} {
		addBreakdownSample(t, a, "instance", id, "memory_anon_bytes", now, 2*recommend.GiB)
	}
	live.Cards[0].ManagedInstances = []telemetry.ManagedGPUInstance{{ID: "failed", State: "failed"}}
	live.Cards[0].Processes = []telemetry.LiveGPUProcess{{InstanceID: "loading", InstanceState: "starting", UsedVRAMBytes: recommend.GiB}}
	a.LiveGPU.Update(live)
	addBreakdownSample(t, a, "instance", "cached", "memory_bytes", now, 8*recommend.GiB)
	if err := a.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO samples_2s(series_id,ts,value,missing) SELECT id,?,42,1 FROM series WHERE object_id='missing'`, now)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	a.ProbeMemory = func() (hostprobe.MemoryInfo, error) {
		return hostprobe.MemoryInfo{TotalBytes: 32 * recommend.GiB, AvailableBytes: 4 * recommend.GiB}, nil
	}
	in := recommendationRequest{FrameworkVersionID: v.ID, ModelPath: model}
	req, err := a.recommendInput(ctx, in, live, false)
	if err != nil || len(req.RunningInstances) != 1 || req.InstanceRAMBytes["loading"] != 2*recommend.GiB || req.InstanceRAMBytes["cpu"] != recommend.GiB || req.MemoryUnavailable {
		t.Fatal(req.RunningInstances, req.InstanceRAMBytes, err)
	}
	live.Cards[0].Processes, live.Cards[0].ManagedInstances = nil, nil
	live.InstanceStates = map[string]string{"cpu": "active", "loading": "starting"}
	a.LiveGPU.Update(live)
	req, err = a.recommendInput(ctx, in, live, false)
	if err != nil || len(req.RunningInstances) != 1 || req.RunningInstances["cpu"].Name != "日常聊天" || req.InstanceRAMBytes["loading"] != 2*recommend.GiB {
		t.Fatal("尚无显卡进程时，加载中的匿名内存只抵扣预留，不参与腾挪", req.RunningInstances, req.InstanceRAMBytes, err)
	}
	body := object{"framework_version_id": v.ID, "model_path": model, "args": []instance.ArgEntry{{Flag: "--ctx-size", Value: "4096"}, {Flag: "--parallel", Value: "1"}}}
	const path = "/api/recommendations/estimate"
	est := call("POST", path, body, 200)
	candidate := est["eviction"].(object)["instances"].([]any)[0].(object)
	if candidate["name"] != "日常聊天" || candidate["reclaim_ram_bytes"] != float64(recommend.GiB) || candidate["reclaim_vram_bytes"] != 0.0 {
		t.Fatal(est)
	}
	a.ProbeMemory = func() (hostprobe.MemoryInfo, error) { return hostprobe.MemoryInfo{}, errors.New("meminfo unavailable") }
	req, err = a.recommendInput(ctx, in, live, false)
	if err != nil || !req.MemoryUnavailable || req.Host.Memory.AvailableBytes != 0 || req.Host.Memory.TotalBytes == 0 || a.Host.Snapshot().Memory.AvailableBytes == 0 {
		t.Fatal(req.Host.Memory, req.MemoryUnavailable, err)
	}
	est = call("POST", path, body, 200)
	if est["fit"] != false || est["confidence"] != "low" || est["eviction"] != nil || !strings.Contains(fmt.Sprint(est["warnings"]), "无法实时读取本机可用内存") {
		t.Fatal(est)
	}
}

func TestRecommendationEvictionRAMAndBreakdown(t *testing.T) {
	a, v, dir, live := recommendationAPI(t)
	call := apiSession(t, a, auth.Local)
	if err := a.Store.Write(t.Context(), func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO framework_versions(id, framework) VALUES('python','vllm');
 INSERT INTO instances(id, framework_version_id, model_path, args_json) VALUES('active','python',?,'[{"flag":"--max-model-len","value":"512"},{"flag":"--max-num-seqs","value":"2"}]')`, dir)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	live.Cards[0].Monitored = true
	live.Cards[0].FreeVRAMBytes = 512 * recommend.MiB
	live.Cards[0].Processes = []telemetry.LiveGPUProcess{{InstanceID: "active", InstanceState: "running", UsedVRAMBytes: 4 * recommend.GiB}}
	a.LiveGPU.Update(live)
	now := live.UpdatedAt
	addBreakdownSample(t, a, "instance", "active", "memory_anon_bytes", now-7000, 123)
	in := object{"framework_version_id": v.ID, "model_path": dir}
	check := func(want float64) {
		t.Helper()
		tier := call("POST", "/api/recommendations", in, 200)["tiers"].([]any)[0].(object)
		if tier["fit"] != false || tier["eviction"].(object)["reclaim_ram_bytes"] != want {
			t.Fatal(tier)
		}
	}
	check(0)
	addBreakdownSample(t, a, "instance", "active", "memory_bytes", now-2000, 456)
	addBreakdownSample(t, a, "instance", "active", "memory_bytes", now, 1000000)
	addBreakdownSample(t, a, "instance", "active", "vram_bytes", now, 1000000)
	check(0)
	addBreakdownSample(t, a, "instance", "active", "memory_anon_bytes", now-2000, 456)
	addBreakdownSample(t, a, "instance", "active", "memory_anon_bytes", now, 123456)
	check(123456)
	item := call("GET", "/api/telemetry/breakdown", nil, 200)["Instances"].([]any)[0].(object)
	gpu := item["VRAM"].(object)
	if gpu["Weights"].(object)["Bytes"] != 16.0 || gpu["KV"].(object)["Bytes"] != float64(512*2*256) {
		t.Fatal("vLLM 应按每个并发请求分配 KV 缓存", item)
	}
	live.InstanceKVCacheTokens = map[string]int{"active": 2048}
	a.LiveGPU.Update(live)
	item = call("GET", "/api/telemetry/breakdown", nil, 200)["Instances"].([]any)[0].(object)
	gpu = item["VRAM"].(object)
	if kv := float64(2048 * 256); gpu["Weights"].(object)["Bytes"] != 16.0 || gpu["KV"].(object)["Bytes"] != kv || gpu["OtherOverheadBytes"] != 1000000-16-kv {
		t.Fatal("vLLM 报告了缓存池容量时应按它计算", item)
	}
}

type oomAPIManager struct {
	launchAPIManager
	invocation string
}

func (m *oomAPIManager) GetUnitProperties(ctx context.Context, unit string) (systemd.UnitProperties, error) {
	p, err := m.launchAPIManager.GetUnitProperties(ctx, unit)
	if m.invocation != "" {
		p.ActiveState, p.InvocationID, p.ControlGroup = "failed", m.invocation, "/worker"
	}
	return p, err
}

func (m *oomAPIManager) StartUnit(context.Context, string, time.Duration) error {
	m.invocation = "launch-1"
	return errors.New("启动作业失败")
}

func TestLaunchResourceChangeAndOOMHTTP(t *testing.T) {
	a, v, dir, live := recommendationAPI(t)
	call := apiSession(t, a, auth.Local)
	cfg := instance.InstanceConfig{Name: "worker", ModelPath: filepath.Base(dir), WorkingDir: filepath.Dir(dir), FrameworkVersionID: v.ID,
		ListenHost: "127.0.0.1", ListenPort: 8123, Args: []instance.ArgEntry{{Flag: "--ctx-size", Value: "4096"}, {Flag: "--parallel", Value: "1"}, {Flag: "--n-gpu-layers", Value: "999"}, {Flag: "--metrics"}}}
	plan, err := a.Instances.LaunchPlan(cfg, v)
	if err != nil {
		t.Fatal(err)
	}
	m := &oomAPIManager{launchAPIManager: launchAPIManager{argv: append([]string{plan.BinaryPath}, plan.Args...)}}
	a.Instances = instance.NewService(instance.Deps{
		Store: a.Store, Registry: a.Registry, Manager: m, UnitDir: t.TempDir(), ToolBinaryPath: "/bin/tool",
		TailInvocationLogs: func(_ context.Context, _, id string) (string, error) {
			if id == "launch-1" {
				return "CUDA out of memory Bearer synthetic-value", nil
			}
			return "模型权重不可读", nil
		},
	})
	const path = "/api/instances"
	body := object{"config": cfg, "expected_snapshot_ts": live.UpdatedAt}
	for _, previous := range []uint64{2 * recommend.GiB, 10 * recommend.GiB} {
		gap := max(256*recommend.MiB, previous/20) + 1
		live.Cards[0].FreeVRAMBytes = previous - gap
		a.LiveGPU.Update(live)
		body["expected_free_vram_bytes"] = previous
		got := call("POST", path, body, 409)
		detail := got["resource_change"].(object)
		if got["code"] != "resource_changed" || got["error"] != "本机可用显存已发生明显变化，请核对最新估算后再确认开启生产" ||
			detail["previous_free_vram_bytes"] != float64(previous) || detail["current_free_vram_bytes"] != float64(previous-gap) || detail["delta_bytes"] != -float64(gap) ||
			detail["estimate"].(object)["usage"].(object)["vram_kv_bytes"] != float64(4096*256) {
			t.Fatal(got)
		}
	}
	if list := call("GET", path, nil, 200)["instances"].([]any); len(list) != 0 || m.invocation != "" {
		t.Fatal("确认资源变化前已经创建或启动了生产实例", list)
	}
	body["ignore_resource_warning"] = true
	live.Cards[0].FreeVRAMBytes = 512 * recommend.MiB
	live.Cards[0].Processes = []telemetry.LiveGPUProcess{{InstanceID: "other", InstanceState: "running", UsedVRAMBytes: 4 * recommend.GiB}}
	a.LiveGPU.Update(live)
	created := call("POST", path, body, 200)
	endpoint := path + "/" + created["instance"].(object)["ID"].(string)
	diag := call("GET", endpoint+"/oom-diagnosis", nil, 200)
	if diag["kind"] != "vram_oom" || diag["invocation_id"] != "launch-1" || diag["evidence"] != "CUDA out of memory" {
		t.Fatal(diag)
	}
	changes := diag["suggested_changes"].([]any)
	layers := changes[0].(object)
	if layers["flag"] != "--n-gpu-layers" || layers["new_value"] != "1" || diag["eviction"].(object)["instances"].([]any)[0].(object)["instance_id"] != "other" {
		t.Fatal(diag)
	}
	change := changes[1].(object)
	if change["flag"] != "--ctx-size" || change["action"] != "set" || change["old_value"] != "4096" || change["new_value"] != "2048" {
		t.Fatal(diag)
	}
	for _, info := range []object{created, call("GET", endpoint, nil, 200), call("GET", path, nil, 200)["instances"].([]any)[0].(object)} {
		st := info["status"].(object)
		if st["State"] != "failed" || !reflect.DeepEqual(st["OOMDiagnosis"], diag) || strings.Contains(fmt.Sprint(info), "synthetic-value") {
			t.Fatal(info)
		}
	}
	live.UpdatedAt -= 7000
	a.LiveGPU.Update(live)
	stale := call("GET", endpoint+"/oom-diagnosis", nil, 200)
	if stale["evidence"] != diag["evidence"] || stale["eviction"] != nil || !reflect.DeepEqual(stale["suggested_changes"], changes) {
		t.Fatal(stale)
	}
	m.invocation = "launch-2"
	none := call("GET", endpoint+"/oom-diagnosis", nil, 200)
	if none["kind"] != "none" || !reflect.DeepEqual(none["suggested_changes"], []any{}) {
		t.Fatal(none)
	}
}

func TestOOMRequiresInvocationEvidence(t *testing.T) {
	a, v, model, _ := recommendationAPI(t)
	i := instance.Instance{UnitName: "llm-test.service", Config: instance.InstanceConfig{FrameworkVersionID: v.ID, ModelPath: model}}
	var calls int
	a.Instances = instance.NewService(instance.Deps{TailInvocationLogs: func(_ context.Context, unit, id string) (string, error) {
		calls++
		if unit != i.UnitName || id != "current" {
			return "CUDA out of memory", errors.New("no journal")
		}
		return "mlock failed", nil
	}})
	st := instance.RuntimeStatus{State: "failed", TailLogs: "CUDA out of memory", Reason: "启动失败"}
	check := func(want recommend.OOMKind, reads int) {
		t.Helper()
		if d := a.diagnoseInstanceOOM(t.Context(), i, st); d.Kind != want || calls != reads {
			t.Fatal(d, calls)
		}
	}
	check(recommend.OOMNone, 0)
	st.InvocationID = "missing"
	check(recommend.OOMNone, 1)
	st.InvocationID = "current"
	check(recommend.OOMMlockFailed, 2)
	st.TailLogsFromInvocation = true
	check(recommend.OOMVRAM, 2)
	st.TailLogsFromInvocation, st.InvocationID = false, ""
	st.OOMKillDelta = 1
	check(recommend.OOMRAM, 2)
	st.OOMKillDelta, st.Reason = 0, "CUDA out of memory"
	i.Config.ModelPath = model + ".missing"
	check(recommend.OOMVRAM, 2)
}

func TestOOMKeepsFailedInvocationAndRevision(t *testing.T) {
	a, v, model, live := recommendationAPI(t)
	a.Instances = instance.NewService(instance.Deps{TailInvocationLogs: func(_ context.Context, _, id string) (string, error) {
		t.Errorf("待核对的失败批次不应补读日志：%q", id)
		return "CUDA out of memory", nil
	}})
	failed := instance.InstanceConfig{FrameworkVersionID: v.ID, ModelPath: model, Args: []instance.ArgEntry{
		{Flag: "--ctx-size", Value: "4096"}, {Flag: "--parallel", Value: "1"}, {Flag: "--n-gpu-layers", Value: "999"},
	}}
	i := instance.Instance{CurrentRevisionID: "R2", Config: instance.InstanceConfig{ModelPath: model + ".missing", Args: []instance.ArgEntry{{Flag: "--ctx-size", Value: "8192"}}}}
	st := instance.RuntimeStatus{State: "failed", NeedsReview: true, FailedInvocationID: "A", FailedRevisionID: "R1", FailedConfig: &failed, TailLogs: "CUDA out of memory"}
	st.InvocationID = "B"
	if d := a.diagnoseInstanceOOM(t.Context(), i, st); d.Kind != recommend.OOMNone || d.InvocationID != "A" {
		t.Fatal("不能用外部新进程的日志诊断上次失败", d)
	}
	live.Cards[0].FreeVRAMBytes = 512 * recommend.MiB
	live.Cards[0].Processes = []telemetry.LiveGPUProcess{{InstanceID: "other", InstanceState: "running", UsedVRAMBytes: 4 * recommend.GiB}}
	a.LiveGPU.Update(live)
	st.TailLogsFromInvocation = true
	d := a.diagnoseInstanceOOM(t.Context(), i, st)
	if d.Kind != recommend.OOMVRAM || d.InvocationID != "A" || !strings.Contains(d.Summary, "以下诊断基于上一失败修订，当前草稿配置已变更，请核对差异后再决定是否回填") || d.Eviction == nil || len(d.SuggestedChanges) < 2 || d.SuggestedChanges[0].NewValue != "1" || d.SuggestedChanges[1].OldValue != "4096" {
		t.Fatal("失败诊断应使用 R1 的框架版本、模型层数和参数", d)
	}
}

func TestLaunchRejectsStaleAndEmptySnapshotsHTTP(t *testing.T) {
	a, v, model, live := recommendationAPI(t)
	call := apiSession(t, a, auth.Local)
	cfg := instance.InstanceConfig{FrameworkVersionID: v.ID, ModelPath: model}
	for _, snapshot := range []telemetry.LiveGPUSnapshot{
		{UpdatedAt: live.UpdatedAt - 7000, Cards: live.Cards},
		{UpdatedAt: live.UpdatedAt},
		{Cards: live.Cards},
		{},
	} {
		a.LiveGPU.Update(snapshot)
		body := object{"config": cfg, "expected_snapshot_ts": live.UpdatedAt}
		if snapshot.UpdatedAt < live.UpdatedAt && len(snapshot.Cards) > 0 {
			body["expected_free_vram_bytes"] = live.Cards[0].FreeVRAMBytes
		}
		for _, in := range []object{body, {"config": cfg}} {
			got := call("POST", "/api/instances", in, 409)
			detail := got["resource_change"].(object)
			if got["code"] != "resource_changed" || got["error"] != "本机显卡快照已过期或暂不可用，请重新计算后再确认开启生产" || detail["snapshot_stale"] != true || detail["estimate"].(object)["snapshot_stale"] != true {
				t.Fatal(got)
			}
		}
	}
	if len(a.pendingLaunches) != 0 || len(call("GET", "/api/instances", nil, 200)["instances"].([]any)) != 0 {
		t.Fatal("没有新鲜快照时不应登记预留或创建生产实例")
	}
}

func TestLaunchRejectsUnreadableModelWithoutBaselineHTTP(t *testing.T) {
	a, v, model, _ := recommendationAPI(t)
	call := apiSession(t, a, auth.Local)
	cfg := instance.InstanceConfig{FrameworkVersionID: v.ID, ModelPath: model + ".missing.gguf"}
	got := call("POST", "/api/instances", object{"config": cfg}, 409)
	if got["code"] != "resource_changed" || !strings.HasPrefix(got["error"].(string), "无法解析模型权重或完成资源复检，请核对后再确认开启生产：") || len(a.pendingLaunches) != 0 {
		t.Fatal(got)
	}
}

func TestLaunchPerGPURecheckHTTP(t *testing.T) {
	a, v, model, live := recommendationAPI(t)
	call := apiSession(t, a, auth.Local)
	first := &live.Cards[0]
	first.FreeVRAMBytes = 5 * recommend.GiB
	other := *first
	other.StableID, other.Index, other.FreeVRAMBytes = "GPU-other", 1, 7*recommend.GiB
	live.Cards = append(live.Cards, other)
	a.LiveGPU.Update(live)
	cfg := instance.InstanceConfig{FrameworkVersionID: v.ID, ModelPath: model, Args: []instance.ArgEntry{{Flag: "--ctx-size", Value: "4096"}, {Flag: "--parallel", Value: "1"}}}
	expected := map[string]uint64{first.StableID: 6 * recommend.GiB, other.StableID: 6 * recommend.GiB}
	body := object{"config": cfg, "expected_per_gpu_free": expected, "expected_free_vram_bytes": 12 * recommend.GiB}
	got := call("POST", "/api/instances", body, 409)
	detail := got["resource_change"].(object)
	changes := detail["per_gpu_changes"].([]any)
	if got["code"] != "resource_changed" || detail["delta_bytes"] != 0.0 || detail["estimate"] == nil || len(changes) != 2 {
		t.Fatal(got)
	}
	for n, c := range live.Cards {
		change := changes[n].(object)
		if change["stable_id"] != c.StableID || change["previous_free_vram_bytes"] != float64(expected[c.StableID]) || change["current_free_vram_bytes"] != float64(c.FreeVRAMBytes) || change["delta_bytes"] != float64(c.FreeVRAMBytes)-float64(expected[c.StableID]) {
			t.Fatal(change)
		}
	}
	cfg.Env = []unitgen.EnvPair{{Key: "CUDA_VISIBLE_DEVICES", Value: first.StableID}}
	expected[first.StableID] = first.FreeVRAMBytes
	_, release, err := a.checkAndReserveLaunchResources(t.Context(), createInstanceRequest{Config: &cfg, ExpectedPerGPUFree: expected})
	if err != nil || len(a.pendingLaunches) != 1 || len(a.pendingLaunches[0].perGPU) != 1 || a.pendingLaunches[0].perGPU[first.StableID] == 0 {
		t.Fatal("未选显卡的变化不应阻止开启生产或占用预留", err, a.pendingLaunches)
	}
	release()
	delete(body, "expected_free_vram_bytes")
	body["config"] = cfg
	live.Cards[0].TelemetrySupported = false
	for _, cards := range [][]telemetry.LiveGPUCard{live.Cards, {other}} {
		a.LiveGPU.Update(telemetry.LiveGPUSnapshot{UpdatedAt: live.UpdatedAt, Cards: cards})
		got = call("POST", "/api/instances", body, 409)
		changes = got["resource_change"].(object)["per_gpu_changes"].([]any)
		if len(changes) != 1 || changes[0].(object)["stable_id"] != first.StableID || changes[0].(object)["current_free_vram_bytes"] != 0.0 {
			t.Fatal("缺卡或无效读数没有按所选显卡拦截", got)
		}
	}
}

type waitingLaunchManager struct {
	launchAPIManager
	started chan struct{}
}

func (m waitingLaunchManager) StartUnit(ctx context.Context, _ string, _ time.Duration) error {
	close(m.started)
	<-ctx.Done()
	return ctx.Err()
}

func TestConcurrentLaunchReservationHTTP(t *testing.T) {
	a, v, model, live := recommendationAPI(t)
	cfg := instance.InstanceConfig{Name: "first", FrameworkVersionID: v.ID, ModelPath: model, WorkingDir: filepath.Dir(model), ListenHost: "127.0.0.1", ListenPort: 8123,
		Args: []instance.ArgEntry{{Flag: "--ctx-size", Value: "4096"}, {Flag: "--parallel", Value: "1"}, {Flag: "--metrics"}}}
	plan, err := a.Instances.LaunchPlan(cfg, v)
	if err != nil {
		t.Fatal(err)
	}
	m := waitingLaunchManager{launchAPIManager{argv: append([]string{plan.BinaryPath}, plan.Args...)}, make(chan struct{})}
	a.Instances = instance.NewService(instance.Deps{Store: a.Store, Registry: a.Registry, Manager: m, UnitDir: t.TempDir(), ToolBinaryPath: "/bin/tool"})
	call := apiSession(t, a, auth.Local)
	live.Cards[0].FreeVRAMBytes = 1800 * recommend.MiB
	a.LiveGPU.Update(live)
	card := live.Cards[0]
	body := object{"config": cfg}
	data, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	session, bearer, err := a.Auth.ExchangeLoginCode(a.Auth.IssueLoginCode())
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	const path = "/api/instances"
	r := httptest.NewRequestWithContext(ctx, "POST", "http://"+localAddr+path, bytes.NewReader(data))
	r.Header.Set("Authorization", "Bearer "+bearer)
	r.Header.Set("Origin", "http://"+localAddr)
	r.Header.Set("X-CSRF-Token", a.Auth.IssueCSRF(session.ID))
	w := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		defer close(done)
		a.Handler(auth.Local, RemoteConfig{Listen: localAddr}).ServeHTTP(w, r)
	}()
	select {
	case <-m.started:
	case <-done:
		t.Fatal("第一条请求没有进入启动阶段", w.Body.String())
	case <-time.After(5 * time.Second):
		t.Fatal("等待启动超时")
	}
	a.launchCheckMu.Lock()
	a.pendingLaunches[0].maxWaitUntil = time.Now().Add(-2 * time.Minute)
	a.launchCheckMu.Unlock()
	cfg.Name, cfg.ListenPort = "second", 8124
	body["config"] = cfg
	live.UpdatedAt++
	a.LiveGPU.Update(live)
	got := call("POST", path, body, 409)
	detail := got["resource_change"].(object)
	if got["code"] != "resource_changed" || detail["current_free_vram_bytes"].(float64) >= float64(card.FreeVRAMBytes) || len(detail["per_gpu_changes"].([]any)) != 1 {
		t.Fatal(got)
	}
	select {
	case <-done:
		t.Fatal("第二条请求等待了第一条请求的模型加载")
	default:
	}
	cancel()
	<-done
	created := expect(t, w, 200)
	if created["status"].(object)["State"] != "starting" || len(a.pendingLaunches) != 1 {
		t.Fatal(created, a.pendingLaunches)
	}
	id := created["instance"].(object)["ID"].(string)
	if p := a.pendingLaunches[0]; p.submitting || p.instanceID != id || !a.Instances.HasActiveLaunch(id) {
		t.Fatal("提交超时后仍应绑定到活跃启动", p)
	}
	a.pendingLaunches[0].maxWaitUntil = time.Now().Add(-2 * time.Minute)
	const reserved = 513*recommend.MiB + 16
	for _, observed := range []uint64{0, 256 * recommend.MiB} {
		live.UpdatedAt++
		live.Cards[0].Processes = []telemetry.LiveGPUProcess{{InstanceID: id, InstanceState: "starting", UsedVRAMBytes: observed}, {UsedVRAMBytes: 64 * recommend.MiB}}
		live.Cards[0].FreeVRAMBytes = card.FreeVRAMBytes - observed
		a.LiveGPU.Update(live)
		got := call("POST", path, body, 409)
		if got["resource_change"].(object)["current_free_vram_bytes"] != float64(card.FreeVRAMBytes-reserved) {
			t.Fatal("加载期间只应扣减尚未实测的预留", observed, got)
		}
	}
	if err := a.Instances.Stop(t.Context(), id); err != nil {
		t.Fatal(err)
	}
	if len(call("GET", path, nil, 200)["instances"].([]any)) != 1 {
		t.Fatal("重复使用空闲显存创建了第二个生产实例")
	}
	live.Cards[0] = card
	a.LiveGPU.Update(live)
	_, release, err := a.checkAndReserveLaunchResources(t.Context(), createInstanceRequest{Config: &cfg, ExpectedFreeVRAMBytes: &card.FreeVRAMBytes})
	if err != nil || len(a.pendingLaunches) != 1 {
		t.Fatal("停止加载后应立即清除预留", err, a.pendingLaunches)
	}
	release()
}

func TestLaunchFitAndReservationExpiry(t *testing.T) {
	a, v, model, live := recommendationAPI(t)
	call := apiSession(t, a, auth.Local)
	cfg := instance.InstanceConfig{Name: "test", FrameworkVersionID: v.ID, ModelPath: model, WorkingDir: filepath.Dir(model), ListenHost: "127.0.0.1", ListenPort: 8123,
		Args: []instance.ArgEntry{{Flag: "--ctx-size", Value: "4096"}, {Flag: "--parallel", Value: "1"}, {Flag: "--metrics"}}}
	live.Cards[0].FreeVRAMBytes = 1600 * recommend.MiB
	a.LiveGPU.Update(live)
	card := live.Cards[0]
	p := &pendingLaunch{snapshotTS: live.UpdatedAt, maxWaitUntil: time.Now().Add(time.Minute), perGPU: map[string]uint64{card.StableID: 128 * recommend.MiB}}
	a.pendingLaunches = []*pendingLaunch{p}
	body := object{"config": cfg, "expected_per_gpu_free": map[string]uint64{card.StableID: card.FreeVRAMBytes}}
	const path = "/api/instances"
	got := call("POST", path, body, 409)
	detail := got["resource_change"].(object)
	if detail["estimate"].(object)["fit"] != false || detail["delta_bytes"] != -float64(128*recommend.MiB) || len(detail["per_gpu_changes"].([]any)) != 1 {
		t.Fatal("变化未超过阈值，但扣减预留后草稿已放不下", got)
	}
	p.maxWaitUntil = time.Now().Add(-time.Second)
	plan, err := a.Instances.LaunchPlan(cfg, v)
	if err != nil {
		t.Fatal(err)
	}
	a.Instances = instance.NewService(instance.Deps{Store: a.Store, Registry: a.Registry, Manager: launchAPIManager{argv: append([]string{plan.BinaryPath}, plan.Args...)}, UnitDir: t.TempDir(), ToolBinaryPath: "/bin/tool"})
	if got := call("POST", path, body, 200); got["status"].(object)["State"] != "failed" || len(a.pendingLaunches) != 0 {
		t.Fatal("过期预留和立即失败的预留都应释放", got, a.pendingLaunches)
	}
	if got := call("POST", path, body, 409); got["code"] != "conflict" || len(a.pendingLaunches) != 0 {
		t.Fatal("创建失败后应释放预留", got, a.pendingLaunches)
	}
}

func TestLaunchChecksClientSnapshotOrderAndFitHTTP(t *testing.T) {
	a, v, model, live := recommendationAPI(t)
	call := apiSession(t, a, auth.Local)
	cfg := instance.InstanceConfig{FrameworkVersionID: v.ID, ModelPath: model, Args: []instance.ArgEntry{{Flag: "--ctx-size", Value: "4096"}, {Flag: "--parallel", Value: "1"}}}
	check := func(body object) object {
		t.Helper()
		body["config"] = cfg
		got := call("POST", "/api/instances", body, 409)
		if got["code"] != "resource_changed" || len(a.pendingLaunches) != 0 {
			t.Fatal(got)
		}
		return got["resource_change"].(object)
	}
	if got := check(object{"expected_snapshot_ts": live.UpdatedAt - 7000}); got["snapshot_stale"] != true || got["estimate"].(object)["fit"] != true {
		t.Fatal("客户端基准已过期，但当前快照可用", got)
	}
	first := live.Cards[0]
	other := first
	other.StableID, first.Index = "GPU-other", 1
	live.Cards = []telemetry.LiveGPUCard{first, other}
	a.LiveGPU.Update(live)
	got := check(object{"expected_selected_gpu_ids": []string{first.StableID, other.StableID}})
	est := got["estimate"].(object)
	if est["fit"] != true || !reflect.DeepEqual(est["selected_gpu_ids"], []any{other.StableID, first.StableID}) {
		t.Fatal("空闲显存不变也要核对显卡顺序", got)
	}
	live.Cards[0].FreeVRAMBytes = 1500 * recommend.MiB
	a.LiveGPU.Update(live)
	for _, body := range []object{{}, {"expected_per_gpu_free": map[string]uint64{first.StableID: 1550 * recommend.MiB, other.StableID: other.FreeVRAMBytes}}} {
		if got := check(body); got["estimate"].(object)["fit"] != false {
			t.Fatal("显存不足时，无基准或差值未超阈值都要确认", got)
		}
	}
	live.UpdatedAt -= 7000
	a.LiveGPU.Update(live)
	if got := check(object{}); got["snapshot_stale"] != true {
		t.Fatal(got)
	}
}

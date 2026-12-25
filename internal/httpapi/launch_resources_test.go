package httpapi

import (
	"context"
	"database/sql"
	"encoding/binary"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/recommend"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/telemetry"
	"local-llm-monitor/internal/unitgen"
)

type runningLaunchManager struct {
	launchAPIManager
	running bool
}

func (m *runningLaunchManager) StartUnit(context.Context, string, time.Duration) error {
	m.running = true
	return nil
}

func (m *runningLaunchManager) StopUnit(context.Context, string, time.Duration) error {
	m.running = false
	return nil
}

func (m *runningLaunchManager) GetUnitProperties(ctx context.Context, name string) (systemd.UnitProperties, error) {
	p, err := m.launchAPIManager.GetUnitProperties(ctx, name)
	if m.running {
		p.ActiveState, p.InvocationID, p.MainPID = "active", "first-run", 1234
	}
	return p, err
}

func createLaunchInstance(t *testing.T, a *Server, v framework.FrameworkVersion, cfg instance.InstanceConfig) (instance.Instance, *runningLaunchManager) {
	t.Helper()
	plan, err := a.Instances.LaunchPlan(cfg, v)
	if err != nil {
		t.Fatal(err)
	}
	m := &runningLaunchManager{launchAPIManager: launchAPIManager{argv: append([]string{plan.BinaryPath}, plan.Args...)}}
	a.Instances = instance.NewService(instance.Deps{Store: a.Store, Registry: a.Registry, Manager: m, UnitDir: t.TempDir(), ToolBinaryPath: "/bin/tool",
		TailLogs:           func(context.Context, string) (string, error) { return "", nil },
		TailInvocationLogs: func(context.Context, string, string) (string, error) { return "", nil },
		ReadCmdline:        func(uint32) ([]string, error) { return m.argv, nil },
		HTTPClient:         &http.Client{Transport: apiReleaseTransport(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(200) })},
	})
	i, err := a.Instances.Create(t.Context(), cfg, "首次保存")
	if err != nil {
		t.Fatal(err)
	}
	return i, m
}

func TestLaunchReestimatesOnRevisionConflict(t *testing.T) {
	for _, changes := range []int{1, 2} {
		t.Run(fmt.Sprintf("changes=%d", changes), func(t *testing.T) {
			a, v, model, live := recommendationAPI(t)
			cfg := instance.InstanceConfig{Name: "first", FrameworkVersionID: v.ID, ModelPath: model, WorkingDir: filepath.Dir(model), ListenHost: "127.0.0.1", ListenPort: 8123,
				Args: []instance.ArgEntry{{Flag: "--ctx-size", Value: "4096"}, {Flag: "--parallel", Value: "1"}, {Flag: "--metrics"}}}
			i, m := createLaunchInstance(t, a, v, cfg)
			attempts := 0
			op := func(ctx context.Context, id, revision string) (instance.RuntimeStatus, error) {
				attempts++
				if len(a.pendingLaunches) != 1 || revision != i.CurrentRevisionID || attempts > 2 {
					t.Fatal("每次启动只能保留当前修订的预留", attempts, revision, a.pendingLaunches)
				}
				if attempts <= changes {
					// 资源估算已完成，另一方在启动取得实例锁前保存新修订。
					cfg.Args[0].Value = fmt.Sprint(4096 << attempts)
					plan, err := a.Instances.LaunchPlan(cfg, v)
					if err != nil {
						t.Fatal(err)
					}
					m.argv = append([]string{plan.BinaryPath}, plan.Args...)
					i, err = a.Instances.SaveConfig(ctx, id, cfg, instance.SaveOptions{BaseRevisionID: revision})
					if err != nil {
						t.Fatal(err)
					}
				}
				return a.Instances.StartWithRevision(ctx, id, revision)
			}
			st, err := a.launchWithReservation(t.Context(), i.ID, false, op)
			if attempts != 2 {
				t.Fatal("修订冲突应只重试一次", attempts, err)
			}
			if changes == 2 {
				if !errors.Is(err, instance.ErrRevisionConflict) || len(a.pendingLaunches) != 0 || m.running {
					t.Fatal("再次冲突应释放预留并返回冲突", st, err, a.pendingLaunches)
				}
			} else if err != nil || st.State != "running" || len(a.pendingLaunches) != 1 || a.pendingLaunches[0].perGPU[live.Cards[0].StableID] != 514*recommend.MiB+16 {
				t.Fatal("应按新修订的 8192 上下文预留并启动", st, err, a.pendingLaunches)
			}
		})
	}
}

func markLaunchProbeFailed(t *testing.T, a *Server, versionID string) {
	t.Helper()
	if err := a.Store.Write(t.Context(), func(tx *sql.Tx) error {
		_, err := tx.Exec(`UPDATE framework_versions SET probe_status='failed' WHERE id=?`, versionID)
		return err
	}); err != nil {
		t.Fatal(err)
	}
}

func TestStartRefreshesFailedFrameworkHTTP(t *testing.T) {
	a, v, model, _ := recommendationAPI(t)
	cfg := instance.InstanceConfig{Name: "first", FrameworkVersionID: v.ID, ModelPath: model, WorkingDir: filepath.Dir(model), ListenHost: "127.0.0.1", ListenPort: 8123,
		Args: []instance.ArgEntry{{Flag: "--metrics"}}}
	i, _ := createLaunchInstance(t, a, v, cfg)
	markLaunchProbeFailed(t, a, v.ID)
	call := apiSession(t, a, auth.Local)
	path := "/api/instances/" + i.ID + "/start"
	a.pendingLaunches = []*pendingLaunch{{instanceID: i.ID, submitting: true}}
	if got := call("POST", path, nil, 409); got["code"] != "conflict" {
		t.Fatal(got)
	}
	a.pendingLaunches = nil
	got := call("POST", path, nil, 200)
	updated, err := a.Registry.Get(t.Context(), v.ID)
	if err != nil || updated.ProbeStatus != "ready" || got["State"] != "running" || len(a.pendingLaunches) != 1 || !a.pendingLaunches[0].unverified {
		t.Fatal("已有生产实例应保留未核实预留，并在启动预检时重新探测框架版本", got, updated.ProbeStatus, err, a.pendingLaunches)
	}
}

func TestRunningLaunchWaitsForPostStartSnapshotHTTP(t *testing.T) {
	a, v, model, live := recommendationAPI(t)
	cfg := instance.InstanceConfig{Name: "first", FrameworkVersionID: v.ID, ModelPath: model, WorkingDir: filepath.Dir(model), ListenHost: "127.0.0.1", ListenPort: 8123,
		RestartPolicy: instance.RestartPolicy{TimeoutStopSec: 600},
		Args:          []instance.ArgEntry{{Flag: "--ctx-size", Value: "4096"}, {Flag: "--parallel", Value: "1"}, {Flag: "--metrics"}}}
	plan, err := a.Instances.LaunchPlan(cfg, v)
	if err != nil {
		t.Fatal(err)
	}
	m := &runningLaunchManager{launchAPIManager: launchAPIManager{argv: append([]string{plan.BinaryPath}, plan.Args...)}}
	live.UpdatedAt -= 1000
	live.Cards[0].FreeVRAMBytes = 1800 * recommend.MiB
	a.LiveGPU.Update(live)
	a.Instances = instance.NewService(instance.Deps{Store: a.Store, Registry: a.Registry, Manager: m, UnitDir: t.TempDir(), ToolBinaryPath: "/bin/tool",
		TailLogs:           func(context.Context, string) (string, error) { return "", nil },
		TailInvocationLogs: func(context.Context, string, string) (string, error) { return "", nil },
		ReadCmdline:        func(uint32) ([]string, error) { return m.argv, nil },
		HTTPClient: &http.Client{Transport: apiReleaseTransport(func(w http.ResponseWriter, r *http.Request) {
			live.UpdatedAt++ // 健康检查完成前已有一帧新快照。
			a.LiveGPU.Update(live)
			w.WriteHeader(200)
		})},
	})
	call := apiSession(t, a, auth.Local)
	first := call("POST", "/api/instances", object{"config": cfg}, 200)
	if first["status"].(object)["State"] != "running" || len(a.pendingLaunches) != 1 {
		t.Fatal(first)
	}
	// 就绪前开始采集的下一帧，直到健康检查完成才发布。
	live.UpdatedAt++
	a.LiveGPU.Update(live)
	cfg.Name, cfg.ListenPort = "second", 8124
	if got := call("POST", "/api/instances", object{"config": cfg}, 409); got["code"] != "resource_changed" {
		t.Fatal("迟到的旧快照不能释放预留", got)
	}
	live.UpdatedAt = time.Now().UnixMilli() + 1
	a.LiveGPU.Update(live)
	_, release, err := a.checkAndReserveLaunchResources(t.Context(), createInstanceRequest{Config: &cfg})
	if err != nil || len(a.pendingLaunches) != 1 {
		t.Fatal("完成后采到新快照仍未释放旧预留", err)
	}
	release()
	id := first["instance"].(object)["ID"].(string)
	var previous *pendingLaunch
	for _, op := range []string{"start", "restart", "start"} {
		if op == "restart" {
			a.LiveGPU.Update(telemetry.LiveGPUSnapshot{})
		}
		before := time.Now()
		st := call("POST", "/api/instances/"+id+"/"+op, nil, 200)
		if st["State"] != "running" || len(a.pendingLaunches) != 1 || a.pendingLaunches[0] == previous || a.pendingLaunches[0].instanceID != id || a.pendingLaunches[0].doneAt == 0 {
			t.Fatal("同一生产实例只能保留最近一次启动的预留", op, st, a.pendingLaunches)
		}
		previous = a.pendingLaunches[0]
		if op == "restart" && previous.maxWaitUntil.Before(before.Add(15*time.Minute)) {
			t.Fatal("重启预留应覆盖 10 分钟停止、3 分钟健康检查和 2 分钟余量", previous.maxWaitUntil)
		}
	}
	submitting := &pendingLaunch{instanceID: id, submitting: true}
	a.pendingLaunches = append(a.pendingLaunches, submitting)
	call("POST", "/api/instances/"+id+"/stop", nil, 200)
	if len(a.pendingLaunches) != 1 || a.pendingLaunches[0] != submitting {
		t.Fatal("停止后应立即清除就绪预留，保留仍在提交的启动", a.pendingLaunches)
	}
}

func TestLaunchReadsMemoryOnRetryAndOffsetsMeasuredRAM(t *testing.T) {
	a, v, model, live := recommendationAPI(t)
	live.UpdatedAt -= 1000
	a.LiveGPU.Update(live)
	call := apiSession(t, a, auth.Local)
	cfg := instance.InstanceConfig{FrameworkVersionID: v.ID, ModelPath: model, Args: []instance.ArgEntry{{Flag: "--ctx-size", Value: "4096"}, {Flag: "--parallel", Value: "1"}}}
	reads := 0
	a.ProbeMemory = func() (hostprobe.MemoryInfo, error) {
		reads++
		if reads == 1 {
			live.UpdatedAt++
			a.LiveGPU.Update(live)
			return hostprobe.MemoryInfo{TotalBytes: 32 * recommend.GiB, AvailableBytes: 8 * recommend.GiB}, nil
		}
		if reads == 2 {
			return hostprobe.MemoryInfo{TotalBytes: 32 * recommend.GiB, AvailableBytes: 4 * recommend.GiB}, nil
		}
		return hostprobe.MemoryInfo{}, errors.New("meminfo unavailable")
	}
	for _, want := range []string{"系统可用内存不足", "无法实时读取本机可用内存"} {
		got := call("POST", "/api/instances", object{"config": cfg}, 409)
		est := got["resource_change"].(object)["estimate"].(object)
		if got["code"] != "resource_changed" || est["fit"] != false || !strings.Contains(fmt.Sprint(est["warnings"]), want) {
			t.Fatal(want, got)
		}
	}
	if err := a.Store.Write(t.Context(), func(tx *sql.Tx) error {
		return instance.RecordRevision(t.Context(), tx, instance.Instance{ID: "one", CurrentRevisionID: "r1", LastUnitRev: 1, Config: cfg}, "首次保存")
	}); err != nil {
		t.Fatal(err)
	}
	a.Instances = instance.NewService(instance.Deps{Store: a.Store, Manager: &runningLaunchManager{running: true},
		TailLogs:           func(context.Context, string) (string, error) { return "", nil },
		TailInvocationLogs: func(context.Context, string, string) (string, error) { return "", nil },
	})
	a.ProbeMemory = func() (hostprobe.MemoryInfo, error) {
		return hostprobe.MemoryInfo{TotalBytes: 32 * recommend.GiB, AvailableBytes: 4864 * recommend.MiB}, nil
	}
	bind, release, err := a.checkAndReserveLaunchResources(t.Context(), createInstanceRequest{Config: &cfg})
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	bind("one", "starting")
	live.UpdatedAt++
	live.Cards[0].Processes = []telemetry.LiveGPUProcess{{InstanceID: "one", InstanceState: "starting"}}
	a.LiveGPU.Update(live)
	addBreakdownSample(t, a, "instance", "one", "memory_anon_bytes", live.UpdatedAt, 256*recommend.MiB)
	ready := time.Now().UnixMilli()
	_, releaseNext, err := a.checkAndReserveLaunchResources(t.Context(), createInstanceRequest{Config: &cfg})
	if err != nil || len(a.pendingLaunches) != 2 || a.pendingLaunches[0].doneAt < ready {
		t.Fatal("异步启动完成后，实测的 256 MiB 和系统安全余量都不应重复扣减", err)
	}
	releaseNext()
	live.UpdatedAt = a.pendingLaunches[0].doneAt + 1
	a.LiveGPU.Update(live)
	if _, _, pending := a.launchSnapshot(t.Context()); len(pending) != 0 {
		t.Fatal("异步启动完成后的下一帧应清除预留")
	}
}

func TestLaunchReservationsWhenWarningIgnoredHTTP(t *testing.T) {
	for _, tc := range []struct {
		name                                 string
		badModel, emptySnapshot, retry, lora bool
	}{
		{name: "insufficient"},
		{name: "lora", lora: true},
		{name: "unreadable", badModel: true},
		{name: "empty", emptySnapshot: true},
		{name: "retry", retry: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, v, model, live := recommendationAPI(t)
			cfg := instance.InstanceConfig{Name: "first", FrameworkVersionID: v.ID, ModelPath: model, WorkingDir: filepath.Dir(model), ListenHost: "127.0.0.1", ListenPort: 8123,
				Args: []instance.ArgEntry{{Flag: "--ctx-size", Value: "4096"}, {Flag: "--parallel", Value: "1"}, {Flag: "--metrics"}}}
			if tc.badModel {
				cfg.ModelPath = model + ".missing.gguf"
			}
			plainArgs := cfg.Args
			if tc.lora {
				cfg.Args = append(cfg.Args, instance.ArgEntry{Flag: "--lora", Value: "adapter.gguf"})
			}
			plan, err := a.Instances.LaunchPlan(cfg, v)
			if err != nil {
				t.Fatal(err)
			}
			m := waitingLaunchManager{launchAPIManager{argv: append([]string{plan.BinaryPath}, plan.Args...)}, make(chan struct{})}
			deps := instance.Deps{Store: a.Store, Registry: a.Registry, Manager: m, UnitDir: t.TempDir(), ToolBinaryPath: "/bin/tool", LaunchFastFailWindow: 10 * time.Millisecond,
				TailLogs:           func(context.Context, string) (string, error) { return "", nil },
				TailInvocationLogs: func(context.Context, string, string) (string, error) { return "", nil },
			}
			a.Instances = instance.NewService(deps)
			call := apiSession(t, a, auth.Local)
			live.Cards[0].FreeVRAMBytes = 512 * recommend.MiB
			a.LiveGPU.Update(live)
			if tc.emptySnapshot {
				a.LiveGPU.Update(telemetry.LiveGPUSnapshot{})
			}
			const path = "/api/instances"
			var id string
			if tc.retry {
				failed := deps
				failed.Manager, failed.LaunchFastFailWindow = m.launchAPIManager, time.Second
				i, st, err := instance.NewService(failed).CreateAndLaunch(t.Context(), cfg, "首次启动")
				if err != nil || st.State != "failed" {
					t.Fatal(st, err)
				}
				id = i.ID
				if st := call("POST", path+"/"+id+"/start?async=1", nil, 200); st["State"] != "starting" {
					t.Fatal(st)
				}
			} else {
				first := call("POST", path, object{"config": cfg, "ignore_resource_warning": true, "expected_snapshot_ts": live.UpdatedAt - 7000, "expected_free_vram_bytes": 8 * recommend.GiB}, 200)
				id = first["instance"].(object)["ID"].(string)
			}
			t.Cleanup(func() {
				if a.Instances.HasActiveLaunch(id) {
					a.Instances.Stop(context.Background(), id)
				}
			})
			select {
			case <-m.started:
			case <-time.After(3 * time.Second):
				t.Fatal("未进入启动加载阶段")
			}
			if len(a.pendingLaunches) != 1 || a.pendingLaunches[0].instanceID != id {
				t.Fatal("加载中的生产实例应保留一份预算", a.pendingLaunches)
			}
			if a.pendingLaunches[0].unverified != (tc.badModel || tc.emptySnapshot || tc.lora) {
				t.Fatal("只有无法核实完整预算的启动才应标记为未核实", a.pendingLaunches[0])
			}
			live.UpdatedAt++
			live.Cards[0].FreeVRAMBytes = 1800 * recommend.MiB
			available := uint64(4864 * recommend.MiB)
			if tc.lora {
				live.Cards[0].FreeVRAMBytes = 8 * recommend.GiB
				available = 8 * recommend.GiB
			}
			a.LiveGPU.Update(live)
			a.ProbeMemory = func() (hostprobe.MemoryInfo, error) {
				return hostprobe.MemoryInfo{TotalBytes: 32 * recommend.GiB, AvailableBytes: available}, nil
			}
			cfg.Name, cfg.ListenPort, cfg.ModelPath, cfg.Args = "second", 8124, model, plainArgs
			got := call("POST", path, object{"config": cfg}, 409)
			if got["code"] != "resource_changed" {
				t.Fatal(got)
			}
			est := got["resource_change"].(object)["estimate"].(object)
			const reserved = 513*recommend.MiB + 16
			if a.pendingLaunches[0].unverified && got["error"] != "本机存在无法核实资源占用的启动中生产实例，请等待其加载完成或核对后再确认开启生产" {
				t.Fatal(got)
			}
			if tc.lora && (a.pendingLaunches[0].ramBytes != 512*recommend.MiB || a.pendingLaunches[0].perGPU[live.Cards[0].StableID] != reserved) {
				t.Fatal("未核实的启动也应保留已知的显存和内存预算", a.pendingLaunches[0])
			}
			if tc.badModel || tc.emptySnapshot || tc.lora {
				if est["fit"] != true {
					t.Fatal(got)
				}
			} else if est["fit"] != false || est["per_gpu"].([]any)[0].(object)["free_vram_bytes"] != float64(live.Cards[0].FreeVRAMBytes-reserved) || !strings.Contains(fmt.Sprint(est["warnings"]), "系统可用内存不足") {
				t.Fatal("普通提交没有扣减显存和内存预留", got)
			}
			if tc.retry {
				markLaunchProbeFailed(t, a, v.ID)
				if got := call("POST", path+"/"+id+"/start?async=1", nil, 409); got["code"] != "conflict" {
					t.Fatal("仍在加载时应优先返回启动冲突", got)
				}
			}
			call("POST", path+"/"+id+"/stop", nil, 200)
			if _, _, pending := a.launchSnapshot(t.Context()); len(pending) != 0 {
				t.Fatal("停止加载后仍有预留", pending)
			}
			if tc.retry || tc.badModel {
				deps.Manager, deps.LaunchFastFailWindow = m.launchAPIManager, time.Second
				a.Instances = instance.NewService(deps)
				if st := call("POST", path+"/"+id+"/start?async=1", nil, 200); st["State"] != "failed" || len(a.pendingLaunches) != 0 {
					t.Fatal("重试失败后仍有预留", st, a.pendingLaunches)
				}
			}
		})
	}
}

func sglangLaunchAPI(t *testing.T) (*Server, framework.FrameworkVersion, instance.InstanceConfig, telemetry.LiveGPUSnapshot) {
	t.Helper()
	a, _, _, live := recommendationAPI(t)
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "bin"), 0700); err != nil {
		t.Fatal(err)
	}
	for file, body := range map[string]string{
		"pyvenv.cfg": "",
		"bin/python": `#!/bin/sh
if [ "$1" = -I ]; then echo '{"sglang":"0.5.0"}'; else exec /bin/sh "$@"; fi`,
		"bin/sglang": `#!/bin/sh
echo '  --enable-metrics  metrics
  --max-total-tokens N  tokens
  --context-length N  context
  --max-running-requests N  requests
  --mem-fraction-static F  fraction'`,
	} {
		if err := os.WriteFile(filepath.Join(root, file), []byte(body), 0700); err != nil {
			t.Fatal(err)
		}
	}
	v, err := a.Registry.RegisterVersion(t.Context(), framework.RegisterRequest{Framework: framework.FrameworkSGLang, InstallRoot: root})
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	const config = `{"model_type":"llama","num_hidden_layers":2,"num_attention_heads":4,"num_key_value_heads":2,"hidden_size":64,"torch_dtype":"bfloat16"}`
	const header = `{"output":{"dtype":"BF16","shape":[8],"data_offsets":[0,16]}}`
	data := append(binary.LittleEndian.AppendUint64(nil, uint64(len(header))), header...)
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(config), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "model.safetensors"), append(data, make([]byte, 16)...), 0600); err != nil {
		t.Fatal(err)
	}
	live.Cards[0].TotalVRAMBytes = 48 * recommend.GiB
	cfg := instance.InstanceConfig{Name: "sglang", ListenHost: "127.0.0.1", ListenPort: 8123, WorkingDir: dir, FrameworkVersionID: v.ID, ModelPath: dir, Args: []instance.ArgEntry{
		{Flag: "--context-length", Value: "8192"}, {Flag: "--max-running-requests", Value: "1"}, {Flag: "--mem-fraction-static", Value: "0.5"},
	}}
	return a, v, cfg, live
}

func TestLaunchConcurrentSGLangStaticPoolHTTP(t *testing.T) {
	a, _, cfg, live := sglangLaunchAPI(t)
	card := &live.Cards[0]
	card.FreeVRAMBytes, card.UsedVRAMBytes = 40*recommend.GiB, 8*recommend.GiB
	a.LiveGPU.Update(live)
	a.pendingLaunches = []*pendingLaunch{{perGPU: map[string]uint64{card.StableID: 20 * recommend.GiB}, maxWaitUntil: time.Now().Add(time.Minute)}}
	got := apiSession(t, a, auth.Local)("POST", "/api/instances", object{"config": cfg}, 409)
	est := got["resource_change"].(object)["estimate"].(object)
	usage := est["usage"].(object)
	if got["code"] != "resource_changed" || est["fit"] != false || est["per_gpu"].([]any)[0].(object)["free_vram_bytes"] != float64(20*recommend.GiB) ||
		usage["vram_weights_bytes"].(float64)+usage["vram_kv_bytes"].(float64) != 20*recommend.GiB {
		t.Fatal("静态池应按 40 GiB 的一半分配，再与扣除预留后的 20 GiB 比较", got)
	}
}

func TestRestartSGLangStaticPoolHTTP(t *testing.T) {
	for _, tc := range []struct {
		name                        string
		missing, incomplete, capped bool
	}{
		{name: "measured"},
		{name: "missing", missing: true},
		{name: "ownership", incomplete: true},
		{name: "capped", missing: true, capped: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, v, cfg, live := sglangLaunchAPI(t)
			if tc.capped {
				cfg.Args = append(cfg.Args, instance.ArgEntry{Flag: "--max-total-tokens", Value: "8192"})
			}
			i, m := createLaunchInstance(t, a, v, cfg)
			m.running = true
			card := &live.Cards[0]
			card.FreeVRAMBytes, card.UsedVRAMBytes = 20*recommend.GiB, 28*recommend.GiB
			old := telemetry.LiveGPUProcess{PID: 1234, InstanceID: i.ID, UsedVRAMBytes: 20 * recommend.GiB, VRAMMissing: tc.missing}
			card.Processes = []telemetry.LiveGPUProcess{old, old, {PID: 4321, InstanceID: "other", UsedVRAMBytes: 8 * recommend.GiB}}
			live.OwnershipIncomplete = tc.incomplete
			a.LiveGPU.Update(live)
			got := apiSession(t, a, auth.Local)("POST", "/api/instances/"+i.ID+"/restart", nil, 200)
			if got["State"] != "running" || len(a.pendingLaunches) != 1 {
				t.Fatal(got, a.pendingLaunches)
			}
			p := a.pendingLaunches[0]
			if p.unverified != (!tc.capped && (tc.missing || tc.incomplete)) {
				t.Fatal("仅未封顶且无法核实释放显存的重启应标记为未核实", p)
			}
			if !p.unverified && !tc.capped && p.perGPU[card.StableID] != 25*recommend.GiB {
				t.Fatal("40 GiB 空闲显存应预留 20 GiB 静态池和 5 GiB 框架开销", p)
			}
		})
	}
}

func TestRestartStrataLaunchVRAM(t *testing.T) {
	a, v, _, live := recommendationAPI(t)
	ctx := t.Context()
	if err := a.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`UPDATE framework_versions SET framework='strata', capabilities_json='{"--max-context":{},"--parallel":{}}' WHERE id=?`, v.ID)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	weights := filepath.Join(dir, "model.gguf")
	if err := os.WriteFile(weights, []byte("test"), 0600); err != nil {
		t.Fatal(err)
	}
	modelCfg := filepath.Join(dir, "strata-test.json")
	if err := os.WriteFile(modelCfg, fmt.Appendf(nil, `{"model_name":"test","arch":"qwen35moe","exe":"component:strata-engine","args":["--native",%q,"--max-context","8192"]}`, weights), 0600); err != nil {
		t.Fatal(err)
	}
	var gotFree uint64
	a.Recommend.StrataFit = func(_ context.Context, q framework.StrataFitRequest) (framework.StrataFitResult, error) {
		gotFree = q.FreeVRAMBytes
		return framework.StrataFitResult{Known: true, Verdict: "fits", VRAMBytes: q.FreeVRAMBytes, RAMBytes: 4 * recommend.GiB, DefaultContext: 8192, KVBytesPerToken: 128 * 1024}, nil
	}
	a.ProbeMemory = func() (hostprobe.MemoryInfo, error) {
		return hostprobe.MemoryInfo{TotalBytes: 64 * recommend.GiB, AvailableBytes: 64 * recommend.GiB}, nil
	}
	cfg := instance.InstanceConfig{Name: "strata-a", FrameworkVersionID: v.ID, ModelPath: modelCfg, Args: []instance.ArgEntry{{Flag: "--max-context", Value: "8192"}}}
	card := &live.Cards[0]
	card.TotalVRAMBytes, card.FreeVRAMBytes, card.UsedVRAMBytes = 16*recommend.GiB, 4*recommend.GiB, 12*recommend.GiB
	card.Processes = []telemetry.LiveGPUProcess{
		{PID: 100, InstanceID: "inst-a", UsedVRAMBytes: 10 * recommend.GiB},
		{PID: 200, InstanceID: "other", UsedVRAMBytes: recommend.GiB},
	}
	a.LiveGPU.Update(live)
	a.pendingLaunches = []*pendingLaunch{
		{instanceID: "other", perGPU: map[string]uint64{card.StableID: 4 * recommend.GiB}, maxWaitUntil: time.Now().Add(time.Minute)},
		{instanceID: "inst-a", perGPU: map[string]uint64{card.StableID: 11 * recommend.GiB}, maxWaitUntil: time.Now().Add(time.Minute)},
	}
	_, release, err := a.checkAndReserveLaunchResources(ctx, createInstanceRequest{Config: &cfg, IgnoreResourceWarning: true, retryID: "inst-a", isRestart: true})
	if err != nil {
		t.Fatal(err)
	}
	release()
	if gotFree != 10*recommend.GiB {
		t.Fatalf("重启时应算上旧进程并扣减其他预留：got=%d, want=%d", gotFree, 10*recommend.GiB)
	}
	card.FreeVRAMBytes, card.UsedVRAMBytes = 10*recommend.GiB, 6*recommend.GiB
	card.Processes = []telemetry.LiveGPUProcess{
		{PID: 100, InstanceID: "inst-a", UsedVRAMBytes: 4 * recommend.GiB},
		{PID: 200, InstanceID: "other", UsedVRAMBytes: recommend.GiB},
	}
	a.LiveGPU.Update(live)
	a.pendingLaunches = []*pendingLaunch{
		{instanceID: "other", perGPU: map[string]uint64{card.StableID: 4 * recommend.GiB}, maxWaitUntil: time.Now().Add(time.Minute)},
	}
	_, release, err = a.checkAndReserveLaunchResources(ctx, createInstanceRequest{Config: &cfg, IgnoreResourceWarning: true})
	if err != nil {
		t.Fatal(err)
	}
	release()
	if gotFree != 6*recommend.GiB {
		t.Fatalf("非重启时应按扣除其他预留后的显存估算：got=%d, want=%d", gotFree, 6*recommend.GiB)
	}
}

type dualCardRunner struct{}

func (dualCardRunner) Run(_ context.Context, name string, _ ...string) ([]byte, error) {
	if name != "nvidia-smi" {
		return []byte("yes"), nil
	}
	const card = `<gpu><uuid>GPU-%s</uuid><product_name>Test</product_name><compute_capability>8.9</compute_capability>
<fb_memory_usage><total>24576 MiB</total><free>20480 MiB</free><used>4096 MiB</used></fb_memory_usage></gpu>`
	return []byte(fmt.Sprintf("<nvidia_smi_log>"+card+card+"</nvidia_smi_log>", "A", "B")), nil
}

func TestLaunchKTransformersSharesRAMAcrossGPUsHTTP(t *testing.T) {
	a, v, _, _ := recommendationAPI(t)
	ctx, dir := t.Context(), t.TempDir()
	version := filepath.Join(dir, "version")
	if err := os.WriteFile(version, []byte("Linux version test\nNAME=Linux"), 0600); err != nil {
		t.Fatal(err)
	}
	a.Host = hostprobe.NewProber(hostprobe.Config{ProcRoot: "../testutil/fixtures", SysRoot: "../testutil/fixtures/sys", Runner: dualCardRunner{},
		System: hostprobe.SystemEnv{User: "test", LingerDir: dir, OSReleasePath: version, ProcVersionPath: version}})
	snap, err := a.Host.ProbeAll(ctx)
	if err != nil {
		t.Fatal(err)
	}
	live := telemetry.LiveGPUSnapshot{UpdatedAt: time.Now().UnixMilli()}
	for _, g := range snap.GPUs {
		live.Cards = append(live.Cards, telemetry.LiveGPUCard{Index: g.Index, StableID: g.StableID, TotalVRAMBytes: g.TotalVRAMBytes, FreeVRAMBytes: g.FreeVRAMBytes, TelemetrySupported: true})
	}
	a.LiveGPU.Update(live)
	if err := a.Store.Write(ctx, func(tx *sql.Tx) error {
		if _, err := tx.Exec(`UPDATE framework_versions SET framework='ktransformers', capabilities_json='{"--enable-metrics":{},"--kt-weight-path":{},"--kt-method":{},"--kt-num-gpu-experts":{},"--max-total-tokens":{},"--context-length":{},"--max-running-requests":{},"--mem-fraction-static":{}}' WHERE id=?`, v.ID); err != nil {
			return err
		}
		_, err := tx.Exec(`UPDATE framework_version_meta SET components_json='{"sglang-kt":"0.6.1","kt-kernel":"0.6.2"}' WHERE version_id=?`, v.ID)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	const config = `{"model_type":"qwen3_moe","num_hidden_layers":1,"num_attention_heads":4,"num_key_value_heads":2,"hidden_size":64,"num_experts":8,"num_experts_per_tok":2,"torch_dtype":"bfloat16"}`
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(config), 0600); err != nil {
		t.Fatal(err)
	}
	// 用稀疏文件表示 20 GiB 专家张量，解析器只读取文件头。
	const pinned = 20 * recommend.GiB
	header := fmt.Sprintf(`{"model.layers.0.mlp.experts.gate_up_proj":{"dtype":"BF16","shape":[%d],"data_offsets":[0,%d]}}`, pinned/2, pinned)
	data := append(binary.LittleEndian.AppendUint64(nil, uint64(len(header))), header...)
	weights := filepath.Join(dir, "model.safetensors")
	if err := os.WriteFile(weights, data, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(weights, int64(len(data))+pinned); err != nil {
		t.Fatal(err)
	}
	cfg := instance.InstanceConfig{FrameworkVersionID: v.ID, ModelPath: dir, Env: []unitgen.EnvPair{{Key: "CUDA_VISIBLE_DEVICES", Value: "GPU-A"}},
		Args: []instance.ArgEntry{{Flag: "--kt-method", Value: "BF16"}, {Flag: "--kt-num-gpu-experts", Value: "0"}, {Flag: "--context-length", Value: "4096"},
			{Flag: "--max-running-requests", Value: "1"}, {Flag: "--max-total-tokens", Value: "8192"}, {Flag: "--mem-fraction-static", Value: "0.5"}}}
	// 两次复检先看到相同的可用内存。让 A 先登记，B 必须发现预留变化并重算。
	var reads atomic.Int32
	checkingB, reservedA := make(chan struct{}), make(chan struct{})
	a.ProbeMemory = func() (hostprobe.MemoryInfo, error) {
		if reads.Add(1) == 1 {
			close(checkingB)
			<-reservedA
		}
		return hostprobe.MemoryInfo{TotalBytes: 32 * recommend.GiB, AvailableBytes: 32 * recommend.GiB}, nil
	}
	go func() {
		defer close(reservedA)
		select {
		case <-checkingB:
		case <-ctx.Done():
			return
		}
		_, release, err := a.checkAndReserveLaunchResources(ctx, createInstanceRequest{Config: &cfg})
		if err != nil {
			t.Errorf("首个生产实例应能放下：%v", err)
			return
		}
		t.Cleanup(release)
	}()
	second := cfg
	second.Env = []unitgen.EnvPair{{Key: "CUDA_VISIBLE_DEVICES", Value: "GPU-B"}}
	got := apiSession(t, a, auth.Local)("POST", "/api/instances", object{"config": second}, 409)
	if reads.Load() != 3 || len(a.pendingLaunches) != 1 || a.pendingLaunches[0].ramBytes != pinned+recommend.GiB {
		t.Fatal("重算后只应预留 20 GiB 锁页内存和 1 GiB 框架开销", reads.Load(), a.pendingLaunches)
	}
	est := got["resource_change"].(object)["estimate"].(object)
	if got["code"] != "resource_changed" || est["fit"] != false || est["selected_gpu_ids"].([]any)[0] != "GPU-B" || est["usage"].(object)["ram_pinned_bytes"] != float64(pinned) || !strings.Contains(fmt.Sprint(est["warnings"]), "系统可用内存不足") {
		t.Fatal(got)
	}
}

func TestRestartDoesNotDeductOldRAMSampleHTTP(t *testing.T) {
	a, v, _, _ := recommendationAPI(t)
	ctx, dir := t.Context(), t.TempDir()
	version := filepath.Join(dir, "version")
	if err := os.WriteFile(version, []byte("Linux version test\nNAME=Linux"), 0600); err != nil {
		t.Fatal(err)
	}
	a.Host = hostprobe.NewProber(hostprobe.Config{ProcRoot: "../testutil/fixtures", SysRoot: "../testutil/fixtures/sys", Runner: dualCardRunner{},
		System: hostprobe.SystemEnv{User: "test", LingerDir: dir, OSReleasePath: version, ProcVersionPath: version}})
	snap, err := a.Host.ProbeAll(ctx)
	if err != nil {
		t.Fatal(err)
	}
	live := telemetry.LiveGPUSnapshot{UpdatedAt: time.Now().UnixMilli()}
	for _, g := range snap.GPUs {
		live.Cards = append(live.Cards, telemetry.LiveGPUCard{Index: g.Index, StableID: g.StableID, TotalVRAMBytes: g.TotalVRAMBytes, FreeVRAMBytes: g.FreeVRAMBytes, TelemetrySupported: true})
	}
	a.LiveGPU.Update(live)
	if err := a.Store.Write(ctx, func(tx *sql.Tx) error {
		if _, err := tx.Exec(`UPDATE framework_versions SET framework='ktransformers', capabilities_json='{"--enable-metrics":{},"--kt-weight-path":{},"--kt-method":{},"--kt-num-gpu-experts":{},"--max-total-tokens":{},"--context-length":{},"--max-running-requests":{},"--mem-fraction-static":{}}' WHERE id=?`, v.ID); err != nil {
			return err
		}
		_, err := tx.Exec(`UPDATE framework_version_meta SET components_json='{"sglang-kt":"0.6.1","kt-kernel":"0.6.2"}' WHERE version_id=?`, v.ID)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	const config = `{"model_type":"qwen3_moe","num_hidden_layers":1,"num_attention_heads":4,"num_key_value_heads":2,"hidden_size":64,"num_experts":8,"num_experts_per_tok":2,"torch_dtype":"bfloat16"}`
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(config), 0600); err != nil {
		t.Fatal(err)
	}
	const pinned = 20 * recommend.GiB
	header := fmt.Sprintf(`{"model.layers.0.mlp.experts.gate_up_proj":{"dtype":"BF16","shape":[%d],"data_offsets":[0,%d]}}`, pinned/2, pinned)
	data := append(binary.LittleEndian.AppendUint64(nil, uint64(len(header))), header...)
	weights := filepath.Join(dir, "model.safetensors")
	if err := os.WriteFile(weights, data, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(weights, int64(len(data))+pinned); err != nil {
		t.Fatal(err)
	}
	cfg := instance.InstanceConfig{Name: "inst-a", FrameworkVersionID: v.ID, ModelPath: dir, Env: []unitgen.EnvPair{{Key: "CUDA_VISIBLE_DEVICES", Value: "GPU-A"}},
		Args: []instance.ArgEntry{{Flag: "--kt-method", Value: "BF16"}, {Flag: "--kt-num-gpu-experts", Value: "0"}, {Flag: "--context-length", Value: "4096"},
			{Flag: "--max-running-requests", Value: "1"}, {Flag: "--max-total-tokens", Value: "8192"}, {Flag: "--mem-fraction-static", Value: "0.5"}}}
	// 旧进程在当前实时内存中已经释放，但 live.UpdatedAt 仍残留旧进程的 20 GiB 匿名内存样本。
	if err := a.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO instances(id,name,deleted_at) VALUES ('inst-a','inst-a',NULL)`)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	addBreakdownSample(t, a, "instance", "inst-a", "memory_anon_bytes", live.UpdatedAt, float64(pinned))
	a.ProbeMemory = func() (hostprobe.MemoryInfo, error) {
		return hostprobe.MemoryInfo{TotalBytes: 32 * recommend.GiB, AvailableBytes: 32 * recommend.GiB}, nil
	}
	for _, isRestart := range []bool{true, false} {
		_, release, err := a.checkAndReserveLaunchResources(ctx, createInstanceRequest{Config: &cfg, IgnoreResourceWarning: true, retryID: "inst-a", isRestart: isRestart})
		if err != nil {
			t.Fatal(isRestart, err)
		}
		second := cfg
		second.Name = "inst-b"
		second.Env = []unitgen.EnvPair{{Key: "CUDA_VISIBLE_DEVICES", Value: "GPU-B"}}
		got := apiSession(t, a, auth.Local)("POST", "/api/instances", object{"config": second}, 409)
		est := got["resource_change"].(object)["estimate"].(object)
		if got["code"] != "resource_changed" || est["fit"] != false || !strings.Contains(fmt.Sprint(est["warnings"]), "系统可用内存不足") {
			t.Fatal("复用已有实例编号启动或重启期间不得用旧进程的匿名内存读数抵扣新进程内存预留", isRestart, got)
		}
		release()
	}
}

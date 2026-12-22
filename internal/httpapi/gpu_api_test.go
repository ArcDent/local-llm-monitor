package httpapi

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/telemetry"
)

func TestGPUPreferencesHTTP(t *testing.T) {
	a := testAPI(t)
	const path = "/api/settings/gpus"
	h := a.Handler(auth.Local, RemoteConfig{Listen: localAddr})
	expect(t, request(h, localAddr, "GET", path, "", "", "", ""), 401)
	s, bearer, err := a.Auth.ExchangeLoginCode(a.Auth.IssueLoginCode())
	if err != nil {
		t.Fatal(err)
	}
	local, remote := apiSession(t, a, auth.Local), apiSession(t, a, auth.Remote)
	if got := local("GET", path, nil, 200); !reflect.DeepEqual(got, object{"revision": 0.0, "changed_at": 0.0, "items": object{}}) {
		t.Fatal(got)
	}
	csrf := a.Auth.IssueCSRF(s.ID)
	put := func() *httptest.ResponseRecorder {
		return request(h, localAddr, "PUT", path, `{"stable_id":"A","note":"推理卡"}`, bearer, csrf, "http://"+localAddr)
	}
	expect(t, put(), 200)
	expect(t, put(), 403)
	saved := remote("PUT", path, object{"stable_id": "B", "monitored": false}, 200)
	updated := local("PUT", path, object{"stable_id": "A", "process_filter": "hide_graphics"}, 200)
	want := object{
		"A": object{"note": "推理卡", "monitored": true, "process_filter": "hide_graphics"},
		"B": object{"note": "", "monitored": false, "process_filter": "all"},
	}
	if saved["revision"] != 2.0 || updated["revision"] != 3.0 || updated["changed_at"] != saved["changed_at"] ||
		saved["changed_at"].(float64) <= 0 || !reflect.DeepEqual(updated["items"], want) {
		t.Fatal(updated)
	}
	for _, bad := range []object{
		{"stable_id": "A", "process_filter": "invalid"}, {"stable_id": "A", "note": strings.Repeat("卡", 121)},
		{"stable_id": "  ", "monitored": false}, {"stable_id": "A"}, {"stable_id": "A", "note": "", "extra": true},
	} {
		local("PUT", path, bad, 400)
	}
	if got := remote("GET", path, nil, 200); !reflect.DeepEqual(got, updated) {
		t.Fatal(got)
	}
}

func TestGPUHostLiveHTTP(t *testing.T) {
	a := testAPI(t)
	a.Host = gpuTestProber(t)
	call := apiSession(t, a, auth.Local)
	for _, host := range []object{call("POST", "/api/host/reprobe", nil, 200), call("GET", "/api/host", nil, 200)} {
		if host["live_stale"] != true || host["gpu_scope"].(object)["state"] != "unavailable" || host["GPUs"].([]any)[0].(object)["Processes"] != nil {
			t.Fatal("没有实时快照时不应显示开机进程", host)
		}
	}
	id := a.Host.Snapshot().GPUs[0].StableID
	call("PUT", "/api/settings/gpus", object{"stable_id": id, "monitored": false, "note": "副卡", "process_filter": "compute_managed"}, 200)
	// 两个进程属于同一个生产实例，采集器与 HTTP 接口共享这一轮快照。
	root := t.TempDir()
	for name, data := range map[string]string{
		"stat": "cpu 1 0 0 4\n", "meminfo": "MemTotal: 100 kB\nMemAvailable: 30 kB\n", "cgroup.procs": "4101\n4103\n",
	} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	a.LiveGPU = &telemetry.LiveGPUStore{}
	scheduler := telemetry.Scheduler{Store: a.Store, Broker: a.Broker, LiveGPU: a.LiveGPU,
		Host: telemetry.NewHostCollector(telemetry.HostCollectorDeps{ProcRoot: root, SysRoot: root, Runner: snapshotRunner{}}),
		Instances: telemetry.NewInstanceCollector(telemetry.InstanceCollectorDeps{
			CgroupRoot: root, Transport: apiReleaseTransport(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(503) }),
		}),
		List: func(context.Context, bool) ([]instance.Instance, error) {
			return []instance.Instance{{ID: "one", Config: instance.InstanceConfig{Name: "示例"}}}, nil
		},
		Properties: func(context.Context, string) (systemd.UnitProperties, error) {
			return systemd.UnitProperties{ActiveState: "active", ControlGroup: "/"}, nil
		},
	}
	now := time.Now()
	if err := scheduler.CollectOnce(t.Context(), now); err != nil {
		t.Fatal(err)
	}
	for _, host := range []object{call("GET", "/api/host", nil, 200), call("POST", "/api/host/reprobe", nil, 200)} {
		if host["live_stale"] != false || host["live_updated_at"] != float64(now.UnixMilli()) ||
			host["prefs_revision"] != 1.0 || host["gpu_scope"].(object)["state"] != "all_unmonitored" {
			t.Fatal(host)
		}
		card := host["GPUs"].([]any)[0].(object)
		if card["StableID"] != id || card["monitored"] != false || card["note"] != "副卡" || card["process_filter"] != "compute_managed" {
			t.Fatal(card)
		}
		if !reflect.DeepEqual(card["managed_instances"], []any{object{"id": "one", "name": "示例", "state": "running"}}) {
			t.Fatal(card)
		}
		procs := card["Processes"].([]any)
		for _, i := range []int{0, 2} {
			p := procs[i].(object)
			if p["instance_id"] != "one" || p["instance_name"] != "示例" || p["instance_state"] != "running" {
				t.Fatal(p)
			}
		}
	}
	live, _ := a.LiveGPU.Latest(now)
	live.UpdatedAt -= 6001
	a.LiveGPU.Update(live)
	if host := call("GET", "/api/host", nil, 200); host["live_stale"] != true || host["gpu_scope"].(object)["state"] != "unavailable" {
		t.Fatal(host)
	}
}

func TestGPUBreakdownHTTP(t *testing.T) {
	a := testAPI(t)
	a.Host = gpuTestProber(t)
	snap, err := a.Host.ProbeAll(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	firstID := snap.GPUs[0].StableID
	call := apiSession(t, a, auth.Local)
	prefs := call("PUT", "/api/settings/gpus", object{"stable_id": "B", "monitored": false}, 200)
	changedAt := int64(prefs["changed_at"].(float64))
	a.LiveGPU = &telemetry.LiveGPUStore{}
	live := telemetry.LiveGPUSnapshot{UpdatedAt: changedAt, Cards: []telemetry.LiveGPUCard{
		{StableID: firstID, TelemetrySupported: true, Monitored: true, TotalVRAMBytes: 20, FreeVRAMBytes: 8,
			Processes: []telemetry.LiveGPUProcess{{InstanceID: "one", UsedVRAMBytes: 9}, {UsedVRAMBytes: 3}}},
		{StableID: "B", TelemetrySupported: true, Monitored: true, TotalVRAMBytes: 30, FreeVRAMBytes: 20,
			Processes: []telemetry.LiveGPUProcess{{InstanceID: "one", UsedVRAMBytes: 6}, {UsedVRAMBytes: 4}}},
	}}
	a.LiveGPU.Update(live)
	check := func(state string, free, other, measured any) {
		t.Helper()
		b := call("GET", "/api/telemetry/breakdown", nil, 200)
		scope := b["GPUScope"].(object)
		if scope["state"] != state || b["FreeVRAMBytes"] != free || b["OtherVRAMBytes"] != other {
			t.Fatal(b)
		}
		if state == "ok" && (scope["monitored_vram_bytes"] != 20.0 || scope["monitored_count"] != 1.0 || scope["supported_monitored_count"] != 1.0 || scope["total_count"] != 2.0) {
			t.Fatal(scope)
		}
		if state == "unavailable" {
			if b["Instances"] != nil {
				t.Fatal("过期快照不应合并实例读数", b)
			}
			return
		}
		item := b["Instances"].([]any)[0].(object)
		if item["VRAM"].(object)["MeasuredBytes"] != measured || item["Memory"].(object)["MeasuredBytes"] != 512.0 {
			t.Fatal(item)
		}
	}
	before, after := changedAt-1, changedAt+1
	live.UpdatedAt = before
	a.LiveGPU.Update(live)
	addBreakdownSample(t, a, "instance", "one", "memory_bytes", before, 512)
	addBreakdownSample(t, a, "instance", "one", "vram_bytes", before, 15)
	addBreakdownSample(t, a, "host", "host", "other_vram_bytes", before, 7)
	addBreakdownSample(t, a, "gpu", "1", "vram_free_bytes", before, 20)
	check("ok", 8.0, 3.0, nil)
	addBreakdownSample(t, a, "instance", "one", "memory_bytes", after, 512)
	addBreakdownSample(t, a, "instance", "one", "vram_bytes", after, 9)
	addBreakdownSample(t, a, "host", "host", "other_vram_bytes", after, 3)
	addBreakdownSample(t, a, "gpu", "0", "vram_free_bytes", after, 8)
	check("ok", 8.0, 3.0, nil)
	live.UpdatedAt = after
	a.LiveGPU.Update(live)
	check("ok", 8.0, 3.0, 9.0)
	call("PUT", "/api/settings/gpus", object{"stable_id": firstID, "monitored": false}, 200)
	check("all_unmonitored", nil, nil, nil)
	live.UpdatedAt -= 6001
	a.LiveGPU.Update(live)
	check("unavailable", nil, nil, nil)
}

func TestGPURangeAndLastRequestSpeedHTTP(t *testing.T) {
	a := testAPI(t)
	ctx, now := t.Context(), time.Now()
	if err := a.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO instances(id) VALUES('one')`)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	finished := now.Add(-72 * time.Hour)
	if err := a.Store.InsertRequest(ctx, store.Request{
		InstanceID: "one", InvocationID: "run", FinishedTS: finished.UnixMilli(), PredictedTokens: 7, EvalMs: new(200.0),
	}); err != nil {
		t.Fatal(err)
	}
	agg := telemetry.Aggregator{Store: a.Store}
	if err := agg.RollupMinute(ctx, finished.Truncate(time.Minute).UnixMilli()); err != nil {
		t.Fatal(err)
	}
	if err := agg.CleanupExpired(ctx, now, 100); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := a.Store.DB().QueryRowContext(ctx, `SELECT count(*) FROM requests`).Scan(&count); err != nil || count != 0 {
		t.Fatal("请求明细未清理", count, err)
	}
	call := apiSession(t, a, auth.Local)
	prefs := call("PUT", "/api/settings/gpus", object{"stable_id": "B", "monitored": false}, 200)
	changedAt := int64(prefs["changed_at"].(float64))
	a.LiveGPU = &telemetry.LiveGPUStore{}
	const path = "/api/telemetry/range?range="
	// 历史查询读取采样时落盘的监控范围切点，不用修改偏好的时间代替。
	if err := a.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO gpu_scope_changes(ts) VALUES(?)`, changedAt)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	live := telemetry.LiveGPUSnapshot{UpdatedAt: changedAt, Cards: []telemetry.LiveGPUCard{
		{StableID: "A", TelemetrySupported: true, Monitored: true, TotalVRAMBytes: 20},
		{StableID: "B", TelemetrySupported: true, Monitored: true, TotalVRAMBytes: 30},
	}}
	a.LiveGPU.Update(live)
	want := object{"one": object{"tokens_per_sec": 35.0, "finished_ts": float64(finished.UnixMilli()), "predicted_tokens": 7.0, "eval_ms": 200.0}}
	for _, span := range []string{"7d", "30d"} {
		r := call("GET", path+span, nil, 200)
		if r["GPUScope"].(object)["state"] != "ok" || r["GPUScopeChangedAt"] != prefs["changed_at"] || !reflect.DeepEqual(r["LastRequestSpeed"], want) {
			t.Fatal(span, r)
		}
	}
	call("PUT", "/api/settings/gpus", object{"stable_id": "A", "monitored": false}, 200)
	if r := call("GET", path+"24h", nil, 200); r["GPUScope"].(object)["state"] != "all_unmonitored" || r["LastRequestSpeed"] != nil {
		t.Fatal(r)
	}
	live.UpdatedAt -= 6001
	a.LiveGPU.Update(live)
	if r := call("GET", path+"15m", nil, 200); r["GPUScope"].(object)["state"] != "unavailable" {
		t.Fatal(r)
	}
}

func TestGPUScopeOnlySSE(t *testing.T) {
	a := testAPI(t)
	ticket := apiSession(t, a, auth.Local)("POST", "/api/auth/sse-ticket", nil, 200)["ticket"].(string)
	h := a.Handler(auth.Local, RemoteConfig{Listen: localAddr})
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	r := httptest.NewRequestWithContext(ctx, "GET", "http://"+localAddr+"/api/events?ticket="+ticket, nil)
	w := streamWriter{httptest.NewRecorder(), make(chan struct{}, 1)}
	done := make(chan struct{})
	go func() { defer close(done); h.ServeHTTP(w, r) }()
	defer func() { cancel(); <-done }()
	wait := func() {
		t.Helper()
		select {
		case <-w.flushed:
		case <-done:
			t.Fatal("实时推送未收到显卡监控范围")
		}
	}
	wait()
	a.Broker.Publish(telemetry.Event{GPUScope: &telemetry.GPUScope{State: "all_unmonitored", TotalCount: 2}})
	wait()
	var event object
	if err := json.Unmarshal([]byte(strings.TrimPrefix(w.Body.String(), "data: ")), &event); err != nil || event["GPUScope"].(object)["state"] != "all_unmonitored" {
		t.Fatal(w.Body.String(), err)
	}
}

func TestSSEBackfillWithoutMetrics(t *testing.T) {
	a := testAPI(t)
	minute := time.Now().Add(-time.Minute).Truncate(time.Minute).UnixMilli()
	if err := a.Store.Write(t.Context(), func(tx *sql.Tx) error {
		if _, err := tx.Exec(`INSERT INTO gpu_scope_changes(ts) VALUES(?)`, minute-2000); err != nil {
			return err
		}
		_, err := tx.Exec(`INSERT INTO instances(id) VALUES('one');
 INSERT INTO latency_1m(instance_id,ts_min,ttft_buckets_json,count) VALUES('one',?,'{"bounds":[4,8],"counts":[0,10],"inf":0}',10)`, minute)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	ticket := apiSession(t, a, auth.Local)("POST", "/api/auth/sse-ticket", nil, 200)["ticket"].(string)
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	r := httptest.NewRequestWithContext(ctx, "GET", "http://"+localAddr+"/api/events?since=1&ticket="+ticket, nil)
	w := streamWriter{httptest.NewRecorder(), make(chan struct{}, 3)}
	done := make(chan struct{})
	go func() { defer close(done); a.Handler(auth.Local, RemoteConfig{Listen: localAddr}).ServeHTTP(w, r) }()
	for range 3 { // 响应头和两条独立补查事件。
		select {
		case <-w.flushed:
		case <-done:
		}
	}
	cancel()
	<-done
	var events []telemetry.Event
	for line := range strings.Lines(w.Body.String()) {
		if data, ok := strings.CutPrefix(line, "data: "); ok {
			var event telemetry.Event
			if err := json.Unmarshal([]byte(data), &event); err != nil {
				t.Fatal(err)
			}
			events = append(events, event)
		}
	}
	if len(events) != 2 || events[0].GPUScopeChangedAt != minute-2000 || len(events[1].Latency) != 1 || events[1].Latency[0].InstanceID != "one" || events[1].Latency[0].TTFTP50 == nil {
		t.Fatal("缺少监控范围切点或延迟分布", w.Body.String())
	}
}

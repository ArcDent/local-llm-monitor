package api

import (
	"fmt"
	"reflect"
	"testing"
	"time"

	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/telemetry"
)

func TestLatestRangeAndBreakdown(t *testing.T) {
	s, _ := fixture(t)
	h := s.Control()
	ctx := t.Context()
	now := time.Now().UnixMilli() - 100
	for _, m := range []struct {
		kind, id, name string
		value          float64
	}{
		{"host", "host", "cpu_pct", 25}, {"host", "host", "memory_used_bytes", 500}, {"gpu", "gpu0", "utilization_pct", 87},
		{"instance", "i1", "cpu_pct", 120}, {"instance", "i1", "generation_throughput", 41.2}, {"instance", "i1", "kv_ratio", 0.35},
		{"instance", "i1", "memory_bytes", 240}, {"instance", "i1", "vram_bytes", 320}, {"instance", "i1", "generation_speed", 22.5},
	} {
		sid, err := s.Store.EnsureSeries(ctx, m.kind, m.id, m.name)
		check(t, err)
		check(t, s.Store.InsertSamples2s(ctx, []store.Sample2s{{SeriesID: sid, TS: now, Value: &m.value}}))
	}
	check(t, s.Store.InsertRequest(ctx, store.Request{
		InstanceID: "i1", InvocationID: batch, TaskID: 1, FinishedTS: now,
		TTFTMs: new(210.0), ITLMs: new(24.0), PredictedTokens: 20, EvalMs: new(500.0),
	}))
	s.LiveGPU.Update(telemetry.LiveGPUSnapshot{UpdatedAt: now, Cards: []telemetry.LiveGPUCard{{StableID: "gpu0", Index: 1, Name: "Test GPU", TotalVRAMBytes: 1000, UsedVRAMBytes: 320, FreeVRAMBytes: 680, TelemetrySupported: true, Monitored: true, UtilizationPct: new(87.0)}}})
	get := func(path string) object { return expect(t, call(h, "GET", "/api/v1/"+path, "", "", "ctl"), 200, "") }
	latest := get("metrics/latest")
	row := latest["instances"].([]any)[0].(object)
	if latest["ts"] != float64(now) || latest["cpu_utilization"] != 0.25 || latest["gpus"].([]any)[0].(object)["utilization"] != 0.87 || row["cpu_cores"] != 1.2 || row["ttft_ms"] != 210.0 || row["prompt_tps"] != nil || row["kv_cache_ratio"] != 0.35 {
		t.Fatal(latest)
	}
	if row["generation_speed"] != 22.5 || row["generation_tps"] != 41.2 {
		t.Fatal(row)
	}
	host := get("host")
	if host["hostname"] != nil || host["cpu_model"] != "cpu" || host["memory_bytes"] != 1000.0 || host["cpu_threads"] != 8.0 {
		t.Fatal(host)
	}
	for _, out := range []object{latest, host} {
		if out["gpus"].([]any)[0].(object)["monitored"] != true {
			t.Fatal(out)
		}
	}
	b := get("metrics/breakdown")
	if b["instances"].([]any)[0].(object)["memory_bytes"] != 240.0 || b["other_memory_bytes"] != 260.0 {
		t.Fatal(b)
	}
	series := get("metrics/range?range=15m&max_points=3")["series"].([]any)
	values := map[string]any{}
	for _, raw := range series {
		curve := raw.(object)
		points := curve["points"].([]any)
		if len(points) > 3 {
			t.Fatal(curve)
		}
		if curve["metric"] == "generation_speed" && (curve["kind"] != "instance" || curve["id"] != "i1") {
			t.Fatal(curve)
		}
		values[curve["metric"].(string)] = points[len(points)-1].([]any)[1]
	}
	if values["generation_tps"] != 41.2 || values["generation_speed"] != 22.5 || values["cpu_cores"] != 1.2 || values["cpu_utilization"] != 0.25 || values["utilization"] != 0.87 || values["itl_ms"] != 24.0 {
		t.Fatal(values)
	}
	for _, q := range []string{"range=3h", "max_points=0", "max_points=x"} {
		expect(t, call(h, "GET", "/api/v1/metrics/range?"+q, "", "", "ctl"), 400, "bad_request")
	}
}

func TestLatestGenerationSpeedFromRequest(t *testing.T) {
	s, _ := fixture(t)
	h := s.Control()
	ctx := t.Context()
	now := time.Now().UnixMilli() - 100
	id, err := s.Store.EnsureSeries(ctx, "instance", "i1", "generation_speed")
	check(t, err)
	check(t, s.Store.InsertSamples2s(ctx, []store.Sample2s{
		{SeriesID: id, TS: now - 2000, Missing: true},
		{SeriesID: id, TS: now, Missing: true},
	}))
	for n, tc := range []struct {
		tokens int64
		ms     *float64
		want   any
	}{
		{0, new(500.0), nil}, {10, nil, nil}, {10, new(0.0), nil},
		{17, new(400.0), 42.5}, {12, new(500.0), 24.0}, {10, nil, 24.0},
	} {
		check(t, s.Store.InsertRequest(ctx, store.Request{
			InstanceID: "i1", InvocationID: batch, TaskID: int64(n), FinishedTS: now - 1000 + int64(n),
			PredictedTokens: tc.tokens, EvalMs: tc.ms,
		}))
		out := expect(t, call(h, "GET", "/api/v1/metrics/latest", "", "", "ctl"), 200, "")
		row := out["instances"].([]any)[0].(object)
		if got, ok := row["generation_speed"]; !ok || got != tc.want {
			t.Fatalf("第 %d 条请求后生成速度应为 %v，得到 %v", n+1, tc.want, row)
		}
	}
}

func TestLiveMetricsWithoutHostProbe(t *testing.T) {
	s, _ := fixture(t)
	s.Snapshot = func() hostprobe.HostSnapshot { return hostprobe.HostSnapshot{} }
	now := time.Now().UnixMilli()
	s.LiveGPU.Update(telemetry.LiveGPUSnapshot{UpdatedAt: now, Cards: []telemetry.LiveGPUCard{{
		StableID: "gpu0", Name: "Test GPU", TelemetrySupported: true, UsedVRAMBytes: 320, TotalVRAMBytes: 1000,
	}}})
	_, err := telemetry.PatchGPUPreference(t.Context(), s.Store, "gpu0", telemetry.GPUPreferencePatch{Monitored: new(false)})
	check(t, err)
	id, err := s.Store.EnsureSeries(t.Context(), "instance", "i1", "generation_throughput")
	check(t, err)
	check(t, s.Store.InsertSamples2s(t.Context(), []store.Sample2s{{SeriesID: id, TS: now, Value: new(41.2)}}))
	h := s.Control()
	for _, endpoint := range []string{"host", "metrics/latest"} {
		out := expect(t, call(h, "GET", "/api/v1/"+endpoint, "", "", "ctl"), 200, "")
		card := out["gpus"].([]any)[0].(object)
		if card["monitored"] != false || card["name"] != "Test GPU" || card["used_vram_bytes"] != 320.0 || card["total_vram_bytes"] != 1000.0 {
			t.Fatal(out)
		}
		if endpoint == "host" {
			for _, field := range []string{"cpu_model", "cpu_threads", "memory_bytes"} {
				if v, ok := out[field]; !ok || v != nil {
					t.Fatal(field, out)
				}
			}
			if v, ok := card["driver_version"]; !ok || v != nil {
				t.Fatal(card)
			}
		} else if out["ts"] != float64(now) || out["instances"].([]any)[0].(object)["generation_tps"] != 41.2 || out["cpu_utilization"] != nil || out["memory"].(object)["total_bytes"] != nil {
			t.Fatal(out)
		}
	}
}

func TestLogsByInvocation(t *testing.T) {
	s, m := fixture(t)
	h := s.Control()
	journal(t, `case "$*" in
 *--output-fields*) echo '{"_SYSTEMD_INVOCATION_ID":"`+batch+`"}' ;;
 *"_SYSTEMD_USER_UNIT=llm-demo.service _SYSTEMD_INVOCATION_ID=`+batch+` -n 3"*)
 printf 'old\n2026/12/24 n_ctx_slot = 4096/8192, 399.33 tokens/s\nBearer secret-example /private-path --model private\n' ;;
 *) exit 1 ;;
 esac`)
	const endpoint = "/api/v1/instances/i1/logs?"
	for _, inv := range []string{batch, "current", ""} {
		w := call(h, "GET", endpoint+"lines=2&invocation="+inv, "", "", "ctl")
		out := expect(t, w, 200, "")
		lines := out["lines"].([]any)
		if len(lines) != 2 || lines[0] != "2026/12/24 n_ctx_slot = 4096/8192, 399.33 tokens/s" || lines[1] != "Bearer [已隐藏] /private-path --model private" || out["truncated"] != true || out["invocation_id"] != batch {
			t.Fatal(out)
		}
		m.properties.InvocationID = ""
	}
	for _, q := range []string{"invocation=other", "lines=-1", "lines=0", "lines=2001"} {
		expect(t, call(h, "GET", endpoint+q, "", "", "ctl"), 400, "bad_request")
	}
}

func TestLogsKeepNewestWithinByteLimit(t *testing.T) {
	s, _ := fixture(t)
	journal(t, `printf 'old\n'; head -c 1050000 /dev/zero | tr '\000' x; printf '\n'; head -c 200000 /dev/zero; printf '\nlatest\n'`)
	w := call(s.Control(), "GET", "/api/v1/instances/demo/logs", "", "", "ctl")
	out := expect(t, w, 200, "")
	if w.Body.Len() > 1<<20 || out["truncated"] != true || fmt.Sprint(out["lines"]) != "[latest]" {
		t.Fatal("日志需要按 JSON 转义后的大小截断，并保留最新的完整行")
	}
}

func TestLatestGPUInstances(t *testing.T) {
	s, _ := fixture(t)
	now := time.Now().UnixMilli() - 100
	cards := []telemetry.LiveGPUCard{
		{StableID: "GPU-b", Index: 2, Monitored: true, TelemetrySupported: true, Processes: []telemetry.LiveGPUProcess{{InstanceID: "i1", UsedVRAMBytes: 20}, {UsedVRAMBytes: 400}, {InstanceID: "i1", UsedVRAMBytes: 13}, {InstanceID: "i2", UsedVRAMBytes: 8}}},
		{StableID: "GPU-a", Index: 1, Monitored: true, TelemetrySupported: true, Processes: []telemetry.LiveGPUProcess{{InstanceID: "i2", UsedVRAMBytes: 51}}},
	}
	s.LiveGPU.Update(telemetry.LiveGPUSnapshot{UpdatedAt: now, Cards: cards})
	for _, card := range cards {
		id, err := s.Store.EnsureSeries(t.Context(), "gpu", card.StableID, "utilization_pct")
		check(t, err)
		check(t, s.Store.InsertSamples2s(t.Context(), []store.Sample2s{{SeriesID: id, TS: now, Value: new(42.0)}}))
	}
	h := s.Control()
	get := func(path string) object {
		return expect(t, call(h, "GET", "/api/v1/metrics/"+path, "", "", "ctl"), 200, "")
	}
	ids := map[any]bool{}
	for _, v := range get("range?range=15m")["series"].([]any) {
		ids[v.(object)["id"]] = true
	}
	gpus := get("latest")["gpus"].([]any)
	if len(gpus) != 2 {
		t.Fatal(gpus)
	}
	want := [][]any{
		{object{"id": "i1", "vram_bytes": 33.0}, object{"id": "i2", "vram_bytes": 8.0}},
		{object{"id": "i2", "vram_bytes": 51.0}},
	}
	for j, v := range gpus {
		g := v.(object)
		if !ids[g["id"]] || g["id"] != cards[j].StableID || !reflect.DeepEqual(g["instances"], want[j]) {
			t.Fatal(g)
		}
	}
}

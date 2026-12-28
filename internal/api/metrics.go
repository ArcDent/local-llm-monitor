package api

import (
	"cmp"
	"context"
	"maps"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/telemetry"
)

func HostWithLive(ctx context.Context, q telemetry.QueryService, base hostprobe.HostSnapshot) (telemetry.HostWithLiveGPU, error) {
	live, stale := q.LiveGPU.Latest(time.Now())
	prefs, err := telemetry.LoadGPUPreferences(ctx, q.Store)
	if err != nil {
		return telemetry.HostWithLiveGPU{}, err
	}
	return telemetry.MergeHostLiveSnapshot(base, live, stale, prefs), nil
}
func (s *Server) query() telemetry.QueryService {
	return telemetry.QueryService{Store: s.Store, LiveGPU: s.LiveGPU}
}
func (s *Server) hardware(ctx context.Context, latest bool) (object, error) {
	h, err := HostWithLive(ctx, s.query(), s.Snapshot())
	if err != nil {
		return nil, err
	}
	cards := []object{}
	for pos, g := range h.GPUs {
		card := object{"index": g.Index, "name": nil, "monitored": g.Monitored, "total_vram_bytes": nil, "used_vram_bytes": nil}
		if g.Name != "" {
			card["name"] = g.Name
		}
		if g.TotalVRAMBytes > 0 {
			card["total_vram_bytes"] = g.TotalVRAMBytes
		}
		if g.TelemetrySupported {
			card["used_vram_bytes"] = g.UsedVRAMBytes
		}
		if latest {
			card["id"] = telemetry.GPUSeriesID(g.StableID, pos)
			card["instances"] = gpuInstances(g.Processes)
			card["utilization"], card["power_watts"], card["temperature_c"] = value("utilization_pct", g.UtilizationPct), g.PowerWatts, g.TempC
		} else {
			card["driver_version"] = nil
			if g.DriverVersion != "" {
				card["driver_version"] = g.DriverVersion
			}
		}
		cards = append(cards, card)
	}
	var total, threads, model any
	if h.CPU.Model != "" {
		model = h.CPU.Model
	}
	if h.Memory.TotalBytes > 0 {
		total = h.Memory.TotalBytes
	}
	if h.CPU.LogicalThreads > 0 {
		threads = h.CPU.LogicalThreads
	}
	if latest {
		return object{"gpus": cards, "memory": object{"total_bytes": total, "used_bytes": nil}, "cpu_utilization": nil}, nil
	}
	return object{"cpu_model": model, "cpu_threads": threads, "memory_bytes": total, "gpus": cards}, nil
}

func gpuInstances(processes []telemetry.HostGPUProcess) []object {
	totals := map[string]uint64{}
	missing := map[string]bool{}
	for _, p := range processes {
		if p.InstanceID != "" {
			totals[p.InstanceID] += p.UsedVRAMBytes
			if !p.UsedVRAMValid {
				missing[p.InstanceID] = true
			}
		}
	}
	rows := make([]object, 0, len(totals))
	for _, id := range slices.Sorted(maps.Keys(totals)) {
		var used any = totals[id]
		if missing[id] {
			used = nil
		}
		rows = append(rows, object{"id": id, "vram_bytes": used})
	}
	return rows
}
func (s *Server) host(r *http.Request, _ *key) (any, error) { return s.hardware(r.Context(), false) }

var metricNames = map[string]string{
	"generation_throughput": "generation_tps", "prompt_throughput": "prompt_tps", "generation_speed": "generation_speed", "kv_ratio": "kv_cache_ratio",
	"requests_processing": "requests_processing", "requests_queued": "requests_queued", "cpu_pct": "cpu_cores",
	"memory_bytes": "memory_bytes", "vram_bytes": "vram_bytes", "utilization_pct": "utilization", "power_watts": "power_watts",
	"temperature_c": "temperature_c", "vram_used_bytes": "used_vram_bytes", "memory_used_bytes": "used_bytes",
}

func value(metric string, v *float64) *float64 {
	if v != nil && strings.HasSuffix(metric, "_pct") {
		return new(*v / 100)
	}
	return v
}
func (s *Server) latest(r *http.Request, _ *key) (any, error) {
	ctx := r.Context()
	out, err := s.hardware(ctx, true)
	if err != nil {
		return nil, err
	}
	list, err := s.Instances.List(ctx, false)
	if err != nil {
		return nil, err
	}
	items := []object{}
	byID := map[string]object{}
	for _, i := range list {
		row := object{
			"id": i.ID, "name": i.Config.Name, "generation_tps": nil, "prompt_tps": nil, "generation_speed": nil,
			"requests_processing": nil, "requests_queued": nil, "ttft_ms": nil, "itl_ms": nil,
			"kv_cache_ratio": nil, "vram_bytes": nil, "memory_bytes": nil, "cpu_cores": nil,
		}
		items = append(items, row)
		byID[i.ID] = row
	}
	events, err := s.Broker.Backfill(ctx, time.Now().Add(-6*time.Second).UnixMilli())
	if err != nil {
		return nil, err
	}
	var ts any
	fromMetric := map[string]bool{}
	for _, e := range events {
		if len(e.Metrics) > 0 {
			ts = e.TS
		}
		for _, m := range e.Metrics {
			v := value(m.Metric, m.Value)
			switch m.ObjectType {
			case "instance":
				// 缺失的采样不能盖掉从请求补算的生成速度。
				if m.Metric == "generation_speed" {
					if v == nil {
						continue
					}
					fromMetric[m.ObjectID] = true
				}
				if row := byID[m.ObjectID]; row != nil && metricNames[m.Metric] != "" {
					row[metricNames[m.Metric]] = v
				}
			case "host":
				if m.Metric == "cpu_pct" {
					out["cpu_utilization"] = v
				} else if m.Metric == "memory_used_bytes" {
					out["memory"].(object)["used_bytes"] = v
				}
			}
		}
		for _, p := range e.Latency {
			if row := byID[p.InstanceID]; row != nil {
				row["ttft_ms"], row["itl_ms"] = p.TTFTP50, p.ITLP50
			}
		}
		for _, p := range e.Requests {
			if row := byID[p.InstanceID]; row != nil {
				row["ttft_ms"], row["itl_ms"] = p.TTFTMs, p.ITLMs
				if !fromMetric[p.InstanceID] && p.PredictedTokens > 0 && p.EvalMs != nil && *p.EvalMs > 0 {
					row["generation_speed"] = new(float64(p.PredictedTokens) * 1000 / *p.EvalMs)
				}
			}
		}
	}
	out["instances"], out["ts"] = items, ts
	return out, nil
}
func (s *Server) metricsRange(r *http.Request, _ *key) (any, error) {
	q, params := s.query(), r.URL.Query()
	n, err := strconv.Atoi(cmp.Or(params.Get("max_points"), "300"))
	if err != nil || n <= 0 {
		return nil, badRequest("max_points 必须是正整数")
	}
	data, err := q.QueryRange(r.Context(), telemetry.RangeQuery{Range: cmp.Or(params.Get("range"), "1h"), MaxPoints: n})
	if err != nil {
		if err == telemetry.ErrInvalidRange {
			return nil, badRequest("请选择 15m、1h、24h、7d 或 30d")
		}
		return nil, err
	}
	series := []object{}
	for _, m := range data.Series {
		name := metricNames[m.Metric]
		if name == "" {
			continue
		}
		if m.ObjectType == "host" && m.Metric == "cpu_pct" {
			name = "cpu_utilization"
		}
		points := make([][2]any, len(m.Points))
		for i, p := range m.Points {
			points[i] = [2]any{p.TS, value(m.Metric, p.Value)}
		}
		series = append(series, object{"kind": m.ObjectType, "id": m.ObjectID, "metric": name, "points": points})
	}
	// 短窗口保留时间格里最后一次请求，只有分钟统计时用中位数。
	type curve struct{ id, name string }
	latency := map[curve]map[int64]*float64{}
	add := func(id string, ts int64, ttft, itl *float64) {
		t := data.StartTS + (ts-data.StartTS)/data.StepMs*data.StepMs
		for name, v := range map[string]*float64{"ttft_ms": ttft, "itl_ms": itl} {
			k := curve{id, name}
			if latency[k] == nil {
				latency[k] = map[int64]*float64{}
			}
			latency[k][t] = v
		}
	}
	for _, p := range data.Latency {
		add(p.InstanceID, p.TS, p.TTFTP50, p.ITLP50)
	}
	for _, p := range data.Requests {
		add(p.InstanceID, p.FinishedTS, p.TTFTMs, p.ITLMs)
	}
	for k, data := range latency {
		points := make([][2]any, 0, len(data))
		for _, ts := range slices.Sorted(maps.Keys(data)) {
			points = append(points, [2]any{ts, data[ts]})
		}
		series = append(series, object{"kind": "instance", "id": k.id, "metric": k.name, "points": points})
	}
	return object{"series": series}, nil
}
func (s *Server) breakdown(r *http.Request, _ *key) (any, error) {
	q := s.query()
	b, err := q.Breakdown(r.Context(), s.Snapshot)
	if err != nil {
		return nil, err
	}
	items := []object{}
	for _, u := range b.Instances {
		i, err := s.Instances.Get(r.Context(), u.InstanceID)
		if err != nil {
			return nil, err
		}
		items = append(items, object{"id": u.InstanceID, "name": i.Config.Name, "memory_bytes": u.Memory.MeasuredBytes, "vram_bytes": u.VRAM.MeasuredBytes})
	}
	return object{"instances": items, "free_vram_bytes": b.FreeVRAMBytes, "other_vram_bytes": b.OtherVRAMBytes, "free_memory_bytes": b.FreeMemoryBytes, "other_memory_bytes": b.OtherMemoryBytes}, nil
}

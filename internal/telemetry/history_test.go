package telemetry

import (
	"database/sql"
	"testing"
	"time"

	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/store"
)

func TestRollupCleanup(t *testing.T) {
	db := openStore(t)
	ctx := t.Context()
	a := Aggregator{Store: db}
	id, err := db.EnsureSeries(ctx, "instance", "i", "generation_throughput")
	check(t, err)
	check(t, db.InsertSamples2s(ctx, []store.Sample2s{
		{SeriesID: id, TS: 0, Delta: new(10.0), DTMs: 1000}, {SeriesID: id, TS: 2000, Delta: new(90.0), DTMs: 3000},
		{SeriesID: id, TS: 4000, Missing: true}, {SeriesID: id, TS: 60000, Delta: new(20.0), DTMs: 2000}}))
	for i := range 3 {
		check(t, db.InsertRequest(ctx, store.Request{InstanceID: "i", InvocationID: "a", TaskID: int64(i), FinishedTS: int64(i) * 30000, TTFTMs: new(64.0), ITLMs: new(4.0), TTFTNoQueue: true}))
	}
	day2 := time.Unix(2*86400, 0)
	check(t, a.CleanupExpired(ctx, day2, 1))
	for range 2 {
		check(t, a.RollupMinute(ctx, 0))
	}
	var avg, peak float64
	var n int
	check(t, db.DB().QueryRow("SELECT avg,max,count FROM samples_1m").Scan(&avg, &peak, &n))
	if avg != 25 || peak != 30 || n != 2 {
		t.Fatal(avg, peak, n)
	}
	check(t, a.CleanupExpired(ctx, day2, 1))
	for _, table := range []string{"samples_2s", "requests", "samples_1m", "latency_1m"} {
		check(t, db.DB().QueryRow("SELECT count(*) FROM "+table).Scan(&n))
		if n != 1 {
			t.Fatal(table, n)
		}
	}
	q := QueryService{Store: db}
	fallback, err := q.QueryRange(ctx, RangeQuery{Range: "15m", EndTS: 60000, MaxPoints: 60})
	check(t, err)
	if len(fallback.Requests) != 0 || len(fallback.Latency) != 1 || *fallback.Latency[0].TTFTP50 != 64 {
		t.Fatal("只有分布时缺少延迟曲线")
	}
	check(t, a.RollupMinute(ctx, 60000))
	check(t, a.CleanupExpired(ctx, time.Unix(31*86400, 0), 1))
	check(t, db.DB().QueryRow("SELECT (SELECT count(*) FROM samples_1m)+(SELECT count(*) FROM latency_1m)").Scan(&n))
	if n != 0 {
		t.Fatal(n)
	}
}

func TestRangeAggregatesRawTotalsAndDistributions(t *testing.T) {
	db := openStore(t)
	ctx := t.Context()
	a := Aggregator{Store: db}
	q := QueryService{Store: db}
	id, err := db.EnsureSeries(ctx, "instance", "i", "generation_throughput")
	check(t, err)
	check(t, db.InsertSamples2s(ctx, []store.Sample2s{{SeriesID: id, TS: 0, Delta: new(10.0), DTMs: 1000}, {SeriesID: id, TS: 60000, Delta: new(90.0), DTMs: 3000}}))
	for i := range 21 {
		v := 8.0
		ts := int64(i)
		if i == 20 {
			v = 1024
			ts = 60001
		}
		check(t, db.InsertRequest(ctx, store.Request{InstanceID: "i", InvocationID: "a", TaskID: int64(i), FinishedTS: ts, TTFTMs: &v, ITLMs: new(2.0), TTFTNoQueue: true}))
	}
	check(t, a.RollupMinute(ctx, 0))
	check(t, a.RollupMinute(ctx, 60000))
	check(t, db.Write(ctx, func(tx *sql.Tx) error { _, err := tx.Exec("UPDATE instances SET deleted_at=100000"); return err }))
	short, err := q.QueryRange(ctx, RangeQuery{Range: "15m", EndTS: 900000, MaxPoints: 450})
	check(t, err)
	if len(short.Requests) != 21 || len(short.Series) != 1 || !short.Series[0].Points[1].Missing || short.Series[0].Points[1].Value != nil {
		t.Fatal("缺失区间或逐请求数据丢失")
	}
	for _, span := range []string{"1h", "24h", "7d", "30d"} {
		r, err := q.QueryRange(ctx, RangeQuery{Range: span, EndTS: 1800000, MaxPoints: 1})
		check(t, err)
		if len(r.Series) != 1 || len(r.Series[0].Points) != 1 || *r.Series[0].Points[0].Value != 25 {
			t.Fatal(span, r.Series)
		}
		if span != "1h" && (len(r.Latency) != 1 || *r.Latency[0].TTFTP95 != 8 || *r.Latency[0].ITLP50 != 2 || !r.Latency[0].TTFTNoQueue) {
			t.Fatal(span, r.Latency)
		}
	}
}
func TestResourceEstimates(t *testing.T) {
	root := t.TempDir()
	put(t, root, "meminfo", "MemFree: 2 kB\n")
	q := QueryService{ProcRoot: root}
	snap := hostprobe.HostSnapshot{Memory: hostprobe.MemoryInfo{TotalBytes: 10000, AvailableBytes: 5000, CachedBytes: 2500}, GPUs: []hostprobe.GPUInfo{{FreeVRAMBytes: 30, Processes: []hostprobe.GPUProcess{{PID: 1, UsedVRAMBytes: 100}, {PID: 2, UsedVRAMBytes: 40, Type: "G"}}}}}
	r, err := q.ComputeResourceBreakdown(t.Context(), snap, []InstanceResourceSummary{{InstanceID: "i", VRAM: ResourceEstimate{MeasuredBytes: new(uint64(100)), Parameters: 80, BitsPerWeight: 8, ContextTokens: 12, KVBytesPerToken: 4}, Memory: ResourceEstimate{MeasuredBytes: new(uint64(1000)), Parameters: 400, BitsPerWeight: 8, ContextTokens: 100, KVBytesPerToken: 2}}})
	check(t, err)
	v, m := r.Instances[0].VRAM, r.Instances[0].Memory
	if !v.Weights.Estimated || !v.KV.Estimated || v.Weights.Bytes+v.KV.Bytes+v.OtherOverheadBytes != 100 || m.OtherOverheadBytes != 400 || *r.OtherVRAMBytes != 40 || *r.FreeMemoryBytes != 2048 {
		t.Fatal(r)
	}
}

func TestLateRequestNotDeletedBeforeRollup(t *testing.T) {
	db := openStore(t)
	ctx := t.Context()
	a := Aggregator{Store: db}
	r := store.Request{InstanceID: "i", InvocationID: "a", TaskID: 1, FinishedTS: 10, TTFTMs: new(10.0)}
	check(t, db.InsertRequest(ctx, r))
	check(t, a.RollupMinute(ctx, 0))
	r.TaskID++
	check(t, db.InsertRequest(ctx, r))
	check(t, a.CleanupExpired(ctx, time.Unix(86461, 0), 1))
	var n int
	check(t, db.DB().QueryRow("SELECT count(*) FROM requests").Scan(&n))
	if n != 2 {
		t.Fatalf("迟到请求尚未合入，剩余 %d 条", n)
	}
}

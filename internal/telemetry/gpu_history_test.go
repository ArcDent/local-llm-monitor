package telemetry

import (
	"database/sql"
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/store"
)

func TestGPUScopeSampleBoundaries(t *testing.T) {
	s, _ := gpuScheduler(t)
	ctx := t.Context()
	base := time.Now().Truncate(time.Minute)
	ch, cancel := s.Broker.Subscribe("s", "local", 1)
	defer cancel()
	var cuts []int64
	for n := range 5 {
		ts := base.Add(time.Duration(n*2) * time.Second)
		if n == 1 || n == 2 {
			_, err := PatchGPUPreference(ctx, s.Store, "A", GPUPreferencePatch{Monitored: new(n == 2)})
			check(t, err)
			cuts = append(cuts, ts.UnixMilli())
		}
		if n == 3 {
			s.scope = nil
		}
		check(t, s.CollectOnce(ctx, ts))
		ev := <-ch
		live, stale := s.LatestGPUSnapshot(ts)
		if stale || live.UpdatedAt != ev.TS || live.GPUScope != *ev.GPUScope || n > 0 && ev.GPUScope.ScopeChangedAt != cuts[len(cuts)-1] {
			t.Fatal(ev.GPUScope, live)
		}
	}
	q := QueryService{Store: s.Store}
	r, err := q.QueryRange(ctx, RangeQuery{Range: "15m", EndTS: cuts[0] + 15*minuteMS, MaxPoints: 450})
	check(t, err)
	if !slices.Equal(r.GPUScopeChanges, cuts) || r.GPUScopeChangedAt != cuts[1] {
		t.Fatal(r.GPUScopeChanges, r.GPUScopeChangedAt)
	}
	r, err = q.QueryRange(ctx, RangeQuery{Range: "15m", EndTS: cuts[1], MaxPoints: 450})
	check(t, err)
	if !slices.Equal(r.GPUScopeChanges, cuts[:1]) || r.GPUScopeChangedAt != cuts[0] {
		t.Fatal(r.GPUScopeChanges, r.GPUScopeChangedAt)
	}
}

func TestBackfillIncludesEveryGPUScopeChange(t *testing.T) {
	db, ctx := openStore(t), t.Context()
	since := time.Now().UnixMilli() - 6000
	check(t, db.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO gpu_scope_changes(ts) VALUES(?),(?),(?)`, since, since+2000, since+4000)
		return err
	}))
	id, err := db.EnsureSeries(ctx, "gpu", "A", "vram_used_bytes")
	check(t, err)
	check(t, db.InsertSamples2s(ctx, []store.Sample2s{{SeriesID: id, TS: since + 2000, Value: new(12.0)}}))
	events, err := NewEventBroker(db).Backfill(ctx, since)
	check(t, err)
	if len(events) != 2 || len(events[0].Metrics) != 1 || *events[0].Metrics[0].Value != 12 || len(events[1].Metrics) != 0 {
		t.Fatal(events)
	}
	for i, ts := range []int64{since + 2000, since + 4000} {
		ev := events[i]
		data, err := json.Marshal(ev)
		check(t, err)
		if ev.TS != ts || ev.GPUScopeChangedAt != ts || ev.GPUScope != nil || strings.Contains(string(data), `"GPUScope":`) {
			t.Fatal(ev)
		}
	}
}

func TestGPUStableIDMigrationWaitsForSnapshot(t *testing.T) {
	for _, tc := range []struct {
		name  string
		cards []hostprobe.GPUInfo
		owner string
	}{
		{"matched", []hostprobe.GPUInfo{{StableID: "A"}, {StableID: "B", Index: 1}}, "A"},
		{"empty", nil, "0"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, xml := gpuScheduler(t)
			ctx, now := t.Context(), time.Now()
			var snap hostprobe.HostSnapshot
			s.Snapshot = func() hostprobe.HostSnapshot { return snap }
			sid, err := s.Store.EnsureSeries(ctx, "gpu", "0", "vram_used_bytes")
			check(t, err)
			check(t, s.Store.InsertSamples2s(ctx, []store.Sample2s{{SeriesID: sid, TS: 1000, Value: new(11.0)}}))
			both := *xml
			_, second, _ := strings.Cut(string(both), "</gpu>")
			*xml = cardXML("<log>" + second)
			check(t, s.CollectOnce(ctx, now))
			var marked bool
			check(t, s.Store.DB().QueryRow(`SELECT EXISTS(SELECT 1 FROM settings WHERE key='gpu_stable_id_migrated')`).Scan(&marked))
			live, stale := s.LatestGPUSnapshot(now)
			if marked || s.gpuMigrated || stale || len(live.Cards) != 1 || live.Cards[0].StableID != "B" {
				t.Fatal("静态探测未完成时应只记录实时读数", marked, live)
			}
			*xml = both
			snap = hostprobe.HostSnapshot{Ready: true, GPUs: tc.cards}
			check(t, s.CollectOnce(ctx, now.Add(2*time.Second)))
			var owner string
			check(t, s.Store.DB().QueryRow(`SELECT object_id FROM series JOIN samples_2s ON id=series_id WHERE ts=1000`).Scan(&owner))
			if !s.gpuMigrated || owner != tc.owner {
				t.Fatalf("快照就绪后旧下标 0 的历史应归属 %s，实际 %s", tc.owner, owner)
			}
		})
	}
}

func TestGPUStableIDMigrationChecksStaticMappingOnce(t *testing.T) {
	s, xml := gpuScheduler(t)
	ctx, now := t.Context(), time.Now()
	s.Snapshot = func() hostprobe.HostSnapshot {
		return hostprobe.HostSnapshot{Ready: true, GPUs: []hostprobe.GPUInfo{{StableID: "A", Index: 0}, {StableID: "B", Index: 1}}}
	}
	for _, id := range []string{"0", "1"} {
		sid, err := s.Store.EnsureSeries(ctx, "gpu", id, "vram_used_bytes")
		check(t, err)
		check(t, s.Store.InsertSamples2s(ctx, []store.Sample2s{{SeriesID: sid, TS: 1000, Value: new(11.0)}}))
	}
	both := *xml
	_, second, _ := strings.Cut(string(both), "</gpu>")
	*xml = cardXML("<log>" + second)
	check(t, s.CollectOnce(ctx, now))
	*xml = both
	s.gpuMigrated = false
	check(t, s.CollectOnce(ctx, now.Add(2*time.Second)))
	var n int
	check(t, s.Store.DB().QueryRow(`SELECT count(*) FROM samples_2s JOIN series ON series_id=id WHERE ts=1000 AND object_id IN ('0','1')`).Scan(&n))
	if n != 2 {
		t.Fatal("首次漏报的前序显卡导致历史数据归属错误", n)
	}
	cards := []LiveGPUCard{{StableID: "A"}, {StableID: "B", Index: 1}}
	for _, extra := range []hostprobe.GPUInfo{{StableID: "C", Index: 1}, {StableID: "B", Index: 2}} {
		got := s.migrationCandidates(cards, append(s.Snapshot().GPUs, extra))
		if len(got) != 1 || got[0].StableID != "A" {
			t.Fatal("只应保留下标和标识都唯一的显卡", got)
		}
	}
	indexOnly := []LiveGPUCard{{StableID: "nvidia:index:0", StableIDSource: "index"}}
	if got := s.migrationCandidates(indexOnly, []hostprobe.GPUInfo{{StableID: "nvidia:index:0"}, {StableID: "nvidia:index:1", Index: 1}}); len(got) != 0 {
		t.Fatal("漏报时不能凭下标生成的标识确认归属", got)
	}
}

func TestGPUScopeRollupAndMergedBuckets(t *testing.T) {
	db, ctx := openStore(t), t.Context()
	agg := Aggregator{Store: db}
	q := QueryService{Store: db}
	check(t, db.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO gpu_scope_changes VALUES(70000),(80000)`)
		return err
	}))
	for _, metric := range [][3]string{{"gpu", "A", "temperature_c"}, {"instance", "i", "vram_bytes"}, {"host", "host", "other_vram_bytes"}, {"host", "host", "cpu_pct"}} {
		id, err := db.EnsureSeries(ctx, metric[0], metric[1], metric[2])
		check(t, err)
		var samples []store.Sample2s
		for n, ts := range []int64{10000, 60000, 70000, 80000, 90000} {
			samples = append(samples, store.Sample2s{SeriesID: id, TS: ts, Value: new([]float64{900, 800, 700, 10, 20}[n])})
		}
		check(t, db.InsertSamples2s(ctx, samples))
	}
	for _, ts := range []int64{0, 60000} {
		check(t, agg.RollupMinute(ctx, ts))
	}
	var avg, peak float64
	var count int
	check(t, db.DB().QueryRow(`SELECT avg,max,count FROM samples_1m JOIN series ON series_id=id WHERE ts_min=60000 AND metric='vram_bytes'`).Scan(&avg, &peak, &count))
	if avg != 15 || peak != 20 || count != 2 {
		t.Fatal(avg, peak, count)
	}
	for _, tc := range []struct {
		span string
		end  int64
	}{{"15m", 900000}, {"24h", 86400000}} {
		r, err := q.QueryRange(ctx, RangeQuery{Range: tc.span, EndTS: tc.end, MaxPoints: 1})
		check(t, err)
		if len(r.Series) != 4 || !slices.Equal(r.GPUScopeChanges, []int64{70000, 80000}) {
			t.Fatal(r.Series, r.GPUScopeChanges)
		}
		for _, series := range r.Series {
			want, maxVal := 15.0, 20.0
			if series.Metric == "cpu_pct" {
				want, maxVal = 486, 900
			}
			p := series.Points[0]
			if p.Missing || *p.Value != want || *p.Max != maxVal {
				t.Fatal(tc, series.Metric, p, *p.Value, *p.Max)
			}
		}
	}
}

func TestCleanupMinuteFullyBeforeGPUScopeChange(t *testing.T) {
	db, ctx := openStore(t), t.Context()
	check(t, db.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO gpu_scope_changes(ts) VALUES(40000)`)
		return err
	}))
	id, err := db.EnsureSeries(ctx, "gpu", "A", "vram_used_bytes")
	check(t, err)
	check(t, db.InsertSamples2s(ctx, []store.Sample2s{
		{SeriesID: id, TS: 2000, Value: new(99.0)}, {SeriesID: id, TS: 62000, Value: new(12.0)},
	}))
	a := Aggregator{Store: db}
	check(t, a.RollupMinute(ctx, 0))
	check(t, a.RollupMinute(ctx, minuteMS))
	var n int
	check(t, db.DB().QueryRow(`SELECT count(*) FROM samples_1m WHERE series_id=? AND ts_min=0 AND count=0 AND avg IS NULL AND max IS NULL AND sum IS NULL`, id).Scan(&n))
	if n != 1 {
		t.Fatal("未保留空分钟")
	}
	check(t, a.CleanupExpired(ctx, time.Unix(2*86400, 0), 10))
	check(t, db.DB().QueryRow(`SELECT count(*) FROM samples_2s WHERE series_id=?`, id).Scan(&n))
	if n != 0 {
		t.Fatal("过期秒级样本未清理", n)
	}
	r, err := (&QueryService{Store: db}).QueryRange(ctx, RangeQuery{Range: "7d", EndTS: 2 * 86400000, MaxPoints: 1})
	check(t, err)
	if len(r.Series) != 1 || r.Series[0].Points[0].Missing || *r.Series[0].Points[0].Value != 12 || *r.Series[0].Points[0].Max != 12 {
		t.Fatal(r.Series)
	}
}

func TestGPUStableIDMigration(t *testing.T) {
	s, xml := gpuScheduler(t)
	ctx := t.Context()
	db := s.Store
	for n, id := range []string{"0", "A", "1", "9"} {
		sid, err := db.EnsureSeries(ctx, "gpu", id, "vram_used_bytes")
		check(t, err)
		check(t, db.InsertSamples2s(ctx, []store.Sample2s{{SeriesID: sid, TS: int64(n) * minuteMS, Value: new(float64(n + 1))}}))
		check(t, (&Aggregator{Store: db}).RollupMinute(ctx, int64(n)*minuteMS))
	}
	good := *xml
	*xml = "<broken"
	now := time.Now()
	check(t, s.CollectOnce(ctx, now))
	*xml = good
	check(t, s.CollectOnce(ctx, now.Add(2*time.Second)))
	for _, table := range []string{"samples_2s", "samples_1m"} {
		for id, want := range map[string]int{"0": 0, "A": 2, "1": 0, "B": 1, "9": 1} {
			var n int
			col := "ts"
			if table == "samples_1m" {
				col = "ts_min"
			}
			check(t, db.DB().QueryRow(`SELECT count(*) FROM series JOIN `+table+` ON series_id=id WHERE object_type='gpu' AND object_id=? AND metric='vram_used_bytes' AND `+col+`<240000`, id).Scan(&n))
			if n != want {
				t.Fatal(table, id, n)
			}
		}
	}
	var n int
	check(t, db.DB().QueryRow(`SELECT count(*) FROM series WHERE object_type='gpu' AND object_id IN ('0','1')`).Scan(&n))
	if n != 0 {
		t.Fatal(n)
	}
}

func TestGPUStableIDMigrationSkipsNewCardAfterRestart(t *testing.T) {
	s, xml := gpuScheduler(t)
	ctx, now := t.Context(), time.Now()
	id, err := s.Store.EnsureSeries(ctx, "gpu", "1", "vram_used_bytes")
	check(t, err)
	check(t, s.Store.InsertSamples2s(ctx, []store.Sample2s{{SeriesID: id, TS: 1000, Value: new(99.0)}}))
	both := *xml
	first, _, _ := strings.Cut(string(both), "</gpu>")
	*xml = cardXML(first + "</gpu></log>")
	check(t, s.CollectOnce(ctx, now))
	*xml = both
	restarted := Scheduler{Store: s.Store, Broker: s.Broker, Host: s.Host, Instances: s.Instances, List: s.List, Properties: s.Properties}
	check(t, restarted.CollectOnce(ctx, now.Add(2*time.Second)))
	var owner string
	check(t, s.Store.DB().QueryRow(`SELECT object_id FROM series JOIN samples_2s ON series.id=series_id WHERE ts=1000`).Scan(&owner))
	if owner != "1" {
		t.Fatal("重启后旧下标的样本被新卡认领", owner)
	}
}

func TestGPUStableIDMigrationMergesConflictingMinutes(t *testing.T) {
	s, _ := gpuScheduler(t)
	ctx, db := t.Context(), s.Store
	old, err := db.EnsureSeries(ctx, "gpu", "0", "vram_used_bytes")
	check(t, err)
	target, err := db.EnsureSeries(ctx, "gpu", "A", "vram_used_bytes")
	check(t, err)
	check(t, db.InsertSamples2s(ctx, []store.Sample2s{
		{SeriesID: old, TS: 1000, Value: new(100.0)},
		{SeriesID: old, TS: 2000, Value: new(10.0)},
		{SeriesID: old, TS: 4000, Value: new(80.0)},
		{SeriesID: target, TS: 4000, Value: new(30.0)},
	}))
	check(t, db.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO gpu_scope_changes(ts) VALUES(2000);
 INSERT INTO samples_1m(series_id,ts_min,sum,avg,max,count) VALUES (?,60000,24,12,16,2),(?,60000,6,6,6,1)`, old, target)
		return err
	}))
	check(t, (&Aggregator{Store: db}).RollupMinute(ctx, 0))
	check(t, s.CollectOnce(ctx, time.Now()))
	var count int
	var avg, peak, sum float64
	check(t, db.DB().QueryRow(`SELECT count(*),avg(value),max(value) FROM samples_2s WHERE series_id=? AND ts>=2000 AND ts<60000`, target).Scan(&count, &avg, &peak))
	if count != 2 || avg != 20 || peak != 30 {
		t.Fatal("秒级样本未去重", count, avg, peak)
	}
	check(t, db.DB().QueryRow(`SELECT count,avg,max FROM samples_1m WHERE series_id=? AND ts_min=0`, target).Scan(&count, &avg, &peak))
	if count != 2 || avg != 20 || peak != 30 {
		t.Fatal("分钟值未按切点和去重结果重算", count, avg, peak)
	}
	check(t, db.DB().QueryRow(`SELECT count,avg,max,sum FROM samples_1m WHERE series_id=? AND ts_min=60000`, target).Scan(&count, &avg, &peak, &sum))
	if count != 3 || avg != 10 || peak != 16 || sum != 30 {
		t.Fatal("没有秒级明细的分钟未加权合并", count, avg, peak, sum)
	}
}

func TestGPUStableIDMigrationPreservesMinutesAfterPartialCleanup(t *testing.T) {
	s, _ := gpuScheduler(t)
	db, ctx := s.Store, t.Context()
	old, err := db.EnsureSeries(ctx, "gpu", "0", "power_watts")
	check(t, err)
	target, err := db.EnsureSeries(ctx, "gpu", "A", "power_watts")
	check(t, err)
	for i, partial := range []int64{old, target} {
		start := int64(i) * minuteMS
		check(t, db.InsertSamples2s(ctx, []store.Sample2s{
			{SeriesID: partial, TS: start + 1000, Value: new(500.0)},
			{SeriesID: old, TS: start + 2000, Value: new(10.0)}, {SeriesID: old, TS: start + 4000, Value: new(30.0)},
			{SeriesID: target, TS: start + 2000, Value: new(20.0)}, {SeriesID: target, TS: start + 6000, Value: new(60.0)},
		}))
		check(t, db.Write(ctx, func(tx *sql.Tx) error {
			_, err := tx.Exec(`INSERT INTO gpu_scope_changes VALUES(?)`, start+2000)
			return err
		}))
		check(t, (&Aggregator{Store: db}).RollupMinute(ctx, start))
		check(t, db.Write(ctx, func(tx *sql.Tx) error {
			_, err := tx.Exec(`DELETE FROM samples_2s WHERE series_id=? AND ts=?`, partial, start+2000)
			return err
		}))
	}
	check(t, s.CollectOnce(ctx, time.Now()))
	var n int
	check(t, db.DB().QueryRow(`SELECT count(*) FROM samples_1m WHERE series_id=? AND count=4 AND avg=30 AND max=60`, target).Scan(&n))
	if n != 2 {
		t.Fatal("一侧秒级明细不全时应保留两侧的加权分钟值", n)
	}
}

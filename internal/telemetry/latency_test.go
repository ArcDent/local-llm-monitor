package telemetry

import (
	"context"
	"database/sql"
	"encoding/json"
	"math"
	"reflect"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/store"
)

func useFramework(t *testing.T, db *store.Store, kind string) {
	t.Helper()
	check(t, db.Write(t.Context(), func(tx *sql.Tx) error {
		if _, err := tx.Exec(`INSERT INTO framework_versions(id,framework) VALUES('version',?)`, kind); err != nil {
			return err
		}
		_, err := tx.Exec(`UPDATE instances SET framework_version_id='version' WHERE id='i'`)
		return err
	}))
}

func TestStrataLatencyNoQueue(t *testing.T) {
	for _, kind := range []string{"strata", "vllm"} {
		t.Run(kind, func(t *testing.T) {
			ctx, db := t.Context(), openStore(t)
			s := Scheduler{Store: db, Broker: NewEventBroker(db)}
			ch, stop := s.Broker.Subscribe("s", "local", 1)
			defer stop()
			var st instanceState
			for n := range 2 {
				sample := InstanceSample{InstanceID: "i", TS: int64(n+1) * 2000}
				body := nativeText("vllm:", n, false)
				if kind == "strata" {
					responses := map[string]string{
						"/health": `{"loaded":true}`, "/slots": `[]`,
						"/v1/telemetry":              `{"rates":{"output_tokens_server_counter":0}}`,
						"/metrics?format=prometheus": body + "vllm:prefix_cache_hits_total 0\nstrata:totals_decode_seconds_total 0\n",
					}
					check(t, st.collectStrata(func(path string) ([]byte, error) { return []byte(responses[path]), nil }, "a", &sample))
				} else {
					check(t, st.collectNative([]byte(body), kind, "a", &sample))
				}
				if n == 1 {
					check(t, s.record(ctx, HostSample{TS: sample.TS}, []InstanceSample{sample}, LiveGPUSnapshot{}))
				}
			}
			want := kind == "strata"
			if ev := <-ch; len(ev.Latency) != 1 || ev.Latency[0].TTFTP50 == nil || ev.Latency[0].TTFTNoQueue != want {
				t.Fatal("实时延迟标记不符", ev.Latency)
			}
			var noQueue bool
			check(t, db.DB().QueryRow(`SELECT ttft_no_queue FROM latency_1m WHERE instance_id='i' AND ts_min=0`).Scan(&noQueue))
			if noQueue != want {
				t.Fatal("分钟行的延迟标记不符", noQueue)
			}
			checkHistory := func(span string) {
				t.Helper()
				r, err := (&QueryService{Store: db}).QueryRange(ctx, RangeQuery{Range: span, EndTS: minuteMS, MaxPoints: 1})
				check(t, err)
				if len(r.Latency) != 1 || r.Latency[0].TTFTNoQueue != want {
					t.Fatal(span, r.Latency)
				}
			}
			checkHistory("15m")
			checkHistory("24h")
			// 同一分钟内换过框架，短窗口只显示原生桶，不能沿用逐请求记录的标记。
			check(t, db.InsertRequest(ctx, store.Request{InstanceID: "i", InvocationID: "llama", TaskID: 1, FinishedTS: 1000, TTFTMs: new(8.0), TTFTNoQueue: true}))
			check(t, (&Aggregator{Store: db}).RollupMinute(ctx, 0))
			checkHistory("1h")
		})
	}
}

func TestNativeSchedulerLatency(t *testing.T) {
	s, _ := gpuScheduler(t)
	ctx, db := t.Context(), s.Store
	useFramework(t, db, "vllm")
	inst := testInstance()
	inst.Config.FrameworkVersionID = "version"
	s.List = func(context.Context, bool) ([]instance.Instance, error) { return []instance.Instance{inst}, nil }
	var body string
	s.Instances.d.Transport = metricsTransport(t, &body)
	ch, stop := s.Broker.Subscribe("s", "local", 1)
	defer stop()
	base := time.Now().Add(-5 * time.Minute).Truncate(time.Minute).UnixMilli()
	tick := func(sec int64, text string) Event {
		t.Helper()
		body = text
		check(t, s.CollectOnce(ctx, time.UnixMilli(base+sec*1000)))
		ev := <-ch
		if len(ev.Unavailable) != 0 {
			t.Fatal(ev.Unavailable)
		}
		return ev
	}
	first := tick(2, nativeText("vllm:", 4, false))
	if len(first.Latency) != 0 {
		t.Fatal(first.Latency)
	}
	if kind, ok := s.frameworks.Load("version"); !ok || kind != "vllm" {
		t.Fatal("未缓存已登记框架版本", kind)
	}
	one := tick(4, nativeText("vllm:", 5, false))
	if len(one.Latency) != 1 || one.Latency[0].TS != base {
		t.Fatal(one.Latency)
	}
	checkNativePoint(t, one.Latency[0], 100, 190)
	two := tick(6, strings.Replace(nativeText("vllm:", 6, false), `le="0.1"} 6`, `le="0.1"} 7`, 1))
	checkNativePoint(t, two.Latency[0], 200.0/3, 180)
	data, err := json.Marshal(two)
	check(t, err)
	if !strings.Contains(string(data), `"Latency":[`) || !strings.Contains(string(data), `"ITLP95LowerBound":true`) || strings.Contains(string(data), "TTFTP50LowerBound") {
		t.Fatal(string(data))
	}
	three := tick(62, nativeText("vllm:", 7, false))
	checkNativePoint(t, three.Latency[0], 150, 195)
	if three.Latency[0].TS != base+minuteMS {
		t.Fatal(three.Latency)
	}
	check(t, db.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO instances(id,unit_name) VALUES('other','llm-other.service')`)
		return err
	}))
	check(t, db.InsertRequest(ctx, store.Request{InstanceID: "other", InvocationID: "a", TaskID: 1, FinishedTS: base + 3500, TTFTMs: new(8.0), TTFTNoQueue: true}))
	a := Aggregator{Store: db}
	for _, ts := range []int64{base, base, base + minuteMS} {
		check(t, a.RollupMinute(ctx, ts))
	}
	var raw string
	var count int
	var noQueue bool
	check(t, db.DB().QueryRow(`SELECT json_extract(ttft_buckets_json,'$.native'),count,ttft_no_queue FROM latency_1m WHERE instance_id='i' AND ts_min=?`, base).Scan(&raw, &count, &noQueue))
	if raw != `{"bounds":[100,200],"counts":[3,1],"inf":0}` || count != 10 || noQueue {
		t.Fatal(raw, count, noQueue)
	}
	events, err := s.Broker.Backfill(ctx, base+4500)
	check(t, err)
	var latency []LatencyPoint
	for _, e := range events {
		if len(e.Latency) != 0 && len(e.Metrics) == 0 {
			t.Fatal("补查延迟未挂到采样事件", e)
		}
		latency = append(latency, e.Latency...)
	}
	if !reflect.DeepEqual(latency, []LatencyPoint{two.Latency[0], three.Latency[0]}) {
		t.Fatal(latency)
	}
	q := QueryService{Store: db}
	for _, span := range []string{"15m", "1h", "24h"} {
		r, err := q.QueryRange(ctx, RangeQuery{Range: span, EndTS: base + 2*minuteMS + 1234, MaxPoints: 1})
		check(t, err)
		if span == "24h" {
			if len(r.Latency) != 2 || *r.Latency[1].TTFTP50 != 8 || !r.Latency[1].TTFTNoQueue {
				t.Fatal(r.Latency)
			}
			checkNativePoint(t, r.Latency[0], 100, 190)
		} else if !reflect.DeepEqual(r.Latency, latency) || len(r.Requests) != 1 {
			t.Fatal(r.Latency, r.Requests)
		}
		var speed *float64
		for _, series := range r.Series {
			if series.ObjectID == "i" && series.Metric == "generation_speed" {
				speed = series.Points[0].Value
			}
		}
		if speed == nil || *speed != 50 {
			t.Fatal("历史生成速度不符", span, speed)
		}
	}
	check(t, a.CleanupExpired(ctx, time.UnixMilli(base+minuteMS).Add(30*24*time.Hour), 10))
	var remaining int64
	check(t, db.DB().QueryRow(`SELECT count(*),min(ts_min) FROM latency_1m`).Scan(&count, &remaining))
	if count != 1 || remaining != base+minuteMS {
		t.Fatal(count, remaining)
	}
}

func TestNativeAndLegacySameTimeBucket(t *testing.T) {
	ctx, db := t.Context(), openStore(t)
	check(t, db.InsertRequest(ctx, store.Request{InstanceID: "i", InvocationID: "a", TaskID: 1, FinishedTS: 500, TTFTMs: new(8.0), TTFTNoQueue: true}))
	check(t, (&Aggregator{Store: db}).RollupMinute(ctx, 0))
	s := Scheduler{Store: db, Broker: NewEventBroker(db)}
	delta := &NativeHistogram{Bounds: []float64{4, 8}, Counts: []int64{0, 3}}
	check(t, s.record(ctx, HostSample{TS: minuteMS + 2000}, []InstanceSample{{InstanceID: "i", TTFTDelta: delta}}, LiveGPUSnapshot{}))
	q := QueryService{Store: db}
	for _, span := range []string{"15m", "24h"} {
		r, err := q.QueryRange(ctx, RangeQuery{Range: span, MaxPoints: 1, EndTS: 900000})
		check(t, err)
		if len(r.Latency) != 1 {
			t.Fatalf("%s 缺少混合分布: %+v", span, r.Latency)
		}
		p := r.Latency[0]
		if span == "15m" {
			if p.TS != minuteMS || p.TTFTNoQueue || *p.TTFTP50 != 6 || math.Abs(*p.TTFTP95-7.8) > 1e-9 || len(r.Requests) != 1 {
				t.Fatal("短窗口的原生桶不应混入上一分钟的逐请求摘要", p)
			}
			continue
		}
		if !p.TTFTNoQueue || *p.TTFTP50 != 6 || math.Abs(*p.TTFTP95-7.8) > 1e-9 || p.ITLP50 != nil {
			t.Fatal(p)
		}
	}
}

func TestRollupPreservesNativeLatencyInSameMinute(t *testing.T) {
	ctx, db := t.Context(), openStore(t)
	s := Scheduler{Store: db, Broker: NewEventBroker(db)}
	delta := &NativeHistogram{Bounds: []float64{10}, Counts: []int64{2}}
	check(t, s.record(ctx, HostSample{TS: 62000}, []InstanceSample{{InstanceID: "i", ITLDelta: delta}}, LiveGPUSnapshot{}))
	check(t, db.InsertRequest(ctx, store.Request{InstanceID: "i", InvocationID: "a", TaskID: 1, FinishedTS: 61000, TTFTMs: new(8.0), TTFTNoQueue: true}))
	a := Aggregator{Store: db}
	check(t, a.CleanupExpired(ctx, time.Unix(2*86400, 0), 1))
	var n int
	check(t, db.DB().QueryRow(`SELECT count(*) FROM requests`).Scan(&n))
	if n != 1 {
		t.Fatal("原生直方图的计数不能放行未汇总的请求")
	}
	for range 2 {
		check(t, a.RollupMinute(ctx, minuteMS))
	}
	var native, requests int
	check(t, db.DB().QueryRow(`SELECT json_extract(itl_buckets_json,'$.native.counts[0]'),json_extract(ttft_buckets_json,'$.request_count') FROM latency_1m WHERE instance_id='i' AND ts_min=60000`).Scan(&native, &requests))
	if native != 2 || requests != 1 {
		t.Fatal(native, requests)
	}
	r, err := (&QueryService{Store: db}).QueryRange(ctx, RangeQuery{Range: "15m", EndTS: 93567, MaxPoints: 450})
	check(t, err)
	if len(r.Requests) != 1 || len(r.Latency) != 1 || r.Latency[0].TS != minuteMS || *r.Latency[0].ITLP50 != 5 || r.Latency[0].TTFTP50 != nil || r.Latency[0].TTFTNoQueue {
		t.Fatal(r.Requests, r.Latency)
	}
}

func TestLatencySourcesSurviveFrameworkChangeAndCleanup(t *testing.T) {
	ctx, db := t.Context(), openStore(t)
	base := time.Now().Add(-5 * time.Minute).Truncate(time.Minute).UnixMilli()
	s := Scheduler{Store: db, Broker: NewEventBroker(db)}
	a, q := Aggregator{Store: db}, QueryService{Store: db}
	insert := func(task int64) {
		t.Helper()
		check(t, db.InsertRequest(ctx, store.Request{InstanceID: "i", InvocationID: "llama", TaskID: task, FinishedTS: base + task,
			TTFTMs: new(2.0), ITLMs: new(0.25), TTFTNoQueue: true}))
	}
	cleanup := func(want int) {
		t.Helper()
		check(t, a.CleanupExpired(ctx, time.UnixMilli(base).Add(48*time.Hour), 1))
		var got int
		check(t, db.DB().QueryRow(`SELECT count(*) FROM requests`).Scan(&got))
		if got != want {
			t.Fatalf("清理后应保留 %d 条请求，实际 %d 条", want, got)
		}
	}
	insert(1)
	check(t, a.RollupMinute(ctx, base))
	ch, stop := s.Broker.Subscribe("s", "local", 1)
	defer stop()
	for i := range 2 {
		sample := InstanceSample{InstanceID: "i", TTFTDelta: &NativeHistogram{Bounds: []float64{4, 8}, Counts: []int64{0, 1}},
			ITLDelta: &NativeHistogram{Bounds: []float64{1, 2}, Counts: []int64{0, 1}}}
		check(t, s.record(ctx, HostSample{TS: base + int64(i+1)*2000}, []InstanceSample{sample}, LiveGPUSnapshot{}))
		ev := <-ch
		if len(ev.Latency) != 1 || *ev.Latency[0].TTFTP50 != 6 || *ev.Latency[0].ITLP50 != 1.5 || ev.Latency[0].TTFTNoQueue {
			t.Fatal("实时延迟混入了逐请求摘要", ev.Latency)
		}
	}
	r, err := q.QueryRange(ctx, RangeQuery{Range: "24h", EndTS: base + minuteMS, MaxPoints: 1})
	check(t, err)
	if len(r.Latency) != 1 || *r.Latency[0].TTFTP50 != 5 || *r.Latency[0].ITLP50 != 1.25 || !r.Latency[0].TTFTNoQueue {
		t.Fatal("写入原生桶后应保留先前的逐请求摘要", r.Latency)
	}
	insert(2)
	cleanup(2)
	for range 2 {
		check(t, a.RollupMinute(ctx, base))
	}
	for _, span := range []string{"15m", "1h"} {
		r, err := q.QueryRange(ctx, RangeQuery{Range: span, EndTS: base + minuteMS, MaxPoints: 1})
		check(t, err)
		if len(r.Requests) != 2 || len(r.Latency) != 1 || *r.Latency[0].TTFTP50 != 6 || *r.Latency[0].ITLP50 != 1.5 || r.Latency[0].TTFTNoQueue {
			t.Fatal(span, r.Requests, r.Latency)
		}
	}
	events, err := s.Broker.Backfill(ctx, base)
	check(t, err)
	last := events[len(events)-1]
	if len(last.Latency) != 1 || *last.Latency[0].TTFTP50 != 6 || last.Latency[0].TTFTNoQueue {
		t.Fatal("实时补查重复统计了逐请求摘要", last.Latency)
	}
	cleanup(0)
	for _, span := range []string{"24h", "7d", "30d"} {
		r, err := q.QueryRange(ctx, RangeQuery{Range: span, EndTS: base + minuteMS, MaxPoints: 1})
		check(t, err)
		if len(r.Latency) != 1 || len(r.Requests) != 0 {
			t.Fatal(span, r.Latency, r.Requests)
		}
		p := r.Latency[0]
		if !p.TTFTNoQueue || *p.TTFTP50 != 2 || *p.ITLP50 != 0.25 || math.Abs(*p.TTFTP95-7.6) > 1e-9 || math.Abs(*p.ITLP95-1.9) > 1e-9 {
			t.Fatal("长窗口应合并两条请求和两个原生样本", span, p)
		}
	}
}

func TestLegacyLatencySourcesAndCleanup(t *testing.T) {
	ctx, db := t.Context(), openStore(t)
	for _, ts := range []int64{1000, minuteMS + 1000} {
		check(t, db.InsertRequest(ctx, store.Request{InstanceID: "i", InvocationID: "a", TaskID: ts, FinishedTS: ts, TTFTMs: new(2.0)}))
	}
	check(t, db.Write(ctx, func(tx *sql.Tx) error {
		const counts = `[0,1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]`
		_, err := tx.Exec(`INSERT INTO latency_1m(instance_id,ts_min,ttft_buckets_json,itl_buckets_json,ttft_no_queue,count) VALUES
 ('i',0,?,?,1,1),('i',60000,'{"bounds":[4,8],"counts":[0,10],"inf":0}',NULL,0,10)`, counts, counts)
		return err
	}))
	a := Aggregator{Store: db}
	check(t, a.CleanupExpired(ctx, time.Unix(2*86400, 0), 1))
	r, err := (&QueryService{Store: db}).QueryRange(ctx, RangeQuery{Range: "15m", EndTS: 900000, MaxPoints: 450})
	check(t, err)
	if len(r.Requests) != 1 || r.Requests[0].FinishedTS != minuteMS+1000 {
		t.Fatal("旧版原生桶不能放行删除，旧版逐请求数组可以", r.Requests)
	}
	if len(r.Latency) != 2 || *r.Latency[0].TTFTP50 != 2 || *r.Latency[0].ITLP50 != 0.25 || !r.Latency[0].TTFTNoQueue || *r.Latency[1].TTFTP50 != 6 {
		t.Fatal("无法读取旧版延迟数据", r.Latency)
	}
}

func TestLongLatencyBucketsAlignWithSeries(t *testing.T) {
	ctx, db := t.Context(), openStore(t)
	id, err := db.EnsureSeries(ctx, "instance", "i", "cpu_pct")
	check(t, err)
	for _, ts := range []int64{minuteMS, 3 * minuteMS} {
		check(t, db.InsertSamples2s(ctx, []store.Sample2s{{SeriesID: id, TS: ts, Value: new(10.0)}}))
		check(t, db.InsertRequest(ctx, store.Request{InstanceID: "i", InvocationID: "a", TaskID: ts, FinishedTS: ts, TTFTMs: new(2.0)}))
		check(t, (&Aggregator{Store: db}).RollupMinute(ctx, ts))
	}
	for _, tc := range []struct {
		maxPoints int
		step      int64
		indices   [2]int
	}{{720, 2 * minuteMS, [2]int{0, 1}}, {1440, minuteMS, [2]int{0, 2}}} {
		r, err := (&QueryService{Store: db}).QueryRange(ctx, RangeQuery{Range: "24h", EndTS: 86400000 + 1234, MaxPoints: tc.maxPoints})
		check(t, err)
		if len(r.Series) != 1 || len(r.Latency) != 2 || r.StepMs != tc.step || r.StartTS != 1234 {
			t.Fatal(r.StartTS, r.StepMs, r.Latency)
		}
		for i, p := range r.Latency {
			metric := r.Series[0].Points[tc.indices[i]]
			if p.TS < r.StartTS || p.TS != metric.TS || metric.Missing {
				t.Fatal("长窗口延迟应与序列共用分桶起点", r.StepMs, p.TS, metric)
			}
		}
	}
}

func TestNativeLatencyWriteIsAtomic(t *testing.T) {
	ctx, db := t.Context(), openStore(t)
	check(t, db.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO latency_1m(instance_id,ts_min,ttft_buckets_json) VALUES('i',0,'{')`)
		return err
	}))
	s := Scheduler{Store: db, Broker: NewEventBroker(db)}
	ch, stop := s.Broker.Subscribe("s", "local", 1)
	defer stop()
	delta := &NativeHistogram{Bounds: []float64{10}, Counts: []int64{2}}
	if err := s.record(ctx, HostSample{TS: 2000}, []InstanceSample{{InstanceID: "i", ITLDelta: delta}}, LiveGPUSnapshot{}); err == nil {
		t.Fatal("损坏的旧行被覆盖")
	}
	var count int
	check(t, db.DB().QueryRow(`SELECT count(*) FROM samples_2s`).Scan(&count))
	if count != 0 || len(ch) != 0 {
		t.Fatal("直方图写入失败后仍提交或推送了采样", count, len(ch))
	}
}

func TestSchedulerRequestIDsAfterCleanup(t *testing.T) {
	s, _ := gpuScheduler(t)
	db := s.Store
	ctx := t.Context()
	base := time.Now().Add(-time.Minute).UnixMilli()
	insert := func(id, ts int64) {
		t.Helper()
		_, err := db.DB().Exec(`INSERT INTO requests(id,instance_id,invocation_id,task_id,finished_ts) VALUES(?, 'i','inv',?,?)`, id, id, ts)
		check(t, err)
	}
	insert(900, base)
	check(t, s.record(ctx, HostSample{TS: base + 4000}, nil, LiveGPUSnapshot{}))
	if s.lastRequestID != 900 {
		t.Fatal(s.lastRequestID)
	}
	_, err := db.DB().Exec("DELETE FROM requests")
	check(t, err)
	ch, stop := s.Broker.Subscribe("test", "local", 4)
	defer stop()
	insert(1, base+1000)
	check(t, s.record(ctx, HostSample{TS: base + 6000}, nil, LiveGPUSnapshot{}))
	ev := <-ch
	if len(ev.Requests) != 1 || ev.Requests[0].TaskID != 1 {
		t.Fatal(ev.Requests)
	}
	check(t, s.record(ctx, HostSample{TS: base + 8000}, nil, LiveGPUSnapshot{}))
	if ev = <-ch; len(ev.Requests) != 0 {
		t.Fatal(ev.Requests)
	}
}

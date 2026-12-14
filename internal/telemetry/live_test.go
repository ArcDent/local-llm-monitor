package telemetry

import (
	"context"
	"net/http"
	"testing"
	"time"

	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/systemd"
)

func TestBrokerBackfillAndRevocation(t *testing.T) {
	db := openStore(t)
	b := NewEventBroker(db)
	ctx := t.Context()
	ch, stop := b.Subscribe("a", "local", 1)
	defer stop()
	remote, closeRemote := b.Subscribe("a", "remote", 1)
	defer closeRemote()
	b.Publish(Event{TS: 1})
	b.DisconnectGeneration("local", 2)
	if _, ok := <-ch; ok {
		t.Fatal("旧连接仍能读到事件")
	}
	old, unsub := b.Subscribe("b", "local", 1)
	defer unsub()
	if _, ok := <-old; ok {
		t.Fatal("旧代次重连成功")
	}
	if (<-remote).TS != 1 {
		t.Fatal("远程连接受影响")
	}
	id, err := db.EnsureSeries(ctx, "host", "host", "cpu_pct")
	check(t, err)
	now := time.Now().UnixMilli()
	expired := now - 2*time.Hour.Milliseconds()
	check(t, db.InsertSamples2s(ctx, []store.Sample2s{{SeriesID: id, TS: expired, Value: new(1.0)}, {SeriesID: id, TS: now - 4000, Value: new(1.0)}, {SeriesID: id, TS: now - 2000, Missing: true}, {SeriesID: id, TS: now, Value: new(4.0)}}))
	for n, ts := range []int64{expired, now - 65000, now - 64000, now - 2000} {
		check(t, db.InsertRequest(ctx, store.Request{InstanceID: "i", InvocationID: "a", TaskID: int64(n), FinishedTS: ts, TTFTMs: new(2.0)}))
	}
	events, err := b.Backfill(ctx, now-4000)
	check(t, err)
	if len(events) != 3 || events[0].TS != now-64000 || len(events[0].Requests) != 1 || len(events[1].Requests) != 1 || !events[1].Metrics[0].Missing || *events[2].Metrics[0].Value != 4 {
		t.Fatal(events)
	}
	events, err = b.Backfill(ctx, 0)
	check(t, err)
	if len(events) != 5 || events[0].TS != now-65000 {
		t.Fatal(events)
	}
}

func TestSchedulerConcurrentSamplesAndMissingSeries(t *testing.T) {
	root := t.TempDir()
	put(t, root, "meminfo", "MemTotal: 100 kB\nMemAvailable: 30 kB\n")
	put(t, root, "stat", "cpu 1 0 0 4\n")
	put(t, root, "cgroup.procs", "4101\n")
	db := openStore(t)
	b := NewEventBroker(db)
	ch, cancel := b.Subscribe("s", "local", 2)
	defer cancel()
	l := &llama{totals: []int{0}}
	s := Scheduler{Store: db, Broker: b, Host: NewHostCollector(HostCollectorDeps{ProcRoot: root, SysRoot: root, Runner: &gpuRunner{}}),
		Instances: NewInstanceCollector(InstanceCollectorDeps{CgroupRoot: root, Transport: transport(func(r *http.Request) *http.Response { return l.serve(r) })}),
		List: func(context.Context, bool) ([]instance.Instance, error) {
			return []instance.Instance{testInstance()}, nil
		},
		Properties: func(context.Context, string) (systemd.UnitProperties, error) {
			return systemd.UnitProperties{ActiveState: "active", ControlGroup: "/", InvocationID: "a"}, nil
		},
	}
	ctx := t.Context()
	base := time.Now().Add(-time.Minute).Truncate(time.Minute)
	check(t, s.CollectOnce(ctx, base.Add(2*time.Second)))
	<-ch
	check(t, db.InsertRequest(ctx, store.Request{InstanceID: "i", InvocationID: "a", TaskID: 1, FinishedTS: base.UnixMilli() + 1900, TTFTMs: new(8.0)}))
	l.totals = []int{80}
	check(t, s.CollectOnce(ctx, base.Add(4*time.Second)))
	ev := <-ch
	events, err := b.Backfill(ctx, base.UnixMilli()+2000)
	check(t, err)
	if len(ev.Requests) != 1 || ev.TS != base.UnixMilli()+4000 || len(events) != 2 || len(events[0].Requests) != 1 || len(ev.Metrics) != len(events[1].Metrics) {
		t.Fatal(ev, events)
	}
	want := map[string]float64{"generation_speed": 20, "generation_throughput": 40, "other_vram_bytes": 768 << 20, "vram_bytes": 3072 << 20, "memory_used_bytes": 70 << 10}
	for _, m := range events[1].Metrics {
		if v, ok := want[m.Metric]; ok && m.Value != nil && *m.Value == v {
			delete(want, m.Metric)
		}
	}
	if len(want) != 0 {
		t.Fatal(want)
	}
	q := QueryService{Store: db}
	r, err := q.QueryRange(ctx, RangeQuery{Range: "15m", EndTS: base.UnixMilli() + 900000, MaxPoints: 450})
	check(t, err)
	for _, series := range r.Series {
		if series.ObjectType == "instance" && series.Metric == "cpu_pct" && series.Points[1].Missing {
			return
		}
	}
	t.Fatal("全缺失序列丢失")
}

func TestSchedulerRecoversUnfinishedMinute(t *testing.T) {
	db := openStore(t)
	root := t.TempDir()
	put(t, root, "meminfo", "MemTotal: 3 kB\nMemAvailable: 1 kB\n")
	put(t, root, "stat", "cpu 1 0 1 1\n")
	scheduler := func() *Scheduler {
		return &Scheduler{Store: db, Broker: NewEventBroker(db), Host: NewHostCollector(HostCollectorDeps{ProcRoot: root, SysRoot: root, Runner: &gpuRunner{}}), List: func(context.Context, bool) ([]instance.Instance, error) { return nil, nil }}
	}
	ts := time.Now().Add(-10 * time.Minute).Truncate(time.Minute)
	check(t, scheduler().CollectOnce(t.Context(), ts))
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- scheduler().Run(ctx) }()
	var n int
	for ctx.Err() == nil {
		check(t, db.DB().QueryRow("SELECT count(*) FROM samples_1m WHERE ts_min=?", ts.UnixMilli()).Scan(&n))
		if n > 0 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	cancel()
	<-done
	if n == 0 {
		t.Fatal("重启前最后一分钟未合并")
	}
}

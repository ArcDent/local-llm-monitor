package api

import (
	"database/sql"
	"encoding/json"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/telemetry"
)

func TestMachineIDConcurrent(t *testing.T) {
	s, _ := fixture(t)
	var wg sync.WaitGroup
	ids := make([]string, 24)
	for i := range ids {
		wg.Go(func() {
			var err error
			ids[i], err = s.machineID(t.Context())
			if err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	id, err := s.Store.GetSetting(t.Context(), "machine_id")
	check(t, err)
	if !regexp.MustCompile(`^[a-f0-9]{32}$`).MatchString(id) || slices.ContainsFunc(ids, func(got string) bool { return got != id }) {
		t.Fatal(id, ids)
	}
	for _, path := range []string{"/api/v1/info", settingsPath} {
		if expect(t, call(New(s.Deps).Control(), "GET", path, "", "", "ctl"), 200, "")["machine_id"] != id {
			t.Fatal(path)
		}
	}
}

type report struct {
	CheckedAt      int64 `json:"checked_at"`
	Complete       bool
	Alerts, Recent []alert
}

func readReport(t *testing.T, s *Server) report {
	t.Helper()
	w := call(s.Control(), "GET", "/api/v1/alerts", "", "", "ctl")
	var r report
	check(t, json.Unmarshal(w.Body.Bytes(), &r))
	if w.Code != 200 || r.Alerts == nil || r.Recent == nil {
		t.Fatal(w.Body.String())
	}
	return r
}
func sample(t *testing.T, s *Server, ts int64, count float64) report {
	t.Helper()
	id, err := s.Store.EnsureSeries(t.Context(), "instance", "i1", "requests_queued")
	check(t, err)
	check(t, s.Store.InsertSamples2s(t.Context(), []store.Sample2s{{SeriesID: id, TS: ts, Value: &count}}))
	check(t, s.checkAlerts(t.Context(), ts))
	return readReport(t, s)
}

func fillQueue(t *testing.T, s *Server, start, end int64) {
	t.Helper()
	id, err := s.Store.EnsureSeries(t.Context(), "instance", "i1", "requests_queued")
	check(t, err)
	count := 3.0
	var samples []store.Sample2s
	for ts := start + maxSampleAge; ts < end; ts += maxSampleAge {
		samples = append(samples, store.Sample2s{SeriesID: id, TS: ts, Value: &count})
	}
	check(t, s.Store.InsertSamples2s(t.Context(), samples))
}

func TestQueueEpisodes(t *testing.T) {
	s, m := fixture(t)
	m.properties.ActiveState = "active"
	start := time.Now().UnixMilli()
	if r := readReport(t, s); r.Complete || r.CheckedAt != 0 {
		t.Fatal(r)
	}
	sample(t, s, start, 3)
	fillQueue(t, s, start, start+29999)
	if r := sample(t, s, start+29999, 3); !r.Complete || len(r.Alerts) != 0 {
		t.Fatal(r)
	}
	a := sample(t, s, start+30000, 3).Alerts[0]
	if a.ID == "" || a.Kind != "queue" || a.InstanceID != "i1" || a.InstanceName != "demo" || a.Since != start || a.Text != "3 个请求正在排队，已持续 30 秒" {
		t.Fatal(a)
	}
	s = New(s.Deps)
	fillQueue(t, s, start+30000, start+120000)
	if got := sample(t, s, start+120000, 4).Alerts[0]; got.ID != a.ID || got.Since != a.Since || got.Text != "4 个请求正在排队，已持续 2 分钟" {
		t.Fatal(got)
	}
	now := start + alertWindow + 1
	fillQueue(t, s, start+120000, now)
	if got := sample(t, s, now, 1).Alerts[0]; got.ID != a.ID || got.Since != a.Since {
		t.Fatal(got)
	}
	m.err = systemd.ErrDisconnected
	if r := sample(t, s, now+1, 0); r.Complete || len(r.Recent) != 0 || r.Alerts[0].ID != a.ID {
		t.Fatal(r)
	}
	m.err = nil
	r := sample(t, s, now+2, 0)
	if len(r.Alerts) != 0 || r.Recent[0].ID != a.ID || r.Recent[0].EndedAt != now+2 {
		t.Fatal(r)
	}
	s = New(s.Deps)
	sample(t, s, now+3, 1)
	fillQueue(t, s, now+3, now+30003)
	r = sample(t, s, now+30003, 1)
	if r.Alerts[0].ID == a.ID || r.Recent[0].ID != a.ID {
		t.Fatal(r)
	}
	check(t, s.Store.Write(t.Context(), func(tx *sql.Tx) error {
		_, err := tx.Exec(`UPDATE instances SET deleted_at=1 WHERE id='i1'`)
		return err
	}))
	var count int
	check(t, s.Store.DB().QueryRow("SELECT count(*) FROM alerts").Scan(&count))
	if count != 0 {
		t.Fatal(count)
	}
}

func TestQueueNeverMeasured(t *testing.T) {
	s, _ := fixture(t)
	now := time.Now().UnixMilli()
	for _, metric := range []string{"requests_processing", "requests_queued"} {
		id, err := s.Store.EnsureSeries(t.Context(), "instance", "i1", metric)
		check(t, err)
		check(t, s.Store.InsertSamples2s(t.Context(), []store.Sample2s{{SeriesID: id, TS: now}}))
		check(t, s.checkAlerts(t.Context(), now))
		if r := readReport(t, s); !r.Complete || len(r.Alerts) != 0 {
			t.Fatal(metric, r)
		}
	}
	sample(t, s, now+1, 1)
	fillQueue(t, s, now+1, now+1+queueMS)
	a := sample(t, s, now+1+queueMS, 1).Alerts[0]
	now += 2 + queueMS + alertWindow
	id, err := s.Store.EnsureSeries(t.Context(), "instance", "i1", "requests_processing")
	check(t, err)
	check(t, s.Store.InsertSamples2s(t.Context(), []store.Sample2s{{SeriesID: id, TS: now}}))
	check(t, s.checkAlerts(t.Context(), now))
	if r := readReport(t, s); r.Complete || len(r.Alerts) != 1 || r.Alerts[0] != a {
		t.Fatal(r)
	}
}

func TestQueueMissingAndGaps(t *testing.T) {
	s, m := fixture(t)
	start := time.Now().UnixMilli()
	m.properties.StartedAt = start + 10000
	sample(t, s, start, 3)
	fillQueue(t, s, start, start+30000)
	if r := sample(t, s, start+30000, 3); len(r.Alerts) != 0 {
		t.Fatal("上次启动的排队时间被算了进来", r)
	}
	a := sample(t, s, start+40000, 3).Alerts[0]
	if a.Since != m.properties.StartedAt {
		t.Fatal(a)
	}
	queue, err := s.Store.EnsureSeries(t.Context(), "instance", "i1", "requests_queued")
	check(t, err)
	other, err := s.Store.EnsureSeries(t.Context(), "instance", "i1", "requests_processing")
	check(t, err)
	missing := func(series, ts int64) {
		t.Helper()
		check(t, s.Store.InsertSamples2s(t.Context(), []store.Sample2s{{SeriesID: series, TS: ts}}))
		check(t, s.checkAlerts(t.Context(), ts))
		if r := readReport(t, s); r.Complete || len(r.Recent) != 0 || len(r.Alerts) != 1 || r.Alerts[0] != a {
			t.Fatal(r)
		}
	}
	missing(queue, start+45000)
	if r := sample(t, s, start+50000, 4); !r.Complete || r.Alerts[0].ID != a.ID {
		t.Fatal(r)
	} else {
		a = r.Alerts[0]
	}
	missing(other, start+60001)
	if r := sample(t, s, start+60002, 1); !r.Complete || len(r.Alerts) != 0 || r.Recent[0].ID != a.ID {
		t.Fatal("采样中断后没有重新计时", r)
	}
}

func TestAlertBatches(t *testing.T) {
	st := instance.RuntimeStatus{UnitProperties: systemd.UnitProperties{InvocationID: "now", StartedAt: 61000}, FailedInvocationID: "failed"}
	if failureKey("i1", st).episode != "failed" {
		t.Fatal("没有采用失败那次的启动批次")
	}
	st.FailedInvocationID = ""
	if failureKey("i1", st).episode != "now" {
		t.Fatal("没有采用本次启动批次")
	}
	data := telemetry.RangeResponse{
		Latency:  []telemetry.LatencyPoint{{InstanceID: "i1", TS: 60000}, {InstanceID: "i1", TS: 120000}, {InstanceID: "i3", TS: 60000}},
		Requests: []store.Request{{InstanceID: "i2", InvocationID: "prev", FinishedTS: 62000}, {InstanceID: "i2", InvocationID: "now", FinishedTS: 63000}},
	}
	points := latencyPoints(data, map[string]instance.RuntimeStatus{"i1": st, "i2": st})
	for id, ts := range map[string]int64{"i1": 120000, "i2": 63000, "i3": 60000} {
		if len(points[id]) != 1 || points[id][0].TS != ts {
			t.Fatal(id, points)
		}
	}
}

func TestExitAlertSurvivesStatusReadFailure(t *testing.T) {
	s, m := fixture(t)
	now := time.Now().UnixMilli()
	m.properties.ActiveState = "inactive"
	m.observe("llm-demo.service", batch, "exited")
	a := sample(t, s, now, 0).Alerts[0]
	m.err = systemd.ErrDisconnected
	if r := sample(t, s, now+1, 0); r.Complete || len(r.Alerts) != 1 || r.Alerts[0] != a {
		t.Fatal(r)
	}
}

func TestExitEndsOnNextStopOrFailure(t *testing.T) {
	for _, reason := range []string{"requested", "exited", "failed"} {
		s, m := fixture(t)
		now := time.Now().UnixMilli()
		m.properties.ActiveState = "inactive"
		m.observe("llm-demo.service", batch, "exited")
		a := sample(t, s, now, 0).Alerts[0]
		m.observe("llm-demo.service", batch, "unknown")
		if r := sample(t, s, now+1, 0); len(r.Alerts) != 1 || r.Alerts[0] != a {
			t.Fatal(r)
		}
		switch reason {
		case "failed":
			m.properties.ActiveState = "failed"
		case "exited":
			m.properties.InvocationID = "next"
			m.observe("llm-demo.service", "next", reason)
		case "requested":
			m.observe("llm-demo.service", batch, reason)
		}
		check(t, s.checkAlerts(t.Context(), now+maxSampleAge+2))
		if r := readReport(t, s); len(r.Recent) != 1 || r.Recent[0].ID != a.ID || reason == "exited" && (len(r.Alerts) != 1 || r.Alerts[0].ID == a.ID) {
			t.Fatal(reason, r)
		}
	}
}

func TestFailureDuringRestart(t *testing.T) {
	s, m := fixture(t)
	now := time.Now().UnixMilli()
	m.properties.ActiveState = "failed"
	a := sample(t, s, now, 0).Alerts[0]
	if a.Kind != "failed" || !strings.Contains(a.Text, "显存不足") {
		t.Fatal(a)
	}
	m.properties.ActiveState = "activating"
	m.properties.InvocationID = "second"
	if r := sample(t, s, now+1, 0); r.Alerts[0] != a || len(r.Recent) != 0 {
		t.Fatal(r)
	}
	m.properties.ActiveState = "failed"
	check(t, s.checkAlerts(t.Context(), now+10002))
	if r := readReport(t, s); r.Complete || len(r.Alerts) != 2 || len(r.Recent) != 0 {
		t.Fatal(r)
	}
	r := sample(t, s, now+10003, 0)
	if len(r.Alerts) != 1 || r.Alerts[0].ID == a.ID || r.Recent[0].ID != a.ID {
		t.Fatal(r)
	}
	m.properties.InvocationID = "third"
	m.properties.NRestarts = 5
	if b := sample(t, s, now+10004, 0).Alerts[0]; b.Kind != "crash_loop" || b.Text != "自动重启 5 次后仍然失败" {
		t.Fatal(b)
	}
	m.properties = systemd.UnitProperties{ActiveState: "inactive"}
	if r := sample(t, s, now+10005, 0); len(r.Recent) != 3 || len(r.Alerts) != 0 {
		t.Fatal(r)
	}
	if r := sample(t, s, now+keepMS+10006, 0); len(r.Recent) != 0 {
		t.Fatal(r)
	}
}

func TestSlowAlertBoundaries(t *testing.T) {
	for _, tc := range []struct {
		usual, recent float64
		before        int
		age           int64
		want          bool
	}{
		{1200, 3000, 6, 1, false}, {1200, 3001, 6, 1, true}, {500, 2000, 6, 1, false}, {500, 2001, 6, 119999, true},
		{500, 2001, 6, 120000, false}, {500, 2001, 5, 1, false}, {0, 3000, 6, 1, false},
	} {
		points := make([]telemetry.Point, tc.before+5)
		for i := range points {
			v := 0.0
			if i >= 3 {
				v = tc.usual
			}
			if i >= tc.before {
				v = tc.recent
			}
			points[i] = telemetry.Point{TS: int64(i), Value: &v}
		}
		now := points[len(points)-1].TS + tc.age
		points = append(points, telemetry.Point{TS: now})
		if (slowAlert(points, now) != "") != tc.want {
			t.Error(tc)
		}
	}
	s, m := fixture(t)
	m.properties.ActiveState = "active"
	now := time.Now().UnixMilli()
	for i := range 12 {
		v := 300.0
		if i >= 7 {
			v = 4000
		}
		check(t, s.Store.InsertRequest(t.Context(), store.Request{InstanceID: "i1", InvocationID: batch, TaskID: int64(i), FinishedTS: now - 60000 + int64(i)*4000, TTFTMs: &v}))
	}
	check(t, s.checkAlerts(t.Context(), now))
	if len(readReport(t, s).Alerts) != 0 {
		t.Fatal("没有新采样时不能报变慢")
	}
	if a := sample(t, s, now, 0).Alerts[0]; a.Kind != "slow" || a.Text != "首 token 延迟现在是 4.0 秒，是平时的 13.3 倍" {
		t.Fatal(a)
	}
}

func TestStopReasonAndExit(t *testing.T) {
	const unit = "llm-demo.service"
	for _, tc := range []struct{ source, reason string }{
		{"web", "requested"}, {"api", "requested"}, {"llmon", "requested"}, {"systemctl", "requested"},
		{"clean", "exited"}, {"signal", "unknown"}, {"offline", "unknown"},
	} {
		t.Run(tc.source, func(t *testing.T) {
			s, m := fixture(t)
			reason := func(want any) {
				t.Helper()
				out := expect(t, call(s.Control(), "GET", "/api/v1/instances/demo", "", "", "ctl"), 200, "")
				if out["stop_reason"] != want || want != nil && out["invocation_id"] != "" {
					t.Fatalf("停止原因 %v，预期 %v，当前启动批次 %v", out["stop_reason"], want, out["invocation_id"])
				}
			}
			restartWeb := func() {
				m = &units{properties: systemd.UnitProperties{ActiveState: "inactive"}}
				s = New(s.Deps)
				s.Instances = instance.NewService(instance.Deps{Manager: m, Store: s.Store, Registry: s.Registry})
			}
			m.properties.ActiveState = "active"
			reason(nil)
			if tc.source != "offline" {
				m.observe(unit, batch, "unknown")
			}
			switch tc.source {
			case "web":
				_, err := s.Change(t.Context(), "i1", "stop", false, nil)
				check(t, err)
			case "api":
				token, _ := issue(t, s, "手机", "operate")
				expect(t, call(s.handler(address), "POST", "/api/v1/instances/demo/stop", "", token, address), 200, "")
			case "llmon":
				expect(t, call(s.Control(), "POST", "/api/v1/instances/demo/stop", "", "", "ctl"), 200, "")
			case "offline":
				restartWeb()
			default:
				m.observe(unit, batch, tc.reason)
				m.properties = systemd.UnitProperties{ActiveState: "inactive"}
			}
			if m.stops != 0 {
				m.observe(unit, batch, "unknown")
			}
			reason(tc.reason)
			now := time.Now().UnixMilli()
			r := sample(t, s, now, 0)
			restartWeb()
			reason(tc.reason)
			after := sample(t, s, now+1, 0)
			if tc.reason != "exited" {
				if len(r.Alerts)+len(after.Alerts) != 0 {
					t.Fatal(r, after)
				}
				return
			}
			a := r.Alerts[0]
			if a.Kind != "exited" || a.Text != "生产实例自己退出了，请查看日志" || len(after.Alerts) != 1 || after.Alerts[0] != a {
				t.Fatal(r, after)
			}
			m.properties.ActiveState = "activating"
			if r := sample(t, s, now+2, 0); r.Alerts[0] != a {
				t.Fatal(r)
			}
			m.properties = systemd.UnitProperties{ActiveState: "active", InvocationID: "next"}
			m.observe(unit, "next", "unknown")
			if r := sample(t, s, now+3, 0); len(r.Alerts) != 0 || r.Recent[0].ID != a.ID {
				t.Fatal(r)
			}
			restartWeb()
			reason("unknown")
		})
	}
}

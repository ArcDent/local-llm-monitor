package api

import (
	"cmp"
	"context"
	"crypto/rand"
	"database/sql"
	"fmt"
	"log/slog"
	"math"
	"net/http"
	"slices"
	"sync"
	"time"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/telemetry"
)

// 和看板 alerts.ts 一致。时间用毫秒，两个变慢阈值都必须严格超过。
const (
	alertWindow  = 15 * 60_000 // 看板的实时窗口
	maxSampleAge = 10_000      // 超过 10 秒没有采样就保留上轮异常
	queueMS      = 30_000      // 连续排队满 30 秒
	freshMS      = 120_000     // 最近一次有效延迟距现在不足两分钟
	recentCount  = 5           // 最近 5 次和更早的至少 6 次比较
	usualCount   = 6
	slowRatio    = 2.5
	slowDeltaMS  = 1500
	keepMS       = 24 * 60 * 60_000
)

type alertChecks struct {
	sync.RWMutex
	at       int64
	complete bool
}

type alertKey struct {
	Kind       string `json:"kind"`
	InstanceID string `json:"instance_id"`
	episode    string
}

func failureKey(id string, st instance.RuntimeStatus) alertKey {
	k := alertKey{"failed", id, cmp.Or(st.FailedInvocationID, st.InvocationID)}
	if st.CrashLoop {
		k.Kind = "crash_loop"
	}
	return k
}

type alert struct {
	alertKey
	ID           string `json:"id"`
	InstanceName string `json:"instance_name"`
	Since        int64  `json:"since"`
	EndedAt      int64  `json:"ended_at,omitempty"`
	Text         string `json:"text"`
}

func (s *Server) alerts(r *http.Request, _ *key) (any, error) { return s.Alerts(r.Context()) }

func (s *Server) Alerts(ctx context.Context) (any, error) {
	s.checks.RLock()
	defer s.checks.RUnlock()
	active, recent, err := s.alertRows(ctx, time.Now().UnixMilli()-keepMS)
	return object{"checked_at": s.checks.at, "complete": s.checks.complete, "alerts": active, "recent": recent}, err
}

func (s *Server) alertRows(ctx context.Context, cutoff int64) ([]alert, []alert, error) {
	rows, err := s.Store.DB().QueryContext(ctx, `SELECT a.id, kind, instance_id, name, since, coalesce(ended_at,0), text, episode
 FROM alerts a JOIN instances i ON i.id=instance_id WHERE ended_at IS NULL OR ended_at>=?
 ORDER BY ended_at DESC, CASE kind WHEN 'queue' THEN 1 WHEN 'slow' THEN 2 ELSE 0 END, since, a.id`, cutoff)
	if err != nil {
		return nil, nil, err
	}
	defer rows.Close()
	active, recent := []alert{}, []alert{}
	for rows.Next() {
		var a alert
		if err := rows.Scan(&a.ID, &a.Kind, &a.InstanceID, &a.InstanceName, &a.Since, &a.EndedAt, &a.Text, &a.episode); err != nil {
			return nil, nil, err
		}
		a.InstanceName = auth.ScrubText(a.InstanceName)
		if a.EndedAt == 0 {
			active = append(active, a)
		} else {
			recent = append(recent, a)
		}
	}
	return active, recent, rows.Err()
}

func (s *Server) RunAlerts(ctx context.Context) {
	tick := time.NewTicker(5 * time.Second)
	defer tick.Stop()
	for {
		now := time.Now().UnixMilli()
		if err := s.checkAlerts(ctx, now); err != nil && ctx.Err() == nil {
			s.checks.Lock()
			s.checks.at, s.checks.complete = now, false
			s.checks.Unlock()
			slog.Warn("判断生产实例异常失败", "错误", auth.ScrubText(err.Error()))
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

func (s *Server) checkAlerts(ctx context.Context, now int64) error {
	list, err := s.Instances.List(ctx, false)
	if err != nil {
		return err
	}
	var fresh bool
	err = s.Store.DB().QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM series WHERE EXISTS
 (SELECT 1 FROM samples_2s WHERE series_id=series.id AND ts BETWEEN ? AND ?))`, now-maxSampleAge, now).Scan(&fresh)
	if err != nil {
		return err
	}
	states, ok := s.Instances.AlertStatuses(ctx, list)
	complete := fresh && ok
	active, _, err := s.alertRows(ctx, math.MaxInt64)
	if err != nil {
		return err
	}
	old := map[alertKey]alert{}
	for _, a := range active {
		old[a.alertKey] = a
	}
	var changes []alert
	add := func(k alertKey, since int64, text string) {
		a := old[k]
		delete(old, k)
		if a.ID != "" && (!complete || a.Text == text) {
			return
		}
		changes = append(changes, alert{alertKey: k, ID: a.ID, Since: since, Text: text})
	}
	for _, i := range list {
		st := states[i.ID]
		switch st.State {
		case "failed":
			k := failureKey(i.ID, st)
			if st.CrashLoop {
				text := "反复启动失败"
				if st.NRestarts > 0 {
					text = fmt.Sprintf("自动重启 %d 次后仍然失败", st.NRestarts)
				}
				add(k, now, auth.ScrubText(text))
			} else {
				text := old[k].Text
				if text == "" {
					text = cmp.Or(s.Diagnose(ctx, i, st).Summary, st.Reason, "启动失败，请查看日志")
				}
				add(k, now, auth.ScrubText(text))
			}
		case "stopped":
			if st.StopReason == "exited" {
				k := alertKey{"exited", i.ID, st.StopInvocationID}
				add(k, now, auth.ScrubText("生产实例自己退出了，请查看日志"))
			}
		}
	}
	queuesComplete := true
	if complete {
		data, err := s.query().AlertSamples(ctx, now-alertWindow, now)
		if err != nil {
			return err
		}
		queues := map[string][]telemetry.Point{}
		for _, series := range data.Series {
			queues[series.ObjectID] = series.Points
		}
		for id, st := range states {
			if st.State != "running" {
				continue
			}
			k := alertKey{"queue", id, st.InvocationID}
			points := queues[id]
			if len(points) == 0 || points[len(points)-1].Value == nil || points[len(points)-1].TS < max(st.StartedAt, now-maxSampleAge) {
				if old[k].ID == "" && !slices.ContainsFunc(points, func(p telemetry.Point) bool { return p.Value != nil }) {
					continue
				}
				queuesComplete = false
				delete(old, k)
				continue
			}
			since, text := queueAlert(points, now, old[k].Since, st.StartedAt)
			if text != "" {
				if a := old[k]; a.ID != "" && a.Since != since {
					a.EndedAt = now
					changes = append(changes, a)
					delete(old, k)
				}
				add(k, since, text)
			}
		}
		for id, points := range latencyPoints(data, states) {
			if st := states[id]; st.State == "running" {
				if text := slowAlert(points, now); text != "" {
					add(alertKey{"slow", id, st.InvocationID}, now, text)
				}
			}
		}
	}
	for _, a := range old {
		st, known := states[a.InstanceID]
		if a.Kind == "exited" {
			if !known || st.State == "starting" || st.State == "stopped" && st.StopReason == "unknown" && st.StopInvocationID == a.episode {
				continue
			}
		} else if !complete || st.State == "starting" && (a.Kind == "failed" || a.Kind == "crash_loop") {
			continue
		}
		a.EndedAt = now
		changes = append(changes, a)
	}
	return s.saveAlerts(ctx, now, complete && queuesComplete, changes)
}

func (s *Server) saveAlerts(ctx context.Context, now int64, complete bool, changes []alert) error {
	s.checks.Lock()
	defer s.checks.Unlock()
	err := s.Store.Write(ctx, func(tx *sql.Tx) error {
		for _, a := range changes {
			var err error
			if a.ID == "" {
				// 核对期间可能已删除实例，不能再写回它的异常。
				_, err = tx.Exec(`INSERT INTO alerts(id,kind,instance_id,since,text,episode)
 SELECT ?,?,id,?,?,? FROM instances WHERE id=? AND deleted_at IS NULL`, rand.Text(), a.Kind, a.Since, a.Text, a.episode, a.InstanceID)
			} else {
				_, err = tx.Exec(`UPDATE alerts SET text=?,ended_at=nullif(?,0) WHERE id=?`, a.Text, a.EndedAt, a.ID)
			}
			if err != nil {
				return err
			}
		}
		_, err := tx.Exec(`DELETE FROM alerts WHERE ended_at<?`, now-keepMS)
		return err
	})
	s.checks.at, s.checks.complete = now, complete && err == nil
	return err
}

func queueAlert(points []telemetry.Point, now, previous, startedAt int64) (int64, string) {
	last := points[len(points)-1]
	var since int64
	if previous < startedAt {
		previous = 0
	}
	prevTS := max(previous, now-alertWindow)
	for _, p := range points {
		if p.TS < startedAt {
			continue
		}
		if p.TS-prevTS > maxSampleAge {
			since, previous = 0, 0
		}
		prevTS = p.TS
		if p.Value == nil {
			continue
		}
		if *p.Value == 0 {
			since, previous = 0, 0
		} else if since == 0 {
			since = cmp.Or(previous, p.TS)
		}
	}
	if since == 0 || last.TS-since < queueMS {
		return 0, ""
	}
	n, unit := (last.TS-since+500)/1000, "秒"
	if n >= 60 {
		n, unit = n/60, "分钟"
	}
	return since, auth.ScrubText(fmt.Sprintf("%.0f 个请求正在排队，已持续 %d %s", *last.Value, n, unit))
}

// 看板先选逐请求曲线。没有逐请求记录的框架用每分钟的中位数，不混入 P95。
func latencyPoints(data telemetry.RangeResponse, states map[string]instance.RuntimeStatus) map[string][]telemetry.Point {
	points := map[string][]telemetry.Point{}
	for _, p := range data.Latency {
		// 分钟统计的时间戳是分钟起点，跨过启动时间的整分钟都不能用。
		if p.TS < states[p.InstanceID].StartedAt {
			continue
		}
		points[p.InstanceID] = append(points[p.InstanceID], telemetry.Point{TS: p.TS, Value: p.TTFTP50})
	}
	requests := map[string][]telemetry.Point{}
	for _, r := range data.Requests {
		if st := states[r.InstanceID]; st.InvocationID != "" && r.InvocationID != st.InvocationID {
			continue
		}
		requests[r.InstanceID] = append(requests[r.InstanceID], telemetry.Point{TS: r.FinishedTS, Value: r.TTFTMs})
	}
	for id, p := range requests {
		points[id] = p
	}
	return points
}

func slowAlert(points []telemetry.Point, now int64) string {
	var values []float64
	var last int64
	for _, p := range points {
		if p.Value != nil {
			values = append(values, *p.Value)
			last = p.TS
		}
	}
	n := len(values) - recentCount
	if n < usualCount || now-last >= freshMS {
		return ""
	}
	// 偶数个样本时和看板一样取排序后靠右的中位数。
	slices.Sort(values[:n])
	slices.Sort(values[n:])
	usual, recent := values[n/2], values[n+recentCount/2]
	if usual == 0 || recent == 0 || recent <= usual*slowRatio || recent-usual <= slowDeltaMS {
		return ""
	}
	// 分开脱敏，避免把固定句式里 token 后的“延迟现在是”当成凭证。
	return auth.ScrubText("首 token") + auth.ScrubText(fmt.Sprintf(" 延迟现在是 %.1f 秒，是平时的 %.1f 倍", recent/1000, recent/usual))
}

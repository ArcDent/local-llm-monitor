package httpapi

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"time"

	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/telemetry"
)

func (a *Server) events(w http.ResponseWriter, r *http.Request, scope string) {
	q := r.URL.Query()
	s, err := a.Auth.ConsumeSSETicket(q.Get("ticket"))
	if err != nil || s.Scope != scope {
		unauthorized(w)
		return
	}
	var since int64
	if q.Has("since") {
		since, err = strconv.ParseInt(q.Get("since"), 10, 64)
		if err != nil || since < 0 {
			fail(w, 400, "bad_request", "since 需要 Unix 毫秒时间戳")
			return
		}
	}
	ctx := r.Context()
	ch, stop := a.Broker.Subscribe(s.ID, s.Scope, s.TokenGen)
	defer stop()
	w.Header().Set("Content-Type", "text/event-stream")
	rc := http.NewResponseController(w)
	if rc.Flush() != nil {
		return
	}
	// 实时批次的 TS 与请求完成时间不同，按请求表的唯一键消除补查重叠。
	type requestKey struct {
		instance, invocation string
		task, finished       int64
	}
	seen := map[requestKey]bool{}
	var previous map[requestKey]bool
	var metricTS int64
	send := func(ev telemetry.Event) bool {
		if !a.Auth.Active(ctx, s) {
			return false
		}
		if ev.TS <= metricTS {
			ev.Metrics = nil
		} else if len(ev.Metrics) > 0 {
			metricTS = ev.TS
		}
		var fresh []store.Request
		for _, item := range ev.Requests {
			k := requestKey{item.InstanceID, item.InvocationID, item.TaskID, item.FinishedTS}
			if !seen[k] && !previous[k] {
				fresh = append(fresh, item)
				seen[k] = true
			}
		}
		ev.Requests = fresh
		if len(ev.Metrics)+len(fresh)+len(ev.Unavailable)+len(ev.LatencyUnavailable)+len(ev.Latency) == 0 && ev.GPUScope == nil && ev.GPUScopeChangedAt == 0 {
			return true
		}
		data, err := json.Marshal(ev)
		if err != nil {
			return false
		}
		rc.SetWriteDeadline(time.Now().Add(30 * time.Second))
		_, err = fmt.Fprintf(w, "data: %s\n\n", data)
		return err == nil && rc.Flush() == nil
	}
	if q.Has("since") {
		events, err := a.Broker.Backfill(ctx, since)
		if err != nil {
			return
		}
		for _, ev := range events {
			if !send(ev) {
				return
			}
		}
	}
	pulse := time.NewTicker(15 * time.Second)
	defer pulse.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case ev, ok := <-ch:
			if !ok || !send(ev) {
				return
			}
			if len(ch) == 0 {
				previous, seen = seen, map[requestKey]bool{}
			}
		case <-pulse.C:
			if !a.Auth.Active(ctx, s) {
				return
			}
			rc.SetWriteDeadline(time.Now().Add(30 * time.Second))
			if _, err := fmt.Fprint(w, ": ping\n\n"); err != nil || rc.Flush() != nil {
				return
			}
		}
	}
}

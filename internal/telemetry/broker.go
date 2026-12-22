package telemetry

import (
	"context"
	"math"
	"slices"
	"sync"
	"time"

	"local-llm-monitor/internal/store"
)

type Metric struct {
	ObjectType, ObjectID, Metric string
	Value                        *float64
	Missing                      bool
}
type Event struct {
	GPUScope           *GPUScope `json:"GPUScope,omitempty"`
	GPUScopeChangedAt  int64     `json:"GPUScopeChangedAt,omitempty"`
	LatencyUnavailable map[string]bool
	TS                 int64
	Metrics            []Metric
	Requests           []store.Request
	Latency            []LatencyPoint `json:"Latency,omitempty"`
	Unavailable        map[string]string
}
type subscription struct {
	sessionID, scope string
	gen              int64
	ch               chan Event
}
type EventBroker struct {
	db      *store.Store
	mu      sync.Mutex
	clients map[*subscription]bool
	minimum map[string]int64
}

func NewEventBroker(db *store.Store) *EventBroker {
	return &EventBroker{db: db, clients: map[*subscription]bool{}, minimum: map[string]int64{}}
}
func (b *EventBroker) Subscribe(sessionID, scope string, tokenGen int64) (<-chan Event, func()) {
	b.mu.Lock()
	defer b.mu.Unlock()
	sub := &subscription{sessionID, scope, tokenGen, make(chan Event, 16)}
	if tokenGen < b.minimum[scope] {
		close(sub.ch)
	} else {
		b.clients[sub] = true
	}
	return sub.ch, func() { b.mu.Lock(); defer b.mu.Unlock(); b.remove(sub) }
}
func (b *EventBroker) remove(s *subscription) {
	if b.clients[s] {
		delete(b.clients, s)
		close(s.ch)
		for range s.ch {
		}
	}
}
func (b *EventBroker) Publish(ev Event) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for s := range b.clients {
		// 慢连接通过重连补数，不能让它阻塞采样。
		select {
		case s.ch <- ev:
		default:
			b.remove(s)
		}
	}
}
func (b *EventBroker) DisconnectGeneration(scope string, minValidGen int64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.minimum[scope] = max(b.minimum[scope], minValidGen)
	for s := range b.clients {
		if s.scope == scope && s.gen < minValidGen {
			b.remove(s)
		}
	}
}
func (b *EventBroker) Backfill(ctx context.Context, sinceTS int64) ([]Event, error) {
	floor := time.Now().Add(-time.Hour).UnixMilli()
	sinceTS = max(floor, sinceTS)
	rows, err := b.db.DB().QueryContext(ctx, `SELECT ts,object_type,object_id,metric,CASE WHEN NOT missing THEN `+sampleValue+` END
 FROM series CROSS JOIN samples_2s ON series_id=series.id WHERE ts>? ORDER BY ts,series_id`, sinceTS)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	byTS := map[int64]*Event{}
	var times []int64
	at := func(ts int64) *Event {
		if byTS[ts] == nil {
			byTS[ts] = &Event{TS: ts}
			times = append(times, ts)
		}
		return byTS[ts]
	}
	for rows.Next() {
		var m Metric
		var ts int64
		if err := rows.Scan(&ts, &m.ObjectType, &m.ObjectID, &m.Metric, &m.Value); err != nil {
			return nil, err
		}
		m.Missing = m.Value == nil
		e := at(ts)
		e.Metrics = append(e.Metrics, m)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	// 分钟内的直方图会继续累加，把最新分布附在该分钟最后一条采样事件上。
	lastSample := map[int64]int64{}
	var latest int64
	for _, ts := range times {
		lastSample[minuteTS(ts)] = ts
		latest = ts
	}
	cuts, err := b.db.DB().QueryContext(ctx, `SELECT ts FROM gpu_scope_changes WHERE ts > ? ORDER BY ts`, sinceTS)
	if err != nil {
		return nil, err
	}
	defer cuts.Close()
	for cuts.Next() {
		var ts int64
		if err := cuts.Scan(&ts); err != nil {
			return nil, err
		}
		// 历史切点没有保存当时的完整监控范围，不能覆盖看板的实时范围。
		at(ts).GPUScopeChangedAt = ts
	}
	if err := cuts.Err(); err != nil {
		return nil, err
	}
	requests, err := readRequests(ctx, b.db, max(floor, sinceTS-60000), math.MaxInt64, nil)
	if err != nil {
		return nil, err
	}
	for _, r := range requests {
		e := at(r.FinishedTS)
		e.Requests = append(e.Requests, r)
	}
	r := RangeResponse{StartTS: minuteTS(sinceTS), EndTS: math.MaxInt64, StepMs: minuteMS, Requests: requests}
	if err := (&QueryService{Store: b.db}).latency(ctx, &r); err != nil {
		return nil, err
	}
	for _, p := range r.Latency {
		ts := lastSample[p.TS]
		if ts == 0 {
			ts = max(latest, p.TS)
		}
		e := at(ts)
		e.Latency = append(e.Latency, p)
	}
	slices.Sort(times)
	events := make([]Event, 0, len(times))
	for _, ts := range times {
		events = append(events, *byTS[ts])
	}
	return events, nil
}

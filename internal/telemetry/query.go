package telemetry

import (
	"context"
	"errors"
	"math"
	"strings"
	"time"

	"local-llm-monitor/internal/store"
)

type QueryService struct {
	Store    *store.Store
	ProcRoot string
	LiveGPU  *LiveGPUStore
}
type RangeQuery struct {
	Range     string
	EndTS     int64 // 右端不包含，0 表示当前时间。
	MaxPoints int
}
type RangeResponse struct {
	LastRequestSpeed       map[string]SpeedSummary `json:"LastRequestSpeed,omitempty"`
	GPUScope               *GPUScope
	GPUScopeChangedAt      int64
	GPUScopeChanges        []int64
	LatencyUnavailable     map[string]bool
	StartTS, EndTS, StepMs int64
	Series                 []MetricSeries
	Requests               []store.Request
	Latency                []LatencyPoint
}
type SpeedSummary struct {
	TokensPerSec    float64 `json:"tokens_per_sec"`
	FinishedTS      int64   `json:"finished_ts"`
	PredictedTokens int     `json:"predicted_tokens"`
	EvalMs          float64 `json:"eval_ms"`
}
type MetricSeries struct {
	ObjectType, ObjectID, Metric string
	Points                       []Point
}
type Point struct {
	TS         int64
	Value, Max *float64
	Missing    bool
}
type LatencyPoint struct {
	InstanceID                       string
	TS                               int64
	TTFTP50, TTFTP95, ITLP50, ITLP95 *float64
	TTFTNoQueue                      bool
	TTFTP50LowerBound                bool `json:"TTFTP50LowerBound,omitempty"`
	TTFTP95LowerBound                bool `json:"TTFTP95LowerBound,omitempty"`
	ITLP50LowerBound                 bool `json:"ITLP50LowerBound,omitempty"`
	ITLP95LowerBound                 bool `json:"ITLP95LowerBound,omitempty"`
}

var ErrInvalidRange = errors.New("时间范围或最大点数无效")

// AlertSamples 只取排队曲线和看板短窗口用的延迟，不聚合整机和显卡的曲线。
func (q QueryService) AlertSamples(ctx context.Context, start, end int64) (RangeResponse, error) {
	r := RangeResponse{StartTS: start, EndTS: end + 1}
	rows, err := q.Store.DB().QueryContext(ctx, `SELECT object_id, ts, CASE WHEN NOT missing THEN value END
 FROM series CROSS JOIN samples_2s ON series_id=series.id
 WHERE object_type='instance' AND metric='requests_queued' AND ts BETWEEN ? AND ? ORDER BY series.id,ts`, start, end)
	if err != nil {
		return r, err
	}
	defer rows.Close()
	var series *MetricSeries
	for rows.Next() {
		var id string
		var p Point
		if err := rows.Scan(&id, &p.TS, &p.Value); err != nil {
			return r, err
		}
		if series == nil || series.ObjectID != id {
			r.Series = append(r.Series, MetricSeries{ObjectID: id, Metric: "requests_queued", ObjectType: "instance"})
			series = &r.Series[len(r.Series)-1]
		}
		series.Points = append(series.Points, p)
	}
	if err := rows.Err(); err != nil {
		return r, err
	}
	r.Requests, err = readRequests(ctx, q.Store, start, r.EndTS, nil)
	if err == nil {
		err = q.latency(ctx, &r)
	}
	return r, err
}

func (q *QueryService) QueryRange(ctx context.Context, req RangeQuery) (RangeResponse, error) {
	span := map[string]int64{"15m": 15, "1h": 60, "24h": 1440, "7d": 10080, "30d": 43200}[req.Range] * minuteMS
	var r RangeResponse
	if span == 0 || req.MaxPoints <= 0 {
		return r, ErrInvalidRange
	}
	r.EndTS = req.EndTS
	if r.EndTS == 0 {
		r.EndTS = time.Now().UnixMilli() + 1
	}
	r.StartTS = r.EndTS - span
	prefs, err := LoadGPUPreferences(ctx, q.Store)
	if err != nil {
		return r, err
	}
	if err := q.scopeChanges(ctx, &r); err != nil {
		return r, err
	}
	r.GPUScope = &GPUScope{State: "unavailable", PrefsChangedAt: prefs.ChangedAt}
	if live, stale := q.LiveGPU.read(time.Now()); !stale {
		r.GPUScope = new(scopeWithPrefs(live, prefs))
	}
	r.GPUScope.ScopeChangedAt = r.GPUScopeChangedAt
	short := span <= 60*minuteMS
	base := int64(minuteMS)
	// 速率合并分子和分母，瞬时值只给有数据的采样计权。
	// 分钟值已排除该分钟末次切换前的读数，按该切点归入长窗口的时间格。
	source := `SELECT series_id,CASE WHEN ` + scopeMetric + ` THEN coalesce((SELECT max(ts) FROM gpu_scope_changes WHERE ts>=ts_min AND ts<ts_min+60000),ts_min) ELSE ts_min END t,
 sum d,dt_ms dt,avg*count v,count n,max peak FROM series CROSS JOIN samples_1m ON series_id=series.id WHERE ts_min>=?1-59999 AND ts_min<?2`
	if short {
		base = 2000
		source = `SELECT series_id,ts t,CASE WHEN NOT missing THEN delta END d,
 CASE WHEN NOT missing AND delta IS NOT NULL THEN dt_ms END dt,CASE WHEN NOT missing THEN value END v,1-missing n,
 CASE WHEN NOT missing THEN coalesce(delta*1000.0/nullif(dt_ms,0),value) END peak
 FROM series CROSS JOIN samples_2s ON series_id=series.id WHERE ts>=? AND ts<?`
	}
	r.StepMs = ((span/base-1)/int64(req.MaxPoints) + 1) * base
	size := (span + r.StepMs - 1) / r.StepMs
	rows, err := q.Store.DB().QueryContext(ctx, `WITH raw AS (`+source+`),
 cuts AS (SELECT (ts-?1)/?3 bucket,max(ts) cut FROM gpu_scope_changes WHERE ts>=?1 AND ts<?2 GROUP BY bucket)
 SELECT series_id,object_type,object_id,metric,(t-?1)/?3 bucket,
 coalesce(sum(d)*1000.0/nullif(sum(dt),0),sum(v)*1.0/nullif(sum(n),0)),max(peak)
 FROM raw JOIN series ON series.id=series_id LEFT JOIN cuts ON cuts.bucket=(t-?1)/?3
 WHERE t>=?1 AND t<?2 AND (cut IS NULL OR t>=cut OR NOT `+scopeMetric+`)
 GROUP BY series_id,5 ORDER BY series_id,5`, r.StartTS, r.EndTS, r.StepMs)
	if err != nil {
		return r, err
	}
	defer rows.Close()
	var lastID int64
	for rows.Next() {
		var id, i int64
		var series MetricSeries
		var p Point
		if err := rows.Scan(&id, &series.ObjectType, &series.ObjectID, &series.Metric, &i, &p.Value, &p.Max); err != nil {
			return r, err
		}
		if len(r.Series) == 0 || lastID != id {
			lastID = id
			series.Points = make([]Point, size)
			for j := range size {
				series.Points[j] = Point{TS: r.StartTS + j*r.StepMs, Missing: true}
			}
			r.Series = append(r.Series, series)
		}
		p.TS = r.StartTS + i*r.StepMs
		p.Missing = p.Value == nil
		r.Series[len(r.Series)-1].Points[i] = p
	}
	if err := rows.Err(); err != nil {
		return r, err
	}
	if short {
		r.Requests, err = readRequests(ctx, q.Store, r.StartTS, r.EndTS, nil)
	} else {
		r.LastRequestSpeed, err = q.lastRequestSpeeds(ctx, r.StartTS, r.EndTS)
	}
	if err != nil {
		return r, err
	}
	if err = q.latency(ctx, &r); err != nil {
		return r, err
	}
	r.LatencyUnavailable, err = latencyUnavailable(ctx, q.Store)
	return r, err
}

func (q *QueryService) lastRequestSpeeds(ctx context.Context, start, end int64) (map[string]SpeedSummary, error) {
	rows, err := q.Store.DB().QueryContext(ctx, `WITH speeds AS (
 SELECT instance_id,last_finished_ts AS finished_ts,predicted_tokens,eval_ms,0 AS id FROM instance_speed_1m
 WHERE last_finished_ts>=?1 AND last_finished_ts<?2 AND predicted_tokens>0 AND eval_ms>0
 UNION ALL
 SELECT instance_id,finished_ts,predicted_tokens,eval_ms,id FROM requests
 WHERE finished_ts>=?1 AND finished_ts<?2 AND predicted_tokens>0 AND eval_ms>0)
 SELECT instance_id,finished_ts,predicted_tokens,eval_ms FROM (
 SELECT *,row_number() OVER (PARTITION BY instance_id ORDER BY finished_ts DESC,id DESC) AS rank FROM speeds) WHERE rank=1`, start, end)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := map[string]SpeedSummary{}
	for rows.Next() {
		var id string
		var s SpeedSummary
		if err := rows.Scan(&id, &s.FinishedTS, &s.PredictedTokens, &s.EvalMs); err != nil {
			return nil, err
		}
		s.TokensPerSec = float64(s.PredictedTokens) * 1000 / s.EvalMs
		result[id] = s
	}
	return result, rows.Err()
}

func latencyUnavailable(ctx context.Context, db *store.Store) (map[string]bool, error) {
	rows, err := db.DB().QueryContext(ctx, `SELECT key FROM settings WHERE key GLOB 'latency_unavailable:*'`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	result := map[string]bool{}
	for rows.Next() {
		var key string
		if err := rows.Scan(&key); err != nil {
			return nil, err
		}
		result[strings.TrimPrefix(key, "latency_unavailable:")] = true
	}
	return result, rows.Err()
}
func readRequests(ctx context.Context, db *store.Store, start, end int64, lastID *int64) ([]store.Request, error) {
	// 日志可能晚于采样入库。实时流按写入顺序补取迟到记录，历史查询只按完成时间选取。
	predicate := "finished_ts>=? AND finished_ts<?"
	args := []any{start, end}
	if lastID != nil {
		predicate += " OR (id>? AND finished_ts<?)"
		args = append(args, *lastID, start)
	}
	rows, err := db.DB().QueryContext(ctx, `SELECT id,instance_id,invocation_id,task_id,finished_ts,ttft_ms,coalesce(ttft_no_queue,0),itl_ms,coalesce(prompt_tokens,0),coalesce(predicted_tokens,0),eval_ms FROM requests WHERE `+predicate+` ORDER BY finished_ts,id`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []store.Request
	for rows.Next() {
		var r store.Request
		var id int64
		if err := rows.Scan(&id, &r.InstanceID, &r.InvocationID, &r.TaskID, &r.FinishedTS, &r.TTFTMs, &r.TTFTNoQueue, &r.ITLMs, &r.PromptTokens, &r.PredictedTokens, &r.EvalMs); err != nil {
			return nil, err
		}
		if lastID != nil {
			*lastID = max(*lastID, id)
		}
		result = append(result, r)
	}
	return result, rows.Err()
}
func (q *QueryService) latency(ctx context.Context, r *RangeResponse) error {
	// 实时补查用 MaxInt64 表示没有右端限制，和短窗口一样另带逐请求散点。
	short := r.EndTS == math.MaxInt64 || r.EndTS-r.StartTS <= 60*minuteMS
	rows, err := q.Store.DB().QueryContext(ctx, `SELECT instance_id,ts_min,`+latencyColumns+`
 FROM instances CROSS JOIN latency_1m ON instance_id=instances.id
 WHERE ts_min>=? AND ts_min<? ORDER BY instances.id,ts_min`, r.StartTS, r.EndTS)
	if err != nil {
		return err
	}
	defer rows.Close()
	type minuteKey struct {
		id string
		ts int64
	}
	scatter := map[minuteKey]bool{}
	for _, req := range r.Requests {
		scatter[minuteKey{req.InstanceID, minuteTS(req.FinishedTS)}] = true
	}
	var h *latencyHistograms
	var currentID string
	var currentTS int64
	flush := func() {
		if h != nil {
			r.Latency = append(r.Latency, h.point(currentID, currentTS))
		}
	}
	for rows.Next() {
		var id, a, b string
		var ts, count int64
		var nq bool
		if err := rows.Scan(&id, &ts, &a, &b, &nq, &count); err != nil {
			return err
		}
		row, err := decodeLatency(a, b, nq, count)
		if err != nil {
			return err
		}
		if !short && r.StepMs >= minuteMS {
			ts = r.StartTS + (ts-r.StartTS)/r.StepMs*r.StepMs
		} else {
			ts = minuteTS(ts)
		}
		if short {
			// 仅当该分钟既没有原生桶也没有散点时，才回显已清理明细的请求摘要。
			if row.ttft.total() > 0 || row.itl.total() > 0 {
				row.requests = distribution{}
			} else if scatter[minuteKey{id, ts}] {
				continue
			}
		}
		if h == nil || id != currentID || ts != currentTS {
			flush()
			h = &row
			currentID, currentTS = id, ts
		} else {
			h.add(row)
		}
	}
	flush()
	return rows.Err()
}

func (q *QueryService) scopeChanges(ctx context.Context, r *RangeResponse) error {
	rows, err := q.Store.DB().QueryContext(ctx, `SELECT ts FROM gpu_scope_changes WHERE ts >= ? AND ts < ? ORDER BY ts`, r.StartTS, r.EndTS)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var ts int64
		if err := rows.Scan(&ts); err != nil {
			return err
		}
		r.GPUScopeChanges = append(r.GPUScopeChanges, ts)
		r.GPUScopeChangedAt = ts
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if len(r.GPUScopeChanges) == 0 {
		return q.Store.DB().QueryRowContext(ctx, `SELECT coalesce(max(ts),0) FROM gpu_scope_changes WHERE ts<?`, r.StartTS).Scan(&r.GPUScopeChangedAt)
	}
	return nil
}

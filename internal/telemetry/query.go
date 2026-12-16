package telemetry

import (
	"context"
	"encoding/json"
	"errors"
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
}

func (q *QueryService) QueryRange(ctx context.Context, req RangeQuery) (RangeResponse, error) {
	span := map[string]int64{"15m": 15, "1h": 60, "24h": 1440, "7d": 10080, "30d": 43200}[req.Range] * minuteMS
	var r RangeResponse
	if span == 0 || req.MaxPoints <= 0 {
		return r, errors.New("时间范围或最大点数无效")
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
	r.GPUScopeChangedAt = prefs.ChangedAt
	r.GPUScope = &GPUScope{State: "unavailable", ScopeChangedAt: prefs.ChangedAt}
	if live, stale := q.LiveGPU.read(time.Now()); !stale {
		r.GPUScope = new(scopeWithPrefs(live.Cards, prefs))
	}
	short := span <= 60*minuteMS
	base := int64(minuteMS)
	// 速率合并分子和分母，瞬时值只给有数据的采样计权。
	source := `SELECT series_id,ts_min t,sum d,dt_ms dt,avg*count v,count n,max peak FROM series CROSS JOIN samples_1m ON series_id=series.id WHERE ts_min>=? AND ts_min<?`
	if short {
		base = 2000
		source = `SELECT series_id,ts t,CASE WHEN NOT missing THEN delta END d,
 CASE WHEN NOT missing AND delta IS NOT NULL THEN dt_ms END dt,CASE WHEN NOT missing THEN value END v,1-missing n,
 CASE WHEN NOT missing THEN coalesce(delta*1000.0/nullif(dt_ms,0),value) END peak
 FROM series CROSS JOIN samples_2s ON series_id=series.id WHERE ts>=? AND ts<?`
	}
	r.StepMs = ((span/base-1)/int64(req.MaxPoints) + 1) * base
	size := (span + r.StepMs - 1) / r.StepMs
	rows, err := q.Store.DB().QueryContext(ctx, `WITH raw AS (`+source+`)
 SELECT series_id,object_type,object_id,metric,(t-?)/? bucket,
 coalesce(sum(d)*1000.0/nullif(sum(dt),0),sum(v)*1.0/nullif(sum(n),0)),max(peak)
 FROM raw JOIN series ON series.id=series_id GROUP BY series_id,bucket ORDER BY series_id,bucket`, r.StartTS, r.EndTS, r.StartTS, r.StepMs)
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
func mergeCounts(dst []int64, raw string) error {
	var src []int64
	if err := json.Unmarshal([]byte(raw), &src); err != nil {
		return err
	}
	if len(src) != len(dst) {
		return errors.New("延迟直方图桶数量不匹配")
	}
	for i, n := range src {
		dst[i] += n
	}
	return nil
}
func (q *QueryService) latency(ctx context.Context, r *RangeResponse) error {
	rows, err := q.Store.DB().QueryContext(ctx, `SELECT instance_id,ts_min,ttft_buckets_json,itl_buckets_json,ttft_no_queue FROM latency_1m WHERE ts_min>=? AND ts_min<? ORDER BY instance_id,ts_min`, r.StartTS, r.EndTS)
	if err != nil {
		return err
	}
	defer rows.Close()
	scatter := map[string]bool{}
	for _, req := range r.Requests {
		scatter[req.InstanceID] = true
	}
	var h *distribution
	var p LatencyPoint
	flush := func() {
		if h == nil {
			return
		}
		p.TTFTP50 = HistogramPercentile(TTFTBucketsMs, h.ttft, .5)
		p.TTFTP95 = HistogramPercentile(TTFTBucketsMs, h.ttft, .95)
		p.ITLP50 = HistogramPercentile(ITLBucketsMs, h.itl, .5)
		p.ITLP95 = HistogramPercentile(ITLBucketsMs, h.itl, .95)
		r.Latency = append(r.Latency, p)
	}
	for rows.Next() {
		var id, a, b string
		var ts int64
		var nq bool
		if err := rows.Scan(&id, &ts, &a, &b, &nq); err != nil {
			return err
		}
		if scatter[id] {
			continue
		}
		ts = r.StartTS + (ts-r.StartTS)/r.StepMs*r.StepMs
		if h == nil || id != p.InstanceID || ts != p.TS {
			flush()
			h = newDistribution()
			p = LatencyPoint{InstanceID: id, TS: ts}
		}
		p.TTFTNoQueue = p.TTFTNoQueue || nq
		if err := mergeCounts(h.ttft, a); err != nil {
			return err
		}
		if err := mergeCounts(h.itl, b); err != nil {
			return err
		}
	}
	flush()
	return rows.Err()
}

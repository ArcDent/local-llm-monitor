package telemetry

import (
	"context"
	"database/sql"
	"errors"
	"math"
	"sort"
	"strconv"
	"time"

	"local-llm-monitor/internal/store"
)

const minuteMS = 60000

const sampleValue = `coalesce(delta*1000.0/nullif(dt_ms,0),value)`

const scopeMetric = `(object_type='gpu' OR (object_type='instance' AND metric='vram_bytes') OR (object_type='host' AND metric='other_vram_bytes'))`

var (
	TTFTBucketsMs = logBounds(1, 24)
	ITLBucketsMs  = logBounds(0.125, 24)
)

func logBounds(first float64, n int) []float64 {
	bounds := make([]float64, n)
	for i := range bounds {
		bounds[i] = math.Ldexp(first, i)
	}
	return bounds
}

// HistogramPercentile 按非累计桶的上界返回分位数，p 取 0 到 1。空分布没有分位数。
func HistogramPercentile(bounds []float64, counts []int64, p float64) *float64 {
	var n int64
	for _, v := range counts {
		n += v
	}
	if n == 0 {
		return nil
	}
	rank := max(1, int64(math.Ceil(p*float64(n))))
	for i, v := range counts {
		rank -= v
		if rank <= 0 {
			return new(bounds[i])
		}
	}
	return nil
}

type distribution struct {
	ttft, itl []int64
	noQueue   bool
	count     int64
}

func newDistribution() *distribution {
	return &distribution{ttft: make([]int64, len(TTFTBucketsMs)), itl: make([]int64, len(ITLBucketsMs))}
}
func addBucket(bounds []float64, counts []int64, x *float64) {
	if x != nil {
		counts[min(sort.SearchFloat64s(bounds, *x), len(bounds)-1)]++
	}
}

func pendingMinute(ts int64) string {
	return "telemetry_minute:" + strconv.FormatInt(ts-ts%minuteMS, 10)
}

type Aggregator struct {
	Store *store.Store
	Now   func() time.Time
}

func requestCutoff(now time.Time) int64 {
	return now.Add(-24 * time.Hour).Truncate(time.Minute).UnixMilli()
}

// 切点前的读数按缺失处理，整分钟都缺失时仍保留空行供过期清理核对。
const rollupSamples = `WITH readings AS (
 SELECT series_id,value,delta,dt_ms,NOT missing AND (NOT ` + scopeMetric + ` OR
 ts>=coalesce((SELECT max(ts) FROM gpu_scope_changes WHERE ts>=?1 AND ts<?2),?1)) AS valid
 FROM series CROSS JOIN samples_2s ON series_id=series.id WHERE ts>=?1 AND ts<?2)
 INSERT OR REPLACE INTO samples_1m(series_id,ts_min,sum,dt_ms,avg,max,count)
 SELECT series_id,?1,sum(d),sum(dt),coalesce(sum(d)*1000.0/nullif(sum(dt),0),avg(v)),max(v),count(v)
 FROM (SELECT series_id, CASE WHEN valid THEN delta END d,
 CASE WHEN valid AND delta IS NOT NULL THEN dt_ms END dt,
 CASE WHEN valid THEN ` + sampleValue + ` END v FROM readings)`

func (a *Aggregator) RollupMinute(ctx context.Context, minuteStartTS int64) error {
	now := a.Now
	if now == nil {
		now = time.Now
	}
	day := requestCutoff(now())
	start, end := minuteStartTS, minuteStartTS+minuteMS
	return a.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, rollupSamples+` GROUP BY series_id`, start, end)
		if err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `INSERT INTO instance_speed_1m(instance_id,ts_min,last_finished_ts,predicted_tokens,eval_ms)
 SELECT instance_id,?,finished_ts,predicted_tokens,eval_ms FROM (
 SELECT instance_id,finished_ts,predicted_tokens,eval_ms,
 row_number() OVER (PARTITION BY instance_id ORDER BY finished_ts DESC,id DESC) AS rank
 FROM requests WHERE finished_ts>=? AND finished_ts<? AND predicted_tokens>0 AND eval_ms>0) WHERE rank=1
 ON CONFLICT(instance_id,ts_min) DO UPDATE SET last_finished_ts=excluded.last_finished_ts,
 predicted_tokens=excluded.predicted_tokens,eval_ms=excluded.eval_ms
 WHERE excluded.last_finished_ts>=instance_speed_1m.last_finished_ts`, start, start, end)
		if err != nil {
			return err
		}
		byID, err := minuteRequests(ctx, tx, start, "")
		if err != nil {
			return err
		}
		for id, requests := range byID {
			h, err := loadLatency(ctx, tx, id, start)
			if err != nil {
				return err
			}
			first := sort.Search(len(requests), func(i int) bool { return requests[i].id > h.liveMaxID })
			if first == len(requests) {
				continue
			}
			if h.requestMaxID == 0 && h.requests.count > 0 && start < day {
				// 过期旧摘要没有编号，与清理路径共用按生产实例隔离的前缀识别，避免顺序分叉或跨实例误判。
				var hasPending int
				if err := tx.QueryRowContext(ctx, "SELECT "+instancePendingSQL("?1", "?2"), start, id).Scan(&hasPending); err != nil {
					return err
				}
				h.requestMaxID, h.liveMaxID = 1, 0
				if !h.matchLegacyRequests(requests, hasPending > 0) {
					h.add(latencyHistograms{requests: requestBuckets(requests)})
					h.liveMaxID = requests[len(requests)-1].id
					h.requestMaxID = max(h.requestMaxID, h.liveMaxID)
				}
				if err := h.save(ctx, tx, id, start); err != nil {
					return err
				}
				continue
			}
			delta := requestBuckets(requests[first:])
			// 过期分钟的旧明细可能已被清空，等量的迟到请求也不能覆盖历史桶。
			if h.requestMaxID == 0 && start >= day && delta.count >= h.requests.count {
				h.requests = delta
			} else {
				h.add(latencyHistograms{requests: delta})
			}
			h.liveMaxID = requests[len(requests)-1].id
			h.requestMaxID = max(h.requestMaxID, h.liveMaxID)
			if err := h.save(ctx, tx, id, start); err != nil {
				return err
			}
		}
		_, err = tx.ExecContext(ctx, "DELETE FROM settings WHERE key=?1 OR key GLOB ?2", pendingMinute(start), pendingRequestPrefix(start)+"*")
		return err
	})
}

// 同一分钟还有未汇总的请求时先保留明细。
const deleteExpiredRequests = `DELETE FROM requests WHERE id IN (SELECT r.id FROM requests r WHERE r.finished_ts<?
 AND (coalesce(r.predicted_tokens,0)<=0 OR coalesce(r.eval_ms,0)<=0 OR EXISTS (SELECT 1 FROM instance_speed_1m s
 WHERE s.instance_id=r.instance_id AND s.ts_min=r.finished_ts-r.finished_ts%60000 AND s.last_finished_ts>=r.finished_ts))
 AND EXISTS (SELECT 1 FROM latency_1m l WHERE l.instance_id=r.instance_id AND l.ts_min=r.finished_ts-r.finished_ts%60000
 AND json_type(l.ttft_buckets_json,'$.request_max_id')='integer' AND ` + requestMaxIDSQL + `>0
 AND ` + liveMaxIDSQL + `>=r.id AND NOT EXISTS (SELECT 1 FROM requests late WHERE late.instance_id=l.instance_id
 AND late.finished_ts>=l.ts_min AND late.finished_ts<l.ts_min+60000 AND late.id>` + liveMaxIDSQL + `))
 LIMIT ?) RETURNING instance_id,finished_ts-finished_ts%60000,id`

func cleanupRequestBatch(ctx context.Context, tx *sql.Tx, cutoff int64, limit int) (int64, error) {
	rows, err := tx.QueryContext(ctx, deleteExpiredRequests, cutoff, limit)
	if err != nil {
		return 0, err
	}
	defer rows.Close()
	type minute struct {
		id string
		ts int64
	}
	deleted := map[minute]int64{}
	var n int64
	for rows.Next() {
		var m minute
		var id int64
		if err := rows.Scan(&m.id, &m.ts, &id); err != nil {
			return 0, err
		}
		deleted[m] = max(deleted[m], id)
		n++
	}
	if err := rows.Err(); err != nil {
		return 0, err
	}
	// requests.id 没有 AUTOINCREMENT。删到该分钟的最大编号时，只用仍在表内的编号去重。
	for m, id := range deleted {
		_, err := tx.ExecContext(ctx, `UPDATE latency_1m AS l SET ttft_buckets_json=json_set(ttft_buckets_json,'$.request_live_max_id',
 (SELECT coalesce(max(id),0) FROM requests WHERE instance_id=?1 AND finished_ts>=?2 AND finished_ts<?2+60000 AND id<?3))
 WHERE instance_id=?1 AND ts_min=?2 AND `+liveMaxIDSQL+`=?3`, m.id, m.ts, id)
		if err != nil {
			return 0, err
		}
	}
	return n, nil
}

func (a *Aggregator) CleanupExpired(ctx context.Context, now time.Time, batchLimit int) error {
	if batchLimit <= 0 {
		return errors.New("清理批量上限必须大于零")
	}
	day := requestCutoff(now)
	month := now.Add(-30 * 24 * time.Hour).Truncate(time.Minute).UnixMilli()
	if err := a.upgradeExpiredLatency(ctx, day, batchLimit); err != nil {
		return err
	}
	for _, q := range []struct {
		sql    string
		cutoff int64
	}{
		{`DELETE FROM samples_2s WHERE (series_id,ts) IN (SELECT series_id,ts FROM series CROSS JOIN samples_2s s ON series.id=s.series_id WHERE ts<? AND EXISTS (SELECT 1 FROM samples_1m m WHERE m.series_id=s.series_id AND m.ts_min=s.ts-s.ts%60000) LIMIT ?)`, day},
		// 旧版只汇总了延迟；同时按与 RollupMinute 相同的排序更新同毫秒内更大编号的末次生成速度。
		{`INSERT INTO instance_speed_1m(instance_id,ts_min,last_finished_ts,predicted_tokens,eval_ms)
 SELECT instance_id,ts_min,finished_ts,predicted_tokens,eval_ms FROM (
 SELECT instance_id,finished_ts-finished_ts%60000 AS ts_min,finished_ts,predicted_tokens,eval_ms,
 row_number() OVER (PARTITION BY instance_id,finished_ts/60000 ORDER BY finished_ts DESC,id DESC) AS rank
 FROM requests r WHERE finished_ts<? AND predicted_tokens>0 AND eval_ms>0) latest
 WHERE rank=1 AND NOT EXISTS (SELECT 1 FROM instance_speed_1m s
 WHERE s.instance_id=latest.instance_id AND s.ts_min=latest.ts_min
 AND (s.last_finished_ts>latest.finished_ts
 OR (s.last_finished_ts=latest.finished_ts AND s.predicted_tokens=latest.predicted_tokens AND s.eval_ms=latest.eval_ms))) LIMIT ?
 ON CONFLICT(instance_id,ts_min) DO UPDATE SET last_finished_ts=excluded.last_finished_ts,
 predicted_tokens=excluded.predicted_tokens,eval_ms=excluded.eval_ms
 WHERE excluded.last_finished_ts>=instance_speed_1m.last_finished_ts`, day},
		{deleteExpiredRequests, day},
		{`DELETE FROM samples_1m WHERE (series_id,ts_min) IN (SELECT series_id,ts_min FROM series CROSS JOIN samples_1m ON series.id=series_id WHERE ts_min<? LIMIT ?)`, month},
		{`DELETE FROM latency_1m WHERE (instance_id,ts_min) IN (SELECT instance_id,ts_min FROM instances CROSS JOIN latency_1m ON instances.id=instance_id WHERE ts_min<? LIMIT ?)`, month},
		{`DELETE FROM instance_speed_1m WHERE (instance_id,ts_min) IN (SELECT instance_id,ts_min FROM instances CROSS JOIN instance_speed_1m ON instances.id=instance_id WHERE ts_min<? LIMIT ?)`, month},
		{`DELETE FROM settings WHERE key IN (SELECT key FROM settings WHERE key GLOB 'journal_pending:*' AND updated_at<? LIMIT ?)`, day},
	} {
		var n int64
		for {
			err := a.Store.Write(ctx, func(tx *sql.Tx) error {
				if q.sql == deleteExpiredRequests {
					var err error
					n, err = cleanupRequestBatch(ctx, tx, q.cutoff, batchLimit)
					return err
				}
				res, err := tx.ExecContext(ctx, q.sql, q.cutoff, batchLimit)
				if err != nil {
					return err
				}
				n, err = res.RowsAffected()
				return err
			})
			if err != nil {
				return err
			}
			if n < int64(batchLimit) {
				break
			}
		}
	}
	return nil
}

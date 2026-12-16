package telemetry

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"math"
	"sort"
	"strconv"
	"time"

	"local-llm-monitor/internal/store"
)

const minuteMS = 60000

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
	count     int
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

type Aggregator struct{ Store *store.Store }

func (a *Aggregator) RollupMinute(ctx context.Context, minuteStartTS int64) error {
	start, end := minuteStartTS, minuteStartTS+minuteMS
	return a.Store.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.ExecContext(ctx, `INSERT OR REPLACE INTO samples_1m(series_id,ts_min,sum,dt_ms,avg,max,count)
 SELECT series_id,?,sum(d),sum(dt),coalesce(sum(d)*1000.0/nullif(sum(dt),0),avg(v)),max(v),count(v)
 FROM (SELECT series_id, CASE WHEN NOT missing THEN delta END d,
 CASE WHEN NOT missing AND delta IS NOT NULL THEN dt_ms END dt,
 CASE WHEN NOT missing THEN coalesce(delta*1000.0/nullif(dt_ms,0),value) END v
 FROM series CROSS JOIN samples_2s ON series_id=series.id WHERE ts>=? AND ts<?) GROUP BY series_id`, start, start, end)
		if err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `INSERT OR REPLACE INTO instance_speed_1m(instance_id,ts_min,last_finished_ts,predicted_tokens,eval_ms)
 SELECT instance_id,?,finished_ts,predicted_tokens,eval_ms FROM (
 SELECT instance_id,finished_ts,predicted_tokens,eval_ms,
 row_number() OVER (PARTITION BY instance_id ORDER BY finished_ts DESC,id DESC) AS rank
 FROM requests WHERE finished_ts>=? AND finished_ts<? AND predicted_tokens>0 AND eval_ms>0) WHERE rank=1`, start, start, end)
		if err != nil {
			return err
		}
		rows, err := tx.QueryContext(ctx, "SELECT instance_id,ttft_ms,itl_ms,coalesce(ttft_no_queue,0) FROM requests WHERE finished_ts>=? AND finished_ts<?", start, end)
		if err != nil {
			return err
		}
		defer rows.Close()
		byID := map[string]*distribution{}
		for rows.Next() {
			var id string
			var ttft, itl *float64
			var nq bool
			if err := rows.Scan(&id, &ttft, &itl, &nq); err != nil {
				return err
			}
			h := byID[id]
			if h == nil {
				h = newDistribution()
				byID[id] = h
			}
			addBucket(TTFTBucketsMs, h.ttft, ttft)
			addBucket(ITLBucketsMs, h.itl, itl)
			h.noQueue = h.noQueue || nq
			h.count++
		}
		if err := rows.Err(); err != nil {
			return err
		}
		for id, h := range byID {
			ttft, _ := json.Marshal(h.ttft)
			itl, _ := json.Marshal(h.itl)
			_, err := tx.ExecContext(ctx, `INSERT OR REPLACE INTO latency_1m(instance_id,ts_min,ttft_buckets_json,itl_buckets_json,ttft_no_queue,count) VALUES(?,?,?,?,?,?)`, id, start, string(ttft), string(itl), h.noQueue, h.count)
			if err != nil {
				return err
			}
		}
		_, err = tx.ExecContext(ctx, "DELETE FROM settings WHERE key=?", pendingMinute(start))
		return err
	})
}
func (a *Aggregator) CleanupExpired(ctx context.Context, now time.Time, batchLimit int) error {
	if batchLimit <= 0 {
		return errors.New("清理批量上限必须大于零")
	}
	day := now.Add(-24 * time.Hour).Truncate(time.Minute).UnixMilli()
	month := now.Add(-30 * 24 * time.Hour).Truncate(time.Minute).UnixMilli()
	for _, q := range []struct {
		sql    string
		cutoff int64
	}{
		{`DELETE FROM samples_2s WHERE (series_id,ts) IN (SELECT series_id,ts FROM series CROSS JOIN samples_2s s ON series.id=s.series_id WHERE ts<? AND EXISTS (SELECT 1 FROM samples_1m m WHERE m.series_id=s.series_id AND m.ts_min=s.ts-s.ts%60000) LIMIT ?)`, day},
		// 旧版只汇总了延迟。删除明细前，先补齐仍有有效请求的分钟。
		{`INSERT INTO instance_speed_1m(instance_id,ts_min,last_finished_ts,predicted_tokens,eval_ms)
 SELECT instance_id,ts_min,finished_ts,predicted_tokens,eval_ms FROM (
 SELECT instance_id,finished_ts-finished_ts%60000 AS ts_min,finished_ts,predicted_tokens,eval_ms,
 row_number() OVER (PARTITION BY instance_id,finished_ts/60000 ORDER BY finished_ts DESC,id DESC) AS rank
 FROM requests r WHERE finished_ts<? AND predicted_tokens>0 AND eval_ms>0
 AND NOT EXISTS (SELECT 1 FROM instance_speed_1m s WHERE s.instance_id=r.instance_id AND s.ts_min=r.finished_ts-r.finished_ts%60000)) WHERE rank=1 LIMIT ?`, day},
		{`DELETE FROM requests WHERE id IN (SELECT id FROM requests r WHERE finished_ts<?
 AND (coalesce(predicted_tokens,0)<=0 OR coalesce(eval_ms,0)<=0 OR EXISTS (SELECT 1 FROM instance_speed_1m s
 WHERE s.instance_id=r.instance_id AND s.ts_min=r.finished_ts-r.finished_ts%60000 AND s.last_finished_ts>=r.finished_ts))
 AND EXISTS (SELECT 1 FROM latency_1m l WHERE l.instance_id=r.instance_id AND l.ts_min=r.finished_ts-r.finished_ts%60000
 AND l.count >= (SELECT count(*) FROM requests late WHERE late.instance_id=l.instance_id AND late.finished_ts>=l.ts_min AND late.finished_ts<l.ts_min+60000)) LIMIT ?)`, day},
		{`DELETE FROM samples_1m WHERE (series_id,ts_min) IN (SELECT series_id,ts_min FROM series CROSS JOIN samples_1m ON series.id=series_id WHERE ts_min<? LIMIT ?)`, month},
		{`DELETE FROM latency_1m WHERE (instance_id,ts_min) IN (SELECT instance_id,ts_min FROM instances CROSS JOIN latency_1m ON instances.id=instance_id WHERE ts_min<? LIMIT ?)`, month},
		{`DELETE FROM instance_speed_1m WHERE (instance_id,ts_min) IN (SELECT instance_id,ts_min FROM instances CROSS JOIN instance_speed_1m ON instances.id=instance_id WHERE ts_min<? LIMIT ?)`, month},
		{`DELETE FROM settings WHERE key IN (SELECT key FROM settings WHERE key GLOB 'journal_pending:*' AND updated_at<? LIMIT ?)`, day},
	} {
		var n int64
		for {
			err := a.Store.Write(ctx, func(tx *sql.Tx) error {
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

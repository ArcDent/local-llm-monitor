package telemetry

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strconv"
)

const latencyColumns = `coalesce(ttft_buckets_json,''),coalesce(itl_buckets_json,''),coalesce(ttft_no_queue,0),coalesce(count,0)`

const requestMaxIDSQL = `json_extract(l.ttft_buckets_json,'$.request_max_id')`
const liveMaxIDSQL = `coalesce(json_extract(l.ttft_buckets_json,'$.request_live_max_id'),` + requestMaxIDSQL + `)`

type minuteLatency struct {
	latencyHistograms
	requestMaxID int64
	liveMaxID    int64 // 清理后 SQLite 可能复用编号，此时去重上限低于历史最大编号。
}

func minuteTS(ts int64) int64 { return ts / minuteMS * minuteMS }

type requestRow struct {
	id        int64
	ttft, itl *float64
	noQueue   bool
}

func minuteRequests(ctx context.Context, tx *sql.Tx, start int64, instanceID string) (map[string][]requestRow, error) {
	rows, err := tx.QueryContext(ctx, `SELECT id,instance_id,ttft_ms,itl_ms,coalesce(ttft_no_queue,0)
 FROM requests WHERE finished_ts>=?1 AND finished_ts<?2 AND (?3='' OR instance_id=?3) ORDER BY id`, start, start+minuteMS, instanceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	byID := map[string][]requestRow{}
	for rows.Next() {
		var id string
		var r requestRow
		if err := rows.Scan(&r.id, &id, &r.ttft, &r.itl, &r.noQueue); err != nil {
			return nil, err
		}
		byID[id] = append(byID[id], r)
	}
	return byID, rows.Err()
}

func requestBuckets(rows []requestRow) distribution {
	d := newDistribution()
	for _, r := range rows {
		addBucket(TTFTBucketsMs, d.ttft, r.ttft)
		addBucket(ITLBucketsMs, d.itl, r.itl)
		d.noQueue = d.noQueue || r.noQueue
		d.count++
	}
	return *d
}

func loadLatency(ctx context.Context, tx *sql.Tx, id string, ts int64) (minuteLatency, error) {
	var h minuteLatency
	var a, b string
	var noQueue bool
	var count int64
	err := tx.QueryRowContext(ctx, `SELECT `+latencyColumns+`,coalesce(`+requestMaxIDSQL+`,0),coalesce(`+liveMaxIDSQL+`,0)
 FROM latency_1m l WHERE instance_id=? AND ts_min=?`, id, ts).Scan(&a, &b, &noQueue, &count, &h.requestMaxID, &h.liveMaxID)
	if errors.Is(err, sql.ErrNoRows) {
		return h, nil
	}
	if err != nil {
		return h, err
	}
	h.latencyHistograms, err = decodeLatency(a, b, noQueue, count)
	return h, err
}

func (h minuteLatency) save(ctx context.Context, tx *sql.Tx, id string, ts int64) error {
	buckets := func(native NativeHistogram, requests []int64) latencyBuckets {
		return latencyBuckets{Kind: "combined", Native: native, Requests: requests, RequestCount: h.requests.count}
	}
	first := struct {
		latencyBuckets
		RequestMaxID int64 `json:"request_max_id"`
		LiveMaxID    int64 `json:"request_live_max_id"`
	}{latencyBuckets: buckets(h.ttft, h.requests.ttft), RequestMaxID: h.requestMaxID, LiveMaxID: h.liveMaxID}
	if h.nativeNoQueue && h.requests.count > 0 {
		first.Kind = combinedNativeNoQueue
	}
	ttft, err := json.Marshal(first)
	if err != nil {
		return err
	}
	itl, err := json.Marshal(buckets(h.itl, h.requests.itl))
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT OR REPLACE INTO latency_1m(instance_id,ts_min,ttft_buckets_json,itl_buckets_json,ttft_no_queue,count)
 VALUES(?,?,?,?,?,?)`, id, ts, string(ttft), string(itl), h.nativeNoQueue || h.requests.noQueue, h.nativeCount+h.requests.count)
	return err
}

func pendingRequestMinute(ts int64, instanceID string) string {
	return "telemetry_req_minute:" + strconv.FormatInt(minuteTS(ts), 10) + ":" + instanceID
}

func pendingRequestPrefix(ts int64) string {
	return "telemetry_req_minute:" + strconv.FormatInt(minuteTS(ts), 10) + ":"
}

func instancePendingSQL(tsExpr, idExpr string) string {
	return `CASE WHEN EXISTS (SELECT 1 FROM settings WHERE key GLOB 'telemetry_req_minute:' || ` + tsExpr + ` || ':*') ` +
		`THEN EXISTS (SELECT 1 FROM settings WHERE key='telemetry_req_minute:' || ` + tsExpr + ` || ':' || ` + idExpr + `) ` +
		`ELSE EXISTS (SELECT 1 FROM settings WHERE key='telemetry_minute:' || ` + tsExpr + `) END`
}

func (a *Aggregator) upgradeExpiredLatency(ctx context.Context, day int64, limit int) error {
	type minute struct {
		id      string
		ts      int64
		pending bool
	}
	var last minute
	for {
		var batch []minute
		err := a.Store.Write(ctx, func(tx *sql.Tx) error {
			rows, err := tx.QueryContext(ctx, `SELECT instance_id,ts_min,
 `+instancePendingSQL("l.ts_min", "l.instance_id")+` FROM latency_1m l
 WHERE (instance_id,ts_min)>(?,?) AND ts_min<? AND coalesce(`+requestMaxIDSQL+`,0)=0
 ORDER BY instance_id,ts_min LIMIT ?`, last.id, last.ts, day, limit)
			if err != nil {
				return err
			}
			defer rows.Close()
			for rows.Next() {
				if err := rows.Scan(&last.id, &last.ts, &last.pending); err != nil {
					return err
				}
				batch = append(batch, last)
			}
			if err := rows.Err(); err != nil {
				return err
			}
			for _, m := range batch {
				h, err := loadLatency(ctx, tx, m.id, m.ts)
				if err != nil {
					return err
				}
				// 封存历史，但不把 SQLite 可能复用的编号 1 算作已汇总的明细。
				h.requestMaxID, h.liveMaxID = 1, 0
				if h.requests.count > 0 {
					byID, err := minuteRequests(ctx, tx, m.ts, m.id)
					if err != nil {
						return err
					}
					h.matchLegacyRequests(byID[m.id], m.pending)
				}
				if err := h.save(ctx, tx, m.id, m.ts); err != nil {
					return err
				}
			}
			return nil
		})
		if err != nil || len(batch) < limit {
			return err
		}
	}
}

func (h *minuteLatency) matchLegacyRequests(rows []requestRow, pending bool) bool {
	n, remaining := h.requests.count, int64(len(rows))
	// 日志跟随已标记待汇总时，等量的迟到请求也可能落在相同的桶里。
	if remaining < n || (remaining == n && pending) {
		return false
	}
	// 行数相等也可能全是迟到请求，旧桶必须能容纳每条明细中已有的延迟读数。
	prefix := requestBuckets(rows[:n])
	covers := func(old, live []int64) bool {
		for i, count := range live {
			if count > 0 && (i >= len(old) || count > old[i]) {
				return false
			}
		}
		return true
	}
	if prefix.noQueue && !h.requests.noQueue || !covers(h.requests.ttft, prefix.ttft) || !covers(h.requests.itl, prefix.itl) {
		return false
	}
	if remaining > n {
		h.add(latencyHistograms{requests: requestBuckets(rows[n:])})
	}
	h.requestMaxID = rows[len(rows)-1].id
	h.liveMaxID = h.requestMaxID
	return true
}

func recordLatency(ctx context.Context, tx *sql.Tx, instances []InstanceSample, ev *Event) error {
	ts := minuteTS(ev.TS)
	for _, inst := range instances {
		var ttft, itl NativeHistogram
		if inst.TTFTDelta != nil {
			ttft = *inst.TTFTDelta
		}
		if inst.ITLDelta != nil {
			itl = *inst.ITLDelta
		}
		n := max(ttft.total(), itl.total())
		if n == 0 {
			continue
		}
		h, err := loadLatency(ctx, tx, inst.InstanceID, ts)
		if err != nil {
			return err
		}
		h.ttft = MergeNativeHistogram(h.ttft, ttft)
		h.itl = MergeNativeHistogram(h.itl, itl)
		h.nativeCount += n
		h.nativeNoQueue = h.nativeNoQueue || inst.ttftNoQueue
		if err := h.save(ctx, tx, inst.InstanceID, ts); err != nil {
			return err
		}
		// 实时事件另带逐请求散点，只推送原生分布。
		h.requests = distribution{}
		ev.Latency = append(ev.Latency, h.point(inst.InstanceID, ts))
	}
	return nil
}

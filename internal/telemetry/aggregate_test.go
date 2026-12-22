package telemetry

import (
	"database/sql"
	"slices"
	"testing"
	"time"

	"local-llm-monitor/internal/store"
)

func TestRollupLateRequestAfterCleanup(t *testing.T) {
	ctx, db := t.Context(), openStore(t)
	a := Aggregator{Store: db}
	insert := func(task, finished int64, ttft float64) {
		t.Helper()
		check(t, db.InsertRequest(ctx, store.Request{InstanceID: "i", InvocationID: "a", TaskID: task, FinishedTS: finished,
			TTFTMs: &ttft, ITLMs: new(ttft / 8), TTFTNoQueue: task == 4, PredictedTokens: task, EvalMs: new(100.0)}))
	}
	cleanup := func(want int) {
		t.Helper()
		check(t, a.CleanupExpired(ctx, time.Unix(86461, 0), 1))
		var got int
		check(t, db.DB().QueryRow(`SELECT count(*) FROM requests`).Scan(&got))
		if got != want {
			t.Fatalf("清理后剩余 %d 条请求，期望 %d 条", got, want)
		}
	}
	insert(1, 1000, 1)
	insert(2, 2000, 2)
	insert(3, 3000, 4)
	check(t, a.RollupMinute(ctx, 0))
	var originalMaxID int64
	check(t, db.DB().QueryRow(`SELECT max(id) FROM requests`).Scan(&originalMaxID))
	cleanup(0)
	insert(4, 1500, 8)
	var lateID int64
	check(t, db.DB().QueryRow(`SELECT id FROM requests`).Scan(&lateID))
	cleanup(1)
	for range 2 {
		check(t, a.RollupMinute(ctx, 0))
		var ttft, itl string
		var count, maxID int64
		var noQueue bool
		check(t, db.DB().QueryRow(`SELECT `+latencyColumns+`,json_extract(ttft_buckets_json,'$.request_max_id')
 FROM latency_1m WHERE instance_id='i' AND ts_min=0`).Scan(&ttft, &itl, &noQueue, &count, &maxID))
		h, err := decodeLatency(ttft, itl, noQueue, count)
		check(t, err)
		want := [24]int64{1, 1, 1, 1}
		if count != 4 || h.requests.count != 4 || maxID != max(originalMaxID, lateID) || !noQueue ||
			!slices.Equal(h.requests.ttft, want[:]) || !slices.Equal(h.requests.itl, want[:]) {
			t.Fatal(count, maxID, h.requests)
		}
	}
	cleanup(0)
	r, err := (&QueryService{Store: db}).QueryRange(ctx, RangeQuery{Range: "24h", EndTS: minuteMS, MaxPoints: 1})
	check(t, err)
	if got := r.LastRequestSpeed["i"]; got.FinishedTS != 3000 || got.TokensPerSec != 30 {
		t.Fatal("较早完成的迟到请求覆盖了末次生成速度", got)
	}
}

func TestExpiredLegacyLatencyLateRequest(t *testing.T) {
	const old = `[1,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]`
	for _, order := range []string{"rollup-first", "cleanup-first", "sealed-before-arrival"} {
		t.Run(order, func(t *testing.T) {
			ctx, db := t.Context(), openStore(t)
			now := time.Unix(2*86400, 0)
			a := Aggregator{Store: db, Now: func() time.Time { return now }}
			check(t, db.Write(ctx, func(tx *sql.Tx) error {
				_, err := tx.Exec(`INSERT INTO latency_1m(instance_id,ts_min,ttft_buckets_json,itl_buckets_json,ttft_no_queue,count)
 VALUES ('i',0,?,?,1,1)`, old, old)
				return err
			}))
			cleanup := func(want int) {
				t.Helper()
				check(t, a.CleanupExpired(ctx, now, 1))
				var left, maxID, liveID int
				check(t, db.DB().QueryRow(`SELECT (SELECT count(*) FROM requests),
 json_extract(ttft_buckets_json,'$.request_max_id'),json_extract(ttft_buckets_json,'$.request_live_max_id') FROM latency_1m`).Scan(&left, &maxID, &liveID))
				if left != want || maxID != 1 || liveID != 0 {
					t.Fatalf("清理后剩余 %d 条，期望 %d 条，历史和在表编号上限为 %d、%d", left, want, maxID, liveID)
				}
			}
			if order == "sealed-before-arrival" {
				cleanup(0)
			}
			check(t, db.InsertRequest(ctx, store.Request{InstanceID: "i", InvocationID: "a", TaskID: 2, FinishedTS: 1000,
				TTFTMs: new(2.0), ITLMs: new(0.25)}))
			if order != "rollup-first" {
				cleanup(1)
			}
			for range 2 {
				check(t, a.RollupMinute(ctx, 0))
				var count, oldTTFT, newTTFT, oldITL, newITL int
				var noQueue bool
				check(t, db.DB().QueryRow(`SELECT count,ttft_no_queue,
 json_extract(ttft_buckets_json,'$.requests[0]'),json_extract(ttft_buckets_json,'$.requests[1]'),
 json_extract(itl_buckets_json,'$.requests[0]'),json_extract(itl_buckets_json,'$.requests[1]') FROM latency_1m`).Scan(&count, &noQueue, &oldTTFT, &newTTFT, &oldITL, &newITL))
				if count != 2 || !noQueue || oldTTFT != 1 || newTTFT != 1 || oldITL != 1 || newITL != 1 {
					t.Fatal(count, noQueue, oldTTFT, newTTFT, oldITL, newITL)
				}
			}
			cleanup(0)
		})
	}
}

func TestCleanupLegacyCombinedRequestBoundaries(t *testing.T) {
	ctx, db := t.Context(), openStore(t)
	const combined = `{"kind":"combined","native":{"bounds":[8],"counts":[4]},"request_max_id":0,"request_count":2,"requests":[2,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]}`
	check(t, db.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO latency_1m(instance_id,ts_min,ttft_buckets_json,itl_buckets_json,count)
 VALUES ('i',0,?1,?1,6),('i',60000,?1,?1,6),('i',120000,?1,?1,6)`, combined)
		return err
	}))
	// 第一份明细不全，第二份有同桶的待汇总请求，第三份保留了完整旧明细且新增了一条。
	check(t, db.SetSetting(ctx, pendingMinute(minuteMS), "1"))
	for i, ts := range []int64{0, minuteMS, 2 * minuteMS} {
		for task := range i + 1 {
			check(t, db.InsertRequest(ctx, store.Request{InstanceID: "i", InvocationID: "a", TaskID: int64(task), FinishedTS: ts,
				TTFTMs: new(1.0), ITLMs: new(0.125)}))
		}
	}
	check(t, (&Aggregator{Store: db}).CleanupExpired(ctx, time.Unix(2*86400, 0), 1))
	for _, tc := range []struct{ ts, left, maxID, requests int64 }{{0, 1, 1, 2}, {minuteMS, 2, 1, 2}, {2 * minuteMS, 0, 6, 3}} {
		var left, maxID, liveID, requests, count, native int64
		check(t, db.DB().QueryRow(`SELECT (SELECT count(*) FROM requests WHERE finished_ts=?1),
 json_extract(ttft_buckets_json,'$.request_max_id'),json_extract(ttft_buckets_json,'$.request_live_max_id'),
 json_extract(ttft_buckets_json,'$.request_count'),count,json_extract(ttft_buckets_json,'$.native.counts[0]')
 FROM latency_1m WHERE ts_min=?1`, tc.ts).Scan(&left, &maxID, &liveID, &requests, &count, &native))
		if left != tc.left || maxID != tc.maxID || liveID != 0 || requests != tc.requests || native != 4 || count != 4+requests {
			t.Fatal(tc, left, maxID, liveID, requests, count, native)
		}
	}
}

func TestRollupLegacyRequestCounts(t *testing.T) {
	ctx, db := t.Context(), openStore(t)
	a := Aggregator{Store: db, Now: func() time.Time { return time.Unix(86400, 0) }}
	const array = `[2,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]`
	const combined = `{"kind":"combined","requests":` + array + `,"request_count":2}`
	check(t, db.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO latency_1m(instance_id,ts_min,ttft_buckets_json,itl_buckets_json,ttft_no_queue,count)
 VALUES ('i',0,?,?,1,2),('i',60000,?,?,1,2)`, array, array, combined, combined)
		return err
	}))
	for _, tc := range []struct {
		ts          int64
		rows, total int
	}{{0, 2, 2}, {minuteMS, 1, 3}} {
		for i := range tc.rows {
			check(t, db.InsertRequest(ctx, store.Request{InstanceID: "i", InvocationID: "a", TaskID: int64(i), FinishedTS: tc.ts, TTFTMs: new(2.0)}))
		}
		for range 2 {
			check(t, a.RollupMinute(ctx, tc.ts))
		}
		var total, oldBucket, newBucket int
		var noQueue bool
		check(t, db.DB().QueryRow(`SELECT count,json_extract(ttft_buckets_json,'$.requests[0]'),
 json_extract(ttft_buckets_json,'$.requests[1]'),ttft_no_queue FROM latency_1m WHERE ts_min=?`, tc.ts).Scan(&total, &oldBucket, &newBucket, &noQueue))
		if total != tc.total || oldBucket != tc.total-tc.rows || newBucket != tc.rows || noQueue != (oldBucket > 0) {
			t.Fatal(tc, total, oldBucket, newBucket, noQueue)
		}
	}
}

func TestLegacyCombinedRollupBeforeCleanupMatchesOrder(t *testing.T) {
	ctx, db := t.Context(), openStore(t)
	now := time.Unix(2*86400, 0)
	a := Aggregator{Store: db, Now: func() time.Time { return now }}
	const combined = `{"kind":"combined","native":{"bounds":[8],"counts":[4]},"request_max_id":0,"request_count":2,"requests":[2,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]}`
	check(t, db.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec(`INSERT INTO latency_1m(instance_id,ts_min,ttft_buckets_json,itl_buckets_json,count)
 VALUES ('i',0,?1,?1,6),('i',60000,?1,?1,6),('i',120000,?1,?1,6)`, combined)
		return err
	}))
	check(t, db.SetSetting(ctx, pendingMinute(minuteMS), "1"))
	for i, ts := range []int64{0, minuteMS, 2 * minuteMS} {
		for task := range i + 1 {
			check(t, db.InsertRequest(ctx, store.Request{InstanceID: "i", InvocationID: "a", TaskID: int64(task), FinishedTS: ts,
				TTFTMs: new(1.0), ITLMs: new(0.125)}))
		}
	}
	// 先执行汇总（与调度器维护顺序一致），再执行清理，应与先清理后汇总得到相同结果且幂等。
	for range 2 {
		for _, ts := range []int64{0, minuteMS, 2 * minuteMS} {
			check(t, a.RollupMinute(ctx, ts))
		}
	}
	check(t, a.CleanupExpired(ctx, now, 1))
	for _, tc := range []struct{ ts, requests int64 }{{0, 3}, {minuteMS, 4}, {2 * minuteMS, 3}} {
		var left, requests, count, native int64
		check(t, db.DB().QueryRow(`SELECT (SELECT count(*) FROM requests WHERE finished_ts=?1),
 json_extract(ttft_buckets_json,'$.request_count'),count,json_extract(ttft_buckets_json,'$.native.counts[0]')
 FROM latency_1m WHERE ts_min=?1`, tc.ts).Scan(&left, &requests, &count, &native))
		if left != 0 || requests != tc.requests || native != 4 || count != 4+tc.requests {
			t.Fatal(tc, left, requests, count, native)
		}
	}
}

func TestLegacyPendingScopedPerInstanceAndSameMillisecondSpeed(t *testing.T) {
	for _, order := range []string{"rollup-first", "cleanup-first"} {
		t.Run(order, func(t *testing.T) {
			ctx, db := t.Context(), openStore(t)
			now := time.Unix(2*86400, 0)
			a := Aggregator{Store: db, Now: func() time.Time { return now }}
			const arr = `[2,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0]`
			check(t, db.Write(ctx, func(tx *sql.Tx) error {
				_, err := tx.Exec(`INSERT INTO instances(id) VALUES ('a'),('b');
 INSERT INTO latency_1m(instance_id,ts_min,ttft_buckets_json,itl_buckets_json,count)
 VALUES ('a',0,?1,?1,2),('b',0,?1,?1,2);
 INSERT INTO instance_speed_1m(instance_id,ts_min,last_finished_ts,predicted_tokens,eval_ms)
 VALUES ('a',0,1000,10,100),('b',0,1000,10,100)`, arr)
				return err
			}))
			// 实例 A 有 2 条完整旧明细（无新增）；实例 B 有 2 条同桶迟到明细且仅 B 登记待汇总，其中第 2 条同毫秒但速度更快。
			for task := range 2 {
				check(t, db.InsertRequest(ctx, store.Request{InstanceID: "a", InvocationID: "a", TaskID: int64(task), FinishedTS: 1000,
					TTFTMs: new(1.0), ITLMs: new(0.125), PredictedTokens: 10, EvalMs: new(100.0)}))
			}
			check(t, db.InsertRequest(ctx, store.Request{InstanceID: "b", InvocationID: "b", TaskID: 1, FinishedTS: 1000,
				TTFTMs: new(1.0), ITLMs: new(0.125), PredictedTokens: 10, EvalMs: new(100.0)}))
			check(t, db.InsertRequest(ctx, store.Request{InstanceID: "b", InvocationID: "b", TaskID: 2, FinishedTS: 1000,
				TTFTMs: new(1.0), ITLMs: new(0.125), PredictedTokens: 50, EvalMs: new(100.0)}))
			check(t, db.SetSetting(ctx, pendingRequestMinute(0, "b"), "1"))
			check(t, db.SetSetting(ctx, pendingMinute(0), "1"))
			if order == "rollup-first" {
				check(t, a.RollupMinute(ctx, 0))
				check(t, a.CleanupExpired(ctx, now, 1))
			} else {
				check(t, a.CleanupExpired(ctx, now, 1))
				check(t, a.RollupMinute(ctx, 0))
				check(t, a.CleanupExpired(ctx, now, 1))
			}
			var countA, countB, tokB int64
			check(t, db.DB().QueryRow(`SELECT count FROM latency_1m WHERE instance_id='a' AND ts_min=0`).Scan(&countA))
			check(t, db.DB().QueryRow(`SELECT count FROM latency_1m WHERE instance_id='b' AND ts_min=0`).Scan(&countB))
			check(t, db.DB().QueryRow(`SELECT predicted_tokens FROM instance_speed_1m WHERE instance_id='b' AND ts_min=0`).Scan(&tokB))
			if countA != 2 || countB != 4 || tokB != 50 {
				t.Fatalf("%s: countA=%d (want 2), countB=%d (want 4), tokB=%d (want 50)", order, countA, countB, tokB)
			}
		})
	}
}

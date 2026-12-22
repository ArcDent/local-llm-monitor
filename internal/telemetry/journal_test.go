package telemetry

import (
	"context"
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/testutil"
)

func openStore(t *testing.T) *store.Store {
	t.Helper()
	s, err := store.Open(filepath.Join(t.TempDir(), "data", "test.db"))
	check(t, err)
	t.Cleanup(func() { check(t, s.Close()) })
	check(t, s.Write(t.Context(), func(tx *sql.Tx) error {
		_, err := tx.Exec("INSERT INTO instances(id,unit_name) VALUES('i','llm-chatbot.service')")
		return err
	}))
	return s
}
func TestJournalPairingAcrossRestart(t *testing.T) {
	ctx := t.Context()
	db := openStore(t)
	raw, err := testutil.LoadFixture("journal.jsonl")
	check(t, err)
	var entries []JournalEntry
	for line := range strings.SplitSeq(strings.TrimSpace(string(raw)), "\n") {
		var e JournalEntry
		check(t, json.Unmarshal([]byte(line), &e))
		entries = append(entries, e)
	}
	var sample string
	deps := LogFollowerDeps{Store: db, OnParseFailure: func(unit, line string) { sample = line }}
	f := NewLogFollower(deps)
	for i, e := range entries {
		if i == 2 {
			f = NewLogFollower(deps)
			foreign := e
			foreign.InvocationID = "other"
			foreign.Message = strings.Replace(e.Message, "300.00", "999.00", 1)
			check(t, f.FeedEntry(ctx, foreign))
		}
		check(t, f.FeedEntry(ctx, e))
		cur, err := db.GetSetting(ctx, "journal_cursor")
		check(t, err)
		if cur != e.Cursor {
			t.Fatal(cur)
		}
	}
	var count, finished, prompt, decoded int64
	var ttft, itl float64
	var noQueue bool
	check(t, db.DB().QueryRow(`SELECT count(*),finished_ts,ttft_ms,ttft_no_queue,itl_ms,prompt_tokens,predicted_tokens FROM requests`).Scan(&count, &finished, &ttft, &noQueue, &itl, &prompt, &decoded))
	if count != 1 || finished != 1797163200420 || ttft != 120 || !noQueue || itl != 30 || prompt != 24 || decoded != 10 {
		t.Fatal(count, finished, ttft, noQueue, itl, prompt, decoded)
	}
	ev, ok := ParseLogLine("u", "id", time.Now(), "slot launch_slot_: id 0 | task_id = 17 | processing task")
	if !ok || ev.TaskID != 17 {
		t.Fatal(ev)
	}
	bad := entries[2]
	bad.Message = "slot print_timing | eval time = changed format"
	bad.Cursor = "bad"
	check(t, f.FeedEntry(ctx, bad))
	if sample != bad.Message || !f.LatencyUnavailable(ctx, "i") {
		t.Fatal("missing failure status or sample", sample)
	}
	bad.Message = "slot print_timing: task 5 | eval time = bad | Authorization: Bearer synthetic"
	check(t, f.FeedEntry(ctx, bad))
	if strings.Contains(sample, "synthetic") {
		t.Fatal("解析失败样本包含鉴权内容")
	}
}
func TestJournalChildResume(t *testing.T) {
	s := openStore(t)
	dir := t.TempDir()
	data, err := testutil.LoadFixture("journal.jsonl")
	check(t, err)
	put(t, dir, "entries", string(data))
	t.Setenv("TESTDIR", dir)
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
	check(t, os.Chmod(put(t, dir, "journalctl", `#!/bin/sh
echo "$@" >> "$TESTDIR/args"
case "$*" in *--lines=0*) cat "$TESTDIR/entries";; esac
`), 0700))
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- NewLogFollower(LogFollowerDeps{Store: s}).Run(ctx) }()
	for ctx.Err() == nil {
		b, _ := os.ReadFile(filepath.Join(dir, "args"))
		if strings.Contains(string(b), "--after-cursor=fixture-cursor-4") {
			cancel()
			<-done
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("journalctl 没有从已提交的游标续读")
}

func TestJournalCancellationThrottlingAndAvailability(t *testing.T) {
	ctx := t.Context()
	db := openStore(t)
	var sample string
	f := NewLogFollower(LogFollowerDeps{Store: db, OnParseFailure: func(unit, line string) { sample = unit + ":" + line }})
	e := JournalEntry{Unit: "llm-chatbot.service", RealtimeTimestamp: "2000000", InvocationID: "run"}
	feed := func(text string) { e.Cursor = text; e.Message = text; check(t, f.FeedEntry(ctx, e)) }
	feed("launch_slot_ task 1")
	feed("release task 1")
	if f.LatencyUnavailable(ctx, "i") {
		t.Fatal("客户端取消被当成解析错误")
	}
	for range 199 {
		feed("unrelated")
	}
	if cur, err := db.GetSetting(ctx, "journal_cursor"); err != nil || cur != "release task 1" {
		t.Fatal(cur, err)
	}
	feed("last unrelated")
	if cur, err := db.GetSetting(ctx, "journal_cursor"); err != nil || cur != "last unrelated" {
		t.Fatal(cur, err)
	}
	feed("slot print_timing: eval time = incompatible password=private")
	if !strings.Contains(sample, "llm-chatbot.service:slot print_timing") || strings.Contains(sample, "private") {
		t.Fatal(sample)
	}
	q := QueryService{Store: db}
	b := NewEventBroker(db)
	ch, stop := b.Subscribe("s", "local", 1)
	defer stop()
	s := Scheduler{Store: db, Broker: b}
	for n, want := range []bool{true, false} {
		if !want {
			feed("launch_slot_ task 2")
			feed("print_timing task 2 prompt eval time = 12 ms / 1 tokens")
			feed("print_timing task 2 eval time = 7 ms / 1 tokens")
			feed("release task 2")
		}
		r, err := q.QueryRange(ctx, RangeQuery{Range: "15m", MaxPoints: 20})
		check(t, err)
		check(t, s.record(ctx, HostSample{TS: int64(2000 + n*2000)}, nil, LiveGPUSnapshot{}))
		ev := <-ch
		if r.LatencyUnavailable["i"] != want || ev.LatencyUnavailable["i"] != want {
			t.Fatal(r.LatencyUnavailable, ev.LatencyUnavailable)
		}
	}
}

func TestJournalIgnoresNonEvalTimingLines(t *testing.T) {
	ctx := t.Context()
	db := openStore(t)
	f := NewLogFollower(LogFollowerDeps{Store: db, OnParseFailure: func(_, sample string) {
		t.Errorf("非延迟计时行触发告警: %s", sample)
	}})
	for _, text := range []string{
		"graphs reused = 4", "graph reallocs = 2", "prompt processing, n_tokens = 128",
		"total time = 80 ms", "load time = 20 ms", "sample time = 2 ms",
	} {
		message := "slot print_timing: " + text
		ts := time.Unix(2, 0)
		event, ok := ParseLogLine("llm-chatbot.service", "run", ts, message)
		if ok || event != (LogEvent{Unit: "llm-chatbot.service", InvocationID: "run", TS: ts}) {
			t.Fatalf("非延迟计时行未静默跳过: %+v, %v", event, ok)
		}
		check(t, f.FeedEntry(ctx, JournalEntry{Unit: event.Unit, InvocationID: "run", RealtimeTimestamp: "2000000", Message: message}))
		if f.LatencyUnavailable(ctx, "i") {
			t.Fatal("非延迟计时行标记了延迟不可用")
		}
	}
	for _, message := range []string{
		"print_timing eval time = 1 ms / 1 tokens Authorization: Bearer synthetic",
		"print_timing task 1 eval time = bad ms / 1 tokens api_key=synthetic",
		"print_timing task 1 prompt eval time = 1.2.3 ms / 1 tokens password=synthetic",
	} {
		event, ok := ParseLogLine("unit", "run", time.Now(), message)
		if ok || event.Kind != "invalid" || strings.Contains(event.Sample, "synthetic") {
			t.Fatalf("异常延迟计时行未保留脱敏失败事件: %+v, %v", event, ok)
		}
	}
}

func TestJournalParseFailureThrottleIsPerInstanceAndKeepsStatusWrites(t *testing.T) {
	ctx := t.Context()
	db := openStore(t)
	check(t, db.Write(ctx, func(tx *sql.Tx) error {
		_, err := tx.Exec("INSERT INTO instances(id,unit_name) VALUES('other','llm-other.service')")
		return err
	}))
	now := time.Unix(100, 0)
	calls := map[string]int{}
	f := NewLogFollower(LogFollowerDeps{Store: db, Now: func() time.Time { return now }, OnParseFailure: func(unit, sample string) {
		calls[unit]++
		if strings.Contains(sample, "synthetic") {
			t.Errorf("告警泄漏鉴权内容: %s", sample)
		}
	}})
	fail := func(unit, id string, want int) {
		t.Helper()
		check(t, db.Write(ctx, func(tx *sql.Tx) error {
			_, err := tx.Exec("DELETE FROM settings WHERE key=?", "latency_unavailable:"+id)
			return err
		}))
		check(t, f.FeedEntry(ctx, JournalEntry{Unit: unit, RealtimeTimestamp: "2000000", Message: "print_timing task 1 eval time = broken Authorization: Bearer synthetic"}))
		if calls[unit] != want || !f.LatencyUnavailable(ctx, id) {
			t.Fatalf("%s 告警次数 %d，期望 %d；节流不能跳过不可用状态写入", unit, calls[unit], want)
		}
	}
	fail("llm-chatbot.service", "i", 1)
	fail("llm-chatbot.service", "i", 1)
	now = now.Add(time.Minute - time.Nanosecond)
	fail("llm-chatbot.service", "i", 1)
	fail("llm-other.service", "other", 1)
	now = now.Add(time.Nanosecond)
	fail("llm-chatbot.service", "i", 2)
	fail("llm-other.service", "other", 1)
	now = now.Add(time.Minute + time.Second)
	fail("llm-chatbot.service", "i", 3)
	fail("llm-other.service", "other", 2)
	check(t, db.Write(ctx, func(tx *sql.Tx) error {
		if _, err := tx.Exec("UPDATE instances SET deleted_at=1 WHERE id='i'"); err != nil {
			return err
		}
		_, err := tx.Exec("INSERT INTO instances(id,unit_name) VALUES('retaken','llm-chatbot.service')")
		return err
	}))
	fail("llm-chatbot.service", "retaken", 4)
	fail("llm-chatbot.service", "retaken", 4)
}

func TestJournalSkipsNativeFrameworks(t *testing.T) {
	for _, kind := range []string{"sglang", "ktransformers", "vllm"} {
		t.Run(kind, func(t *testing.T) {
			ctx, db := t.Context(), openStore(t)
			useFramework(t, db, kind)
			f := NewLogFollower(LogFollowerDeps{Store: db, OnParseFailure: func(_, _ string) { t.Error("不应解析该框架的日志") }})
			for _, line := range []string{"launch_slot_ task 1", "print_timing task 1 prompt eval time = 5 ms / 1 tokens", "print_timing task 1 eval time = 20 ms / 2 tokens", "release task 1", "launch_slot_ task 2", "print_timing eval time = incompatible"} {
				check(t, f.FeedEntry(ctx, JournalEntry{Cursor: line, Unit: "llm-chatbot.service", RealtimeTimestamp: "2000000", InvocationID: "run", Message: line}))
			}
			var n int
			check(t, db.DB().QueryRow(`SELECT (SELECT count(*) FROM requests)+(SELECT count(*) FROM settings WHERE key GLOB 'journal_pending:*')`).Scan(&n))
			cur, err := db.GetSetting(ctx, "journal_cursor")
			check(t, err)
			if n != 0 || f.LatencyUnavailable(ctx, "i") || cur != "print_timing eval time = incompatible" {
				t.Fatal(n, cur)
			}
		})
	}
}

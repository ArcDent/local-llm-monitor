package telemetry

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/store"
)

type JournalEntry struct {
	Cursor            string `json:"__CURSOR"`
	RealtimeTimestamp string `json:"__REALTIME_TIMESTAMP"`
	Unit              string `json:"_SYSTEMD_USER_UNIT"`
	InvocationID      string `json:"_SYSTEMD_INVOCATION_ID"`
	Message           string `json:"MESSAGE"`
}
type LogEvent struct {
	Unit, InvocationID, Kind, Sample string
	TS                               time.Time
	TaskID, Tokens                   int64
	DurationMs                       float64
}

var (
	logKind     = regexp.MustCompile(`\b(launch_slot_|print_timing|release)\b`)
	sensitive   = regexp.MustCompile(`(?i)(?:authorization|bearer|api[_ -]?key)\b.*`)
	taskPattern = regexp.MustCompile(`\btask(?:_id)?[\s:=]+(\d+)\b`)
	evalTiming  = regexp.MustCompile(`\beval time\s*=`)
	timing      = regexp.MustCompile(`(prompt\s+)?eval time\s*=\s*([0-9.]+)\s*ms\s*/\s*(\d+)\s+tokens?\b`)
)

func ParseLogLine(unit, invocationID string, ts time.Time, message string) (LogEvent, bool) {
	e := LogEvent{Unit: unit, InvocationID: invocationID, TS: ts}
	kind := logKind.FindStringSubmatch(message)
	if kind == nil || kind[1] == "print_timing" && !evalTiming.MatchString(message) {
		return e, false
	}
	e.Kind = "invalid"
	e.Sample = auth.ScrubText(sensitive.ReplaceAllString(message, "[已隐藏鉴权内容]"))
	task := taskPattern.FindStringSubmatch(message)
	if task == nil {
		return e, false
	}
	var err error
	e.TaskID, err = strconv.ParseInt(task[1], 10, 64)
	if err != nil {
		return e, false
	}
	if kind[1] == "print_timing" {
		match := timing.FindStringSubmatch(message)
		if match == nil {
			return e, false
		}
		e.DurationMs, err = strconv.ParseFloat(match[2], 64)
		if err != nil {
			return e, false
		}
		e.Tokens, err = strconv.ParseInt(match[3], 10, 64)
		if err != nil {
			return e, false
		}
		e.Kind = "eval"
		if match[1] != "" {
			e.Kind = "prompt"
		}
	} else {
		e.Kind = kind[1]
	}
	e.Sample = ""
	return e, true
}

type LogFollowerDeps struct {
	Store          *store.Store
	Now            func() time.Time
	OnParseFailure func(unit, line string)
}
type LogFollower struct {
	d           LogFollowerDeps
	mu          sync.Mutex
	skipped     int
	lastSaved   time.Time
	lastFailure map[string]time.Time
}

func NewLogFollower(d LogFollowerDeps) *LogFollower {
	if d.OnParseFailure == nil {
		d.OnParseFailure = func(unit, line string) { slog.Warn("无法解析实例延迟", "unit", unit, "sample", line) }
	}
	if d.Now == nil {
		d.Now = time.Now
	}
	return &LogFollower{d: d, lastFailure: make(map[string]time.Time)}
}
func (f *LogFollower) LatencyUnavailable(ctx context.Context, id string) bool {
	_, err := f.d.Store.GetSetting(ctx, "latency_unavailable:"+id)
	return !errors.Is(err, sql.ErrNoRows)
}
func (f *LogFollower) FeedEntry(ctx context.Context, entry JournalEntry) error {
	micros, err := strconv.ParseInt(entry.RealtimeTimestamp, 10, 64)
	if err != nil {
		return err
	}
	e, ok := ParseLogLine(entry.Unit, entry.InvocationID, time.UnixMicro(micros), entry.Message)
	f.mu.Lock()
	defer f.mu.Unlock()
	if !ok && e.Kind == "" {
		f.skipped++
		if f.skipped < 200 && time.Since(f.lastSaved) < 5*time.Second {
			return nil
		}
	}
	// 游标与未完成的请求一起提交，监控进程在两行之间退出也能继续配对。
	err = f.d.Store.Write(ctx, func(tx *sql.Tx) error {
		set := func(key, value string) error {
			_, err := tx.ExecContext(ctx, `INSERT OR REPLACE INTO settings(key,value,updated_at) VALUES(?,?,?)`, key, value, e.TS.UnixMilli())
			return err
		}
		if err := set("journal_cursor", entry.Cursor); err != nil || !ok && e.Kind == "" {
			return err
		}
		var id, kind string
		err := tx.QueryRowContext(ctx, `SELECT instances.id,coalesce(fv.framework,'') FROM instances
 LEFT JOIN framework_versions fv ON fv.id=instances.framework_version_id
 WHERE instances.unit_name=? AND instances.deleted_at IS NULL`, entry.Unit).Scan(&id, &kind)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		if kind != "" && kind != "llama.cpp" {
			return nil
		}
		status := "latency_unavailable:" + id
		if !ok && e.Kind == "invalid" {
			now := f.d.Now()
			if last, ok := f.lastFailure[id]; !ok || now.Sub(last) >= time.Minute {
				f.lastFailure[id] = now
				f.d.OnParseFailure(e.Unit, e.Sample)
			}
			return set(status, "1")
		}
		if e.InvocationID == "" {
			return nil
		}
		key := fmt.Sprintf("journal_pending:%s:%s:%d", entry.Unit, e.InvocationID, e.TaskID)
		r := store.Request{InstanceID: id, InvocationID: e.InvocationID, TaskID: e.TaskID, TTFTNoQueue: true}
		if e.Kind != "launch_slot_" {
			var b string
			err := tx.QueryRowContext(ctx, "SELECT value FROM settings WHERE key=?", key).Scan(&b)
			if errors.Is(err, sql.ErrNoRows) {
				return nil
			}
			if err != nil {
				return err
			}
			if err := json.Unmarshal([]byte(b), &r); err != nil {
				return err
			}
		}
		switch e.Kind {
		case "prompt":
			r.TTFTMs = &e.DurationMs
			r.PromptTokens = e.Tokens
		case "eval":
			r.EvalMs = &e.DurationMs
			r.PredictedTokens = e.Tokens
			if e.Tokens > 0 {
				r.ITLMs = new(e.DurationMs / float64(e.Tokens))
			}
		case "release":
			if _, err := tx.ExecContext(ctx, "DELETE FROM settings WHERE key=?", key); err != nil {
				return err
			}
			if r.TTFTMs == nil || r.EvalMs == nil {
				return nil
			}
			if _, err := tx.ExecContext(ctx, "DELETE FROM settings WHERE key=?", status); err != nil {
				return err
			}
			_, err = tx.ExecContext(ctx, `INSERT INTO requests(instance_id,invocation_id,task_id,finished_ts,ttft_ms,ttft_no_queue,itl_ms,prompt_tokens,predicted_tokens,eval_ms)
 VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(instance_id,invocation_id,task_id,finished_ts) DO NOTHING`, r.InstanceID, r.InvocationID, r.TaskID, e.TS.UnixMilli(), r.TTFTMs, r.TTFTNoQueue, r.ITLMs, r.PromptTokens, r.PredictedTokens, r.EvalMs)
			if err != nil {
				return err
			}
			if err := set(pendingRequestMinute(e.TS.UnixMilli(), r.InstanceID), "1"); err != nil {
				return err
			}
			return set(pendingMinute(e.TS.UnixMilli()), "1")
		}
		b, err := json.Marshal(r)
		if err != nil {
			return err
		}
		return set(key, string(b))
	})
	if err == nil {
		f.skipped = 0
		f.lastSaved = time.Now()
	}
	return err
}
func (f *LogFollower) Run(ctx context.Context) error {
	for ctx.Err() == nil {
		cursor, err := f.d.Store.GetSetting(ctx, "journal_cursor")
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		args := []string{"--user", "-f", "-o", "json", "--output-fields=_SYSTEMD_USER_UNIT,_SYSTEMD_INVOCATION_ID,MESSAGE"}
		if cursor == "" {
			args = append(args, "--lines=0")
		} else {
			args = append(args, "--after-cursor="+cursor, "--no-tail")
		}
		if err := f.follow(ctx, args); err != nil && ctx.Err() == nil {
			slog.Warn("日志跟随中断，将从已提交的游标重试", "error", err)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Second):
		}
	}
	return ctx.Err()
}
func (f *LogFollower) follow(ctx context.Context, args []string) error {
	child, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd := exec.CommandContext(child, "journalctl", args...)
	out, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	scanner := bufio.NewScanner(out)
	scanner.Buffer(nil, 4<<20)
	for scanner.Scan() {
		var entry JournalEntry
		if err = json.Unmarshal(scanner.Bytes(), &entry); err != nil {
			continue
		}
		// 在流中筛选，跟随启动后才创建的服务也能立即被识别。
		if !strings.HasPrefix(entry.Unit, "llm-") || !strings.HasSuffix(entry.Unit, ".service") {
			continue
		}
		if err = f.FeedEntry(ctx, entry); err != nil {
			break
		}
	}
	if err != nil || scanner.Err() != nil {
		cancel()
	}
	return errors.Join(err, scanner.Err(), cmd.Wait())
}

package systemd

import (
	"context"
	"errors"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/godbus/dbus/v5"
)

type fakeBus struct {
	bus
	subscribed   bool
	closed       bool
	result       string
	resultOnPoll string
	jobResult    chan<- string
	calls        []string
	states       []string
	polls        []time.Time
	properties   map[string]any
}

func (b *fakeBus) Subscribe() error { b.subscribed = true; return nil }
func (b *fakeBus) Close()           { b.closed = true }

func (b *fakeBus) submit(ctx context.Context, action, name, mode string, ch chan<- string) (int, error) {
	if !b.subscribed || name != "llmmon-test-job.service" || mode != "replace" {
		return 0, errors.New("作业提交前未订阅，或服务名、作业模式不符")
	}
	if _, ok := ctx.Deadline(); !ok || cap(ch) < 1 {
		return 0, errors.New("作业没有截止时间或无法接收提前到达的信号")
	}
	b.calls = append(b.calls, action)
	b.jobResult = ch
	if b.result != "" {
		ch <- b.result
	}
	return 42, nil
}

func (b *fakeBus) StartUnitContext(ctx context.Context, name, mode string, ch chan<- string) (int, error) {
	return b.submit(ctx, "start", name, mode, ch)
}
func (b *fakeBus) StopUnitContext(ctx context.Context, name, mode string, ch chan<- string) (int, error) {
	return b.submit(ctx, "stop", name, mode, ch)
}
func (b *fakeBus) RestartUnitContext(ctx context.Context, name, mode string, ch chan<- string) (int, error) {
	return b.submit(ctx, "restart", name, mode, ch)
}
func (b *fakeBus) GetUnitPropertiesContext(context.Context, string) (map[string]any, error) {
	if b.resultOnPoll != "" {
		b.jobResult <- b.resultOnPoll
	}
	i := len(b.polls)
	b.polls = append(b.polls, time.Now())
	var id uint32
	if i+1 < len(b.states) {
		id = 42
	}
	return map[string]any{"ActiveState": b.states[i], "Job": []any{id, dbus.ObjectPath("/")}}, nil
}

func TestJobSignals(t *testing.T) {
	b := &fakeBus{result: "done"}
	m, err := newManager(b)
	if err != nil {
		t.Fatal(err)
	}
	for _, op := range []func(context.Context, string, time.Duration) error{m.StartUnit, m.RestartUnit, m.StopUnit} {
		if err := op(t.Context(), "llmmon-test-job.service", time.Second); err != nil {
			t.Fatal(err)
		}
	}
	if strings.Join(b.calls, ",") != "start,restart,stop" {
		t.Fatal(b.calls)
	}
	b.result = "dependency"
	if err := m.StartUnit(t.Context(), "llmmon-test-job.service", time.Second); err == nil || !strings.Contains(err.Error(), "dependency") {
		t.Fatalf("作业失败原因丢失: %v", err)
	}
	if err := m.Close(); err != nil || !b.closed {
		t.Fatalf("没有关闭连接: %v", err)
	}
}

func TestLostJobSignal(t *testing.T) {
	for _, tc := range []struct {
		name   string
		op     func(Manager, context.Context, string, time.Duration) error
		states []string
	}{
		{"start", Manager.StartUnit, []string{"activating", "active"}},
		{"stop", Manager.StopUnit, []string{"deactivating", "inactive"}},
		// 重启刚排队时旧进程仍是 active，不能提前报成功。
		{"restart", Manager.RestartUnit, []string{"active", "activating", "active"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				b := &fakeBus{states: tc.states}
				m, err := newManager(b)
				if err != nil {
					t.Fatal(err)
				}
				start := time.Now()
				if err := tc.op(m, t.Context(), "llmmon-test-job.service", 5*time.Second); err != nil {
					t.Fatal(err)
				}
				if len(b.polls) != len(tc.states) {
					t.Fatalf("轮询次数: %d", len(b.polls))
				}
				for i, at := range b.polls {
					if at.Sub(start) != time.Duration(i+1)*time.Second {
						t.Fatalf("轮询时间: %v", b.polls)
					}
				}
			})
		})
	}
}

func TestJobTimeoutAndCancellation(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		b := &fakeBus{states: []string{"activating", "activating"}}
		m, err := newManager(b)
		if err != nil {
			t.Fatal(err)
		}
		start := time.Now()
		limit := 1500 * time.Millisecond
		err = m.StartUnit(t.Context(), "llmmon-test-job.service", limit)
		if !errors.Is(err, context.DeadlineExceeded) || time.Since(start) != limit || len(b.polls) != 1 {
			t.Fatalf("超时: %v, 用时 %v", err, time.Since(start))
		}
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		if err := m.StopUnit(ctx, "llmmon-test-job.service", time.Minute); !errors.Is(err, context.Canceled) || len(b.calls) != 1 {
			t.Fatalf("取消后仍提交作业: %v", err)
		}
	})
}

func TestJobSignalDuringPoll(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		b := &fakeBus{states: []string{"active"}, resultOnPoll: "canceled"}
		m, err := newManager(b)
		if err != nil {
			t.Fatal(err)
		}
		err = m.RestartUnit(t.Context(), "llmmon-test-job.service", 3*time.Second)
		if err == nil || !strings.Contains(err.Error(), "canceled") {
			t.Fatalf("旧进程仍在运行，但重启作业已取消: %v", err)
		}
	})
}

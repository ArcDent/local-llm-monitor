package systemd

import (
	"context"
	"errors"
	"testing"
	"testing/synctest"
	"time"

	sd "github.com/coreos/go-systemd/v22/dbus"
	"github.com/godbus/dbus/v5"
)

type brokenBus struct{ fakeBus }

func (b *brokenBus) Connected() bool { return !b.closed }
func (b *brokenBus) GetAllPropertiesContext(context.Context, string) (map[string]any, error) {
	return nil, dbus.ErrClosed
}

func TestReconnectBackoffAndProperties(t *testing.T) {
	old := &brokenBus{}
	managerAPI, err := newManager(old)
	if err != nil {
		t.Fatal(err)
	}
	m := managerAPI.(*manager)
	now := time.Now()
	m.now = func() time.Time { return now }
	m.parent = t.Context()
	next := &fakeBus{properties: map[string]any{"MainPID": uint32(41)}}
	attempts := 0
	m.open = func(ctx context.Context) (Manager, error) {
		if ctx != t.Context() {
			t.Error("连接使用了请求上下文")
		}
		attempts++
		if attempts <= 7 {
			return nil, dbus.ErrClosed
		}
		return newManager(next)
	}
	for i, sec := range []int{1, 2, 4, 8, 16, 30, 30} {
		for range 2 {
			if _, err := m.GetUnitProperties(t.Context(), "a"); !errors.Is(err, ErrDisconnected) {
				t.Fatal(err)
			}
		}
		if attempts != i+1 || !m.retryAt.Equal(now.Add(time.Duration(sec)*time.Second)) {
			t.Fatal(attempts, m.retryAt)
		}
		now = m.retryAt
	}
	p, err := m.GetUnitProperties(t.Context(), "a")
	if err != nil || p.MainPID != 41 || !next.subscribed || !old.closed || m.connGen != 2 {
		t.Fatal(p, err)
	}
}

func TestReconnectTimeoutBeforeJobSubmission(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		old := &brokenBus{}
		api, err := newManager(old)
		if err != nil {
			t.Fatal(err)
		}
		old.Close()
		m := api.(*manager)
		m.parent = t.Context()
		next := &fakeBus{}
		m.open = func(context.Context) (Manager, error) {
			next.properties = map[string]any{"ActiveState": "active", "MainPID": uint32(44), "InvocationID": []byte{1}}
			time.Sleep(2 * time.Second)
			return newManager(next)
		}
		const name = "llmmon-test-job.service"
		err = m.StartUnit(t.Context(), name, time.Second)
		if !errors.Is(err, ErrJobNotSubmitted) || !errors.Is(err, ErrDisconnected) || !errors.Is(err, context.DeadlineExceeded) {
			t.Fatal(err)
		}
		p, err := m.GetUnitProperties(t.Context(), name)
		if err != nil || p.MainPID != 44 || len(old.calls)+len(next.calls) != 0 {
			t.Fatal(p, err, old.calls, next.calls)
		}
	})
}

func TestReconnectDuringJob(t *testing.T) {
	for _, tc := range []struct {
		action, target string
		op             func(Manager, context.Context, string, time.Duration) error
	}{{"start", "active", Manager.StartUnit}, {"stop", "inactive", Manager.StopUnit}, {"restart", "active", Manager.RestartUnit}} {
		t.Run(tc.action, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				const name = "llmmon-test-job.service"
				old := &brokenBus{}
				old.onSubmit = old.Close
				api, err := newManager(old)
				if err != nil {
					t.Fatal(err)
				}
				m := api.(*manager)
				next := &reconcileBus{checkCtx: func(context.Context) {}}
				next.states = []string{tc.target}
				m.parent = t.Context()
				m.open = func(context.Context) (Manager, error) { return newManager(next) }
				err = tc.op(api, t.Context(), name, 3*time.Second)
				if tc.action == "stop" && err != nil || tc.action != "stop" && !errors.Is(err, ErrJobOutcomeInferred) ||
					len(old.calls) != 1 || len(next.calls) != 0 || len(next.polls) != 1 || !next.subscribed {
					t.Fatal(err, old.calls, next.calls)
				}
				next.jobs = []sd.JobStatus{{Id: 42, Unit: name, JobType: tc.action, Status: "running"}}
				err = m.cancelPending(t.Context(), submittedJob{id: 42, unit: name, action: tc.action, connGen: 1})
				if err == nil || len(next.canceled) > 0 {
					t.Fatal("换连接后不应撤销旧作业", err, next.canceled)
				}
			})
		})
	}
}

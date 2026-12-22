package systemd

import (
	"context"
	"errors"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	sd "github.com/coreos/go-systemd/v22/dbus"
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
	jobs         []sd.JobStatus
	onSubmit     func()
	submitErr    error
}

func (b *fakeBus) Subscribe() error                                        { b.subscribed = true; return nil }
func (b *fakeBus) Close()                                                  { b.closed = true }
func (b *fakeBus) ListJobsContext(context.Context) ([]sd.JobStatus, error) { return b.jobs, nil }

func TestListUnitJobs(t *testing.T) {
	const name = "llmmon-test-job.service"
	m, err := newManager(&fakeBus{jobs: []sd.JobStatus{
		{Id: 41, Unit: "other.service", JobType: "start", Status: "waiting"},
		{Id: 42, Unit: name, JobType: "restart", Status: "running"},
		{Id: 43, Unit: name, JobType: "start", Status: "done"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	jobs, err := m.(JobInspector).ListUnitJobs(t.Context(), name)
	if err != nil || len(jobs) != 1 || jobs[0] != (ActiveJob{ID: 42, Unit: name, Type: "restart", State: "running"}) {
		t.Fatalf("单元的活跃作业: %+v, %v", jobs, err)
	}
}

func (b *fakeBus) submit(ctx context.Context, action, name, mode string, ch chan<- string) (int, error) {
	if !b.subscribed || name != "llmmon-test-job.service" || mode != "replace" {
		return 0, errors.New("作业提交前未订阅，或服务名、作业模式不符")
	}
	if _, ok := ctx.Deadline(); !ok || cap(ch) < 1 {
		return 0, errors.New("作业没有截止时间或无法接收提前到达的信号")
	}
	b.calls = append(b.calls, action)
	b.jobResult = ch
	if b.onSubmit != nil {
		b.onSubmit()
	}
	if b.submitErr != nil {
		return 0, b.submitErr
	}
	if b.result != "" {
		ch <- b.result
	}
	return 42, nil
}

type reconcileBus struct {
	fakeBus
	canceled []uint32
	checkCtx func(context.Context)
}

func (b *reconcileBus) ListJobsContext(ctx context.Context) ([]sd.JobStatus, error) {
	b.checkCtx(ctx)
	b.calls = append(b.calls, "list")
	return b.jobs, nil
}

func (b *reconcileBus) CancelJobContext(ctx context.Context, id uint32) error {
	b.checkCtx(ctx)
	b.calls = append(b.calls, "cancel")
	b.canceled = append(b.canceled, id)
	return nil
}

func (b *reconcileBus) GetAllPropertiesContext(ctx context.Context, name string) (map[string]any, error) {
	b.checkCtx(ctx)
	b.calls = append(b.calls, "properties")
	return b.fakeBus.GetAllPropertiesContext(ctx, name)
}

type blockingCancelBus struct {
	fakeBus
	entered, release chan struct{}
}

func (b *blockingCancelBus) CancelJobContext(ctx context.Context, _ uint32) error {
	close(b.entered)
	select {
	case <-b.release:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func TestCancelPendingDoesNotBlockProperties(t *testing.T) {
	const name = "llmmon-test-job.service"
	b := &blockingCancelBus{entered: make(chan struct{}), release: make(chan struct{})}
	b.jobs = []sd.JobStatus{{Id: 42, Unit: name, JobType: "start", Status: "running"}}
	b.properties = map[string]any{"MainPID": uint32(77)}
	api, err := newManager(b)
	if err != nil {
		t.Fatal(err)
	}
	m := api.(*manager)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		done <- m.cancelPending(ctx, submittedJob{id: 42, unit: name, action: "start", connGen: m.connGen})
	}()
	select {
	case <-b.entered:
	case err := <-done:
		t.Fatal("未等待撤销应答", err)
	}
	read := make(chan error, 1)
	go func() {
		p, err := m.GetUnitProperties(ctx, "other.service")
		if err == nil && p.MainPID != 77 {
			err = errors.New("未读取到其他实例的主进程")
		}
		read <- err
	}()
	select {
	case err := <-read:
		if err != nil {
			t.Error(err)
		}
	case <-time.After(time.Second):
		t.Error("等待撤销应答阻塞了其他实例的查询")
	}
	close(b.release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestCancelSubmittedJob(t *testing.T) {
	const name = "llmmon-test-job.service"
	for _, tc := range []struct {
		action, state string
		op            func(Manager, context.Context, string, time.Duration) error
	}{{"start", "waiting", Manager.StartUnit}, {"stop", "running", Manager.StopUnit}, {"restart", "waiting", Manager.RestartUnit}} {
		t.Run(tc.action, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				b := &reconcileBus{checkCtx: func(check context.Context) {
					if d, ok := check.Deadline(); check.Err() != nil || !ok || time.Until(d) != 5*time.Second {
						t.Fatalf("未使用独立的 5 秒核对时限: %v", check)
					}
				}}
				cause := context.DeadlineExceeded
				if tc.action != "start" {
					b.onSubmit, cause = cancel, context.Canceled
				}
				b.jobs = []sd.JobStatus{{Id: 42, Unit: name, JobType: tc.action, Status: tc.state}}
				b.properties = map[string]any{"ActiveState": "inactive", "MainPID": uint32(0)}
				m, err := newManager(b)
				if err != nil {
					t.Fatal(err)
				}
				err = tc.op(m, ctx, name, time.Millisecond)
				if !errors.Is(err, cause) || errors.Is(err, ErrJobNotSubmitted) || errors.Is(err, ErrJobStateUncertain) || strings.Join(b.calls, ",") != tc.action+",list,cancel,properties" || len(b.canceled) != 1 || b.canceled[0] != 42 {
					t.Fatalf("作业核对: %v, 撤销 %v, %v", b.calls, b.canceled, err)
				}
			})
		})
	}
}

func TestUncertainJob(t *testing.T) {
	const unit = "llmmon-test-job.service"
	for _, tc := range []struct {
		name                string
		id                  uint32
		unit, action, state string
		submitErr           error
	}{
		{"lost reply", 42, unit, "start", "waiting", context.Canceled},
		{"lost reply without pending job", 0, "", "", "", context.Canceled},
		{"replacement", 43, unit, "start", "waiting", nil},
		{"different action", 42, unit, "restart", "running", nil},
		{"different unit", 42, "other.service", "start", "waiting", nil},
		{"unexpected state", 42, unit, "start", "unknown", nil},
		{"closed connection", 42, unit, "start", "waiting", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			b := &reconcileBus{checkCtx: func(context.Context) {}}
			b.onSubmit, b.submitErr = cancel, tc.submitErr
			if tc.id != 0 {
				b.jobs = []sd.JobStatus{{Id: tc.id, Unit: tc.unit, JobType: tc.action, Status: tc.state}}
			}
			b.properties = map[string]any{"ActiveState": "inactive"}
			m, err := newManager(b)
			if err != nil {
				t.Fatal(err)
			}
			if tc.name == "closed connection" {
				b.onSubmit = func() { m.Close(); cancel() }
			}
			err = m.StartUnit(ctx, unit, time.Second)
			if !errors.Is(err, context.Canceled) || !errors.Is(err, ErrJobStateUncertain) || strings.Join(b.calls, ",") != "start,list,properties" {
				t.Fatalf("归属不明时只能查询: %v, %v", b.calls, err)
			}
		})
	}
}

func TestCanceledJobRechecksUnitIdentity(t *testing.T) {
	for _, tc := range []struct {
		state      string
		pid        uint32
		invocation []byte
		uncertain  bool
	}{
		{"inactive", 0, nil, false}, {"inactive", 71, nil, true},
		{"deactivating", 71, []byte{1}, true}, {"active", 71, nil, true},
		{"active", 71, []byte{1}, false},
	} {
		ctx, cancel := context.WithCancel(t.Context())
		b := &fakeBus{onSubmit: cancel, properties: map[string]any{
			"ActiveState": tc.state, "MainPID": tc.pid, "InvocationID": tc.invocation,
		}}
		m, err := newManager(b)
		if err != nil {
			t.Fatal(err)
		}
		err = m.StopUnit(ctx, "llmmon-test-job.service", time.Second)
		cancel()
		if !errors.Is(err, context.Canceled) || errors.Is(err, ErrJobStateUncertain) != tc.uncertain {
			t.Errorf("作业已移除，单元属性 %+v: %v", b.properties, err)
		}
	}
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
				err = tc.op(m, t.Context(), "llmmon-test-job.service", 5*time.Second)
				if tc.name == "stop" && err != nil || tc.name != "stop" && !errors.Is(err, ErrJobOutcomeInferred) {
					t.Fatal(err)
				}
				if len(b.polls) != len(tc.states) {
					t.Fatalf("轮询次数: %d", len(b.polls))
				}
				if tc.name != "stop" && time.Since(b.polls[len(b.polls)-1]) != 200*time.Millisecond {
					t.Fatal("同连接未等待完整的作业信号宽限期")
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

type pendingStartBus struct {
	fakeBus
	jobsSeen []uint32
}

func (b *pendingStartBus) GetUnitPropertiesContext(context.Context, string) (map[string]any, error) {
	id := b.jobsSeen[0]
	b.jobsSeen = b.jobsSeen[1:]
	return map[string]any{"Job": []any{id}, "ActiveState": "activating", "InvocationID": []byte{1}}, nil
}

func TestTimedOutStartMatchesPendingInvocation(t *testing.T) {
	for _, tc := range []struct {
		name       string
		secondJob  uint32
		invocation byte
		uncertain  bool
	}{
		{"same", 42, 1, false},
		{"replaced-job", 43, 1, true},
		{"replaced-invocation", 42, 2, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				b := &pendingStartBus{jobsSeen: []uint32{42, tc.secondJob}}
				b.properties = map[string]any{"ActiveState": "active", "MainPID": uint32(51), "InvocationID": []byte{tc.invocation}}
				m, err := newManager(b)
				if err != nil {
					t.Fatal(err)
				}
				err = m.StartUnit(t.Context(), "llmmon-test-job.service", 2500*time.Millisecond)
				if !errors.Is(err, context.DeadlineExceeded) || errors.Is(err, ErrJobStateUncertain) != tc.uncertain {
					t.Fatal("作业已移除，仍应核对原启动批次", err)
				}
			})
		})
	}
}

func TestJobSignalDuringPoll(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		for _, result := range []string{"done", "canceled"} {
			b := &fakeBus{states: []string{"active"}, resultOnPoll: result}
			m, err := newManager(b)
			if err != nil {
				t.Fatal(err)
			}
			err = m.RestartUnit(t.Context(), "llmmon-test-job.service", 3*time.Second)
			if result == "done" && err != nil || result == "canceled" && (err == nil || !strings.Contains(err.Error(), "canceled") || !errors.Is(err, ErrJobStateUncertain)) {
				t.Fatalf("轮询结果覆盖了原作业信号 %s: %v", result, err)
			}
		}
	})
}

func TestJobSignalJustAfterPoll(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		for _, result := range []string{"done", "dependency"} {
			b := &fakeBus{states: []string{"active"}}
			b.onSubmit = func() {
				time.AfterFunc(1050*time.Millisecond, func() { b.jobResult <- result })
			}
			m, err := newManager(b)
			if err != nil {
				t.Fatal(err)
			}
			err = m.StartUnit(t.Context(), "llmmon-test-job.service", 3*time.Second)
			if len(b.polls) != 1 || result == "done" && err != nil || result != "done" && (err == nil || !strings.Contains(err.Error(), result)) {
				t.Fatalf("轮询后到达的 %s 信号未生效: %v", result, err)
			}
		}
	})
}

func TestReplacedJobFailureReturnsUncertain(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		b := &pendingStartBus{jobsSeen: []uint32{43}}
		b.onSubmit = func() {
			time.AfterFunc(1500*time.Millisecond, func() { b.jobResult <- "failed" })
		}
		m, err := newManager(b)
		if err != nil {
			t.Fatal(err)
		}
		err = m.StartUnit(t.Context(), "llmmon-test-job.service", 3*time.Second)
		if err == nil || !strings.Contains(err.Error(), "failed") || !errors.Is(err, ErrJobStateUncertain) {
			t.Fatalf("作业已被外部替换后收到失败信号仍应标为待核对: %v", err)
		}
	})
}

func TestStopCanceledAndReplacedDoneOrTimeoutUncertain(t *testing.T) {
	t.Run("stop-canceled", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			b := &fakeBus{states: []string{"inactive"}, resultOnPoll: "canceled"}
			m, err := newManager(b)
			if err != nil {
				t.Fatal(err)
			}
			err = m.StopUnit(t.Context(), "llmmon-test-job.service", 3*time.Second)
			if err == nil || !strings.Contains(err.Error(), "canceled") || !errors.Is(err, ErrJobStateUncertain) {
				t.Fatalf("停止作业被取消时应标为待核对: %v", err)
			}
		})
	})
	t.Run("replaced-done", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			b := &pendingStartBus{jobsSeen: []uint32{43}}
			b.onSubmit = func() {
				time.AfterFunc(1500*time.Millisecond, func() { b.jobResult <- "done" })
			}
			m, err := newManager(b)
			if err != nil {
				t.Fatal(err)
			}
			err = m.StartUnit(t.Context(), "llmmon-test-job.service", 3*time.Second)
			if err == nil || !errors.Is(err, ErrJobStateUncertain) {
				t.Fatalf("作业被替换后收到 done 不得视作成功: %v", err)
			}
		})
	})
	t.Run("replaced-timeout-inactive", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			b := &pendingStartBus{jobsSeen: []uint32{43, 43}}
			b.properties = map[string]any{"ActiveState": "inactive", "MainPID": uint32(0), "InvocationID": []byte{}}
			m, err := newManager(b)
			if err != nil {
				t.Fatal(err)
			}
			err = m.StartUnit(t.Context(), "llmmon-test-job.service", 2500*time.Millisecond)
			if !errors.Is(err, context.DeadlineExceeded) || !errors.Is(err, ErrJobStateUncertain) {
				t.Fatalf("作业被替换后超时且单元停止仍应标为待核对: %v", err)
			}
		})
	})
	t.Run("reconcile-external-canceled", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			b := &cancelDuringReconcileBus{fakeBus: fakeBus{states: []string{"deactivating", "deactivating"}}}
			b.properties = map[string]any{"ActiveState": "inactive", "MainPID": uint32(0), "InvocationID": []byte{}}
			m, err := newManager(b)
			if err != nil {
				t.Fatal(err)
			}
			err = m.StopUnit(t.Context(), "llmmon-test-job.service", 1500*time.Millisecond)
			if !errors.Is(err, context.DeadlineExceeded) || !errors.Is(err, ErrJobStateUncertain) {
				t.Fatalf("超时核对期间收到外部 canceled 信号应标为待核对: %v", err)
			}
		})
	})
}

type cancelDuringReconcileBus struct {
	fakeBus
}

func (b *cancelDuringReconcileBus) ListJobsContext(context.Context) ([]sd.JobStatus, error) {
	if b.jobResult != nil {
		b.jobResult <- "canceled"
	}
	return nil, nil
}

package systemd

import (
	"context"
	"fmt"
	"time"
)

func (m *manager) StartUnit(ctx context.Context, name string, timeout time.Duration) error {
	return m.runJob(ctx, name, timeout, "active", m.conn.StartUnitContext)
}

func (m *manager) RestartUnit(ctx context.Context, name string, timeout time.Duration) error {
	return m.runJob(ctx, name, timeout, "active", m.conn.RestartUnitContext)
}

func (m *manager) StopUnit(ctx context.Context, name string, timeout time.Duration) error {
	return m.runJob(ctx, name, timeout, "inactive", m.conn.StopUnitContext)
}

type submitJob func(context.Context, string, string, chan<- string) (int, error)

func (m *manager) runJob(ctx context.Context, name string, timeout time.Duration, target string, submit submitJob) error {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return err
	}

	// go-systemd 在提交时持锁，按返回的完整 jobPath 分发结果。超时后的迟到信号也不能阻塞分发。
	done := make(chan string, 1)
	id, err := submit(ctx, name, "replace", done)
	if err != nil {
		return fmt.Errorf("提交 %s 作业: %w", name, err)
	}
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		var result string
		select {
		case <-ctx.Done():
			return fmt.Errorf("等待 %s 作业 %d: %w", name, id, ctx.Err())
		case result = <-done:
		case <-tick.C:
			result = m.pollJob(ctx, name, target)
			// 读属性期间收到的作业结果优先于旧进程的状态。
			select {
			case result = <-done:
			default:
				if result == "" {
					continue
				}
			}
		}
		if result != "done" {
			return fmt.Errorf("%s 作业 %d: %s", name, id, result)
		}
		return nil
	}
}

func (m *manager) pollJob(ctx context.Context, name, target string) string {
	props, err := m.conn.GetUnitPropertiesContext(ctx, name)
	if err != nil {
		return ""
	}
	// 重启排队期间旧进程也可能是 active，作业未移除时不能据此判定完成。
	job, _ := props["Job"].([]any)
	if len(job) == 0 || job[0] != uint32(0) {
		return ""
	}
	switch props["ActiveState"] {
	case target:
		return "done"
	case "failed":
		return "failed"
	}
	return ""
}

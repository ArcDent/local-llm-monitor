package api

import (
	"context"
	"errors"
	"log/slog"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/entry"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/recommend"
	"local-llm-monitor/internal/systemd"
)

type Actions struct {
	Instances             *instance.Service
	Entry                 *entry.Manager
	CreateWithReservation func(context.Context, instance.InstanceConfig, string, []string, bool) (instance.Instance, error)
	LaunchWithReservation func(context.Context, string, bool, func(context.Context, string, string) (instance.RuntimeStatus, error)) (instance.RuntimeStatus, error)
	ClearReservation      func(string)
}

type Command struct {
	InvocationID   *string `json:"invocation_id"`
	BaseRevisionID *string `json:"base_revision_id,omitempty"`
}

type launchCheckError struct{ error }

func (e launchCheckError) Unwrap() error { return e.error }

func (a Actions) SyncEntry(ctx context.Context) {
	if a.Entry != nil {
		if err := a.Entry.Sync(context.WithoutCancel(ctx)); err != nil {
			slog.Warn("转发表写入失败", "错误", auth.ScrubText(err.Error()))
		}
	}
}

// 网页沿用原来的等待方式。管理 API 只等预检，不等模型加载。
func (a Actions) Change(ctx context.Context, id, verb string, webAsync bool, cmd *Command) (st instance.RuntimeStatus, err error) {
	if a.Entry != nil {
		if err = a.Entry.CheckIdle(id); err != nil {
			return st, err
		}
	}
	var expected, base *string
	if cmd != nil {
		expected, base = cmd.InvocationID, cmd.BaseRevisionID
		if expected != nil || verb == "start" || base != nil && verb == "restart" {
			st, err = a.Instances.CommandStatus(ctx, id, base)
			if err == nil && expected != nil && *expected != st.InvocationID {
				err = instance.ErrStateChanged
			}
			if err != nil || verb == "start" && st.State == "running" {
				return st, err
			}
		}
	}
	if verb == "stop" {
		err = a.Instances.StopIfCurrent(ctx, id, expected, base)
		if err == nil {
			a.ClearReservation(id)
		}
	} else {
		restart := verb == "restart"
		op := a.Instances.StartWithRevision
		switch {
		case cmd != nil:
			op = func(ctx context.Context, id, revision string) (instance.RuntimeStatus, error) {
				st, err := a.Instances.LaunchChecked(ctx, id, revision, restart, expected, base)
				if err != nil {
					return st, launchCheckError{err}
				}
				return st, nil
			}
		case restart:
			op = a.Instances.RestartWithRevision
		case webAsync:
			op = a.Instances.StartAsyncWithRevision
		}
		st, err = a.LaunchWithReservation(ctx, id, restart, op)
	}
	if err == nil {
		a.SyncEntry(ctx)
	}
	return st, err
}

func (a Actions) Status(ctx context.Context, id string) instance.RuntimeStatus {
	st, err := a.Instances.Status(ctx, id)
	if errors.Is(err, systemd.ErrDisconnected) {
		st.State = "disconnected"
		st.Reason = auth.ScrubText("systemd 连接断开，正在重连：" + err.Error())
	} else if err != nil {
		st.State = "unavailable"
		st.Reason = auth.ScrubText(err.Error())
	}
	return st
}

type ResourceChangedError struct {
	Reason                string                           `json:"reason,omitempty"`
	PreviousFreeVRAMBytes uint64                           `json:"previous_free_vram_bytes"`
	CurrentFreeVRAMBytes  uint64                           `json:"current_free_vram_bytes"`
	DeltaBytes            int64                            `json:"delta_bytes"`
	SnapshotStale         bool                             `json:"snapshot_stale,omitempty"`
	PerGPUChanges         []recommend.PerGPUResourceChange `json:"per_gpu_changes,omitempty"`
	Estimate              *recommend.EstimateResponse      `json:"estimate,omitempty"`
}

func (r *ResourceChangedError) Error() string {
	if r.Reason != "" {
		return r.Reason
	}
	if r.SnapshotStale {
		return "本机显卡快照已过期或暂不可用，请重新计算后再确认开启生产"
	}
	if r.DeltaBytes == 0 && len(r.PerGPUChanges) == 0 {
		return "本机资源不足或选卡已变化，请核对最新估算后再确认开启生产"
	}
	return "本机可用显存已发生明显变化，请核对最新估算后再确认开启生产"
}

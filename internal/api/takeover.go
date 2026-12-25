package api

import (
	"context"
	"database/sql"
	"net"
	"net/http"
	"strconv"
	"strings"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/takeover"
)

func PreviewTakeover(ctx context.Context, sw *takeover.Switcher, unit string) (takeover.Proposal, error) {
	p, err := sw.CreateProposal(ctx, unit)
	MaskConfig(&p.Preview.Config)
	for i, d := range p.Preview.ModelArgDiffs {
		if auth.IsSensitiveName(d.Flag) {
			p.Preview.ModelArgDiffs[i] = takeover.FieldCheck{Flag: masked}
		}
	}
	return p, err
}

func (s *Server) takeover(r *http.Request, _ *key) (any, error) {
	ctx, sw := r.Context(), s.Switcher
	switch r.Pattern {
	case "GET /api/v1/takeover/services":
		list, err := takeover.NewDiscoverer(sw.DiscoverDeps).Scan(ctx)
		return object{"services": convert(list, func(v takeover.DiscoveredService) object {
			return object{"unit_name": v.UnitName, "eligible": v.TakeoverEligible, "problem": safeText(v.IneligibleReason),
				"listen": net.JoinHostPort(v.ListenHost, strconv.Itoa(v.ListenPort)), "models": convert(v.Models, safeText)}
		})}, err
	case "POST /api/v1/takeover/preview":
		var in struct {
			Unit string `json:"unit_name"`
		}
		if input(r, &in) != nil || in.Unit == "" {
			return nil, badBody
		}
		p, err := PreviewTakeover(ctx, sw, in.Unit)
		v := p.Preview
		return object{"preview_id": p.ID, "expires_at": p.ExpiresAt, "config": configOf(v.Config),
			"differences": convert(v.ModelArgDiffs, func(d takeover.FieldCheck) object {
				return object{"flag": safeText(d.Flag), "expected": safeText(d.Expected), "actual": safeText(d.Actual), "source": safeText(d.Source)}
			}), "blockers": convert(v.Blockers, safeText), "ignored": convert(v.IgnoredDirectives, safeText)}, err
	case "POST /api/v1/takeover/switch":
		var in struct {
			ProposalID       string `json:"preview_id"`
			ConfirmDiffs     bool   `json:"accept_differences"`
			HealthTimeoutSec int    `json:"health_timeout_sec"`
		}
		if input(r, &in) != nil || in.ProposalID == "" {
			return nil, badBody
		}
		j, err := sw.Switch(ctx, takeover.ConfirmRequest(in), s.SyncEntry)
		return accepted(switchTask(j)), err
	}
	var in struct {
		Task string `json:"task_id"`
	}
	if input(r, &in) != nil {
		return nil, badBody
	}
	id, ok := strings.CutPrefix(in.Task, "takeover:")
	if !ok || id == "" {
		return nil, badRequest("请在 task_id 填写以 takeover: 开头的切换任务编号")
	}
	old, err := sw.GetJob(ctx, id)
	if err != nil {
		return nil, err
	}
	if old.Direction != "switch" {
		return nil, sql.ErrNoRows
	}
	if old.State != "completed" || old.InstanceID == "" {
		return nil, conflict("这次切换没有成功，请选择已完成的切换任务")
	}
	if err := s.Entry.CheckIdle(old.InstanceID); err != nil {
		return nil, err
	}
	j, err := sw.Restore(ctx, old.InstanceID, id, s.SyncEntry)
	return accepted(switchTask(j)), err
}

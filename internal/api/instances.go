package api

import (
	"bytes"
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/instance"
)

func (s *Server) summary(ctx context.Context, i instance.Instance, detail bool) (object, error) {
	c := i.Config
	st := s.Status(ctx, i.ID)
	fw, err := s.Registry.Get(ctx, c.FrameworkVersionID)
	if err != nil {
		return nil, err
	}
	ids, err := s.Entry.ModelIDs(ctx, i.ID)
	if err != nil {
		return nil, err
	}
	number, createdAt, err := s.Instances.RevisionInfo(ctx, i.CurrentRevisionID)
	if err != nil {
		return nil, err
	}
	out := object{
		"id": i.ID, "name": c.Name, "display_name": i.Label(), "state": st.State, "reason": auth.ScrubText(st.Reason),
		"needs_review": st.NeedsReview, "crash_loop": st.CrashLoop, "port_in_use": st.PortInUse, "start_warning": auth.ScrubText(st.StartWarning),
		"framework": fw.Framework, "framework_version": auth.ScrubText(fw.Version), "model": filepath.Base(c.ModelPath),
		"address": net.JoinHostPort(c.ListenHost, strconv.Itoa(c.ListenPort)), "requires_key": c.APIKeyFile != "", "model_ids": ids,
		"autostart": c.Autostart, "current_revision_id": i.CurrentRevisionID, "revision": number,
		"revision_pending": st.State == "running" && i.LastHealthyRevisionID != i.CurrentRevisionID && st.StartedAt > 0 && st.StartedAt < createdAt,
		"invocation_id":    st.InvocationID, "started_at": st.StartedAt, "restarts": st.NRestarts, "stop_reason": nil,
		"next_start_blocked_reason": auth.ScrubText(i.NextStartBlockedReason),
		"next_start_action":         framework.NextStartAction(i.NextStartBlockedReason),
	}
	if st.State == "stopped" {
		out["stop_reason"] = st.StopReason
	}
	if st.State == "disconnected" || st.State == "unavailable" {
		out["started_at"], out["restarts"] = nil, nil
	}
	if detail {
		out["failure"] = nil
		if st.State == "failed" {
			d := s.Diagnose(ctx, i, st)
			out["failure"] = object{"summary": auth.ScrubText(cmp.Or(d.Summary, st.Reason, "生产实例启动失败，请查看日志")), "kind": d.Kind, "log_tail": auth.ScrubText(st.TailLogs)}
		}
	}
	return out, nil
}
func (s *Server) list(r *http.Request, _ *key) (any, error) {
	list, err := s.Instances.List(r.Context(), false)
	if err != nil {
		return nil, err
	}
	items := make([]object, 0, len(list))
	for _, i := range list {
		data, err := s.summary(r.Context(), i, false)
		if err != nil {
			return nil, err
		}
		items = append(items, data)
	}
	return object{"instances": items}, nil
}
func (s *Server) lookup(ctx context.Context, id string) (instance.Instance, error) {
	i, err := s.Instances.Get(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		i, err = s.Instances.GetByName(ctx, id)
	}
	if i.DeletedAt != nil {
		return instance.Instance{}, sql.ErrNoRows
	}
	return i, err
}

func (s *Server) one(r *http.Request, k *key) (any, error) {
	ctx := r.Context()
	i, err := s.lookup(ctx, r.PathValue("id"))
	if err != nil {
		return nil, err
	}
	if r.Method == "POST" {
		cmd := new(Command)
		if decode(r, &cmd, true) != nil || cmd == nil {
			return nil, badBody
		}
		if _, err = s.Change(ctx, i.ID, path.Base(r.Pattern), false, cmd); err != nil {
			return nil, err
		}
		logChange(r, k, i.ID)
		i, err = s.Instances.Get(ctx, i.ID)
		if err != nil {
			return nil, err
		}
		return s.summary(ctx, i, false)
	}
	if strings.HasSuffix(r.Pattern, "/logs") {
		return s.logs(r, i)
	}
	return s.summary(ctx, i, true)
}

var invocationID = regexp.MustCompile(`^[a-fA-F0-9]{32}$`)

func (s *Server) logs(r *http.Request, i instance.Instance) (any, error) {
	q := r.URL.Query()
	n, err := strconv.Atoi(cmp.Or(q.Get("lines"), "200"))
	if err != nil || n < 1 || n > 2000 {
		return nil, badRequest("请把日志行数设在 1 到 2000 之间")
	}
	id := q.Get("invocation")
	if id == "" || id == "current" {
		st := s.Status(r.Context(), i.ID)
		id = cmp.Or(st.InvocationID, st.FailedInvocationID)
	} else if !invocationID.MatchString(id) {
		return nil, badRequest("请填写生产实例的启动批次或 current")
	}
	id, text, truncated, err := s.Instances.Logs(r.Context(), i.UnitName, id, n)
	if err != nil {
		return nil, err
	}
	lines := []string{}
	if text != "" {
		lines = strings.Split(strings.TrimSuffix(auth.ScrubText(text), "\n"), "\n")
	}
	if len(lines) > n {
		lines = lines[len(lines)-n:]
		truncated = true
	}
	// JSON 会转义引号、控制字符等，按编码后的长度保留最新的行。
	budget := 1<<20 - 128
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	for j := len(lines) - 1; j >= 0; j-- {
		buf.Reset()
		_ = enc.Encode(lines[j])
		budget -= buf.Len()
		if budget < 0 {
			lines = lines[j+1:]
			truncated = true
			break
		}
	}
	return object{"invocation_id": id, "lines": lines, "truncated": truncated}, nil
}

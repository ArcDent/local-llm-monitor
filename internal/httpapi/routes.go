package httpapi

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/takeover"
	"local-llm-monitor/internal/telemetry"
	"local-llm-monitor/internal/unitgen"
)

func (a *Server) routes(scope string) *http.ServeMux {
	mux := http.NewServeMux()
	register := func(localOnly bool, patterns ...string) {
		for _, pattern := range patterns {
			mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
				if localOnly && scope != auth.Local {
					fail(w, 403, "local_only", "请到本机操作")
					return
				}
				s := r.Context().Value(sessionKey{}).(auth.Session)
				v, err := a.handle(r, s)
				if err != nil {
					apiError(w, err, scope)
					return
				}
				if v == nil {
					v = object{"ok": true}
				}
				write(w, 200, v)
			})
		}
	}
	register(false, "GET /api/auth/me", "POST /api/auth/logout", "POST /api/auth/sse-ticket",
		"GET /api/host", "POST /api/host/reprobe", "GET /api/frameworks", "GET /api/instances", "GET /api/instances/{id}", "GET /api/instances/{id}/revisions", "GET /api/instances/{id}/command-preview",
		"POST /api/instances/{id}/start", "POST /api/instances/{id}/stop", "POST /api/instances/{id}/restart", "PUT /api/instances/{id}", "POST /api/instances/{id}/rollback",
		"GET /api/takeover/services", "GET /api/takeover/jobs", "GET /api/takeover/jobs/{id}", "POST /api/takeover/proposals", "POST /api/takeover/switch", "POST /api/takeover/restore/{id}", "GET /api/telemetry/range", "GET /api/telemetry/breakdown", "GET /api/settings/remote")
	register(true, "PUT /api/instances/autostart-order", "DELETE /api/instances/{id}", "POST /api/frameworks", "POST /api/frameworks/{id}/refresh", "DELETE /api/frameworks/{id}", "POST /api/settings/remote", "POST /api/settings/tokens/local/reset", "POST /api/settings/tokens/remote/reset")
	return mux
}

func apiError(w http.ResponseWriter, err error, scope string) {
	var edit *instance.ManualEditError
	var conflict *instance.ConflictError
	switch {
	case errors.As(err, &edit):
		report := edit.Report
		report.Diff = safeDiff(edit.Report.Diff)
		write(w, 409, object{"code": "manual_edit", "error": edit.Error(), "manual_edit": report, "diff": safeDiff(edit.Diff)})
	case errors.Is(err, instance.ErrRevisionConflict):
		fail(w, 409, "revision_conflict", instance.ErrRevisionConflict.Error())
	case errors.As(err, &conflict):
		write(w, 409, object{"code": "conflict", "error": "已有操作正在进行", "owner": conflict.Owner})
	case errors.Is(err, sql.ErrNoRows):
		fail(w, 404, "not_found", "记录不存在")
	case errors.Is(err, errBody):
		fail(w, 400, "bad_request", errBody.Error())
	case errors.Is(err, needTLS):
		fail(w, 400, "tls_required", needTLS.Error())
	case scope == auth.Remote && strings.Contains(err.Error(), "仅本机"):
		fail(w, 403, "local_only", "这类设置只能在本机修改")
	default:
		fail(w, 400, "operation_failed", auth.ScrubText(err.Error()))
	}
}

func safeDiff(diff string) string {
	return auth.ScrubText(diff)
}

func (a *Server) handle(r *http.Request, s auth.Session) (any, error) {
	ctx, id := r.Context(), r.PathValue("id")
	remote := s.Scope == auth.Remote
	svc := a.Instances
	sw := a.Switcher
	switch r.Pattern {
	case "GET /api/auth/me":
		return object{"scope": s.Scope, "expires_at": s.ExpiresAt, "csrf_token": a.Auth.IssueCSRF(s.ID)}, nil
	case "POST /api/auth/logout":
		return nil, a.Auth.Logout(ctx, s)
	case "POST /api/auth/sse-ticket":
		key, until, err := a.Auth.IssueSSETicket(s)
		return object{"ticket": key, "expires_at": until}, err
	case "GET /api/host":
		return a.Host.Snapshot(), nil
	case "POST /api/host/reprobe":
		return a.Host.ProbeAll(ctx)
	case "GET /api/frameworks":
		v, err := a.Registry.List(ctx)
		for i := range v {
			v[i].ProbeError = safeReason(v[i].ProbeError)
		}
		return object{"frameworks": v}, err
	case "POST /api/frameworks":
		var in struct {
			Binary string   `json:"binary_path"`
			Libs   []string `json:"lib_paths"`
		}
		if decode(r, &in) != nil || in.Binary == "" {
			return nil, errBody
		}
		v, err := a.Registry.Register(ctx, in.Binary, in.Libs)
		v.ProbeError = safeReason(v.ProbeError)
		return v, err
	case "POST /api/frameworks/{id}/refresh":
		diff, err := a.Registry.RefreshIfChanged(ctx, id)
		diff.Version.ProbeError = safeReason(diff.Version.ProbeError)
		return diff, err
	case "DELETE /api/frameworks/{id}":
		return nil, a.Registry.Remove(ctx, id)
	case "GET /api/instances":
		list, err := svc.List(ctx, false)
		if err != nil {
			return nil, err
		}
		items := make([]object, 0, len(list))
		for _, i := range list {
			items = append(items, a.info(ctx, i))
		}
		return object{"instances": items}, nil
	case "GET /api/instances/{id}", "GET /api/instances/{id}/revisions":
		revs, err := svc.ListRevisions(ctx, id)
		if err != nil {
			return nil, err
		}
		for i := range revs {
			clean(&revs[i].Config)
		}
		data := object{"revisions": revs}
		if r.Pattern == "GET /api/instances/{id}" {
			i, err := svc.Get(ctx, id)
			if err != nil {
				return nil, err
			}
			data = a.info(ctx, i)
			data["revisions"] = revs
		}
		return data, nil
	case "GET /api/instances/{id}/command-preview":
		return a.preview(ctx, id)
	case "POST /api/instances/{id}/stop":
		return nil, svc.Stop(ctx, id)
	case "POST /api/instances/{id}/start", "POST /api/instances/{id}/restart":
		op := svc.Start
		if strings.HasSuffix(r.Pattern, "/restart") {
			op = svc.Restart
		}
		st, err := op(ctx, id)
		return status(st), err
	case "PUT /api/instances/{id}":
		current, err := svc.Get(ctx, id)
		if err != nil {
			return nil, err
		}
		var in struct {
			BaseRevisionID string                   `json:"base_revision_id"`
			Config         *instance.InstanceConfig `json:"config"`
			Summary        string                   `json:"summary"`
			Force          bool                     `json:"force_overwrite"`
		}
		if decode(r, &in) != nil || in.Config == nil {
			return nil, errBody
		}
		if in.BaseRevisionID != "" && in.BaseRevisionID != current.CurrentRevisionID {
			return nil, instance.ErrRevisionConflict
		}
		if in.Config.Env == nil {
			in.Config.Env = current.Config.Env
		} else {
			restoreMaskedEnv(in.Config.Env, current.Config.Env)
		}
		restoreMaskedArgs(in.Config.Args, current.Config.Args)
		if remote && in.Config.Name != current.Config.Name {
			return nil, errors.New("仅本机可改实例设置")
		}
		i, err := svc.SaveConfig(ctx, id, *in.Config, instance.SaveOptions{BaseRevisionID: in.BaseRevisionID, Remote: remote, Summary: in.Summary, ForceOverwrite: in.Force})
		clean(&i.Config)
		return i, err
	case "POST /api/instances/{id}/rollback":
		var in struct {
			Revision string `json:"revision_id"`
			Last     bool   `json:"last_healthy"`
			Force    bool   `json:"force_overwrite"`
		}
		if decode(r, &in) != nil || in.Last == (in.Revision != "") {
			return nil, errBody
		}
		opts := instance.SaveOptions{Remote: remote, ForceOverwrite: in.Force}
		var i instance.Instance
		var err error
		if in.Last {
			i, err = svc.RollbackToLastHealthy(ctx, id, opts)
		} else {
			i, err = svc.RollbackToRevision(ctx, id, in.Revision, opts)
		}
		clean(&i.Config)
		return i, err
	case "PUT /api/instances/autostart-order":
		var in struct {
			Items []instance.AutostartOrderItem `json:"items"`
		}
		if decode(r, &in) != nil || len(in.Items) == 0 {
			return nil, errBody
		}
		return nil, svc.SetAutostartOrder(ctx, in.Items)
	case "DELETE /api/instances/{id}":
		return nil, svc.Delete(ctx, id)
	case "GET /api/takeover/services":
		services, err := takeover.NewDiscoverer(sw.DiscoverDeps).Scan(ctx)
		return object{"services": services}, err
	case "GET /api/takeover/jobs":
		jobs, err := sw.ListJobs(ctx)
		for i := range jobs {
			jobs[i] = safeJob(jobs[i])
		}
		if jobs == nil {
			jobs = []takeover.SwitchJob{}
		}
		return object{"jobs": jobs}, err
	case "GET /api/takeover/jobs/{id}":
		j, err := sw.GetJob(ctx, id)
		return safeJob(j), err
	case "POST /api/takeover/proposals":
		var in struct {
			Unit string `json:"unit_name"`
		}
		if decode(r, &in) != nil || in.Unit == "" {
			return nil, errBody
		}
		p, err := sw.CreateProposal(ctx, in.Unit)
		clean(&p.Preview.Config)
		for i, d := range p.Preview.ModelArgDiffs {
			if sensitive(d.Flag) {
				p.Preview.ModelArgDiffs[i] = takeover.FieldCheck{Flag: "[已隐藏]"}
			}
		}
		return p, err
	case "POST /api/takeover/switch":
		var in takeover.ConfirmRequest
		if decode(r, &in) != nil || in.ProposalID == "" {
			return nil, errBody
		}
		j, err := sw.StartSwitch(ctx, in)
		return safeJob(j), err
	case "POST /api/takeover/restore/{id}":
		j, err := sw.StartRestore(ctx, id)
		return safeJob(j), err
	case "GET /api/telemetry/range":
		params := r.URL.Query()
		n := 1000
		if params.Has("max_points") {
			n, _ = strconv.Atoi(params.Get("max_points"))
		}
		q := telemetry.QueryService{Store: a.Store}
		return q.QueryRange(ctx, telemetry.RangeQuery{Range: params.Get("range"), MaxPoints: n})
	case "GET /api/telemetry/breakdown":
		return a.breakdown(ctx)
	case "GET /api/settings/remote":
		return a.RemoteStatus(), nil
	case "POST /api/settings/remote":
		var cfg RemoteConfig
		if decode(r, &cfg) != nil {
			return nil, errBody
		}
		_, err := a.ConfigureRemote(ctx, cfg)
		return a.RemoteStatus(), err
	case "POST /api/settings/tokens/local/reset":
		_, err := a.Auth.ResetToken(ctx, auth.Local)
		return nil, err
	case "POST /api/settings/tokens/remote/reset":
		_, err := a.Auth.ResetToken(ctx, auth.Remote)
		return nil, err
	}
	return nil, errBody
}

func sensitive(flag string) bool {
	f := strings.ToLower(strings.ReplaceAll(flag, "_", "-"))
	return f == "-hft" || f == "token" || strings.HasSuffix(f, "-token") || strings.Contains(f, "api-key") ||
		strings.Contains(f, "password") || strings.Contains(f, "secret") || strings.Contains(f, "auth-token") ||
		strings.Contains(f, "access-token") || strings.Contains(f, "bearer")
}

func clean(c *instance.InstanceConfig) {
	if len(c.Env) > 0 {
		out := make([]unitgen.EnvPair, len(c.Env))
		for i, pair := range c.Env {
			if sensitive(pair.Key) {
				pair.Value = "[已隐藏]"
			}
			out[i] = pair
		}
		c.Env = out
	}
	for i, a := range c.Args {
		if sensitive(a.Flag) {
			c.Args[i] = instance.ArgEntry{Flag: a.Flag, Value: "[已隐藏]"}
		}
	}
}

func restoreMaskedEnv(in, current []unitgen.EnvPair) {
	byKey := make(map[string]string, len(current))
	for _, pair := range current {
		if sensitive(pair.Key) {
			byKey[pair.Key] = pair.Value
		}
	}
	for i, pair := range in {
		if sensitive(pair.Key) && pair.Value == "[已隐藏]" {
			if orig, ok := byKey[pair.Key]; ok {
				in[i].Value = orig
			}
		}
	}
}

func restoreMaskedArgs(in, current []instance.ArgEntry) {
	byFlag := make(map[string]string, len(current))
	for _, a := range current {
		if sensitive(a.Flag) {
			byFlag[a.Flag] = a.Value
		}
	}
	for i, a := range in {
		if sensitive(a.Flag) && a.Value == "[已隐藏]" {
			if orig, ok := byFlag[a.Flag]; ok {
				in[i].Value = orig
			}
		}
	}
}

func safeReason(reason string) string {
	return auth.ScrubText(reason)
}

func safeJob(j takeover.SwitchJob) takeover.SwitchJob {
	j.TailLogs = auth.ScrubText(j.TailLogs)
	j.ErrorMessage = auth.ScrubText(j.ErrorMessage)
	return j
}

func status(st instance.RuntimeStatus) instance.RuntimeStatus {
	st.ExecStart = nil
	st.TailLogs = auth.ScrubText(st.TailLogs)
	st.Reason = auth.ScrubText(st.Reason)
	return st
}

func (a *Server) info(ctx context.Context, i instance.Instance) object {
	st, err := a.Instances.Status(ctx, i.ID)
	if err != nil {
		st.State = "unavailable"
	}
	clean(&i.Config)
	return object{"instance": i, "status": status(st)}
}

func (a *Server) preview(ctx context.Context, id string) (object, error) {
	i, err := a.Instances.Get(ctx, id)
	if err != nil {
		return nil, err
	}
	c := i.Config
	v, err := a.Registry.Get(ctx, c.FrameworkVersionID)
	if err != nil {
		return nil, err
	}
	args := []string{"--model", c.ModelPath, "--host", c.ListenHost, "--port", strconv.Itoa(c.ListenPort)}
	if c.APIKeyFile != "" {
		args = append(args, "--api-key-file", c.APIKeyFile)
	}
	for _, p := range c.CompanionPaths {
		args = append(args, "--mmproj", p)
	}
	for _, x := range c.Args {
		if sensitive(x.Flag) {
			continue
		}
		args = append(args, x.Flag)
		if x.Value != "" || v.Capabilities[x.Flag].ValueType != "bool" && v.Capabilities[x.Flag].ValueType != "" {
			args = append(args, x.Value)
		}
	}
	cmd, err := unitgen.FormatExecStart(v.BinaryPath, args)
	return object{"command": cmd}, err
}

func (a *Server) breakdown(ctx context.Context) (any, error) {
	q := telemetry.QueryService{Store: a.Store}
	// 同一次采集共享时间戳，不能把已停止实例的旧读数算入本轮。
	rows, err := a.Store.DB().QueryContext(ctx, `SELECT object_id,metric,value,coalesce(i.model_path,''),coalesce(i.working_dir,''),
 coalesce(i.companion_paths_json,'[]'),coalesce(i.args_json,'[]')
 FROM series CROSS JOIN samples_2s ON series_id=series.id
 LEFT JOIN instances i ON object_type='instance' AND i.id=object_id
 WHERE i.deleted_at IS NULL AND value IS NOT NULL AND metric IN ('memory_bytes','vram_bytes','vram_free_bytes','other_vram_bytes') AND missing=0 AND ts>=?
 AND ts=(SELECT max((SELECT max(ts) FROM samples_2s WHERE series_id=s.id)) FROM series s
 WHERE s.metric IN ('memory_bytes','vram_bytes','vram_free_bytes','other_vram_bytes'))
 ORDER BY object_id`, time.Now().Add(-6*time.Second).UnixMilli())
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var free, other *uint64
	var data []telemetry.InstanceResourceSummary
	var configs []instance.InstanceConfig
	for rows.Next() {
		var id, metric, paths, args string
		var cfg instance.InstanceConfig
		var n float64
		if err := rows.Scan(&id, &metric, &n, &cfg.ModelPath, &cfg.WorkingDir, &paths, &args); err != nil {
			return nil, err
		}
		switch metric {
		case "other_vram_bytes":
			other = new(uint64(n))
			continue
		case "vram_free_bytes":
			if free == nil {
				free = new(uint64)
			}
			*free += uint64(n)
			continue
		}
		if len(data) == 0 || data[len(data)-1].InstanceID != id {
			if err := json.Unmarshal([]byte(paths), &cfg.CompanionPaths); err != nil {
				return nil, err
			}
			if err := json.Unmarshal([]byte(args), &cfg.Args); err != nil {
				return nil, err
			}
			configs = append(configs, cfg)
			data = append(data, telemetry.InstanceResourceSummary{InstanceID: id})
		}
		last := &data[len(data)-1]
		if metric == "memory_bytes" {
			last.Memory.MeasuredBytes = new(uint64(n))
		} else {
			last.VRAM.MeasuredBytes = new(uint64(n))
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for n := range data {
		data[n].Estimate(configs[n])
	}
	snap := a.Host.Snapshot()
	if mem, err := hostprobe.ProbeMemory("/proc/meminfo"); err == nil {
		snap.Memory = mem
	}
	result, err := q.ComputeResourceBreakdown(ctx, snap, data)
	if free != nil {
		result.FreeVRAMBytes = free
	}
	if other != nil {
		result.OtherVRAMBytes = other
	}
	return result, err
}

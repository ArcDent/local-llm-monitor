package httpapi

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"local-llm-monitor/internal/api"
	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/entry"
	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/modelmeta"
	"local-llm-monitor/internal/strata"
	"local-llm-monitor/internal/takeover"
	"local-llm-monitor/internal/telemetry"
)

func (a *Server) routes(handle func(string, func(http.ResponseWriter, *http.Request))) {
	a.Management.RegisterSettings(handle)
	register := func(patterns ...string) {
		for _, pattern := range patterns {
			handle(pattern, func(w http.ResponseWriter, r *http.Request) {
				s := r.Context().Value(sessionKey{}).(auth.Session)
				v, err := a.handle(r, s)
				if err != nil {
					apiError(w, err)
					return
				}
				if v == nil {
					v = object{"ok": true}
				}
				write(w, 200, v)
			})
		}
	}
	register("GET /api/alerts", "GET /api/forward", "PUT /api/forward", "POST /api/forward/restart", "POST /api/forward/adopt",
		"PUT /api/instances/{id}/models", "POST /api/instances/{id}/port")
	register("GET /api/auth/me", "POST /api/auth/logout", "POST /api/auth/sse-ticket",
		"GET /api/host", "POST /api/host/reprobe", "GET /api/frameworks", "GET /api/instances", "GET /api/instances/{id}", "GET /api/instances/{id}/revisions", "GET /api/instances/{id}/command-preview",
		"POST /api/instances", "POST /api/instances/preview",
		"POST /api/instances/{id}/start", "POST /api/instances/{id}/stop", "POST /api/instances/{id}/restart", "PUT /api/instances/{id}", "PUT /api/instances/{id}/display-name", "POST /api/instances/{id}/rollback",
		"GET /api/takeover/services", "GET /api/takeover/jobs", "GET /api/takeover/jobs/{id}", "POST /api/takeover/proposals", "POST /api/takeover/switch", "POST /api/takeover/restore/{id}", "GET /api/telemetry/range", "GET /api/telemetry/breakdown", "GET /api/settings/remote")
	register("PUT /api/instances/autostart-order", "DELETE /api/instances/{id}", "POST /api/frameworks", "POST /api/frameworks/{id}/refresh", "DELETE /api/frameworks/{id}", "POST /api/settings/remote", "POST /api/settings/tokens/local/reset", "POST /api/settings/tokens/remote/reset")
	register("GET /api/settings/dashboard-charts", "PUT /api/settings/dashboard-charts",
		"GET /api/settings/gpus", "PUT /api/settings/gpus",
		"GET /api/frameworks/providers", "GET /api/frameworks/dir", "PUT /api/frameworks/dir", "GET /api/frameworks/discover", "GET /api/frameworks/releases",
		"GET /api/frameworks/downloads", "POST /api/frameworks/downloads", "DELETE /api/frameworks/downloads/{id}")
	register("GET /api/strata/models", "POST /api/strata/scan", "GET /api/strata/jobs", "POST /api/strata/jobs", "POST /api/strata/jobs/{id}/retry", "DELETE /api/strata/jobs/{id}")
	register("GET /api/models/dirs", "PUT /api/models/dirs", "GET /api/models/scan",
		"POST /api/recommendations", "POST /api/recommendations/estimate", "GET /api/instances/{id}/oom-diagnosis")
}

func apiError(w http.ResponseWriter, err error) {
	c := api.ClassifyConflict(err)
	var ambiguous api.AmbiguousMask
	switch {
	case errors.As(err, &ambiguous):
		fail(w, 400, "bad_request", ambiguous.Error())
	case c.Taken != nil:
		write(w, 409, object{"code": c.Code, "error": c.Taken.Error(), "taken": c.Taken.Taken})
	case c.Code == "port_in_use":
		fail(w, 409, c.Code, safeReason(err.Error()))
	case c.Changed != nil:
		write(w, 409, object{"code": c.Code, "error": c.Changed.Error(), "resource_change": c.Changed})
	case c.Edit != nil:
		edit := c.Edit
		report := edit.Report
		report.Diff = safeDiff(edit.Report.Diff)
		write(w, 409, object{"code": c.Code, "error": edit.Error(), "manual_edit": report, "diff": safeDiff(edit.Diff)})
	case c.Code == "revision_conflict":
		fail(w, 409, c.Code, safeReason(err.Error()))
	case c.Code == "dirs_revision_conflict":
		fail(w, 409, "revision_conflict", modelmeta.ErrDirsRevisionConflict.Error())
	case c.Code == "framework_changed":
		fail(w, 409, c.Code, instance.ErrFrameworkChanged.Error())
	case c.Conflict != nil:
		conflict := c.Conflict
		msg := "已有操作正在进行"
		if conflict.Key == "" && conflict.Owner != "" {
			msg = conflict.Owner
		}
		write(w, 409, object{"code": "conflict", "error": safeReason(msg), "owner": safeReason(conflict.Owner)})
	case errors.Is(err, sql.ErrNoRows):
		fail(w, 404, "not_found", "记录不存在")
	case errors.Is(err, errBody), errors.Is(err, api.ErrBadBody):
		fail(w, 400, "bad_request", errBody.Error())
	case errors.Is(err, needTLS):
		fail(w, 400, "tls_required", needTLS.Error())
	default:
		fail(w, 400, "operation_failed", auth.ScrubText(err.Error()))
	}
}

func safeDiff(diff string) string {
	return auth.ScrubText(diff)
}

func (a *Server) hostWithLive(ctx context.Context, base hostprobe.HostSnapshot) (telemetry.HostWithLiveGPU, error) {
	return api.HostWithLive(ctx, telemetry.QueryService{Store: a.Store, LiveGPU: a.LiveGPU}, base)
}

func (a *Server) actions() api.Actions {
	return api.Actions{Instances: a.Instances, Entry: a.Entry, LaunchWithReservation: a.launchWithReservation, ClearReservation: a.clearLaunchReservation,
		CreateWithReservation: func(ctx context.Context, c instance.InstanceConfig, summary string, ids []string, ignore bool) (instance.Instance, error) {
			i, _, err := a.createInstance(ctx, createInstanceRequest{Config: &c, Summary: summary, ModelIDs: ids, IgnoreResourceWarning: ignore}, false)
			return i, err
		}}
}

var noEntry = errors.New("统一端口管理未启用，请检查 WebUI 服务配置")

func (a *Server) handle(r *http.Request, s auth.Session) (any, error) {
	_, path, _ := strings.Cut(r.Pattern, " ")
	switch r.Pattern {
	case "POST /api/instances/{id}/stop", "POST /api/instances/{id}/start", "POST /api/instances/{id}/restart":
		verb := strings.TrimPrefix(path, "/api/instances/{id}/")
		st, err := a.actions().Change(r.Context(), r.PathValue("id"), verb, r.URL.Query().Get("async") == "1", nil)
		if verb == "stop" {
			return nil, err
		}
		return status(st), err
	}
	forward := strings.HasPrefix(path, "/api/forward")
	if a.Entry == nil && (forward || path == "/api/instances/{id}/models" || path == "/api/instances/{id}/port") {
		return nil, noEntry
	}
	changing := a.Entry != nil && r.Method != "GET" && r.Method != "HEAD" && path != "/api/instances/preview" &&
		(forward || strings.HasPrefix(path, "/api/instances") || strings.HasPrefix(path, "/api/takeover"))
	if id := r.PathValue("id"); changing && (forward || id != "") {
		if err := a.Entry.CheckIdle(id); err != nil {
			return nil, err
		}
	}
	result, err := a.dispatch(r, s)
	if err != nil {
		return nil, err
	}
	if changing {
		a.actions().SyncEntry(r.Context())
	}
	if forward {
		return a.Entry.Info(r.Context())
	}
	return result, nil
}

func (a *Server) dispatch(r *http.Request, s auth.Session) (any, error) {
	ctx, id := r.Context(), r.PathValue("id")
	svc := a.Instances
	sw := a.Switcher
	switch r.Pattern {
	case "GET /api/alerts":
		return a.Management.Alerts(ctx)
	case "GET /api/forward":
		return nil, nil
	case "PUT /api/forward":
		var in struct {
			Config *entry.Config `json:"config"`
		}
		if decode(r, &in) != nil || in.Config == nil {
			return nil, errBody
		}
		if err := api.ValidateForward(*in.Config); err != nil {
			return nil, err
		}
		return nil, a.Entry.Configure(ctx, *in.Config)
	case "POST /api/forward/restart":
		return nil, a.Entry.Restart(ctx)
	case "POST /api/forward/adopt":
		var in struct {
			InstanceID     string   `json:"instance_id"`
			BaseRevisionID *string  `json:"base_revision_id"`
			ModelIDs       []string `json:"model_ids"`
		}
		if decode(r, &in) != nil || in.InstanceID == "" || in.ModelIDs == nil {
			return nil, errBody
		}
		i, err := svc.Get(ctx, in.InstanceID)
		if err != nil {
			return nil, err
		}
		return nil, a.actions().Adopt(ctx, i, in.ModelIDs, in.BaseRevisionID)
	case "PUT /api/instances/{id}/models":
		var in struct {
			ModelIDs     []string          `json:"model_ids"`
			BaseModelIDs []string          `json:"base_model_ids"`
			Move         map[string]string `json:"move"`
		}
		if decode(r, &in) != nil || in.ModelIDs == nil {
			return nil, errBody
		}
		err := a.Entry.Replace(ctx, id, in.ModelIDs, in.BaseModelIDs, in.Move)
		return object{"model_ids": in.ModelIDs}, err
	case "POST /api/instances/{id}/port":
		var in struct {
			Start bool `json:"start"`
		}
		if decode(r, &in) != nil {
			return nil, errBody
		}
		i, err := svc.Get(ctx, id)
		if err != nil {
			return nil, err
		}
		i, st, err := a.actions().ChangePort(ctx, i, in.Start)
		if err != nil {
			return nil, err
		}
		return a.instanceInfo(ctx, i, st)
	case "GET /api/auth/me":
		return object{"scope": s.Scope, "expires_at": s.ExpiresAt, "csrf_token": a.Auth.IssueCSRF(s.ID)}, nil
	case "POST /api/auth/logout":
		return nil, a.Auth.Logout(ctx, s)
	case "POST /api/auth/sse-ticket":
		key, until, err := a.Auth.IssueSSETicket(s)
		return object{"ticket": key, "expires_at": until}, err
	case "GET /api/host":
		return a.hostWithLive(ctx, a.Host.Snapshot())
	case "POST /api/host/reprobe":
		base, err := a.Host.ProbeAll(ctx)
		if err != nil {
			return nil, err
		}
		return a.hostWithLive(ctx, base)
	case "GET /api/settings/gpus":
		return telemetry.LoadGPUPreferences(ctx, a.Store)
	case "PUT /api/settings/gpus":
		var in struct {
			StableID string `json:"stable_id"`
			telemetry.GPUPreferencePatch
		}
		if decode(r, &in) != nil || !api.ValidGPUChange(in.StableID, in.GPUPreferencePatch) {
			return nil, errBody
		}
		return telemetry.PatchGPUPreference(ctx, a.Store, in.StableID, in.GPUPreferencePatch)
	case "GET /api/settings/dashboard-charts", "PUT /api/settings/dashboard-charts":
		return api.DashboardCharts(a.Store, r, decode)
	case "GET /api/frameworks/providers":
		return object{"providers": framework.DetectProviders(ctx)}, nil
	case "GET /api/frameworks/dir":
		return a.FrameworksDir.Get(ctx)
	case "PUT /api/frameworks/dir":
		var in struct {
			Dir *string `json:"dir"`
		}
		if decode(r, &in) != nil || in.Dir == nil {
			return nil, errBody
		}
		return a.FrameworksDir.Set(ctx, *in.Dir)
	case "GET /api/frameworks/discover":
		return a.Discoverer.ScanFor(ctx, r.URL.Query().Get("framework"))
	case "GET /api/frameworks/releases":
		return a.Downloader.ReleasesFor(ctx, r.URL.Query().Get("framework"), r.URL.Query().Get("refresh") == "1")
	case "GET /api/frameworks/downloads":
		jobs := a.Downloader.Jobs()
		if filter := r.URL.Query().Get("framework"); filter != "" {
			if _, ok := framework.LookupAdapter(filter); !ok {
				return nil, errBody
			}
			jobs = slices.DeleteFunc(jobs, func(j framework.DownloadJob) bool { return j.Framework != filter })
		}
		rows, err := a.Store.DB().QueryContext(ctx, `SELECT id FROM framework_versions WHERE probe_status='removed' ORDER BY id`)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		removedIDs := []string{}
		for rows.Next() {
			var removedID string
			if err := rows.Scan(&removedID); err != nil {
				return nil, err
			}
			removedIDs = append(removedIDs, removedID)
		}
		return object{"jobs": jobs, "removed_version_ids": removedIDs}, rows.Err()
	case "POST /api/frameworks/downloads":
		var in framework.DownloadRequest
		if decode(r, &in) != nil {
			return nil, errBody
		}
		return a.Downloader.StartFor(ctx, in)
	case "DELETE /api/frameworks/downloads/{id}":
		return a.Downloader.Cancel(ctx, id)
	case "GET /api/frameworks":
		v, err := a.Registry.List(ctx)
		for i := range v {
			v[i].ProbeError = safeReason(v[i].ProbeError)
		}
		return object{"frameworks": v}, err
	case "POST /api/frameworks":
		var in framework.RegisterRequest
		if decode(r, &in) != nil || in.BinaryPath == "" && in.InstallRoot == "" {
			return nil, errBody
		}
		v, err := a.Registry.RegisterVersion(ctx, in)
		v.ProbeError = safeReason(v.ProbeError)
		return v, err
	case "POST /api/frameworks/{id}/refresh":
		diff, err := a.Registry.Refresh(ctx, id, r.URL.Query().Get("force") == "1")
		diff.Version.ProbeError = safeReason(diff.Version.ProbeError)
		return diff, err
	case "DELETE /api/frameworks/{id}":
		return nil, a.Registry.Remove(ctx, id)
	case "GET /api/strata/models":
		versionID := r.URL.Query().Get("version_id")
		if versionID == "" {
			return nil, errBody
		}
		return a.Strata.Models(ctx, versionID)
	case "POST /api/strata/scan":
		var in struct {
			VersionID string `json:"version_id"`
			Path      string `json:"path"`
		}
		if decode(r, &in) != nil || in.VersionID == "" || in.Path == "" {
			return nil, errBody
		}
		return a.Strata.Scan(ctx, in.VersionID, in.Path)
	case "GET /api/strata/jobs":
		return object{"jobs": a.Strata.Jobs()}, nil
	case "POST /api/strata/jobs":
		var in strata.Request
		if decode(r, &in) != nil || !in.Complete() {
			return nil, errBody
		}
		return a.Strata.Submit(ctx, in)
	case "POST /api/strata/jobs/{id}/retry":
		return a.Strata.Retry(ctx, id)
	case "DELETE /api/strata/jobs/{id}":
		return a.Strata.Cancel(ctx, id)
	case "GET /api/models/dirs", "GET /api/models/scan":
		dirs, rev, err := a.ModelDirs.ListDirsWithRevision(ctx)
		if err != nil {
			return nil, err
		}
		if dirs == nil {
			dirs = []string{}
		}
		if r.Pattern == "GET /api/models/scan" {
			return scanModels(ctx, dirs)
		}
		return object{"dirs": dirs, "revision": rev}, nil
	case "PUT /api/models/dirs":
		var in struct {
			Dirs         []string `json:"dirs"`
			BaseRevision string   `json:"base_revision"`
		}
		if decode(r, &in) != nil || in.Dirs == nil {
			return nil, errBody
		}
		dirs, rev, err := a.ModelDirs.SetDirsWithRevision(ctx, in.Dirs, in.BaseRevision)
		return object{"dirs": dirs, "revision": rev}, err
	case "POST /api/recommendations", "POST /api/recommendations/estimate":
		return a.Management.Recommendations(r, r.Pattern == "POST /api/recommendations/estimate", decode)
	case "POST /api/instances":
		var in createInstanceRequest
		if decode(r, &in) != nil || in.Config == nil {
			return nil, errBody
		}
		if api.RestoreMasked(in.Config, instance.InstanceConfig{}, false) != nil {
			return nil, errors.New("新建生产实例不能包含脱敏占位值，请重新填写或移除对应敏感参数和环境变量")
		}
		i, st, err := a.createInstance(ctx, in, true)
		if err != nil {
			return nil, err
		}
		return a.instanceInfo(ctx, i, st)
	case "POST /api/instances/preview":
		var in struct {
			Config *instance.InstanceConfig `json:"config"`
		}
		if decode(r, &in) != nil || in.Config == nil {
			return nil, errBody
		}
		return a.preview(ctx, *in.Config, true)
	case "GET /api/instances":
		list, err := svc.List(ctx, false)
		if err != nil {
			return nil, err
		}
		items := make([]object, 0, len(list))
		for _, i := range list {
			info, err := a.info(ctx, i)
			if err != nil {
				return nil, err
			}
			items = append(items, info)
		}
		return object{"instances": items}, nil
	case "GET /api/instances/{id}", "GET /api/instances/{id}/revisions":
		revs, err := svc.ListRevisions(ctx, id)
		if err != nil {
			return nil, err
		}
		for i := range revs {
			clean(&revs[i].Config)
			revs[i].Summary = safeReason(revs[i].Summary)
		}
		data := object{"revisions": revs}
		if r.Pattern == "GET /api/instances/{id}" {
			i, err := svc.Get(ctx, id)
			if err != nil {
				return nil, err
			}
			data, err = a.info(ctx, i)
			if err != nil {
				return nil, err
			}
			data["revisions"] = revs
		}
		return data, nil
	case "GET /api/instances/{id}/command-preview":
		i, err := svc.Get(ctx, id)
		if err != nil {
			return nil, err
		}
		return a.preview(ctx, i.Config, false)
	case "GET /api/instances/{id}/oom-diagnosis":
		i, err := svc.Get(ctx, id)
		if err != nil {
			return nil, err
		}
		st, err := svc.Status(ctx, id)
		if err != nil {
			return nil, err
		}
		return a.diagnoseInstanceOOM(ctx, i, st), nil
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
		}
		if err := api.RestoreMasked(in.Config, current.Config, false); err != nil {
			return nil, err
		}
		i, err := svc.SaveConfig(ctx, id, *in.Config, instance.SaveOptions{BaseRevisionID: in.BaseRevisionID, Summary: in.Summary, ForceOverwrite: in.Force})
		clean(&i.Config)
		return i, err
	case "PUT /api/instances/{id}/display-name":
		var in struct {
			DisplayName *string `json:"display_name"`
		}
		if decode(r, &in) != nil || in.DisplayName == nil {
			return nil, errBody
		}
		i, err := svc.SetDisplayName(ctx, id, *in.DisplayName)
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
		opts := instance.SaveOptions{ForceOverwrite: in.Force}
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
		for _, item := range in.Items {
			if a.Entry != nil {
				if err := a.Entry.CheckIdle(item.InstanceID); err != nil {
					return nil, err
				}
			}
			if item.BaseRevisionID == "" {
				return nil, errBody
			}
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
		return api.PreviewTakeover(ctx, sw, in.Unit)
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
		q := telemetry.QueryService{Store: a.Store, LiveGPU: a.LiveGPU}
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

func (a *Server) createInstance(ctx context.Context, in createInstanceRequest, waitForFailure bool) (instance.Instance, instance.RuntimeStatus, error) {
	if len(in.ModelIDs) > 0 && a.Entry == nil {
		return instance.Instance{}, instance.RuntimeStatus{}, noEntry
	}
	bind, release, err := a.checkAndReserveLaunchResources(ctx, in)
	if err != nil {
		return instance.Instance{}, instance.RuntimeStatus{}, err
	}
	var i instance.Instance
	var st instance.RuntimeStatus
	if len(in.ModelIDs) > 0 {
		i, st, err = a.Entry.CreateAndLaunch(ctx, *in.Config, in.Summary, in.ModelIDs, waitForFailure)
	} else {
		i, st, err = a.Instances.CreateWithLaunch(ctx, *in.Config, in.Summary, waitForFailure)
	}
	finishLaunchReservation(bind, release, i.ID, st.State, err)
	return i, st, err
}

func (a *Server) launchWithReservation(ctx context.Context, id string, isRestart bool, op func(context.Context, string, string) (instance.RuntimeStatus, error)) (instance.RuntimeStatus, error) {
	if a.Recommend == nil || a.LiveGPU == nil {
		return op(ctx, id, "")
	}
	for attempt := 0; ; attempt++ {
		inst, err := a.Instances.Get(ctx, id)
		if err != nil {
			return instance.RuntimeStatus{}, err
		}
		bind, release, err := a.checkAndReserveLaunchResources(ctx, createInstanceRequest{
			Config: &inst.Config, IgnoreResourceWarning: true, retryID: id, isRestart: isRestart,
		})
		if err != nil {
			return instance.RuntimeStatus{}, err
		}
		st, err := op(ctx, id, inst.CurrentRevisionID)
		if attempt == 0 && errors.Is(err, instance.ErrRevisionConflict) {
			release()
			continue
		}
		finishLaunchReservation(bind, release, id, st.State, err)
		return st, err
	}
}

func finishLaunchReservation(bind func(string, string), release func(), id, state string, err error) {
	if release == nil {
		return
	}
	if state == "running" && id != "" {
		bind(id, state)
	} else if err != nil || state == "failed" || state == "stopped" {
		release()
	} else {
		bind(id, state)
	}
}

func sensitive(flag string) bool {
	return auth.IsSensitiveName(flag)
}

func clean(c *instance.InstanceConfig) { api.MaskConfig(c) }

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
	st.Reason = safeReason(st.Reason)
	return st
}

func (a *Server) info(ctx context.Context, i instance.Instance) (object, error) {
	st := a.actions().Status(ctx, i.ID)
	return a.instanceInfo(ctx, i, st)
}

func (a *Server) preview(ctx context.Context, c instance.InstanceConfig, create bool) (object, error) {
	cmd, warn, err := a.actions().Preview(ctx, c, create)
	return object{"command": cmd, "log_level_warning": warn}, err
}

func (a *Server) breakdown(ctx context.Context) (any, error) {
	q := telemetry.QueryService{Store: a.Store, LiveGPU: a.LiveGPU}
	return q.Breakdown(ctx, a.hostSnapshot)
}

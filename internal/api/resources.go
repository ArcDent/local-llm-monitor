package api

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"maps"
	"net"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/entry"
	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/netlisten"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/strata"
	"local-llm-monitor/internal/takeover"
	"local-llm-monitor/internal/telemetry"
)

func (s *Server) forward(r *http.Request, k *key) (any, error) {
	v, err := s.Entry.Info(r.Context())
	if err != nil {
		return nil, err
	}
	var active any = 0
	state, reason := "off", ""
	states := map[string]string{}
	if v.Config.Enabled {
		state, reason, active = "starting", v.ServiceReason, nil
		if v.Status != nil {
			state, active, reason = v.Status.State, v.Status.Active, cmp.Or(v.Status.Reason, reason)
			if !v.Applied && state == "listening" {
				state, reason = "starting", cmp.Or(reason, "正在换到新的地址")
			}
			for _, t := range v.Status.Targets {
				states[t.InstanceID] = t.State
			}
		} else if v.Service == "failed" || v.Service == "stopped" {
			state = "error"
		}
	}
	items := []object{}
	for _, m := range v.Models {
		i, err := s.Instances.Get(r.Context(), m.InstanceID)
		if err != nil {
			return nil, err
		}
		items = append(items, object{"model_id": m.ModelID, "instance_id": m.InstanceID, "instance_name": i.Config.Name, "state": cmp.Or(states[i.ID], "off")})
	}
	out := object{
		"enabled": v.Config.Enabled, "listen": v.Config.Listen, "suggested_listen": v.SuggestedListen,
		"active": active, "state": state, "reason": auth.ScrubText(reason), "models": items, "outdated": v.Outdated,
	}
	if r.Method == http.MethodGet && (k == nil || k.Scope == "full") {
		out["key_file"], out["tls_cert"], out["tls_key"] = v.Config.KeyFile, v.Config.TLSCert, v.Config.TLSKey
	}
	return out, nil
}

type accepted object

func task(kind, id, title, state, step, msg string, done, total, created, finished int64) object {
	switch state {
	case "completed":
		state = "done"
	case "external_restored":
		state = "rolled_back"
	case "rollback_failed":
		state = "failed"
	case "queued", "done", "failed", "cancelled", "rolled_back", "interrupted", "rolling_back":
	default:
		state = "running"
		if strings.HasPrefix(step, "rollback") {
			state = "rolling_back"
		}
	}
	return object{"id": kind + ":" + id, "kind": kind, "title": safeText(title), "state": state, "step": safeText(taskStep(kind, step)), "done_bytes": done, "total_bytes": total, "error": safeText(msg), "created_at": created, "finished_at": finished}
}

var taskSteps = map[string]map[string]string{
	"takeover": {
		"prepare": "准备切换", "render": "生成并校验托管服务", "stop": "停止来源服务", "wait_port": "等待端口释放",
		"start": "启动目标服务", "ownership": "校验监听端口归属", "health": "检查健康状态", "cmdline": "核对启动命令",
		"auth": "核验鉴权拒绝无 key 请求", "text": "执行文本推理冒烟检查", "image": "执行视觉图片冒烟检查",
		"enable": "开启目标服务开机自启", "disable": "关闭来源服务开机自启", "refresh_chain": "刷新其他实例开机顺序",
	},
	"adopt": {"prepare": "准备新地址", "restart": "重启实例", "listen": "等待统一端口监听", "verify": "核对模型列表", "rollback": "正在退回原地址"},
	"download": {
		"queued": "等待安装", "downloading": "正在下载", "verifying": "正在校验 SHA-256", "extracting": "正在解压",
		"installing": "正在安装到虚拟环境", "registering": "正在探测并登记", "done": "已装好并登记", "completed": "已装好并登记",
		"failed": "安装失败", "cancelled": "已取消", "cancelling": "正在取消", "venv": "正在创建虚拟环境",
		"resolve": "正在解析依赖", "download": "正在下载", "install": "正在安装到虚拟环境",
	},
	"prepare": {
		"queued": "等待前一个任务", "engine": "正在下载引擎包", "preparing": "正在准备", "done": "已准备好",
		"failed": "准备失败", "cancelled": "已取消，下载过的部分还在", "interrupted": "服务重启时中断了，下载过的部分还在",
	},
}

func taskStep(kind, step string) string {
	if kind == "takeover" || kind == "restore" {
		inner, back := strings.CutPrefix(step, "rollback_")
		label := taskSteps["takeover"][inner]
		if back && label != "" {
			return "回退中：" + label
		}
		return cmp.Or(label, step)
	}
	if kind == "prepare" {
		for _, s := range [][2]string{{"download", "正在下载权重"}, {"checking", "正在检查这台机器"}, {"writing", "正在生成模型配置"}, {"preparing the model", "正在处理模型"}} {
			if strings.Contains(strings.ToLower(step), s[0]) {
				return s[1]
			}
		}
	}
	return cmp.Or(taskSteps[kind][step], step)
}

func downloadTask(j framework.DownloadJob) object {
	step := cmp.Or(j.StageDetail, j.State)
	if j.State == "installing" && j.Progress.Stage != "" {
		step = j.Progress.Stage
	}
	return task("download", j.ID, j.Framework+" "+j.Tag, j.State, step, j.Error, j.DownloadedBytes, j.TotalBytes, j.CreatedAt, j.FinishedAt)
}
func prepareTask(j strata.Job) object {
	step := j.State
	if j.State == "preparing" {
		step = cmp.Or(j.StepTitle, j.Label, j.State)
	}
	return task("prepare", j.ID, j.Title, j.State, step, j.Error, j.DoneBytes, j.TotalBytes, j.CreatedAt, j.FinishedAt)
}
func switchTask(j takeover.SwitchJob) object {
	var end int64
	if j.FinishedAt != nil {
		end = *j.FinishedAt
	}
	kind := "takeover"
	if j.Direction == "restore" {
		kind = "restore"
	}
	return task(kind, j.ID, j.SourceUnit, j.State, j.Step, j.ErrorMessage, 0, 0, j.CreatedAt, end)
}
func adoptTask(j *entry.Adoption) object {
	return task("adopt", strconv.FormatInt(j.StartedAt, 10), "统一端口接过 "+j.Listen, j.State, j.Step, j.Error, 0, 0, j.StartedAt, j.FinishedAt)
}
func (s *Server) tasks(r *http.Request, _ *key) (any, error) {
	items := convert(s.Downloader.Jobs(), downloadTask)
	items = append(items, convert(s.Strata.Jobs(), prepareTask)...)
	jobs, err := s.Switcher.ListJobs(r.Context())
	if err != nil {
		return nil, err
	}
	items = append(items, convert(jobs, switchTask)...)
	if j := s.Entry.Adoption(); j != nil {
		items = append(items, adoptTask(j))
	}
	if id := r.PathValue("id"); id != "" {
		for _, item := range items {
			if item["id"] == id {
				if r.Method == "POST" {
					return s.changeTask(r, item["state"].(string))
				}
				return item, nil
			}
		}
		return nil, sql.ErrNoRows
	}
	slices.SortStableFunc(items, func(a, b object) int { return cmp.Compare(b["created_at"].(int64), a["created_at"].(int64)) })
	return object{"tasks": items}, nil
}

func conflict(msg string) error { return &configConflict{Code: "conflict", Message: msg} }

func (s *Server) changeTask(r *http.Request, state string) (any, error) {
	kind, id, _ := strings.Cut(r.PathValue("id"), ":")
	ctx := r.Context()
	if r.Pattern == "POST /api/v1/tasks/{id}/retry" {
		if kind != "prepare" {
			return nil, conflict("只有准备模型支持重试，请重新发起原操作")
		}
		if state != "failed" && state != "cancelled" && state != "interrupted" {
			return nil, conflict("只能重试失败、取消或中断的准备任务，请核对任务状态")
		}
		j, err := s.Strata.Retry(ctx, id)
		return prepareTask(j), err
	}
	if kind != "download" && kind != "prepare" {
		return nil, conflict("切换、恢复和接过地址不能中途取消，请等待任务结束")
	}
	if state != "queued" && state != "running" {
		return nil, conflict("任务已经结束，不能取消，请查看任务结果")
	}
	if kind == "download" {
		j, err := s.Downloader.Cancel(ctx, id)
		return downloadTask(j), err
	}
	j, err := s.Strata.Cancel(ctx, id)
	return prepareTask(j), err
}

func ValidateForward(c entry.Config) error {
	if !c.Enabled {
		return nil
	}
	_, _, err := netlisten.Boundary(c.Listen, c.TLSCert, c.TLSKey, nil)
	return err
}
func (a Actions) Adopt(ctx context.Context, i instance.Instance, ids []string, base *string) error {
	if base != nil && *base != i.CurrentRevisionID {
		return entry.ErrAdoptChanged
	}
	host := i.Config.ListenHost
	if host == "localhost" {
		host = "127.0.0.1"
	}
	addr := net.JoinHostPort(host, strconv.Itoa(i.Config.ListenPort))
	if err := ValidateForward(entry.Config{Enabled: true, Listen: addr}); err != nil {
		return err
	}
	return a.Entry.Adopt(ctx, i, addr, ids)
}
func (s *Server) changeForward(r *http.Request, _ *key) (any, error) {
	ctx := r.Context()
	if err := s.Entry.CheckIdle(""); err != nil {
		return nil, err
	}
	var err error
	switch r.Pattern {
	case "PUT /api/v1/forward":
		var patch json.RawMessage
		if err := input(r, &patch); err != nil {
			return nil, err
		}
		err = s.Entry.UpdateConfig(ctx, func(c *entry.Config) error {
			if err := decodeFields(patch, c); err != nil {
				return err
			}
			return ValidateForward(*c)
		})
	case "POST /api/v1/forward/restart":
		err = s.Entry.Restart(ctx)
	case "POST /api/v1/forward/adopt":
		var in struct {
			Instance       string   `json:"instance"`
			BaseRevisionID *string  `json:"base_revision_id"`
			ModelIDs       []string `json:"model_ids"`
		}
		if input(r, &in) != nil || in.Instance == "" || in.ModelIDs == nil {
			return nil, badBody
		}
		i, e := s.lookup(ctx, in.Instance)
		if e != nil {
			return nil, e
		}
		err = s.Adopt(ctx, i, in.ModelIDs, in.BaseRevisionID)
	}
	if err != nil {
		return nil, err
	}
	s.SyncEntry(ctx)
	if r.Pattern == "POST /api/v1/forward/adopt" {
		return accepted(adoptTask(s.Entry.Adoption())), nil
	}
	return s.forward(r, nil)
}

func ValidGPUChange(id string, patch telemetry.GPUPreferencePatch) bool {
	return strings.TrimSpace(id) != "" && (patch.Note != nil || patch.Monitored != nil || patch.ProcessFilter != nil)
}

func DashboardCharts(db *store.Store, r *http.Request, read func(*http.Request, any) error) (object, error) {
	ctx := r.Context()
	if r.Method == "GET" {
		hidden := []string{}
		data, err := db.GetSetting(ctx, "dashboard_charts")
		if errors.Is(err, sql.ErrNoRows) {
			err = nil
		} else if err == nil {
			err = json.Unmarshal([]byte(data), &hidden)
		}
		if hidden == nil {
			hidden = []string{}
		}
		return object{"hidden": hidden}, err
	}
	var in struct {
		Hidden []string `json:"hidden"`
	}
	if read(r, &in) != nil || in.Hidden == nil {
		return nil, badBody
	}
	seen := map[string]bool{}
	hidden := []string{}
	for _, name := range in.Hidden {
		switch name {
		case "generation_throughput", "prompt_throughput", "requests_processing", "requests_queued", "kv_ratio", "ttft", "itl", "vram", "memory", "cpu", "gpu", "power", "temp":
		default:
			return nil, badBody
		}
		if !seen[name] {
			hidden = append(hidden, name)
			seen[name] = true
		}
	}
	data, _ := json.Marshal(hidden)
	return object{"hidden": hidden}, db.SetSetting(ctx, "dashboard_charts", string(data))
}

func (s *Server) preferences(r *http.Request, _ *key) (any, error) {
	ctx := r.Context()
	switch r.Pattern {
	case "POST /api/v1/host/reprobe":
		if _, err := s.Host.ProbeAll(ctx); err != nil {
			return nil, err
		}
		return s.host(r, nil)
	case "GET /api/v1/settings/dashboard-charts", "PUT /api/v1/settings/dashboard-charts":
		return DashboardCharts(s.Store, r, input)
	}
	var prefs telemetry.GPUPreferencesState
	var err error
	if r.Method == "PUT" {
		var in struct {
			ID string `json:"id"`
			telemetry.GPUPreferencePatch
		}
		if input(r, &in) != nil || !ValidGPUChange(in.ID, in.GPUPreferencePatch) {
			return nil, badBody
		}
		prefs, err = telemetry.PatchGPUPreference(ctx, s.Store, in.ID, in.GPUPreferencePatch)
	} else {
		prefs, err = telemetry.LoadGPUPreferences(ctx, s.Store)
	}
	if err != nil {
		return nil, err
	}
	// 同时列出还没改过设置的显卡和本轮没有探测到的已保存项。
	live, stale := s.LiveGPU.Latest(time.Now())
	for _, g := range telemetry.MergeHostLiveSnapshot(s.Snapshot(), live, stale, prefs).GPUs {
		prefs.Items[g.StableID] = g.GPUPreference
	}
	return object{"gpus": convert(slices.Sorted(maps.Keys(prefs.Items)), func(id string) object {
		g := prefs.Items[id]
		return object{"id": id, "note": g.Note, "monitored": g.Monitored, "process_filter": g.ProcessFilter}
	})}, nil
}

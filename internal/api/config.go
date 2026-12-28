package api

import (
	"bytes"
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"reflect"
	"slices"
	"strings"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/entry"
	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/modelmeta"
	"local-llm-monitor/internal/strata"
	"local-llm-monitor/internal/systemd"
	"local-llm-monitor/internal/takeover"
	"local-llm-monitor/internal/unitgen"
)

const masked = "[已隐藏]"

func MaskConfig(c *instance.InstanceConfig) {
	c.Env = slices.Clone(c.Env)
	for i, pair := range c.Env {
		if auth.IsSensitiveEnv(pair.Key, pair.Value) {
			c.Env[i].Value = masked
		}
	}
	c.Args = slices.Clone(c.Args)
	for i, a := range c.Args {
		if auth.IsSensitiveName(a.Flag) {
			c.Args[i] = instance.ArgEntry{Flag: a.Flag, Value: masked}
		}
	}
}

type AmbiguousMask string

func (name AmbiguousMask) Error() string {
	// 整句脱敏会把敏感项名字后面的中文提示当成凭证。
	return safeText(string(name)) + " 有好几项，没法判断要保留哪一个，请填写实际的值"
}

// 网页允许非敏感字段使用同名字面值，管理 API 则保留这个值专用于还原。
func RestoreMasked(c *instance.InstanceConfig, current instance.InstanceConfig, strict bool) error {
	for _, a := range c.Args {
		if (strict || auth.IsSensitiveName(a.Flag)) && (a.Value == masked && len(a.Values) > 0 || slices.Contains(a.Values, masked) && (len(a.Values) > 1 || a.Value != "")) {
			return badRequest("[已隐藏] 只能单独作为一个值，请移除其他值或填写实际的值")
		}
	}
	env := restoreValues(c.Env, current.Env, strict, "环境变量", func(p unitgen.EnvPair) (string, bool, bool) {
		if p.Value == masked {
			switch strings.ToUpper(p.Key) {
			case "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY":
				return p.Key, true, true
			}
		}
		return p.Key, p.Value == masked, auth.IsSensitiveEnv(p.Key, p.Value)
	})
	args := restoreValues(c.Args, current.Args, strict, "启动参数", func(a instance.ArgEntry) (string, bool, bool) {
		return a.Flag, a.Value == masked || slices.Contains(a.Values, masked), auth.IsSensitiveName(a.Flag)
	})
	return cmp.Or(env, args)
}

func restoreValues[T any](in, old []T, strict bool, kind string, field func(T) (string, bool, bool)) error {
	originals := map[string][]T{}
	sensitive := map[string]bool{}
	for _, v := range old {
		name, _, secret := field(v)
		originals[name] = append(originals[name], v)
		sensitive[name] = sensitive[name] || secret
	}
	counts := map[string]int{}
	for _, v := range in {
		name, _, _ := field(v)
		counts[name]++
	}
	positions := map[string]int{}
	for i, v := range in {
		name, hidden, secret := field(v)
		pos := positions[name]
		positions[name]++
		if !hidden || !strict && !secret && !sensitive[name] {
			continue
		}
		prev := originals[name]
		if sensitive[name] && counts[name] != len(prev) {
			return AmbiguousMask(name)
		}
		if pos < len(prev) {
			if _, _, ok := field(prev[pos]); ok {
				in[i] = prev[pos]
				continue
			}
		}
		return badRequest(fmt.Sprintf("%s %s 没有可还原的值，请填写实际值或移除这一项", kind, name))
	}
	return nil
}

func (a Actions) Preview(ctx context.Context, c instance.InstanceConfig, create bool) (string, bool, error) {
	command := a.Instances.PreviewCommand
	if create {
		command = a.Instances.PreviewCreateCommand
		if c.ListenPort == 0 {
			port, err := a.Instances.FreePort(ctx, 18000, 18999)
			if err != nil {
				return "", false, err
			}
			c.ListenHost, c.ListenPort = "127.0.0.1", port
		}
	}
	c.Args = slices.DeleteFunc(c.Args, func(x instance.ArgEntry) bool { return auth.IsSensitiveName(x.Flag) })
	cmd, warn, err := command(ctx, c)
	return auth.ScrubText(cmd), warn, err
}

func (a Actions) ChangePort(ctx context.Context, i instance.Instance, start bool) (instance.Instance, instance.RuntimeStatus, error) {
	change, err := a.Instances.ChangePort(ctx, i)
	if err != nil {
		return i, instance.RuntimeStatus{}, err
	}
	defer change.Release()
	if !start {
		return change.Instance, a.Status(ctx, i.ID), nil
	}
	st, err := a.LaunchWithReservation(ctx, i.ID, false, change.StartAsync)
	return change.Instance, st, err
}

type InstanceConflict struct {
	Code     string
	Taken    *entry.TakenError
	Changed  *ResourceChangedError
	Edit     *instance.ManualEditError
	Conflict *instance.ConflictError
}

func ClassifyConflict(err error) (c InstanceConflict) {
	switch {
	case errors.As(err, &c.Taken):
		c.Code = "model_id_taken"
	case errors.Is(err, instance.ErrPortInUse):
		c.Code = "port_in_use"
	case errors.As(err, &c.Changed):
		c.Code = "resource_changed"
	case errors.As(err, &c.Edit):
		c.Code = "manual_edit"
	case errors.Is(err, modelmeta.ErrDirsRevisionConflict):
		c.Code = "dirs_revision_conflict"
	case errors.Is(err, instance.ErrRevisionConflict), errors.Is(err, entry.ErrModelsChanged), errors.Is(err, entry.ErrAdoptChanged):
		c.Code = "revision_conflict"
	case errors.Is(err, instance.ErrFrameworkChanged):
		c.Code = "framework_changed"
	case errors.As(err, &c.Conflict):
		c.Code = "conflict"
		if errors.Is(err, entry.ErrBusy) {
			c.Code = "busy"
		}
	}
	return c
}

var revisionRequired = errors.New("请先读取这个生产实例，把 current_revision_id 填进 base_revision_id")

const revisionMessage = "生产实例的配置已经更新，请重新读取配置后再提交"

type configConflict struct {
	Code    string `json:"code"`
	Message string `json:"error"`
	Details object `json:"details,omitempty"`
}

func (c *configConflict) Error() string { return c.Message }

func fullError(path string, err error) error {
	var conflict *configConflict
	var bad badRequest
	var ambiguous AmbiguousMask
	if errors.As(err, &conflict) || errors.As(err, &bad) || errors.As(err, &ambiguous) || errors.Is(err, revisionRequired) || errors.Is(err, sql.ErrNoRows) || errors.Is(err, systemd.ErrDisconnected) {
		return err
	}
	c := ClassifyConflict(err)
	msg := auth.ScrubText(err.Error())
	if !strings.HasPrefix(path, "/instances") {
		msg = framework.StripDownloadURLs(msg)
		if !strings.Contains(msg, "请") {
			msg += "，请核对请求和当前状态后重试"
		}
	}
	var details object
	switch c.Code {
	case "model_id_taken":
		taken := []object{}
		for _, m := range c.Taken.Taken {
			taken = append(taken, object{"model_id": m.ModelID, "instance_id": m.InstanceID, "instance_name": m.InstanceName})
		}
		details = object{"taken": taken}
	case "resource_changed":
		details = object{"previous_free_vram_bytes": c.Changed.PreviousFreeVRAMBytes, "current_free_vram_bytes": c.Changed.CurrentFreeVRAMBytes, "reason": msg}
	case "dirs_revision_conflict":
		c.Code, msg = "revision_conflict", "模型目录已经更新，请重新读取目录后再提交"
	case "revision_conflict":
		if errors.Is(err, instance.ErrRevisionConflict) {
			msg = revisionMessage
		}
	case "manual_edit":
		report := c.Edit.Report
		var parts []string
		if c.Edit.Diff != "" {
			parts = append(parts, c.Edit.Diff)
		}
		if len(report.DropInPaths) > 0 && (c.Edit.Diff != "" || report.Diff == "") {
			parts = append(parts, "强制覆盖时将停用以下覆盖文件：", strings.Join(report.DropInPaths, "\n"))
		}
		if report.Diff != "" {
			parts = append(parts, report.Diff)
		}
		if len(parts) > 0 {
			details = object{"diff": auth.ScrubText(strings.Join(parts, "\n"))}
		}
	case "framework_changed":
		c.Code = "conflict"
	case "":
		switch {
		case errors.Is(err, framework.ErrDownloading):
			return &configConflict{Code: "conflict", Message: "该安装包正在下载，请在任务列表中查看进度"}
		case errors.Is(err, takeover.ErrPreviewExpired):
			return &configConflict{Code: "conflict", Message: "接管预览不存在、已过期或已经用过，请重新预览"}
		case errors.Is(err, strata.ErrNotRetryable), errors.Is(err, strata.ErrFinished):
			return &configConflict{Code: "conflict", Message: msg}
		}
		return badRequest(msg)
	}
	return &configConflict{Code: c.Code, Message: msg, Details: details}
}

type restartPolicy struct {
	RestartSec            int    `json:"restart_sec"`
	StartLimitIntervalSec int    `json:"start_limit_interval_sec"`
	StartLimitBurst       int    `json:"start_limit_burst"`
	TimeoutStopSec        int    `json:"timeout_stop_sec"`
	HealthTimeoutSec      int    `json:"health_timeout_sec"`
	UMask                 string `json:"umask"`
}

type envPair struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

type config struct {
	Name               string              `json:"name"`
	FrameworkVersionID string              `json:"framework_version_id"`
	ModelPath          string              `json:"model_path"`
	CompanionPaths     []string            `json:"companion_paths"`
	ListenHost         string              `json:"listen_host"`
	ListenPort         int                 `json:"listen_port"`
	APIKeyFile         string              `json:"api_key_file"`
	Args               []instance.ArgEntry `json:"args"`
	Env                []envPair           `json:"env"`
	WorkingDir         string              `json:"working_dir"`
	RestartPolicy      restartPolicy       `json:"restart_policy"`
	Autostart          bool                `json:"autostart"`
	StartOrder         int                 `json:"start_order"`
	Description        string              `json:"description"`
	Documentation      []string            `json:"documentation"`
}

func configOf(c instance.InstanceConfig) config {
	env := make([]envPair, len(c.Env))
	for j, p := range c.Env {
		env[j] = envPair(p)
	}
	return config{
		Name: c.Name, FrameworkVersionID: c.FrameworkVersionID, ModelPath: c.ModelPath, CompanionPaths: append([]string{}, c.CompanionPaths...),
		ListenHost: c.ListenHost, ListenPort: c.ListenPort, APIKeyFile: c.APIKeyFile,
		Args: append([]instance.ArgEntry{}, c.Args...), Env: env, WorkingDir: c.WorkingDir,
		RestartPolicy: restartPolicy(c.RestartPolicy), Autostart: c.Autostart, StartOrder: c.StartOrder,
		Description: c.Description, Documentation: append([]string{}, c.Documentation...),
	}
}

func visibleConfig(c instance.InstanceConfig) config {
	MaskConfig(&c)
	return configOf(c)
}

func (c config) internal(base instance.InstanceConfig) (instance.InstanceConfig, error) {
	next := instance.InstanceConfig{
		Source: base.Source, OriginalUnitName: base.OriginalUnitName,
		Name: c.Name, FrameworkVersionID: c.FrameworkVersionID, ModelPath: c.ModelPath, CompanionPaths: c.CompanionPaths,
		ListenHost: c.ListenHost, ListenPort: c.ListenPort, APIKeyFile: c.APIKeyFile,
		Args: c.Args, WorkingDir: c.WorkingDir, RestartPolicy: instance.RestartPolicy(c.RestartPolicy),
		Autostart: c.Autostart, StartOrder: c.StartOrder, Description: c.Description, Documentation: c.Documentation,
	}
	for _, p := range c.Env {
		next.Env = append(next.Env, unitgen.EnvPair(p))
	}
	err := RestoreMasked(&next, base, true)
	if c.Env == nil {
		next.Env = base.Env
	}
	if c.Args == nil {
		next.Args = base.Args
	}
	return next, err
}

// encoding/json 会忽略标量里的 null，也会把大写字段当成小写字段。
func checkInput(value any, field string) error {
	switch x := value.(type) {
	case nil:
		return badRequest("字段 " + field + " 不能填 null，请填写实际值或省略该字段")
	case []any:
		for _, item := range x {
			if err := checkInput(item, field); err != nil {
				return err
			}
		}
	case object:
		for k, v := range x {
			if field != "move" && k != strings.ToLower(k) {
				return badRequest("不认识字段 " + k + "，请核对字段名")
			}
			if err := checkInput(v, k); err != nil {
				return err
			}
		}
	}
	return nil
}

func input(r *http.Request, v any) error {
	data, err := io.ReadAll(r.Body)
	var fields object
	if err == nil && len(bytes.TrimSpace(data)) == 0 && (r.Method == "PATCH" || r.Pattern == "POST /api/v1/instances/{id}/rollback" || r.Pattern == "PUT /api/v1/models/dirs") {
		return revisionRequired
	}
	if err != nil || json.Unmarshal(data, &fields) != nil || fields == nil {
		return badBody
	}
	if err := checkInput(fields, ""); err != nil {
		return err
	}
	return decodeFields(data, v)
}

func decodeFields(data []byte, v any) error {
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if err := d.Decode(v); err != nil {
		if field, ok := strings.CutPrefix(err.Error(), "json: unknown field "); ok {
			return badRequest("不认识字段 " + field + "，请核对字段名")
		}
		return badBody
	}
	return nil
}

func checkRevision(i instance.Instance, base string) error {
	if base == "" {
		return revisionRequired
	}
	if base != i.CurrentRevisionID {
		return instance.ErrRevisionConflict
	}
	return nil
}

func logChange(r *http.Request, k *key, id string) {
	if k != nil {
		slog.Info("管理 API 修改生产实例", "密钥编号", k.ID, "密钥名称", k.Name, "生产实例", id, "操作", r.Pattern)
	}
}

func (s *Server) config(r *http.Request, k *key) (any, error) {
	ctx, svc := r.Context(), s.Instances
	reload := r.Method == "POST"
	var i instance.Instance
	var err error
	if id := r.PathValue("id"); id != "" {
		i, err = s.lookup(ctx, id)
		if err != nil {
			return nil, err
		}
		if r.Method != "GET" && r.Pattern != "PUT /api/v1/instances/{id}/model-ids" {
			if err = s.Entry.CheckIdle(i.ID); err != nil {
				return nil, err
			}
		}
	}
	switch r.Pattern {
	case "GET /api/v1/instances/{id}/config":
		return object{"base_revision_id": i.CurrentRevisionID, "last_healthy_revision_id": i.LastHealthyRevisionID, "config": visibleConfig(i.Config)}, nil
	case "GET /api/v1/instances/{id}/command":
		cmd, _, err := s.Preview(ctx, i.Config, false)
		return object{"command": cmd}, err
	case "GET /api/v1/instances/{id}/revisions":
		revisions, err := svc.ListRevisions(ctx, i.ID)
		items := make([]object, 0, len(revisions))
		for _, rev := range revisions {
			items = append(items, object{"id": rev.ID, "number": rev.RevNum, "summary": auth.ScrubText(rev.Summary), "created_at": rev.CreatedAt, "started_ok": rev.StartSucceeded, "config": visibleConfig(rev.Config)})
		}
		return object{"revisions": items}, err
	case "POST /api/v1/instances/preview":
		var in struct {
			Config *config `json:"config"`
		}
		if err := input(r, &in); err != nil {
			return nil, err
		}
		cfg, err := in.Config.newInstance()
		if err != nil {
			return nil, err
		}
		cmd, _, err := s.Preview(ctx, cfg, true)
		return object{"command": cmd}, err
	case "POST /api/v1/instances":
		var in struct {
			Config   *config  `json:"config"`
			ModelIDs []string `json:"model_ids"`
			Summary  string   `json:"summary"`
			Ignore   bool     `json:"ignore_resource_warning"`
		}
		if err := input(r, &in); err != nil {
			return nil, err
		}
		cfg, e := in.Config.newInstance()
		if e != nil {
			return nil, e
		}
		if in.ModelIDs == nil {
			in.ModelIDs = []string{cfg.Name}
		}
		i, err = s.CreateWithReservation(ctx, cfg, in.Summary, in.ModelIDs, in.Ignore)
	case "PATCH /api/v1/instances/{id}/config":
		var in struct {
			Base        string          `json:"base_revision_id"`
			LastHealthy string          `json:"last_healthy_revision_id"`
			Config      json.RawMessage `json:"config"`
			Summary     string          `json:"summary"`
			Force       bool            `json:"overwrite_manual_edit"`
		}
		if err := input(r, &in); err != nil {
			return nil, err
		}
		if err := checkRevision(i, in.Base); err != nil {
			return nil, err
		}
		// 省略的标量沿用旧值。结构体列表必须从空切片解码，避免复用旧元素的字段。
		c := configOf(i.Config)
		c.Args, c.Env = nil, nil
		if err := decodeFields(in.Config, &c); err != nil {
			return nil, err
		}
		cfg, e := c.internal(i.Config)
		if e != nil {
			return nil, e
		}
		if !in.Force && i.NextStartBlockedReason == "" && reflect.DeepEqual(configOf(cfg), configOf(i.Config)) {
			return s.summary(ctx, i, false)
		}
		i, err = svc.SaveConfig(ctx, i.ID, cfg, instance.SaveOptions{BaseRevisionID: in.Base, Summary: in.Summary, ForceOverwrite: in.Force})
	case "PUT /api/v1/instances/{id}/display-name":
		var in struct {
			DisplayName *string `json:"display_name"`
		}
		if err := input(r, &in); err != nil {
			return nil, err
		}
		if in.DisplayName == nil {
			return nil, badBody
		}
		i, err = svc.SetDisplayName(ctx, i.ID, *in.DisplayName)
	case "PUT /api/v1/instances/{id}/model-ids":
		var in struct {
			ModelIDs     []string          `json:"model_ids"`
			BaseModelIDs []string          `json:"base_model_ids"`
			Move         map[string]string `json:"move"`
		}
		if err := input(r, &in); err != nil {
			return nil, err
		}
		if in.ModelIDs == nil {
			return nil, badBody
		}
		for name, from := range in.Move {
			owner, e := s.lookup(ctx, from)
			if e == nil {
				in.Move[name] = owner.ID
			} else if !errors.Is(e, sql.ErrNoRows) {
				return nil, e
			}
		}
		if err = s.Entry.Replace(ctx, i.ID, in.ModelIDs, in.BaseModelIDs, in.Move); err != nil {
			return nil, err
		}
		logChange(r, k, i.ID)
		s.SyncEntry(ctx)
		return object{"model_ids": in.ModelIDs}, nil
	case "POST /api/v1/instances/{id}/rollback":
		var in struct {
			Base     string `json:"base_revision_id"`
			Revision string `json:"revision_id"`
			Last     bool   `json:"last_healthy"`
			Force    bool   `json:"overwrite_manual_edit"`
		}
		if err := input(r, &in); err != nil {
			return nil, err
		}
		if err := checkRevision(i, in.Base); err != nil {
			return nil, err
		}
		if in.Last == (in.Revision != "") {
			return nil, badRequest("请指定一个 revision_id，或者只填 last_healthy 为 true")
		}
		opts := instance.SaveOptions{BaseRevisionID: in.Base, ForceOverwrite: in.Force}
		reload = in.Last
		if in.Last {
			i, err = svc.RollbackToLastHealthy(ctx, i.ID, opts)
		} else {
			i, err = svc.RollbackToRevision(ctx, i.ID, in.Revision, opts)
		}
	case "POST /api/v1/instances/{id}/change-port":
		var in struct {
			Start bool `json:"start"`
		}
		if err := input(r, &in); err != nil {
			return nil, err
		}
		i, _, err = s.ChangePort(ctx, i, in.Start)
	case "DELETE /api/v1/instances/{id}":
		base := r.URL.Query().Get("base_revision_id")
		if err := checkRevision(i, base); err != nil {
			return nil, err
		}
		err = svc.DeleteWithRevision(ctx, i.ID, base)
		if err == nil {
			s.ClearReservation(i.ID)
		}
	case "PUT /api/v1/instances/autostart-order":
		return s.autostart(r, k)
	}
	if err == nil {
		logChange(r, k, i.ID)
		s.SyncEntry(ctx)
		if reload {
			i, err = svc.Get(ctx, i.ID)
		}
	}
	if err != nil || r.Method == "DELETE" {
		return nil, err
	}
	return s.summary(ctx, i, false)
}

func (c *config) newInstance() (instance.InstanceConfig, error) {
	if c == nil || c.Name == "" || c.FrameworkVersionID == "" || c.ModelPath == "" {
		return instance.InstanceConfig{}, badRequest("请在 config 里填写服务名 name、框架版本 framework_version_id 和模型路径 model_path")
	}
	if c.ListenPort == 0 || c.ListenHost == "" {
		c.ListenHost = "127.0.0.1"
	}
	return c.internal(instance.InstanceConfig{Source: "manual"})
}

func (s *Server) autostart(r *http.Request, k *key) (any, error) {
	var in struct {
		Items []struct {
			Instance  string `json:"instance"`
			Base      string `json:"base_revision_id"`
			Autostart bool   `json:"autostart"`
			Order     int    `json:"start_order"`
		} `json:"items"`
	}
	if err := input(r, &in); err != nil {
		return nil, err
	}
	if len(in.Items) == 0 {
		return nil, badBody
	}
	ctx := r.Context()
	items := make([]instance.AutostartOrderItem, 0, len(in.Items))
	for _, item := range in.Items {
		if item.Base == "" {
			return nil, revisionRequired
		}
		i, err := s.lookup(ctx, item.Instance)
		if err != nil {
			return nil, err
		}
		if err := s.Entry.CheckIdle(i.ID); err != nil {
			return nil, err
		}
		items = append(items, instance.AutostartOrderItem{InstanceID: i.ID, BaseRevisionID: item.Base, Autostart: item.Autostart, StartOrder: item.Order})
	}
	if err := s.Instances.SetAutostartOrder(ctx, items); err != nil {
		return nil, err
	}
	s.SyncEntry(ctx)
	out := make([]object, 0, len(items))
	for _, item := range items {
		logChange(r, k, item.InstanceID)
		i, err := s.Instances.Get(ctx, item.InstanceID)
		if err != nil {
			return nil, err
		}
		row, err := s.summary(ctx, i, false)
		if err != nil {
			return nil, err
		}
		out = append(out, row)
	}
	return object{"instances": out}, nil
}

package framework

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"reflect"
	"slices"
	"strings"
	"sync"
	"time"

	"local-llm-monitor/internal/store"
)

type RefreshDiff struct {
	Changed           bool             `json:"changed"`
	Version           FrameworkVersion `json:"version"`
	AddedFlags        []string         `json:"added_flags"`
	RemovedFlags      []string         `json:"removed_flags"`
	AffectedInstances []string         `json:"affected_instances"`
}

type refreshCall struct {
	mu      sync.Mutex
	waiters int
	done    chan struct{}
	force   bool
	file    os.FileInfo
	cancel  context.CancelCauseFunc
	diff    RefreshDiff
	err     error
}

func (c *refreshCall) join(entry os.FileInfo) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.waiters == 0 {
		// 最后一个等待方已退出，不能复用正在取消的探测。
		return false
	}
	if c.file != nil && entry != nil && !os.SameFile(c.file, entry) {
		// 原程序已被替换，等旧探测退出后再读取新程序。
		c.cancel(errProbeChanged)
		return false
	}
	c.waiters++
	return true
}

func (c *refreshCall) stopWaiting(err error) (RefreshDiff, error) {
	c.mu.Lock()
	c.waiters--
	last := c.waiters == 0
	c.mu.Unlock()
	if last {
		c.cancel(err)
		// 超时仍需在返回前保存失败状态，主动取消则直接返回。
		if err == context.DeadlineExceeded {
			<-c.done
			return c.diff, err
		}
	}
	return RefreshDiff{}, err
}

func (r *Registry) RefreshIfChanged(ctx context.Context, id string) (RefreshDiff, error) {
	return r.Refresh(ctx, id, false)
}

func (r *Registry) Refresh(ctx context.Context, id string, force bool) (RefreshDiff, error) {
	changedRetries := 0
	for {
		v, err := r.Get(ctx, id)
		if err != nil {
			return RefreshDiff{}, err
		}
		r.pathsMu.RLock()
		if v.installing() {
			r.pathsMu.RUnlock()
			if changedRetries > 0 {
				return newRefreshDiff(v), errProbeChanged
			}
			return newRefreshDiff(v), errors.New("框架版本正在安装")
		}
		file := v.probeFiles()
		entry := file.root
		if v.InstallRoot != "" {
			entry, _ = os.Stat(v.BinaryPath)
		}
		r.pathsMu.RUnlock()
		// 共享探测不继承首个生产实例的取消信号和截止时间。
		probeCtx, cancel := context.WithCancelCause(context.WithoutCancel(ctx))
		pending, loaded := r.refreshing.LoadOrStore(id, &refreshCall{
			done: make(chan struct{}), force: force, file: entry, cancel: cancel, waiters: 1,
		})
		call := pending.(*refreshCall)
		joined := true
		if loaded {
			cancel(nil)
			joined = call.join(entry)
		} else {
			go func() {
				defer cancel(nil)
				call.diff, call.err = r.runRefresh(probeCtx, v, file, force)
				r.refreshing.Delete(id)
				close(call.done)
			}()
		}
		select {
		case <-ctx.Done():
			if joined {
				return call.stopWaiting(ctx.Err())
			}
			return RefreshDiff{}, ctx.Err()
		case <-call.done:
			if err := ctx.Err(); err != nil {
				return RefreshDiff{}, err
			}
			if !joined || force && !call.force {
				continue
			}
			if errors.Is(call.err, errProbeChanged) && changedRetries < 1 {
				changedRetries++
				continue
			}
			return call.diff, call.err
		}
	}
}

func (r *Registry) runRefresh(ctx context.Context, v FrameworkVersion, file probeFiles, force bool) (RefreshDiff, error) {
	digest, err := r.versionDigest(ctx, v, force)
	if err != nil {
		diff := newRefreshDiff(v)
		diff.Changed = true
		return r.handleProbeError(ctx, diff, "", err, file, nil)
	}
	if !force {
		current, err := r.currentProbe(ctx, v, digest)
		if err != nil {
			return newRefreshDiff(v), err
		}
		if current {
			r.pathsMu.RLock()
			defer r.pathsMu.RUnlock()
			if v.probeChanged(file, nil) {
				return newRefreshDiff(v), errProbeChanged
			}
			if v.DigestVersion < digestVersion {
				return r.upgradeDigest(ctx, v, digest)
			}
			return newRefreshDiff(v), nil
		}
	}
	return r.refreshWithFiles(ctx, v, digest, v.LibPaths, force, file, nil)
}

func (r *Registry) upgradeDigest(ctx context.Context, v FrameworkVersion, digest string) (RefreshDiff, error) {
	err := r.st.Write(ctx, func(tx *sql.Tx) error {
		return upgradeDigestTx(ctx, tx, v, digest)
	})
	if err == nil {
		v.BinaryDigest, v.DigestVersion = digest, digestVersion
	}
	return newRefreshDiff(v), err
}

func upgradeDigestTx(ctx context.Context, tx *sql.Tx, v FrameworkVersion, digest string) error {
	res, err := tx.ExecContext(ctx, `UPDATE framework_versions SET binary_digest=? WHERE id=? AND updated_at=? AND binary_digest=? AND probe_status='ready'`, digest, v.ID, v.UpdatedAt, v.BinaryDigest)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		return errProbeChanged
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO framework_version_meta(version_id,digest_version) VALUES(?,?) ON CONFLICT(version_id) DO UPDATE SET digest_version=excluded.digest_version`, v.ID, digestVersion)
	return err
}

func newRefreshDiff(v FrameworkVersion) RefreshDiff {
	return RefreshDiff{Version: v, AddedFlags: []string{}, RemovedFlags: []string{}, AffectedInstances: []string{}}
}

func (r *Registry) currentProbe(ctx context.Context, v FrameworkVersion, digest string) (bool, error) {
	if v.ProbeStatus != "ready" || v.DigestVersion >= digestVersion && digest != v.BinaryDigest {
		return false, nil
	}
	if v.Framework == FrameworkLlamaCpp {
		// 旧登记的来源信息可能被下载任务覆盖，即使程序没变也要补回摘要。
		_, recorded := v.Source[SourceFitParamsSHA256]
		if _, err := SiblingToolPath(v, "llama-fit-params"); recorded != (err == nil) {
			return false, nil
		}
	}
	previousCatalog, err := r.st.GetSetting(ctx, "framework_catalog_digest:"+v.ID)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return false, err
	}
	return previousCatalog == CatalogDigestFor(v.Framework), nil
}

var errProbeChanged = errors.New("框架版本在探测期间已变化，请刷新后重试")

func (r *Registry) concurrentProbe(ctx context.Context, id, digest string) (RefreshDiff, error) {
	latest, err := r.Get(ctx, id)
	if err != nil {
		return RefreshDiff{}, err
	}
	current, err := r.currentProbe(ctx, latest, digest)
	if err != nil {
		return RefreshDiff{}, err
	}
	if current {
		if actual, err := r.versionDigest(ctx, latest, false); err == nil && actual == digest {
			return newRefreshDiff(latest), nil
		}
	}
	return newRefreshDiff(latest), errProbeChanged
}

func (r *Registry) refresh(ctx context.Context, v FrameworkVersion, digest string, libPaths []string, force bool, job *DownloadJob) (RefreshDiff, error) {
	target := v
	target.LibPaths = libPaths
	r.pathsMu.RLock()
	file := target.probeFiles()
	r.pathsMu.RUnlock()
	return r.refreshWithFiles(ctx, v, digest, libPaths, force, file, job)
}

func (r *Registry) refreshWithFiles(ctx context.Context, v FrameworkVersion, digest string, libPaths []string, force bool, file probeFiles, job *DownloadJob) (RefreshDiff, error) {
	diff := newRefreshDiff(v)
	if err := validateLibraryPaths(libPaths); err != nil {
		return diff, err
	}
	libsChanged := !slices.Equal(v.LibPaths, libPaths)
	diff.Changed = force || v.DigestVersion >= digestVersion && digest != v.BinaryDigest || libsChanged
	v.LibPaths = libPaths
	catalog, err := r.CatalogFor(v.Framework)
	if err != nil {
		return diff, err
	}
	var result ProbeResult
	if a, ok := LookupAdapter(v.Framework); !ok {
		return diff, fmt.Errorf("不支持的推理框架 %q", v.Framework)
	} else if a.InstallKind == "venv" || a.InstallKind == InstallKindBundle {
		probed := v
		if a.InstallKind == InstallKindBundle {
			err = probed.probeStrata(ctx, catalog)
		} else {
			err = a.probeVenv(ctx, v.InstallRoot, &probed)
		}
		result, v.Components, v.Source = probed.ProbeResult, probed.Components, probed.Source
		v.BinaryPath, v.RealPath = probed.BinaryPath, realBinaryPath(probed.BinaryPath)
	} else {
		result, err = v.probeLlama(ctx, catalog)
	}
	if err != nil {
		diff.Version.LibPaths = libPaths
		return r.handleProbeError(ctx, diff, digest, err, file, job)
	}
	if job != nil {
		v.setSource("source_summary", job.SourceSummary)
	}
	diff.Changed = diff.Changed || v.ProbeStatus != "ready" || v.ProbeError != "" ||
		!reflect.DeepEqual(v.ProbeResult, result) || !reflect.DeepEqual(v.Source, diff.Version.Source)
	before, after := resultFlags(v.ProbeResult), resultFlags(result)
	for flag := range after {
		if !before[flag] {
			diff.AddedFlags = append(diff.AddedFlags, flag)
		}
	}
	for flag := range before {
		if !after[flag] {
			diff.RemovedFlags = append(diff.RemovedFlags, flag)
		}
	}
	slices.Sort(diff.AddedFlags)
	slices.Sort(diff.RemovedFlags)
	v.BinaryDigest, v.ProbeResult, v.DigestVersion = digest, result, digestVersion
	v.ProbeStatus, v.ProbeError, v.UpdatedAt = "ready", "", max(time.Now().UnixMilli(), v.UpdatedAt+1)
	capabilities, err := json.Marshal(v.Capabilities)
	if err != nil {
		return diff, err
	}
	unknown, err := json.Marshal(v.UnknownFlags)
	if err != nil {
		return diff, err
	}
	libs, err := json.Marshal(v.LibPaths)
	if err != nil {
		return diff, err
	}
	save := func(tx *sql.Tx) error {
		updated, err := tx.ExecContext(ctx, `UPDATE framework_versions SET version=?,binary_path=?,binary_digest=?,lib_paths_json=?,capabilities_json=?,unknown_flags_json=?,probe_status=?,probe_error=?,updated_at=? WHERE id=? AND probe_status!='removed' AND updated_at=? AND binary_digest=?`,
			v.Version, v.BinaryPath, v.BinaryDigest, string(libs), string(capabilities), string(unknown), v.ProbeStatus, v.ProbeError, v.UpdatedAt, v.ID, diff.Version.UpdatedAt, diff.Version.BinaryDigest)
		if err != nil {
			return err
		}
		count, err := updated.RowsAffected()
		if err != nil {
			return err
		}
		if count == 0 {
			return errProbeChanged
		}
		components, err := json.Marshal(v.Components)
		if err != nil {
			return err
		}
		source, err := json.Marshal(v.Source)
		if err != nil {
			return err
		}
		if _, err = tx.ExecContext(ctx, `INSERT INTO framework_version_meta(version_id,digest_version,components_json,source_json) VALUES(?,?,?,?)
   ON CONFLICT(version_id) DO UPDATE SET digest_version=excluded.digest_version,components_json=excluded.components_json,source_json=excluded.source_json`, v.ID, digestVersion, string(components), string(source)); err != nil {
			return err
		}
		if err := saveCatalogDigest(ctx, tx, v); err != nil {
			return err
		}
		oldMode, _ := diff.Version.Source["launch_mode"].(string)
		newMode, _ := v.Source["launch_mode"].(string)
		modeChanged := oldMode != "" && newMode != "" && oldMode != newMode
		diff.AffectedInstances, err = blockAffectedInstances(ctx, tx, v, catalog, after, libsChanged, modeChanged)
		if err == nil && job != nil {
			return job.complete(ctx, tx, v.ID)
		}
		return err
	}
	if actual, e := r.versionDigest(ctx, v, false); e != nil || actual != digest {
		return diff, errProbeChanged
	}
	r.pathsMu.RLock()
	defer r.pathsMu.RUnlock()
	if file.root == nil || v.probeChanged(file, job) {
		return diff, errProbeChanged
	}
	err = r.st.Write(ctx, save)
	if errors.Is(err, errProbeChanged) {
		latest, readErr := r.Get(ctx, v.ID)
		if readErr != nil {
			return diff, readErr
		}
		// 旧探测的失败只推进了时间戳，原能力和摘要没变。复用成功结果，最多重试一次。
		if latest.ProbeStatus == "failed" && latest.UpdatedAt > diff.Version.UpdatedAt && latest.BinaryDigest == diff.Version.BinaryDigest && slices.Equal(latest.LibPaths, diff.Version.LibPaths) {
			if actual, e := r.versionDigest(ctx, v, false); e == nil && actual == digest {
				diff.Changed = true
				diff.Version = latest
				v.UpdatedAt = max(time.Now().UnixMilli(), latest.UpdatedAt+1)
				err = r.st.Write(ctx, save)
			}
		}
	}
	if errors.Is(err, errProbeChanged) {
		return r.concurrentProbe(ctx, v.ID, digest)
	}
	if err != nil {
		return diff, err
	}
	diff.Version = v
	return diff, nil
}

func resultFlags(result ProbeResult) map[string]bool {
	flags := make(map[string]bool)
	for flag := range result.Capabilities {
		flags[flag] = true
	}
	for _, unknown := range result.UnknownFlags {
		flags[unknown.Flag] = true
	}
	return flags
}

const (
	libraryPrefix = "框架版本的运行库路径已变化"
	modePrefix    = "框架版本的启动方式已变化"
	strataPrefix  = "Strata 模型配置已变化"

	libraryReason     = libraryPrefix + "，重新保存配置后才能启动"
	modeReason        = modePrefix + "，重新保存配置后才能启动"
	StrataModelReason = strataPrefix + "，重新保存配置后才能启动"
)

func NextStartAction(reason string) string {
	if reason == "" {
		return ""
	}
	for part := range strings.SplitSeq(reason, "；") {
		if !strings.HasPrefix(part, libraryPrefix) && !strings.HasPrefix(part, modePrefix) && !strings.HasPrefix(part, strataPrefix) {
			return "edit"
		}
	}
	return "resave"
}

func blockAffectedInstances(ctx context.Context, tx *sql.Tx, v FrameworkVersion, catalog *ParamCatalog, supported map[string]bool, libsChanged, modeChanged bool) ([]string, error) {
	rows, err := tx.QueryContext(ctx, `SELECT id,`+store.InstanceLabel+`,COALESCE(args_json,'[]'),COALESCE(companion_paths_json,'[]'),
 COALESCE(next_start_blocked_reason,''),COALESCE(env_json,'[]'),COALESCE(api_key_file,''),COALESCE(model_path,''),COALESCE(working_dir,'')
 FROM instances WHERE framework_version_id=? AND deleted_at IS NULL ORDER BY name`, v.ID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	names := []string{}
	type change struct{ id, reason string }
	var blocked []change
	for rows.Next() {
		var instanceID, name, data, paths, previous, envJSON string
		var in LaunchInput
		if err := rows.Scan(&instanceID, &name, &data, &paths, &previous, &envJSON, &in.APIKeyFile, &in.ModelPath, &in.WorkingDir); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(envJSON), &in.Env); err != nil {
			return nil, fmt.Errorf("读取生产实例 %s 的环境变量失败", name)
		}
		if err := json.Unmarshal([]byte(data), &in.Args); err != nil {
			return nil, fmt.Errorf("读取生产实例 %s 的参数失败: %w", name, err)
		}
		if err := json.Unmarshal([]byte(paths), &in.CompanionPaths); err != nil {
			return nil, err
		}
		used := map[string]bool{}
		var incompatible []string
		for _, arg := range in.Args {
			used[arg.Flag] = true
			def := v.Capabilities[arg.Flag]
			values := arg.Values
			if values == nil {
				values = []string{arg.Value}
			}
			for _, value := range values {
				if def.ValueType == "bool" && value != "" || def.ValueType == "enum" && !slices.Contains(def.EnumValues, value) {
					incompatible = append(incompatible, arg.Flag)
					break
				}
			}
		}
		var missing []string
		for flag := range used {
			if !supported[flag] {
				missing = append(missing, flag)
			}
		}
		slices.Sort(missing)
		slices.Sort(incompatible)
		// 只替换框架探测写入的原因，不移除其他启动限制。
		const prefix = "框架升级后缺失参数 "
		const valuePrefix = "框架升级后参数取值不兼容 "
		const requiredPrefix = "框架升级后启动校验失败，"
		var reasons []string
		for part := range strings.SplitSeq(previous, "；") {
			if strings.HasPrefix(part, libraryPrefix) {
				part = libraryReason
			} else if strings.HasPrefix(part, modePrefix) {
				part = modeReason
			}
			if (part == libraryReason || part == modeReason) && slices.Contains(reasons, part) {
				continue
			}
			if part != "" && !strings.HasPrefix(part, prefix) && !strings.HasPrefix(part, valuePrefix) && !strings.HasPrefix(part, requiredPrefix) && !(strings.HasPrefix(part, "实例环境变量 ") && strings.Contains(part, " 对应新版本已移除的参数 ")) {
				reasons = append(reasons, part)
			}
		}
		removedEnv := false
		for _, e := range in.Env {
			if err := v.CheckRemovedEnv(e.Key); err != nil {
				reasons = append(reasons, err.Error())
				removedEnv = true
			}
		}
		// 只校验已保存的修订，不根据新版本是否支持 --metrics 推算旧修订的参数。
		requiredErr := ValidateRequiredLaunchCapabilities(v, catalog, in)
		if requiredErr != nil {
			reasons = append(reasons, requiredPrefix+requiredErr.Error())
		}
		if len(missing) > 0 {
			reasons = append(reasons, prefix+strings.Join(missing, "、")+"，请修改实例参数后再启动")
		}
		if len(incompatible) > 0 {
			reasons = append(reasons, valuePrefix+strings.Join(slices.Compact(incompatible), "、")+"，请修改实例参数后再启动")
		}
		if libsChanged && !slices.Contains(reasons, libraryReason) {
			reasons = append(reasons, libraryReason)
		}
		if modeChanged && !slices.Contains(reasons, modeReason) {
			reasons = append(reasons, modeReason)
		}
		if len(missing) > 0 || len(incompatible) > 0 || libsChanged || modeChanged || removedEnv || requiredErr != nil {
			names = append(names, name)
		}
		if reason := strings.Join(reasons, "；"); reason != previous {
			blocked = append(blocked, change{instanceID, reason})
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for _, instance := range blocked {
		_, err := tx.ExecContext(ctx, "UPDATE instances SET next_start_blocked_reason=?,updated_at=? WHERE id=?", instance.reason, v.UpdatedAt, instance.id)
		if err != nil {
			return nil, err
		}
	}
	return names, nil
}

func (r *Registry) handleProbeError(ctx context.Context, diff RefreshDiff, digest string, probeErr error, file probeFiles, job *DownloadJob) (RefreshDiff, error) {
	if errors.Is(probeErr, context.Canceled) && ctx.Err() != nil {
		// WithCancelCause 的 Err 始终是 Canceled，最后一个等待方超时要看 Cause。
		if cause := context.Cause(ctx); !errors.Is(cause, context.DeadlineExceeded) {
			return diff, cause
		}
		probeErr = fmt.Errorf("探测 %s 超时: %w", diff.Version.BinaryPath, context.DeadlineExceeded)
	}
	return r.recordProbeFailure(ctx, diff, digest, probeErr, file, job)
}

func (r *Registry) recordProbeFailure(ctx context.Context, diff RefreshDiff, digest string, probeErr error, file probeFiles, job *DownloadJob) (RefreshDiff, error) {
	v := &diff.Version
	// 即使原请求已超时也要记录失败，但不能把旧程序的失败记到替换后的程序上。
	saveCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if actual, _ := r.versionDigest(saveCtx, *v, false); actual != digest {
		return r.concurrentProbe(saveCtx, v.ID, digest)
	}
	r.pathsMu.RLock()
	defer r.pathsMu.RUnlock()
	if v.probeChanged(file, job) {
		return diff, errProbeChanged
	}
	previous := v.UpdatedAt
	v.ProbeStatus, v.ProbeError, v.UpdatedAt = "failed", probeErr.Error(), max(time.Now().UnixMilli(), previous+1)
	err := r.st.Write(saveCtx, func(tx *sql.Tx) error {
		result, err := tx.ExecContext(saveCtx, "UPDATE framework_versions SET probe_status=?,probe_error=?,updated_at=? WHERE id=? AND probe_status!='removed' AND updated_at=? AND binary_digest=?", v.ProbeStatus, v.ProbeError, v.UpdatedAt, v.ID, previous, v.BinaryDigest)
		if err != nil {
			return err
		}
		count, err := result.RowsAffected()
		if err == nil && count == 0 {
			return errProbeChanged
		}
		return err
	})
	if errors.Is(err, errProbeChanged) {
		return r.concurrentProbe(saveCtx, v.ID, digest)
	}
	return diff, errors.Join(probeErr, err)
}

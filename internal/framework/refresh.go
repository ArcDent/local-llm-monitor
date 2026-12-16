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
	"time"
)

type RefreshDiff struct {
	Changed           bool             `json:"changed"`
	Version           FrameworkVersion `json:"version"`
	AddedFlags        []string         `json:"added_flags"`
	RemovedFlags      []string         `json:"removed_flags"`
	AffectedInstances []string         `json:"affected_instances"`
}

type refreshCall struct {
	done   chan struct{}
	force  bool
	file   os.FileInfo
	cancel context.CancelFunc
	diff   RefreshDiff
	err    error
}

func (r *Registry) RefreshIfChanged(ctx context.Context, id string) (RefreshDiff, error) {
	return r.Refresh(ctx, id, false)
}

func (r *Registry) Refresh(ctx context.Context, id string, force bool) (out RefreshDiff, retErr error) {
	for {
		v, err := r.Get(ctx, id)
		if err != nil {
			return RefreshDiff{}, err
		}
		r.pathsMu.RLock()
		if v.installing() {
			r.pathsMu.RUnlock()
			return newRefreshDiff(v), errors.New("框架版本正在安装")
		}
		file, _ := os.Stat(v.probePath())
		entry := file
		if v.InstallRoot != "" {
			entry, _ = os.Stat(v.BinaryPath)
		}
		r.pathsMu.RUnlock()
		probeCtx, cancel := context.WithCancel(ctx)
		call := &refreshCall{done: make(chan struct{}), force: force, file: entry, cancel: cancel}
		if pending, loaded := r.refreshing.LoadOrStore(id, call); loaded {
			cancel()
			active := pending.(*refreshCall)
			// 原程序已被替换，先终止旧探测，等它退出后再读取新程序。
			replaced := active.file != nil && entry != nil && !os.SameFile(active.file, entry)
			if replaced {
				active.cancel()
			}
			select {
			case <-ctx.Done():
				return RefreshDiff{}, ctx.Err()
			case <-active.done:
				if replaced || force && !active.force || errors.Is(active.err, errProbeChanged) {
					continue
				}
				return active.diff, active.err
			}
		}
		defer func() {
			cancel()
			call.diff, call.err = out, retErr
			r.refreshing.Delete(id)
			close(call.done)
		}()
		ctx = probeCtx
		digest, err := r.versionDigest(ctx, v, force)
		if err != nil {
			diff := newRefreshDiff(v)
			diff.Changed = true
			return r.recordProbeFailure(ctx, diff, "", err, file, nil)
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
		return r.refresh(ctx, v, digest, v.LibPaths, force, nil)
	}
}

func (r *Registry) upgradeDigest(ctx context.Context, v FrameworkVersion, digest string) (RefreshDiff, error) {
	err := r.st.Write(ctx, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, `UPDATE framework_versions SET binary_digest=? WHERE id=? AND updated_at=? AND binary_digest=? AND probe_status='ready'`, digest, v.ID, v.UpdatedAt, v.BinaryDigest)
		if err != nil {
			return err
		}
		if n, err := res.RowsAffected(); err != nil || n != 1 {
			return errProbeChanged
		}
		_, err = tx.ExecContext(ctx, `INSERT INTO framework_version_meta(version_id,digest_version) VALUES(?,?) ON CONFLICT(version_id) DO UPDATE SET digest_version=excluded.digest_version`, v.ID, digestVersion)
		return err
	})
	if err == nil {
		v.BinaryDigest, v.DigestVersion = digest, digestVersion
	}
	return newRefreshDiff(v), err
}

func newRefreshDiff(v FrameworkVersion) RefreshDiff {
	return RefreshDiff{Version: v, AddedFlags: []string{}, RemovedFlags: []string{}, AffectedInstances: []string{}}
}

func (r *Registry) currentProbe(ctx context.Context, v FrameworkVersion, digest string) (bool, error) {
	if v.ProbeStatus != "ready" || v.DigestVersion >= digestVersion && digest != v.BinaryDigest {
		return false, nil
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
	diff := newRefreshDiff(v)
	libsChanged := !slices.Equal(v.LibPaths, libPaths)
	diff.Changed = force || v.DigestVersion >= digestVersion && digest != v.BinaryDigest || libsChanged
	v.LibPaths = libPaths
	file, _ := os.Stat(v.probePath())
	var result ProbeResult
	var err error
	if a, ok := LookupAdapter(v.Framework); !ok {
		return diff, fmt.Errorf("不支持的推理框架 %q", v.Framework)
	} else if a.InstallKind == "venv" {
		probed := v
		err = a.probeVenv(ctx, v.InstallRoot, &probed)
		result, v.Components = probed.ProbeResult, probed.Components
		v.BinaryPath, v.RealPath = probed.BinaryPath, realBinaryPath(probed.BinaryPath)
	} else {
		result, err = probeBinary(ctx, v.BinaryPath, libPaths, DefaultProbeTimeout, r.catalog)
	}
	if err != nil {
		return r.recordProbeFailure(ctx, diff, digest, err, file, job)
	}
	diff.Changed = diff.Changed || v.ProbeStatus != "ready" || v.ProbeError != "" || !reflect.DeepEqual(v.ProbeResult, result)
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
		if _, err = tx.ExecContext(ctx, `INSERT INTO framework_version_meta(version_id,digest_version,components_json) VALUES(?,?,?)
   ON CONFLICT(version_id) DO UPDATE SET digest_version=excluded.digest_version,components_json=excluded.components_json`, v.ID, digestVersion, string(components)); err != nil {
			return err
		}
		if err := saveCatalogDigest(ctx, tx, v); err != nil {
			return err
		}
		diff.AffectedInstances, err = blockAffectedInstances(ctx, tx, v, after, libsChanged)
		if err == nil && job != nil {
			if _, err = tx.ExecContext(ctx, `UPDATE framework_version_meta SET source_json=json_object('source_summary',?) WHERE version_id=?`, job.SourceSummary, v.ID); err != nil {
				return err
			}
			return job.complete(ctx, tx, v.ID)
		}
		return err
	}
	if actual, e := r.versionDigest(ctx, v, false); e != nil || actual != digest {
		return diff, errProbeChanged
	}
	r.pathsMu.RLock()
	defer r.pathsMu.RUnlock()
	if file == nil || v.probeChanged(file, job) {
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

func blockAffectedInstances(ctx context.Context, tx *sql.Tx, v FrameworkVersion, supported map[string]bool, libsChanged bool) ([]string, error) {
	rows, err := tx.QueryContext(ctx, `SELECT id,name,COALESCE(args_json,'[]'),COALESCE(companion_paths_json,'[]'),COALESCE(next_start_blocked_reason,''),COALESCE(env_json,'[]') FROM instances WHERE framework_version_id=? AND deleted_at IS NULL ORDER BY name`, v.ID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	names := []string{}
	type change struct{ id, reason string }
	var blocked []change
	for rows.Next() {
		var instanceID, name, data, paths, previous, envJSON string
		if err := rows.Scan(&instanceID, &name, &data, &paths, &previous, &envJSON); err != nil {
			return nil, err
		}
		var env []struct{ Key string }
		if err := json.Unmarshal([]byte(envJSON), &env); err != nil {
			return nil, fmt.Errorf("读取实例 %s 的环境变量名失败", name)
		}
		var args []struct {
			Flag  string `json:"flag"`
			Value string `json:"value"`
		}
		if err := json.Unmarshal([]byte(data), &args); err != nil {
			return nil, fmt.Errorf("读取实例 %s 的参数失败: %w", name, err)
		}
		var companions []string
		if err := json.Unmarshal([]byte(paths), &companions); err != nil {
			return nil, err
		}
		used := map[string]bool{}
		var incompatible []string
		for _, arg := range args {
			used[arg.Flag] = true
			def := v.Capabilities[arg.Flag]
			if def.ValueType == "bool" && arg.Value != "" || def.ValueType == "enum" && !slices.Contains(def.EnumValues, arg.Value) {
				incompatible = append(incompatible, arg.Flag)
			}
		}
		if len(companions) > 0 {
			used["--mmproj"] = true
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
		const libraryReason = "框架版本的运行库路径已变化，请在实例详情页重新保存配置以更新服务定义"
		var reasons []string
		for part := range strings.SplitSeq(previous, "；") {
			if part != "" && !strings.HasPrefix(part, prefix) && !strings.HasPrefix(part, valuePrefix) && !(strings.HasPrefix(part, "实例环境变量 ") && strings.Contains(part, " 对应新版本已移除的参数 ")) {
				reasons = append(reasons, part)
			}
		}
		removedEnv := false
		for _, e := range env {
			if err := v.CheckRemovedEnv(e.Key); err != nil {
				reasons = append(reasons, err.Error())
				removedEnv = true
			}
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
		if len(missing) > 0 || len(incompatible) > 0 || libsChanged || removedEnv {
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

func (r *Registry) recordProbeFailure(ctx context.Context, diff RefreshDiff, digest string, probeErr error, file os.FileInfo, job *DownloadJob) (RefreshDiff, error) {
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

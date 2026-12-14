package framework

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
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

func (r *Registry) RefreshIfChanged(ctx context.Context, id string) (RefreshDiff, error) {
	v, err := r.Get(ctx, id)
	if err != nil {
		return RefreshDiff{}, err
	}
	diff := RefreshDiff{Version: v, AddedFlags: []string{}, RemovedFlags: []string{}, AffectedInstances: []string{}}
	digest, err := ComputeBinaryDigest(v.BinaryPath)
	if err != nil {
		diff.Changed = true
		return r.recordProbeFailure(ctx, diff, err)
	}
	if digest == v.BinaryDigest && v.ProbeStatus == "ready" {
		return diff, nil
	}
	diff.Changed = digest != v.BinaryDigest
	result, err := probeBinary(ctx, v.BinaryPath, v.LibPaths, DefaultProbeTimeout, r.catalog)
	if err != nil {
		return r.recordProbeFailure(ctx, diff, err)
	}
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
	sort.Strings(diff.AddedFlags)
	sort.Strings(diff.RemovedFlags)
	v.BinaryDigest, v.ProbeResult = digest, result
	v.ProbeStatus, v.ProbeError, v.UpdatedAt = "ready", "", max(time.Now().UnixMilli(), v.UpdatedAt+1)
	capabilities, err := json.Marshal(v.Capabilities)
	if err != nil {
		return diff, err
	}
	unknown, err := json.Marshal(v.UnknownFlags)
	if err != nil {
		return diff, err
	}
	err = r.st.Write(ctx, func(tx *sql.Tx) error {
		updated, err := tx.ExecContext(ctx, `UPDATE framework_versions SET version=?,binary_digest=?,capabilities_json=?,unknown_flags_json=?,probe_status=?,probe_error=?,updated_at=? WHERE id=? AND probe_status!='removed' AND updated_at=? AND binary_digest=?`,
			v.Version, v.BinaryDigest, string(capabilities), string(unknown), v.ProbeStatus, v.ProbeError, v.UpdatedAt, v.ID, diff.Version.UpdatedAt, diff.Version.BinaryDigest)
		if err != nil {
			return err
		}
		count, err := updated.RowsAffected()
		if err != nil {
			return err
		}
		if count == 0 {
			return sql.ErrNoRows
		}
		diff.AffectedInstances, err = blockAffectedInstances(ctx, tx, id, after, v.UpdatedAt)
		return err
	})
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

func blockAffectedInstances(ctx context.Context, tx *sql.Tx, id string, supported map[string]bool, now int64) ([]string, error) {
	rows, err := tx.QueryContext(ctx, `SELECT id,name,COALESCE(args_json,'[]'),COALESCE(companion_paths_json,'[]'),COALESCE(next_start_blocked_reason,'') FROM instances WHERE framework_version_id=? AND deleted_at IS NULL ORDER BY name`, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	names := []string{}
	type change struct{ id, reason string }
	var blocked []change
	for rows.Next() {
		var instanceID, name, data, paths, previous string
		if err := rows.Scan(&instanceID, &name, &data, &paths, &previous); err != nil {
			return nil, err
		}
		var args []struct {
			Flag string `json:"flag"`
		}
		if err := json.Unmarshal([]byte(data), &args); err != nil {
			return nil, fmt.Errorf("读取实例 %s 的参数失败: %w", name, err)
		}
		var companions []string
		if err := json.Unmarshal([]byte(paths), &companions); err != nil {
			return nil, err
		}
		used := map[string]bool{}
		for _, arg := range args {
			used[arg.Flag] = true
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
		sort.Strings(missing)
		// 只替换框架探测写入的原因，不移除其他启动限制。
		const prefix = "框架升级后缺失参数 "
		var reasons []string
		for part := range strings.SplitSeq(previous, "；") {
			if part != "" && !strings.HasPrefix(part, prefix) {
				reasons = append(reasons, part)
			}
		}
		if len(missing) > 0 {
			reasons = append(reasons, prefix+strings.Join(missing, "、")+"，请修改实例参数后再启动")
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
		_, err := tx.ExecContext(ctx, "UPDATE instances SET next_start_blocked_reason=?,updated_at=? WHERE id=?", instance.reason, now, instance.id)
		if err != nil {
			return nil, err
		}
	}
	return names, nil
}

func (r *Registry) recordProbeFailure(ctx context.Context, diff RefreshDiff, probeErr error) (RefreshDiff, error) {
	v := &diff.Version
	previous := v.UpdatedAt
	v.ProbeStatus, v.ProbeError, v.UpdatedAt = "failed", probeErr.Error(), max(time.Now().UnixMilli(), previous+1)
	// Persist the failed state even when the caller's deadline ended the probe.
	saveCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	err := r.st.Write(saveCtx, func(tx *sql.Tx) error {
		result, err := tx.ExecContext(saveCtx, "UPDATE framework_versions SET probe_status=?,probe_error=?,updated_at=? WHERE id=? AND probe_status!='removed' AND updated_at=? AND binary_digest=?", v.ProbeStatus, v.ProbeError, v.UpdatedAt, v.ID, previous, v.BinaryDigest)
		if err != nil {
			return err
		}
		count, err := result.RowsAffected()
		if err == nil && count == 0 {
			return sql.ErrNoRows
		}
		return err
	})
	return diff, errors.Join(probeErr, err)
}

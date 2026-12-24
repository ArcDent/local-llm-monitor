package framework

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"local-llm-monitor/internal/auth"
)

const jobsKey = "framework_download_jobs"

func (j DownloadJob) terminal() bool {
	switch j.State {
	case "done", "completed", "failed", "cancelled":
		return true
	}
	return false
}

func (d *Downloader) persist(ctx context.Context, j DownloadJob) error {
	return d.Dirs.Store.Write(ctx, func(tx *sql.Tx) error {
		if err := j.save(ctx, tx); err != nil {
			return err
		}
		if j.State == "queued" || j.terminal() {
			return trimJobs(ctx, tx)
		}
		return nil
	})
}

func trimJobs(ctx context.Context, tx *sql.Tx) error {
	_, err := tx.ExecContext(ctx, `DELETE FROM framework_download_jobs
 WHERE cleanup_pending=0 AND state IN ('done','completed','failed','cancelled')
 AND rowid NOT IN (SELECT rowid FROM framework_download_jobs ORDER BY created_at DESC,rowid DESC LIMIT 20)`)
	return err
}

func (d *Downloader) trimHistory() {
	if len(d.tasks) > 20 {
		d.tasks = append(d.tasks[:20], slices.DeleteFunc(d.tasks[20:], func(t *downloadTask) bool { return t.terminal() && !t.CleanupPending && t.cancel == nil })...)
	}
}

func (d *Downloader) migrateJobs(ctx context.Context) error {
	return d.Dirs.Store.Write(ctx, func(tx *sql.Tx) error {
		var raw string
		err := tx.QueryRowContext(ctx, `SELECT value FROM settings WHERE key=?`, jobsKey).Scan(&raw)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		var jobs []DownloadJob
		if err = json.Unmarshal([]byte(raw), &jobs); err != nil {
			return err
		}
		for _, j := range slices.Backward(jobs) {
			j.Framework = FrameworkLlamaCpp
			j.SourceSummary = "github"
			j.StageMarker = j.marker()
			if err := j.save(ctx, tx); err != nil {
				return err
			}
		}
		_, err = tx.ExecContext(ctx, `DELETE FROM settings WHERE key=?`, jobsKey)
		return err
	})
}

func (d *Downloader) loadJobs(ctx context.Context) ([]*downloadTask, error) {
	rows, err := d.Dirs.Store.DB().QueryContext(ctx, `SELECT id,framework,tag,asset_id,state,stage_detail,
 target_dir,repair_version_id,stage_marker,cleanup_pending,source_summary,error,created_at,updated_at,COALESCE(finished_at,0),payload_json
 FROM framework_download_jobs ORDER BY created_at DESC,rowid DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var jobs []*downloadTask
	for rows.Next() {
		var j, extra DownloadJob
		var raw string
		if err := rows.Scan(&j.ID, &j.Framework, &j.Tag, &j.AssetID, &j.State, &j.StageDetail,
			&j.TargetDir, &j.RepairVersionID, &j.StageMarker, &j.CleanupPending, &j.SourceSummary, &j.Error,
			&j.CreatedAt, &j.UpdatedAt, &j.FinishedAt, &raw); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(raw), &extra); err != nil {
			return nil, err
		}
		j.AssetName, j.CompanionAssetName = extra.AssetName, extra.CompanionAssetName
		j.DownloadedBytes, j.TotalBytes = extra.DownloadedBytes, extra.TotalBytes
		j.MainSHA256OK, j.CompanionSHA256OK = extra.MainSHA256OK, extra.CompanionSHA256OK
		j.FrameworkVersionID = extra.FrameworkVersionID
		jobs = append(jobs, &downloadTask{DownloadJob: j})
	}
	return jobs, rows.Err()
}

func (d *Downloader) RecoverOnStart(ctx context.Context) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if err := d.migrateJobs(ctx); err != nil {
		return err
	}
	tasks, err := d.loadJobs(ctx)
	if err != nil {
		return err
	}
	for _, t := range tasks {
		j := &t.DownloadJob
		if j.terminal() && !j.CleanupPending {
			continue
		}
		retryReady := false
		if j.State == "failed" && j.CleanupPending && j.StageMarker == j.marker() {
			_, markerErr := os.Lstat(filepath.Join(j.TargetDir, j.StageMarker))
			retryReady = markerErr == nil
		}
		if j.State == "registering" || retryReady {
			ready, checkErr := d.recoverReady(ctx, j)
			if !ready && checkErr != nil {
				return checkErr
			}
			if checkErr != nil {
				j.StageDetail = "需人工核对：" + auth.ScrubText(checkErr.Error())
				j.Error = "服务重启，下载已中断"
				j.State = "failed"
				j.UpdatedAt = time.Now().UnixMilli()
				j.FinishedAt = j.UpdatedAt
			} else if !ready && j.State == "registering" && j.Framework == FrameworkLlamaCpp {
				repair := *j
				if d.recoverRepair(ctx, &repair) == nil {
					*j = repair
				} else {
					j.RepairVersionID = repair.RepairVersionID
				}
			}
		}
		if !j.terminal() {
			j.State, j.StageDetail, j.Error = "failed", "下载已中断", "服务重启，下载已中断"
			j.FinishedAt = time.Now().UnixMilli()
			j.UpdatedAt = j.FinishedAt
		}
		if j.State == "done" || j.State == "completed" {
			err = d.removeMarker(*j)
		} else {
			err = d.cleanup(ctx, *j)
		}
		j.CleanupPending = err != nil
		if err == nil && j.State != "done" && j.State != "completed" {
			// 目录仍被其他登记引用时，清理会保留目录和任务标记。
			_, markerErr := os.Lstat(filepath.Join(j.TargetDir, j.marker()))
			j.CleanupPending = !os.IsNotExist(markerErr)
		}
		if err != nil {
			var dbErr cleanupStoreError
			if errors.As(err, &dbErr) {
				return dbErr.error
			}
			if j.Error == "服务重启，下载已中断" {
				j.Error += auth.ScrubText(fmt.Sprintf("，请人工检查并清理 %s 和 %s：%v", j.TargetDir, filepath.Join(filepath.Dir(j.TargetDir), j.staging()), err))
			}
			slog.Warn("下载任务恢复时未能清理目录", "job", j.ID)
		}
		if err = d.persist(ctx, *j); err != nil {
			return err
		}
	}
	if err = d.Dirs.Store.Write(ctx, func(tx *sql.Tx) error { return trimJobs(ctx, tx) }); err != nil {
		return err
	}
	d.tasks = tasks
	d.trimHistory()
	return nil
}

func (d *Downloader) removeMarker(j DownloadJob) error {
	if err := d.validateJobDir(j); err != nil {
		return err
	}
	base := filepath.Dir(j.TargetDir)
	root, err := os.OpenRoot(base)
	if err == nil {
		defer root.Close()
		err = root.Remove(filepath.Join(filepath.Base(j.TargetDir), j.marker()))
	}
	if os.IsNotExist(err) {
		return nil
	}
	return err
}

func (j DownloadJob) save(ctx context.Context, tx *sql.Tx) error {
	payload, err := json.Marshal(j)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO framework_download_jobs(
 id,framework,tag,asset_id,state,stage_detail,target_dir,repair_version_id,stage_marker,cleanup_pending,
 source_summary,error,payload_json,created_at,updated_at,finished_at)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULLIF(?,0)) ON CONFLICT(id) DO UPDATE SET
 state=excluded.state,stage_detail=excluded.stage_detail,repair_version_id=excluded.repair_version_id,
 stage_marker=excluded.stage_marker,cleanup_pending=excluded.cleanup_pending,error=excluded.error,
 payload_json=excluded.payload_json,updated_at=excluded.updated_at,finished_at=excluded.finished_at`,
		j.ID, j.Framework, j.Tag, j.AssetID, j.State, j.StageDetail, j.TargetDir, j.RepairVersionID, j.StageMarker, j.CleanupPending,
		j.SourceSummary, j.Error, string(payload), j.CreatedAt, j.UpdatedAt, j.FinishedAt)
	return err
}

func (j *DownloadJob) complete(ctx context.Context, tx *sql.Tx, id string) error {
	j.FrameworkVersionID = id
	j.State, j.StageDetail, j.Error = "completed", "已登记框架版本", ""
	if j.Framework == FrameworkLlamaCpp {
		j.State = "done"
	}
	j.FinishedAt = time.Now().UnixMilli()
	j.UpdatedAt = j.FinishedAt
	// 提交和撤下归属标记之间也可能宕机。
	j.CleanupPending = true
	return j.save(ctx, tx)
}

func (d *Downloader) recoverRepair(ctx context.Context, j *DownloadJob) error {
	if err := d.validateJobDir(*j); err != nil {
		return err
	}
	if j.StageMarker != j.marker() {
		return errors.New("修复任务归属标记无效")
	}
	info, err := os.Lstat(j.TargetDir)
	if err != nil || !info.IsDir() {
		return errors.New("修复目标目录无效")
	}
	root, err := os.OpenRoot(j.TargetDir)
	if err != nil {
		return err
	}
	defer root.Close()
	marker, err := root.Lstat(j.StageMarker)
	if err != nil || !marker.Mode().IsRegular() || marker.Size() != 0 {
		return errors.New("修复任务归属标记无效")
	}
	v, err := d.targetVersion(ctx, j.TargetDir)
	if err != nil {
		return err
	}
	if v.ID == "" || v.Framework != FrameworkLlamaCpp || v.ProbeStatus != "failed" {
		return errors.New("原登记已改变")
	}
	// 旧 settings 数组没有修复版本编号，只能在归属标记和唯一失效登记都匹配时补回。
	if j.RepairVersionID == "" {
		j.RepairVersionID = v.ID
	}
	if !j.MainSHA256OK || j.CompanionAssetName != "" && !j.CompanionSHA256OK {
		return errors.New("安装包未完成校验")
	}
	binary, libs, err := installationPaths(root, j.TargetDir)
	if err != nil {
		return err
	}
	if v.ID != j.RepairVersionID || v.BinaryPath != binary {
		return errors.New("原登记已改变")
	}
	return d.repair(ctx, j, v, libs)
}

// 返回 true 表示已有就绪登记，不能再按中断安装删除目录。
func (d *Downloader) recoverReady(ctx context.Context, j *DownloadJob) (bool, error) {
	versions, err := d.Registry.registeredPaths(ctx)
	if err != nil {
		return false, err
	}
	var id string
	refs := 0
	for _, v := range versions {
		match, err := registeredUnder(j.TargetDir, v)
		if err != nil {
			return true, err
		}
		if match {
			refs++
			if v.ProbeStatus == "ready" {
				id = v.ID
			}
		}
	}
	if id == "" {
		return false, nil
	}
	if refs != 1 || j.RepairVersionID != "" && j.RepairVersionID != id || j.FrameworkVersionID != "" && j.FrameworkVersionID != id {
		return true, errors.New("框架目录的登记不唯一或版本编号不符")
	}
	if err := d.validateJobDir(*j); err != nil {
		return true, err
	}
	info, err := os.Lstat(j.TargetDir)
	if err != nil || !info.IsDir() {
		return true, errors.New("框架目录已被替换")
	}
	root, err := os.OpenRoot(j.TargetDir)
	if err != nil {
		return true, err
	}
	defer root.Close()
	marker, err := root.Lstat(j.StageMarker)
	if j.StageMarker != j.marker() || err != nil || !marker.Mode().IsRegular() || marker.Size() != 0 {
		return true, errors.New("本任务的安装标记无效")
	}
	entries, err := os.ReadDir(j.TargetDir)
	if err != nil {
		return true, err
	}
	for _, e := range entries {
		if e.Name() != j.StageMarker && (strings.HasPrefix(e.Name(), ".install-") || strings.HasPrefix(e.Name(), ".llmmon-installing-")) {
			return true, errors.New("目录内还有其他任务的安装标记")
		}
	}
	v, err := d.Registry.Get(ctx, id)
	if err != nil {
		return true, err
	}
	a, ok := LookupAdapter(j.Framework)
	if !ok || v.Framework != j.Framework || v.ProbeStatus != "ready" || v.InstallKind != a.InstallKind {
		return true, errors.New("框架版本的登记与安装任务不符")
	}
	if a.InstallKind == InstallKindBundle {
		engine, _, err := NewStrataPaths(j.TargetDir).strataLayout()
		if err != nil || v.InstallRoot != j.TargetDir || v.BinaryPath != engine.binary || v.Source["release"] != j.Tag {
			return true, errors.New("登记的 Strata 目录或主引擎与安装内容不符")
		}
	} else if a.InstallKind == "venv" {
		info, err := root.Lstat("venv")
		if err != nil || !info.IsDir() || v.InstallRoot != filepath.Join(j.TargetDir, "venv") || v.DigestVersion < 2 || v.DigestVersion > digestVersion {
			return true, errors.New("登记的虚拟环境与安装内容不符")
		}
		binary, err := a.venvBinary(v.InstallRoot)
		if err != nil || v.BinaryPath != binary {
			return true, errors.New("登记的虚拟环境入口与安装内容不符")
		}
	} else {
		binary, libs, err := installationPaths(root, j.TargetDir)
		if err != nil {
			return true, err
		}
		if len(v.LibPaths) == 0 && len(libs) == 1 && libs[0] == filepath.Dir(binary) {
			libs = nil
		}
		if v.BinaryPath != binary || !slices.Equal(v.LibPaths, libs) {
			return true, errors.New("登记的程序或运行库路径与安装内容不符")
		}
	}
	if v.DigestVersion < 2 {
		legacy, err := legacyBinaryDigest(v.BinaryPath)
		if err != nil {
			return true, err
		}
		if legacy != v.BinaryDigest {
			return true, errors.New("安装指纹与旧版登记不符")
		}
	}
	digest, err := d.Registry.versionDigest(ctx, v, true)
	if err != nil {
		return true, err
	}
	// 第 2 版只有 KTransformers 的指纹与第 3 版不同，恢复任务仍须按登记时的算法核对。
	registered := digest
	if v.DigestVersion == 2 && v.Framework == FrameworkKTransformers {
		registered, _, err = versionDigests(v, DigestOptions{ForceDeep: true}, 2)
		if err != nil {
			return true, err
		}
	}
	if v.DigestVersion >= 2 && registered != v.BinaryDigest {
		return true, errors.New("安装指纹与已登记框架版本不符")
	}
	if err := d.Dirs.Store.Write(ctx, func(tx *sql.Tx) error {
		if v.DigestVersion < digestVersion {
			if err := upgradeDigestTx(ctx, tx, v, digest); err != nil {
				return err
			}
		}
		return j.complete(ctx, tx, id)
	}); err != nil {
		return false, err
	}
	return true, nil
}

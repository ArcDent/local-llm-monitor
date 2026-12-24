package framework

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"time"
)

func (d *Downloader) strataShape(ctx context.Context, v FrameworkVersion, shape string) (AssetFile, bool, error) {
	var a AssetFile
	if shape == "" {
		return a, true, nil
	}
	id := strataComponentID(shape)
	if id == "" || v.Framework != FrameworkStrata || v.InstallRoot == "" {
		return a, false, errors.New("请指定 Strata 框架版本和支持的模型系列")
	}
	target := d.strataTarget()
	if e := target.installedEngine(v.StrataPaths().ShapeEngineDir(shape), id); e.binary != "" {
		return a, true, nil
	}
	tag, _ := v.Source["release"].(string)
	if !strataTag.MatchString(tag) {
		return a, false, errors.New("无法确定 Strata 的 Release，请将版本目录命名为 strata-<Release 号>-<标识> 后重新登记")
	}
	if target.reason != "" {
		return a, false, errors.New(target.reason)
	}
	f, err := d.strataFeed(ctx, tag, "")
	if err != nil {
		return a, false, err
	}
	a, _, err = d.strataAsset(f, target, id)
	return a, false, err
}

// StrataEnginePackage 返回还需下载的字节数。已装好时不访问网络。
func (d *Downloader) StrataEnginePackage(ctx context.Context, v FrameworkVersion, shape string) (size int64, ready bool, err error) {
	a, ready, err := d.strataShape(ctx, v, shape)
	return a.Size, ready, err
}

type strataInstall struct {
	shape string
	done  chan struct{}
	err   error
}

// EnsureStrataEngine 确保框架版本里有模型需要的独立引擎包，没有就从官方 Release 下载并核对摘要。
// shape 为空表示主引擎包，安装框架版本时已经带上，直接返回。
func (d *Downloader) EnsureStrataEngine(ctx context.Context, v FrameworkVersion, shape string, progress func(done, total int64)) error {
	if shape == "" {
		return nil
	}
	// 同一版本的组件和未收录参数一起写回，不能让两个系列用旧快照互相覆盖。
	call := &strataInstall{shape: shape, done: make(chan struct{})}
	for {
		d.Registry.pathsMu.RLock()
		pending, loaded := d.Registry.strataInstalls.LoadOrStore(v.ID, call)
		d.Registry.pathsMu.RUnlock()
		if !loaded {
			break
		}
		other := pending.(*strataInstall)
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-other.done:
			if other.shape == shape {
				return other.err
			}
		}
	}
	defer close(call.done)
	defer d.Registry.strataInstalls.Delete(v.ID)
	call.err = d.installShape(ctx, v.ID, shape, progress)
	return call.err
}

func (d *Downloader) installShape(ctx context.Context, versionID, shape string, progress func(done, total int64)) error {
	r := d.Registry
	v, err := r.Get(ctx, versionID)
	if err != nil {
		return err
	}
	a, ready, err := d.strataShape(ctx, v, shape)
	if err != nil || ready {
		return err
	}
	root, err := os.OpenRoot(v.InstallRoot)
	if err != nil {
		return err
	}
	defer root.Close()
	tmp := ".staging-" + rand.Text()
	if err = root.Mkdir(tmp, 0700); err != nil {
		return err
	}
	defer root.RemoveAll(tmp)
	stage, err := root.OpenRoot(tmp)
	if err != nil {
		return err
	}
	defer stage.Close()
	j := DownloadJob{TotalBytes: a.Size}
	name := archiveStem(a.Name)
	if err = d.download(ctx, &j, a, stage, name+".archive", func(_, _ string) error {
		if progress != nil {
			progress(j.DownloadedBytes, j.TotalBytes)
		}
		return ctx.Err()
	}); err != nil {
		return err
	}
	budget := d.extractBudget()
	if err = budget.extract(ctx, stage, name, a.Name); err != nil {
		return err
	}
	e, err := readStrataEngine(filepath.Join(v.InstallRoot, tmp, name), strataComponentID(shape))
	if err != nil {
		return err
	}
	catalog, err := r.CatalogFor(FrameworkStrata)
	if err != nil {
		return err
	}
	if err = v.probeStrataEngine(ctx, catalog, e); err != nil {
		return err
	}
	target := filepath.Join("components/shapes", shape, "engine", name)
	if err = root.MkdirAll(filepath.Dir(target), 0755); err != nil {
		return err
	}
	unknown, _ := json.Marshal(v.UnknownFlags)
	components, _ := json.Marshal(v.Components)
	published := false
	err = r.st.Write(ctx, func(tx *sql.Tx) error {
		result, err := tx.ExecContext(ctx, `UPDATE framework_versions SET unknown_flags_json=?,updated_at=?
 WHERE id=? AND updated_at=? AND probe_status='ready'`, string(unknown), max(v.UpdatedAt+1, time.Now().UnixMilli()), v.ID, v.UpdatedAt)
		if err != nil {
			return err
		}
		if n, _ := result.RowsAffected(); n != 1 {
			return errProbeChanged
		}
		_, err = tx.ExecContext(ctx, `UPDATE framework_version_meta SET components_json=? WHERE version_id=?`, string(components), v.ID)
		if err != nil {
			return err
		}
		err = root.Rename(filepath.Join(tmp, name), target)
		published = err == nil
		return err
	})
	if err != nil && published {
		return errors.Join(err, root.RemoveAll(target))
	}
	return err
}

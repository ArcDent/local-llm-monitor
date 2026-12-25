package framework

import (
	"cmp"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"local-llm-monitor/internal/store"
)

type FrameworkVersion struct {
	ID            string            `json:"id"`
	Framework     string            `json:"framework"`
	BinaryPath    string            `json:"binary_path"`
	RealPath      string            `json:"real_path,omitempty"`
	LibPaths      []string          `json:"lib_paths"`
	BinaryDigest  string            `json:"binary_digest"`
	InstallKind   string            `json:"install_kind,omitempty"`
	InstallRoot   string            `json:"install_root,omitempty"`
	DigestVersion int               `json:"digest_version,omitempty"`
	Components    map[string]string `json:"components,omitempty"`
	Source        map[string]any    `json:"source,omitempty"`
	ProbeResult
	ProbeStatus string `json:"probe_status"`
	ProbeError  string `json:"probe_error"`
	CreatedAt   int64  `json:"created_at"`
	UpdatedAt   int64  `json:"updated_at"`
}

type RegisterRequest struct {
	Framework   string         `json:"framework"`
	BinaryPath  string         `json:"binary_path"`
	InstallRoot string         `json:"install_root"`
	LibPaths    []string       `json:"lib_paths"`
	Source      map[string]any `json:"-"`
}

// 登记请求和刷新前的快照可能仍引用原来的 Source。
func (v *FrameworkVersion) setSource(key, value string) {
	v.Source = maps.Clone(v.Source)
	if v.Source == nil {
		v.Source = map[string]any{}
	}
	v.Source[key] = value
}

type Registry struct {
	st             *store.Store
	catalog        *ParamCatalog
	catalogMu      sync.Mutex
	catalogs       map[string]*ParamCatalog
	pathsMu        sync.RWMutex // 安装和清理期间，手工登记与刷新不能读取半成品。
	refreshing     sync.Map
	strataInstalls sync.Map
	strataJobs     map[string]map[string]string
}

func NewRegistry(st *store.Store, catalog *ParamCatalog) *Registry {
	return &Registry{st: st, catalog: catalog}
}

const versionColumns = `id, framework, version, binary_path, lib_paths_json, binary_digest,
 capabilities_json, unknown_flags_json, probe_status, probe_error, created_at, updated_at`

const selectVersion = `SELECT ` + versionColumns + `,
 COALESCE(m.install_kind,'binary'), COALESCE(m.install_root,''), COALESCE(m.digest_version,1),
 COALESCE(m.components_json,'null'), COALESCE(m.source_json,'null'),
 COALESCE((SELECT value FROM settings WHERE key='framework_removed_env:'||fv.id),'null')
 FROM framework_versions fv LEFT JOIN framework_version_meta m ON m.version_id = fv.id
 WHERE fv.probe_status!='removed'`

func realBinaryPath(path string) string {
	if real, err := filepath.EvalSymlinks(path); err == nil {
		return real
	}
	return filepath.Clean(path)
}

func (r *Registry) scanVersion(row interface{ Scan(...any) error }) (FrameworkVersion, error) {
	var v FrameworkVersion
	var libs, capabilities, unknown, components, source, removed string
	err := row.Scan(&v.ID, &v.Framework, &v.Version, &v.BinaryPath, &libs, &v.BinaryDigest,
		&capabilities, &unknown, &v.ProbeStatus, &v.ProbeError, &v.CreatedAt, &v.UpdatedAt,
		&v.InstallKind, &v.InstallRoot, &v.DigestVersion, &components, &source, &removed)
	if err != nil {
		return v, err
	}
	v.RealPath = realBinaryPath(v.BinaryPath)
	for _, field := range []struct {
		data   string
		target any
	}{{libs, &v.LibPaths}, {capabilities, &v.Capabilities}, {unknown, &v.UnknownFlags},
		{components, &v.Components}, {source, &v.Source}, {removed, &v.RemovedEnvVars}} {
		if err := json.Unmarshal([]byte(field.data), field.target); err != nil {
			return v, err
		}
	}
	v.LibPaths = splitLibraryPaths(v.LibPaths)
	v.countKnown()
	catalog, err := r.CatalogFor(v.Framework)
	if err != nil {
		return v, err
	}
	for flag, def := range v.Capabilities {
		if current, ok := catalog.Lookup(flag); ok {
			def.Common = def.Common || current.Common
			def.Protected = def.Protected || current.Protected
			if def.Description == "" {
				def.Description = current.Description
			}
			v.Capabilities[flag] = def
		}
	}
	for i, f := range v.UnknownFlags {
		if f.Description == legacyDescription {
			v.UnknownFlags[i].Description = ""
			if def, ok := catalog.Lookup(f.Flag); ok && def.Canonical != "--log-colors" && def.Canonical != "--flash-attn" {
				v.UnknownFlags[i].Description = def.Description
			}
		}
	}
	return v, nil
}

func (r *Registry) Register(ctx context.Context, binaryPath string, libPaths []string) (FrameworkVersion, error) {
	return r.RegisterVersion(ctx, RegisterRequest{BinaryPath: binaryPath, LibPaths: libPaths})
}

// 虚拟环境的入口脚本可以消失并回退到 Python，目录本身不能被替换。
func (v FrameworkVersion) probePath() string {
	return cmp.Or(v.InstallRoot, v.BinaryPath)
}

func (v FrameworkVersion) installing() bool {
	if v.InstallRoot != "" {
		return installing(v.InstallRoot)
	}
	return installing(filepath.Dir(realBinaryPath(v.BinaryPath)))
}

type probeFiles struct {
	root os.FileInfo
	libs []os.FileInfo
}

func (v FrameworkVersion) probeFiles() probeFiles {
	var files probeFiles
	files.root, _ = os.Stat(v.probePath())
	exe := realBinaryPath(v.BinaryPath)
	for _, entry := range splitLibraryPaths(v.LibPaths) {
		_, dir, _ := resolveLibraryPath(entry, exe)
		info, _ := os.Stat(dir)
		files.libs = append(files.libs, info)
	}
	return files
}

func sameFile(a, b os.FileInfo) bool {
	if a == nil || b == nil {
		return a == b
	}
	return os.SameFile(a, b)
}

// 调用方持有 pathsMu 读锁，复核后再提交登记。
func (v FrameworkVersion) probeChanged(before probeFiles, job *DownloadJob) bool {
	if job == nil {
		if v.installing() {
			return true
		}
	} else if _, err := os.Lstat(filepath.Join(job.TargetDir, job.marker())); err != nil {
		return true
	}
	after := v.probeFiles()
	return !sameFile(before.root, after.root) || !slices.EqualFunc(before.libs, after.libs, sameFile)
}

func (r *Registry) RegisterVersion(ctx context.Context, req RegisterRequest) (FrameworkVersion, error) {
	return r.registerVersion(ctx, req, nil)
}

func (r *Registry) registerVersion(ctx context.Context, req RegisterRequest, job *DownloadJob) (FrameworkVersion, error) {
	if err := validateLibraryPaths(req.LibPaths); err != nil {
		return FrameworkVersion{}, err
	}
	if req.Framework == "" {
		req.Framework = FrameworkLlamaCpp
	}
	a, ok := LookupAdapter(req.Framework)
	if !ok {
		return FrameworkVersion{}, fmt.Errorf("不支持的推理框架 %q", req.Framework)
	}
	v := FrameworkVersion{Framework: a.ID, InstallKind: a.InstallKind, DigestVersion: digestVersion, Source: req.Source, LibPaths: req.LibPaths}
	var err error
	query := selectVersion + " AND fv.framework=? AND fv.binary_path=?"
	if a.InstallKind == "venv" || a.InstallKind == InstallKindBundle {
		if req.InstallRoot == "" || req.BinaryPath != "" || req.LibPaths != nil {
			if a.InstallKind == InstallKindBundle {
				return FrameworkVersion{}, errors.New("登记 Strata 只需填写含 control 和 components 的框架版本目录 install_root，不接受 binary_path 或 lib_paths")
			}
			return FrameworkVersion{}, fmt.Errorf("登记 %s 只需填写虚拟环境根目录 install_root，不接受 binary_path 或 lib_paths", a.Name)
		}
		query = selectVersion + " AND fv.framework=? AND m.install_root=?"
		v.InstallRoot, err = filepath.EvalSymlinks(req.InstallRoot)
		if err != nil {
			return FrameworkVersion{}, err
		}
		v.InstallRoot, err = filepath.Abs(v.InstallRoot)
		if err != nil {
			return FrameworkVersion{}, err
		}
	} else {
		if req.BinaryPath == "" || req.InstallRoot != "" {
			return FrameworkVersion{}, errors.New("登记 llama.cpp 需要填写 binary_path，不接受 install_root")
		}
		v.BinaryPath, err = filepath.Abs(req.BinaryPath)
		if err != nil {
			return FrameworkVersion{}, err
		}
	}
	r.pathsMu.RLock()
	if job == nil && v.installing() {
		r.pathsMu.RUnlock()
		return FrameworkVersion{}, errors.New("框架版本正在安装")
	}
	file := v.probeFiles()
	existing, err := r.scanVersion(r.st.DB().QueryRowContext(ctx, query, a.ID, v.probePath()))
	r.pathsMu.RUnlock()
	if !errors.Is(err, sql.ErrNoRows) {
		if job != nil && err == nil {
			return FrameworkVersion{}, errProbeChanged
		}
		return existing, err
	}
	v.BinaryDigest, err = r.versionDigest(ctx, v, false)
	if err != nil {
		return FrameworkVersion{}, err
	}
	if a.InstallKind == "venv" {
		if err := a.probeVenv(ctx, v.InstallRoot, &v); err != nil {
			if job != nil {
				return FrameworkVersion{}, fmt.Errorf("安装后的框架版本探测失败：%w", err)
			}
			return FrameworkVersion{}, err
		}
		if job != nil {
			for _, name := range packageNames(a.ID) {
				if v.Components[name] != job.Tag {
					return FrameworkVersion{}, errors.New("安装的组件版本与所选版本不符")
				}
			}
		}
	} else {
		catalog, err := r.CatalogFor(a.ID)
		if err != nil {
			return FrameworkVersion{}, err
		}
		if a.InstallKind == InstallKindBundle {
			err = v.probeStrata(ctx, catalog)
		} else {
			v.ProbeResult, err = v.probeLlama(ctx, catalog)
		}
		if err != nil {
			return FrameworkVersion{}, err
		}
	}
	v.ID, v.RealPath, v.ProbeStatus = rand.Text(), realBinaryPath(v.BinaryPath), "ready"
	v.CreatedAt = time.Now().UnixMilli()
	v.UpdatedAt = v.CreatedAt
	components, err := json.Marshal(v.Components)
	if err != nil {
		return FrameworkVersion{}, err
	}
	source, err := json.Marshal(v.Source)
	if err != nil {
		return FrameworkVersion{}, err
	}
	libs, err := json.Marshal(v.LibPaths)
	if err != nil {
		return FrameworkVersion{}, err
	}
	capabilities, err := json.Marshal(v.Capabilities)
	if err != nil {
		return FrameworkVersion{}, err
	}
	unknown, err := json.Marshal(v.UnknownFlags)
	if err != nil {
		return FrameworkVersion{}, err
	}
	if digest, err := r.versionDigest(ctx, v, false); err != nil || digest != v.BinaryDigest {
		return FrameworkVersion{}, errProbeChanged
	}
	r.pathsMu.RLock()
	defer r.pathsMu.RUnlock()
	if file.root == nil || v.probeChanged(file, job) {
		return FrameworkVersion{}, errProbeChanged
	}
	err = r.st.Write(ctx, func(tx *sql.Tx) error {
		// Recheck inside the writer transaction so concurrent registrations reuse the same row.
		existing, err := r.scanVersion(tx.QueryRowContext(ctx, query, a.ID, v.probePath()))
		if err == nil {
			if job != nil {
				return errProbeChanged
			}
			v = existing
			return nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		_, err = tx.ExecContext(ctx, "INSERT INTO framework_versions("+versionColumns+") VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
			v.ID, v.Framework, v.Version, v.BinaryPath, string(libs), v.BinaryDigest,
			string(capabilities), string(unknown), v.ProbeStatus, v.ProbeError, v.CreatedAt, v.UpdatedAt)
		if err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `INSERT INTO framework_version_meta(version_id,install_kind,install_root,digest_version,components_json,source_json)
 VALUES(?,?,?,?,?,?)`, v.ID, v.InstallKind, v.InstallRoot, v.DigestVersion, string(components), string(source))
		if err != nil {
			return err
		}
		if err := saveCatalogDigest(ctx, tx, v); err != nil {
			return err
		}
		if job != nil {
			return job.complete(ctx, tx, v.ID)
		}
		return nil
	})
	return v, err
}

func saveCatalogDigest(ctx context.Context, tx *sql.Tx, v FrameworkVersion) error {
	removed, err := json.Marshal(v.RemovedEnvVars)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO settings(key,value,updated_at) VALUES(?,?,?),(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`, "framework_catalog_digest:"+v.ID, CatalogDigestFor(v.Framework), v.UpdatedAt, "framework_removed_env:"+v.ID, string(removed), v.UpdatedAt)
	return err
}

func (r *Registry) List(ctx context.Context) ([]FrameworkVersion, error) {
	rows, err := r.st.DB().QueryContext(ctx, selectVersion+" ORDER BY fv.created_at,fv.id")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	versions := []FrameworkVersion{}
	for rows.Next() {
		v, err := r.scanVersion(rows)
		if err != nil {
			return nil, err
		}
		versions = append(versions, v)
	}
	return versions, rows.Err()
}

func (r *Registry) Get(ctx context.Context, id string) (FrameworkVersion, error) {
	return r.scanVersion(r.st.DB().QueryRowContext(ctx, selectVersion+" AND fv.id=?", id))
}

// 排队前在删除框架版本用的同一把锁下确认版本仍在。
func (r *Registry) TrackStrataPreparation(ctx context.Context, version, job, title string) (func(), error) {
	r.pathsMu.Lock()
	defer r.pathsMu.Unlock()
	if _, err := r.Get(ctx, version); err != nil {
		return nil, err
	}
	if r.strataJobs == nil {
		r.strataJobs = make(map[string]map[string]string)
	}
	if r.strataJobs[version] == nil {
		r.strataJobs[version] = make(map[string]string)
	}
	r.strataJobs[version][job] = title
	return func() {
		r.pathsMu.Lock()
		defer r.pathsMu.Unlock()
		delete(r.strataJobs[version], job)
		if len(r.strataJobs[version]) == 0 {
			delete(r.strataJobs, version)
		}
	}, nil
}

func (r *Registry) Remove(ctx context.Context, id string) error {
	v, err := r.Get(ctx, id)
	if err != nil {
		return err
	}
	if v.Framework == FrameworkStrata {
		r.pathsMu.Lock()
		defer r.pathsMu.Unlock()
		for _, title := range r.strataJobs[id] {
			return fmt.Errorf("正在准备 Strata 模型 %s，请等准备结束后再删除框架版本", title)
		}
		if _, busy := r.strataInstalls.Load(id); busy {
			return errors.New("正在安装 Strata 独立引擎包，请等安装结束后再删除框架版本")
		}
	}
	return r.st.Write(ctx, func(tx *sql.Tx) error {
		rows, err := tx.QueryContext(ctx, "SELECT "+store.InstanceLabel+" FROM instances WHERE framework_version_id=? AND deleted_at IS NULL ORDER BY name", id)
		if err != nil {
			return err
		}
		var names []string
		for rows.Next() {
			var name string
			if err := rows.Scan(&name); err != nil {
				rows.Close()
				return err
			}
			names = append(names, name)
		}
		err = rows.Err()
		rows.Close()
		if err != nil {
			return err
		}
		if len(names) > 0 {
			return fmt.Errorf("框架版本仍被实例使用，不能删除：%s", strings.Join(names, "、"))
		}
		// Keep the row for deleted instances' historical foreign-key references.
		result, err := tx.ExecContext(ctx, "UPDATE framework_versions SET probe_status='removed',updated_at=? WHERE id=? AND probe_status!='removed'", time.Now().UnixMilli(), id)
		if err != nil {
			return err
		}
		affected, err := result.RowsAffected()
		if err == nil && affected == 0 {
			return sql.ErrNoRows
		}
		return err
	})
}

package framework

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"local-llm-monitor/internal/store"
)

type FrameworkVersion struct {
	ID           string   `json:"id"`
	Framework    string   `json:"framework"`
	BinaryPath   string   `json:"binary_path"`
	RealPath     string   `json:"real_path,omitempty"`
	LibPaths     []string `json:"lib_paths"`
	BinaryDigest string   `json:"binary_digest"`
	ProbeResult
	ProbeStatus string `json:"probe_status"`
	ProbeError  string `json:"probe_error"`
	CreatedAt   int64  `json:"created_at"`
	UpdatedAt   int64  `json:"updated_at"`
}

type Registry struct {
	st         *store.Store
	catalog    *ParamCatalog
	pathsMu    sync.RWMutex // 安装和清理期间，手工登记与刷新不能读取半成品。
	refreshing sync.Map
}

func NewRegistry(st *store.Store, catalog *ParamCatalog) *Registry {
	return &Registry{st: st, catalog: catalog}
}

const versionColumns = `id, framework, version, binary_path, lib_paths_json, binary_digest,
 capabilities_json, unknown_flags_json, probe_status, probe_error, created_at, updated_at`

func realBinaryPath(path string) string {
	if real, err := filepath.EvalSymlinks(path); err == nil {
		return real
	}
	return filepath.Clean(path)
}

func (r *Registry) scanVersion(row interface{ Scan(...any) error }) (FrameworkVersion, error) {
	var v FrameworkVersion
	var libs, capabilities, unknown string
	err := row.Scan(&v.ID, &v.Framework, &v.Version, &v.BinaryPath, &libs, &v.BinaryDigest,
		&capabilities, &unknown, &v.ProbeStatus, &v.ProbeError, &v.CreatedAt, &v.UpdatedAt)
	if err != nil {
		return v, err
	}
	v.RealPath = realBinaryPath(v.BinaryPath)
	for _, field := range []struct {
		data   string
		target any
	}{{libs, &v.LibPaths}, {capabilities, &v.Capabilities}, {unknown, &v.UnknownFlags}} {
		if err := json.Unmarshal([]byte(field.data), field.target); err != nil {
			return v, err
		}
	}
	for flag, def := range v.Capabilities {
		if current, ok := r.catalog.Lookup(flag); ok {
			def.Common = def.Common || current.Common
			if def.Description == "" {
				def.Description = current.Description
			}
			v.Capabilities[flag] = def
		}
	}
	for i, f := range v.UnknownFlags {
		if f.Description == "工具不了解此参数的含义，禁止远程修改" {
			v.UnknownFlags[i].Description = ""
		}
	}
	return v, nil
}

func (r *Registry) Register(ctx context.Context, binaryPath string, libPaths []string) (FrameworkVersion, error) {
	r.pathsMu.RLock()
	defer r.pathsMu.RUnlock()
	return r.register(ctx, binaryPath, libPaths)
}

func (r *Registry) register(ctx context.Context, binaryPath string, libPaths []string) (FrameworkVersion, error) {
	path, err := filepath.Abs(binaryPath)
	if err != nil {
		return FrameworkVersion{}, err
	}
	existing, err := r.scanVersion(r.st.DB().QueryRowContext(ctx, "SELECT "+versionColumns+" FROM framework_versions WHERE framework='llama.cpp' AND binary_path=? AND probe_status!='removed'", path))
	if err == nil {
		return existing, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return FrameworkVersion{}, err
	}
	digest, err := ComputeBinaryDigest(path)
	if err != nil {
		return FrameworkVersion{}, err
	}
	result, err := probeBinary(ctx, path, libPaths, DefaultProbeTimeout, r.catalog)
	if err != nil {
		return FrameworkVersion{}, err
	}
	now := time.Now().UnixMilli()
	v := FrameworkVersion{ID: rand.Text(), Framework: "llama.cpp", BinaryPath: path, RealPath: realBinaryPath(path), LibPaths: libPaths, BinaryDigest: digest,
		ProbeResult: result, ProbeStatus: "ready", CreatedAt: now, UpdatedAt: now}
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
	err = r.st.Write(ctx, func(tx *sql.Tx) error {
		// Recheck inside the writer transaction so concurrent registrations reuse the same row.
		existing, err := r.scanVersion(tx.QueryRowContext(ctx, "SELECT "+versionColumns+" FROM framework_versions WHERE framework='llama.cpp' AND binary_path=? AND probe_status!='removed'", path))
		if err == nil {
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
		return saveCatalogDigest(ctx, tx, v)
	})
	return v, err
}

func saveCatalogDigest(ctx context.Context, tx *sql.Tx, v FrameworkVersion) error {
	_, err := tx.ExecContext(ctx, `INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`, "framework_catalog_digest:"+v.ID, CatalogDigest(), v.UpdatedAt)
	return err
}

func (r *Registry) List(ctx context.Context) ([]FrameworkVersion, error) {
	rows, err := r.st.DB().QueryContext(ctx, "SELECT "+versionColumns+" FROM framework_versions WHERE probe_status!='removed' ORDER BY created_at,id")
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
	return r.scanVersion(r.st.DB().QueryRowContext(ctx, "SELECT "+versionColumns+" FROM framework_versions WHERE id=? AND probe_status!='removed'", id))
}

func (r *Registry) Remove(ctx context.Context, id string) error {
	return r.st.Write(ctx, func(tx *sql.Tx) error {
		rows, err := tx.QueryContext(ctx, "SELECT name FROM instances WHERE framework_version_id=? AND deleted_at IS NULL ORDER BY name", id)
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

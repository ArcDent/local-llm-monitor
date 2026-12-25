// Package entry 管理转发入口的设置、服务和模型标识。
package entry

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"sync"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/forward"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/platform"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/systemd"
)

type Config struct {
	Enabled bool   `json:"enabled"`
	Listen  string `json:"listen"`
	TLSCert string `json:"tls_cert"`
	TLSKey  string `json:"tls_key"`
	KeyFile string `json:"key_file"`
}

type Manager struct {
	Store           *store.Store
	Instances       *instance.Service
	Units           systemd.Manager
	Locker          *instance.OpLocker
	Paths           platform.Paths
	Binary, Version string

	tableMu    sync.Mutex
	mu         sync.Mutex
	adoptMu    sync.Mutex
	adopt      *Adoption
	reserved   map[string]bool
	transport  http.RoundTripper
	readStatus func(context.Context, string) (forward.Status, error)
}

func (m *Manager) paths() forward.Paths { return forward.NewPaths(m.Paths.DataDir, m.Paths.RuntimeDir) }
func (m *Manager) defaultKey() string   { return filepath.Join(m.Paths.SecretsDir, "forward.key") }
func (m *Manager) unitPath() string     { return filepath.Join(m.Paths.SystemdUserDir, forward.UnitName) }

// 转发入口和生产实例的工作目录不同。
func instanceKey(dir, file string) string {
	if file != "" && !filepath.IsAbs(file) {
		return filepath.Join(dir, file)
	}
	return file
}

type queryer interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

func LoadConfig(ctx context.Context, db queryer) (Config, error) {
	var cfg Config
	var data string
	err := db.QueryRowContext(ctx, `SELECT value FROM settings WHERE key='forward'`).Scan(&data)
	if errors.Is(err, sql.ErrNoRows) {
		return cfg, nil
	}
	if err == nil {
		err = json.Unmarshal([]byte(data), &cfg)
	}
	return cfg, err
}

func (m *Manager) snapshot(ctx context.Context) (Config, forward.Table, error) {
	var t forward.Table
	tx, err := m.Store.DB().BeginTx(ctx, nil)
	if err != nil {
		return Config{}, t, err
	}
	defer tx.Rollback()
	cfg, err := LoadConfig(ctx, tx)
	if err != nil {
		return cfg, t, err
	}
	t = forward.Table{Format: forward.TableFormat, Listen: cfg.Listen, TLSCert: cfg.TLSCert, TLSKey: cfg.TLSKey, KeyFile: cfg.KeyFile, Targets: []forward.Target{}}
	rows, err := tx.QueryContext(ctx, `SELECT i.id,`+store.InstanceLabel+`,i.unit_name,f.framework,i.working_dir,i.api_key_file,m.model_id
 FROM model_ids m JOIN instances i ON i.id=m.instance_id JOIN framework_versions f ON f.id=i.framework_version_id
 WHERE i.deleted_at IS NULL ORDER BY i.id,m.position`)
	if err != nil {
		return cfg, t, err
	}
	defer rows.Close()
	for rows.Next() {
		var dst forward.Target
		var dir, name string
		if err = rows.Scan(&dst.InstanceID, &dst.Label, &dst.Unit, &dst.Framework, &dir, &dst.KeyFile, &name); err != nil {
			return cfg, t, err
		}
		n := len(t.Targets)
		if n == 0 || t.Targets[n-1].InstanceID != dst.InstanceID {
			dst.KeyFile = instanceKey(dir, dst.KeyFile)
			t.Targets = append(t.Targets, dst)
		}
		last := &t.Targets[len(t.Targets)-1]
		last.Models = append(last.Models, name)
	}
	return cfg, t, rows.Err()
}

// 锁从读数据库一直持有到文件替换完成，旧快照不会晚于新快照写出。
func (m *Manager) Sync(ctx context.Context) error {
	m.tableMu.Lock()
	defer m.tableMu.Unlock()
	_, next, err := m.snapshot(ctx)
	if err != nil {
		return err
	}
	path := m.paths().Table
	if old, err := forward.ReadTable(path); err == nil {
		next.Revision = old.Revision
		if reflect.DeepEqual(next, old) {
			return nil
		}
	}
	next.Revision++
	return forward.WriteTable(path, next)
}

func (m *Manager) status(ctx context.Context) (forward.Status, error) {
	read := m.readStatus
	if read == nil {
		read = forward.ReadStatus
	}
	return read(ctx, m.paths().Socket)
}

type Info struct {
	Config          Config          `json:"config"`
	DefaultKeyFile  string          `json:"default_key_file"`
	SuggestedListen string          `json:"suggested_listen"`
	Service         string          `json:"service"`
	ServiceReason   string          `json:"service_reason"`
	Status          *forward.Status `json:"status"`
	Applied         bool            `json:"applied"`
	Outdated        bool            `json:"outdated"`
	Models          []Model         `json:"models"`
	Adopt           *Adoption       `json:"adopt"`
}

func (m *Manager) Info(ctx context.Context) (Info, error) {
	cfg, t, err := m.snapshot(ctx)
	v := Info{Config: cfg, DefaultKeyFile: m.defaultKey(), SuggestedListen: cfg.Listen, Models: []Model{}, Service: "stopped"}
	if err != nil {
		return v, err
	}
	if cfg.Listen == "" {
		port, err := m.Instances.FreePort(ctx, 8000, 65535)
		if err != nil {
			return v, err
		}
		v.SuggestedListen = fmt.Sprintf("127.0.0.1:%d", port)
	}
	for _, dst := range t.Targets {
		for _, name := range dst.Models {
			v.Models = append(v.Models, Model{ModelID: name, InstanceID: dst.InstanceID})
		}
	}
	if _, err := os.Stat(m.unitPath()); cfg.Enabled || err == nil {
		p, err := m.Units.GetUnitProperties(ctx, forward.UnitName)
		switch {
		case err != nil:
			v.Service, v.ServiceReason = "failed", auth.ScrubText(err.Error())
		case p.ActiveState == "active" || p.ActiveState == "reloading":
			v.Service = "running"
		case p.ActiveState == "activating":
			v.Service = "starting"
		case p.ActiveState == "failed":
			v.Service, v.ServiceReason = "failed", "启动失败，请检查统一端口的服务日志"
		}
	}
	written, readErr := forward.ReadTable(m.paths().Table)
	t.Revision = written.Revision
	current := readErr == nil && reflect.DeepEqual(written, t)
	if cfg.Enabled && !current {
		v.ServiceReason = "转发表还没有更新，请检查数据目录权限后重新开启统一端口"
	} else if cfg.Enabled && v.Service == "stopped" {
		v.ServiceReason = "统一端口没在运行，请重新启动"
	}
	if st, e := m.status(ctx); e == nil {
		v.Status = &st
		v.Outdated = st.Version != m.Version
		v.Applied = current && st.Revision == written.Revision
	}
	v.Adopt = m.Adoption()
	return v, nil
}

func (m *Manager) Adoption() *Adoption {
	m.adoptMu.Lock()
	defer m.adoptMu.Unlock()
	if m.adopt == nil {
		return nil
	}
	copy := *m.adopt
	return &copy
}

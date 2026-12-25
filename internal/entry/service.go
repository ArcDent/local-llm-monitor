package entry

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"syscall"
	"time"

	"local-llm-monitor/internal/forward"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/platform"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/unitgen"
)

func readKey(path string) (string, error) {
	fi, err := os.Lstat(path)
	if err != nil {
		return "", fmt.Errorf("找不到统一端口密钥文件，请检查路径：%w", err)
	}
	if !fi.Mode().IsRegular() || fi.Mode().Perm()&^0600 != 0 || fi.Sys().(*syscall.Stat_t).Uid != uint32(os.Getuid()) {
		return "", errors.New("请选择当前用户所有的普通密钥文件，权限不能宽于 0600")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("无法读取统一端口密钥文件，请检查权限：%w", err)
	}
	for line := range strings.SplitSeq(string(data), "\n") {
		if k := strings.TrimSpace(line); k != "" && !strings.HasPrefix(k, "#") {
			return k, nil
		}
	}
	return "", errors.New("密钥文件里没有密钥，请每行填写一个密钥")
}

func (m *Manager) ensureKey(cfg *Config) error {
	if cfg.KeyFile == "" {
		cfg.KeyFile = m.defaultKey()
	}
	if cfg.KeyFile == m.defaultKey() {
		if err := platform.EnsurePrivateDir(m.Paths.SecretsDir); err != nil {
			return err
		}
		if _, err := os.Lstat(cfg.KeyFile); os.IsNotExist(err) {
			return platform.WritePrivateFileAtomic(cfg.KeyFile, []byte(rand.Text()+"\n"))
		}
	}
	_, err := readKey(cfg.KeyFile)
	return err
}

func (m *Manager) ReconcileOnStart(ctx context.Context) error {
	data, err := m.Store.GetSetting(ctx, "forward_adopt")
	if err == nil {
		return m.recoverAdoption(ctx, data)
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	cfg, err := LoadConfig(ctx, m.Store.DB())
	if err != nil {
		return err
	}
	syncErr := m.Sync(ctx)
	if !cfg.Enabled {
		return errors.Join(syncErr, m.stop(ctx, nil))
	}
	if _, err := os.Stat(m.unitPath()); !os.IsNotExist(err) {
		p, err := m.Units.GetUnitProperties(ctx, forward.UnitName)
		if err != nil {
			return errors.Join(syncErr, err)
		}
		// 已设开机自启时不启动用户手动停掉的转发入口。
		if p.UnitFileState == "enabled" {
			return errors.Join(syncErr, m.UpdateUnit(ctx, false))
		}
	}
	if syncErr != nil {
		return syncErr
	}
	return m.start(ctx)
}

func (m *Manager) UpdateUnit(ctx context.Context, enable bool) error {
	path := m.unitPath()
	old, err := os.ReadFile(path)
	if !enable && os.IsNotExist(err) {
		return nil
	}
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	binary, err := unitgen.QuoteExecArg(m.Binary)
	if err != nil {
		return err
	}
	unit := fmt.Sprintf(`[Unit]
Description=Local LLM Monitor Forward
After=network-online.target
StartLimitIntervalSec=0

[Service]
Type=exec
ExecStart=%s forward
Restart=always
RestartSec=2s
TimeoutStopSec=70
UMask=0077

[Install]
WantedBy=default.target
`, binary)
	if !enable && string(old) == unit {
		return nil
	}
	if err = os.MkdirAll(m.Paths.SystemdUserDir, 0700); err != nil {
		return err
	}
	if err = unitgen.WriteUnit(path, []byte(unit)); err != nil {
		return err
	}
	if err = m.Units.DaemonReload(ctx); err != nil || !enable {
		return err
	}
	return m.Units.EnableUnit(ctx, forward.UnitName)
}

func (m *Manager) start(ctx context.Context) error {
	if err := m.UpdateUnit(ctx, true); err != nil {
		return err
	}
	return m.Units.StartUnit(ctx, forward.UnitName, 30*time.Second)
}

func (m *Manager) stop(ctx context.Context, previous *Config) error {
	if _, err := os.Stat(m.unitPath()); os.IsNotExist(err) {
		return nil
	}
	if previous == nil || !previous.Enabled {
		p, err := m.Units.GetUnitProperties(ctx, forward.UnitName)
		running := p.ActiveState == "active" || p.ActiveState == "reloading" || p.ActiveState == "activating"
		if err != nil || !strings.HasPrefix(p.UnitFileState, "enabled") && !running {
			return err
		}
	}
	if err := m.Units.StopUnit(ctx, forward.UnitName, 75*time.Second); err != nil {
		if previous != nil && previous.Enabled {
			return errors.Join(err, m.save(ctx, *previous, "", nil))
		}
		return err
	}
	return m.Units.DisableUnit(ctx, forward.UnitName)
}

func (m *Manager) save(ctx context.Context, cfg Config, id string, ids []string) error {
	data, _ := json.Marshal(cfg)
	return m.Store.Write(ctx, func(tx *sql.Tx) error {
		if id != "" {
			if err := replace(tx, id, ids, false); err != nil {
				return err
			}
		}
		if cfg == (Config{}) {
			_, err := tx.Exec(`DELETE FROM settings WHERE key='forward'`)
			return err
		}
		return store.SetSettingTx(ctx, tx, "forward", string(data))
	})
}

func (m *Manager) Configure(ctx context.Context, cfg Config) error {
	return m.UpdateConfig(ctx, func(c *Config) error { *c = cfg; return nil })
}

// 部分更新必须在同一把锁下读写，否则同时修改的其他字段会丢失。
func (m *Manager) UpdateConfig(ctx context.Context, update func(*Config) error) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.CheckIdle(""); err != nil {
		return err
	}
	old, err := LoadConfig(ctx, m.Store.DB())
	if err != nil {
		return err
	}
	cfg := old
	if err := update(&cfg); err != nil {
		return err
	}
	if cfg.Enabled {
		lease, err := m.Locker.Acquire(instance.ResourceKeys{ListenAddrs: []string{cfg.Listen}}, "修改统一端口")
		if err != nil {
			return err
		}
		defer lease.Release()
		if err = m.Instances.CheckEntryListen(ctx, cfg.Listen, ""); err != nil {
			return err
		}
		if err = m.ensureKey(&cfg); err != nil {
			return err
		}
	}
	if err = m.save(ctx, cfg, "", nil); err != nil {
		return err
	}
	ctx = context.WithoutCancel(ctx)
	if !cfg.Enabled {
		return m.stop(ctx, &old)
	}
	if old.Enabled {
		p, err := m.Units.GetUnitProperties(ctx, forward.UnitName)
		if err == nil && (p.ActiveState == "active" || p.ActiveState == "reloading" || p.ActiveState == "activating") {
			return nil
		}
		if err = m.Sync(ctx); err != nil {
			return err
		}
		return m.start(ctx)
	}
	// 写表失败仍保留已保存的设置，但不能拿上一次的地址和密钥启动。
	if err = m.Sync(ctx); err != nil {
		return nil
	}
	if err = m.start(ctx); err != nil {
		return errors.Join(err, m.stop(ctx, nil), m.save(ctx, old, "", nil), m.Sync(ctx))
	}
	return nil
}

func (m *Manager) Restart(ctx context.Context) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if err := m.CheckIdle(""); err != nil {
		return err
	}
	cfg, err := LoadConfig(ctx, m.Store.DB())
	if err != nil {
		return err
	}
	if !cfg.Enabled {
		return errors.New("请先开启统一端口")
	}
	if err = m.Sync(ctx); err != nil {
		return err
	}
	if err = m.UpdateUnit(ctx, true); err != nil {
		return err
	}
	return m.Units.RestartUnit(ctx, forward.UnitName, 100*time.Second)
}

package instance

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"sync"
	"time"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/systemd"
)

type Deps struct {
	HTTPClient              *http.Client
	ReadCmdline             func(uint32) ([]string, error)
	TailLogs                func(context.Context, string) (string, error)
	Store                   *store.Store
	Registry                *framework.Registry
	Catalog                 *framework.ParamCatalog
	Manager                 systemd.Manager
	Locker                  *OpLocker
	UnitDir, ToolBinaryPath string
	UnitPrefix              string
}

type Service struct {
	d        Deps
	failures sync.Map
}

func NewService(d Deps) *Service {
	if d.UnitPrefix == "" {
		d.UnitPrefix = "llm-"
	}
	if d.Locker == nil {
		d.Locker = NewOpLocker()
	}
	if d.HTTPClient == nil {
		d.HTTPClient = &http.Client{Timeout: 3 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	}
	if d.ReadCmdline == nil {
		d.ReadCmdline = readCmdline
	}
	if d.TailLogs == nil {
		d.TailLogs = journalTail
	}
	return &Service{d: d}
}

var ErrRevisionConflict = errors.New("实例配置已在其他页面更新，请刷新后重试")

type SaveOptions struct {
	BaseRevisionID         string
	Summary                string
	Remote, ForceOverwrite bool
}

func (s *Service) Create(ctx context.Context, cfg InstanceConfig, summary string) (Instance, error) {
	i := Instance{ID: rand.Text(), UnitName: s.d.UnitPrefix + cfg.Name + ".service", CreatedAt: time.Now().UnixMilli()}
	return s.save(ctx, i, cfg, SaveOptions{Summary: summary}, false)
}

func (s *Service) SaveConfig(ctx context.Context, id string, cfg InstanceConfig, opts SaveOptions) (Instance, error) {
	i, err := s.Get(ctx, id)
	if err != nil {
		return Instance{}, err
	}
	return s.save(ctx, i, cfg, opts, false)
}

func (s *Service) RollbackToRevision(ctx context.Context, id, revisionID string, opts SaveOptions) (Instance, error) {
	i, err := s.Get(ctx, id)
	if err != nil {
		return Instance{}, err
	}
	return s.restore(ctx, i, revisionID, opts, false)
}

func (s *Service) restore(ctx context.Context, i Instance, revisionID string, opts SaveOptions, restart bool) (Instance, error) {
	var data string
	err := s.d.Store.DB().QueryRowContext(ctx, "SELECT config_json FROM revisions WHERE instance_id=? AND id=?", i.ID, revisionID).Scan(&data)
	if err != nil {
		return Instance{}, err
	}
	var cfg InstanceConfig
	if err := json.Unmarshal([]byte(data), &cfg); err != nil {
		return Instance{}, err
	}
	if opts.Summary == "" {
		opts.Summary = "回退至修订 " + revisionID
	}
	return s.save(ctx, i, cfg, opts, restart)
}

func (s *Service) RollbackToLastHealthy(ctx context.Context, id string, opts SaveOptions) (Instance, error) {
	i, err := s.Get(ctx, id)
	if err != nil {
		return Instance{}, err
	}
	if i.LastHealthyRevisionID == "" {
		return Instance{}, fmt.Errorf("实例还没有启动成功的修订")
	}
	return s.restore(ctx, i, i.LastHealthyRevisionID, opts, true)
}

var chainKey = ResourceKeys{InstanceIDs: []string{"@autostart"}}

func (k *ResourceKeys) add(i Instance) {
	k.InstanceIDs = append(k.InstanceIDs, i.ID)
	k.Units = append(k.Units, i.UnitName, i.Config.OriginalUnitName)
	k.ListenAddrs = append(k.ListenAddrs, net.JoinHostPort(i.Config.ListenHost, strconv.Itoa(i.Config.ListenPort)))
}

func (s *Service) save(ctx context.Context, old Instance, cfg InstanceConfig, opts SaveOptions, restart bool) (Instance, error) {
	if opts.BaseRevisionID != "" && old.CurrentRevisionID != opts.BaseRevisionID {
		return Instance{}, ErrRevisionConflict
	}
	if old.DeletedAt != nil {
		return Instance{}, sql.ErrNoRows
	}
	if old.LastUnitRev != 0 && old.Config.Name != cfg.Name {
		return Instance{}, fmt.Errorf("已托管的实例不能改名")
	}
	if cfg.Args == nil {
		cfg.Args = []ArgEntry{}
	}
	next := old
	next.Config = cfg
	var keys ResourceKeys
	if cfg.Autostart != old.Config.Autostart || cfg.Autostart && cfg.StartOrder != old.Config.StartOrder {
		keys = chainKey
	}
	keys.add(next)
	if old.LastUnitRev != 0 {
		keys.add(old)
	}
	lease, err := s.d.Locker.Acquire(keys, "保存 "+cfg.Name)
	if err != nil {
		return Instance{}, err
	}
	defer lease.Release()
	if err := s.apply(ctx, &next, opts, nil, "", ""); err != nil {
		return Instance{}, err
	}
	if restart {
		if _, err := s.startLocked(ctx, next, true); err != nil {
			return next, err
		}
		return s.Get(ctx, next.ID)
	}
	return next, nil
}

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
	CheckPortFree           func(host string, port int) (bool, error)
	CheckPortFreeForCgroup  func(host string, port int, excludeCgroup string) (bool, error)
	RuntimeRootDir          string
	LaunchFastFailWindow    time.Duration
	ReadCmdline             func(uint32) ([]string, error)
	ReadCgroupProcesses     func(string) ([]CgroupProcess, error)
	TailLogs                func(context.Context, string) (string, error)
	TailInvocationLogs      func(ctx context.Context, unitName, invocationID string) (string, error)
	ReadCgroupOOMKill       func(controlGroup string) (uint64, error)
	Store                   *store.Store
	Registry                *framework.Registry
	Catalog                 *framework.ParamCatalog
	Manager                 systemd.Manager
	Locker                  *OpLocker
	UnitDir, ToolBinaryPath string
	UnitPrefix              string
	StrataDirs              framework.StrataDirs
}

type Service struct {
	d        Deps
	failures sync.Map
	launches sync.Map // instanceID -> *launchHandle
}

func NewService(d Deps) *Service {
	if d.UnitPrefix == "" {
		d.UnitPrefix = "llm-"
	}
	if d.Locker == nil {
		d.Locker = NewOpLocker()
	}
	if d.HTTPClient == nil {
		d.HTTPClient = &http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	}
	if d.LaunchFastFailWindow <= 0 {
		d.LaunchFastFailWindow = 3 * time.Second
	}
	if d.ReadCmdline == nil {
		d.ReadCmdline = readCmdline
	}
	if d.ReadCgroupProcesses == nil {
		d.ReadCgroupProcesses = ReadCgroupProcesses
	}
	if d.TailLogs == nil {
		d.TailLogs = journalTail
	}
	if d.TailInvocationLogs == nil {
		d.TailInvocationLogs = journalInvocationTail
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
	return s.save(ctx, Instance{}, cfg, SaveOptions{Summary: summary}, false)
}

func (s *Service) readyVersion(ctx context.Context, id string) (framework.FrameworkVersion, error) {
	v, err := s.d.Registry.Get(ctx, id)
	if errors.Is(err, sql.ErrNoRows) || err == nil && v.ProbeStatus != "ready" {
		return v, errors.New("所选框架版本未就绪")
	}
	return v, err
}

func (s *Service) CreateAndLaunch(ctx context.Context, cfg InstanceConfig, summary string) (Instance, RuntimeStatus, error) {
	v, err := s.readyVersion(ctx, cfg.FrameworkVersionID)
	if err != nil {
		return Instance{}, RuntimeStatus{}, err
	}
	if err := cfg.RestartPolicy.validate(); err != nil {
		return Instance{}, RuntimeStatus{}, err
	}
	if cfg.Source == "" {
		cfg.Source = "managed"
	}
	if summary == "" {
		summary = "开启生产"
	}
	cfg.RestartPolicy = cfg.RestartPolicy.defaultsFor(v.Framework)
	i, lease, err := s.saveAndLock(ctx, Instance{}, cfg, SaveOptions{Summary: summary})
	if err != nil {
		return Instance{}, RuntimeStatus{}, err
	}
	// 修订一旦提交，断开请求只结束快返等待，不取消启动。
	st, err := s.launch(ctx, i, lease, true)
	return i, st, err
}

func checkConflicts(target Instance, list []Instance) error {
	cfg := target.Config
	host := listenHostKey(cfg.ListenHost)
	for _, i := range list {
		if i.ID == target.ID {
			continue
		}
		if i.Config.Name == cfg.Name || i.Label() == target.Label() {
			return &ConflictError{Owner: fmt.Sprintf("生产实例 %s 已存在，请换一个实例名", target.Label())}
		}
		other := listenHostKey(i.Config.ListenHost)
		if cfg.ListenPort == i.Config.ListenPort && listenHostsOverlap(host, other) {
			return &ConflictError{Owner: fmt.Sprintf("监听端口 %d 与生产实例 %s 冲突", cfg.ListenPort, i.Label())}
		}
	}
	return nil
}

func (s *Service) SaveConfig(ctx context.Context, id string, cfg InstanceConfig, opts SaveOptions) (Instance, error) {
	if s.hasActiveLaunch(id) {
		return Instance{}, launchConflict()
	}
	i, err := s.Get(ctx, id)
	if err != nil {
		return Instance{}, err
	}
	return s.save(ctx, i, cfg, opts, false)
}

func (s *Service) RollbackToRevision(ctx context.Context, id, revisionID string, opts SaveOptions) (Instance, error) {
	if s.hasActiveLaunch(id) {
		return Instance{}, launchConflict()
	}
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
	if s.hasActiveLaunch(id) {
		return Instance{}, launchConflict()
	}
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
	next, lease, err := s.saveAndLock(ctx, old, cfg, opts)
	if err != nil {
		return Instance{}, err
	}
	defer lease.Release()
	if restart {
		if _, err := s.startLocked(ctx, next, true); err != nil {
			return next, err
		}
		return s.Get(ctx, next.ID)
	}
	return next, nil
}

// 持锁交给调用方，避免创建成功到登记后台启动之间被其他操作修改。
func (s *Service) saveAndLock(ctx context.Context, old Instance, cfg InstanceConfig, opts SaveOptions) (Instance, *OpLease, error) {
	if old.ID == "" {
		old = Instance{ID: rand.Text(), UnitName: s.d.UnitPrefix + cfg.Name + ".service", CreatedAt: time.Now().UnixMilli()}
	}
	if opts.BaseRevisionID != "" && old.CurrentRevisionID != opts.BaseRevisionID {
		return Instance{}, nil, ErrRevisionConflict
	}
	if old.DeletedAt != nil {
		return Instance{}, nil, sql.ErrNoRows
	}
	if old.LastUnitRev != 0 && old.Config.Name != cfg.Name {
		return Instance{}, nil, fmt.Errorf("已托管的实例不能改名")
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
	lease, err := s.d.Locker.Acquire(keys, "保存 "+next.Label())
	if err != nil {
		return Instance{}, nil, err
	}
	if err := s.apply(ctx, &next, opts, nil, "", ""); err != nil {
		lease.Release()
		return Instance{}, nil, err
	}
	return next, lease, nil
}

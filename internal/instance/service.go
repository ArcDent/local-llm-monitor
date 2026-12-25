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
	"slices"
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
	ReservedListeners       func(context.Context) (web []string, entry string, err error)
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
	warnings sync.Map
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
	s := &Service{d: d}
	if m, ok := d.Manager.(systemd.StopWatcher); ok {
		m.WatchStops(d.UnitPrefix, s.observedStop)
	}
	return s
}

var ErrRevisionConflict = errors.New("实例配置已在其他页面更新，请刷新后重试")

type SaveOptions struct {
	BaseRevisionID         string
	Summary                string
	Remote, ForceOverwrite bool
	changePort             bool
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
	return s.CreateWithLaunch(ctx, cfg, summary, true)
}

func (s *Service) CreateWithLaunch(ctx context.Context, cfg InstanceConfig, summary string, waitForFailure bool) (Instance, RuntimeStatus, error) {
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
	// 修订已提交。launch 的后台作业不随请求取消，管理 API 只跳过网页等候早期失败的时间。
	if !waitForFailure {
		var cancel context.CancelFunc
		ctx, cancel = context.WithCancel(ctx)
		cancel()
	}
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
	cfg, err := s.revisionConfig(ctx, i.ID, revisionID)
	if err != nil {
		return Instance{}, err
	}
	if opts.Summary == "" {
		opts.Summary = "回退至修订 " + revisionID
	}
	return s.save(ctx, i, cfg, opts, restart)
}

func (s *Service) revisionConfig(ctx context.Context, id, revisionID string) (InstanceConfig, error) {
	var data string
	var cfg InstanceConfig
	err := s.d.Store.DB().QueryRowContext(ctx, "SELECT config_json FROM revisions WHERE instance_id=? AND id=?", id, revisionID).Scan(&data)
	if err == nil {
		err = json.Unmarshal([]byte(data), &cfg)
	}
	return cfg, err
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
	if cfg.ListenPort == 0 {
		return s.assignAndLock(ctx, old, next, opts)
	}
	return s.lockAndApply(ctx, old, next, opts)
}

func (s *Service) lockAndApply(ctx context.Context, old, next Instance, opts SaveOptions) (Instance, *OpLease, error) {
	cfg := next.Config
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
	if reserved, addr, err := s.listeners(ctx); err != nil {
		lease.Release()
		return Instance{}, nil, err
	} else if slices.ContainsFunc(reserved, func(a string) bool { return overlaps(a, cfg) }) {
		lease.Release()
		return Instance{}, nil, &ConflictError{Owner: "和 WebUI 或管理 API 的监听地址冲突，请换一个直连地址"}
	} else if overlaps(addr, cfg) {
		lease.Release()
		return Instance{}, nil, &ConflictError{Owner: "和统一端口的地址冲突，请换一个直连地址"}
	}
	if err := s.apply(ctx, &next, opts, nil, "", ""); err != nil {
		lease.Release()
		return Instance{}, nil, err
	}
	return next, lease, nil
}

package instance

import (
	"context"
	"errors"
	"fmt"
	"net/netip"
	"strings"
	"time"
)

var ErrPortInUse = errors.New("直连端口已被其他进程占用，请释放端口或换个端口再启动")

func (s *Service) listeners(ctx context.Context) ([]string, string, error) {
	if s.d.ReservedListeners == nil {
		return nil, "", nil
	}
	return s.d.ReservedListeners(ctx)
}

func overlaps(addr string, c InstanceConfig) bool {
	ap, err := netip.ParseAddrPort(addr)
	return err == nil && int(ap.Port()) == c.ListenPort && listenHostsOverlap(listenHostKey(ap.Addr().String()), listenHostKey(c.ListenHost))
}

func (s *Service) CheckEntryListen(ctx context.Context, addr, except string) error {
	web, _, err := s.listeners(ctx)
	if err != nil {
		return err
	}
	for _, w := range web {
		ap, err := netip.ParseAddrPort(w)
		if err == nil && overlaps(addr, InstanceConfig{ListenHost: ap.Addr().String(), ListenPort: int(ap.Port())}) {
			return &ConflictError{Owner: "和 WebUI 或管理 API 的监听地址 " + w + " 冲突，请换一个地址"}
		}
	}
	return s.CheckInstanceListen(ctx, addr, except)
}

func (s *Service) CheckInstanceListen(ctx context.Context, addr, except string) error {
	list, err := s.List(ctx, false)
	if err != nil {
		return err
	}
	for _, i := range list {
		if i.ID != except && overlaps(addr, i.Config) {
			return &ConflictError{Owner: "和生产实例「" + i.Label() + "」的直连地址冲突，请换一个地址"}
		}
	}
	return nil
}

func (s *Service) FreePort(ctx context.Context, first, last int) (int, error) {
	web, entry, err := s.listeners(ctx)
	if err != nil {
		return 0, err
	}
	used := map[int]bool{}
	for _, addr := range append(web, entry) {
		if ap, err := netip.ParseAddrPort(addr); err == nil {
			used[int(ap.Port())] = true
		}
	}
	list, err := s.List(ctx, false)
	if err != nil {
		return 0, err
	}
	for _, i := range list {
		used[i.Config.ListenPort] = true
	}
	for port := first; port <= last; port++ {
		if used[port] {
			continue
		}
		err := s.checkListenPort(ctx, Instance{}, InstanceConfig{ListenHost: "127.0.0.1", ListenPort: port})
		if err == nil {
			return port, nil
		}
		var conflict *ConflictError
		if !errors.As(err, &conflict) {
			return 0, err
		}
	}
	return 0, errors.New("没有空闲端口，请手动指定端口")
}

func (s *Service) assignAndLock(ctx context.Context, old, next Instance, opts SaveOptions) (Instance, *OpLease, error) {
	for first := 18000; ; {
		port, err := s.FreePort(ctx, first, 18999)
		if err != nil {
			return Instance{}, nil, err
		}
		next.Config.ListenHost, next.Config.ListenPort = "127.0.0.1", port
		if opts.changePort {
			opts.Summary = fmt.Sprintf("换到端口 %d", port)
		}
		i, lease, err := s.lockAndApply(ctx, old, next, opts)
		var conflict *ConflictError
		if !errors.As(err, &conflict) || s.hasActiveLaunch(old.ID) {
			return i, lease, err
		}
		if conflict.Key != "" && !strings.HasPrefix(conflict.Key, fmt.Sprintf("listen:%d:", port)) {
			return i, lease, err
		}
		// 只重试选好端口后发生的地址冲突，重名不能靠换端口解决。
		list, e := s.List(ctx, false)
		next.Config.ListenPort = 0
		if e != nil || checkConflicts(next, list) != nil {
			return i, lease, err
		}
		first = port + 1
	}
}

// 接过地址期间一直持有新旧地址和实例的锁，回退时也不用先放锁。
type PortChange struct {
	*OpLease
	Instance   Instance
	old        Instance
	invocation string
	s          *Service
}

func (s *Service) ChangePort(ctx context.Context, i Instance) (*PortChange, error) {
	p, err := s.d.Manager.GetUnitProperties(ctx, i.UnitName)
	if err != nil {
		return nil, err
	}
	cfg := i.Config
	cfg.ListenPort = 0
	next, lease, err := s.saveAndLock(ctx, i, cfg, SaveOptions{changePort: true})
	if err != nil {
		return nil, err
	}
	return &PortChange{lease, next, i, p.InvocationID, s}, nil
}

func (s *Service) ResumePortChange(ctx context.Context, id, revision, invocation string) (*PortChange, error) {
	i, err := s.Get(ctx, id)
	if err != nil {
		return nil, err
	}
	old := i
	old.CurrentRevisionID = revision
	old.Config, err = s.revisionConfig(ctx, id, revision)
	if err != nil {
		return nil, err
	}
	var keys ResourceKeys
	keys.add(i)
	keys.add(old)
	lease, err := s.d.Locker.Acquire(keys, "退回原来的地址")
	if err != nil {
		return nil, err
	}
	return &PortChange{lease, i, old, invocation, s}, nil
}

func (c *PortChange) Restart(ctx context.Context) error {
	_, err := c.s.startLocked(ctx, c.Instance, true)
	return err
}

func (c *PortChange) StartAsync(ctx context.Context, id, revision string) (RuntimeStatus, error) {
	if id != c.Instance.ID || revision != "" && revision != c.Instance.CurrentRevisionID {
		return RuntimeStatus{}, ErrRevisionConflict
	}
	p, err := c.s.d.Manager.GetUnitProperties(ctx, c.Instance.UnitName)
	if err != nil {
		return RuntimeStatus{}, err
	}
	// systemd 对运行中的服务只发启动作业不会换掉监听旧端口的进程。
	restart := p.ActiveState == "active" || p.ActiveState == "reloading" || p.ActiveState == "activating" && p.MainPID != 0
	return c.s.submit(ctx, c.Instance, c.OpLease, true, restart, nil)
}

func (c *PortChange) WaitForAddress(ctx context.Context) error {
	// 已开启的转发入口要等读到原表才会交还地址。原进程还没停时排除它自己。
	wait, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	for {
		err := c.s.checkListenPort(wait, c.Instance, c.old.Config)
		var conflict *ConflictError
		if !errors.As(err, &conflict) {
			return err
		}
		select {
		case <-wait.Done():
			return wait.Err()
		case <-time.After(250 * time.Millisecond):
		}
	}
}

func (c *PortChange) Restore(ctx context.Context) error {
	next := c.Instance
	if next.CurrentRevisionID != c.old.CurrentRevisionID {
		next.Config = c.old.Config
		if err := c.s.apply(ctx, &next, SaveOptions{Summary: "回退至修订 " + c.old.CurrentRevisionID}, nil, "", ""); err != nil {
			return err
		}
	}
	p, err := c.s.d.Manager.GetUnitProperties(ctx, next.UnitName)
	if err != nil {
		return err
	}
	if p.InvocationID == c.invocation && unitRunning(p) {
		return nil
	}
	_, err = c.s.startLocked(ctx, next, true)
	return err
}

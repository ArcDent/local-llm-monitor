package forward

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"log"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"local-llm-monitor/internal/netlisten"
	"local-llm-monitor/internal/platform"
	"local-llm-monitor/internal/systemd"
)

type Options struct {
	Paths   Paths
	Version string
	Units   interface {
		GetUnitProperties(context.Context, string) (systemd.UnitProperties, error)
	}
}

var quiet = log.New(io.Discard, "", 0)

type view struct {
	*routes
	state             string
	bindErr, tableErr error
}

type binding struct {
	ln    net.Listener
	srv   *http.Server
	tab   atomic.Pointer[routes]
	dev   string
	index int
}

type service struct {
	resolver
	active   atomic.Int64
	mu       sync.Mutex
	current  view
	unknown  []UnknownModel
	lookup   netlisten.InterfaceLookup
	index    func(string) int
	bind     func(string, string) (net.Listener, error)
	public   *binding
	failed   chan error
	draining sync.WaitGroup
}

func Run(ctx context.Context, o Options) error {
	info, _ := os.Stat(o.Paths.Table)
	tab, err := ReadTable(o.Paths.Table)
	if err != nil {
		return err
	}
	path := o.Paths.Socket
	if err := platform.EnsurePrivateDir(filepath.Dir(path)); err != nil {
		return err
	}
	if st, err := os.Lstat(path); err == nil && st.Mode()&os.ModeSocket != 0 {
		if conn, e := net.DialTimeout("unix", path, time.Second); e == nil {
			conn.Close()
			return errors.New("转发入口已经在运行")
		}
		if err = os.Remove(path); err != nil {
			return fmt.Errorf("清理转发入口的旧状态套接字失败：%w", err)
		}
	}
	ln, err := net.Listen("unix", path)
	if err != nil {
		return fmt.Errorf("无法监听转发入口的状态套接字：%w", err)
	}
	defer ln.Close()
	if err = os.Chmod(path, 0600); err != nil {
		return fmt.Errorf("无法设置状态套接字权限：%w", err)
	}
	s := newService(o)
	return s.run(ctx, ln, tab, info)
}

func newService(o Options) *service {
	// 每次直连，避免复用上一个启动批次的连接和自动重发请求。
	tr := &http.Transport{DisableKeepAlives: true, DisableCompression: true, DialContext: (&net.Dialer{Timeout: 2 * time.Second}).DialContext}
	return &service{
		resolver: resolver{Options: o, proc: "/proc", groups: "/sys/fs/cgroup", transport: tr},
		bind:     netlisten.BindTCP, index: netlisten.InterfaceIndex, failed: make(chan error, 1),
	}
}

func (s *service) publish(v view) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.current = v
	s.unknown = slices.DeleteFunc(s.unknown, func(m UnknownModel) bool { return v.target(m.Model) != nil })
}

func (s *service) run(ctx context.Context, control net.Listener, tab Table, info os.FileInfo) error {
	var cancel context.CancelFunc
	s.stop, cancel = context.WithCancel(context.Background())
	defer cancel()
	slog.Info("启动转发入口", "version", s.Version, "revision", tab.Revision)
	var v view
	var retry, check <-chan time.Time
	apply := func() {
		old := s.public
		v.state, v.bindErr = s.listen(tab)
		if old != s.public {
			check = nil
			if s.public != nil && s.public.dev != "" {
				check = time.After(2 * time.Second)
			}
		}
		if s.public != nil {
			v.routes = s.public.tab.Load()
		} else {
			v.routes = &routes{Table: tab}
		}
		retry = nil
		if v.bindErr != nil {
			retry = time.After(2 * time.Second)
		}
		s.publish(v)
	}
	apply()
	status := s.serve(control, nil)
	defer func() {
		timer := time.AfterFunc(time.Minute, cancel)
		defer timer.Stop()
		if s.public != nil {
			s.drain(s.public)
		}
		s.drain(status)
		s.draining.Wait()
	}()
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case err := <-s.failed:
			return fmt.Errorf("转发入口意外停止监听：%w", err)
		case <-retry:
			apply()
		case <-check:
			if s.index(s.public.dev) == s.public.index {
				check = time.After(2 * time.Second)
				continue
			}
			s.drain(s.public)
			s.public, check = nil, nil
			v.state, v.bindErr = ListenWaiting, errors.New("Tailscale 网卡已变化，2 秒后重新监听")
			retry = time.After(2 * time.Second)
			s.publish(v)
		case <-tick.C:
			st, err := os.Stat(s.Paths.Table)
			if err == nil && info != nil && os.SameFile(info, st) && info.Size() == st.Size() && info.ModTime() == st.ModTime() {
				continue
			}
			info = st
			next, err := ReadTable(s.Paths.Table)
			if err != nil {
				if v.tableErr == nil || err.Error() != v.tableErr.Error() {
					slog.Error("沿用上一份转发表", "reason", err)
				}
				v.tableErr = err
				s.publish(v)
				continue
			}
			tab, v.tableErr = next, nil
			slog.Info("读取新转发表", "revision", tab.Revision)
			apply()
		}
	}
}

func (s *service) listen(tab Table) (string, error) {
	old := s.public
	var prev *routes
	if old != nil {
		prev = old.tab.Load()
		if prev.Listen == tab.Listen && prev.TLSCert == tab.TLSCert && prev.TLSKey == tab.TLSKey {
			old.tab.Store(&routes{Table: tab})
			return ListenOK, nil
		}
	}
	dev, tc, err := netlisten.Boundary(tab.Listen, tab.TLSCert, tab.TLSKey, s.lookup)
	var index int
	if dev != "" {
		index = s.index(dev)
		if index == 0 {
			err = syscall.ENODEV
		}
	}
	if err != nil && !errors.Is(err, syscall.EADDRNOTAVAIL) && !errors.Is(err, syscall.ENODEV) {
		return ListenError, err
	}
	if err == nil {
		if old != nil && netlisten.ListenOverlaps(prev.Listen, tab.Listen) {
			s.drain(old)
			s.public = nil
		}
		var ln net.Listener
		ln, err = s.bind(tab.Listen, dev)
		if err == nil {
			if tc != nil {
				ln = tls.NewListener(ln, tc)
			}
			b := s.serve(ln, &routes{Table: tab})
			b.dev, b.index = dev, index
			if s.public != nil {
				s.drain(old)
			}
			s.public = b
			slog.Info("转发入口开始监听", "listen", tab.Listen)
			return ListenOK, nil
		}
		if old != nil && s.public == nil {
			if _, restore := s.listen(prev.Table); restore != nil {
				err = errors.Join(err, fmt.Errorf("无法恢复原监听：%w", restore))
			}
		}
	}
	return ListenWaiting, fmt.Errorf("暂时无法监听 %s，2 秒后重试：%w", tab.Listen, err)
}

func (s *service) serve(ln net.Listener, tab *routes) *binding {
	b := &binding{ln: ln, srv: &http.Server{
		Handler: http.HandlerFunc(s.status), ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 2 * time.Minute,
		DisableGeneralOptionsHandler: true, ErrorLog: quiet,
	}}
	if tab != nil {
		b.tab.Store(tab)
		b.srv.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { s.handle(w, r, b.tab.Load()) })
	}
	go func() {
		if err := b.srv.Serve(ln); !errors.Is(err, http.ErrServerClosed) && !errors.Is(err, net.ErrClosed) {
			select {
			case s.failed <- err:
			case <-s.stop.Done():
			}
		}
	}()
	return b
}

func (s *service) drain(b *binding) {
	b.ln.Close()
	b.srv.SetKeepAlivesEnabled(false)
	s.draining.Go(func() {
		b.srv.Shutdown(s.stop)
		if s.stop.Err() != nil {
			b.srv.Close()
		}
	})
}

func (s *service) statuses(ctx context.Context, targets []Target) []TargetStatus {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	out := make([]TargetStatus, len(targets))
	type result struct {
		index  int
		status TargetStatus
	}
	done := make(chan result, len(targets))
	for i, t := range targets {
		out[i] = TargetStatus{InstanceID: t.InstanceID, State: TargetError, Reason: "核对生产实例超时，请重试"}
		go func() {
			done <- result{i, s.resolve(ctx, t).TargetStatus}
		}()
	}
	for range targets {
		select {
		case res := <-done:
			out[res.index] = res.status
		case <-ctx.Done():
			return out
		}
	}
	return out
}

func (s *service) status(w http.ResponseWriter, r *http.Request) {
	if r.Method != "GET" || r.URL.Path != "/status" {
		http.Error(w, "状态套接字只支持 GET /status", 404)
		return
	}
	s.mu.Lock()
	v, unknown := s.current, append([]UnknownModel{}, s.unknown...)
	s.mu.Unlock()
	_, keyErr := v.keys.read(v.KeyFile)
	var reason string
	if err := errors.Join(v.tableErr, v.bindErr, keyErr); err != nil {
		reason = strings.ReplaceAll(err.Error(), "\n", "；")
	}
	writeJSON(w, 200, Status{
		Version: s.Version, Revision: v.Revision, Listen: v.Listen, State: v.state, Reason: reason,
		Active: int(s.active.Load()), Targets: s.statuses(r.Context(), v.Targets), UnknownModels: unknown,
	})
}

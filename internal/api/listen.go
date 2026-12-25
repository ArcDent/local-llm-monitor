package api

import (
	"context"
	"errors"
	"io"
	"log"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"local-llm-monitor/internal/netlisten"
)

type candidate struct {
	Address string `json:"address"`
	Kind    string `json:"kind"`
	Device  string `json:"device"`
	prefix  netip.Prefix
	index   int
}

func physical(root, dev string) bool {
	dir := filepath.Join(root, dev)
	if _, err := os.Stat(filepath.Join(dir, "device")); err == nil {
		return true
	}
	if _, err := os.Stat(filepath.Join(dir, "bridge")); err != nil {
		if _, err := os.Stat(filepath.Join(dir, "bonding")); err != nil {
			return false
		}
	}
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if child, ok := strings.CutPrefix(e.Name(), "lower_"); ok && physical(root, child) {
			return true
		}
	}
	return false
}

func candidates() []candidate {
	out := []candidate{}
	devices, _ := net.Interfaces()
	for _, dev := range devices {
		if dev.Flags&net.FlagUp == 0 {
			continue
		}
		addrs, _ := dev.Addrs()
		for _, addr := range addrs {
			p, err := netip.ParsePrefix(addr.String())
			if err != nil {
				continue
			}
			ip := p.Addr()
			c := candidate{Address: ip.String(), Device: dev.Name, prefix: p, index: dev.Index}
			switch {
			case ip.IsLoopback():
				c.Kind = "local"
			case netlisten.IsTailscaleInterface(dev.Name, ip):
				c.Kind = "tailscale"
			case ip.Is4() && ip.IsPrivate() && physical("/sys/class/net", dev.Name):
				c.Kind = "lan"
			default:
				continue
			}
			out = append(out, c)
		}
	}
	return out
}
func (c candidate) allows(ip netip.Addr) bool {
	switch c.Kind {
	case "local":
		return ip.IsLoopback()
	case "tailscale":
		return netlisten.IsTailscaleInterface(c.Device, ip)
	case "lan":
		return ip.Is4() && ip.IsPrivate() && c.prefix.Contains(ip)
	}
	return false
}

type listener struct {
	Address  string `json:"address"`
	State    string `json:"state"`
	Reason   string `json:"reason"`
	endpoint string
	device   candidate
	ln       net.Listener
	ready    chan net.Conn
	pending  chan struct{}
	srv      *http.Server
}

func (l *listener) Accept() (net.Conn, error) {
	if c := <-l.ready; c != nil {
		return c, nil
	}
	return nil, net.ErrClosed
}
func (s *Server) accept(l *listener) {
	ctx, cancel := context.WithCancel(context.Background())
	var waiting sync.WaitGroup
	defer close(l.ready)
	defer waiting.Wait()
	defer cancel()
	for {
		c, err := l.ln.Accept()
		if err != nil {
			return
		}
		if peer, ok := c.RemoteAddr().(*net.TCPAddr); ok && l.device.allows(peer.AddrPort().Addr().Unmap()) {
			select {
			case l.pending <- struct{}{}:
				waiting.Go(func() { s.classify(ctx, c, l) })
				continue
			default:
			}
		}
		c.Close()
	}
}
func (l *listener) Close() error   { return l.ln.Close() }
func (l *listener) Addr() net.Addr { return l.ln.Addr() }

func (s *Server) start(ip, addr string, c candidate) *listener {
	l := &listener{Address: ip, endpoint: addr, device: c, State: "waiting", Reason: "网卡还没就绪，管理 API 每 2 秒重试"}
	if c.index == 0 {
		return l
	}
	dev := c.Device
	if c.Kind == "local" {
		dev = ""
	}
	ln, err := netlisten.BindStrict(addr, dev)
	if err != nil {
		switch {
		case errors.Is(err, syscall.EADDRINUSE):
			l.Reason = "端口正在使用，管理 API 每 2 秒重试"
		case errors.Is(err, syscall.EADDRNOTAVAIL), errors.Is(err, syscall.ENODEV):
		default:
			l.State, l.Reason = "error", "管理 API 无法绑定网卡或端口，请检查服务权限或换一个地址"
		}
		return l
	}
	if dev != "" && netlisten.InterfaceIndex(dev) != c.index {
		ln.Close()
		return l
	}
	l.ln, l.State, l.Reason = ln, "listening", ""
	// net/http 会在 MaxHeaderBytes 外再给读取缓冲区留 4 KiB。
	l.srv = &http.Server{Handler: s.handler(addr), MaxHeaderBytes: 60 << 10, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: time.Minute, ErrorLog: log.New(io.Discard, "", 0)}
	s.serve(l)
	return l
}
func (s *Server) serve(l *listener) {
	l.srv.DisableGeneralOptionsHandler = true
	s.tlsOnce.Do(func() {
		path := filepath.Join(s.Entry.Paths.SecretsDir, "api-tls.key")
		if err := s.initTLS(path); err != nil {
			slog.Warn("管理 API 的加密私钥不能用，手机暂时连不上。请检查文件归属和权限，或者删掉它再重启，之后手机要重新核对", "文件路径", path, "原因", err)
		}
	})
	l.pending = make(chan struct{}, 256)
	l.ready = make(chan net.Conn)
	go s.accept(l)
	go func() {
		if err := l.srv.Serve(l); !errors.Is(err, http.ErrServerClosed) {
			s.mu.Lock()
			defer s.mu.Unlock()
			l.State, l.Reason = "error", "管理 API 监听中断，正在重试"
		}
	}()
}
func (s *Server) reconcile(cfg Config, choices []candidate) {
	available := map[string]candidate{}
	for _, c := range choices {
		available[c.Address] = c
	}
	pending := map[string]string{}
	for _, addr := range cfg.Listeners() {
		ip, _, _ := net.SplitHostPort(addr)
		pending[ip] = addr
	}
	for ip, l := range s.listeners {
		if l.State == "listening" && l.endpoint == pending[ip] && l.device == available[ip] {
			delete(pending, ip)
			continue
		}
		delete(s.listeners, ip)
		if l.srv != nil {
			l.Close()
			s.drains.Go(func() {
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				defer cancel()
				if l.srv.Shutdown(ctx) != nil {
					l.srv.Close()
				}
			})
		}
	}
	for ip, addr := range pending {
		s.listeners[ip] = s.start(ip, addr, available[ip])
	}
}
func (s *Server) Run(ctx context.Context) {
	t := time.NewTicker(2 * time.Second)
	defer t.Stop()
	for {
		s.mu.Lock()
		if ctx.Err() != nil {
			s.closed = true
			s.reconcile(Config{}, nil)
			s.mu.Unlock()
			s.drains.Wait()
			return
		}
		if cfg, err := Load(ctx, s.Store); err == nil && (cfg.Enabled || len(s.listeners) > 0) {
			s.reconcile(cfg, candidates())
		}
		s.mu.Unlock()
		select {
		case <-ctx.Done():
		case <-t.C:
		}
	}
}

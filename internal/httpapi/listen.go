package httpapi

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

type RemoteConfig struct {
	Enabled      bool     `json:"enabled"`
	Listen       string   `json:"listen"`
	AllowedHosts []string `json:"allowed_hosts"`
	TLSCert      string   `json:"tls_cert"`
	TLSKey       string   `json:"tls_key"`
}
type InterfaceLookup func(netip.Addr) (string, error)

var tail4 = netip.MustParsePrefix("100.64.0.0/10")
var tail6 = netip.MustParsePrefix("fd7a:115c:a1e0::/48")
var needTLS = errors.New("这个地址的流量不加密，需要先配 TLS 证书")

func tailIP(ip netip.Addr) bool { return tail4.Contains(ip) || tail6.Contains(ip) }
func IsTailscaleInterface(name string, ip netip.Addr) bool {
	return strings.HasPrefix(name, "tailscale") && tailIP(ip)
}

func interfaceFor(ip netip.Addr) (string, error) {
	devs, err := net.Interfaces()
	if err != nil {
		return "", err
	}
	for _, dev := range devs {
		addrs, err := dev.Addrs()
		if err != nil {
			return "", err
		}
		for _, a := range addrs {
			if prefix, err := netip.ParsePrefix(a.String()); err == nil && prefix.Addr().Unmap() == ip {
				return dev.Name, nil
			}
		}
	}
	return "", syscall.EADDRNOTAVAIL
}

func ValidateRemoteListen(cfg RemoteConfig, ifaces InterfaceLookup) error {
	_, _, err := boundary(cfg, ifaces)
	return err
}

func boundary(cfg RemoteConfig, lookup InterfaceLookup) (string, *tls.Config, error) {
	ap, err := netip.ParseAddrPort(cfg.Listen)
	if err != nil || ap.Port() == 0 || ap.Addr().Zone() != "" || ap.Addr().Is4In6() {
		return "", nil, errors.New("请指定监听 IP 和端口")
	}
	if cfg.TLSCert != "" || cfg.TLSKey != "" {
		pair, err := tls.LoadX509KeyPair(cfg.TLSCert, cfg.TLSKey)
		if err != nil {
			return "", nil, needTLS
		}
		return "", &tls.Config{Certificates: []tls.Certificate{pair}, MinVersion: tls.VersionTLS12}, nil
	}
	ip := ap.Addr()
	if ip.IsLoopback() {
		return "", nil, nil
	}
	if !tailIP(ip) {
		return "", nil, needTLS
	}
	if lookup == nil {
		lookup = interfaceFor
	}
	dev, err := lookup(ip)
	if err != nil {
		return "", nil, err
	}
	if !IsTailscaleInterface(dev, ip) {
		return "", nil, needTLS
	}
	return dev, nil, nil
}

func routeFor(ip netip.Addr) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	b, err := exec.CommandContext(ctx, "ip", "-j", "route", "get", ip.String()).Output()
	if err != nil {
		return "", err
	}
	var hops []struct{ Dev string }
	if json.Unmarshal(b, &hops) != nil || len(hops) != 1 {
		return "", needTLS
	}
	return hops[0].Dev, nil
}

func allowPeer(addr net.Addr, dev string, route InterfaceLookup) bool {
	peer, ok := addr.(*net.TCPAddr)
	if !ok {
		return false
	}
	ip := peer.AddrPort().Addr().Unmap()
	if !IsTailscaleInterface(dev, ip) {
		return false
	}
	if route == nil {
		return true
	}
	out, err := route(ip)
	return err == nil && out == dev
}

type tailListener struct {
	net.Listener
	dev   string
	route InterfaceLookup
}

func (l tailListener) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		if allowPeer(c.RemoteAddr(), l.dev, l.route) {
			return c, nil
		}
		c.Close()
	}
}

var bindDevice func(string, syscall.RawConn) error

func bindTCP(addr, dev string) (net.Listener, error) {
	var lc net.ListenConfig
	route := InterfaceLookup(routeFor)
	if dev != "" && bindDevice != nil {
		lc.Control = func(_, _ string, c syscall.RawConn) error {
			err := bindDevice(dev, c)
			if errors.Is(err, syscall.EPERM) || errors.Is(err, syscall.EACCES) {
				return nil
			}
			if err == nil {
				route = nil
			}
			return err
		}
	}
	network := "tcp"
	if ap, err := netip.ParseAddrPort(addr); err == nil && ap.Addr().Is4() {
		network = "tcp4"
	}
	l, err := lc.Listen(context.Background(), network, addr)
	if err != nil || dev == "" {
		return l, err
	}
	return tailListener{l, dev, route}, nil
}

type DualListener struct {
	mu            sync.Mutex
	local, remote *http.Server
	remoteLn      net.Listener
	remoteCfg     RemoteConfig
	remoteGen     uint64
	remoteHandler http.Handler
	draining      map[*http.Server]bool
	timer         *time.Timer
	status        string
	retry         time.Duration
	lookup        InterfaceLookup
	bind          func(string, string) (net.Listener, error)
}

func (d *DualListener) Status() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.statusLocked()
}

func (d *DualListener) statusLocked() string {
	if d.status == "" {
		return "disabled"
	}
	return d.status
}

func serve(l net.Listener, h http.Handler) *http.Server {
	s := &http.Server{ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, IdleTimeout: time.Minute, ErrorLog: log.New(io.Discard, "", 0)}
	streams, stop := context.WithCancel(context.Background())
	s.RegisterOnShutdown(stop)
	s.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 切换监听时只通知旧实时推送退出，普通请求仍可写完响应。
		if r.URL.Path == "/api/events" {
			ctx, cancel := context.WithCancel(r.Context())
			defer cancel()
			stopWatching := context.AfterFunc(streams, cancel)
			defer stopWatching()
			r = r.WithContext(ctx)
		}
		h.ServeHTTP(w, r)
	})
	go s.Serve(l)
	return s
}

func (d *DualListener) Start(port int, h http.Handler) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.bind == nil {
		d.bind = bindTCP
	}
	if d.retry == 0 {
		d.retry = time.Second
	}
	l, err := d.bind("127.0.0.1:"+strconv.Itoa(port), "")
	if err != nil {
		return err
	}
	d.local = serve(l, h)
	return nil
}

func (d *DualListener) stopRetry() {
	d.remoteGen++
	if d.timer != nil {
		d.timer.Stop()
		d.timer = nil
	}
}

func (d *DualListener) Close() {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.stopRetry()
	if d.remote != nil {
		d.remoteLn.Close()
		d.remote.Close()
	}
	d.remote, d.remoteLn, d.remoteHandler = nil, nil, nil
	for srv := range d.draining {
		srv.Close()
	}
	if d.local != nil {
		d.local.Close()
		d.local = nil
	}
	d.status = "disabled"
}

func (d *DualListener) SetRemote(cfg RemoteConfig, h http.Handler) error {
	d.mu.Lock()
	pending, err := d.prepareRemote(cfg)
	if err != nil && d.local != nil && d.remote == nil && d.timer == nil {
		d.status = "error"
	}
	old, err := d.finishRemote(pending, cfg, h, err)
	d.mu.Unlock()
	d.drain(old)
	return err
}

func (d *DualListener) drain(old *http.Server) {
	if old == nil {
		return
	}
	old.SetKeepAlivesEnabled(false)
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if old.Shutdown(ctx) != nil {
			old.Close()
		}
		d.mu.Lock()
		delete(d.draining, old)
		d.mu.Unlock()
	}()
}

func listenOverlaps(oldAddr, newAddr string) bool {
	parse := func(addr string) (netip.AddrPort, error) {
		if strings.HasPrefix(addr, ":") {
			addr = "[::]" + addr
		}
		return netip.ParseAddrPort(addr)
	}
	a, err := parse(oldAddr)
	b, newErr := parse(newAddr)
	if err != nil || newErr != nil || a.Port() != b.Port() {
		return false
	}
	x, y := a.Addr().Unmap(), b.Addr().Unmap()
	// [::] 按双栈处理，0.0.0.0 只占用 IPv4。
	if x == y || x == netip.IPv6Unspecified() || y == netip.IPv6Unspecified() {
		return true
	}
	return x.Is4() && y.Is4() && (x.IsUnspecified() || y.IsUnspecified())
}

type remoteChange struct {
	ln     net.Listener
	paused bool
}

// 调用方持有 mu。写库期间保留旧配置、处理器和状态，不在试绑端口上启动 HTTP。
func (d *DualListener) prepareRemote(cfg RemoteConfig) (remoteChange, error) {
	var p remoteChange
	if d.local == nil {
		return p, net.ErrClosed
	}
	if cfg.Enabled {
		dev, tc, err := boundary(cfg, d.lookup)
		if err == nil {
			addr := netip.MustParseAddrPort(cfg.Listen).String()
			p.paused = d.remote != nil && listenOverlaps(d.remoteCfg.Listen, addr)
			if p.paused {
				d.remoteLn.Close()
			}
			p.ln, err = d.bind(addr, dev)
			if err == nil && tc != nil {
				p.ln = tls.NewListener(p.ln, tc)
			}
		}
		unavailable := errors.Is(err, syscall.EADDRNOTAVAIL) || errors.Is(err, syscall.ENODEV)
		if err != nil && (d.remote != nil || !unavailable) {
			return p, err
		}
	}
	d.stopRetry()
	return p, nil
}

// 调用方持有 mu，返回的旧服务在解锁后才执行 Shutdown。
func (d *DualListener) finishRemote(p remoteChange, cfg RemoteConfig, h http.Handler, err error) (*http.Server, error) {
	old := d.remote
	if err == nil {
		if old != nil && !p.paused {
			d.remoteLn.Close()
		}
		d.remoteCfg, d.remoteHandler = cfg, h
		d.publishRemote(p.ln, d.retry)
	} else {
		if p.ln != nil {
			p.ln.Close()
		}
		if p.paused {
			d.remote, d.remoteLn = nil, nil
			if restoreErr := d.restartRemote(d.retry); restoreErr != nil {
				err = errors.Join(err, fmt.Errorf("恢复原远程监听 %s 失败: %w", d.remoteCfg.Listen, restoreErr))
			}
		} else if d.status == "waiting_for_address" && d.timer == nil {
			d.publishRemote(nil, d.retry)
		}
	}
	if old == nil || old == d.remote {
		return nil, err
	}
	if d.draining == nil {
		d.draining = make(map[*http.Server]bool)
	}
	d.draining[old] = true
	return old, err
}

func (d *DualListener) restartRemote(delay time.Duration) error {
	p, err := d.prepareRemote(d.remoteCfg)
	if err != nil {
		d.status = "error"
		return err
	}
	d.publishRemote(p.ln, delay)
	return nil
}

func (d *DualListener) publishRemote(ln net.Listener, delay time.Duration) {
	d.remote, d.remoteLn = nil, ln
	switch {
	case !d.remoteCfg.Enabled:
		d.remoteHandler = nil
		d.status = "disabled"
	case ln != nil:
		d.remote = serve(ln, d.remoteHandler)
		d.status = "listening"
	default:
		d.status = "waiting_for_address"
		gen := d.remoteGen
		d.timer = time.AfterFunc(delay, func() {
			d.mu.Lock()
			defer d.mu.Unlock()
			if gen != d.remoteGen {
				return
			}
			d.timer = nil
			d.restartRemote(min(delay*2, time.Minute))
		})
	}
}

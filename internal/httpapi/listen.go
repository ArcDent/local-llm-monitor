package httpapi

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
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
	l, err := lc.Listen(context.Background(), "tcp", addr)
	if err != nil || dev == "" {
		return l, err
	}
	return tailListener{l, dev, route}, nil
}

type DualListener struct {
	mu            sync.Mutex
	local, remote *http.Server
	timer         *time.Timer
	status        string
	retry         time.Duration
	lookup        InterfaceLookup
	bind          func(string, string) (net.Listener, error)
}

func (d *DualListener) Status() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.status == "" {
		return "disabled"
	}
	return d.status
}

func serve(l net.Listener, h http.Handler) *http.Server {
	s := &http.Server{Handler: h, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, IdleTimeout: time.Minute, ErrorLog: log.New(io.Discard, "", 0)}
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

func (d *DualListener) stopRemote() {
	if d.timer != nil {
		d.timer.Stop()
		d.timer = nil
	}
	if d.remote != nil {
		d.remote.Close()
		d.remote = nil
	}
	d.status = "disabled"
}

func (d *DualListener) Close() {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.stopRemote()
	if d.local != nil {
		d.local.Close()
		d.local = nil
	}
}

func (d *DualListener) SetRemote(cfg RemoteConfig, h http.Handler) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.local == nil {
		return net.ErrClosed
	}
	d.stopRemote()
	if !cfg.Enabled {
		return nil
	}
	return d.startRemote(cfg, h, d.retry)
}

func (d *DualListener) startRemote(cfg RemoteConfig, h http.Handler, delay time.Duration) error {
	dev, tc, err := boundary(cfg, d.lookup)
	var l net.Listener
	if err == nil {
		l, err = d.bind(cfg.Listen, dev)
	}
	if errors.Is(err, syscall.EADDRNOTAVAIL) || errors.Is(err, syscall.ENODEV) {
		d.status = "waiting_for_address"
		var timer *time.Timer
		timer = time.AfterFunc(delay, func() {
			d.mu.Lock()
			defer d.mu.Unlock()
			if d.timer == timer {
				d.startRemote(cfg, h, min(delay*2, time.Minute))
			}
		})
		d.timer = timer
		return nil
	}
	if err != nil {
		d.status = "error"
		return err
	}
	if tc != nil {
		l = tls.NewListener(l, tc)
	}
	d.remote = serve(l, h)
	d.status = "listening"
	return nil
}

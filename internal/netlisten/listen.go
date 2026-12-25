// Package netlisten 让 WebUI 和转发入口共用同一套明文监听限制。
package netlisten

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"net"
	"net/netip"
	"os/exec"
	"strings"
	"syscall"
	"time"
)

type InterfaceLookup func(netip.Addr) (string, error)

var tail4 = netip.MustParsePrefix("100.64.0.0/10")
var tail6 = netip.MustParsePrefix("fd7a:115c:a1e0::/48")
var NeedTLS = errors.New("这个地址的流量不加密，需要先配 TLS 证书")

func IsTailscaleIP(ip netip.Addr) bool { return tail4.Contains(ip) || tail6.Contains(ip) }
func IsTailscaleInterface(name string, ip netip.Addr) bool {
	return strings.HasPrefix(name, "tailscale") && IsTailscaleIP(ip)
}

// 同名网卡重建后，旧监听绑定的编号不再有效。查不到网卡时返回 0。
func InterfaceIndex(name string) int {
	dev, err := net.InterfaceByName(name)
	if err != nil {
		return 0
	}
	return dev.Index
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

func Boundary(addr, cert, key string, lookup InterfaceLookup) (string, *tls.Config, error) {
	ap, err := netip.ParseAddrPort(addr)
	if err != nil || ap.Port() == 0 || ap.Addr().Zone() != "" || ap.Addr().Is4In6() {
		return "", nil, errors.New("请指定监听 IP 和端口")
	}
	if cert != "" || key != "" {
		pair, err := tls.LoadX509KeyPair(cert, key)
		if err != nil {
			return "", nil, NeedTLS
		}
		return "", &tls.Config{Certificates: []tls.Certificate{pair}, MinVersion: tls.VersionTLS12}, nil
	}
	ip := ap.Addr()
	if ip.IsLoopback() {
		return "", nil, nil
	}
	if !IsTailscaleIP(ip) {
		return "", nil, NeedTLS
	}
	if lookup == nil {
		lookup = interfaceFor
	}
	dev, err := lookup(ip)
	if err != nil {
		return "", nil, err
	}
	if !IsTailscaleInterface(dev, ip) {
		return "", nil, NeedTLS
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
		return "", NeedTLS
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

// BindStrict 要求内核把入站连接限制在指定网卡，不用回程路由代替。
func BindStrict(addr, dev string) (net.Listener, error) {
	var lc net.ListenConfig
	if dev != "" {
		if bindDevice == nil {
			return nil, syscall.ENOTSUP
		}
		lc.Control = func(_, _ string, c syscall.RawConn) error { return bindDevice(dev, c) }
	}
	return lc.Listen(context.Background(), "tcp", addr)
}

func BindTCP(addr, dev string) (net.Listener, error) {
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

func ListenOverlaps(oldAddr, newAddr string) bool {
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

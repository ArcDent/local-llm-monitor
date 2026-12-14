package httpapi

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/pem"
	"math/big"
	"net"
	"net/http"
	"net/netip"
	"os"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func TestRemoteBoundary(t *testing.T) {
	lookup := func(netip.Addr) (string, error) { return "tailscale0", nil }
	for _, tc := range []struct {
		addr    string
		allowed bool
	}{{"100.64.0.10:8765", true}, {"[fd7a:115c:a1e0::2]:80", true}, {"127.0.0.2:80", true}, {"192.168.1.10:80", false}, {"100.128.0.1:80", false}, {"[fd7a:115c:a1e1::1]:80", false}} {
		err := ValidateRemoteListen(RemoteConfig{Listen: tc.addr}, lookup)
		if (err == nil) != tc.allowed || err != nil && !strings.Contains(err.Error(), "这个地址的流量不加密，需要先配 TLS 证书") {
			t.Fatal(tc, err)
		}
	}
	if ValidateRemoteListen(RemoteConfig{Listen: "100.64.0.10:80"}, func(netip.Addr) (string, error) { return "eth0", nil }) == nil {
		t.Fatal("非 Tailscale 网卡")
	}
	if ValidateRemoteListen(RemoteConfig{Listen: "192.168.0.1:443", TLSCert: "missing", TLSKey: "missing"}, lookup) == nil {
		t.Fatal("证书不存在")
	}
	for _, tc := range []struct {
		ip, dev string
		ok      bool
	}{{"100.65.1.1", "tailscale0", true}, {"100.65.1.1", "eth0", false}, {"100.65.1.1", "tailscale1", false}, {"192.168.0.1", "tailscale0", false}, {"fd7a:115c:a1e0::1", "tailscale0", true}} {
		if allowPeer(&net.TCPAddr{IP: net.ParseIP(tc.ip)}, "tailscale0", func(netip.Addr) (string, error) { return tc.dev, nil }) != tc.ok {
			t.Fatal(tc)
		}
	}
}

type idleListener struct {
	net.Listener
	ctx    context.Context
	cancel context.CancelFunc
}

func (l idleListener) Accept() (net.Conn, error) { <-l.ctx.Done(); return nil, net.ErrClosed }
func (l idleListener) Close() error              { l.cancel(); return nil }
func TestRetry(t *testing.T) {
	var calls, checks atomic.Int32
	var local context.Context
	d := &DualListener{retry: 10 * time.Millisecond, lookup: func(netip.Addr) (string, error) {
		if checks.Add(1) == 1 {
			return "", syscall.EADDRNOTAVAIL
		}
		return "tailscale0", nil
	}, bind: func(addr, dev string) (net.Listener, error) {
		n := calls.Add(1)
		if n == 2 {
			return nil, syscall.EADDRNOTAVAIL
		}
		ctx, cancel := context.WithCancel(context.Background())
		if n == 1 {
			if addr != "127.0.0.1:8765" || dev != "" {
				t.Error(addr)
			}
			local = ctx
		} else if dev != "tailscale0" {
			t.Error(dev)
		}
		return idleListener{nil, ctx, cancel}, nil
	}}
	defer d.Close()
	if err := d.Start(8765, http.NotFoundHandler()); err != nil {
		t.Fatal(err)
	}
	if err := d.SetRemote(RemoteConfig{Enabled: true, Listen: "100.64.0.10:8765"}, http.NotFoundHandler()); err != nil || d.Status() != "waiting_for_address" {
		t.Fatal(err, d.Status())
	}
	deadline := time.Now().Add(time.Second)
	for d.Status() != "listening" && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if checks.Load() < 3 || calls.Load() != 3 || local.Err() != nil || d.Status() != "listening" {
		t.Fatal(checks.Load(), calls.Load(), d.Status())
	}
}

func TestRemoteCertificate(t *testing.T) {
	dir := t.TempDir()
	cfg := RemoteConfig{Listen: "192.168.0.1:443", TLSCert: dir + "/cert", TLSKey: dir + "/key"}
	pub, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: time.Now(), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, pub, key)
	if err != nil {
		t.Fatal(err)
	}
	priv, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	for file, block := range map[string]*pem.Block{cfg.TLSCert: {Type: "CERTIFICATE", Bytes: der}, cfg.TLSKey: {Type: "PRIVATE KEY", Bytes: priv}} {
		if err := os.WriteFile(file, pem.EncodeToMemory(block), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := ValidateRemoteListen(cfg, nil); err != nil {
		t.Fatal(err)
	}
	cfg.TLSKey = cfg.TLSCert
	if err := ValidateRemoteListen(cfg, nil); err == nil {
		t.Fatal("未核对证书与私钥")
	}
}

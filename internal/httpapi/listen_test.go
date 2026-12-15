package httpapi

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/netip"
	"os"
	"reflect"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"local-llm-monitor/internal/auth"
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

func testRemoteTLS(t *testing.T) RemoteConfig {
	t.Helper()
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
	return cfg
}

func TestRemoteCertificate(t *testing.T) {
	cfg := testRemoteTLS(t)
	if err := ValidateRemoteListen(cfg, nil); err != nil {
		t.Fatal(err)
	}
	cfg.TLSKey = cfg.TLSCert
	if err := ValidateRemoteListen(cfg, nil); err == nil {
		t.Fatal("未核对证书与私钥")
	}
}

func TestListenOverlaps(t *testing.T) {
	for _, tc := range []struct {
		a, b string
		want bool
	}{
		{"0.0.0.0:80", "127.0.0.1:80", true}, {"0.0.0.0:80", "[::1]:80", true},
		{"[::]:80", "[::1]:80", true}, {"[::]:80", "127.0.0.1:80", true}, {"[::]:80", "0.0.0.0:80", true},
		{":80", "[::1]:80", true}, {":80", "127.0.0.1:80", true}, {"[::]:81", ":80", false},
		{"[0:0:0:0:0:0:0:1]:80", "[::1]:80", true}, {"[::1]:80", "[::2]:80", false},
		{"127.0.0.1:80", "127.0.0.1:80", true}, {"127.0.0.1:80", "127.0.0.2:80", false},
		{"127.0.0.1:80", "[::1]:80", false}, {"0.0.0.0:80", "127.0.0.1:81", false},
	} {
		if listenOverlaps(tc.a, tc.b) != tc.want || listenOverlaps(tc.b, tc.a) != tc.want {
			t.Error(tc)
		}
	}
}

func TestRemoteOverlapRebindAndRollback(t *testing.T) {
	h := http.NotFoundHandler()
	var active context.Context
	failNext := false
	d := &DualListener{bind: func(addr, _ string) (net.Listener, error) {
		ctx, cancel := context.WithCancel(t.Context())
		if addr != "127.0.0.1:8765" {
			if active != nil && active.Err() == nil {
				t.Error("试绑前未释放旧监听", addr)
			}
			if failNext {
				failNext = false
				cancel()
				return nil, syscall.EADDRINUSE
			}
			active = ctx
		}
		return idleListener{nil, ctx, cancel}, nil
	}}
	defer d.Close()
	if err := d.Start(8765, h); err != nil {
		t.Fatal(err)
	}
	cfg := testRemoteTLS(t)
	cfg.Enabled, cfg.Listen = true, "0.0.0.0:9443"
	if err := d.SetRemote(cfg, h); err != nil {
		t.Fatal(err)
	}
	for _, addr := range []string{"[::1]:9443", "0.0.0.0:9443", "127.0.0.1:9443", "[::]:9443", "[::1]:9443"} {
		old, previous := active, cfg.Listen
		failNext = true
		cfg.Listen = addr
		if err := d.SetRemote(cfg, h); err == nil || old.Err() == nil || active.Err() != nil || d.remoteCfg.Listen != previous || d.Status() != "listening" {
			t.Fatal("绑定失败未恢复原监听", previous, addr, err)
		}
		if err := d.SetRemote(cfg, h); err != nil || d.remoteCfg.Listen != addr || active.Err() != nil {
			t.Fatal(addr, err)
		}
	}
}

func loopbackListener(t *testing.T) net.Listener {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	return l
}

type pipeListener struct {
	idleListener
	incoming chan net.Conn
}

func (l pipeListener) Accept() (net.Conn, error) {
	select {
	case <-l.ctx.Done():
		return nil, net.ErrClosed
	case c := <-l.incoming:
		return c, nil
	}
}

func TestRemoteReconfigureOverTCP(t *testing.T) { checkRemoteChanges(t, true) }
func TestRemoteCloseInFlight(t *testing.T)      { checkRemoteChanges(t, false) }

func checkRemoteChanges(t *testing.T, tcp bool) {
	a := testAPI(t)
	ctx := t.Context()
	transport := &http.Transport{DisableKeepAlives: true}
	client := &http.Client{Timeout: 3 * time.Second, Transport: transport}
	addr, next := "127.0.0.1:9091", "127.0.0.1:9092"
	var failNext atomic.Bool
	a.listeners.bind = func(addr, dev string) (net.Listener, error) {
		if failNext.Swap(false) {
			return nil, syscall.EADDRINUSE
		}
		if tcp {
			return bindTCP(addr, dev)
		}
		c, cancel := context.WithCancel(ctx)
		return pipeListener{idleListener{nil, c, cancel}, make(chan net.Conn)}, nil
	}
	if err := a.Start(ctx, 0); err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	if tcp {
		first := loopbackListener(t)
		addr = first.Addr().String()
		first.Close()
	} else {
		transport.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
			a.listeners.mu.Lock()
			l, ok := a.listeners.remoteLn.(pipeListener)
			a.listeners.mu.Unlock()
			if !ok {
				return nil, net.ErrClosed
			}
			server, client := net.Pipe()
			select {
			case l.incoming <- server:
				return client, nil
			case <-ctx.Done():
				server.Close()
				client.Close()
				return nil, ctx.Err()
			}
		}
	}
	cfg := RemoteConfig{Enabled: true, Listen: addr}
	token, err := a.ConfigureRemote(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	s, bearer, err := a.Auth.LoginWithToken(ctx, auth.Remote, token)
	if err != nil {
		t.Fatal(err)
	}

	post := func(change RemoteConfig, status int) {
		t.Helper()
		body, _ := json.Marshal(change)
		base := "http://" + addr
		req, err := http.NewRequestWithContext(ctx, "POST", base+"/api/settings/remote", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Origin", base)
		req.Header.Set("Authorization", "Bearer "+bearer)
		req.Header.Set("X-CSRF-Token", a.Auth.IssueCSRF(s.ID))
		resp, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		data, err := io.ReadAll(resp.Body)
		var result struct {
			Config RemoteConfig
			Status string
		}
		if err != nil || resp.StatusCode != status || json.Unmarshal(data, &result) != nil || bytes.Contains(data, []byte(token)) {
			t.Fatalf("远程配置响应不完整或状态不符：%d %v", resp.StatusCode, err)
		}
		if status == 200 && (result.Status != a.listeners.Status() || !reflect.DeepEqual(result.Config, change)) {
			t.Fatalf("返回配置不符：%+v", result)
		}
	}
	old := a.listeners.remote
	post(RemoteConfig{Enabled: true, Listen: addr, TLSCert: "missing"}, 400)
	if tcp {
		occupied := loopbackListener(t)
		next = occupied.Addr().String()
		post(RemoteConfig{Enabled: true, Listen: next}, 400)
		occupied.Close()
	} else {
		failNext.Store(true)
		post(RemoteConfig{Enabled: true, Listen: next}, 400)
	}
	if old != a.listeners.remote || a.listeners.Status() != "listening" {
		t.Fatal("非法配置或异址绑定失败不应更换旧监听")
	}
	cfg.AllowedHosts = []string{"monitor.test"}
	failNext.Store(true)
	post(cfg, 400)
	if a.listeners.Status() != "listening" || a.listeners.remoteCfg.AllowedHosts != nil {
		t.Fatal("同址绑定失败未恢复旧配置")
	}
	post(cfg, 200)
	ticket, _, err := a.Auth.IssueSSETicket(s)
	if err != nil {
		t.Fatal(err)
	}
	stream, err := client.Get("http://" + addr + "/api/events?ticket=" + ticket)
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Body.Close()
	if stream.StatusCode != 200 {
		t.Fatal(stream.StatusCode)
	}
	cfg.Listen = next
	post(cfg, 200)
	if _, err = io.ReadAll(stream.Body); err != nil {
		t.Fatalf("旧实时推送未正常结束：%v", err)
	}
	checkClosed := func() {
		t.Helper()
		if !tcp {
			return
		}
		if c, err := net.DialTimeout("tcp", addr, time.Second); err == nil {
			c.Close()
			t.Fatal("旧端口仍在接收连接")
		}
	}
	checkClosed()
	addr = cfg.Listen
	post(RemoteConfig{}, 200)
	checkClosed()
}

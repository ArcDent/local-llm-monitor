package api

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"testing"
	"testing/synctest"
	"time"

	"local-llm-monitor/internal/instance"
)

func TestPhysicalDevicesAndSources(t *testing.T) {
	root := t.TempDir()
	for _, path := range []string{"eno1/device", "eno2/device", "bond0/bonding", "bond0/lower_eno1", "bond0/lower_eno2", "br0/bridge", "br0/lower_bond0", "docker0/bridge", "docker0/lower_veth0", "veth0", "tun0"} {
		check(t, os.MkdirAll(filepath.Join(root, path), 0700))
	}
	for name, want := range map[string]bool{"eno1": true, "bond0": true, "br0": true, "docker0": false, "veth0": false, "tun0": false} {
		if physical(root, name) != want {
			t.Error(name)
		}
	}
	lan := candidate{Kind: "lan", prefix: netip.MustParsePrefix("192.168.7.1/24")}
	for ip, want := range map[string]bool{"192.168.7.5": true, "192.168.6.5": false, "10.0.1.1": false, "172.17.0.3": false, "100.64.0.1": false, "::1": false, "fd01::1": false, "203.0.113.4": false} {
		if lan.allows(netip.MustParseAddr(ip)) != want {
			t.Error(ip)
		}
	}
	tail := candidate{Kind: "tailscale", Device: "tailscale0"}
	for ip, want := range map[string]bool{"100.64.0.7": true, "fd7a:115c:a1e0::2": true, "10.0.0.2": false, "127.0.0.1": false} {
		if tail.allows(netip.MustParseAddr(ip)) != want {
			t.Error(ip)
		}
	}
	local := candidate{Kind: "local"}
	if !local.allows(netip.MustParseAddr("::1")) || local.allows(netip.MustParseAddr("192.168.7.4")) {
		t.Fatal("本机地址只应接收回环连接")
	}
}

func TestSettingsAndConflicts(t *testing.T) {
	s, _ := fixture(t)
	h := s.Control()
	status := func() object { return expect(t, call(h, "GET", settingsPath, "", "", "ctl"), 200, "") }
	initial := status()
	if cfg := initial["config"].(object); cfg["port"] != float64(8766) || cfg["enabled"] != false || len(initial["keys"].([]any)) != 0 || len(initial["listeners"].([]any)) != 0 {
		t.Fatal(initial)
	}
	check(t, s.Store.SetSetting(t.Context(), "forward", `{"enabled":true,"listen":"127.0.0.1:9999"}`))
	save := func(c Config, want int, code string) object {
		t.Helper()
		data, err := json.Marshal(object{"config": c})
		check(t, err)
		return expect(t, call(h, "PUT", settingsPath, string(data), "", "ctl"), want, code)
	}
	for _, addr := range []string{"0.0.0.0", "::", "::ffff:127.0.0.1", "example.com", "192.0.2.2", "fc00::1", "fe80::2%eth0"} {
		save(Config{true, 8766, []string{addr}}, 400, "bad_request")
	}
	for _, port := range []int{8765, 8777, 8123, 9999} {
		save(Config{true, port, []string{"127.0.0.1"}}, 409, "conflict")
	}
	if status()["config"].(object)["enabled"] != false {
		t.Fatal("冲突后不应更改配置")
	}
	c := Config{true, 8766, []string{"100.127.254.253"}}
	v := save(c, 200, "")
	if l := v["listeners"].([]any)[0].(object); l["state"] != "waiting" || l["address"] != c.Addresses[0] {
		t.Fatal(l)
	}
	saved, err := Load(t.Context(), s.Store)
	check(t, err)
	if fmt.Sprint(saved.Listeners()) != "[100.127.254.253:8766]" {
		t.Fatal(saved)
	}
	c.Enabled = false
	if len(save(c, 200, "")["listeners"].([]any)) != 0 {
		t.Fatal("关闭时还有监听")
	}
}

func TestListenerReconcile(t *testing.T) {
	s, _ := fixture(t)
	token, _ := issue(t, s, "test", "read")
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	check(t, err)
	defer ln.Close()
	port := ln.Addr().(*net.TCPAddr).Port
	const ip = "127.0.0.1"
	c := Config{true, port, []string{ip}}
	choices := candidates()
	apply := func() *listener {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.reconcile(c, choices)
		return s.listeners[ip]
	}
	if apply().State != "waiting" {
		t.Fatal("端口已占用，应当等待")
	}
	check(t, ln.Close())
	first := apply()
	if first == nil || first.State != "listening" {
		t.Fatal("端口释放后没有开始监听")
	}
	if first.srv.ReadHeaderTimeout != 10*time.Second || first.srv.MaxHeaderBytes > 64<<10 || first.srv.ReadTimeout != 0 || first.srv.WriteTimeout != 0 {
		t.Fatal("请求头限制不对")
	}
	c.Addresses = append(c.Addresses, "100.127.254.253")
	if apply() != first {
		t.Fatal("增加另一个地址时重启了旧监听")
	}
	tr := &http.Transport{}
	defer tr.CloseIdleConnections()
	req, err := http.NewRequestWithContext(t.Context(), "GET", "http://"+first.endpoint+"/api/v1/info", nil)
	check(t, err)
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := tr.RoundTrip(req)
	check(t, err)
	resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatal(resp.StatusCode)
	}
	for i := range choices {
		if choices[i].Address == ip {
			choices[i].index++
		}
	}
	if next := apply(); next == first || next.State != "listening" {
		t.Fatal("网卡编号变更后没有重建监听")
	}
	choices = nil
	if apply().State != "waiting" {
		t.Fatal("网卡消失后没有等待")
	}
	choices = candidates()
	if apply().State != "listening" {
		t.Fatal("网卡恢复后没有监听")
	}
	c.Enabled = false
	if apply() != nil {
		t.Fatal("关闭后仍在监听")
	}
}

func TestOptionsUsesAPIHandler(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s, _ := fixture(t)
		_, dial := servePipes(t, s)
		c := dial()
		start := time.Now()
		check(t, c.SetDeadline(start.Add(16*time.Second)))
		_, err := io.WriteString(c, "OPTIONS * HTTP/1.1\r\nHost: "+address+"\r\nContent-Length: 2\r\n\r\n{")
		check(t, err)
		resp, err := http.ReadResponse(bufio.NewReader(c), nil)
		check(t, err)
		resp.Body.Close()
		if resp.StatusCode != 404 || time.Since(start) != 15*time.Second {
			t.Fatal(resp.StatusCode, time.Since(start))
		}
		if _, err := c.Read(make([]byte, 1)); err != io.EOF {
			t.Fatal("未关闭超时连接", err)
		}
	})
}

func TestContinueAfterWriteDeadline(t *testing.T) {
	s, _ := fixture(t)
	h := s.Control()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	server, client := net.Pipe()
	defer client.Close()
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 模拟复用连接上一次响应留下的写截止时间。
		http.NewResponseController(w).SetWriteDeadline(time.Now().Add(-time.Second))
		h.ServeHTTP(w, r)
	})}
	defer srv.Close()
	go srv.Serve(&oneConn{conn: server, ctx: ctx, cancel: cancel})
	check(t, client.SetDeadline(time.Now().Add(3*time.Second)))
	_, err := io.WriteString(client, "POST /api/v1/instances/demo/stop HTTP/1.1\r\nHost: ctl\r\nExpect: 100-continue\r\nContent-Length: 2\r\n\r\n")
	check(t, err)
	r := bufio.NewReader(client)
	resp, err := http.ReadResponse(r, nil)
	check(t, err)
	if resp.StatusCode != 100 {
		t.Fatal(resp.StatusCode)
	}
	_, err = io.WriteString(client, "{}")
	check(t, err)
	resp, err = http.ReadResponse(r, nil)
	check(t, err)
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		t.Fatal(resp.StatusCode)
	}
}

func TestHandlerDeadlines(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s, _ := fixture(t)
		s.LaunchWithReservation = func(ctx context.Context, _ string, _ bool, _ func(context.Context, string, string) (instance.RuntimeStatus, error)) (instance.RuntimeStatus, error) {
			time.Sleep(time.Minute)
			return instance.RuntimeStatus{}, ctx.Err()
		}
		request := func(h http.Handler, body string) net.Conn {
			ctx, cancel := context.WithCancel(t.Context())
			server, client := net.Pipe()
			srv := &http.Server{Handler: h}
			go srv.Serve(&oneConn{conn: server, ctx: ctx, cancel: cancel})
			t.Cleanup(func() { client.Close(); srv.Close() })
			check(t, client.SetDeadline(time.Now().Add(2*time.Minute)))
			_, err := fmt.Fprintf(client, "POST /api/v1/instances/demo/restart HTTP/1.1\r\nHost: %s\r\nContent-Length: 2\r\n\r\n%s", address, body)
			check(t, err)
			return client
		}
		for code, h := range map[int]http.Handler{400: s.Control(), 401: s.handler(address)} {
			start := time.Now()
			c := request(h, "{")
			resp, err := http.ReadResponse(bufio.NewReader(c), nil)
			check(t, err)
			resp.Body.Close()
			if resp.StatusCode != code || time.Since(start) != 15*time.Second {
				t.Fatal("收取请求体超时后未按时返回", time.Since(start), resp.StatusCode)
			}
			if _, err := c.Read(make([]byte, 1)); err != io.EOF || time.Since(start) > 16*time.Second {
				t.Fatal("未断开未发完请求体的连接", time.Since(start), err)
			}
		}
		c := request(s.Control(), "{}")
		resp, err := http.ReadResponse(bufio.NewReader(c), nil)
		check(t, err)
		resp.Body.Close()
		if resp.StatusCode != 200 {
			t.Fatal("处理用了一分钟的请求被取消", resp.StatusCode)
		}
		c = request(s.Control(), "{}")
		time.Sleep(91 * time.Second)
		if _, err := c.Read(make([]byte, 1)); err != io.EOF {
			t.Fatal("等待写响应超过 30 秒后仍未断开", err)
		}
	})
}

func TestListenerShutdown(t *testing.T) {
	s, _ := fixture(t)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	s.Run(ctx)
	expect(t, call(s.Control(), "PUT", settingsPath, `{"config":{"enabled":true,"port":8766,"addresses":["127.0.0.1"]}}`, "", "ctl"), 503, "unavailable")
}

type pipeConn struct{ net.Conn }

func (pipeConn) RemoteAddr() net.Addr { return &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 1234} }

type oneConn struct {
	net.Listener
	conn   net.Conn
	ctx    context.Context
	cancel context.CancelFunc
}

func (l *oneConn) Addr() net.Addr { return &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 8766} }
func (l *oneConn) Close() error   { l.cancel(); return nil }
func (l *oneConn) Accept() (net.Conn, error) {
	if l.conn != nil {
		c := l.conn
		l.conn = nil
		return pipeConn{c}, nil
	}
	<-l.ctx.Done()
	return nil, net.ErrClosed
}
func TestChangeListenerDrainsActiveRequest(t *testing.T) {
	s, _ := fixture(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	server, client := net.Pipe()
	defer client.Close()
	check(t, client.SetDeadline(time.Now().Add(3*time.Second)))
	const ip = "127.0.0.1"
	started, release := make(chan struct{}), make(chan struct{})
	c := candidate{Kind: "local", Address: ip, index: 1}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		select {
		case <-release:
		case <-r.Context().Done():
			return
		}
		send(w, 200, object{"ok": true})
	})}
	l := &listener{Address: ip, State: "listening", endpoint: address, device: c, ln: &oneConn{conn: server, ctx: ctx, cancel: cancel}, srv: srv}
	s.listeners[ip] = l
	s.serve(l)
	_, err := fmt.Fprint(client, "GET /api/v1/info HTTP/1.1\r\nHost: "+address+"\r\n\r\n")
	check(t, err)
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("没有收到请求")
	}
	s.reconcile(Config{true, 8766, []string{ip, "100.127.0.2"}}, []candidate{c})
	if ctx.Err() != nil || s.listeners[ip] != l {
		t.Fatal("未改动的地址被关闭")
	}
	s.reconcile(Config{}, nil)
	if ctx.Err() == nil {
		t.Fatal("旧监听还在接受连接")
	}
	close(release)
	resp, err := http.ReadResponse(bufio.NewReader(client), nil)
	check(t, err)
	defer resp.Body.Close()
	var data object
	check(t, json.NewDecoder(resp.Body).Decode(&data))
	if data["ok"] != true {
		t.Fatal("已接收的请求没有完成")
	}
}

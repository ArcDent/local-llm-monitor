package ctl

import (
	"context"
	"errors"
	"net"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/httpapi"
	"local-llm-monitor/internal/platform"
	"local-llm-monitor/internal/store"
)

type pipes struct {
	net.Listener
	queue []net.Conn
}

func (p *pipes) Accept() (net.Conn, error) {
	if len(p.queue) == 0 {
		return nil, net.ErrClosed
	}
	c := p.queue[0]
	p.queue = p.queue[1:]
	return c, nil
}

func TestPeerFilter(t *testing.T) {
	a, b := net.Pipe()
	bad, other := net.Pipe()
	c, d := net.Pipe()
	defer b.Close()
	defer other.Close()
	defer c.Close()
	defer d.Close()
	l := peerListener{&pipes{queue: []net.Conn{a, bad, c}}, func(conn net.Conn) (uint32, error) {
		switch conn {
		case a:
			return uint32(os.Getuid() + 1), nil
		case bad:
			return 0, errors.New("无凭据")
		}
		return uint32(os.Getuid()), nil
	}}
	accepted, err := l.Accept()
	if err != nil || accepted != c {
		t.Fatal("接受了未验证连接")
	}
	for _, conn := range []net.Conn{b, other} {
		conn.SetReadDeadline(time.Now().Add(time.Second))
		if _, err := conn.Read(make([]byte, 1)); err == nil || os.IsTimeout(err) {
			t.Fatal("未断开错误用户")
		}
	}
}

func TestOpenAndStatus(t *testing.T) {
	root := t.TempDir()
	p, _ := platform.ResolvePathsWithEnv(func(string) string { return root }, root)
	ctx := context.Background()
	db, err := store.Open(p.DBPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	m, err := auth.NewManager(ctx, p, db, nil)
	if err != nil {
		t.Fatal(err)
	}
	h := Handler(httpapi.NewServer(httpapi.Deps{Auth: m}), 8765, "v1.2.3")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("POST", "/open", strings.NewReader(`{}`)))
	code, ok := strings.CutPrefix(strings.TrimSpace(w.Body.String()), "http://127.0.0.1:8765/#code=")
	if !ok {
		t.Fatal("登录地址格式不符")
	}
	if _, _, err := m.ExchangeLoginCode(code); err != nil {
		t.Fatal(err)
	}
	// 安装脚本按这段原文确认运行中的版本。
	w = httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("POST", "/status", strings.NewReader(`{}`)))
	if !strings.Contains(w.Body.String(), `"version":"v1.2.3"`) {
		t.Fatal(w.Body.String())
	}
}

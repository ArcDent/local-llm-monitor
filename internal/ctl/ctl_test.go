package ctl

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"testing/synctest"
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

func (*pipes) Close() error { return nil }

func (p *pipes) Accept() (net.Conn, error) {
	if len(p.queue) == 0 {
		return nil, net.ErrClosed
	}
	c := p.queue[0]
	p.queue = p.queue[1:]
	return c, nil
}

func TestOptionsUsesControlHandler(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		server, client := net.Pipe()
		defer client.Close()
		go serve(t.Context(), &pipes{queue: []net.Conn{server}}, Handler(httpapi.NewServer(httpapi.Deps{}), 8765, "test"))
		start := time.Now()
		client.SetDeadline(start.Add(16 * time.Second))
		if _, err := io.WriteString(client, "OPTIONS * HTTP/1.1\r\nHost: ctl\r\nContent-Length: 2\r\n\r\n{"); err != nil {
			t.Fatal(err)
		}
		resp, err := http.ReadResponse(bufio.NewReader(client), nil)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != 404 || time.Since(start) != 15*time.Second {
			t.Fatal(resp.StatusCode, time.Since(start))
		}
		if _, err := client.Read(make([]byte, 1)); err != io.EOF {
			t.Fatal("未关闭超时连接", err)
		}
	})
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

func TestManagementControl(t *testing.T) {
	db, err := store.Open(t.TempDir() + "/llm/db")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	h := Handler(httpapi.NewServer(httpapi.Deps{Store: db, Version: "test"}), 8765, "test")
	call := func(method, path, body string) map[string]any {
		t.Helper()
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader(body)))
		var result map[string]any
		if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &result) != nil {
			t.Fatal(method, path, w.Code)
		}
		return result
	}
	if v := call("GET", "/api/v1/info", ""); v["key"] != nil || v["version"] != "test" {
		t.Fatal(v)
	}
	const settings = "/api/settings/api"
	const keys = settings + "/keys"
	const input = `{"name":"cli","scope":"operate","domains":[]}`
	created := call("POST", keys, input)
	id := created["key"].(map[string]any)["id"].(string)
	if created["secret"] == nil || call("PUT", keys+"/"+id, input)["secret"] != nil {
		t.Fatal("只应在创建时显示管理密钥")
	}
	call("DELETE", keys+"/"+id, "")
	call("PUT", settings, `{"config":{"enabled":false,"addresses":["127.0.0.1"],"port":8877}}`)
	if v := call("GET", settings, ""); v["config"].(map[string]any)["port"] != 8877.0 || len(v["keys"].([]any)) != 0 {
		t.Fatal(v)
	}
}

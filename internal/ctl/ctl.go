package ctl

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"local-llm-monitor/internal/auth"
	"local-llm-monitor/internal/httpapi"
	"local-llm-monitor/internal/platform"
)

type peerListener struct {
	net.Listener
	peer func(net.Conn) (uint32, error)
}

func peerUID(c net.Conn) (uint32, error) {
	raw, err := c.(*net.UnixConn).SyscallConn()
	if err != nil {
		return 0, err
	}
	var id uint32
	var e error
	if err = raw.Control(func(fd uintptr) { id, e = uid(int(fd)) }); err != nil {
		return 0, err
	}
	return id, e
}

func (l peerListener) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		if id, err := l.peer(c); err == nil && id == uint32(os.Getuid()) {
			return c, nil
		}
		c.Close()
	}
}

func Serve(ctx context.Context, path string, h http.Handler) error {
	if err := platform.EnsurePrivateDir(filepath.Dir(path)); err != nil {
		return err
	}
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return err
	}
	defer l.Close()
	if err = os.Chmod(path, 0600); err != nil {
		return err
	}
	return serve(ctx, peerListener{l, peerUID}, h)
}

func serve(ctx context.Context, l net.Listener, h http.Handler) error {
	srv := http.Server{Handler: h, ReadHeaderTimeout: 10 * time.Second, MaxHeaderBytes: 60 << 10,
		DisableGeneralOptionsHandler: true, ErrorLog: log.New(io.Discard, "", 0)}
	stop := context.AfterFunc(ctx, func() { srv.Close() })
	defer stop()
	err := srv.Serve(l)
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

type Request struct {
	Binary, ID string
	LibPaths   []string
	Remote     httpapi.RemoteConfig
}

func Handler(a *httpapi.Server, port int, version string) http.Handler {
	management := a.Management.Control()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// OPTIONS * 没有管理 API 路径，但丢弃请求体也要受 15 秒时限约束。
		if strings.HasPrefix(r.URL.Path, "/api/") || r.Method == "OPTIONS" && r.RequestURI == "*" {
			management.ServeHTTP(w, r)
			return
		}
		var in Request
		if r.Method != "POST" || json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&in) != nil {
			http.Error(w, "控制请求无效", 400)
			return
		}
		ctx := r.Context()
		var v any
		var err error
		var token string
		w.Header().Set("Cache-Control", "no-store")
		switch r.URL.Path {
		case "/open":
			fmt.Fprintf(w, "http://127.0.0.1:%d/#code=%s\n", port, a.Auth.IssueLoginCode())
			return
		case "/local-reset-token":
			token, err = a.Auth.ResetToken(ctx, auth.Local)
		case "/remote-reset-token":
			token, err = a.Auth.ResetToken(ctx, auth.Remote)
		case "/remote-enable":
			in.Remote.Enabled = true
			token, err = a.ConfigureRemote(ctx, in.Remote)
			v = a.RemoteStatus()
		case "/remote-disable":
			_, err = a.ConfigureRemote(ctx, httpapi.RemoteConfig{})
			v = a.RemoteStatus()
		case "/remote-status":
			v = a.RemoteStatus()
		case "/status":
			v = map[string]any{"version": version, "local_port": port, "remote": a.RemoteStatus()}
		case "/framework-add":
			v, err = a.Registry.Register(ctx, in.Binary, in.LibPaths)
		case "/framework-list":
			v, err = a.Registry.List(ctx)
		case "/framework-remove":
			err = a.Registry.Remove(ctx, in.ID)
		default:
			http.Error(w, "未知控制命令", 404)
			return
		}
		if err != nil {
			msg := "操作失败，请检查本机配置和服务状态"
			if strings.Contains(err.Error(), "chmod ") || strings.Contains(err.Error(), "需要先配 TLS") {
				msg = err.Error()
			}
			http.Error(w, msg, 400)
			return
		}
		if token != "" {
			fmt.Fprintln(w, token)
			return
		}
		if v == nil {
			v = map[string]bool{"ok": true}
		}
		_ = json.NewEncoder(w).Encode(v)
	})
}

type Client struct{ Path string }

func (c Client) Call(ctx context.Context, op string, in Request, out io.Writer) error {
	tr := &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		conn, err := new(net.Dialer).DialContext(ctx, "unix", c.Path)
		if err != nil {
			return nil, err
		}
		if id, e := peerUID(conn); e != nil || id != uint32(os.Getuid()) {
			conn.Close()
			return nil, errors.New("控制服务属主不符")
		}
		return conn, nil
	}}
	data, _ := json.Marshal(in)
	req, err := http.NewRequestWithContext(ctx, "POST", "http://ctl/"+op, bytes.NewReader(data))
	if err != nil {
		return err
	}
	res, err := tr.RoundTrip(req)
	if err != nil {
		return errors.New("无法连接控制套接字，请先启动 local-llm-monitor serve")
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		b, _ := io.ReadAll(res.Body)
		return errors.New(strings.TrimSpace(string(b)))
	}
	_, err = io.Copy(out, res.Body)
	return err
}

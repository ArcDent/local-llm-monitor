package systemd

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/godbus/dbus/v5"
)

const (
	defaultHandshakeTimeout = 10 * time.Second
	defaultCallTimeout      = 15 * time.Second
	defaultReloadTimeout    = 30 * time.Second
)

func withDefaultTimeout(ctx context.Context, fallback time.Duration) (context.Context, context.CancelFunc) {
	if _, ok := ctx.Deadline(); ok {
		return ctx, func() {}
	}
	return context.WithTimeout(ctx, fallback)
}

type handshakeConn struct {
	conn       *dbus.Conn
	raw        net.Conn
	needsHello bool
}

func sessionBusAddresses() ([]string, error) {
	address := os.Getenv("DBUS_SESSION_BUS_ADDRESS")
	if address == "" {
		if dir := os.Getenv("XDG_RUNTIME_DIR"); dir != "" {
			return []string{filepath.Join(dir, "bus")}, nil
		}
	}
	var paths []string
	for _, entry := range strings.FieldsFunc(address, func(r rune) bool { return r == ',' || r == ';' }) {
		key, encoded, ok := strings.Cut(entry, "=")
		if !ok || encoded == "" {
			continue
		}
		value, err := url.PathUnescape(encoded)
		if err != nil {
			continue
		}
		switch key {
		case "unix:path":
			paths = append(paths, value)
		case "unix:abstract":
			paths = append(paths, "@"+value)
		}
	}
	if len(paths) == 0 {
		return nil, fmt.Errorf("用户会话总线缺少可用的 unix 套接字地址")
	}
	return paths, nil
}

func connectUserManager(ctx context.Context, timeout time.Duration, dial func(context.Context, string, string) (net.Conn, error)) (Manager, error) {
	connect := func(path string, hello bool, budget time.Duration) (Manager, error) {
		return connectWithTimeout(ctx, budget, func(hctx context.Context) (handshakeConn, error) {
			c, err := dialDirect(ctx, hctx, func(dialCtx context.Context) (net.Conn, error) {
				return dial(dialCtx, "unix", path)
			})
			c.needsHello = hello
			return c, err
		})
	}
	var privateErr error
	if dir := os.Getenv("XDG_RUNTIME_DIR"); dir != "" {
		path := filepath.Join(dir, "systemd", "private")
		deadline := time.Now().Add(timeout)
		// systemd 重新加载时可能丢掉 Subscribe 的回应，超时后换一条连接重新订阅。
		for _, limit := range []time.Duration{time.Second, 2 * time.Second, 4 * time.Second, timeout} {
			remaining := time.Until(deadline)
			if remaining <= 0 || ctx.Err() != nil {
				break
			}
			m, err := connect(path, false, min(limit, remaining))
			if err == nil {
				return m, nil
			}
			privateErr = err
			if !errors.Is(err, context.DeadlineExceeded) {
				break
			}
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	paths, err := sessionBusAddresses()
	deadline := time.Now().Add(timeout)
	for _, path := range paths {
		var m Manager
		m, err = connect(path, true, time.Until(deadline))
		if err == nil {
			return m, nil
		}
		if ctx.Err() != nil || !time.Now().Before(deadline) {
			break
		}
	}
	if privateErr != nil {
		return nil, fmt.Errorf("systemd 私有连接: %w；用户会话总线: %w", privateErr, err)
	}
	return nil, err
}

func dialDirect(connCtx, handshakeCtx context.Context, dial func(context.Context) (net.Conn, error)) (handshakeConn, error) {
	raw, err := dial(handshakeCtx)
	if err != nil {
		return handshakeConn{}, err
	}
	if deadline, ok := handshakeCtx.Deadline(); ok {
		if err := raw.SetDeadline(deadline); err != nil {
			raw.Close()
			return handshakeConn{}, err
		}
	}
	conn, err := dbus.NewConn(raw, dbus.WithContext(connCtx))
	if err != nil {
		raw.Close()
		return handshakeConn{}, err
	}
	return handshakeConn{conn: conn, raw: raw}, nil
}

func connectWithTimeout(connCtx context.Context, timeout time.Duration, dial func(context.Context) (handshakeConn, error)) (Manager, error) {
	handshakeCtx, cancel := context.WithTimeout(connCtx, timeout)
	defer cancel()
	c, err := dial(handshakeCtx)
	if err != nil {
		return nil, err
	}

	// godbus 写消息时持有读锁，先关闭套接字才能解除阻塞的写入。
	closed := make(chan struct{})
	stop := context.AfterFunc(handshakeCtx, func() {
		c.raw.Close()
		close(closed)
	})
	m, err := c.handshake(handshakeCtx)
	if !stop() {
		<-closed
	}
	if err == nil {
		err = c.raw.SetDeadline(time.Time{})
		if err == nil && !c.conn.Connected() {
			err = dbus.ErrClosed
		}
	}
	// 套接字超时可能先于同一截止时间的上下文定时器返回。
	if cause := handshakeCtx.Err(); cause != nil {
		err = fmt.Errorf("systemd D-Bus 握手: %w", cause)
	} else if deadline, _ := handshakeCtx.Deadline(); !time.Now().Before(deadline) {
		err = fmt.Errorf("systemd D-Bus 握手超时: %w", context.DeadlineExceeded)
	}
	if err != nil {
		c.raw.Close()
		c.conn.Close()
		return nil, err
	}
	return m, nil
}

func (c handshakeConn) handshake(ctx context.Context) (Manager, error) {
	if err := c.conn.Auth([]dbus.Auth{dbus.AuthExternal(strconv.Itoa(os.Getuid()))}); err != nil {
		return nil, err
	}
	// 私有端点没有总线守护进程，直接向 systemd 订阅。
	if c.needsHello {
		if err := c.conn.Hello(); err != nil {
			return nil, err
		}
		if err := c.conn.AddMatchSignalContext(ctx, dbus.WithMatchInterface(managerInterface), dbus.WithMatchMember("JobRemoved")); err != nil {
			return nil, fmt.Errorf("匹配 systemd 作业信号: %w", err)
		}
	}
	return newManager(systemBus{c.conn})
}

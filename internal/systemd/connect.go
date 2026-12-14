package systemd

import (
	"context"
	"fmt"
	"net"
	"os"
	"strconv"
	"sync"
	"time"

	sd "github.com/coreos/go-systemd/v22/dbus"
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

// dialDirect 建立直连 systemd 私有端点的 D-Bus 连接：只做 EXTERNAL 认证并跳过总线代理专用的 Hello。
func dialDirect(connCtx, handshakeCtx context.Context, dial func(context.Context) (net.Conn, error)) (*dbus.Conn, error) {
	raw, err := dial(handshakeCtx)
	if err != nil {
		return nil, err
	}
	if deadline, ok := handshakeCtx.Deadline(); ok {
		_ = raw.SetDeadline(deadline)
	}
	conn, err := dbus.NewConn(raw, dbus.WithContext(connCtx))
	if err != nil {
		raw.Close()
		return nil, err
	}
	done := make(chan struct{})
	watchDone := make(chan struct{})
	go func() {
		defer close(watchDone)
		select {
		case <-done:
		case <-handshakeCtx.Done():
			_ = raw.SetDeadline(time.Now())
			conn.Close()
		}
	}()
	authErr := conn.Auth([]dbus.Auth{dbus.AuthExternal(strconv.Itoa(os.Getuid()))})
	close(done)
	<-watchDone
	if authErr != nil {
		conn.Close()
		if handshakeCtx.Err() != nil {
			return nil, fmt.Errorf("systemd 私有连接认证超时: %w", handshakeCtx.Err())
		}
		return nil, authErr
	}
	_ = raw.SetDeadline(time.Time{})
	return conn, nil
}

// connectWithTimeout 给整段建连、AddMatch 和 Subscribe 握手套上超时保护，超时时关闭底层连接解除阻塞。
func connectWithTimeout(connCtx context.Context, timeout time.Duration, dialRaw func(handshakeCtx context.Context) (*dbus.Conn, error)) (Manager, error) {
	handshakeCtx, cancel := context.WithTimeout(connCtx, timeout)
	defer cancel()

	var (
		mu       sync.Mutex
		opened   []*dbus.Conn
		canceled bool
	)
	closeAll := func() {
		mu.Lock()
		conns := append([]*dbus.Conn(nil), opened...)
		opened = nil
		mu.Unlock()
		for _, c := range conns {
			c.Close()
		}
	}

	done := make(chan struct{})
	watchDone := make(chan struct{})
	go func() {
		defer close(watchDone)
		select {
		case <-done:
		case <-handshakeCtx.Done():
			mu.Lock()
			canceled = true
			conns := append([]*dbus.Conn(nil), opened...)
			mu.Unlock()
			for _, c := range conns {
				c.Close()
			}
		}
	}()

	conn, err := sd.NewConnection(func() (*dbus.Conn, error) {
		if err := handshakeCtx.Err(); err != nil {
			return nil, err
		}
		c, err := dialRaw(handshakeCtx)
		if err != nil {
			return nil, err
		}
		mu.Lock()
		if canceled {
			mu.Unlock()
			c.Close()
			return nil, handshakeCtx.Err()
		}
		opened = append(opened, c)
		mu.Unlock()
		return c, nil
	})
	var m Manager
	if err == nil {
		m, err = newManager(conn)
	}
	close(done)
	<-watchDone

	if err != nil {
		if conn != nil {
			conn.Close()
		}
		closeAll()
		if handshakeCtx.Err() != nil {
			return nil, fmt.Errorf("systemd D-Bus 握手超时: %w", handshakeCtx.Err())
		}
		return nil, err
	}
	return m, nil
}

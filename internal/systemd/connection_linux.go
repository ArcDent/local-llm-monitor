package systemd

import (
	"context"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"

	"github.com/godbus/dbus/v5"
)

func NewManager(ctx context.Context) (Manager, error) {
	var privateErr error
	if dir := os.Getenv("XDG_RUNTIME_DIR"); dir != "" {
		path := filepath.Join(dir, "systemd", "private")
		m, err := connectWithTimeout(ctx, defaultHandshakeTimeout, func(handshakeCtx context.Context) (*dbus.Conn, error) {
			return dialPrivate(ctx, handshakeCtx, path)
		})
		if err == nil {
			return m, nil
		}
		privateErr = err
	}
	m, err := connectWithTimeout(ctx, defaultHandshakeTimeout, func(handshakeCtx context.Context) (*dbus.Conn, error) {
		return dialSessionBus(ctx, handshakeCtx)
	})
	if err != nil {
		if privateErr != nil {
			return nil, fmt.Errorf("systemd 私有连接: %w；用户会话总线: %w", privateErr, err)
		}
		return nil, err
	}
	return m, nil
}

func dialPrivate(connCtx, handshakeCtx context.Context, path string) (*dbus.Conn, error) {
	return dialDirect(connCtx, handshakeCtx, func(dialCtx context.Context) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(dialCtx, "unix", path)
	})
}

func dialSessionBus(connCtx, handshakeCtx context.Context) (*dbus.Conn, error) {
	conn, err := dbus.SessionBusPrivate(dbus.WithContext(connCtx))
	if err != nil {
		return nil, err
	}
	done := make(chan struct{})
	watchDone := make(chan struct{})
	go func() {
		defer close(watchDone)
		select {
		case <-done:
		case <-handshakeCtx.Done():
			conn.Close()
		}
	}()
	authErr := conn.Auth([]dbus.Auth{dbus.AuthExternal(strconv.Itoa(os.Getuid()))})
	if authErr == nil {
		authErr = conn.Hello()
	}
	close(done)
	<-watchDone
	if authErr != nil {
		conn.Close()
		if handshakeCtx.Err() != nil {
			return nil, fmt.Errorf("用户会话总线握手超时: %w", handshakeCtx.Err())
		}
		return nil, authErr
	}
	return conn, nil
}

package systemd

import (
	"context"
	"fmt"
	"net"
	"os"
	"path/filepath"

	"github.com/godbus/dbus/v5"
)

func NewManager(ctx context.Context) (Manager, error) {
	var privateErr error
	if dir := os.Getenv("XDG_RUNTIME_DIR"); dir != "" {
		path := filepath.Join(dir, "systemd", "private")
		m, err := connectWithTimeout(ctx, defaultHandshakeTimeout, func(handshakeCtx context.Context) (handshakeConn, error) {
			return dialPrivate(ctx, handshakeCtx, path)
		})
		if err == nil {
			return m, nil
		}
		privateErr = err
	}
	m, err := connectWithTimeout(ctx, defaultHandshakeTimeout, func(context.Context) (handshakeConn, error) {
		c, err := dbus.SessionBusPrivate(dbus.WithContext(ctx))
		return handshakeConn{conn: c}, err
	})
	if err != nil {
		if privateErr != nil {
			return nil, fmt.Errorf("systemd 私有连接: %w；用户会话总线: %w", privateErr, err)
		}
		return nil, err
	}
	return m, nil
}

func dialPrivate(connCtx, handshakeCtx context.Context, path string) (handshakeConn, error) {
	return dialDirect(connCtx, handshakeCtx, func(dialCtx context.Context) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(dialCtx, "unix", path)
	})
}

package systemd

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strconv"

	sd "github.com/coreos/go-systemd/v22/dbus"
	"github.com/godbus/dbus/v5"
)

func NewManager(ctx context.Context) (Manager, error) {
	var privateErr error
	if dir := os.Getenv("XDG_RUNTIME_DIR"); dir != "" {
		path := filepath.Join(dir, "systemd", "private")
		conn, err := sd.NewConnection(func() (*dbus.Conn, error) {
			return dialPrivate(ctx, path)
		})
		if err == nil {
			var m Manager
			m, err = newManager(conn)
			if err == nil {
				return m, nil
			}
		}
		privateErr = err
	}
	conn, err := sd.NewUserConnectionContext(ctx)
	if err != nil {
		if privateErr != nil {
			return nil, fmt.Errorf("systemd 私有连接: %w；用户会话总线: %w", privateErr, err)
		}
		return nil, err
	}
	return newManager(conn)
}

func dialPrivate(ctx context.Context, path string) (*dbus.Conn, error) {
	conn, err := dbus.Dial("unix:path="+dbus.EscapeBusAddressValue(path), dbus.WithContext(ctx))
	if err != nil {
		return nil, err
	}
	if err := conn.Auth([]dbus.Auth{dbus.AuthExternal(strconv.Itoa(os.Getuid()))}); err != nil {
		conn.Close()
		return nil, err
	}
	if err := conn.Hello(); err != nil {
		// systemd 直连端点不是总线代理，通常没有 org.freedesktop.DBus.Hello。
		e, _ := err.(dbus.Error)
		switch e.Name {
		case "org.freedesktop.DBus.Error.UnknownObject", "org.freedesktop.DBus.Error.UnknownMethod", "org.freedesktop.DBus.Error.UnknownInterface":
		default:
			conn.Close()
			return nil, err
		}
	}
	return conn, nil
}

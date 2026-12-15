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

type handshakeConn struct {
	conn *dbus.Conn
	raw  net.Conn // 只有直连 systemd 私有端点时能取得底层连接。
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
	var (
		mu                 sync.Mutex
		opened             []handshakeConn
		finished, timedOut bool
	)
	closeAll := func() {
		// godbus 写消息时持有读锁，必须先唤醒阻塞的写入，Close 才能拿到写锁。
		for _, c := range opened {
			if c.raw != nil {
				_ = c.raw.SetDeadline(time.Now())
			}
		}
		for _, c := range opened {
			c.conn.Close()
		}
	}
	stop := context.AfterFunc(handshakeCtx, func() {
		mu.Lock()
		defer mu.Unlock()
		if !finished {
			timedOut = true
			closeAll()
		}
	})
	defer stop()

	conn, err := sd.NewConnection(func() (*dbus.Conn, error) {
		if err := handshakeCtx.Err(); err != nil {
			return nil, err
		}
		c, err := dial(handshakeCtx)
		if err != nil {
			return nil, err
		}
		mu.Lock()
		if timedOut {
			mu.Unlock()
			c.conn.Close()
			return nil, handshakeCtx.Err()
		}
		opened = append(opened, c)
		mu.Unlock()
		if err := c.conn.Auth([]dbus.Auth{dbus.AuthExternal(strconv.Itoa(os.Getuid()))}); err != nil {
			return nil, err
		}
		// Hello 只发给用户会话总线，私有端点不接受这个调用。
		if c.raw == nil {
			if err := c.conn.Hello(); err != nil {
				return nil, err
			}
		}
		return c.conn, nil
	})
	var m Manager
	if err == nil {
		m, err = newManager(conn)
	}

	mu.Lock()
	defer mu.Unlock()
	finished = true
	if timedOut {
		return nil, fmt.Errorf("systemd D-Bus 握手超时: %w", handshakeCtx.Err())
	}
	if err == nil && handshakeCtx.Err() == nil {
		for _, c := range opened {
			if c.raw != nil {
				if err = c.raw.SetDeadline(time.Time{}); err != nil {
					break
				}
			}
		}
		if err == nil && !conn.Connected() {
			err = dbus.ErrClosed
		}
	}
	// 套接字超时可能先于同一截止时间的上下文定时器返回。
	if cause := handshakeCtx.Err(); cause != nil {
		err = fmt.Errorf("systemd D-Bus 握手超时: %w", cause)
	} else if deadline, _ := handshakeCtx.Deadline(); !time.Now().Before(deadline) {
		err = fmt.Errorf("systemd D-Bus 握手超时: %w", context.DeadlineExceeded)
	}
	if err != nil {
		closeAll()
		return nil, err
	}
	return m, nil
}

package systemd

import (
	"context"
	"fmt"
	"net"
)

func NewManager(ctx context.Context) (Manager, error) {
	var dialer net.Dialer
	open := func(parent context.Context) (Manager, error) {
		return connectUserManager(parent, defaultHandshakeTimeout, dialer.DialContext)
	}
	initial, err := open(ctx)
	if err != nil {
		return nil, fmt.Errorf("%w：%w", ErrDisconnected, err)
	}
	m := initial.(*manager)
	m.parent, m.open = ctx, open
	return m, nil
}

package systemd

import (
	"context"
	"net"
)

func NewManager(ctx context.Context) (Manager, error) {
	var dialer net.Dialer
	return connectUserManager(ctx, defaultHandshakeTimeout, dialer.DialContext)
}

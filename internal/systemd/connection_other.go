//go:build !linux

package systemd

import (
	"context"
	"errors"
)

func NewManager(context.Context) (Manager, error) {
	return nil, errors.New("systemd 用户管理器仅适用于 Linux")
}

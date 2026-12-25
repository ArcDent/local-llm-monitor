package netlisten

import (
	"syscall"

	"golang.org/x/sys/unix"
)

func init() {
	bindDevice = func(name string, c syscall.RawConn) error {
		var err error
		if e := c.Control(func(fd uintptr) { err = unix.BindToDevice(int(fd), name) }); e != nil {
			return e
		}
		return err
	}
}

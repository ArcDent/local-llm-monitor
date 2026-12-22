//go:build !linux

package framework

import (
	"syscall"

	"golang.org/x/sys/unix"
)

func uvProcAttr() *syscall.SysProcAttr { return &syscall.SysProcAttr{Setpgid: true} }

// macOS 用退出通知等待进程结束，不提前回收进程号。
func waitUVExit(pid int) error {
	kq, err := unix.Kqueue()
	if err != nil {
		return err
	}
	defer unix.Close(kq)
	unix.CloseOnExec(kq)
	var change unix.Kevent_t
	unix.SetKevent(&change, pid, unix.EVFILT_PROC, unix.EV_ADD|unix.EV_ONESHOT)
	change.Fflags = unix.NOTE_EXIT
	var events [1]unix.Kevent_t
	for {
		n, err := unix.Kevent(kq, []unix.Kevent_t{change}, events[:], nil)
		if err == unix.EINTR {
			continue
		}
		if err == nil && n > 0 && events[0].Flags&unix.EV_ERROR != 0 {
			err = syscall.Errno(events[0].Data)
		}
		if err == unix.ESRCH { // 登记通知前已退出。
			return nil
		}
		return err
	}
}

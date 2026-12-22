package framework

import (
	"syscall"

	"golang.org/x/sys/unix"
)

func uvProcAttr() *syscall.SysProcAttr {
	// Pdeathsig 只覆盖直接启动的 uv，生产环境由 systemd 控制组清理整组进程。
	return &syscall.SysProcAttr{Setpgid: true, Pdeathsig: syscall.SIGKILL}
}

func waitUVExit(pid int) error {
	var info unix.Siginfo
	for {
		err := unix.Waitid(unix.P_PID, pid, &info, unix.WEXITED|unix.WNOWAIT, nil)
		if err != unix.EINTR {
			return err
		}
	}
}

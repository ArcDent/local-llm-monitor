package instance

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

type CgroupProcess struct {
	PID     uint32
	Exe     string
	Cmdline []string
}

func processGone(err error) bool {
	return errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ESRCH)
}

// ReadCgroupProcesses 只读指定控制组，程序路径取自内核，不用进程自己填写的 argv[0]。
func ReadCgroupProcesses(controlGroup string) ([]CgroupProcess, error) {
	if controlGroup == "" || controlGroup == "/" {
		return nil, fmt.Errorf("没有生产实例的控制组")
	}
	data, err := os.ReadFile(filepath.Join("/sys/fs/cgroup", controlGroup, "cgroup.procs"))
	if err != nil {
		return nil, err
	}
	var procs []CgroupProcess
	for id := range strings.FieldsSeq(string(data)) {
		n, err := strconv.ParseUint(id, 10, 32)
		if err != nil {
			return nil, err
		}
		exe, err := os.Readlink(filepath.Join("/proc", id, "exe"))
		if processGone(err) {
			continue
		}
		if err != nil {
			return nil, err
		}
		args, err := readCmdline(uint32(n))
		if processGone(err) {
			continue
		}
		if err != nil {
			return nil, err
		}
		procs = append(procs, CgroupProcess{PID: uint32(n), Exe: exe, Cmdline: args})
	}
	return procs, nil
}

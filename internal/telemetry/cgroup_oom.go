package telemetry

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// ReadCgroupOOMKill 读取 cgroup v2 memory.events 中的 oom_kill 累计次数。
// cgroupRoot 为空时默认 "/sys/fs/cgroup"。文件不存在或无此项时返回 0 和具体错误（供调用方区分不可用与 0）。
func ReadCgroupOOMKill(cgroupRoot, controlGroup string) (uint64, error) {
	if cgroupRoot == "" {
		cgroupRoot = "/sys/fs/cgroup"
	}
	controlGroup = strings.TrimLeft(controlGroup, "/")
	for part := range strings.SplitSeq(controlGroup, "/") {
		if part == ".." {
			return 0, fmt.Errorf("控制组路径不能含 ..")
		}
	}
	root, err := os.OpenRoot(cgroupRoot)
	if err != nil {
		return 0, err
	}
	defer root.Close()
	data, err := root.ReadFile(filepath.Join(controlGroup, "memory.events"))
	if err != nil {
		return 0, err
	}
	for line := range strings.SplitSeq(string(data), "\n") {
		fields := strings.Fields(line)
		if len(fields) == 2 && fields[0] == "oom_kill" {
			count, err := strconv.ParseUint(fields[1], 10, 64)
			if err != nil {
				return 0, fmt.Errorf("memory.events 的 oom_kill 计数无效: %w", err)
			}
			return count, nil
		}
	}
	return 0, fmt.Errorf("memory.events 缺少 oom_kill 计数")
}

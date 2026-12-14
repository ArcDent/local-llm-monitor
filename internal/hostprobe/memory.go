package hostprobe

import (
	"fmt"
	"os"
	"strings"
)

type MemoryInfo struct {
	TotalBytes, AvailableBytes, CachedBytes, SwapTotalBytes, SwapUsedBytes uint64
}

func ProbeMemory(meminfoPath string) (MemoryInfo, error) {
	data, err := os.ReadFile(meminfoPath)
	if err != nil {
		return MemoryInfo{}, err
	}
	values := make(map[string]uint64)
	for _, line := range strings.Split(string(data), "\n") {
		key, value, _ := strings.Cut(line, ":")
		switch key {
		case "MemTotal", "MemAvailable", "Cached", "SwapTotal", "SwapFree":
			var kb uint64
			if _, err := fmt.Sscan(value, &kb); err != nil {
				return MemoryInfo{}, err
			}
			values[key] = kb * 1024
		}
	}
	if _, ok := values["MemAvailable"]; !ok {
		return MemoryInfo{}, fmt.Errorf("内核未报告 MemAvailable，无法读取可用内存")
	}
	return MemoryInfo{
		TotalBytes: values["MemTotal"], AvailableBytes: values["MemAvailable"], CachedBytes: values["Cached"],
		SwapTotalBytes: values["SwapTotal"], SwapUsedBytes: values["SwapTotal"] - values["SwapFree"],
	}, nil
}

package hostprobe

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

type CPUInfo struct {
	Model                                         string
	PhysicalCores, LogicalThreads, PCores, ECores int
	AVX2, AVX512, AMX                             bool
	NUMANodes                                     int
}

func ProbeCPU(procRoot, sysRoot string) (CPUInfo, error) {
	var info CPUInfo
	data, err := os.ReadFile(filepath.Join(procRoot, "cpuinfo"))
	if err != nil {
		return info, err
	}
	hybrid := make(map[string]map[int]bool)
	for _, name := range []string{"cpu_core", "cpu_atom"} {
		cpus, err := os.ReadFile(filepath.Join(sysRoot, "devices", name, "cpus"))
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return CPUInfo{}, err
		}
		hybrid[name], err = cpuList(string(cpus))
		if err != nil {
			return CPUInfo{}, err
		}
	}
	cores := make(map[string]bool)
	for _, block := range strings.Split(strings.TrimSpace(string(data)), "\n\n") {
		fields := make(map[string]string)
		for _, line := range strings.Split(block, "\n") {
			key, value, ok := strings.Cut(line, ":")
			if ok {
				fields[strings.TrimSpace(key)] = strings.TrimSpace(value)
			}
		}
		id, ok := fields["processor"]
		if !ok {
			continue
		}
		info.LogicalThreads++
		if info.Model == "" {
			info.Model = fields["model name"]
		}
		for _, flag := range strings.Fields(fields["flags"]) {
			info.AVX2 = info.AVX2 || flag == "avx2"
			info.AVX512 = info.AVX512 || strings.HasPrefix(flag, "avx512")
			info.AMX = info.AMX || strings.HasPrefix(flag, "amx_")
		}
		topology := filepath.Join(sysRoot, "devices/system/cpu", "cpu"+id, "topology")
		core, err := os.ReadFile(filepath.Join(topology, "core_id"))
		if err != nil {
			return CPUInfo{}, err
		}
		pkg, err := os.ReadFile(filepath.Join(topology, "physical_package_id"))
		if err != nil {
			return CPUInfo{}, err
		}
		key := strings.TrimSpace(string(pkg)) + ":" + strings.TrimSpace(string(core))
		if cores[key] {
			continue
		}
		cores[key] = true
		kind, err := os.ReadFile(filepath.Join(topology, "core_type"))
		if err != nil && !os.IsNotExist(err) {
			return CPUInfo{}, err
		}
		coreType := strings.TrimSpace(string(kind))
		threadID, err := strconv.Atoi(id)
		if err != nil {
			return CPUInfo{}, err
		}
		if coreType == "" {
			if hybrid["cpu_core"][threadID] {
				coreType = "2"
			} else if hybrid["cpu_atom"][threadID] {
				coreType = "1"
			}
		}
		switch coreType {
		case "2":
			info.PCores++
		case "1":
			info.ECores++
		}
	}
	info.PhysicalCores = len(cores)
	nodes, err := os.ReadFile(filepath.Join(sysRoot, "devices/system/node/online"))
	if err != nil {
		return CPUInfo{}, err
	}
	nodeIDs, err := cpuList(string(nodes))
	info.NUMANodes = len(nodeIDs)
	return info, err
}

func cpuList(value string) (map[int]bool, error) {
	ids := make(map[int]bool)
	for _, part := range strings.Split(strings.TrimSpace(value), ",") {
		start, end, ranged := strings.Cut(part, "-")
		first, err := strconv.Atoi(start)
		if err != nil {
			return nil, fmt.Errorf("无法读取 CPU 或 NUMA 编号 %q: %w", part, err)
		}
		last := first
		if ranged {
			last, err = strconv.Atoi(end)
			if err != nil {
				return nil, err
			}
		}
		for id := first; id <= last; id++ {
			ids[id] = true
		}
	}
	return ids, nil
}

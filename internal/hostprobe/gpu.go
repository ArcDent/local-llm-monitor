package hostprobe

import (
	"context"
	"encoding/xml"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
)

type CommandRunner interface {
	Run(ctx context.Context, name string, args ...string) ([]byte, error)
}

type ExecRunner struct{}

func (ExecRunner) Run(ctx context.Context, name string, args ...string) ([]byte, error) {
	return exec.CommandContext(ctx, name, args...).Output()
}

type GPUProcess struct {
	PID           int
	Name, Type    string
	UsedVRAMBytes uint64
	UsedVRAMValid bool
}

type GPUInfo struct {
	Index                                        int
	StableID, StableIDSource, PCIBusID           string
	Vendor, Name, DriverVersion, ComputeCap      string
	TotalVRAMBytes, UsedVRAMBytes, FreeVRAMBytes uint64
	UtilizationPct, PowerWatts, TempC            *float64
	TelemetrySupported                           bool
	UnsupportedReason                            string
	Processes                                    []GPUProcess
}

type nvidiaCard struct {
	PCIBusID   string `xml:"id,attr"`
	UUID       string `xml:"uuid"`
	Name       string `xml:"product_name"`
	ComputeCap string `xml:"compute_capability"`
	Memory     struct {
		Total string `xml:"total"`
		Used  string `xml:"used"`
		Free  string `xml:"free"`
	} `xml:"fb_memory_usage"`
	Utilization string `xml:"utilization>gpu_util"`
	Power       struct {
		Draw    string `xml:"power_draw"`
		Instant string `xml:"instant_power_draw"`
		Average string `xml:"average_power_draw"`
	} `xml:"gpu_power_readings"`
	Temperature string `xml:"temperature>gpu_temp"`
	Processes   []struct {
		PID    int    `xml:"pid"`
		Name   string `xml:"process_name"`
		Type   string `xml:"type"`
		Memory string `xml:"used_memory"`
	} `xml:"processes>process_info"`
}

func ProbeGPUs(ctx context.Context, runner CommandRunner, sysPCIDir string) (gpus []GPUInfo, hasNVIDIA bool, note string, err error) {
	gpus, hasNVIDIA, note, err = probeNVIDIA(ctx, runner)
	if err != nil {
		return
	}
	entries, err := os.ReadDir(sysPCIDir)
	if os.IsNotExist(err) {
		return gpus, hasNVIDIA, note, nil
	}
	if err != nil {
		return gpus, hasNVIDIA, note, err
	}
	for _, entry := range entries {
		dir := filepath.Join(sysPCIDir, entry.Name())
		vendor, _ := os.ReadFile(filepath.Join(dir, "vendor"))
		class, _ := os.ReadFile(filepath.Join(dir, "class"))
		if strings.TrimSpace(string(vendor)) != "0x1002" || !strings.HasPrefix(strings.TrimSpace(string(class)), "0x03") {
			continue
		}
		name, _ := os.ReadFile(filepath.Join(dir, "product_name"))
		label := strings.TrimSpace(string(name))
		if label == "" {
			device, _ := os.ReadFile(filepath.Join(dir, "device"))
			label = fmt.Sprintf("AMD 显卡 (PCI %s %s)", entry.Name(), strings.TrimSpace(string(device)))
		}
		bus := strings.ToLower(entry.Name())
		gpus = append(gpus, GPUInfo{
			Index: len(gpus), Vendor: "AMD", Name: label,
			PCIBusID: bus, StableID: "amd:" + bus, StableIDSource: "pci_slot",
			UnsupportedReason: "AMD 显卡的数据采集将在后续版本支持，显存和 GPU 相关数据不可用",
		})
	}
	return gpus, hasNVIDIA, note, nil
}

func probeNVIDIA(ctx context.Context, runner CommandRunner) (gpus []GPUInfo, hasNVIDIA bool, note string, err error) {
	data, err := runner.Run(ctx, "nvidia-smi", "-q", "-x")
	if err != nil {
		return nil, false, "没有检测到可用的 NVIDIA 显卡，显存和 GPU 相关数据不可用", nil
	}
	var document struct {
		Driver string       `xml:"driver_version"`
		GPUs   []nvidiaCard `xml:"gpu"`
	}
	if err := xml.Unmarshal(data, &document); err != nil {
		return nil, false, "", fmt.Errorf("无法解析 nvidia-smi 输出: %w", err)
	}
	for index, card := range document.GPUs {
		total, totalOK := parseMiBBytes(card.Memory.Total)
		used, usedOK := parseMiBBytes(card.Memory.Used)
		free, freeOK := parseMiBBytes(card.Memory.Free)
		gpu := GPUInfo{
			Index: index, Vendor: "NVIDIA", Name: card.Name, DriverVersion: document.Driver, ComputeCap: card.ComputeCap,
			PCIBusID:       strings.ToLower(strings.TrimSpace(card.PCIBusID)),
			TotalVRAMBytes: total, UsedVRAMBytes: used, FreeVRAMBytes: free,
			UtilizationPct: optionalNumber(card.Utilization), PowerWatts: firstOptionalNumber(card.Power.Draw, card.Power.Instant, card.Power.Average), TempC: optionalNumber(card.Temperature),
			TelemetrySupported: totalOK && total > 0 && usedOK && freeOK,
		}
		if !gpu.TelemetrySupported {
			gpu.UnsupportedReason = "无法解析显卡显存读数"
		}
		if uuid := strings.TrimSpace(card.UUID); uuid != "" && uuid != "N/A" {
			gpu.StableID, gpu.StableIDSource = uuid, "uuid"
		} else if gpu.PCIBusID != "" {
			gpu.StableID, gpu.StableIDSource = "nvidia:"+gpu.PCIBusID, "pci_slot"
		} else {
			gpu.StableID, gpu.StableIDSource = "nvidia:index:"+strconv.Itoa(index), "index"
		}
		for _, proc := range card.Processes {
			memory, valid := parseMiBBytes(proc.Memory)
			gpu.Processes = append(gpu.Processes, GPUProcess{PID: proc.PID, Name: proc.Name, Type: proc.Type, UsedVRAMBytes: memory, UsedVRAMValid: valid})
		}
		gpus = append(gpus, gpu)
	}
	if len(gpus) == 0 {
		note = "没有检测到可用的 NVIDIA 显卡，显存和 GPU 相关数据不可用"
	}
	return gpus, len(gpus) > 0, note, nil
}

func parseMiBBytes(text string) (uint64, bool) {
	value := strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(text), "MiB"))
	mib, err := strconv.ParseUint(value, 10, 64-20)
	if err != nil {
		return 0, false
	}
	return mib << 20, true
}

func optionalNumber(text string) *float64 {
	var value float64
	if _, err := fmt.Sscan(text, &value); err != nil {
		return nil
	}
	return &value
}

func firstOptionalNumber(values ...string) *float64 {
	for _, text := range values {
		if v := optionalNumber(text); v != nil {
			return v
		}
	}
	return nil
}

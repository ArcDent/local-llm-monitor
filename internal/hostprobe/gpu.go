package hostprobe

import (
	"context"
	"encoding/xml"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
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
}

type GPUInfo struct {
	Index                                        int
	Vendor, Name, DriverVersion, ComputeCap      string
	TotalVRAMBytes, UsedVRAMBytes, FreeVRAMBytes uint64
	UtilizationPct, PowerWatts, TempC            *float64
	TelemetrySupported                           bool
	UnsupportedReason                            string
	Processes                                    []GPUProcess
}

type nvidiaCard struct {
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
		gpus = append(gpus, GPUInfo{
			Index: len(gpus), Vendor: "AMD", Name: label,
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
		gpu := GPUInfo{
			Index: index, Vendor: "NVIDIA", Name: card.Name, DriverVersion: document.Driver, ComputeCap: card.ComputeCap,
			TotalVRAMBytes: mibBytes(card.Memory.Total), UsedVRAMBytes: mibBytes(card.Memory.Used), FreeVRAMBytes: mibBytes(card.Memory.Free),
			UtilizationPct: optionalNumber(card.Utilization), PowerWatts: firstOptionalNumber(card.Power.Draw, card.Power.Instant, card.Power.Average), TempC: optionalNumber(card.Temperature),
			TelemetrySupported: true,
		}
		for _, proc := range card.Processes {
			gpu.Processes = append(gpu.Processes, GPUProcess{PID: proc.PID, Name: proc.Name, Type: proc.Type, UsedVRAMBytes: mibBytes(proc.Memory)})
		}
		gpus = append(gpus, gpu)
	}
	if len(gpus) == 0 {
		note = "没有检测到可用的 NVIDIA 显卡，显存和 GPU 相关数据不可用"
	}
	return gpus, len(gpus) > 0, note, nil
}

func mibBytes(text string) uint64 {
	var value uint64
	fmt.Sscan(text, &value)
	return value * 1024 * 1024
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

package hostprobe_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"local-llm-monitor/internal/hostprobe"
)

type commandFunc func(context.Context, string, ...string) ([]byte, error)

func (f commandFunc) Run(ctx context.Context, name string, args ...string) ([]byte, error) {
	return f(ctx, name, args...)
}

func nvidiaRunner(t *testing.T) hostprobe.CommandRunner {
	t.Helper()
	return commandFunc(func(_ context.Context, name string, args ...string) ([]byte, error) {
		if name != "nvidia-smi" || !reflect.DeepEqual(args, []string{"-q", "-x"}) {
			t.Fatalf("unexpected command: %s %v", name, args)
		}
		return fixture(t, "nvidia-smi.xml"), nil
	})
}

func TestProbeGPUsHomeLinux(t *testing.T) {
	gpus, hasNVIDIA, note, err := hostprobe.ProbeGPUs(context.Background(), nvidiaRunner(t), t.TempDir())
	if err != nil || !hasNVIDIA || note != "" || len(gpus) != 1 {
		t.Fatalf("GPUs = %+v, NVIDIA = %v, note = %q, err = %v", gpus, hasNVIDIA, note, err)
	}
	gpu := gpus[0]
	if gpu.Index != 0 || gpu.Vendor != "NVIDIA" || gpu.Name != "NVIDIA GeForce RTX 4080 Laptop GPU" || gpu.DriverVersion != "615.78" || gpu.ComputeCap != "8.9" {
		t.Fatalf("GPU identity = %+v", gpu)
	}
	if gpu.TotalVRAMBytes != 12884901888 || gpu.UsedVRAMBytes != 4294967296 || gpu.FreeVRAMBytes != 8321499136 || !gpu.TelemetrySupported || gpu.UnsupportedReason != "" {
		t.Fatalf("GPU memory and support = %+v", gpu)
	}
	if gpu.UtilizationPct == nil || *gpu.UtilizationPct != 42 || gpu.PowerWatts == nil || *gpu.PowerWatts != 85 || gpu.TempC == nil || *gpu.TempC != 62 {
		t.Fatalf("GPU telemetry = %+v", gpu)
	}
	want := []hostprobe.GPUProcess{
		{PID: 4101, Name: "/opt/fixtures/llama-server", Type: "C", UsedVRAMValid: true, UsedVRAMBytes: 3221225472},
		{PID: 4102, Name: "/opt/fixtures/desktop", Type: "G", UsedVRAMValid: true, UsedVRAMBytes: 536870912},
		{PID: 4103, Name: "/opt/fixtures/viewer", Type: "C+G", UsedVRAMValid: true, UsedVRAMBytes: 268435456},
	}
	if !reflect.DeepEqual(gpu.Processes, want) {
		t.Fatalf("processes = %+v, want %+v", gpu.Processes, want)
	}
}

func TestProbeGPUsStableUUID(t *testing.T) {
	const first = `<gpu id="00000000:0A:00.0"><uuid> GPU-ABCD </uuid></gpu>`
	const second = `<gpu id="00000000:0B:00.0"><uuid>GPU-EFGH</uuid></gpu>`
	for _, order := range []string{first + second, second + first} {
		runner := commandFunc(func(context.Context, string, ...string) ([]byte, error) {
			return []byte("<nvidia_smi_log>" + order + "</nvidia_smi_log>"), nil
		})
		gpus, _, _, err := hostprobe.ProbeGPUs(t.Context(), runner, t.TempDir())
		if err != nil || len(gpus) != 2 {
			t.Fatal(gpus, err)
		}
		want := map[string]string{"00000000:0a:00.0": "GPU-ABCD", "00000000:0b:00.0": "GPU-EFGH"}
		for _, gpu := range gpus {
			data, err := json.Marshal(gpu)
			var fields map[string]any
			if err != nil || json.Unmarshal(data, &fields) != nil {
				t.Fatal("无法读取显卡 JSON", err)
			}
			bus, _ := fields["PCIBusID"].(string)
			if want[bus] == "" || fields["StableID"] != want[bus] || fields["StableIDSource"] != "uuid" {
				t.Fatalf("按 UUID 匹配显卡失败：%s", data)
			}
			delete(want, bus)
		}
	}
}

func TestProbeGPUsStableIDFallback(t *testing.T) {
	const xml = `<nvidia_smi_log>
		<gpu id="00000000:0A:00.0"/>
		<gpu id="00000000:0B:00.0"><uuid> N/A </uuid></gpu>
		<gpu><uuid> </uuid></gpu>
	</nvidia_smi_log>`
	runner := commandFunc(func(context.Context, string, ...string) ([]byte, error) { return []byte(xml), nil })
	gpus, _, _, err := hostprobe.ProbeGPUs(t.Context(), runner, t.TempDir())
	if err != nil || len(gpus) != 3 {
		t.Fatal(gpus, err)
	}
	for i, want := range []struct{ id, source string }{
		{"nvidia:00000000:0a:00.0", "pci_slot"},
		{"nvidia:00000000:0b:00.0", "pci_slot"},
		{"nvidia:index:2", "index"},
	} {
		if gpus[i].StableID != want.id || gpus[i].StableIDSource != want.source {
			t.Errorf("GPU %d 的回退标识为 %q，来源为 %q", i, gpus[i].StableID, gpus[i].StableIDSource)
		}
	}
}

func TestProbeGPUsUnavailable(t *testing.T) {
	for _, tc := range []struct {
		name string
		data string
		err  error
	}{
		{name: "missing", err: exec.ErrNotFound},
		{name: "driver failure", err: errors.New("driver unavailable")},
		{name: "no cards", data: "<nvidia_smi_log><attached_gpus>0</attached_gpus></nvidia_smi_log>"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			runner := commandFunc(func(context.Context, string, ...string) ([]byte, error) { return []byte(tc.data), tc.err })
			gpus, available, note, err := hostprobe.ProbeGPUs(context.Background(), runner, t.TempDir())
			if err != nil || available || len(gpus) != 0 || !strings.Contains(note, "没有检测到可用的 NVIDIA 显卡") {
				t.Fatalf("GPUs = %+v, available = %v, note = %q, err = %v", gpus, available, note, err)
			}
		})
	}
}

func TestProbeGPUsAMD(t *testing.T) {
	for _, withNVIDIA := range []bool{false, true} {
		t.Run(fmt.Sprint(withNVIDIA), func(t *testing.T) {
			pci := t.TempDir()
			for name, class := range map[string]string{"0000:03:00.0": "0x030000", "0000:0A:00.0": "0x038000", "0000:03:00.1": "0x040300"} {
				writeFile(t, filepath.Join(pci, name, "vendor"), []byte("0x1002\n"))
				writeFile(t, filepath.Join(pci, name, "class"), []byte(class))
				writeFile(t, filepath.Join(pci, name, "device"), []byte("0x73bf\n"))
			}
			writeFile(t, filepath.Join(pci, "0000:03:00.0", "product_name"), []byte("AMD Radeon RX 6800\n"))
			var runner hostprobe.CommandRunner = commandFunc(func(context.Context, string, ...string) ([]byte, error) { return nil, exec.ErrNotFound })
			if withNVIDIA {
				runner = nvidiaRunner(t)
			}
			gpus, available, note, err := hostprobe.ProbeGPUs(context.Background(), runner, pci)
			offset := 0
			if withNVIDIA {
				offset = 1
			}
			if err != nil || available != withNVIDIA || len(gpus) != offset+2 || (!withNVIDIA && note == "") {
				t.Fatalf("GPUs = %+v, available = %v, note = %q, err = %v", gpus, available, note, err)
			}
			if gpus[offset].Name != "AMD Radeon RX 6800" || !strings.Contains(gpus[offset+1].Name, "0x73bf") {
				t.Fatalf("AMD names = %+v", gpus[offset:])
			}
			for i, gpu := range gpus[offset:] {
				bus := []string{"0000:03:00.0", "0000:0a:00.0"}[i]
				if gpu.StableID != "amd:"+bus || gpu.PCIBusID != bus || gpu.StableIDSource != "pci_slot" {
					t.Fatalf("AMD 显卡标识不符：%+v", gpu)
				}
				if gpu.Vendor != "AMD" || gpu.TelemetrySupported || !strings.Contains(gpu.UnsupportedReason, "后续版本支持") || gpu.TotalVRAMBytes != 0 || gpu.UtilizationPct != nil || len(gpu.Processes) != 0 {
					t.Fatalf("AMD support = %+v", gpu)
				}
			}
		})
	}
}

func TestProbeGPUsAllCardsAndUnavailableMetrics(t *testing.T) {
	xml := string(fixture(t, "nvidia-smi.xml"))
	start, end := strings.Index(xml, " <gpu id="), strings.Index(xml, "</gpu>")+len("</gpu>")
	second := strings.ReplaceAll(xml[start:end], "42 %", "N/A")
	second = strings.ReplaceAll(second, "85.00 W", "N/A")
	second = strings.ReplaceAll(second, "62 C", "N/A")
	xml = strings.Replace(xml, "</nvidia_smi_log>", second+"</nvidia_smi_log>", 1)
	runner := commandFunc(func(context.Context, string, ...string) ([]byte, error) { return []byte(xml), nil })
	gpus, available, _, err := hostprobe.ProbeGPUs(context.Background(), runner, t.TempDir())
	if err != nil || !available || len(gpus) != 2 {
		t.Fatalf("GPUs = %+v, available = %v, err = %v", gpus, available, err)
	}
	if gpus[1].Index != 1 || gpus[1].UtilizationPct != nil || gpus[1].PowerWatts != nil || gpus[1].TempC != nil || len(gpus[1].Processes) != 3 {
		t.Fatalf("second GPU = %+v", gpus[1])
	}
}

func TestProbeGPUsPowerDrawFallbackOrder(t *testing.T) {
	base := string(fixture(t, "nvidia-smi.xml"))
	const oldTag = "<gpu_power_readings><power_draw>85.00 W</power_draw><power_limit>150.00 W</power_limit></gpu_power_readings>"
	for _, tc := range []struct {
		name      string
		readings  string
		wantNil   bool
		wantWatts float64
	}{
		{
			name:      "prefer_power_draw",
			readings:  "<gpu_power_readings><power_draw>85.00 W</power_draw><instant_power_draw>91.50 W</instant_power_draw><average_power_draw>77.25 W</average_power_draw></gpu_power_readings>",
			wantWatts: 85.00,
		},
		{
			name:      "fallback_to_instant_when_legacy_na",
			readings:  "<gpu_power_readings><power_draw>N/A</power_draw><instant_power_draw>91.50 W</instant_power_draw><average_power_draw>77.25 W</average_power_draw></gpu_power_readings>",
			wantWatts: 91.50,
		},
		{
			name:      "fallback_to_instant_when_legacy_absent",
			readings:  "<gpu_power_readings><instant_power_draw>64.25 W</instant_power_draw><average_power_draw>58.00 W</average_power_draw></gpu_power_readings>",
			wantWatts: 64.25,
		},
		{
			name:      "fallback_to_average_when_instant_na",
			readings:  "<gpu_power_readings><instant_power_draw>N/A</instant_power_draw><average_power_draw>77.25 W</average_power_draw></gpu_power_readings>",
			wantWatts: 77.25,
		},
		{
			name:     "all_na",
			readings: "<gpu_power_readings><power_draw>N/A</power_draw><instant_power_draw>N/A</instant_power_draw><average_power_draw>N/A</average_power_draw></gpu_power_readings>",
			wantNil:  true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			doc := strings.Replace(base, oldTag, tc.readings, 1)
			runner := commandFunc(func(context.Context, string, ...string) ([]byte, error) { return []byte(doc), nil })
			gpus, available, _, err := hostprobe.ProbeGPUs(context.Background(), runner, t.TempDir())
			if err != nil || !available || len(gpus) != 1 {
				t.Fatalf("GPUs = %+v, available = %v, err = %v", gpus, available, err)
			}
			if tc.wantNil {
				if gpus[0].PowerWatts != nil {
					t.Fatalf("PowerWatts = %v, want nil", *gpus[0].PowerWatts)
				}
				return
			}
			if gpus[0].PowerWatts == nil || *gpus[0].PowerWatts != tc.wantWatts {
				t.Fatalf("PowerWatts = %v, want %v", gpus[0].PowerWatts, tc.wantWatts)
			}
		})
	}
}

func TestProbeGPUsRejectsInvalidVRAM(t *testing.T) {
	for _, tc := range []struct{ total, used, free string }{
		{"N/A", "0", "0"}, {"0 MiB", "0", "0"}, {"10 MiB", "", "10 MiB"}, {"10 MiB", "2 MiB", "N/A"},
	} {
		runner := commandFunc(func(context.Context, string, ...string) ([]byte, error) {
			return []byte(fmt.Sprintf("<log><gpu><fb_memory_usage><total>%s</total><used>%s</used><free>%s</free></fb_memory_usage></gpu></log>", tc.total, tc.used, tc.free)), nil
		})
		cards, ok, _, err := hostprobe.ProbeGPUs(t.Context(), runner, t.TempDir())
		if err != nil || !ok || len(cards) != 1 || cards[0].TelemetrySupported || cards[0].UnsupportedReason != "无法解析显卡显存读数" {
			t.Fatal(tc, cards, ok, err)
		}
	}
}

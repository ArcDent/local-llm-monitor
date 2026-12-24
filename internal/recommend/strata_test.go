package recommend

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/modelmeta"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/telemetry"
)

func strataFixture(t *testing.T) (RecommendInput, framework.StrataFitResult) {
	t.Helper()
	in := fixture(t, strata, 2*GiB, 12*GiB)
	in.Model = modelmeta.ModelMetadata{}
	in.Host.GPUs[1].Name = "B"
	in.Live.Cards[1].TotalVRAMBytes, in.Live.Cards[1].UsedVRAMBytes = 16*GiB, 4*GiB
	dir := t.TempDir()
	file := filepath.Join(dir, "model.gguf")
	if err := os.WriteFile(file, []byte("test"), 0600); err != nil {
		t.Fatal(err)
	}
	in.ModelPath = filepath.Join(dir, "strata-test.json")
	cfg := fmt.Appendf(nil, `{"model_name":"test","arch":"qwen35moe","exe":"component:strata-engine","args":["--native",%q,"--max-context","32768"]}`, file)
	if err := os.WriteFile(in.ModelPath, cfg, 0600); err != nil {
		t.Fatal(err)
	}
	return in, framework.StrataFitResult{Known: true, Verdict: "fits", VRAMBytes: 11 * GiB, RAMBytes: 15 * GiB,
		DefaultContext: 8192, Contexts: []int{32768, 8192, 16384}, KVBytesPerToken: 128 * 1024}
}

func TestStrataRecommendations(t *testing.T) {
	in, fit := strataFixture(t)
	var budgets []uint64
	s := Service{StrataFit: func(_ context.Context, q framework.StrataFitRequest) (framework.StrataFitResult, error) {
		if q.Model.Name != "test" || q.Version.ID != in.Version.ID || q.GPUName != "B" || q.FreeRAMBytes != in.Host.Memory.AvailableBytes {
			t.Fatalf("模型 %s，版本 %s，显卡 %s，可用内存 %d", q.Model.Name, q.Version.ID, q.GPUName, q.FreeRAMBytes)
		}
		budgets = append(budgets, q.FreeVRAMBytes)
		f := fit
		if q.FreeVRAMBytes < 7*GiB/2 {
			f.VRAMBytes, f.RAMBytes = 0, 0
			f.Verdict = "no"
			return f, nil
		}
		f.VRAMBytes = min(q.FreeVRAMBytes, 26*GiB)
		f.RAMBytes = min(26*GiB-f.VRAMBytes, sub(q.FreeRAMBytes, 10*GiB))
		f.DiskReadBytes = 26*GiB - f.VRAMBytes - f.RAMBytes
		if f.DiskReadBytes > 0 {
			f.Verdict = "slower"
		}
		return f, nil
	}}
	out := recommend(t, s, in)
	if !slices.Equal(budgets, []uint64{11 * GiB, 8 * GiB}) || out.Model.Format != modelmeta.FormatStrata || out.Model.TotalWeightBytes != 4 {
		t.Fatal(budgets, out.Model)
	}
	for i, tier := range out.Tiers {
		length, count := []int{8192, 32768, 8192}[i], []int{1, 1, 4}[i]
		p := flags(tier)
		if !tier.Available || !tier.Fit || tier.Source != strata || tier.Confidence != modelmeta.ConfidenceMedium || len(tier.Args) != 2 || p.integer("--max-context", 0) != length || p.integer("--parallel", 0) != count || !slices.Equal(tier.SelectedGPUIDs, []string{"GPU-1"}) {
			t.Fatal(tier)
		}
		kv := uint64(length*count) * fit.KVBytesPerToken
		u := tier.Usage
		extraKV := kv - GiB
		if u.VRAMTotalBytes != 12*GiB || u.VRAMKVBytes != kv || u.RAMWeightsBytes != 15*GiB+extraKV || u.RAMMarginBytes != 8*GiB || u.RAMTotalBytes != u.RAMWeightsBytes+u.RAMMarginBytes {
			t.Fatal(u)
		}
		if r := estimate(t, s, in, tier.Args, tier.Env); !r.Fit || r.Usage != tier.Usage || !slices.Equal(r.PerGPU, tier.PerGPU) {
			t.Fatal(r)
		}
	}
	if r := estimate(t, s, in, nil, nil); r.Usage.VRAMKVBytes != 32768*fit.KVBytesPerToken {
		t.Fatal(r.Usage)
	}
	in.Host.Memory.AvailableBytes = 26 * GiB
	args := []instance.ArgEntry{{Flag: "--max-context", Value: "16384"}, {Flag: "--parallel", Value: "2"}}
	if r := estimate(t, s, in, args, nil); !r.Fit || r.Usage.VRAMKVBytes != 4*GiB || r.Usage.RAMWeightsBytes != 16*GiB || !hasText(r.Warnings, "2.0 GiB") {
		t.Fatal(r)
	}
	budgets = nil
	args[0].Value = "2048"
	if r := estimate(t, s, in, args, nil); !r.Fit || r.Usage.VRAMTotalBytes != 12*GiB || r.Usage.VRAMKVBytes != GiB/2 || !slices.Equal(budgets, []uint64{11 * GiB}) {
		t.Fatal(r, budgets)
	}
	in.Host.Memory.AvailableBytes = 72 * GiB
	card := &in.Live.Cards[1]
	card.FreeVRAMBytes, card.UsedVRAMBytes = 6*GiB, 10*GiB
	budgets = nil
	args[0].Value = "24576"
	if r := estimate(t, s, in, args, nil); r.Fit || !slices.Equal(budgets, []uint64{5 * GiB}) {
		t.Fatal(r, budgets)
	}
	budgets = nil
	tiers := recommend(t, s, in).Tiers
	if tiers[1].ContextLength != 16384 || tiers[2].Concurrency != 2 || !tiers[1].Fit || !tiers[2].Fit || !slices.Equal(budgets, []uint64{5 * GiB, 2 * GiB, 4 * GiB, 3 * GiB}) {
		t.Fatal(tiers, budgets)
	}
	card.FreeVRAMBytes = 32 * GiB / 10
	card.UsedVRAMBytes = card.TotalVRAMBytes - card.FreeVRAMBytes
	card.Processes = []telemetry.LiveGPUProcess{{InstanceID: "other", InstanceName: "已有实例", UsedVRAMBytes: 9 * GiB}}
	budgets = nil
	for i, tier := range recommend(t, s, in).Tiers {
		ev := tier.Eviction
		if tier.Fit || tier.ContextLength != 8192 || tier.Concurrency != []int{1, 1, 2}[i] || ev == nil || !ev.CanFitAfter || len(ev.Instances) != 1 || ev.Instances[0].InstanceID != "other" || ev.TargetTier != tier.ID {
			t.Fatal(tier, ev)
		}
	}
	free := card.FreeVRAMBytes - GiB
	if !slices.Equal(budgets, []uint64{free, free + 9*GiB, free - GiB, free - 2*GiB, free + 8*GiB}) {
		t.Fatal(budgets)
	}
}

func TestStrataModelFlags(t *testing.T) {
	in, fit := strataFixture(t)
	s := Service{StrataFit: func(context.Context, framework.StrataFitRequest) (framework.StrataFitResult, error) { return fit, nil }}
	for _, tc := range []struct {
		exe, arch, flag string
		parallel        bool
	}{
		{"strata-glimmer", "muse-glimmer", "--ctx", true},
		{"strata-ling32", "ling32", "--ctx", false},
		{"strata-nemochonk", "nemochonk", "--ctx", false},
		{"strata-engine", "hy4-flash", "--context", false},
	} {
		file := filepath.Join(filepath.Dir(in.ModelPath), "model.gguf")
		cfg := fmt.Appendf(nil, `{"exe":"component:%s","arch":%q,"args":["--model",%q,%q,"8192"]}`, tc.exe, tc.arch, file, tc.flag)
		if err := os.WriteFile(in.ModelPath, cfg, 0600); err != nil {
			t.Fatal(err)
		}
		for _, tier := range recommend(t, s, in).Tiers {
			p := flags(tier)
			if tier.ID == TierConcurrent && !tc.parallel {
				if tier.Available || len(tier.Args) != 0 || tier.UnavailableReason != "这个模型的引擎一次只处理一个请求。" {
					t.Fatal(tc.arch, tier)
				}
				continue
			}
			if !tier.Available || p.integer(tc.flag, 0) != tier.ContextLength || p.enabled("--max-context") || p.enabled("--parallel") != tc.parallel {
				t.Fatal(tc.arch, tier)
			}
		}
		args := []instance.ArgEntry{{Flag: tc.flag, Value: "16384"}}
		if r := estimate(t, s, in, args, nil); !r.Fit || r.Usage.VRAMKVBytes != 2*GiB {
			t.Fatal(tc.arch, r)
		}
		d := DiagnoseOOM(OOMDiagnoseInput{FrameworkVersion: in.Version, Config: instance.InstanceConfig{ModelPath: in.ModelPath, Args: args}, Logs: "CUDA out of memory"})
		if !strings.Contains(d.Summary, tc.flag) || strings.Contains(d.Summary, "--parallel") != tc.parallel || len(d.SuggestedChanges) != 1 || d.SuggestedChanges[0].Flag != tc.flag || d.SuggestedChanges[0].NewValue != "8192" {
			t.Fatal(tc.arch, d)
		}
	}
}

func TestStrataUnavailableAndDisk(t *testing.T) {
	in, fit := strataFixture(t)
	s := Service{StrataFit: func(context.Context, framework.StrataFitRequest) (framework.StrataFitResult, error) { return fit, nil }}
	delete(in.Version.Capabilities, "--parallel")
	fit.DiskReadBytes = 2 * GiB
	tiers := recommend(t, s, in).Tiers
	if !tiers[0].Fit || !hasText(tiers[0].Warnings, "内存放不下的 2.0 GiB 会边跑边从硬盘读，速度明显变慢") || flags(tiers[0]).enabled("--parallel") || tiers[2].Available || !strings.Contains(tiers[2].UnavailableReason, "--parallel") {
		t.Fatal(tiers)
	}
	fit.DiskReadBytes, fit.Verdict = 0, "slower"
	if r := estimate(t, s, in, nil, nil); !r.Fit || !hasText(r.Warnings, "速度明显变慢") {
		t.Fatal(r)
	}
	fit.Known = false
	for _, tier := range recommend(t, s, in).Tiers {
		if tier.Available || tier.Fit || tier.UnavailableReason == "" || tier.Eviction != nil {
			t.Fatal(tier)
		}
	}
}

func TestStrataCalibrationSkipped(t *testing.T) {
	if err := RecordCalibration(t.Context(), nil, store.CalibrationRecord{Framework: strata}); err != nil {
		t.Fatal(err)
	}
	if _, _, n, applied, err := LookupCalibration(t.Context(), nil, CalibrationQuery{Framework: strata}); err != nil || n != 0 || applied {
		t.Fatal(n, applied, err)
	}
}

func TestStrataOOM(t *testing.T) {
	in, _ := strataFixture(t)
	d := DiagnoseOOM(OOMDiagnoseInput{FrameworkVersion: in.Version, Config: instance.InstanceConfig{ModelPath: in.ModelPath}, Logs: "CUDA out of memory"})
	if c := d.SuggestedChanges; d.Kind != OOMVRAM || len(c) != 1 || c[0].Flag != "--max-context" || c[0].NewValue != "16384" {
		t.Fatal(d)
	}
	cfg := instance.InstanceConfig{Args: []instance.ArgEntry{{Flag: "--max-context", Value: "32768"}, {Flag: "--parallel", Value: "4"}}}
	for _, line := range []string{"CUDA out of memory", "strata-q36: not enough VRAM for 4 slots at a context of 32768", "strata generate: cudaMalloc(4096) for the weight arena failed (out of memory)"} {
		d := DiagnoseOOM(OOMDiagnoseInput{FrameworkVersion: in.Version, Config: cfg, Logs: line})
		c := d.SuggestedChanges
		if d.Kind != OOMVRAM || len(c) != 2 || c[0].Flag != "--max-context" || c[0].NewValue != "16384" || c[1].Flag != "--parallel" || c[1].NewValue != "2" {
			t.Fatal(d)
		}
	}
}

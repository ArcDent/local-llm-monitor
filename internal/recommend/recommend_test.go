package recommend

import (
	"fmt"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/modelmeta"
	"local-llm-monitor/internal/telemetry"
	"local-llm-monitor/internal/unitgen"
)

func fixture(t *testing.T, fw string, free ...uint64) RecommendInput {
	t.Helper()
	cat, err := framework.LoadParamCatalog(fw)
	if err != nil {
		t.Fatal(err)
	}
	v := framework.FrameworkVersion{Framework: fw, ID: "version"}
	v.Capabilities = map[string]framework.ParamDef{}
	for _, p := range cat.All() {
		v.Capabilities[p.Canonical] = p
	}
	in := RecommendInput{Version: v, Host: hostprobe.HostSnapshot{CPU: hostprobe.CPUInfo{Model: "cpu", AVX2: true, PhysicalCores: 12, PCores: 8, ECores: 4, NUMANodes: 2}, Memory: hostprobe.MemoryInfo{TotalBytes: 80 * GiB, AvailableBytes: 72 * GiB}},
		Live: telemetry.LiveGPUSnapshot{UpdatedAt: time.Now().UnixMilli()},
		Model: modelmeta.ModelMetadata{ModelPath: "/models/test.gguf", Architecture: "llama", Confidence: modelmeta.ConfidenceHigh, Format: modelmeta.FormatHF, LayerCount: 32, Quantization: "BF16", MaxContextLength: 32768, NonExpertBytes: 4 * GiB, Fingerprint: "model",
			KV: modelmeta.KVSpec{Kind: modelmeta.AttentionGQA, TotalLayers: 32, StandardAttentionLayers: 32, NumKVHeads: 8, HeadDimK: 128, HeadDimV: 128}}}
	for i, available := range free {
		id := fmt.Sprintf("GPU-%d", i)
		total := max(24*GiB, available)
		in.Host.GPUs = append(in.Host.GPUs, hostprobe.GPUInfo{Index: i, StableID: id, Name: "A", Vendor: "NVIDIA", ComputeCap: "9.0", TotalVRAMBytes: total})
		in.Live.Cards = append(in.Live.Cards, telemetry.LiveGPUCard{StableID: id, Index: i, FreeVRAMBytes: available, TotalVRAMBytes: total, UsedVRAMBytes: total - available, TelemetrySupported: true, Monitored: false})
	}
	if fw == llama {
		in.Model.Format = modelmeta.FormatGGUF
	} else {
		in.Model.ModelPath = "/models/hf"
	}
	if fw == kt {
		in.Version.Components = map[string]string{"sglang-kt": "0.6.1", "kt-kernel": "0.6.2"}
	}
	return in
}
func moe(in *RecommendInput) {
	m := &in.Model
	m.IsMoE = true
	m.ExpertCount = 16
	m.ExpertsUsed = 2
	m.MoELayerCount = 4
	m.RoutedExpertBytes = 16 * GiB
	m.RoutedExpertBytesByLayer = []uint64{GiB, 3 * GiB, 5 * GiB, 7 * GiB}
}
func recommend(t *testing.T, s Service, in RecommendInput) RecommendationResponse {
	t.Helper()
	out, err := s.Recommend(t.Context(), in)
	if err != nil {
		t.Fatal(err)
	}
	if out.Eligible && len(out.Tiers) != 3 {
		t.Fatalf("档位数 %d", len(out.Tiers))
	}
	return out
}
func estimate(t *testing.T, s Service, in RecommendInput, args []instance.ArgEntry, env []unitgen.EnvPair) EstimateResponse {
	t.Helper()
	r, err := s.EstimateCustom(t.Context(), EstimateInput{RecommendInput: in, Args: args, Env: env})
	if err != nil {
		t.Fatal(err)
	}
	return r
}
func flags(tier RecommendationTier) params {
	p := params{}
	for _, a := range tier.Args {
		p[a.Flag] = a.Value
	}
	return p
}
func hasText(messages []string, text string) bool {
	return strings.Contains(strings.Join(messages, " "), text)
}

func TestTiersAndDraftAgree(t *testing.T) {
	for _, fw := range []string{llama, sglang, vllm, kt} {
		t.Run(fw, func(t *testing.T) {
			in := fixture(t, fw, 6*GiB, 48*GiB)
			if fw == kt {
				moe(&in)
			}
			out := recommend(t, Service{}, in)
			for i, tier := range out.Tiers {
				if !tier.Available || !tier.Fit || tier.ID != []TierID{TierSpeed, TierLongContext, TierConcurrent}[i] || tier.Label != []string{"速度优先", "长上下文", "多并发"}[i] || tier.ContextLength != []int{8192, 32768, 4096}[i] || tier.Concurrency != []int{1, 1, 16}[i] {
					t.Fatalf("档位 %d: %+v", i, tier)
				}
				if !slices.Equal(tier.SelectedGPUIDs, []string{"GPU-1"}) || len(tier.Env) != 1 || tier.Env[0].Value != "GPU-1" || len(tier.PerGPU) != 2 || tier.PerGPU[1].NeededVRAMBytes != 0 {
					t.Fatalf("选卡: %+v", tier)
				}
				if tier.Usage.VRAMMarginBytes != ceilDiv(48*GiB, 20) || tier.Usage.RAMMarginBytes != 8*GiB || tier.Usage.VRAMKVBytes != uint64(tier.ContextLength*tier.Concurrency)*128*1024 {
					t.Fatalf("显存或内存: %+v", tier.Usage)
				}
				for _, a := range tier.Args {
					if def, ok := in.Version.Capabilities[a.Flag]; !ok || def.Protected {
						t.Fatalf("不应输出 %s", a.Flag)
					}
				}
				if fw == llama && (flags(tier)["--fit"] != "off" || flags(tier).integer("--ctx-size", 0) != tier.ContextLength*tier.Concurrency) {
					t.Fatal(tier.Args)
				}
				r := estimate(t, Service{}, in, tier.Args, tier.Env)
				if !r.Fit || r.Usage != tier.Usage || !slices.Equal(r.PerGPU, tier.PerGPU) || !slices.Equal(r.SelectedGPUIDs, tier.SelectedGPUIDs) {
					t.Fatalf("回填前 %+v\n回填后 %+v", tier, r)
				}
			}
		})
	}
}

func TestRequiredLaunchCapabilities(t *testing.T) {
	for _, fw := range []string{sglang, kt, llama} {
		in := fixture(t, fw, 48*GiB)
		missing := "--enable-metrics"
		switch fw {
		case kt:
			moe(&in)
		case llama:
			missing = "--mmproj"
			in.CompanionPaths = []string{"/models/mmproj.gguf"}
			in.Model.CompanionNonExpertBytes = GiB
		}
		args := recommend(t, Service{}, in).Tiers[0].Args
		delete(in.Version.Capabilities, missing)
		want := "当前框架版本不支持启动所需参数 " + missing
		for _, tier := range recommend(t, Service{}, in).Tiers {
			if tier.Available || tier.Fit || tier.UnavailableReason != want || tier.Eviction != nil {
				t.Fatal(fw, tier)
			}
		}
		if r := estimate(t, Service{}, in, args, nil); r.Fit || !hasText(r.Warnings, want) || r.Eviction != nil {
			t.Fatal(fw, r)
		}
	}
	in := fixture(t, llama, 24*GiB)
	args := append(recommend(t, Service{}, in).Tiers[0].Args, instance.ArgEntry{Flag: "--metrics"}, instance.ArgEntry{Flag: "--no-slots"})
	if r := estimate(t, Service{}, in, args, nil); r.Fit || !hasText(r.Warnings, "不能同时使用 --metrics 和 --no-slots") {
		t.Fatal(r)
	}
}

func TestSGLangPoolAndPagedExperts(t *testing.T) {
	in := fixture(t, sglang, 16*GiB)
	speed := recommend(t, Service{}, in).Tiers[0]
	p := flags(speed)
	if !speed.Fit || p.number("--mem-fraction-static") != 5.0/16 || p["--max-total-tokens"] != "8192" || p["--context-length"] != "8192" || p["--max-running-requests"] != "1" {
		t.Fatalf("普通池: %+v", speed)
	}
	in.Model.KV.Kind = modelmeta.AttentionHybridLinear
	in.Model.KV.LinearStateBytesPerReq = 128 * MiB
	in.Model.KV.LinearStatePaddingRatio = 1.25
	hybrid := recommend(t, Service{}, in).Tiers[0]
	if hybrid.Usage.VRAMKVBytes != GiB+160*MiB || !hasText(hybrid.Warnings, "混合状态池") || flags(hybrid).number("--mem-fraction-static") == float64(hybrid.Usage.VRAMKVBytes+4*GiB)/(16*GiB) {
		t.Fatalf("混合池: %+v", hybrid)
	}
	in = fixture(t, sglang, 16*GiB)
	moe(&in)
	in.Model.RoutedExpertBytes += 1
	speed = recommend(t, Service{}, in).Tiers[0]
	p = flags(speed)
	if !speed.Fit || !p.enabled("--enable-paged-experts") || p["--paged-experts-host-memory-gb"] != "17" || p.integer("--paged-experts-num-resident", 0) < 2 || speed.Usage.RAMPinnedBytes != 16*GiB+1 || speed.Usage.RAMTotalBytes != 25*GiB+1 {
		t.Fatalf("分页专家: %+v", speed)
	}
	for _, key := range []string{"quant", "ram", "--enable-paged-experts", "--paged-experts-host-memory-gb", "--paged-experts-num-resident"} {
		bad := fixture(t, sglang, 16*GiB)
		moe(&bad)
		switch key {
		case "quant":
			bad.Model.Quantization = "Q4_K_M"
		case "ram":
			bad.Host.Memory.AvailableBytes = 24*GiB - 1
			bad.Host.Memory.SwapTotalBytes = 200 * GiB
		default:
			delete(bad.Version.Capabilities, key)
		}
		tier := recommend(t, Service{}, bad).Tiers[0]
		if tier.Fit || flags(tier).enabled("--enable-paged-experts") || tier.Usage.VRAMWeightsBytes != 20*GiB || tier.Usage.RAMPinnedBytes != 0 {
			t.Fatalf("%s 降级: %+v", key, tier)
		}
	}
	in = fixture(t, sglang, 12*GiB)
	moe(&in)
	speed = recommend(t, Service{}, in).Tiers[0]
	if speed.Fit || flags(speed).integer("--paged-experts-num-resident", 0) != in.Model.ExpertsUsed {
		t.Fatalf("常驻槽位: %+v", speed)
	}
	in = fixture(t, sglang, 19*GiB, 19*GiB)
	moe(&in)
	speed = recommend(t, Service{}, in).Tiers[0]
	if !speed.Fit || flags(speed).enabled("--enable-paged-experts") || flags(speed)["--tp-size"] != "2" {
		t.Fatalf("张量并行: %+v", speed)
	}
	delete(in.Version.Capabilities, "--mem-fraction-static")
	for _, tier := range recommend(t, Service{}, in).Tiers {
		if tier.Available || tier.Fit || !strings.Contains(tier.UnavailableReason, "--mem-fraction-static") {
			t.Fatal(tier)
		}
	}
}

func TestVLLMPhysicalLimitAndQuantizedSearch(t *testing.T) {
	in := fixture(t, vllm, 12*GiB)
	out := recommend(t, Service{}, in)
	speed, long, concurrent := out.Tiers[0], out.Tiers[1], out.Tiers[2]
	if flags(speed).number("--gpu-memory-utilization") != 10.0/24 || !speed.Fit || flags(speed).enabled("--cpu-offload-gb") {
		t.Fatal(speed)
	}
	if !long.Fit || long.KVDType != "fp8" || long.ContextLength != int((12*GiB-ceilDiv(24*GiB, 20)-9*GiB)/(64*1024)) {
		t.Fatalf("长上下文: %+v", long)
	}
	if !concurrent.Fit || concurrent.Concurrency != 2 {
		t.Fatalf("多并发: %+v", concurrent)
	}
	delete(in.Version.Capabilities, "--kv-cache-dtype")
	fallback := recommend(t, Service{}, in).Tiers[1]
	if fallback.KVDType != "auto" || fallback.ContextLength != long.ContextLength/2 || fallback.Usage.VRAMKVBytes != uint64(fallback.ContextLength)*128*1024 {
		t.Fatalf("缺少量化能力: %+v", fallback)
	}
	in.Model.NonExpertBytes = 16 * GiB
	out = recommend(t, Service{}, in)
	if !hasText(out.Warnings, "--cpu-offload-gb") {
		t.Fatal(out.Warnings)
	}
	for _, tier := range out.Tiers {
		if tier.Fit || flags(tier).enabled("--cpu-offload-gb") || flags(tier).number("--gpu-memory-utilization") > float64(12*GiB-tier.Usage.VRAMMarginBytes)/(24*GiB) {
			t.Fatal(tier)
		}
	}
	in = fixture(t, vllm, 14*GiB, 12*GiB)
	in.Model.NonExpertBytes = 10 * GiB
	speed = recommend(t, Service{}, in).Tiers[0]
	if !speed.Fit || flags(speed)["--tensor-parallel-size"] != "2" || flags(speed).number("--gpu-memory-utilization") != 10.5/24 {
		t.Fatal(speed)
	}
	in.Model.KV.NumKVHeads = 3
	if tier := recommend(t, Service{}, in).Tiers[0]; tier.Fit || len(tier.SelectedGPUIDs) != 1 {
		t.Fatal(tier)
	}
}

func TestKTransformersEligibilityMethodsAndExperts(t *testing.T) {
	for _, reason := range []string{"MoE", "8.0", "AVX2"} {
		in := fixture(t, kt, 20*GiB)
		if reason != "MoE" {
			moe(&in)
		}
		if reason == "8.0" {
			in.Host.GPUs[0].ComputeCap = "7.5"
		}
		if reason == "AVX2" {
			in.Host.CPU.AVX2 = false
		}
		out := recommend(t, Service{}, in)
		if out.Eligible || !strings.Contains(out.IneligibleReason, reason) {
			t.Fatalf("%s: %+v", reason, out)
		}
	}
	for _, tc := range []struct {
		q, method string
		amx       bool
	}{{"BF16", "BF16", false}, {"FP8", "FP8", false}, {"GPTQ_INT4", "GPTQ_INT4", false}, {"INT4", "AMXINT4", true}, {"INT8", "AMXINT8", true}} {
		in := fixture(t, kt, 17*GiB)
		moe(&in)
		in.Model.Quantization = tc.q
		in.Host.CPU.AMX = tc.amx
		in.Version.Components = map[string]string{"sglang-kt": "0.6.1", "kt-kernel": "0.6.2"}
		speed := recommend(t, Service{}, in).Tiers[0]
		p := flags(speed)
		if !speed.Fit || p["--kt-method"] != tc.method || p["--kt-num-gpu-experts"] != "5" || p["--kt-cpuinfer"] != "8" || p["--kt-threadpool-count"] != "2" || speed.Usage.RAMPinnedBytes != 11*GiB || speed.Usage.VRAMWeightsBytes != 9*GiB {
			t.Fatalf("%s: %+v", tc.q, speed)
		}
	}
	in := fixture(t, kt, 17*GiB)
	moe(&in)
	in.Host.CPU.ECores = 0
	in.Version.Components = map[string]string{"kt-kernel": "0.5.2.post1"}
	tier := recommend(t, Service{}, in).Tiers[0]
	if tier.Fit || tier.Available || !strings.Contains(tier.UnavailableReason, "GGUF 配套权重目录") || flags(tier).enabled("--kt-method") {
		t.Fatal(tier)
	}
	in.CompanionPaths = []string{"/models/experts.gguf"}
	tier = recommend(t, Service{}, in).Tiers[0]
	if tier.Fit || tier.Available || !strings.Contains(tier.UnavailableReason, "请选择该文件所在目录") || flags(tier).enabled("--kt-method") {
		t.Fatal(tier)
	}
	if r := estimate(t, Service{}, in, tier.Args, nil); r.Fit || !hasText(r.Warnings, "请选择该文件所在目录") {
		t.Fatal(r)
	}
}

func TestHeterogeneousAndConfidence(t *testing.T) {
	for _, fw := range []string{llama, vllm, sglang} {
		in := fixture(t, fw, 14*GiB, 16*GiB)
		in.Host.GPUs[1].Name = "B"
		in.Model.NonExpertBytes = 15 * GiB
		tier := recommend(t, Service{}, in).Tiers[0]
		if fw == llama {
			if !tier.Fit || !flags(tier).enabled("--tensor-split") || tier.Env[0].Value != "GPU-1,GPU-0" || tier.Usage.RAMWeightsBytes > 0 {
				t.Fatal(tier)
			}
		} else if tier.Fit || len(tier.SelectedGPUIDs) != 1 {
			t.Fatal(tier)
		}
	}
	for _, why := range []string{"wsl", "stale", "unknown", "low", "missing", "empty"} {
		in := fixture(t, sglang, 24*GiB, 20*GiB)
		switch why {
		case "wsl":
			in.Host.System.IsWSL2 = true
		case "stale":
			in.Live.UpdatedAt -= 6001
		case "unknown":
			in.Model.UnknownArchitecture = true
		case "low":
			in.Model.Confidence = modelmeta.ConfidenceLow
		case "missing":
			in.Live.Cards[1].TelemetrySupported = false
			in.Live.Cards[1].FreeVRAMBytes = 0
		case "empty":
			in.Live.Cards = nil
		}
		out := recommend(t, Service{}, in)
		if len(out.Warnings) == 0 {
			t.Fatal(why)
		}
		for _, tier := range out.Tiers {
			if tier.Fit || tier.Confidence != modelmeta.ConfidenceLow || tier.Usage.VRAMWeightsBytes == 0 {
				t.Fatalf("%s: %+v", why, tier)
			}
		}
		r := estimate(t, Service{}, in, nil, nil)
		if r.Fit || r.Confidence != modelmeta.ConfidenceLow || len(r.Warnings) == 0 {
			t.Fatal(why, r)
		}
	}
}

func TestEvictionAndDelta(t *testing.T) {
	in := fixture(t, vllm, 6*GiB)
	in.Live.Cards[0].Processes = []telemetry.LiveGPUProcess{
		{PID: 1, InstanceID: "a", UsedVRAMBytes: GiB}, {PID: 1, InstanceID: "a", UsedVRAMBytes: GiB}, {PID: 2, InstanceID: "a", UsedVRAMBytes: GiB},
		{PID: 3, InstanceID: "b", UsedVRAMBytes: 4 * GiB}, {PID: 4, InstanceID: "c", UsedVRAMBytes: 3 * GiB}, {PID: 5, UsedVRAMBytes: GiB},
	}
	in.InstanceRAMBytes = map[string]uint64{"a": 512 * MiB}
	out := recommend(t, Service{}, in)
	ev := out.Tiers[0].Eviction
	if out.UnmanagedVRAMBytes != GiB || ev == nil || len(ev.Instances) != 2 || ev.ReclaimVRAMBytes != 6*GiB || ev.ReclaimRAMBytes != 512*MiB || !ev.CanFitAfter || in.Live.Cards[0].FreeVRAMBytes != 6*GiB {
		t.Fatalf("停服建议: %+v", ev)
	}
	in.Live.Cards[0].Processes = append(in.Live.Cards[0].Processes, telemetry.LiveGPUProcess{PID: 6, InstanceID: "d", UsedVRAMBytes: 7 * GiB})
	r := estimate(t, Service{}, in, []instance.ArgEntry{{Flag: "--max-model-len", Value: "8192"}, {Flag: "--max-num-seqs", Value: "1"}, {Flag: "--gpu-memory-utilization", Value: "0.45"}}, nil)
	if r.Fit || r.Eviction == nil || len(r.Eviction.Instances) != 1 || r.Eviction.Instances[0].InstanceID != "d" {
		t.Fatalf("单实例: %+v", r)
	}
	for _, tc := range []struct {
		prev, cur uint64
		changed   bool
	}{{GiB, GiB + 256*MiB, false}, {GiB, GiB - 256*MiB - 1, true}, {20 * GiB, 19 * GiB, false}, {20 * GiB, 21*GiB + 1, true}} {
		live := fixture(t, llama, tc.cur-MiB, MiB).Live
		changed, cur, delta := CheckResourceDelta(tc.prev, live)
		if changed != tc.changed || cur != tc.cur || delta != int64(tc.cur)-int64(tc.prev) {
			t.Fatal(tc, changed, cur, delta)
		}
	}
}

func TestCustomLimitsAndDraft(t *testing.T) {
	in := fixture(t, llama, 8*GiB, 20*GiB)
	args := []instance.ArgEntry{{Flag: "-ngl", Value: "16"}, {Flag: "-np", Value: "4"}, {Flag: "-c", Value: "16384"}, {Flag: "--cache-type-k", Value: "q8_0"}}
	r := estimate(t, Service{}, in, args, []unitgen.EnvPair{{Key: visibleDevices, Value: "1"}})
	if !r.Fit || r.PerGPU[0].Index != 1 || r.Usage.RAMWeightsBytes != 2*GiB || r.Usage.RAMKVBytes != r.Usage.VRAMKVBytes || r.Usage.VRAMKVBytes != in.Model.KV.EstimateBytes(4096, 4, 8.5, 16)/2 {
		t.Fatal(r)
	}
	for _, fw := range []string{sglang, vllm} {
		in = fixture(t, fw, 16*GiB)
		pool, graph := "--mem-fraction-static", "--disable-cuda-graph"
		if fw == vllm {
			pool, graph = "--gpu-memory-utilization", "--enforce-eager"
		}
		for _, frac := range []float64{0.1, 0.99} {
			r = estimate(t, Service{}, in, []instance.ArgEntry{{Flag: pool, Value: strconv.FormatFloat(frac, 'f', 2, 64)}, {Flag: graph}}, nil)
			if r.Fit || r.Usage.VRAMOverheadBytes != 3*GiB || len(r.Warnings) == 0 {
				t.Fatal(fw, frac, r)
			}
		}
	}
	in = fixture(t, sglang, 20*GiB)
	in.Host.Memory.TotalBytes = 30 * GiB
	in.Host.Memory.AvailableBytes = 4 * GiB
	in.Host.Memory.SwapTotalBytes = math.MaxUint64
	r = estimate(t, Service{}, in, nil, nil)
	if r.Fit || r.Usage.RAMMarginBytes != 4*GiB {
		t.Fatal(r)
	}
}

func TestKTransformersCompanionPathsAndExpertPool(t *testing.T) {
	hf, gguf := t.TempDir(), t.TempDir()
	for _, file := range []string{filepath.Join(hf, "model.safetensors"), filepath.Join(gguf, "experts.gguf")} {
		if err := os.WriteFile(file, nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	in := fixture(t, kt, 48*GiB)
	moe(&in)
	in.Model.ModelPath = hf
	in.Host.CPU.ECores = 0
	for _, paths := range [][]string{nil, {hf + "/."}} {
		in.CompanionPaths = paths
		tier := recommend(t, Service{}, in).Tiers[0]
		p := flags(tier)
		if !tier.Fit || p["--kt-method"] != "BF16" || p["--kt-cpuinfer"] != "11" || p.enabled("--kt-weight-path") || tier.Usage.VRAMWeightsBytes != 20*GiB || tier.Usage.RAMPinnedBytes != 0 {
			t.Fatal(tier)
		}
	}
	in.Model.ModelPath = "/models/other"
	in.CompanionPaths = []string{hf}
	native := recommend(t, Service{}, in).Tiers[0]
	if !native.Fit || flags(native)["--kt-method"] != "BF16" {
		t.Fatal(native)
	}
	delete(in.Version.Capabilities, "--kt-weight-path")
	for _, paths := range [][]string{nil, {hf}, {gguf}} {
		in.CompanionPaths = paths
		tier := recommend(t, Service{}, in).Tiers[0]
		if tier.Fit || tier.Available || !strings.Contains(tier.UnavailableReason, "--kt-weight-path") || estimate(t, Service{}, in, native.Args, nil).Fit {
			t.Fatal(tier)
		}
	}
	in.Version.UnknownFlags = []framework.UnknownFlag{{Flag: "--kt-weight-path"}}
	in.Version.Components["sglang-kt"] = "0.5.2"
	in.CompanionPaths = nil
	if tier := recommend(t, Service{}, in).Tiers[0]; tier.Available || tier.Fit {
		t.Fatal(tier)
	}
	in.CompanionPaths = []string{gguf}
	in.Model.CompanionNonExpertBytes = GiB
	const noExperts = "指定的配套权重目录未解析出路由专家张量，无法用于 LLAMAFILE 卸载"
	if tier := recommend(t, Service{}, in).Tiers[0]; tier.Available || tier.Fit || tier.UnavailableReason != noExperts || tier.Usage.RAMPinnedBytes != 0 {
		t.Fatal(tier)
	}
	args := []instance.ArgEntry{{Flag: "--kt-method", Value: "LLAMAFILE"}, {Flag: "--kt-num-gpu-experts", Value: "0"},
		{Flag: "--context-length", Value: "8192"}, {Flag: "--max-running-requests", Value: "1"}, {Flag: "--mem-fraction-static", Value: "0.6"}}
	if r := estimate(t, Service{}, in, args, nil); r.Fit || !hasText(r.Warnings, noExperts) || r.Usage.RAMPinnedBytes != 0 || r.Usage.VRAMWeightsBytes != 21*GiB {
		t.Fatal(r)
	}
	in.Model.NonExpertBytes, in.Model.VisionBytes = 3*GiB, GiB
	in.Model.CompanionExpertBytes, in.Model.CompanionNonExpertBytes = 8*GiB, 2*GiB
	in.Model.CompanionBytes = 10 * GiB
	out := recommend(t, Service{}, in)
	base := out.Tiers[0]
	if !base.Fit || out.Model.TotalWeightBytes != 14*GiB || flags(base)["--kt-method"] != "LLAMAFILE" || flags(base).enabled("--kt-weight-path") {
		t.Fatal(out)
	}
	for _, n := range []int{0, 4, 8, 16} {
		args := slices.Clone(base.Args)
		for i := range args {
			if args[i].Flag == "--kt-num-gpu-experts" {
				args[i].Value = strconv.Itoa(n)
			}
		}
		r := estimate(t, Service{}, in, args, nil)
		gpu := uint64(n) * GiB / 2
		if !r.Fit || r.Usage.VRAMWeightsBytes != 6*GiB+gpu || r.Usage.RAMPinnedBytes != 8*GiB-gpu || r.Usage.RAMWeightsBytes != 0 {
			t.Fatalf("常驻 %d 个专家: %+v", n, r)
		}
	}
	if r := estimate(t, Service{}, in, native.Args, nil); r.Fit || !hasText(r.Warnings, "--kt-method") {
		t.Fatal(r)
	}
	in.Model.TotalWeightBytes, in.Model.RoutedExpertBytes = 0, 0
	in.Live.Cards[0].FreeVRAMBytes = 17 * GiB
	out = recommend(t, Service{}, in)
	if tier := out.Tiers[0]; !tier.Fit || out.Model.TotalWeightBytes != 14*GiB || flags(tier)["--kt-num-gpu-experts"] != "4" || tier.Usage.RAMPinnedBytes != 6*GiB {
		t.Fatal(out)
	}
}

func TestKVQuantizationByFramework(t *testing.T) {
	for _, fw := range []string{sglang, kt, vllm} {
		in := fixture(t, fw, 12*GiB)
		if fw == kt {
			moe(&in)
		}
		cap := in.Version.Capabilities["--kv-cache-dtype"]
		for _, dtype := range []string{"fp8_e4m3", "fp8_e5m2", "auto"} {
			if fw == vllm && dtype == "fp8_e5m2" {
				continue
			}
			cap.EnumValues = []string{dtype}
			in.Version.Capabilities["--kv-cache-dtype"] = cap
			long := recommend(t, Service{}, in).Tiers[1]
			if !long.Fit || long.KVDType != dtype || flags(long)["--kv-cache-dtype"] == "fp8" || dtype == "auto" && long.ContextLength >= 16384 {
				t.Fatal(fw, dtype, long)
			}
			if r := estimate(t, Service{}, in, long.Args, long.Env); !r.Fit || r.Usage != long.Usage {
				t.Fatal(fw, dtype, r)
			}
		}
		if fw != vllm {
			cap.EnumValues = []string{"fp8", "fp8_e5m2", "fp8_e4m3"}
			in.Version.Capabilities["--kv-cache-dtype"] = cap
			out := recommend(t, Service{}, in)
			if out.Tiers[1].KVDType != "fp8_e4m3" {
				t.Fatal(out.Tiers[1])
			}
			args := append(out.Tiers[0].Args, instance.ArgEntry{Flag: "--kv-cache-dtype", Value: "fp8"})
			if r := estimate(t, Service{}, in, args, nil); r.Fit || !hasText(r.Warnings, "--kv-cache-dtype") {
				t.Fatal(r)
			}
			in.Host.GPUs[0].ComputeCap = "8.6"
			if long := recommend(t, Service{}, in).Tiers[1]; long.KVDType != "auto" || !long.Fit {
				t.Fatal(long)
			}
		}
	}
}

func TestVLLMMLAReplicatesKVAtCapacity(t *testing.T) {
	for _, n := range []int{2, 4} {
		for _, heads := range []int{1, 128} {
			in := fixture(t, vllm, make([]uint64, n)...)
			in.Model.Architecture = "deepseek_v3"
			in.Model.NonExpertBytes = uint64(n) * 8 * GiB
			kv := &in.Model.KV
			kv.Kind, kv.NumKVHeads, kv.KVLoRARank, kv.QKRopeHeadDim = modelmeta.AttentionMLA, heads, 512, 64
			base := in.Model.EstimateKVBytes(8192, 1, 16, 16)
			free := 13*GiB + base + ceilDiv(24*GiB, 20)
			for i := range in.Live.Cards {
				in.Live.Cards[i].FreeVRAMBytes = free
				in.Live.Cards[i].UsedVRAMBytes = 24*GiB - free
			}
			tier := recommend(t, Service{}, in).Tiers[0]
			if !tier.Fit || len(tier.SelectedGPUIDs) != n || tier.Usage.VRAMKVBytes != uint64(n)*base {
				t.Fatalf("%d 卡，%d 头: %+v", n, heads, tier)
			}
			for _, card := range tier.PerGPU {
				if card.NeededVRAMBytes != free {
					t.Fatal(card)
				}
			}
			in.Live.Cards[n-1].FreeVRAMBytes--
			if r := estimate(t, Service{}, in, tier.Args, tier.Env); r.Fit || r.PerGPU[n-1].DeficitBytes != 1 || recommend(t, Service{}, in).Tiers[0].Fit {
				t.Fatal(r)
			}
			in.Live.Cards[n-1].FreeVRAMBytes++
			kv.NumKVHeads = 3
			if r := estimate(t, Service{}, in, tier.Args, tier.Env); r.Fit || !hasText(r.Warnings, "整除") {
				t.Fatal(r)
			}
		}
	}
}

func TestCustomMissingLimitsAndLiveMemory(t *testing.T) {
	for _, fw := range []string{llama, kt, sglang, vllm} {
		in := fixture(t, fw, 17*GiB)
		if fw == kt || fw == sglang {
			moe(&in)
		}
		tier := recommend(t, Service{}, in).Tiers[0]
		if !tier.Fit {
			t.Fatal(tier)
		}
		e := engine{fw: fw}
		ctx, parallel := e.contextFlags()
		without := func(flag string) []instance.ArgEntry {
			return slices.DeleteFunc(slices.Clone(tier.Args), func(a instance.ArgEntry) bool { return a.Flag == flag })
		}
		for _, flag := range []string{ctx, parallel} {
			r := estimate(t, Service{}, in, without(flag), nil)
			if r.Fit || r.Confidence != modelmeta.ConfidenceLow || !hasText(r.Warnings, "未限制上下文长度或并发数") {
				t.Fatal(fw, flag, r)
			}
		}
		if fw != llama {
			args := without(e.ratioFlag())
			args = slices.DeleteFunc(args, func(a instance.ArgEntry) bool { return a.Flag == "--max-total-tokens" })
			r := estimate(t, Service{}, in, args, nil)
			if r.Fit || !hasText(r.Warnings, "框架默认约 0.9") || r.Usage.VRAMKVBytes <= tier.Usage.VRAMKVBytes || !hasText(r.Warnings, "安全空闲上限") {
				t.Fatal(fw, r)
			}
		}
		in.MemoryUnavailable = true
		out := recommend(t, Service{}, in)
		if !hasText(out.Warnings, "无法实时读取本机可用内存") {
			t.Fatal(out)
		}
		for _, tier := range out.Tiers {
			if tier.Fit || tier.Confidence != modelmeta.ConfidenceLow || tier.Eviction != nil || flags(tier).enabled("--enable-paged-experts") || tier.Usage.RAMPinnedBytes != 0 {
				t.Fatal(fw, tier)
			}
		}
		if r := estimate(t, Service{}, in, tier.Args, nil); r.Fit || r.Confidence != modelmeta.ConfidenceLow || !hasText(r.Warnings, "无法实时读取本机可用内存") {
			t.Fatal(fw, r)
		}
	}
}

func TestModelFormatAndPrimaryShard(t *testing.T) {
	for _, fw := range []string{llama, vllm, sglang, kt} {
		in := fixture(t, fw, 48*GiB)
		if fw == kt {
			moe(&in)
		}
		args := recommend(t, Service{}, in).Tiers[0].Args
		in.Model.Format = modelmeta.FormatGGUF
		want := "Hugging Face 目录"
		if fw == llama {
			in.Model.Format, want = modelmeta.FormatHF, "llama.cpp 仅支持 GGUF 格式主权重"
		}
		if out := recommend(t, Service{}, in); out.Eligible || !strings.Contains(out.IneligibleReason, want) || estimate(t, Service{}, in, args, nil).Fit {
			t.Fatal(fw, out)
		}
	}
	in := fixture(t, llama, 24*GiB)
	in.Model.PrimaryShardPath = "/models/a-00001-of-00002.gguf"
	in.ModelPath = "/models/a-00002-of-00002.gguf"
	if out := recommend(t, Service{}, in); out.Eligible || out.IneligibleReason != "请改选第一个分片文件：a-00001-of-00002.gguf" {
		t.Fatal(out)
	}
	in.ModelPath = "/models/./a-00001-of-00002.gguf"
	if out := recommend(t, Service{}, in); !out.Eligible || !out.Tiers[0].Fit {
		t.Fatal(out)
	}
	dir := t.TempDir()
	link := filepath.Join(t.TempDir(), "models")
	if err := os.Symlink(dir, link); err != nil {
		t.Fatal(err)
	}
	first := filepath.Base(in.Model.PrimaryShardPath)
	in.Model.PrimaryShardPath = filepath.Join(dir, first)
	if err := os.WriteFile(in.Model.PrimaryShardPath, nil, 0600); err != nil {
		t.Fatal(err)
	}
	in.ModelPath = filepath.Join(link, first)
	if out := recommend(t, Service{}, in); !out.Eligible || !out.Tiers[0].Fit || !estimate(t, Service{}, in, out.Tiers[0].Args, nil).Fit {
		t.Fatal(out)
	}
}

func TestPagedExpertsLayoutAndTopK(t *testing.T) {
	for _, tc := range []struct {
		quant, scheme string
		block         []int
		topK          int
		ok            bool
	}{
		{"BF16", "", nil, 0, false}, {"F16", "", nil, 2, true}, {"FP16", "", nil, 2, true},
		{"FP8", "fp8;fmt=e4m3", nil, 2, false}, {"F8_E4M3", "fp8;fmt=e4m3", []int{128, 128}, 2, true},
		{"FP8_E4M3", "fp8;fmt=e5m2", []int{128, 128}, 2, false}, {"MXFP4", "mxfp4", nil, 2, false},
		{"INT4", "", nil, 2, false}, {"AWQ_INT4", "gptq", nil, 2, false}, {"GPTQ_INT4", "gptq", nil, 2, true},
	} {
		in := fixture(t, sglang, 16*GiB)
		moe(&in)
		base := recommend(t, Service{}, in).Tiers[0]
		in.Model.Quantization, in.Model.QuantScheme, in.Model.QuantBlockSize, in.Model.ExpertsUsed = tc.quant, tc.scheme, tc.block, tc.topK
		tier := recommend(t, Service{}, in).Tiers[0]
		if tier.Fit != tc.ok || flags(tier).enabled("--enable-paged-experts") != tc.ok || estimate(t, Service{}, in, base.Args, nil).Fit != tc.ok {
			t.Fatal(tc, tier)
		}
	}
}

func TestSelectedGPUOrder(t *testing.T) {
	in := fixture(t, llama, 16*GiB, 16*GiB, 16*GiB)
	args := []instance.ArgEntry{{Flag: "-c", Value: "8192"}, {Flag: "-np", Value: "1"}}
	r := estimate(t, Service{}, in, args, []unitgen.EnvPair{{Key: visibleDevices, Value: "1,0"}})
	want := []string{"GPU-1", "GPU-0"}
	if !slices.Equal(want, r.SelectedGPUIDs) || !CheckSelectedGPUOrder(want, r.SelectedGPUIDs) || !CheckSelectedGPUOrder(nil, r.SelectedGPUIDs) {
		t.Fatal(r)
	}
	for _, actual := range [][]string{nil, {"GPU-1"}, {"GPU-0", "GPU-1"}, {"GPU-1", "GPU-2"}} {
		if CheckSelectedGPUOrder(want, actual) {
			t.Fatal("未识别选卡变化", actual)
		}
	}
}

func TestPerGPUResourceDelta(t *testing.T) {
	live := fixture(t, vllm, 8*GiB, 12*GiB, GiB).Live
	live.Cards[0].Name = "A"
	expected := map[string]uint64{"GPU-0": 10 * GiB, "GPU-1": 10 * GiB, "GPU-2": GiB + 256*MiB}
	changed, changes, prev, cur, delta := CheckPerGPUResourceDelta(expected, []string{"GPU-1", "GPU-0"}, live)
	if !changed || len(changes) != 2 || changes[0].StableID != "GPU-1" || changes[1].Name != "A" || changes[1].DeltaBytes != -2*GiB || prev != 20*GiB || cur != prev || delta != 0 {
		t.Fatal(changed, changes, prev, cur, delta)
	}
	if changed, changes, _, _, _ := CheckPerGPUResourceDelta(expected, []string{"GPU-2"}, live); changed || len(changes) != 0 {
		t.Fatal(changes)
	}
	expected["GPU-0"] = 8 * GiB
	expected["GPU-1"] = 12 * GiB
	live.Cards[0].FreeVRAMBytes += expected["GPU-0"] / 20
	if changed, _, _, _, _ := CheckPerGPUResourceDelta(expected, nil, live); changed {
		t.Fatal("变化等于阈值")
	}
	live.Cards[0].FreeVRAMBytes++
	live.Cards[1].TelemetrySupported = false
	expected["missing"] = GiB
	if changed, changes, _, _, _ := CheckPerGPUResourceDelta(expected, nil, live); !changed || len(changes) != 3 || changes[2].StableID != "missing" {
		t.Fatal(changes)
	}
	if changed, changes, _, _, _ := CheckPerGPUResourceDelta(nil, []string{"GPU-2"}, live); !changed || len(changes) != 1 {
		t.Fatal(changes)
	}
}

func TestEvictionCanReselectGPUOnlyForRecommendations(t *testing.T) {
	in := fixture(t, vllm, 8*GiB, 7*GiB)
	delete(in.Version.Capabilities, "--tensor-parallel-size")
	// 加上 1 GiB KV、5 GiB 固定开销和安全余量，单卡正好需要 10 GiB。
	in.Model.NonExpertBytes = 4*GiB - ceilDiv(24*GiB, 20)
	in.Live.Cards[1].Processes = []telemetry.LiveGPUProcess{{PID: 1, InstanceID: "second", InstanceState: "running", UsedVRAMBytes: 6 * GiB}}
	tier := recommend(t, Service{}, in).Tiers[0]
	if tier.Fit || !slices.Equal(tier.SelectedGPUIDs, []string{"GPU-0"}) || tier.PerGPU[0].NeededVRAMBytes != 10*GiB || tier.PerGPU[1].DeficitBytes != 0 {
		t.Fatal(tier)
	}
	if ev := tier.Eviction; ev == nil || !ev.CanFitAfter || len(ev.Instances) != 1 || ev.Instances[0].InstanceID != "second" || ev.ReclaimVRAMBytes != 6*GiB {
		t.Fatal(ev)
	}
	args := []instance.ArgEntry{{Flag: "--max-model-len", Value: "8192"}, {Flag: "--max-num-seqs", Value: "1"}, {Flag: "--gpu-memory-utilization", Value: "0.42"}}
	if r := estimate(t, Service{}, in, args, tier.Env); r.Fit || r.Eviction != nil {
		t.Fatal(r)
	}
}

func TestEvictionRAMCandidatesAndOrder(t *testing.T) {
	in := fixture(t, vllm, 20*GiB)
	in.Host.Memory.AvailableBytes = 7 * GiB
	in.RunningInstances = map[string]RunningInstanceInfo{"cpu": {Name: "纯 CPU", ReclaimRAMBytes: 2 * GiB}, "b": {Name: "B", ReclaimRAMBytes: GiB}}
	in.InstanceRAMBytes = map[string]uint64{"cpu": GiB, "a": 512 * MiB}
	in.Live.Cards[0].Processes = []telemetry.LiveGPUProcess{{PID: 1, InstanceID: "a", UsedVRAMBytes: GiB}, {PID: 2, InstanceID: "b", UsedVRAMBytes: GiB}}
	c, _ := processes(in.Live, in.InstanceRAMBytes, in.RunningInstances)
	if len(c) != 3 || c[0].InstanceID != "b" || c[0].ReclaimRAMBytes != GiB || c[1].InstanceID != "a" || c[2].ReclaimRAMBytes != 2*GiB {
		t.Fatal(c)
	}
	ev := recommend(t, Service{}, in).Tiers[0].Eviction
	if ev == nil || len(ev.Instances) != 1 || ev.Instances[0].Name != "纯 CPU" || ev.ReclaimRAMBytes != 2*GiB || ev.ReclaimVRAMBytes != 0 {
		t.Fatal(ev)
	}
	in.RunningInstances = nil
	in.InstanceRAMBytes = map[string]uint64{"legacy": 2 * GiB}
	ev = recommend(t, Service{}, in).Tiers[0].Eviction
	if ev == nil || len(ev.Instances) != 1 || ev.Instances[0].InstanceID != "legacy" {
		t.Fatal(ev)
	}
}

func TestEvictionFiltersByDeficitAndMarksApproximation(t *testing.T) {
	in := fixture(t, vllm, 6*GiB, GiB)
	args := []instance.ArgEntry{{Flag: "--max-model-len", Value: "8192"}, {Flag: "--max-num-seqs", Value: "1"}, {Flag: "--gpu-memory-utilization", Value: "0.42"}}
	for i := range 14 {
		in.Live.Cards[1].Processes = append(in.Live.Cards[1].Processes, telemetry.LiveGPUProcess{PID: i + 1, InstanceID: fmt.Sprintf("other%d", i), UsedVRAMBytes: GiB})
	}
	for i := range 3 {
		in.Live.Cards[0].Processes = append(in.Live.Cards[0].Processes, telemetry.LiveGPUProcess{PID: i + 20, InstanceID: fmt.Sprintf("target%d", i), UsedVRAMBytes: 2 * GiB})
	}
	get := func() *EvictionSuggestion { return estimate(t, Service{}, in, args, nil).Eviction }
	if ev := get(); ev == nil || len(ev.Instances) != 3 || strings.Contains(ev.Summary, "近似") || strings.Contains(ev.Summary, "other") {
		t.Fatal(ev)
	}
	for i := range 10 {
		in.Live.Cards[0].Processes = append(in.Live.Cards[0].Processes, telemetry.LiveGPUProcess{PID: i + 30, InstanceID: fmt.Sprintf("small%d", i), UsedVRAMBytes: MiB})
	}
	if ev := get(); ev == nil || len(ev.Instances) != 3 || !strings.Contains(ev.Summary, "近似腾挪建议（候选实例较多）") {
		t.Fatal(ev)
	}
	in.Live.Cards[0].Processes[0].UsedVRAMBytes = 4 * GiB
	if ev := get(); ev == nil || len(ev.Instances) != 2 || strings.Contains(ev.Summary, "近似") {
		t.Fatal(ev)
	}
}

func TestSummaryKTransformersCompanionExperts(t *testing.T) {
	m := modelmeta.ModelMetadata{NonExpertBytes: 3, RoutedExpertBytes: 7, VisionBytes: 2, CompanionExpertBytes: 11, CompanionNonExpertBytes: 2, CompanionBytes: 13, TotalWeightBytes: 18}
	got := summary(m, true)
	if got.NonExpertBytes+got.RoutedExpertBytes+got.VisionBytes+got.CompanionBytes != got.TotalWeightBytes || got.RoutedExpertBytes != 11 || got.CompanionBytes != 2 {
		t.Fatal(got)
	}
	m.CompanionExpertBytes = 0
	if got := summary(m, false); got.CompanionBytes != 13 {
		t.Fatal(got)
	}
}

package recommend

import (
	"testing"

	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/modelmeta"
)

func TestBudgetInputs(t *testing.T) {
	for _, tc := range []struct {
		name   string
		change func(*RecommendInput)
	}{
		{"unknown architecture", func(in *RecommendInput) { in.Model.UnknownArchitecture = true }},
		{"missing VRAM", func(in *RecommendInput) { in.Live.Cards[0].FreeVRAMBytes = 0 }},
		{"missing RAM", func(in *RecommendInput) { in.MemoryUnavailable = true }},
		{"WSL2", func(in *RecommendInput) { in.Host.System.IsWSL2 = true }},
		{"stale", func(in *RecommendInput) { in.Live.UpdatedAt -= 6001 }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			in := fixture(t, llama, 24*GiB)
			tc.change(&in)
			tier := recommend(t, Service{}, in).Tiers[0]
			r := estimate(t, Service{}, in, tier.Args, tier.Env)
			if tier.Fit || !tier.BudgetIncomplete || r.Fit || !r.BudgetIncomplete {
				t.Fatal(tier, r)
			}
		})
	}
}

func TestDataParallelBudget(t *testing.T) {
	for fw, flag := range map[string]string{sglang: "--dp-size", vllm: "--data-parallel-size"} {
		in := fixture(t, fw, 24*GiB)
		args := recommend(t, Service{}, in).Tiers[0].Args
		r := estimate(t, Service{}, in, append(args, instance.ArgEntry{Flag: flag, Value: "2"}), nil)
		if r.Fit || !r.BudgetIncomplete {
			t.Error(fw, r)
		}
	}
}

func TestRAMDeficitHasCompleteBudget(t *testing.T) {
	in := fixture(t, llama, 24*GiB)
	in.Host.Memory.AvailableBytes = 8 * GiB
	in.InstanceRAMBytes = map[string]uint64{"other": GiB}
	tier := recommend(t, Service{}, in).Tiers[0]
	r := estimate(t, Service{}, in, tier.Args, tier.Env)
	if tier.Fit || tier.BudgetIncomplete || r.Fit || r.BudgetIncomplete || r.Eviction == nil {
		t.Fatal(tier, r)
	}
}

func TestConcurrentStaticPool(t *testing.T) {
	for _, fw := range []string{sglang, kt} {
		t.Run(fw, func(t *testing.T) {
			in := fixture(t, fw, 48*GiB)
			card := &in.Live.Cards[0]
			card.UsedVRAMBytes, card.FreeVRAMBytes = 28*GiB, 20*GiB
			args := []instance.ArgEntry{{Flag: "--mem-fraction-static", Value: "0.5"}, {Flag: "--context-length", Value: "8192"}, {Flag: "--max-running-requests", Value: "1"}}
			if fw == kt {
				moe(&in)
				args = append(args, instance.ArgEntry{Flag: "--kt-method", Value: "BF16"}, instance.ArgEntry{Flag: "--kt-num-gpu-experts", Value: "0"})
			}
			margin := ceilDiv(48*GiB, 20)
			if r := estimate(t, Service{}, in, args, nil); !r.Fit || r.Usage.VRAMKVBytes != 6*GiB || r.Usage.VRAMTotalBytes != 15*GiB+margin {
				t.Fatal("无并发预留", r)
			}
			card.UsedVRAMBytes = 8 * GiB
			in.ConcurrentFreeVRAM = map[string]uint64{card.StableID: 40 * GiB}
			r := estimate(t, Service{}, in, args, nil)
			if r.Fit || r.Usage.VRAMKVBytes != 16*GiB || r.Usage.VRAMTotalBytes != 25*GiB+margin || r.PerGPU[0].DeficitBytes != 5*GiB+margin {
				t.Fatal("未封顶时按真实空闲显存分配静态池", r)
			}
			args = append(args, instance.ArgEntry{Flag: "--max-total-tokens", Value: "8192"})
			if r := estimate(t, Service{}, in, args, nil); !r.Fit || r.Usage.VRAMKVBytes != GiB || r.Usage.VRAMTotalBytes != 10*GiB+margin {
				t.Fatal("静态池封顶", r)
			}
			args[0].Value = "0.7"
			if r := estimate(t, Service{}, in, args, nil); r.Fit || r.BudgetIncomplete || !hasText(r.Warnings, "安全空闲上限") {
				t.Fatal("封顶后仍须按剩余预算限制比例", r)
			}
		})
	}
}

func TestMissingLimitsMarksBudgetIncomplete(t *testing.T) {
	for _, tc := range []struct {
		name string
		fw   string
		args []instance.ArgEntry
	}{
		{"sglang missing concurrency", sglang, []instance.ArgEntry{{Flag: "--context-length", Value: "8192"}, {Flag: "--mem-fraction-static", Value: "0.5"}}},
		{"llama missing context", llama, []instance.ArgEntry{{Flag: "--parallel", Value: "1"}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			in := fixture(t, tc.fw, 24*GiB)
			r := estimate(t, Service{}, in, tc.args, nil)
			if r.Fit || !r.BudgetIncomplete || r.Confidence != modelmeta.ConfidenceLow {
				t.Fatal(r)
			}
		})
	}
}

func TestEstimateHumanContext(t *testing.T) {
	for _, tc := range []struct {
		fw, length, parallel, format string
	}{
		{vllm, "--max-model-len", "--max-num-seqs", "human_auto"},
		{sglang, "--context-length", "--max-running-requests", "human"},
	} {
		in := fixture(t, tc.fw, 24*GiB)
		in.Model.MaxContextLength = 65536
		def := in.Version.Capabilities[tc.length]
		def.NumberFormat = tc.format
		in.Version.Capabilities[tc.length] = def
		// 显存比例低于权重占比，避免估算时把额外的预算也计入 KV 缓存。
		ratio := "--mem-fraction-static"
		lengths := map[string]int{"32k": 32000, "32K": 32768, "25.6k": 25600}
		if tc.fw == vllm {
			ratio = "--gpu-memory-utilization"
			lengths["auto"], lengths["-1"] = 65536, 65536
		}
		args := []instance.ArgEntry{{Flag: ratio, Value: "0.1"}, {Flag: tc.parallel, Value: "1"}, {Flag: tc.length}}
		for value, want := range lengths {
			args[2].Value = value
			r := estimate(t, Service{}, in, args, nil)
			if r.Usage.VRAMKVBytes != uint64(want)*128*1024 || r.BudgetIncomplete != (value == "auto" || value == "-1") {
				t.Error(tc.fw, value, r)
			}
		}
		args[2].Value = "1.5K"
		if _, err := (Service{}).EstimateCustom(t.Context(), EstimateInput{RecommendInput: in, Args: args}); err == nil {
			t.Error(tc.fw, "不应接受 1.5K")
		}
	}
}

func TestVLLMFixedKVCache(t *testing.T) {
	in := fixture(t, vllm, 24*GiB, 24*GiB)
	args := []instance.ArgEntry{{Flag: "--max-model-len", Value: "8192"}, {Flag: "--max-num-seqs", Value: "1"},
		{Flag: "--tensor-parallel-size", Value: "2"}, {Flag: "--kv-cache-memory-bytes", Value: "1g"}}
	for _, ratio := range []string{"", "0.1", "0.99"} {
		a := args
		if ratio != "" {
			a = append(a, instance.ArgEntry{Flag: "--gpu-memory-utilization", Value: ratio})
		}
		r := estimate(t, Service{}, in, a, nil)
		want := 7*GiB + 1_000_000_000 + ceilDiv(24*GiB, 20)
		if !r.Fit || r.Usage.VRAMKVBytes != 2e9 || r.Usage.VRAMTotalBytes != 2*want || hasText(r.Warnings, "显存比例") ||
			len(r.PerGPU) != 2 || r.PerGPU[0].NeededVRAMBytes != want || r.PerGPU[1].NeededVRAMBytes != want {
			t.Fatal(ratio, r)
		}
	}
	args[3].Value = "32k"
	if r := estimate(t, Service{}, in, args, nil); r.Fit || r.Usage.VRAMKVBytes != 64000 || !hasText(r.Warnings, "--kv-cache-memory-bytes") {
		t.Fatal(r)
	}
	args[3].Value = "20G"
	if r := estimate(t, Service{}, in, args, nil); r.Fit || r.Usage.VRAMKVBytes != 40*GiB || r.PerGPU[1].DeficitBytes == 0 {
		t.Fatal(r)
	}
}

func TestVariadicDraft(t *testing.T) {
	const flag = "--lora-target-modules"
	in := fixture(t, sglang, 24*GiB)
	d := in.Version.Capabilities[flag]
	d.ValueType, d.EnumValues = "enum", []string{"q_proj", "k_proj", "v_proj"}
	in.Version.Capabilities[flag] = d
	e, err := (Service{}).prepare(t.Context(), in)
	if err != nil {
		t.Fatal(err)
	}
	draft := func(second string) string {
		t.Helper()
		p, warnings, err := e.draft([]instance.ArgEntry{{Flag: flag, Values: []string{"q_proj", second}}})
		if err != nil || len(warnings) != 0 || !p.enabled(flag) {
			t.Fatal(p, warnings, err)
		}
		return p[flag]
	}
	if draft("k_proj") == draft("v_proj") {
		t.Fatal("估算时遗漏了第二个值")
	}
}

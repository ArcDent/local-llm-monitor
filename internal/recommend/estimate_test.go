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

package recommend

import (
	"slices"
	"strings"
	"testing"

	"local-llm-monitor/internal/instance"
)

func TestOOMDiagnosisAndSuggestions(t *testing.T) {
	for _, tc := range []struct {
		fw, msg, flag, old, next string
		delta                    uint64
		want                     OOMKind
	}{
		{llama, "cudaMalloc failed: out of memory", "-c", "8192", "4096", 0, OOMVRAM},
		{llama, "ggml_backend_cuda_buffer_type_alloc_buffer", "--n-gpu-layers", "30", "29", 0, OOMVRAM},
		{llama, "out of memory", "--n-cpu-moe", "4", "5", 0, OOMVRAM},
		{sglang, "CUDA out of memory", "--mem-fraction-static", "0.8", "0.7200", 0, OOMVRAM},
		{sglang, "Not enough memory for KV cache", "--max-total-tokens", "32768", "16384", 0, OOMVRAM},
		{vllm, "Free memory on device cuda:0 is less than desired GPU memory utilization", "--gpu-memory-utilization", "0.95", "0.8550", 0, OOMVRAM},
		{vllm, "torch.OutOfMemoryError: CUDA out of memory", "--max-num-seqs", "8", "4", 0, OOMVRAM},
		{kt, "KV cache is full", "--kt-num-gpu-experts", "7", "6", 0, OOMVRAM},
		{kt, "CUDA out of memory", "--max-total-tokens", "16384", "8192", 0, OOMVRAM},
		{llama, "", "--n-cpu-moe", "4", "3", 1, OOMRAM},
		{llama, "mlock failed: Cannot allocate memory", "--mlock", "", "", 0, OOMMlockFailed},
		{sglang, "cudaHostAlloc failed: CUDA out of memory", "--enable-paged-experts", "", "", 0, OOMMlockFailed},
		{vllm, "Killed", "--cpu-offload-gb", "8", "", 0, OOMRAM},
	} {
		t.Run(tc.fw+tc.flag, func(t *testing.T) {
			in := fixture(t, tc.fw, 24*GiB)
			def := in.Version.Capabilities["--ctx-size"]
			in.Version.Capabilities["-c"] = def
			cfg := instance.InstanceConfig{Args: []instance.ArgEntry{{Flag: tc.flag, Value: tc.old}}}
			ev := &EvictionSuggestion{TargetTier: TierSpeed}
			d := DiagnoseOOM(OOMDiagnoseInput{Framework: tc.fw, FrameworkVersion: in.Version, Config: cfg, InvocationID: "id", Logs: tc.msg, OOMKillDelta: tc.delta, Estimate: &EstimateResponse{Eviction: ev}})
			if d.Kind != tc.want || d.Summary == "" || d.Evidence == "" || d.InvocationID != "id" || d.OOMKillDelta != tc.delta || d.Eviction != ev {
				t.Fatalf("诊断: %+v", d)
			}
			if !slices.ContainsFunc(d.SuggestedChanges, func(c SuggestedParamDiff) bool {
				return c.Flag == tc.flag && c.OldValue == tc.old && c.NewValue == tc.next && c.Reason != "" && (c.Action == "remove") == (tc.next == "")
			}) {
				t.Fatalf("参数差异: %+v", d)
			}
			for _, c := range d.SuggestedChanges {
				if def, ok := in.Version.Capabilities[c.Flag]; !ok || def.Protected {
					t.Fatal(c)
				}
			}
		})
	}
	for msg, kind := range map[string]OOMKind{"RLIMIT_MEMLOCK": OOMNone, "Cannot allocate memory while pinning": OOMMlockFailed, "pin_memory failed": OOMMlockFailed, "paged experts out of memory": OOMMlockFailed, "std::bad_alloc": OOMRAM, "MemoryError": OOMRAM, "Out of host memory": OOMRAM, "SIGKILL": OOMRAM, "cannot allocate memory": OOMRAM, "file not found": OOMNone, "": OOMNone} {
		if d := DiagnoseOOM(OOMDiagnoseInput{Framework: vllm, Logs: msg}); d.Kind != kind || len(d.SuggestedChanges) > 0 {
			t.Fatal(msg, d)
		}
	}
}

func TestOOMHumanLength(t *testing.T) {
	for _, tc := range []struct{ fw, flag, old, next string }{
		{vllm, "--max-model-len", "32K", "16384"},
		{sglang, "--context-length", "32k", "16000"},
		{sglang, "--max-total-tokens", "25.6k", "12800"},
	} {
		v := fixture(t, tc.fw, 24*GiB).Version
		def := v.Capabilities[tc.flag]
		def.NumberFormat = "human"
		v.Capabilities[tc.flag] = def
		cfg := instance.InstanceConfig{Args: []instance.ArgEntry{{Flag: tc.flag, Value: tc.old}}}
		d := DiagnoseOOM(OOMDiagnoseInput{FrameworkVersion: v, Config: cfg, Logs: "CUDA out of memory"})
		if !slices.ContainsFunc(d.SuggestedChanges, func(c SuggestedParamDiff) bool {
			return c.Flag == tc.flag && c.OldValue == tc.old && c.NewValue == tc.next
		}) {
			t.Error(tc, d.SuggestedChanges)
		}
	}
}

func TestOOMLockEvidenceAndPriority(t *testing.T) {
	for _, tc := range []struct {
		logs  string
		kills uint64
		want  OOMKind
	}{
		{"llama-server --mlock --model weights", 0, OOMNone},
		{"mlock enabled\nerror reading config", 0, OOMNone},
		{"pin_memory=true\nRLIMIT_MEMLOCK=65536", 0, OOMNone},
		{"--enable-paged-experts --paged-experts-host-memory-gb 8", 0, OOMNone},
		{"command: --mlock\nCUDA out of memory", 0, OOMVRAM},
		{"mlock enabled, CUDA out of memory", 0, OOMVRAM},
		{"command: --mlock --log-level error", 0, OOMNone},
		{"mlock enabled\nCannot allocate memory", 0, OOMRAM},
		{"mlockall denied", 0, OOMMlockFailed},
		{"RLIMIT_MEMLOCK exceeded", 0, OOMMlockFailed},
		{"unable to allocate paged-experts memory", 0, OOMMlockFailed},
		{"pin_memory failed\nCUDA out of memory\nKilled", 0, OOMVRAM},
		{"cudaHostAlloc failed: CUDA out of memory", 1, OOMRAM},
		{"--mlock\nCUDA out of memory", 1, OOMRAM},
	} {
		if d := DiagnoseOOM(OOMDiagnoseInput{Framework: llama, Logs: tc.logs, OOMKillDelta: tc.kills}); d.Kind != tc.want {
			t.Fatal(tc, d)
		}
	}
}

func TestOOMLlamaActualLayerCount(t *testing.T) {
	v := fixture(t, llama, 24*GiB).Version
	v.Capabilities["-ngl"] = v.Capabilities["--n-gpu-layers"]
	for _, n := range []string{"99", "33", "999"} {
		in := OOMDiagnoseInput{FrameworkVersion: v, Logs: "CUDA out of memory", LayerCount: 32, Config: instance.InstanceConfig{Args: []instance.ArgEntry{{Flag: "-ngl", Value: n}, {Flag: "--n-cpu-moe", Value: "3"}}}}
		d := DiagnoseOOM(in)
		if !slices.ContainsFunc(d.SuggestedChanges, func(c SuggestedParamDiff) bool { return c.Flag == "-ngl" && c.NewValue == "31" }) {
			t.Fatal(n, d)
		}
		if n == "33" {
			continue
		}
		in.LayerCount = 0
		d = DiagnoseOOM(in)
		if slices.ContainsFunc(d.SuggestedChanges, func(c SuggestedParamDiff) bool { return c.Flag == "-ngl" }) || !slices.ContainsFunc(d.SuggestedChanges, func(c SuggestedParamDiff) bool {
			return c.Flag == "--n-cpu-moe" && c.NewValue == "4" && strings.Contains(c.Reason, "请设为低于模型实际层数的数值")
		}) {
			t.Fatal(n, d)
		}
	}
}

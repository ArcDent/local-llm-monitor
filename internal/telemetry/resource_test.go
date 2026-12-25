package telemetry

import (
	"bytes"
	"encoding/binary"
	"os"
	"path/filepath"
	"testing"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/modelmeta"
)

// 4 层 GQA，每层 2 个 KV 头，每头 16 维。两个张量各有 32 个 F16 元素。
func writeGQA(t *testing.T, dir string) {
	t.Helper()
	var b bytes.Buffer
	write := func(v any) { check(t, binary.Write(&b, binary.LittleEndian, v)) }
	str := func(s string) { write(uint64(len(s))); b.WriteString(s) }
	b.WriteString("GGUF")
	write(uint32(3))
	write(uint64(2))
	write(uint64(6))
	str("general.architecture")
	write(uint32(8))
	str("llama")
	for key, value := range map[string]uint32{"block_count": 4, "embedding_length": 128, "attention.head_count": 8, "attention.head_count_kv": 2, "expert_count": 4} {
		str("llama." + key)
		write(uint32(4))
		write(value)
	}
	for i, name := range []string{"token_embd.weight", "blk.1.ffn_up_exps.weight"} {
		str(name)
		write(uint32(1))
		write(uint64(32))
		write(uint32(1))
		write(uint64(i * 64))
	}
	b.Write(make([]byte, (32-b.Len()%32)%32+128))
	put(t, dir, "model.gguf", b.String())
}

func TestResourceGGUF(t *testing.T) {
	dir := t.TempDir()
	writeGQA(t, dir)
	cfg := instance.InstanceConfig{WorkingDir: dir, ModelPath: "model.gguf", Args: []instance.ArgEntry{
		{Flag: "-c", Value: "100"}, {Flag: "-np", Value: "2"}, {Flag: "-ngl", Value: "all"},
		{Flag: "-ctk", Value: "q8_0"}, {Flag: "-ctv", Value: "f16"}, {Flag: "-ncmoe", Value: "2"},
	}}
	s := InstanceResourceSummary{Memory: ResourceEstimate{MeasuredBytes: new(uint64(1 << 20))}, VRAM: ResourceEstimate{MeasuredBytes: new(uint64(1 << 20))}}
	s.Estimate(cfg)
	ram, gpu := split(s.Memory), split(s.VRAM)
	// Q8_0 的 32 个 K 值含缩放系数共 34 字节，32 个 F16 V 值占 64 字节。
	const kv = 2 * 256 * 4 * (34 + 64)
	if ram.Weights.Bytes != 64 || gpu.Weights.Bytes != 64 || ram.KV.Bytes != 0 || gpu.KV.Bytes != kv {
		t.Fatalf("前两层的专家留在内存，两个槽各分配 256 个 token，内存 %+v，显存 %+v", ram, gpu)
	}
	cfg.Args[2] = instance.ArgEntry{Flag: "--n-gpu-layers", Value: "2"}
	s.EstimateWithFramework(cfg, framework.FrameworkLlamaCpp)
	ram, gpu = split(s.Memory), split(s.VRAM)
	if ram.Weights.Bytes != 96 || gpu.Weights.Bytes != 32 || ram.KV.Bytes != kv/2 || gpu.KV.Bytes != kv/2 {
		t.Fatalf("只卸载末两层，内存 %+v，显存 %+v", ram, gpu)
	}
	for _, flag := range []string{"--no-kv-offload", "-nkvo"} {
		cfg.Args = append(cfg.Args[:6], instance.ArgEntry{Flag: flag}, instance.ArgEntry{Flag: "--moe-cache-mib", Value: "1"})
		s.EstimateWithFramework(cfg, framework.FrameworkLlamaCpp)
		ram, gpu = split(s.Memory), split(s.VRAM)
		if ram.Weights.Bytes != 96 || gpu.Weights.Bytes != 96 || ram.KV.Bytes != kv || gpu.KV.Bytes != 0 {
			t.Fatalf("%s 应将 KV 缓存全放内存，显卡最多缓存 64 字节专家权重，内存 %+v，显存 %+v", flag, ram, gpu)
		}
	}
}

func TestResourceHF(t *testing.T) {
	dir := t.TempDir()
	hf := filepath.Join(dir, "hf")
	check(t, os.Mkdir(hf, 0700))
	put(t, hf, "config.json", `{"model_type":"deepseek_v3","num_hidden_layers":3,"kv_lora_rank":32,"qk_rope_head_dim":8,"n_routed_experts":4}`)
	for file, name := range map[string]string{"a.safetensors": "output.weight", "b.safetensors": "model.layers.1.mlp.experts.0.up.weight"} {
		header := `{"` + name + `":{"dtype":"U8","shape":[80],"data_offsets":[0,80]}}`
		data := binary.LittleEndian.AppendUint64(nil, uint64(len(header)))
		data = append(data, header...)
		put(t, hf, file, string(append(data, make([]byte, 80)...)))
	}
	writeGQA(t, dir)
	for _, tc := range []struct {
		kind         string
		args         []instance.ArgEntry
		companions   []string
		ram, gpu, kv uint64
	}{
		{framework.FrameworkVLLM, []instance.ArgEntry{{Flag: "--max-model-len", Value: "100"}, {Flag: "--max-num-seqs", Value: "3"}}, nil, 0, 160, 72000},
		{framework.FrameworkVLLM, []instance.ArgEntry{{Flag: "--cpu-offload-gb", Value: "0.000000059604644775390625"}}, nil, 64, 96, 0},
		{framework.FrameworkVLLM, []instance.ArgEntry{{Flag: "--cpu-offload-gb", Value: "0.000000059604644775390625"}, {Flag: "--tensor-parallel-size", Value: "2"}, {Flag: "--max-model-len", Value: "100"}, {Flag: "--max-num-seqs", Value: "3"}}, nil, 128, 32, 144000},
		{framework.FrameworkVLLM, []instance.ArgEntry{{Flag: "--cpu-offload-gb", Value: "1"}}, nil, 160, 0, 0},
		{framework.FrameworkSGLang, []instance.ArgEntry{{Flag: "--context-length", Value: "100"}, {Flag: "--max-running-requests", Value: "3"}, {Flag: "--max-total-tokens", Value: "200"}, {Flag: "--kv-cache-dtype", Value: "fp8_e4m3"}}, nil, 0, 160, 24000},
		{framework.FrameworkSGLang, []instance.ArgEntry{{Flag: "--enable-paged-experts"}, {Flag: "--paged-experts-num-resident", Value: "1"}}, nil, 80, 100, 0},
		{framework.FrameworkSGLang, []instance.ArgEntry{{Flag: "--paged-experts-num-resident", Value: "1"}}, nil, 0, 160, 0},
		// 配套 GGUF 的 64 字节专家替代主权重专家，其中 1/4 常驻显卡。
		{framework.FrameworkKTransformers, []instance.ArgEntry{{Flag: "--max-total-tokens", Value: "80"}, {Flag: "--kt-num-gpu-experts", Value: "1"}}, []string{"model.gguf"}, 48, 96, 19200},
		{framework.FrameworkKTransformers, []instance.ArgEntry{{Flag: "--kt-num-gpu-experts", Value: "1"}}, nil, 60, 100, 0},
	} {
		t.Run(tc.kind, func(t *testing.T) {
			cfg := instance.InstanceConfig{WorkingDir: dir, ModelPath: "hf", CompanionPaths: tc.companions, Args: tc.args}
			s := InstanceResourceSummary{Memory: ResourceEstimate{MeasuredBytes: new(uint64(4096))}, VRAM: ResourceEstimate{MeasuredBytes: new(uint64(1 << 20))}}
			s.EstimateWithFramework(cfg, tc.kind)
			ram, gpu := split(s.Memory), split(s.VRAM)
			if ram.Weights.Bytes != tc.ram || gpu.Weights.Bytes != tc.gpu || ram.KV.Bytes != 0 || gpu.KV.Bytes != tc.kv || gpu.OtherOverheadBytes != 1<<20-tc.gpu-tc.kv {
				t.Fatalf("内存 %+v，显存 %+v", ram, gpu)
			}
		})
	}
	// 每 token 的 KV 是 240 字节，按上下文和并发只有 300 个 token。
	for _, tc := range []struct {
		kind string
		pool int
		kv   uint64
	}{{framework.FrameworkVLLM, 0, 72000}, {framework.FrameworkVLLM, 3000, 720000}, {framework.FrameworkSGLang, 3000, 72000}} {
		s := InstanceResourceSummary{KVCacheTokens: tc.pool, VRAM: ResourceEstimate{MeasuredBytes: new(uint64(1 << 20))}}
		s.EstimateWithFramework(instance.InstanceConfig{WorkingDir: dir, ModelPath: "hf", Args: []instance.ArgEntry{
			{Flag: "--max-model-len", Value: "100"}, {Flag: "--max-num-seqs", Value: "3"}}}, tc.kind)
		if got := split(s.VRAM); got.Weights.Bytes != 160 || got.KV.Bytes != tc.kv || got.Weights.Bytes+got.KV.Bytes+got.OtherOverheadBytes != 1<<20 {
			t.Fatalf("%s 缓存池 %d：%+v", tc.kind, tc.pool, got)
		}
	}
	put(t, hf, "config.json", `{"model_type":"gemma3","num_hidden_layers":2,"num_attention_heads":2,"head_dim":16,"sliding_window":7,"sliding_window_pattern":2}`)
	cfg := instance.InstanceConfig{ModelPath: hf, Args: []instance.ArgEntry{{Flag: "--context-length", Value: "100"}, {Flag: "--max-running-requests", Value: "3"}}}
	s := InstanceResourceSummary{VRAM: ResourceEstimate{MeasuredBytes: new(uint64(1 << 20))}}
	s.EstimateWithFramework(cfg, framework.FrameworkSGLang)
	if got := split(s.VRAM).KV.Bytes; got != 3*(100+7)*2*16*4 {
		t.Fatalf("滑窗层每个请求应只计 7 个 token，不应在换算每 token 字节时丢掉余数，实际 %d 字节", got)
	}
}

func TestResourceKTransformersCompanionExperts(t *testing.T) {
	const gib = 1 << 30
	meta := modelmeta.ModelMetadata{
		ExpertCount: 4, RoutedExpertBytes: 16 * gib, NonExpertBytes: 3 * gib, VisionBytes: gib,
		CompanionExpertBytes: 8 * gib, CompanionNonExpertBytes: 2 * gib, CompanionBytes: 10 * gib, TotalWeightBytes: 22 * gib,
	}
	for _, tc := range []struct {
		resident     int
		onGPU        bool
		memory, vram uint64
	}{
		{1, true, 6 * gib, 8 * gib},
		{-1, true, 0, 14 * gib},
		{1, false, 14 * gib, 0},
	} {
		a := resourceArgs{gpuExperts: tc.resident}
		memory, vram := a.pythonWeights(meta, framework.FrameworkKTransformers, tc.onGPU)
		if memory != tc.memory || vram != tc.vram {
			t.Fatalf("配套专家应替代主权重专家，期望 %+v，实际内存 %d、显存 %d", tc, memory, vram)
		}
	}
}

func TestResourceHumanLengths(t *testing.T) {
	a := parseResourceArgs([]instance.ArgEntry{{Flag: "--context-length", Value: "25.6k"}, {Flag: "--max-total-tokens", Value: "32K"}})
	if a.context != 25600 || a.totalTokens != 32768 {
		t.Fatal(a)
	}
	for value, want := range map[string]uint64{"32k": 32000, "32K": 32768, "auto": 65536, "-1": 65536} {
		a := parseResourceArgs([]instance.ArgEntry{{Flag: "--max-model-len", Value: value}})
		if got, _ := a.cacheSize(modelmeta.ModelMetadata{MaxContextLength: 65536}, true); got != want {
			t.Error(value, got, want)
		}
	}
}

func TestResourceArgsKeepValidValues(t *testing.T) {
	if parseResourceArgs(nil).tpSize != 1 {
		t.Fatal("未指定张量并行卡数时应按单卡估算")
	}
	for _, flag := range []string{"--tensor-parallel-size", "--tp-size", "--tp", "-tp"} {
		a := parseResourceArgs([]instance.ArgEntry{{Flag: flag, Value: "2"}, {Flag: flag, Value: "0"}, {Flag: flag, Value: "999999999999"}})
		if a.tpSize != 2 {
			t.Fatal(flag, a.tpSize)
		}
	}
	for _, flag := range []string{"--ctx-size", "--parallel", "--max-total-tokens", "--n-gpu-layers", "--n-cpu-moe", "--kt-num-gpu-experts", "--paged-experts-num-resident", "--moe-cache-mib", "--cpu-offload-gb"} {
		args := []instance.ArgEntry{{Flag: flag, Value: "3"}}
		want := parseResourceArgs(args)
		for _, value := range []string{"invalid", "-1", "NaN", "+Inf", "1e999"} {
			if got := parseResourceArgs(append(args, instance.ArgEntry{Flag: flag, Value: value})); got != want {
				t.Fatalf("%s=%s 覆盖了有效值，得到 %+v，期望 %+v", flag, value, got, want)
			}
		}
	}
	for _, flags := range [][2]string{{"--cache-type-k", "--cache-type-v"}, {"-ctk", "-ctv"}} {
		a := parseResourceArgs([]instance.ArgEntry{{Flag: flags[0], Value: "Q8_0"}, {Flag: flags[1], Value: "F32"}})
		if a.kBits != 8.5 || a.vBits != 32 {
			t.Fatal(a)
		}
		a = parseResourceArgs([]instance.ArgEntry{{Flag: flags[0], Value: "unknown"}, {Flag: flags[1], Value: "unknown"}, {Flag: "--kv-cache-dtype", Value: "unknown"}})
		if a.kBits != 16 || a.vBits != 16 {
			t.Fatal(a)
		}
	}
}

func TestResourceSharedContextAndLinearState(t *testing.T) {
	meta := modelmeta.ModelMetadata{Format: modelmeta.FormatGGUF, KV: modelmeta.KVSpec{
		Kind: modelmeta.AttentionHybridLinear, StandardAttentionLayers: 1, SlidingWindowLayers: 1, SlidingWindowSize: 3,
		NumKVHeads: 1, HeadDimK: 1, HeadDimV: 1, LinearStateBytesPerReq: 100,
	}}
	args := []instance.ArgEntry{{Flag: "--ctx-size", Value: "8193"}, {Flag: "--parallel", Value: "2"}}
	for _, full := range []bool{false, true} {
		// 总长度先补到 8448，每槽 4224 再补到 4352。
		want := uint64(2*100 + (8704+2*3)*4)
		if full {
			args = append(args, instance.ArgEntry{Flag: "--swa-full"})
			want = 2*100 + 2*8704*4
		}
		tokens, kv := parseResourceArgs(args).cacheSize(meta, false)
		if tokens != 8704 || kv != want || meta.KV.SlidingWindowSize != 3 {
			t.Fatal(full, tokens, kv, want)
		}
	}
}

func TestResourcePlaceholderFallback(t *testing.T) {
	dir := t.TempDir()
	put(t, dir, "invalid.gguf", "weights")
	put(t, dir, "proj", "companion")
	cfg := instance.InstanceConfig{WorkingDir: dir, ModelPath: "invalid.gguf", CompanionPaths: []string{"proj"}, Args: []instance.ArgEntry{{Flag: "--ctx-size", Value: "16"}}}
	s := InstanceResourceSummary{Memory: ResourceEstimate{MeasuredBytes: new(uint64(100))}, VRAM: ResourceEstimate{MeasuredBytes: new(uint64(300))}}
	s.Estimate(cfg)
	ram, gpu := split(s.Memory), split(s.VRAM)
	if ram.Weights.Bytes != 4 || gpu.Weights.Bytes != 12 || ram.KV.Bytes != 96 || gpu.KV.Bytes != 288 {
		t.Fatalf("占位权重未按文件大小和实测比例拆分，内存 %+v，显存 %+v", ram, gpu)
	}
}

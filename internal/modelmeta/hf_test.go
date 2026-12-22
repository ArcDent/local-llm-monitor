package modelmeta

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

const llamaJSON = `{"model_type":"llama","num_hidden_layers":2,"num_attention_heads":4,"hidden_size":64,"torch_dtype":"bfloat16"}`

func hfDir(t *testing.T, config string) string {
	t.Helper()
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, hfConfig), []byte(config))
	return dir
}

func safeHeader(t *testing.T, path, header string, size int) {
	t.Helper()
	var buf bytes.Buffer
	padding := (8 - len(header)%8) % 8
	if err := binary.Write(&buf, binary.LittleEndian, uint64(len(header)+padding)); err != nil {
		t.Fatal(err)
	}
	buf.WriteString(header)
	buf.Write(bytes.Repeat([]byte{' '}, padding))
	buf.Write(make([]byte, size))
	writeFile(t, path, buf.Bytes())
}

func safe(t *testing.T, path string, tensors map[string]int) {
	t.Helper()
	header := map[string]any{"__metadata__": map[string]string{"format": "pt"}}
	offset := 0
	for name, n := range tensors {
		header[name] = map[string]any{"dtype": "U8", "shape": []int{n}, "data_offsets": []int{offset, offset + n}}
		offset += n
	}
	data, err := json.Marshal(header)
	if err != nil {
		t.Fatal(err)
	}
	safeHeader(t, path, string(data), offset)
}

func TestHFIndexAndMoE(t *testing.T) {
	dir := hfDir(t, `{"model_type":"wrapper","quantization_config":{"quant_method":"gptq","bits":4},"text_config":{"model_type":"qwen3_moe","num_hidden_layers":4,"num_attention_heads":8,"num_key_value_heads":2,"head_dim":64,"v_head_dim":32,"num_experts":16,"num_experts_per_tok":2,"max_position_embeddings":32768,"decoder_sparse_step":2}}`)
	writeFile(t, filepath.Join(dir, hfIndex), []byte(`{"weight_map":{
		"model.layers.1.mlp.experts.3.gate_proj.weight":"a.safetensors","model.layers.1.mlp.gate.weight":"a.safetensors",
		"model.layers.1.mlp.shared_experts.up.weight":"a.safetensors","model.layers.1.mlp.shared_expert.down.weight":"a.safetensors",
		"model.visual.patch.weight":"a.safetensors","model.layers.3.block_sparse_moe.experts.w1":"b.safetensors",
		"model.layers.1.mlp.experts.gate_up_proj":"b.safetensors","vision_tower.conv":"b.safetensors",
		"multi_modal_projector.output":"b.safetensors","lm_head.weight":"b.safetensors"}}`))
	a, b := filepath.Join(dir, "a.safetensors"), filepath.Join(dir, "b.safetensors")
	safe(t, a, map[string]int{"model.layers.1.mlp.experts.3.gate_proj.weight": 11, "model.layers.1.mlp.gate.weight": 2, "model.layers.1.mlp.shared_experts.up.weight": 3, "model.layers.1.mlp.shared_expert.down.weight": 4, "model.visual.patch.weight": 5})
	parseError(t, dir, "b.safetensors")
	safe(t, b, map[string]int{"model.layers.3.block_sparse_moe.experts.w1": 13, "model.layers.1.mlp.experts.gate_up_proj": 7, "vision_tower.conv": 6, "multi_modal_projector.output": 8, "lm_head.weight": 10})
	safe(t, filepath.Join(dir, "unrelated.safetensors"), map[string]int{"lm_head.weight": 250})
	m := mustParse(t, dir)
	if m.Format != FormatHF || m.Architecture != "qwen3_moe" || m.Quantization != "GPTQ_INT4" || m.QuantScheme != "gptq" || m.KV.Kind != AttentionGQA || m.EstimateKVBytes(10, 3, 8, 16) != 4*10*3*2*(64+32*2) || m.MaxContextLength != 32768 {
		t.Fatalf("metadata: %+v", m)
	}
	if !m.IsMoE || m.ExpertCount != 16 || m.ExpertsUsed != 2 || m.MoELayerCount != 2 || m.RoutedExpertBytes != 31 || !slices.Equal(m.RoutedExpertBytesByLayer, []uint64{0, 18, 0, 13}) || m.NonExpertBytes != 19 || !m.HasVision || m.VisionBytes != 19 || m.TotalWeightBytes != 69 || m.TensorCount != 10 || !slices.Equal(m.ShardFiles, []string{a, b}) {
		t.Fatalf("ledger: %+v", m)
	}
	safe(t, b, map[string]int{"model.visual.patch.weight": 7})
	parseError(t, dir, "重复张量")
}

func TestHFAttention(t *testing.T) {
	dir := hfDir(t, `{"llm_config":{"architectures":["DeepseekV3ForCausalLM"],"num_hidden_layers":3,"num_attention_heads":128,"kv_lora_rank":512,"qk_rope_head_dim":65,"qk_nope_head_dim":128,"v_head_dim":128,"n_routed_experts":8,"first_k_dense_replace":1},"quantization_config":{"quant_method":"fp8"}}`)
	safe(t, filepath.Join(dir, "model.safetensors"), map[string]int{"output": 16})
	m := mustParse(t, dir)
	if m.Quantization != "FP8" || m.MoELayerCount != 2 || m.KV.HeadDimK != 193 || m.KV.HeadDimV != 128 || m.KV.Kind != AttentionMLA || m.EstimateKVBytes(100, 3, 4, 16) != 289*100*3*3 {
		t.Fatalf("MLA: %+v", m)
	}
	writeFile(t, filepath.Join(dir, hfConfig), []byte(`{"model_type":"qwen3_next","num_hidden_layers":4,"num_attention_heads":8,"head_dim":16,"num_key_value_heads":2,"layer_types":["linear_attention","full_attention","mamba","sliding_attention"],"sliding_window":32,"linear_num_key_heads":2,"linear_num_value_heads":4,"linear_key_head_dim":8,"linear_value_head_dim":16,"linear_conv_kernel_dim":4,"linear_state_padding_ratio":1.25}`))
	m = mustParse(t, dir)
	const fixed = 2 * 4 * (4*16*8 + 3*(2*2*8+4*16))
	if m.KV.Kind != AttentionHybridLinear || m.KV.LinearStateBytesPerReq != fixed || m.KV.LinearAttentionLayers != 2 || m.KV.SlidingWindowLayers != 1 || m.KV.StandardAttentionLayers != 1 {
		t.Fatalf("hybrid: %+v", m)
	}
	for _, n := range []int{10, 128} {
		want := uint64((n+min(n, 32))*2*16*4+fixed*5/4) * 3
		if got := m.EstimateKVBytes(n, 3, 16, 16); got != want {
			t.Fatalf("ctx %d: got %d want %d", n, got, want)
		}
	}
	writeFile(t, filepath.Join(dir, hfConfig), []byte(`{"model_type":"llama","num_hidden_layers":2}`))
	m = mustParse(t, dir)
	if !m.UnknownArchitecture || m.Confidence != ConfidenceLow || len(m.Warnings) == 0 || m.TotalWeightBytes != 16 {
		t.Fatalf("missing dimensions: %+v", m)
	}
}

func TestSafeTensorsValidation(t *testing.T) {
	dir := hfDir(t, llamaJSON)
	parseError(t, dir, ".safetensors")
	path := filepath.Join(dir, "model.safetensors")
	for _, tc := range []struct{ header, err string }{
		{`{"a":{"data_offsets":[0,9]}}`, "越界"},
		{`{"a":{"data_offsets":[3,2]}}`, "越界"},
		{`{"a":{"dtype":"U8","shape":[2],"data_offsets":[0,2]},"a":{"dtype":"U8","shape":[2],"data_offsets":[2,4]}}`, "重复张量"},
	} {
		safeHeader(t, path, tc.header, 8)
		parseError(t, dir, tc.err)
	}
	writeFile(t, path, binary.LittleEndian.AppendUint64(nil, maxSafeHeader+1))
	parseError(t, dir, "长度")
}

func TestKTransformersAndFingerprintCache(t *testing.T) {
	dir := hfDir(t, llamaJSON)
	file := filepath.Join(dir, "model.safetensors")
	safe(t, file, map[string]int{"output": 96, "model.visual.patch.weight": 4, "model.layers.0.mlp.experts.0.up.weight": 20})
	companion := t.TempDir()
	gg := filepath.Join(companion, "experts.gguf")
	gguf(t, gg, nil, ggTensor{"output", 0, 25, 100}, ggTensor{"blk.0.ffn_down_exps.weight", 1, 4, 8})
	gguf(t, filepath.Join(companion, "mmproj.gguf"), nil, ggTensor{"v.proj", 1, 3, 6})
	var parser Parser
	opts := ParseOptions{KTransformersMode: true}
	get := func() ModelMetadata {
		m, err := parser.Parse(t.Context(), dir, []string{companion}, opts)
		if err != nil {
			t.Fatal(err)
		}
		return m
	}
	m := get()
	if m.Quantization != "BF16" || m.TotalWeightBytes != 114 || m.CompanionNonExpertBytes != 6 || m.CompanionExpertBytes != 8 || m.CompanionBytes != 14 || m.NonExpertBytes != 96 || m.VisionBytes != 4 || m.RoutedExpertBytes != 20 {
		t.Fatalf("KT: %+v", m)
	}
	if m.EffectiveRoutedExpertBytes(true) != 8 || m.EffectiveRoutedExpertBytes(false) != 20 ||
		m.TotalWeightBytes != m.NonExpertBytes+m.VisionBytes+m.CompanionNonExpertBytes+m.CompanionExpertBytes {
		t.Fatalf("独立配套权重没有替代主权重中的路由专家: %+v", m)
	}
	plain := mustParse(t, dir, gg)
	kt, err := parser.Parse(t.Context(), dir, []string{gg}, opts)
	if err != nil || kt.Fingerprint == plain.Fingerprint || kt.CompanionBytes != 8 || kt.TotalWeightBytes != 108 || plain.CompanionBytes != 108 || plain.CompanionNonExpertBytes != 108 || plain.CompanionExpertBytes != 0 || plain.TotalWeightBytes != 228 {
		t.Fatalf("options: %+v, %v", kt, err)
	}
	var wg sync.WaitGroup
	for range 12 {
		wg.Go(func() {
			cached, err := parser.Parse(t.Context(), dir, []string{companion}, opts)
			if err != nil || cached.Fingerprint != m.Fingerprint || cached.ShardFiles[0] != file || cached.RoutedExpertBytesByLayer[0] != 20 || cached.CompanionPaths[0] != companion {
				t.Errorf("cache: %+v, %v", cached, err)
				return
			}
			cached.ShardFiles[0] = "changed"
			cached.CompanionPaths[0] = "changed"
			cached.RoutedExpertBytesByLayer[0] = 0
			cached.RoutedExpertTensorsByLayer[0][0].Bytes = 0
			cached.RoutedExpertTensorsByLayer[0] = nil
		})
	}
	wg.Wait()
	if layers := get().RoutedExpertTensorsByLayer; len(layers) != 2 || len(layers[1]) != 0 || !slices.Equal(layers[0], []TensorEntry{{"model.layers.0.mlp.experts.0.up.weight", 20}}) {
		t.Fatalf("缓存中的路由专家张量丢失或被改写: %+v", layers)
	}
	gguf(t, gg, nil, ggTensor{"packed", 1, 9, 18})
	changed := get()
	if changed.CompanionBytes != 24 || changed.Fingerprint == m.Fingerprint || changed.EffectiveRoutedExpertBytes(true) != 20 || changed.TotalWeightBytes != 144 {
		t.Fatalf("companion not refreshed: %+v", changed)
	}
	ts := time.Now().Add(time.Minute)
	if err := os.Chtimes(file, ts, ts); err != nil {
		t.Fatal(err)
	}
	if get().Fingerprint == changed.Fingerprint {
		t.Fatal("mtime did not invalidate cache")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := parser.Parse(ctx, dir, nil, opts); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancel: %v", err)
	}
}

func TestHFIndexRequiresExactMapping(t *testing.T) {
	for _, tc := range []struct{ name, mapping string }{
		{"missing", `"x":"a.safetensors","y":"b.safetensors","z":"a.safetensors"`},
		{"wrong shard", `"x":"b.safetensors","y":"a.safetensors"`},
		{"unlisted", `"x":"a.safetensors","z":"b.safetensors"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := hfDir(t, llamaJSON)
			writeFile(t, filepath.Join(dir, hfIndex), []byte(`{"weight_map":{`+tc.mapping+`}}`))
			safe(t, filepath.Join(dir, "a.safetensors"), map[string]int{"x": 2})
			safe(t, filepath.Join(dir, "b.safetensors"), map[string]int{"y": 3})
			parseError(t, dir, "weight_map")
		})
	}
}

func TestSafeTensorArrayLimits(t *testing.T) {
	for _, limit := range []int{2, 16} {
		prefix := "[" + strings.Repeat("1,", limit)
		dec := json.NewDecoder(strings.NewReader(prefix + strings.Repeat("0,", 10000) + "0]"))
		dec.UseNumber()
		if _, err := readUintArray(dec, make([]uint64, limit)); err == nil || dec.InputOffset() > int64(len(prefix)) {
			t.Fatalf("limit=%d, consumed=%d, err=%v", limit, dec.InputOffset(), err)
		}
	}
	for _, tc := range []struct{ field, value string }{
		{"data_offsets", `null`}, {"data_offsets", `[null,8]`}, {"data_offsets", `[0,-1]`},
		{"data_offsets", `[0,18446744073709551616]`}, {"data_offsets", `[0]`},
		{"data_offsets", `[0,8,0]`},
		{"shape", `null`}, {"shape", `[-1]`}, {"shape", `[null]`}, {"shape", `[8.0]`},
		{"shape", `[` + strings.Repeat("1,", 16) + `8]`},
	} {
		dir := hfDir(t, llamaJSON)
		shape, offsets := `[8]`, `[0,8]`
		if tc.field == "shape" {
			shape = tc.value
		} else {
			offsets = tc.value
		}
		safeHeader(t, filepath.Join(dir, "model.safetensors"), `{"a":{"dtype":"U8","shape":`+shape+`,"data_offsets":`+offsets+`}}`, 8)
		parseError(t, dir, tc.field)
	}
}

func TestSafeTensorLayout(t *testing.T) {
	for _, tc := range []struct{ header, want string }{
		{`{"a":{"dtype":"F16","data_offsets":[0,8]}}`, "shape"},
		{`{"a":{"shape":[8],"data_offsets":[0,8]}}`, "dtype"},
		{`{"a":{"dtype":"BF16","shape":[2,4],"data_offsets":[0,8]}}`, "不符"},
		{`{"a":{"dtype":"F64","shape":[9223372036854775808,2],"data_offsets":[0,8]}}`, "溢出"},
		{`{"a":{"dtype":"F4","shape":[15],"data_offsets":[0,8]}}`, "不符"},
		{`{"a":{"dtype":"F32","shape":[1],"data_offsets":[4,8]},"b":{"dtype":"U8","shape":[5],"data_offsets":[0,5]}}`, "重叠"},
		{`{"a":{"dtype":"I32","shape":[1],"data_offsets":[4,8]},"b":{"dtype":"U8","shape":[3],"data_offsets":[0,3]}}`, "不连续"},
		{`{"a":{"dtype":"F32","shape":[1],"data_offsets":[4,8]}}`, "不连续"},
		{`{"a":{"dtype":"F32","shape":[1],"data_offsets":[0,4]}}`, "末尾"},
	} {
		dir := hfDir(t, llamaJSON)
		safeHeader(t, filepath.Join(dir, "model.safetensors"), tc.header, 8)
		parseError(t, dir, tc.want)
	}
	dir := hfDir(t, llamaJSON)
	file := filepath.Join(dir, "model.safetensors")
	safeHeader(t, file, `{
		"c":{"dtype":"F6_E2M3","shape":[4],"data_offsets":[5,8]},
		"b":{"dtype":"F4","shape":[2],"data_offsets":[4,5]},
		"empty":{"dtype":"BF16","shape":[0,2],"data_offsets":[4,4]},
		"a":{"dtype":"F32","shape":[],"data_offsets":[0,4]}}`, 8)
	if m := mustParse(t, dir); m.TotalWeightBytes != 8 || m.TensorCount != 4 || m.Confidence != ConfidenceHigh {
		t.Fatalf("packed: %+v", m)
	}
	safeHeader(t, file, `{"a":{"dtype":"FUTURE","shape":[8],"data_offsets":[0,8]}}`, 8)
	if m := mustParse(t, dir); m.TotalWeightBytes != 8 || m.Confidence != ConfidenceLow || len(m.Warnings) != 1 {
		t.Fatalf("unknown dtype: %+v", m)
	}
}

func TestHFLlama4QuantLayout(t *testing.T) {
	dir := hfDir(t, `{"model_type":"llama4","num_hidden_layers":2,"num_attention_heads":4,"head_dim":16,
		"quantization_config":{"quant_method":"FP8","fmt":"E4M3","activation_scheme":"dynamic","weight_block_size":[128,64]}}`)
	safe(t, filepath.Join(dir, "model.safetensors"), map[string]int{
		"language_model.model.layers.0.feed_forward.experts.gate_up_proj":         32,
		"language_model.model.layers.0.feed_forward.shared_expert.up_proj.weight": 4,
		"model.layers.1.moe.experts.down_proj":                                    16,
	})
	m := mustParse(t, dir)
	if !m.IsMoE || m.RoutedExpertBytes != 48 || m.NonExpertBytes != 4 || !slices.Equal(m.RoutedExpertBytesByLayer, []uint64{32, 16}) {
		t.Fatalf("Llama 4: %+v", m)
	}
	if m.Quantization != "FP8" || m.QuantScheme != "fp8;fmt=e4m3;activation_scheme=dynamic" || !slices.Equal(m.QuantBlockSize, []int{128, 64}) {
		t.Fatalf("quantization: %+v", m)
	}
	m.QuantBlockSize[0] = 1
	if got := mustParse(t, dir).QuantBlockSize[0]; got != 128 {
		t.Fatalf("changed cached block size: %d", got)
	}
}

func TestSlidingWindowDefaultsAndFullSWA(t *testing.T) {
	for _, tc := range []struct {
		arch, extra string
		full        int
		low         bool
	}{
		{"gemma2", "", 6, false}, {"gemma3", "", 2, false}, {"gemma3n", "", 2, false},
		{"mistral", "", 0, false}, {"llama", "", 12, true},
		{"gemma3", `,"sliding_window_pattern":3`, 4, false},
		{"gemma2", `,"use_sliding_window":false`, 12, false},
	} {
		t.Run(tc.arch+tc.extra, func(t *testing.T) {
			dir := hfDir(t, fmt.Sprintf(`{"model_type":%q,"num_hidden_layers":12,"num_attention_heads":2,"head_dim":8,"sliding_window":128%s}`, tc.arch, tc.extra))
			safe(t, filepath.Join(dir, "model.safetensors"), map[string]int{"output": 1})
			m := mustParse(t, dir)
			if m.KV.StandardAttentionLayers != tc.full || m.KV.SlidingWindowLayers != 12-tc.full || (m.Confidence == ConfidenceLow) != tc.low || (len(m.Warnings) > 0) != tc.low {
				t.Fatalf("distribution: %+v", m)
			}
			const ctx, perToken = 65536, 2 * 8 * 3 * 2
			want := uint64(tc.full*ctx+(12-tc.full)*128) * perToken
			if m.EstimateKVBytes(ctx, 2, 8, 16) != want || m.EstimateKVBytesWithSWA(ctx, 2, 8, 16, false) != want || m.EstimateKVBytesWithSWA(ctx, 2, 8, 16, true) != 12*ctx*perToken {
				t.Fatalf("KV: %+v, want %d", m.KV, want)
			}
		})
	}
}

func TestKTransformersHFCompanions(t *testing.T) {
	dir := hfDir(t, llamaJSON)
	main := filepath.Join(dir, "model.safetensors")
	safe(t, main, map[string]int{"output": 32, "model.layers.0.mlp.experts.up_proj": 8})
	alias := filepath.Join(t.TempDir(), "alias")
	if err := os.Symlink(dir, alias); err != nil {
		t.Fatal(err)
	}
	parse := func(paths ...string) ModelMetadata {
		t.Helper()
		m, err := Parse(t.Context(), dir, paths, ParseOptions{KTransformersMode: true})
		if err != nil {
			t.Fatal(err)
		}
		return m
	}
	m := parse(dir, alias, main)
	if m.TotalWeightBytes != 40 || m.CompanionBytes != 0 || m.CompanionExpertBytes != 0 || m.CompanionNonExpertBytes != 0 || len(m.CompanionPaths) != 3 {
		t.Fatalf("reused HF directory: %+v", m)
	}
	other := hfDir(t, llamaJSON)
	if err := os.Link(main, filepath.Join(other, "shared.safetensors")); err != nil {
		t.Fatal(err)
	}
	safe(t, filepath.Join(other, "expert.safetensors"), map[string]int{"output": 40, "model.layers.1.mlp.experts.down_proj": 16})
	proj := filepath.Join(t.TempDir(), "mmproj.gguf")
	gguf(t, proj, nil, ggTensor{"v.proj", 1, 2, 4})
	m = parse(other, proj, other, proj)
	if m.TotalWeightBytes != 52 || m.CompanionBytes != 20 || m.CompanionExpertBytes != 16 || m.CompanionNonExpertBytes != 4 || m.RoutedExpertBytes != 8 || !m.HasVision {
		t.Fatalf("mixed companions: %+v", m)
	}
	standalone := t.TempDir()
	safe(t, filepath.Join(standalone, "weights.safetensors"), map[string]int{"model.layers.0.mlp.experts.gate_up_proj": 11})
	safe(t, main, map[string]int{"output": 32})
	m = parse(standalone)
	if m.RoutedExpertBytes != 0 || m.CompanionExpertBytes != 11 || m.CompanionNonExpertBytes != 0 || m.TotalWeightBytes != 43 || !m.IsMoE {
		t.Fatalf("experts only in companion: %+v", m)
	}
}

func TestParserMergesConcurrentReads(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var p Parser
		gate := make(chan struct{})
		reads := 0
		read := func() (ModelMetadata, error) {
			reads++
			<-gate
			return ModelMetadata{QuantBlockSize: []int{128, 128}}, nil
		}
		for range 8 {
			go func() {
				m, err := p.load(t.Context(), "model", read)
				if err != nil || m.QuantBlockSize[0] != 128 {
					t.Errorf("load: %+v, %v", m, err)
					return
				}
				m.QuantBlockSize[0] = 0
			}()
		}
		synctest.Wait()
		ctx, cancel := context.WithCancel(t.Context())
		go func() {
			if _, err := p.load(ctx, "model", read); !errors.Is(err, context.Canceled) {
				t.Errorf("canceled waiter: %v", err)
			}
		}()
		synctest.Wait()
		cancel()
		synctest.Wait()
		close(gate)
		synctest.Wait()
		if reads != 1 || len(p.pending) != 0 || p.cache["model"].QuantBlockSize[0] != 128 {
			t.Fatalf("reads=%d, cache=%+v", reads, p.cache)
		}
	})
}

func TestParserRetriesCanceledReader(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var p Parser
		ctx, cancel := context.WithCancel(t.Context())
		go func() {
			_, err := p.load(ctx, "model", func() (ModelMetadata, error) {
				<-ctx.Done()
				return ModelMetadata{}, ctx.Err()
			})
			if !errors.Is(err, context.Canceled) {
				t.Errorf("reader: %v", err)
			}
		}()
		synctest.Wait()
		go func() {
			m, err := p.load(t.Context(), "model", func() (ModelMetadata, error) {
				return ModelMetadata{TotalWeightBytes: 16}, nil
			})
			if err != nil || m.TotalWeightBytes != 16 {
				t.Errorf("waiter: %+v %v", m, err)
			}
		}()
		synctest.Wait()
		cancel()
		synctest.Wait()
	})
}

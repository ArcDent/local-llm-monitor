package modelmeta

import (
	"bytes"
	"encoding/binary"
	"maps"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

func writeFile(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
}

func mustParse(t *testing.T, path string, companions ...string) ModelMetadata {
	t.Helper()
	m, err := Parse(t.Context(), path, companions, ParseOptions{})
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func parseError(t *testing.T, path, contains string) {
	t.Helper()
	if _, err := Parse(t.Context(), path, nil, ParseOptions{}); err == nil || !strings.Contains(err.Error(), contains) {
		t.Fatalf("%s: expected %q in %v", path, contains, err)
	}
}

type ggTensor struct {
	name            string
	typ             uint32
	elements, bytes uint64
}

func gguf(t *testing.T, path string, fields map[string]any, tensors ...ggTensor) {
	t.Helper()
	var buf bytes.Buffer
	put := func(v any) {
		if err := binary.Write(&buf, binary.LittleEndian, v); err != nil {
			t.Fatal(err)
		}
	}
	str := func(v string) { put(uint64(len(v))); buf.WriteString(v) }
	buf.WriteString("GGUF")
	put(uint32(3))
	put(uint64(len(tensors)))
	put(uint64(len(fields)))
	for _, key := range slices.Sorted(maps.Keys(fields)) {
		str(key)
		v := fields[key]
		switch x := v.(type) {
		case string:
			put(uint32(8))
			str(x)
			continue
		case []string:
			put(uint32(9))
			put(uint32(8))
			put(uint64(len(x)))
			for _, s := range x {
				str(s)
			}
			continue
		case []bool:
			put(uint32(9))
			put(uint32(7))
			put(uint64(len(x)))
		case []float32:
			put(uint32(9))
			put(uint32(6))
			put(uint64(len(x)))
		case int:
			put(uint32(4))
			v = uint32(x)
		case uint8:
			put(uint32(0))
		case int8:
			put(uint32(1))
		case uint16:
			put(uint32(2))
		case int16:
			put(uint32(3))
		case int32:
			put(uint32(5))
		case float32:
			put(uint32(6))
		case bool:
			put(uint32(7))
		case uint64:
			put(uint32(10))
		case int64:
			put(uint32(11))
		case float64:
			put(uint32(12))
		default:
			t.Fatalf("unsupported field %T", v)
		}
		put(v)
	}
	alignment := 32
	if n, ok := fields["general.alignment"].(int); ok {
		alignment = n
	}
	aligned := func(n int) int { return (n + alignment - 1) / alignment * alignment }
	data := 0
	for _, tensor := range tensors {
		str(tensor.name)
		put(uint32(2))
		put(tensor.elements)
		put(uint64(1))
		put(tensor.typ)
		data = aligned(data)
		put(uint64(data))
		data += int(tensor.bytes)
	}
	buf.Write(make([]byte, aligned(buf.Len())-buf.Len()+data))
	writeFile(t, path, buf.Bytes())
}

func ggFields(arch string) map[string]any {
	return map[string]any{"general.architecture": arch, arch + ".block_count": 4, arch + ".attention.head_count": 8, arch + ".embedding_length": 128, arch + ".context_length": 8192}
}

func TestGGUFShardsMoEAndVision(t *testing.T) {
	dir := t.TempDir()
	first := filepath.Join(dir, "Model-00001-of-00002.GGUF")
	last := filepath.Join(dir, "Model-00002-of-00002.GGUF")
	fields := ggFields("llama")
	maps.Copy(fields, map[string]any{"general.file_type": 15, "general.alignment": 64, "split.count": uint16(2), "split.no": uint16(0), "llama.attention.head_count_kv": 2, "llama.attention.value_length": 12, "llama.expert_count": 8, "llama.expert_used_count": 2,
		"tokenizer.ggml.tokens": make([]string, 70000), "tokenizer.ggml.scores": make([]float32, 70000), "zz": int8(-1), "z1": uint8(3), "z2": int16(-4), "z3": int32(-5), "z4": float32(1.2), "z5": true, "z6": uint64(55), "z7": int64(-66), "z8": float64(1.1)})
	fields["split.tensors.count"] = int32(8)
	gguf(t, first, fields, ggTensor{"token_embd.weight", 30, 32, 64}, ggTensor{"blk.0.ffn_gate_inp.weight", 1, 4, 8}, ggTensor{"blk.0.ffn_up_shexp.weight", 0, 4, 16}, ggTensor{"blk.1.ffn_gate_exps.weight", 12, 512, 288})
	parseError(t, first, filepath.Base(last))
	gguf(t, last, map[string]any{"split.count": uint16(2), "split.no": uint16(1)}, ggTensor{"blk.1.ffn_down.2.weight", 8, 32, 34}, ggTensor{"blk.3.experts.1.weight", 39, 32, 17}, ggTensor{"v.proj.weight", 1, 9, 18}, ggTensor{"mm.projector.weight", 0, 4, 16})
	m := mustParse(t, last)
	real, err := filepath.EvalSymlinks(first)
	if err != nil || m.PrimaryShardPath != real || m.ModelPath != last {
		t.Fatalf("first shard: %+v, %v", m, err)
	}
	if m.Format != FormatGGUF || m.Confidence != ConfidenceHigh || m.Quantization != "Q4_K_M" || m.TensorCount != 8 || !slices.Equal(m.ShardFiles, []string{first, last}) || !m.HasVision || m.VisionBytes != 34 || m.NonExpertBytes != 88 || m.RoutedExpertBytes != 339 || m.TotalWeightBytes != 461 {
		t.Fatalf("GGUF: %+v", m)
	}
	if !m.IsMoE || m.ExpertCount != 8 || m.ExpertsUsed != 2 || m.MoELayerCount != 2 || !slices.Equal(m.RoutedExpertBytesByLayer, []uint64{0, 322, 0, 17}) {
		t.Fatalf("experts: %+v", m)
	}
	want := [][]TensorEntry{nil, {{"blk.1.ffn_gate_exps.weight", 288}, {"blk.1.ffn_down.2.weight", 34}}, nil, {{"blk.3.experts.1.weight", 17}}}
	if m.RoutedExpertTensorsTruncated || !slices.EqualFunc(m.RoutedExpertTensorsByLayer, want, slices.Equal[[]TensorEntry]) {
		t.Fatalf("路由专家张量与分片不符: %+v", m.RoutedExpertTensorsByLayer)
	}
	if m.KV.Kind != AttentionGQA || m.MaxContextLength != 8192 || m.EstimateKVBytes(100, 2, 8, 16) != 2*(16+12*2)*4*100*2 {
		t.Fatalf("KV: %+v", m.KV)
	}
	if mustParse(t, first).Fingerprint != m.Fingerprint {
		t.Fatal("同一组分片从不同路径解析得到的指纹不同")
	}
	if reused := mustParse(t, last, first, last); reused.TotalWeightBytes != m.TotalWeightBytes || reused.CompanionBytes != 0 {
		t.Fatalf("reused split: %+v", reused)
	}
	gguf(t, last, nil, ggTensor{"token_embd.weight", 1, 4, 8})
	parseError(t, first, "重复张量")
	if err := os.Remove(first); err != nil {
		t.Fatal(err)
	}
	parseError(t, last, filepath.Base(first))
}

func TestRoutedExpertTensorLimitPreservesTotals(t *testing.T) {
	l := newLedger(FormatGGUF)
	for i := range maxRoutedExpertTensors {
		if err := l.add("blk.0.ffn_up."+strconv.Itoa(i)+".weight", "F16", 2); err != nil {
			t.Fatal(err)
		}
	}
	if l.RoutedExpertTensorsTruncated || len(l.RoutedExpertTensorsByLayer[0]) != maxRoutedExpertTensors {
		t.Fatal("到达上限前丢失了路由专家张量")
	}
	if err := l.add("blk.2.ffn_down_exps.weight", "F16", 8); err != nil {
		t.Fatal(err)
	}
	if !l.RoutedExpertTensorsTruncated || len(l.RoutedExpertTensorsByLayer[2]) != 0 ||
		!slices.Equal(l.RoutedExpertBytesByLayer, []uint64{2 * maxRoutedExpertTensors, 0, 8}) || l.RoutedExpertBytes != 2*maxRoutedExpertTensors+8 {
		t.Fatal("超限后只应截断张量明细，不应丢失字节数")
	}
}

func TestGGUFAttention(t *testing.T) {
	for _, tc := range []struct {
		arch                      string
		fields                    map[string]any
		kind                      AttentionKind
		standard, sliding, linear int
		want                      uint64
	}{
		{"llama", nil, AttentionMHA, 4, 0, 0, 4 * 10 * 2 * 8 * 16 * 3},
		{"deepseek2", map[string]any{"attention.kv_lora_rank": 32, "attention.qk_rope_head_dim": 7}, AttentionMLA, 4, 0, 0, 39 * 4 * 10 * 2},
		{"gemma3", map[string]any{"attention.sliding_window": 3, "attention.sliding_window_pattern": 2}, AttentionSWA, 2, 2, 0, (2*10 + 2*3) * 2 * 8 * 16 * 3},
		{"gemma2", map[string]any{"attention.sliding_window": 3, "attention.sliding_window_pattern": []bool{true, true, true, false}}, AttentionSWA, 1, 3, 0, (10 + 3*3) * 2 * 8 * 16 * 3},
		{"qwen3next", map[string]any{"ssm.inner_size": 32, "ssm.group_count": 2, "ssm.state_size": 8, "ssm.conv_kernel": 4, "ssm.time_step_rank": 4}, AttentionHybridLinear, 1, 0, 3, 10*2*8*16*3 + 3*2*4*(32*8+3*(32+2*2*8))},
		{"mamba", map[string]any{"ssm.inner_size": 16, "ssm.state_size": 8, "ssm.conv_kernel": 3}, AttentionHybridLinear, 0, 0, 4, 2 * 4 * 4 * 16 * (8 + 2)},
	} {
		t.Run(tc.arch, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "one.gguf")
			fields := ggFields(tc.arch)
			for k, v := range tc.fields {
				fields[tc.arch+"."+k] = v
			}
			gguf(t, path, fields, ggTensor{"output.weight", 1, 8, 16})
			m := mustParse(t, path)
			s := m.KV
			if m.UnknownArchitecture || s.Kind != tc.kind || s.StandardAttentionLayers != tc.standard || s.SlidingWindowLayers != tc.sliding || s.LinearAttentionLayers != tc.linear || s.EstimateBytes(10, 2, 8, 16) != tc.want {
				t.Fatalf("%+v: got %d, want %d", m, s.EstimateBytes(10, 2, 8, 16), tc.want)
			}
		})
	}
}

func TestGGUFValidationAndCompanion(t *testing.T) {
	dir := t.TempDir()
	path, proj := filepath.Join(dir, "main.gguf"), filepath.Join(dir, "mmproj.gguf")
	gguf(t, path, ggFields("llama"), ggTensor{"main", 0, 1, 4}, ggTensor{"other", 999, 7, 23})
	gguf(t, proj, nil, ggTensor{"v.enc", 1, 7, 14}, ggTensor{"projection", 0, 1, 4})
	m := mustParse(t, path, proj)
	if m.Confidence != ConfidenceLow || len(m.Warnings) == 0 || m.TotalWeightBytes != 22 || m.CompanionBytes != 18 || m.CompanionNonExpertBytes != 18 || !m.HasVision {
		t.Fatalf("%+v", m)
	}
	gguf(t, proj, nil, ggTensor{"v.enc", 1, 7, 13})
	if _, err := Parse(t.Context(), path, []string{proj}, ParseOptions{}); err == nil || !strings.Contains(err.Error(), "越界") {
		t.Fatalf("mmproj: %v", err)
	}
	gguf(t, path, nil, ggTensor{"main", 12, 256, 143})
	parseError(t, path, "越界")
	gguf(t, path, nil, ggTensor{"main", 0, math.MaxUint64, 4})
	parseError(t, path, "溢出")
	gguf(t, path, map[string]any{"split.count": uint16(2)}, ggTensor{"a", 0, 1, 4})
	parseError(t, path, "00002-of-00002.gguf")
	gguf(t, filepath.Join(dir, "main-00002-of-00002.gguf"), map[string]any{"split.no": uint16(1)}, ggTensor{"b", 1, 4, 8})
	if got := mustParse(t, path); len(got.ShardFiles) != 2 || got.TotalWeightBytes != 12 {
		t.Fatalf("split.count: %+v", got)
	}
	gguf(t, path, ggFields("future-model"), ggTensor{"main", 2, 32, 18})
	m = mustParse(t, path)
	if !m.UnknownArchitecture || m.Confidence != ConfidenceLow || m.TotalWeightBytes != 18 || len(m.Warnings) == 0 {
		t.Fatalf("unknown: %+v", m)
	}
}

func TestGGUFBlockAndOffsets(t *testing.T) {
	path := filepath.Join(t.TempDir(), "weights.gguf")
	gguf(t, path, nil, ggTensor{"a", 12, 257, 288})
	parseError(t, path, "首维")
	gguf(t, path, nil, ggTensor{"a", 12, 256, 144})
	if m := mustParse(t, path); m.TotalWeightBytes != 144 || m.PrimaryShardPath != "" {
		t.Fatalf("Q4_K: %+v", m)
	}
	path = filepath.Join(t.TempDir(), "invalid.gguf")
	gguf(t, path, nil, ggTensor{"a", 12, 256, 144})
	// 总元素数可整除也不代表首维可整除。
	patch := func(offset int64, value uint64) {
		t.Helper()
		f, err := os.OpenFile(path, os.O_WRONLY, 0600)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		if _, err := f.WriteAt(binary.LittleEndian.AppendUint64(nil, value), offset); err != nil {
			t.Fatal(err)
		}
	}
	const header = 24
	const dim0 = header + 8 + 1 + 4
	patch(dim0, 128)
	patch(dim0+8, 2)
	parseError(t, path, "首维")
	const record = 8 + 1 + 4 + 16 + 4 + 8
	const secondOffset = header + record*2 - 8
	gguf(t, path, nil, ggTensor{"a", 0, 16, 64}, ggTensor{"b", 0, 16, 64})
	patch(secondOffset, 32)
	parseError(t, path, "重叠")
	patch(secondOffset, 63)
	parseError(t, path, "对齐")
	patch(secondOffset, 0)
	patch(header+record-8, 64)
	if got := mustParse(t, path).TotalWeightBytes; got != 128 {
		t.Fatalf("unordered tensor offsets: %d", got)
	}
}

func TestGGUFSplitTensorCount(t *testing.T) {
	dir := t.TempDir()
	a := filepath.Join(dir, "m-00001-of-00002.gguf")
	b := filepath.Join(dir, "m-00002-of-00002.gguf")
	gguf(t, a, nil, ggTensor{"a", 0, 1, 4})
	gguf(t, b, map[string]any{"split.tensors.count": int32(3)}, ggTensor{"b", 0, 1, 4})
	parseError(t, a, "split.tensors.count")
	gguf(t, a, map[string]any{"split.tensors.count": int32(2)}, ggTensor{"a", 0, 1, 4})
	parseError(t, b, "split.tensors.count")
}

func TestGGUFCompanionDirectorySkipsMainAndAliases(t *testing.T) {
	dir := t.TempDir()
	main := filepath.Join(dir, "model.gguf")
	gguf(t, main, ggFields("llama"), ggTensor{"output", 0, 8, 32})
	if err := os.Link(main, filepath.Join(dir, "linked.gguf")); err != nil {
		t.Fatal(err)
	}
	proj := filepath.Join(dir, "mmproj.gguf")
	gguf(t, proj, nil, ggTensor{"v.proj", 1, 4, 8})
	m, err := Parse(t.Context(), main, []string{dir, proj}, ParseOptions{KTransformersMode: true})
	if err != nil || m.TotalWeightBytes != 40 || m.CompanionNonExpertBytes != 8 || m.CompanionBytes != 8 || !m.HasVision {
		t.Fatalf("GGUF directory: %+v, %v", m, err)
	}
}

func TestInvalidLinearStatePadding(t *testing.T) {
	for _, ratio := range []float64{math.NaN(), math.Inf(1), math.Inf(-1), 0, -2} {
		path := filepath.Join(t.TempDir(), "linear.gguf")
		fields := ggFields("mamba")
		fields["mamba.ssm.state_size"], fields["mamba.ssm.conv_kernel"] = 8, 4
		fields["mamba.linear_state_padding_ratio"] = ratio
		gguf(t, path, fields, ggTensor{"w", 0, 1, 4})
		m := mustParse(t, path)
		if m.KV.LinearStatePaddingRatio != 1 || m.Confidence != ConfidenceLow || len(m.Warnings) != 1 || m.EstimateKVBytes(10, 2, 16, 16) != 2*m.KV.LinearStateBytesPerReq {
			t.Fatalf("ratio %v: %+v", ratio, m)
		}
	}
	if ceilBytes(math.NaN()) != 0 {
		t.Fatal("NaN 不能转换为有效字节数")
	}
}

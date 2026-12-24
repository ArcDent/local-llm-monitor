// Package modelmeta 只读本机模型权重的文件头，按张量统计实际字节。
package modelmeta

import (
	"cmp"
	"fmt"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

type Format string

const (
	FormatGGUF   Format = "gguf"
	FormatHF     Format = "hf"
	FormatStrata Format = "strata"
)

type AttentionKind string

const (
	AttentionMHA          AttentionKind = "mha"
	AttentionGQA          AttentionKind = "gqa"
	AttentionMLA          AttentionKind = "mla"
	AttentionSWA          AttentionKind = "swa"
	AttentionHybridLinear AttentionKind = "hybrid_linear"
	AttentionUnknown      AttentionKind = "unknown"
)

type Confidence string

const (
	ConfidenceHigh   Confidence = "high"
	ConfidenceMedium Confidence = "medium"
	ConfidenceLow    Confidence = "low"
)

type KVSpec struct {
	Kind                    AttentionKind `json:"kind"`
	TotalLayers             int           `json:"total_layers"`
	StandardAttentionLayers int           `json:"standard_attention_layers"`
	SlidingWindowLayers     int           `json:"sliding_window_layers"`
	SlidingWindowSize       int           `json:"sliding_window_size"`
	LinearAttentionLayers   int           `json:"linear_attention_layers"`
	NumKVHeads              int           `json:"num_kv_heads"`
	HeadDimK                int           `json:"head_dim_k"`
	HeadDimV                int           `json:"head_dim_v"`
	KVLoRARank              int           `json:"kv_lora_rank"`
	QKRopeHeadDim           int           `json:"qk_rope_head_dim"`
	LinearStateBytesPerReq  uint64        `json:"linear_state_bytes_per_req"`
	LinearStatePaddingRatio float64       `json:"linear_state_padding_ratio"`
}

type TensorEntry struct {
	Name  string `json:"name"`
	Bytes uint64 `json:"bytes"`
}

type ModelMetadata struct {
	Format              Format     `json:"format"`
	Name                string     `json:"name,omitempty"`
	ModelPath           string     `json:"model_path"`
	PrimaryShardPath    string     `json:"primary_shard_path,omitempty"` // 标准多片 GGUF 的首片路径。
	CompanionPaths      []string   `json:"companion_paths,omitempty"`
	Fingerprint         string     `json:"fingerprint"`
	Architecture        string     `json:"architecture"`
	UnknownArchitecture bool       `json:"unknown_architecture"`
	Confidence          Confidence `json:"confidence"`
	Quantization        string     `json:"quantization"`
	QuantScheme         string     `json:"quant_scheme,omitempty"` // 小写量化方法，按需追加 ;fmt=...;activation_scheme=...。
	QuantBlockSize      []int      `json:"quant_block_size,omitempty"`
	IsMoE               bool       `json:"is_moe"`
	LayerCount          int        `json:"layer_count"`
	MoELayerCount       int        `json:"moe_layer_count"`
	ExpertCount         int        `json:"expert_count"`
	ExpertsUsed         int        `json:"experts_used"`
	MaxContextLength    int        `json:"max_context_length"`
	HasVision           bool       `json:"has_vision"`
	// 主权重的非专家、路由专家和视觉张量互不重叠。共享专家和路由门控属于非专家权重。
	NonExpertBytes               uint64          `json:"non_expert_bytes"`
	RoutedExpertBytes            uint64          `json:"routed_expert_bytes"`
	RoutedExpertBytesByLayer     []uint64        `json:"routed_expert_bytes_by_layer,omitempty"`
	RoutedExpertWholeExpsByLayer []bool          `json:"routed_expert_whole_exps_by_layer,omitempty"`
	RoutedExpertTensorsByLayer   [][]TensorEntry `json:"routed_expert_tensors_by_layer,omitempty"`
	RoutedExpertTensorsTruncated bool            `json:"routed_expert_tensors_truncated,omitempty"`
	VisionBytes                  uint64          `json:"vision_bytes"`
	// 配套权重只计实际加载部分，CompanionBytes 是以下两项之和。
	CompanionBytes          uint64 `json:"companion_bytes"`
	CompanionExpertBytes    uint64 `json:"companion_expert_bytes,omitempty"` // KTransformers 独立配套权重的路由专家。
	CompanionNonExpertBytes uint64 `json:"companion_non_expert_bytes"`
	// 总量只计实际加载的那一份路由专家。
	TotalWeightBytes uint64   `json:"total_weight_bytes"`
	ShardFiles       []string `json:"shard_files"`
	TensorCount      int      `json:"tensor_count"`
	KV               KVSpec   `json:"kv"`
	Warnings         []string `json:"warnings,omitempty"`
}

type ParseOptions struct {
	KTransformersMode bool
}

// EffectiveRoutedExpertBytes 返回实际加载的路由专家字节数。KTransformers 的独立配套权重替代主权重中的专家。
func (m ModelMetadata) EffectiveRoutedExpertBytes(kt bool) uint64 {
	if kt && m.CompanionExpertBytes > 0 {
		return m.CompanionExpertBytes
	}
	return m.RoutedExpertBytes
}

func (m ModelMetadata) EstimateKVBytes(ctxTokens, concurrency int, kBits, vBits float64) uint64 {
	return m.KV.EstimateBytes(ctxTokens, concurrency, kBits, vBits)
}

func (m ModelMetadata) EstimateKVBytesWithSWA(ctxTokens, concurrency int, kBits, vBits float64, swaFull bool) uint64 {
	return m.KV.EstimateBytesFullSWA(ctxTokens, concurrency, kBits, vBits, swaFull)
}

// EstimateBytes 接受每请求上下文。llama.cpp 共享总上下文时传总长度和并发数 1。
func (s KVSpec) EstimateBytes(ctxTokens, concurrency int, kBits, vBits float64) uint64 {
	return s.EstimateBytesFullSWA(ctxTokens, concurrency, kBits, vBits, false)
}

// EstimateBytesFullSWA 在开启 --swa-full 时为滑窗层保留完整上下文。
func (s KVSpec) EstimateBytesFullSWA(ctxTokens, concurrency int, kBits, vBits float64, swaFull bool) uint64 {
	if concurrency <= 0 || ctxTokens < 0 {
		return 0
	}
	perToken := float64(s.NumKVHeads) * (float64(s.HeadDimK)*kBits + float64(s.HeadDimV)*vBits) / 8
	if s.Kind == AttentionMLA {
		perToken = math.Ceil((float64(s.KVLoRARank) + float64(s.QKRopeHeadDim)) * kBits / 8)
	}
	window := ctxTokens
	if !swaFull && s.SlidingWindowSize > 0 {
		window = min(window, s.SlidingWindowSize)
	}
	tokens := float64(s.StandardAttentionLayers)*float64(ctxTokens) + float64(s.SlidingWindowLayers)*float64(window)
	fixed := float64(s.LinearStateBytesPerReq) * max(1, s.LinearStatePaddingRatio)
	return ceilBytes((tokens*perToken + fixed) * float64(concurrency))
}

func ceilBytes(n float64) uint64 {
	if math.IsNaN(n) {
		return 0
	}
	if n >= math.MaxUint64 {
		return math.MaxUint64
	}
	return uint64(math.Ceil(max(0, n)))
}

func (m ModelMetadata) clone() ModelMetadata { return m.Clone() }

// Clone 返回一份可独立修改的模型元数据。
func (m ModelMetadata) Clone() ModelMetadata {
	m.CompanionPaths = slices.Clone(m.CompanionPaths)
	m.QuantBlockSize = slices.Clone(m.QuantBlockSize)
	m.ShardFiles = slices.Clone(m.ShardFiles)
	m.RoutedExpertBytesByLayer = slices.Clone(m.RoutedExpertBytesByLayer)
	m.RoutedExpertWholeExpsByLayer = slices.Clone(m.RoutedExpertWholeExpsByLayer)
	m.RoutedExpertTensorsByLayer = slices.Clone(m.RoutedExpertTensorsByLayer)
	for i, tensors := range m.RoutedExpertTensorsByLayer {
		m.RoutedExpertTensorsByLayer[i] = slices.Clone(tensors)
	}
	m.Warnings = slices.Clone(m.Warnings)
	return m
}

func (m *ModelMetadata) warn(msg string) {
	m.Confidence = ConfidenceLow
	if len(m.Warnings) < 32 && !slices.Contains(m.Warnings, msg) {
		m.Warnings = append(m.Warnings, msg)
	}
}

const maxLayers = 16384
const maxRoutedExpertTensors = 65536

var (
	ggufExpert = regexp.MustCompile(`^blk\.([0-9]+)\.(?:ffn_(?:gate|up|down|gate_up)(?:_exps|\.[0-9]+)|experts)\.`)
	hfExpert   = regexp.MustCompile(`(?:^|\.)layers\.([0-9]+)\.(?:(?:[^.]+\.)*experts\.[0-9]+\.|(?:mlp|block_sparse_moe|feed_forward|moe)\.experts\.)`)
	vision     = regexp.MustCompile(`^(?:v|mm)\.|(?:^|\.)(?:vision|visual|vision_tower|vision_model|multi_modal_projector|mm_projector)\.`)
)

type tensorRange struct{ start, end uint64 }

func checkRanges(ranges []tensorRange, dataSize uint64, contiguous bool) error {
	slices.SortFunc(ranges, func(a, b tensorRange) int {
		// 同一起点的空张量排在非空张量之前。
		return cmp.Or(cmp.Compare(a.start, b.start), cmp.Compare(a.end, b.end))
	})
	var end uint64
	for _, r := range ranges {
		if r.start < end {
			return fmt.Errorf("张量数据区间在偏移 %d 处重叠", r.start)
		}
		if contiguous && r.start != end {
			return fmt.Errorf("张量数据区间在偏移 %d 处不连续", end)
		}
		end = r.end
	}
	if end > dataSize {
		return fmt.Errorf("张量数据越界")
	}
	if contiguous && end != dataSize {
		return fmt.Errorf("张量未覆盖数据区末尾的 %d 字节", dataSize-end)
	}
	return nil
}

type ledger struct {
	*ModelMetadata
	seen            map[string]bool
	nameBytes       int
	expertTensors   int
	seenExpertLayer []bool // 未知类型的张量按零字节计，不能用字节数判断是否首次出现。
	dtypes          map[string]uint64
}

func newLedger(format Format) *ledger {
	return &ledger{ModelMetadata: &ModelMetadata{Format: format, Confidence: ConfidenceHigh}, seen: make(map[string]bool), dtypes: make(map[string]uint64)}
}

func (l *ledger) add(name, dtype string, size uint64) error {
	if l.seen[name] {
		return fmt.Errorf("重复张量名 %q", name)
	}
	l.nameBytes += len(name)
	if name == "" || l.nameBytes > 128<<20 || len(l.seen) >= 1<<21 || size > math.MaxUint64-l.TotalWeightBytes {
		return fmt.Errorf("张量名称、数量或大小超出限制")
	}
	l.seen[name] = true
	l.TensorCount++
	l.TotalWeightBytes += size
	l.dtypes[dtype] += size
	if vision.MatchString(name) {
		l.HasVision = true
		l.VisionBytes += size
		return nil
	}
	expert := ggufExpert
	if l.Format == FormatHF {
		expert = hfExpert
	}
	match := expert.FindStringSubmatch(name)
	if match == nil || strings.Contains(name, "shared_expert") || strings.Contains(name, "shexp") || strings.Contains(name, ".ffn_gate_inp.") || strings.Contains(name, ".experts.gate.") {
		l.NonExpertBytes += size
		return nil
	}
	layer, err := strconv.Atoi(match[1])
	if err != nil || layer >= maxLayers {
		return fmt.Errorf("张量 %q 的层号超出限制", name)
	}
	if n := layer + 1 - len(l.RoutedExpertBytesByLayer); n > 0 {
		l.RoutedExpertBytesByLayer = append(l.RoutedExpertBytesByLayer, make([]uint64, n)...)
		l.RoutedExpertWholeExpsByLayer = append(l.RoutedExpertWholeExpsByLayer, make([]bool, n)...)
		l.seenExpertLayer = append(l.seenExpertLayer, make([]bool, n)...)
		l.RoutedExpertTensorsByLayer = append(l.RoutedExpertTensorsByLayer, make([][]TensorEntry, n)...)
	}
	whole := strings.HasSuffix(match[0], "_exps.")
	if !l.seenExpertLayer[layer] || !whole {
		l.RoutedExpertWholeExpsByLayer[layer] = whole
		l.seenExpertLayer[layer] = true
	}
	l.RoutedExpertBytesByLayer[layer] += size
	l.RoutedExpertBytes += size
	if l.expertTensors < maxRoutedExpertTensors {
		l.RoutedExpertTensorsByLayer[layer] = append(l.RoutedExpertTensorsByLayer[layer], TensorEntry{Name: name, Bytes: size})
		l.expertTensors++
	} else {
		l.RoutedExpertTensorsTruncated = true
	}
	return nil
}

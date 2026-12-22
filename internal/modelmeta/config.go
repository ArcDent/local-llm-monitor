package modelmeta

import (
	"fmt"
	"math"
	"strings"
)

// 两种格式共用结构推导。GGUF 字段在这里已去掉架构名前缀。
type config map[string]any

func (c config) str(keys ...string) string {
	for _, key := range keys {
		if s, ok := c[key].(string); ok && s != "" {
			return s
		}
	}
	return ""
}

func number(v any) int {
	switch x := v.(type) {
	case float64:
		if x > 0 && x <= math.MaxInt32 && x == math.Trunc(x) {
			return int(x)
		}
	case bool:
		if x {
			return 1
		}
	case []any:
		var n int
		for _, elem := range x {
			n = max(n, number(elem))
		}
		return n
	}
	return 0
}

func (c config) num(keys ...string) int {
	for _, k := range keys {
		if n := number(c[k]); n > 0 {
			return n
		}
	}
	return 0
}

func architectureKey(name string) string {
	name = strings.NewReplacer("_", "", "-", "", ".", "").Replace(strings.ToLower(name))
	for _, suffix := range []string{"forcausallm", "forconditionalgeneration", "model", "text"} {
		name = strings.TrimSuffix(name, suffix)
	}
	return name
}

func knownArchitecture(arch string) bool {
	switch arch {
	case "llama", "llama4", "mllama", "mistral", "mistral3", "mixtral", "mistral4",
		"qwen", "qwen2", "qwen2moe", "qwen2vl", "qwen25vl", "qwen3", "qwen3moe", "qwen3vl", "qwen3vlmoe", "qwen3next", "qwen35", "qwen35moe",
		"deepseek", "deepseek2", "deepseekv2", "deepseekv3", "deepseekv32", "deepseekr1",
		"gemma", "gemma2", "gemma3", "gemma3n", "phi", "phi2", "phi3", "phi4", "phimoe",
		"gptoss", "gpt2", "gptneox", "falcon", "yi", "starcoder2", "glm", "glm4", "glm4moe", "glm4moelite", "glmmoedsa",
		"commandr", "cohere", "internlm2", "baichuan", "granite", "granitemoe", "olmo", "olmo2", "olmoe",
		"jamba", "mamba", "mamba2", "hybrid", "rwkv", "rwkv6", "rwkv7", "deltanet", "nemotronh":
		return true
	}
	return false
}

func (l *ledger) configure(c config) {
	l.Architecture = c.str("model_type", "general.architecture")
	if names, ok := c["architectures"].([]any); l.Architecture == "" && ok && len(names) > 0 {
		l.Architecture, _ = names[0].(string)
	}
	arch := architectureKey(l.Architecture)
	l.LayerCount = c.num("num_hidden_layers", "block_count")
	l.MaxContextLength = c.num("max_position_embeddings", "context_length")
	l.HasVision = l.HasVision || c["vision_config"] != nil
	l.ExpertCount = c.num("num_local_experts", "n_routed_experts", "num_experts", "expert_count")
	l.ExpertsUsed = c.num("num_experts_per_tok", "expert_used_count")
	l.IsMoE = l.ExpertCount > 1 || l.RoutedExpertBytes > 0
	if l.LayerCount > maxLayers {
		l.warn("模型层数超出解析上限")
		l.LayerCount = 0
	}
	if l.IsMoE {
		if n := l.LayerCount - len(l.RoutedExpertBytesByLayer); n > 0 {
			l.RoutedExpertBytesByLayer = append(l.RoutedExpertBytesByLayer, make([]uint64, n)...)
		}
		for _, size := range l.RoutedExpertBytesByLayer {
			if size > 0 {
				l.MoELayerCount++
			}
		}
		if l.MoELayerCount == 0 {
			step := max(1, c.num("decoder_sparse_step"))
			for i := c.num("first_k_dense_replace"); i < l.LayerCount; i++ {
				if (i+1)%step == 0 {
					l.MoELayerCount++
				}
			}
		}
	}
	if l.Quantization == "" {
		var largest uint64
		for dtype, n := range l.dtypes {
			if n > largest || (n == largest && dtype < l.Quantization) {
				largest, l.Quantization = n, dtype
			}
		}
	}
	if !knownArchitecture(arch) {
		l.unknown(fmt.Sprintf("未知模型架构 %q", l.Architecture))
	}
	if l.LayerCount == 0 || len(l.RoutedExpertBytesByLayer) > l.LayerCount {
		l.unknown("模型层数缺失或与张量层号不符")
	}
	l.configureKV(c, arch)
}

func (m *ModelMetadata) unknown(msg string) {
	m.UnknownArchitecture = true
	m.warn(msg)
}

func (m *ModelMetadata) configureKV(c config, arch string) {
	s := &m.KV
	s.TotalLayers = m.LayerCount
	heads := c.num("num_attention_heads", "attention.head_count")
	s.NumKVHeads = c.num("num_key_value_heads", "attention.head_count_kv")
	if s.NumKVHeads == 0 {
		s.NumKVHeads = heads
	}
	s.HeadDimK = c.num("head_dim", "attention.key_length")
	s.HeadDimV = c.num("v_head_dim", "attention.value_length")
	s.KVLoRARank = c.num("kv_lora_rank", "attention.kv_lora_rank")
	s.QKRopeHeadDim = c.num("qk_rope_head_dim", "attention.qk_rope_head_dim")
	if s.KVLoRARank > 0 && s.QKRopeHeadDim == 0 {
		s.QKRopeHeadDim = c.num("rope.dimension_count")
	}
	if nope := c.num("qk_nope_head_dim"); nope > 0 {
		s.HeadDimK = nope + s.QKRopeHeadDim
	}
	if hidden := c.num("hidden_size", "embedding_length"); s.HeadDimK == 0 && heads > 0 && hidden%heads == 0 {
		s.HeadDimK = hidden / heads
	}
	if s.HeadDimV == 0 {
		s.HeadDimV = s.HeadDimK
	}
	s.SlidingWindowSize = c.num("sliding_window", "attention.sliding_window")
	s.LinearStatePaddingRatio = 1
	if ratio, ok := c["linear_state_padding_ratio"].(float64); ok {
		if math.IsNaN(ratio) || math.IsInf(ratio, 0) || ratio < 1 {
			m.warn("线性注意力状态填充比例无效，按 1 计算")
		} else {
			s.LinearStatePaddingRatio = ratio
		}
	}
	m.countLayers(c, arch)
	if s.LinearAttentionLayers > 0 {
		s.LinearStateBytesPerReq = c.linearBytes(arch, s.LinearAttentionLayers)
		if s.LinearStateBytesPerReq == 0 {
			m.unknown("缺少线性注意力的固定状态维度")
		}
	}
	switch {
	case s.KVLoRARank > 0 || arch == "deepseek2" || arch == "deepseekv2" || arch == "deepseekv3" || arch == "deepseekr1":
		s.Kind = AttentionMLA
		if s.KVLoRARank == 0 || s.QKRopeHeadDim == 0 {
			m.unknown("缺少 MLA 压缩维度或旋转位置编码维度")
		}
	case s.LinearAttentionLayers > 0:
		s.Kind = AttentionHybridLinear
	case s.SlidingWindowLayers > 0:
		s.Kind = AttentionSWA
	case s.NumKVHeads > 0 && s.NumKVHeads < heads:
		s.Kind = AttentionGQA
	default:
		s.Kind = AttentionMHA
	}
	if s.Kind != AttentionMLA && s.StandardAttentionLayers+s.SlidingWindowLayers > 0 && (heads == 0 || s.NumKVHeads > heads || s.HeadDimK == 0 || s.HeadDimV == 0) {
		m.unknown("缺少有效的注意力头数或每头维度")
	}
	if m.UnknownArchitecture {
		s.Kind = AttentionUnknown
	}
}

func (m *ModelMetadata) countLayers(c config, arch string) {
	s := &m.KV
	types, _ := c["layer_types"].([]any)
	recurrent, _ := c["attention.recurrent_layers"].([]any)
	kvHeads, _ := c["attention.head_count_kv"].([]any)
	pattern := c["sliding_window_pattern"]
	if pattern == nil {
		pattern = c["attention.sliding_window_pattern"]
	}
	windows, _ := pattern.([]any)
	period := number(pattern)
	useWindow := s.SlidingWindowSize > 0 && c["use_sliding_window"] != false
	if useWindow && len(types) == 0 && len(windows) == 0 && period == 0 {
		switch arch {
		case "gemma2":
			period = 2
		case "gemma3", "gemma3n":
			period = 6
		default:
			if arch != "mistral" {
				m.warn("无法确认滑窗层分布，按完整注意力计算 KV 缓存")
			}
		}
	}
	interval := c.num("full_attention_interval", "attention.full_attention_interval")
	if interval == 0 && (arch == "qwen3next" || arch == "qwen35" || arch == "qwen35moe") {
		interval = 4
	}
	linear := c.num("ssm.state_size", "ssm_state_size", "mamba_d_state", "linear_key_head_dim") > 0 || strings.HasPrefix(arch, "mamba") || strings.HasPrefix(arch, "rwkv") || arch == "hybrid" || arch == "deltanet"
	if len(types) > 0 && len(types) != s.TotalLayers {
		m.unknown("注意力层类型数量与模型层数不符")
	}
	for i := 0; i < s.TotalLayers; i++ {
		var fixed, sliding bool
		switch {
		case i < len(types):
			switch types[i] {
			case "linear_attention", "mamba", "mamba2", "linear", "deltanet", "rwkv":
				fixed = true
			case "sliding_attention", "sliding_window", "swa":
				sliding = true
			case "full_attention", "attention", "global_attention", "full":
			default:
				m.unknown("无法识别部分注意力层类型")
			}
		case i < len(recurrent):
			fixed = number(recurrent[i]) != 0
		case linear && i < len(kvHeads):
			fixed = number(kvHeads[i]) == 0
		case len(windows) > 0:
			sliding = number(windows[i%len(windows)]) != 0
		case useWindow && period > 0:
			sliding = (i+1)%period != 0
		case interval > 0:
			fixed = (i+1)%interval != 0
		case arch == "jamba":
			step, offset := c.num("attn_layer_period"), c.num("attn_layer_offset")
			if step == 0 {
				step = 8
			}
			if c["attn_layer_offset"] == nil {
				offset = 4
			}
			fixed = i%step != offset
		case linear:
			fixed = true
		case useWindow && arch == "mistral":
			sliding = true
		}
		switch {
		case fixed:
			s.LinearAttentionLayers++
		case sliding:
			s.SlidingWindowLayers++
		default:
			s.StandardAttentionLayers++
		}
	}
}

func (c config) linearBytes(arch string, layers int) uint64 {
	hidden := c.num("hidden_size", "embedding_length")
	if strings.HasPrefix(arch, "rwkv") {
		if head := c.num("head_size", "wkv.head_size"); head > 0 {
			return ceilBytes(float64(layers) * 4 * float64(hidden) * float64(head+2))
		}
		return 0
	}
	state := c.num("linear_key_head_dim", "ssm.state_size", "ssm_state_size", "mamba_d_state", "state_size")
	kernel := c.num("linear_conv_kernel_dim", "ssm.conv_kernel", "ssm_conv_kernel", "mamba_d_conv", "conv_kernel")
	groups := c.num("linear_num_key_heads", "ssm.group_count", "n_groups")
	inner := c.num("ssm.inner_size", "ssm_inner_size", "mamba_d_inner")
	if inner == 0 && strings.HasPrefix(arch, "mamba") {
		inner = c.num("intermediate_size")
	}
	if value := c.num("linear_value_head_dim"); value > 0 {
		heads := c.num("linear_num_value_heads")
		if heads == 0 {
			heads = groups
		}
		inner = value * heads
	} else if inner == 0 && c.num("ssm.time_step_rank") > 0 && strings.HasPrefix(arch, "qwen") {
		inner = c.num("ssm.time_step_rank") * state
	} else if inner == 0 {
		expand := c.num("mamba_expand", "expand")
		if expand == 0 {
			expand = 2
		}
		inner = expand * hidden
	}
	if state == 0 || inner == 0 || kernel == 0 {
		return 0
	}
	// 每层保留递归状态和前 kernel-1 个位置的卷积历史，按 FP32 计。
	conv := (float64(inner) + 2*float64(groups)*float64(state)) * float64(kernel-1)
	return ceilBytes(float64(layers) * 4 * (float64(inner)*float64(state) + conv))
}

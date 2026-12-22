package recommend

import (
	"context"
	"regexp"
	"strconv"
	"strings"
	"time"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/modelmeta"
	"local-llm-monitor/internal/platform"
)

func llamaWeights(r *measurement, m modelmeta.ModelMetadata, p params) {
	u := &r.Usage
	layers := max(1, m.LayerCount)
	gpuLayers := p.integer("--n-gpu-layers", layers)
	if gpuLayers < 0 || gpuLayers > layers {
		gpuLayers = layers
	}
	base := m.TotalWeightBytes - m.RoutedExpertBytes - m.CompanionBytes - m.VisionBytes
	cpuDense := base - portion(base, gpuLayers, layers)
	cpuPrefix := max(layers-gpuLayers, p.integer("--n-cpu-moe", 0))
	if p.enabled("--cpu-moe") {
		cpuPrefix = layers
	}
	var cpuExperts uint64
	if len(m.RoutedExpertBytesByLayer) > 0 {
		for i, bytes := range m.RoutedExpertBytesByLayer {
			if i < cpuPrefix {
				cpuExperts += bytes
			}
		}
	} else {
		cpuExperts = portion(m.RoutedExpertBytes, min(layers, cpuPrefix), layers)
	}
	var hasCPUOverride bool
	if overrides, ok := p["--override-tensor"]; ok {
		var added uint64
		added, hasCPUOverride = overrideBytes(r, m, overrides, cpuPrefix)
		cpuExperts += added
	}
	u.RAMWeightsBytes = cpuDense + min(cpuExperts, m.RoutedExpertBytes)
	// 单独把 KV 缓存放入内存不影响权重的定向覆盖；存在任意 CPU 定向规则时不能假定全部权重都在显卡上。
	r.allWeightsOnGPU = !hasCPUOverride && u.RAMWeightsBytes == 0 && gpuLayers >= layers && cpuPrefix == 0
	u.VRAMWeightsBytes -= u.RAMWeightsBytes
	u.VRAMWeightsBytes += uint64(max(0, p.integer("--moe-cache-mib", 0))) * MiB
	if p.enabled("--no-kv-offload") || p.enabled("-nkvo") {
		gpuLayers = 0
	}
	kv := u.VRAMKVBytes
	u.VRAMKVBytes = portion(kv, gpuLayers, layers)
	u.RAMKVBytes = kv - u.VRAMKVBytes
}

const fitName = "llama-fit-params"

type fitTool struct {
	path, digest string
	run          func(context.Context, framework.IsolatedRunOptions, ...string) (framework.IsolatedRunResult, error)
}

func (s Service) fitTool(ctx context.Context, v framework.FrameworkVersion) *fitTool {
	expectedDigest, _ := v.Source[framework.SourceFitParamsSHA256].(string)
	expectedDigest = strings.TrimSpace(expectedDigest)
	if expectedDigest == "" || v.BinaryDigest == "" {
		return nil
	}
	path, err := framework.SiblingToolPath(v, fitName)
	if err != nil {
		return nil
	}
	var dir string
	if s.FrameworksDir != nil {
		dir, err = s.FrameworksDir(ctx)
	} else if s.Store != nil {
		// 与登记时一致，默认路径不可用时仍可读取已保存的框架目录。
		paths, _ := platform.ResolvePaths()
		var info framework.FrameworkDirInfo
		info, err = (&framework.FrameworkDirManager{Store: s.Store, Paths: paths}).Get(ctx)
		dir = info.Dir
	}
	if err != nil {
		return nil
	}
	digest, _, err := framework.ComputeVersionDigest(v, framework.DigestOptions{FrameworksDir: dir})
	if err != nil || digest != v.BinaryDigest {
		return nil
	}
	if sum, err := framework.FileSHA256(path); err != nil || sum != expectedDigest {
		return nil
	}
	run := s.RunTool
	if run == nil {
		run = framework.RunIsolatedTool
	}
	return &fitTool{path, expectedDigest, run}
}

func (tool *fitTool) fit(ctx context.Context, e *engine, t RecommendationTier) (RecommendationTier, bool) {
	if tool == nil || tool.path == "" || e.model.ModelPath == "" || len(t.SelectedGPUIDs) == 0 {
		return t, false
	}
	path, err := framework.SiblingToolPath(e.version, fitName)
	if err != nil || path != tool.path {
		return t, false
	}
	if digest, err := framework.FileSHA256(path); err != nil || digest != tool.digest {
		return t, false
	}
	targets := make([]string, len(t.SelectedGPUIDs))
	for i := range targets {
		margin := ceilDiv(gpu{PerGPUAllocation: t.PerGPU[i]}.margin(), MiB)
		if i == 0 {
			margin += ceilDiv(11*e.model.CompanionNonExpertBytes, 10*MiB)
		}
		targets[i] = strconv.FormatUint(margin, 10)
	}
	p, _, err := e.draft(t.Args)
	if err != nil {
		return t, false
	}
	args := []string{"-m", e.model.ModelPath, "-c", p["--ctx-size"], "-np", p["--parallel"], "--fit-target", strings.Join(targets, ",")}
	for _, f := range []string{"--cache-type-k", "--cache-type-v"} {
		if p.enabled(f) {
			args = append(args, f, p[f])
		}
	}
	opts := framework.IsolatedRunOptions{BinaryPath: tool.path, LibPaths: e.version.LibPaths, Timeout: 15 * time.Second, MaxOutput: 256 << 10}
	for _, pair := range t.Env {
		if pair.Key == visibleDevices {
			opts.ExtraEnv = []string{pair.Key + "=" + pair.Value}
		}
	}
	ctx, cancel := context.WithTimeout(ctx, opts.Timeout)
	defer cancel()
	out, err := tool.run(ctx, opts, args...)
	if err != nil || ctx.Err() != nil {
		tool.path = ""
		return t, false
	}
	if digest, err := framework.FileSHA256(tool.path); err != nil || digest != tool.digest {
		tool.path = ""
		return t, false
	}
	fitted, ok := e.parseFit(out.Stdout, len(targets))
	if !ok || fitted["--ctx-size"] != p["--ctx-size"] {
		return t, false
	}
	delete(p, "--n-cpu-moe")
	delete(p, "--moe-cache-mib")
	for key, value := range fitted {
		p[key] = value
	}
	cards, err := e.visibleCards(p, t.Env)
	if err != nil {
		return t, false
	}
	r := e.measure(cards, p)
	if !r.Fit && t.Fit {
		return t, false
	}
	r.Args = e.args(p)
	r.Source = fitName
	return r.RecommendationTier, true
}

var overridePattern = regexp.MustCompile(`^[a-zA-Z0-9_.*+?^$()|\\\[\]{}:-]+=(CPU|CUDA[0-9]+|CUDA_Host|GPU[0-9]+)$`)

func (e *engine) parseFit(text string, n int) (params, bool) {
	fields := strings.Fields(text)
	if len(fields)%2 != 0 {
		return nil, false
	}
	p := params{}
	for i := 0; i < len(fields); i += 2 {
		flag, value := fields[i], fields[i+1]
		switch flag {
		case "-c", "--ctx-size":
			flag = "--ctx-size"
		case "-ngl", "--n-gpu-layers":
			flag = "--n-gpu-layers"
		case "-ts", "--tensor-split":
			flag = "--tensor-split"
		case "-ot", "--override-tensor":
			flag = "--override-tensor"
		default:
			return nil, false
		}
		if !e.has(flag) || p.enabled(flag) {
			return nil, false
		}
		switch flag {
		case "--ctx-size", "--n-gpu-layers":
			x, err := strconv.ParseInt(value, 10, 32)
			if err != nil || x < -1 || flag == "--ctx-size" && x < 1 {
				return nil, false
			}
		case "--tensor-split":
			if _, ok := splitShares(value, n); !ok {
				return nil, false
			}
		case "--override-tensor":
			if len(value) > 1 && value[0] == '"' && value[len(value)-1] == '"' {
				value = value[1 : len(value)-1]
			}
			for item := range strings.SplitSeq(value, ",") {
				pattern, _, _ := strings.Cut(item, "=")
				if !overridePattern.MatchString(item) || strings.HasPrefix(pattern, "-") {
					return nil, false
				}
				if _, err := regexp.Compile(pattern); err != nil {
					return nil, false
				}
			}
		}
		p[flag] = value
	}
	return p, p.enabled("--ctx-size") && p.enabled("--n-gpu-layers")
}

// 没有完整张量明细时，只认覆盖整层的通配规则，不推断 gate 与 up 是否融合。
var wholeExpertLayer = regexp.MustCompile(`^(?:\^?blk\\?\.(0|[1-9][0-9]*)\\?\.)?ffn_\.\*(?:_\??)?exps$`)

func matchesNonExpertTensor(re *regexp.Regexp, m modelmeta.ModelMetadata) bool {
	if m.NonExpertBytes > 0 {
		for _, name := range []string{"token_embd.weight", "output.weight", "output_norm.weight"} {
			if re.MatchString(name) {
				return true
			}
		}
		layers := max(1, m.LayerCount)
		for i := range layers {
			p := "blk." + strconv.Itoa(i) + "."
			for _, suffix := range []string{"attn_q.weight", "attn_k.weight", "attn_v.weight", "attn_output.weight", "attn_norm.weight", "ffn_norm.weight", "ffn_gate.weight", "ffn_up.weight", "ffn_down.weight", "ffn_gate_inp.weight", "ffn_gate_shexp.weight"} {
				if re.MatchString(p + suffix) {
					return true
				}
			}
		}
	}
	if m.VisionBytes > 0 || m.CompanionNonExpertBytes > 0 {
		for _, name := range []string{"v.blk.0.attn_q.weight", "mm.0.weight"} {
			if re.MatchString(name) {
				return true
			}
		}
	}
	return false
}

func overrideBytes(r *measurement, m modelmeta.ModelMetadata, overrides string, prefix int) (uint64, bool) {
	detailed := len(m.RoutedExpertTensorsByLayer) > 0 && !m.RoutedExpertTensorsTruncated
	var total uint64
	seen := map[string]bool{}
	partial := false
	hasCPUOverride := false
	for item := range strings.SplitSeq(overrides, ",") {
		pattern, buffer, ok := strings.Cut(item, "=")
		re, err := regexp.Compile(pattern)
		if !ok || strings.TrimSpace(pattern) == "" || buffer == "" || err != nil {
			r.rejectIncomplete("无法解析 --override-tensor 的张量覆盖规则，请人工核对。")
			return 0, true
		}
		if buffer != "CPU" && buffer != "CUDA_Host" {
			continue
		}
		hasCPUOverride = true
		if matchesNonExpertTensor(re, m) {
			r.rejectIncomplete("部分 --override-tensor 规则涉及非路由专家权重，当前估算无法精确拆分其内存与显存占用，请人工核对。")
		}
		matched := false
		count := func(key string, bytes uint64) {
			matched = true
			if !seen[key] {
				seen[key] = true
				total += bytes
			}
		}
		if detailed {
			for i := prefix; i < len(m.RoutedExpertTensorsByLayer); i++ {
				for _, tensor := range m.RoutedExpertTensorsByLayer[i] {
					if re.MatchString(tensor.Name) {
						count(tensor.Name, tensor.Bytes)
					}
				}
			}
		} else if match := wholeExpertLayer.FindStringSubmatch(pattern); match != nil {
			for i := prefix; i < len(m.RoutedExpertBytesByLayer); i++ {
				layer := strconv.Itoa(i)
				size := m.RoutedExpertBytesByLayer[i]
				if size == 0 || match[1] != "" && match[1] != layer {
					continue
				}
				if i < len(m.RoutedExpertWholeExpsByLayer) && m.RoutedExpertWholeExpsByLayer[i] {
					count(layer, size)
				} else {
					partial = true
				}
			}
		}
		partial = partial || !matched
	}
	if partial {
		r.BudgetIncomplete = true
		if r.Confidence == modelmeta.ConfidenceHigh {
			r.Confidence = modelmeta.ConfidenceMedium
		}
		r.Warnings = append(r.Warnings, "部分权重的张量覆盖规则未能确认匹配的路由专家，未扣减对应显存，请用实测复核。")
	}
	return total, hasCPUOverride
}

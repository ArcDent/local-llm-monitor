package recommend

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/modelmeta"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/unitgen"
)

func toolFiles(t *testing.T, in *RecommendInput) string {
	t.Helper()
	dir := t.TempDir()
	in.Version.BinaryPath = filepath.Join(dir, "llama-server")
	tool := filepath.Join(dir, fitName)
	for _, path := range []string{in.Version.BinaryPath, tool} {
		if err := os.WriteFile(path, []byte("#!/bin/sh\nexit 1\n"), 0700); err != nil {
			t.Fatal(err)
		}
	}
	registerFitTool(t, in, tool, "")
	return tool
}

func registerFitTool(t *testing.T, in *RecommendInput, tool, dir string) {
	t.Helper()
	sum, err := framework.FileSHA256(tool)
	if err != nil {
		t.Fatal(err)
	}
	in.Version.Source = map[string]any{framework.SourceFitParamsSHA256: sum}
	in.Version.BinaryDigest, in.Version.DigestVersion, err = framework.ComputeVersionDigest(in.Version, framework.DigestOptions{FrameworksDir: dir})
	if err != nil {
		t.Fatal(err)
	}
}

func llamaMoEWithTensors(in *RecommendInput) {
	moe(in)
	for i, size := range in.Model.RoutedExpertBytesByLayer {
		in.Model.RoutedExpertTensorsByLayer = append(in.Model.RoutedExpertTensorsByLayer, []modelmeta.TensorEntry{
			{Name: fmt.Sprintf("blk.%d.ffn_gate_exps.weight", i), Bytes: size / 8},
			{Name: fmt.Sprintf("blk.%d.ffn_up_exps.weight", i), Bytes: size * 3 / 8},
			{Name: fmt.Sprintf("blk.%d.ffn_down_exps.weight", i), Bytes: size / 2},
		})
	}
}

func TestLlamaFitIsolationAndVerification(t *testing.T) {
	in := fixture(t, llama, 15*GiB, 14*GiB)
	llamaMoEWithTensors(&in)
	in.Model.CompanionBytes = 100*MiB + 1
	in.Model.CompanionNonExpertBytes = in.Model.CompanionBytes
	tool := toolFiles(t, &in)
	const ot = `blk\.0\.ffn_(up|down|gate_up|gate)_(ch|)exps=CPU`
	calls := 0
	s := Service{RunTool: func(ctx context.Context, opts framework.IsolatedRunOptions, args ...string) (framework.IsolatedRunResult, error) {
		calls++
		if calls == 1 {
			if _, ok := ctx.Deadline(); !ok || opts.Timeout != 15*time.Second || filepath.Base(opts.BinaryPath) != fitName || !slices.Equal(opts.ExtraEnv, []string{"CUDA_VISIBLE_DEVICES=GPU-0,GPU-1"}) {
				t.Fatalf("隔离参数: %+v", opts)
			}
			if !slices.Equal(args, []string{"-m", in.Model.ModelPath, "-c", "8192", "-np", "1", "--fit-target", "1340,1229"}) {
				t.Fatalf("拟合参数: %v", args)
			}
		}
		return framework.IsolatedRunResult{Stdout: fmt.Sprintf(`-c %s -ngl 33 -ts 1,1 -ot "%s"`, args[3], ot), Stderr: "--host abc"}, nil
	}}
	tier := recommend(t, s, in).Tiers[0]
	p := flags(tier)
	if calls != 3 || !tier.Fit || tier.Source != fitName || p["--ctx-size"] != "8192" || p["--n-gpu-layers"] != "33" || p["--tensor-split"] != "1,1" || p["--override-tensor"] != ot || p["--fit"] != "off" || p.enabled("--host") || tier.Usage.RAMWeightsBytes != GiB {
		t.Fatalf("拟合结果: %+v", tier)
	}
	calls = 0
	if err := os.WriteFile(in.Version.BinaryPath, []byte("changed"), 0700); err != nil {
		t.Fatal(err)
	}
	if tier = recommend(t, s, in).Tiers[0]; calls != 0 || tier.Source != "estimator" {
		t.Fatalf("登记摘要不符仍运行: %+v", tier)
	}
	registerFitTool(t, &in, tool, "")
	s.RunTool = func(ctx context.Context, opts framework.IsolatedRunOptions, args ...string) (framework.IsolatedRunResult, error) {
		calls++
		if err := os.WriteFile(tool, []byte("changed"), 0700); err != nil {
			t.Fatal(err)
		}
		return framework.IsolatedRunResult{Stdout: "-c 8192 -ngl 33"}, nil
	}
	if tier = recommend(t, s, in).Tiers[0]; calls != 1 || tier.Source != "estimator" || !hasText(tier.Warnings, "张量估算") {
		t.Fatalf("工具在运行中改变: %+v", tier)
	}
}

func TestFitWhitelistAndRealRunner(t *testing.T) {
	in := fixture(t, llama, 24*GiB)
	tool := toolFiles(t, &in)
	e, err := (Service{}).prepare(t.Context(), in)
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"-c 16 -ngl 1 --model X", "-c 16 -ngl 1 --host 1", "-c 16 -ngl 1 -ts NaN", "-c 16 -ngl 1 -ot 'x=CPU;'", "-c 0 -ngl 2", "-c 8 -ngl -2", "-c 8 -ngl 2 -c 4", "-c 8 -ngl 2 -ot x=bad", "-c 8 -ngl 2 -ts 1,2"} {
		if _, ok := e.parseFit(bad, 1); ok {
			t.Error(bad)
		}
	}
	delete(in.Version.Capabilities, "--override-tensor")
	if _, ok := e.parseFit("-c 8 -ngl 2 -ot x=CPU", 1); ok {
		t.Fatal("工具输出绕过版本能力")
	}
	in.Version.Capabilities["--tensor-split"] = framework.ParamDef{Protected: true}
	if _, ok := e.parseFit("-c 8 -ngl 2 -ts 1", 1); ok {
		t.Fatal("工具输出绕过专用表单限制")
	}
	t.Setenv("LLAMA_ARG_FIT", "on")
	if err := os.WriteFile(tool, []byte(`#!/bin/sh
[ -z "$LLAMA_ARG_FIT" ] && [ "$HOME" = "$PWD" ] && [ "$TMPDIR" = "$PWD" ] || exit 2
printf '%s' "--ctx-size $4 --n-gpu-layers 33"
`), 0700); err != nil {
		t.Fatal(err)
	}
	registerFitTool(t, &in, tool, "")
	for _, tier := range recommend(t, Service{}, in).Tiers {
		if tier.Source != fitName || flags(tier)["--fit"] != "off" {
			t.Fatal(tier)
		}
	}
}

func TestLlamaFallbackExpertPrefixAndDenseLayers(t *testing.T) {
	in := fixture(t, llama, 16*GiB)
	moe(&in)
	toolFiles(t, &in)
	for _, failure := range []error{context.DeadlineExceeded, errors.New("exit 1")} {
		s := Service{RunTool: func(context.Context, framework.IsolatedRunOptions, ...string) (framework.IsolatedRunResult, error) {
			return framework.IsolatedRunResult{}, failure
		}}
		tier := recommend(t, s, in).Tiers[0]
		p := flags(tier)
		// 16 GiB 减去 1.2 GiB 余量、512 MiB 固定开销、1 GiB KV 和 11 GiB 剩余权重。
		if tier.Source != "estimator" || !tier.Fit || p["--fit"] != "off" || p["--n-cpu-moe"] != "3" || p["--moe-cache-mib"] != "2355" || tier.Usage.RAMWeightsBytes != 9*GiB || !hasText(tier.Warnings, "张量估算") {
			t.Fatalf("Go 回退: %+v", tier)
		}
		if got := estimate(t, s, in, tier.Args, tier.Env); got.Usage != tier.Usage {
			t.Fatal(got)
		}
	}
	delete(in.Version.Capabilities, "--moe-cache-mib")
	tier := recommend(t, Service{}, in).Tiers[0]
	if flags(tier).enabled("--moe-cache-mib") || tier.Usage.VRAMWeightsBytes != 11*GiB {
		t.Fatal(tier)
	}
	delete(in.Version.Capabilities, "--n-cpu-moe")
	tier = recommend(t, Service{}, in).Tiers[0]
	if tier.Fit || tier.Usage.VRAMWeightsBytes != 20*GiB || tier.Usage.RAMWeightsBytes != 0 {
		t.Fatal(tier)
	}
	in = fixture(t, llama, 10*GiB)
	in.Model.NonExpertBytes = 15 * GiB
	tier = recommend(t, Service{}, in).Tiers[0]
	n := flags(tier).integer("--n-gpu-layers", -1)
	if !tier.Fit || n != 16 || tier.Usage.RAMKVBytes != 512*MiB {
		t.Fatal(tier)
	}
	if estimate(t, Service{}, in, []instance.ArgEntry{{Flag: "-ngl", Value: strconv.Itoa(n + 1)}, {Flag: "-c", Value: "8192"}, {Flag: "-np", Value: "1"}}, nil).Fit {
		t.Fatal("并非能放下的最大层数")
	}
}

func TestLlamaMissingKVCapability(t *testing.T) {
	in := fixture(t, llama, 12*GiB)
	moe(&in)
	in.Model.MaxContextLength = 131072
	long := recommend(t, Service{}, in).Tiers[1]
	if !long.Fit || long.KVDType != "q8_0" || !strings.Contains(flags(long)["--cache-type-k"], "q8") {
		t.Fatal(long)
	}
	delete(in.Version.Capabilities, "--cache-type-k")
	fallback := recommend(t, Service{}, in).Tiers[1]
	if fallback.KVDType != "f16" || !fallback.Fit || fallback.ContextLength >= long.ContextLength || fallback.Usage.VRAMKVBytes != in.Model.KV.EstimateBytes(fallback.ContextLength, 1, 16, 16) {
		t.Fatal(fallback)
	}
}

func TestFitToolRegistrationAndManagedLibraries(t *testing.T) {
	in := fixture(t, llama, 24*GiB)
	tool := toolFiles(t, &in)
	managed := t.TempDir()
	if err := os.WriteFile(filepath.Join(managed, "libtest.so"), []byte("library"), 0600); err != nil {
		t.Fatal(err)
	}
	in.Version.LibPaths = []string{managed}
	registerFitTool(t, &in, tool, managed)
	sum := in.Version.Source[framework.SourceFitParamsSHA256]
	calls := 0
	s := Service{FrameworksDir: func(context.Context) (string, error) { return managed, nil }, RunTool: func(_ context.Context, _ framework.IsolatedRunOptions, args ...string) (framework.IsolatedRunResult, error) {
		calls++
		return framework.IsolatedRunResult{Stdout: "-c " + args[3] + " -ngl 33"}, nil
	}}
	for _, invalid := range []any{nil, " ", strings.Repeat("a", 64)} {
		in.Version.Source[framework.SourceFitParamsSHA256] = invalid
		if tier := recommend(t, s, in).Tiers[0]; calls != 0 || tier.Source != "estimator" || !hasText(tier.Warnings, "登记摘要") {
			t.Fatal(invalid, tier)
		}
	}
	in.Version.Source[framework.SourceFitParamsSHA256] = sum
	if tier := recommend(t, s, in).Tiers[0]; calls != 3 || tier.Source != fitName {
		t.Fatal(tier)
	}
	s.FrameworksDir = func(context.Context) (string, error) { return "", errors.New("unavailable") }
	if tier := recommend(t, s, in).Tiers[0]; calls != 3 || tier.Source != "estimator" {
		t.Fatal(tier)
	}
	st, err := store.Open(filepath.Join(t.TempDir(), "db", "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	if err := st.SetSetting(t.Context(), "framework_dir", managed); err != nil {
		t.Fatal(err)
	}
	t.Setenv("XDG_RUNTIME_DIR", "")
	s.FrameworksDir, s.Store = nil, st
	if s.fitTool(t.Context(), in.Version) == nil {
		t.Fatal("未读取保存的框架目录")
	}
	if err := os.WriteFile(tool, []byte("changed"), 0700); err != nil {
		t.Fatal(err)
	}
	if s.fitTool(t.Context(), in.Version) != nil {
		t.Fatal("登记后被替换的工具不应执行")
	}
}

func TestLlamaDeviceSplitAndProjection(t *testing.T) {
	in := fixture(t, llama, 5*GiB, 20*GiB)
	in.Model.CompanionBytes, in.Model.CompanionNonExpertBytes = GiB, GiB
	base := []instance.ArgEntry{{Flag: "-c", Value: "8192"}, {Flag: "-np", Value: "1"}, {Flag: "-ngl", Value: "33"}}
	custom := func(env []unitgen.EnvPair, flags ...string) EstimateResponse {
		args := slices.Clone(base)
		for i := 0; i < len(flags); i += 2 {
			args = append(args, instance.ArgEntry{Flag: flags[i], Value: flags[i+1]})
		}
		return estimate(t, Service{}, in, args, env)
	}
	layer := custom(nil, "-dev", "CUDA0,CUDA1", "-mg", "1", "-sm", "layer")
	if !layer.Fit || layer.PerGPU[1].NeededVRAMBytes-layer.PerGPU[0].NeededVRAMBytes != GiB+256*MiB {
		t.Fatal(layer)
	}
	if r := custom(nil, "--split-mode", "none", "--main-gpu", "0"); r.Fit || r.BudgetIncomplete || r.PerGPU[0].DeficitBytes == 0 || r.PerGPU[1].NeededVRAMBytes != 0 {
		t.Fatal(r)
	}
	reversed := []unitgen.EnvPair{{Key: visibleDevices, Value: "GPU-1,GPU-0"}}
	for _, r := range []EstimateResponse{custom(nil, "-dev", "1"), custom(reversed, "--device", "CUDA0"), custom(nil, "--device", "GPU-1"), custom(nil, "-sm", "none", "-mg", "1", "-ts", "1,1")} {
		if !r.Fit || r.PerGPU[0].Index != 1 || r.PerGPU[0].NeededVRAMBytes != r.Usage.VRAMTotalBytes || r.PerGPU[1].NeededVRAMBytes != 0 || r.Usage.VRAMKVBytes != GiB {
			t.Fatal(r)
		}
	}
	for _, args := range [][]string{{"-mg", "2"}, {"-mg", "-1"}, {"-dev", "CUDA2"}, {"-dev", "none"}, {"-dev", "CUDA0,none"}, {"--device", "CUDA0,CUDA0"}, {"-sm", "row"}, {"-sm", "unknown"}} {
		if r := custom(nil, args...); r.Fit || !r.BudgetIncomplete || r.Confidence != modelmeta.ConfidenceLow || len(r.Warnings) == 0 {
			t.Fatal(args, r)
		}
	}
	for i := range in.Live.Cards {
		in.Live.Cards[i].StableID, in.Host.GPUs[i].StableID = "", ""
	}
	if r := custom([]unitgen.EnvPair{{Key: visibleDevices, Value: "1,0"}}, "-dev", "0"); !r.Fit || r.PerGPU[0].Index != 1 {
		t.Fatal(r)
	}
}

func TestLlamaProjectionDevice(t *testing.T) {
	in := fixture(t, llama, 20*GiB, 2*GiB)
	in.Model.CompanionNonExpertBytes = GiB
	base := []instance.ArgEntry{{Flag: "-c", Value: "8192"}, {Flag: "-np", Value: "1"}, {Flag: "--device", Value: "CUDA0"}}
	if r := estimate(t, Service{}, in, base, nil); !r.Fit || r.PerGPU[1].NeededVRAMBytes != 0 {
		t.Fatal(r)
	}
	args := append(base, instance.ArgEntry{Flag: "--mmproj-device", Value: "CUDA1"})
	r := estimate(t, Service{}, in, args, nil)
	margin := ceilDiv(24*GiB, 20)
	if r.Fit || !slices.Equal(r.SelectedGPUIDs, []string{"GPU-0", "GPU-1"}) || r.PerGPU[1].DeficitBytes == 0 ||
		r.PerGPU[0].NeededVRAMBytes != 5*GiB+512*MiB+margin || r.PerGPU[1].NeededVRAMBytes != GiB+256*MiB+512*MiB+margin {
		t.Fatal(r)
	}
	for _, device := range []string{"none", "CPU", "CUDA2", "CUDA0,CUDA1", "A"} {
		args := append(base, instance.ArgEntry{Flag: "-mmdev", Value: device})
		if r := estimate(t, Service{}, in, args, nil); r.Fit || !r.BudgetIncomplete || r.Confidence != modelmeta.ConfidenceLow || !hasText(r.Warnings, "视觉投影设备") {
			t.Fatal(device, r)
		}
	}
	in.Live.Cards[1].FreeVRAMBytes = 5 * GiB
	reversed := []unitgen.EnvPair{{Key: visibleDevices, Value: "1,0"}}
	args = append(base[:2], instance.ArgEntry{Flag: "-mmdev", Value: "CUDA1"})
	r = estimate(t, Service{}, in, args, reversed)
	if !r.Fit || !slices.Equal(r.SelectedGPUIDs, []string{"GPU-1", "GPU-0"}) || r.PerGPU[1].NeededVRAMBytes-r.PerGPU[0].NeededVRAMBytes != GiB+256*MiB {
		t.Fatal(r)
	}
}

func TestLlamaDraftModelRejectsFit(t *testing.T) {
	in := fixture(t, llama, 48*GiB)
	base := recommend(t, Service{}, in).Tiers[0].Args
	for _, arg := range []instance.ArgEntry{
		{Flag: "--spec-draft-model", Value: "/models/draft.gguf"}, {Flag: "-md", Value: "/models/draft.gguf"},
		{Flag: "--model-draft", Value: "/models/draft.gguf"}, {Flag: "--hf-repo-draft", Value: "user/draft"},
	} {
		args := append(base, arg)
		r := estimate(t, Service{}, in, args, nil)
		if r.Fit || !r.BudgetIncomplete || r.Confidence != modelmeta.ConfidenceLow || !hasText(r.Warnings, "当前估算未计入推测解码草稿模型的显存与内存占用，请人工核对。") {
			t.Fatal(arg, r)
		}
	}
}

func TestLlamaUnbudgetedAdaptersRejectFit(t *testing.T) {
	in := fixture(t, llama, 24*GiB)
	base := recommend(t, Service{}, in).Tiers[0].Args
	for _, arg := range []instance.ArgEntry{
		{Flag: "--lora", Value: "adapter.gguf"}, {Flag: "--lora-scaled", Value: "adapter.gguf:0.5"},
		{Flag: "--control-vector", Value: "control.gguf"}, {Flag: "--control-vector-scaled", Value: "control.gguf:0.5"},
	} {
		r := estimate(t, Service{}, in, append(base, arg), nil)
		if r.Fit || !r.BudgetIncomplete || r.Confidence != modelmeta.ConfidenceLow || !hasText(r.Warnings, "当前估算未计入 LoRA 适配器或控制向量的额外显存与内存占用，请人工核对。") {
			t.Error(arg.Flag, r)
		}
	}
}

func TestLlamaOverrideTensorDevice(t *testing.T) {
	in := fixture(t, llama, 24*GiB, 24*GiB)
	base := []instance.ArgEntry{{Flag: "-c", Value: "8192"}, {Flag: "-np", Value: "1"}}
	for _, rule := range []string{"ffn_.*=CUDA0", "ffn_.*=GPU0", "ffn_.*=ROCm0"} {
		args := append(base, instance.ArgEntry{Flag: "--override-tensor", Value: rule})
		r := estimate(t, Service{}, in, args, nil)
		if r.Fit || !r.BudgetIncomplete || r.Confidence != modelmeta.ConfidenceLow || !hasText(r.Warnings, "当前估算无法精确计算 --override-tensor 定向到具体显卡后的逐卡显存分布，请人工核对。") {
			t.Error(rule, r)
		}
	}
	base = append(base, instance.ArgEntry{Flag: "--device", Value: "CUDA1"})
	if r := estimate(t, Service{}, in, append(base, instance.ArgEntry{Flag: "-ot", Value: "x=CUDA1"}), nil); !r.Fit || r.BudgetIncomplete || r.Confidence != modelmeta.ConfidenceHigh {
		t.Fatal(r)
	}
	for _, rule := range []string{"x=CUDA1,y=CUDA0", "x=unknown", "x", "", "=CPU", "[=CUDA1"} {
		args := append(base, instance.ArgEntry{Flag: "-ot", Value: rule})
		r := estimate(t, Service{}, in, args, nil)
		if r.Fit || !r.BudgetIncomplete || r.Confidence != modelmeta.ConfidenceLow || !hasText(r.Warnings, "--override-tensor") {
			t.Error(rule, r)
		}
	}
}

func TestLlamaGPUOverrideWithCPUWeights(t *testing.T) {
	in := fixture(t, llama, 32*GiB)
	llamaMoEWithTensors(&in)
	base := []instance.ArgEntry{{Flag: "-c", Value: "8192"}, {Flag: "-np", Value: "1"}, {Flag: "-ot", Value: `blk\..*=CUDA0`}}
	for _, offload := range []instance.ArgEntry{
		{Flag: "--n-gpu-layers", Value: "16"}, {Flag: "--cpu-moe"}, {Flag: "--n-cpu-moe", Value: "1"},
		{Flag: "--override-tensor", Value: `blk\.0\.ffn_down_exps=CPU`},
	} {
		r := estimate(t, Service{}, in, append(base, offload), nil)
		if r.Fit || !r.BudgetIncomplete || r.Confidence != modelmeta.ConfidenceLow || !hasText(r.Warnings, "--override-tensor") {
			t.Error(offload, r)
		}
	}
	dense := fixture(t, llama, 32*GiB)
	r := estimate(t, Service{}, dense, []instance.ArgEntry{
		{Flag: "-c", Value: "8192"}, {Flag: "-np", Value: "1"},
		{Flag: "--override-tensor", Value: `blk\.0\..*=CPU,blk\.1\..*=CUDA0`},
	}, nil)
	if r.Fit || !r.BudgetIncomplete || r.Confidence != modelmeta.ConfidenceLow || !hasText(r.Warnings, "--override-tensor") {
		t.Fatal("非 MoE 模型混合 CPU 与显卡定向规则不应判为可放下", r)
	}
	if r := estimate(t, Service{}, in, []instance.ArgEntry{
		{Flag: "-c", Value: "8192"}, {Flag: "-np", Value: "1"},
		{Flag: "--override-tensor", Value: `.*=CPU`},
	}, nil); r.Fit || !r.BudgetIncomplete || r.Confidence != modelmeta.ConfidenceLow || !hasText(r.Warnings, "非路由专家权重") {
		t.Fatal("同时匹配非路由专家权重的 CPU 覆盖规则不应判为可放下或完整预算", r)
	}
}

func TestLlamaOverridesUseActualExpertTensors(t *testing.T) {
	in := fixture(t, llama, 32*GiB)
	llamaMoEWithTensors(&in)
	args := recommend(t, Service{}, in).Tiers[0].Args
	args = append(args, instance.ArgEntry{Flag: "-ot", Value: `blk\.0\.ffn_gate_up_exps=CPU,blk\.0\.ffn_down_exps=CUDA_Host`})
	r := estimate(t, Service{}, in, args, nil)
	if r.Usage.RAMWeightsBytes != 512*MiB || r.Usage.VRAMWeightsBytes != 20*GiB-512*MiB || r.Confidence != modelmeta.ConfidenceMedium || !hasText(r.Warnings, "未扣减") {
		t.Fatal(r)
	}
	in.Model.RoutedExpertTensorsTruncated = true
	if r := estimate(t, Service{}, in, args, nil); r.Usage.RAMWeightsBytes != 0 || r.Confidence != modelmeta.ConfidenceMedium {
		t.Fatal(r)
	}
	in.Model.RoutedExpertTensorsTruncated = false
	args[len(args)-1].Value = `ffn_down_exps=CPU,blk\.1\.ffn_down_exps=CUDA_Host`
	args = append(args, instance.ArgEntry{Flag: "--n-cpu-moe", Value: "1"})
	r = estimate(t, Service{}, in, args, nil)
	if r.Usage.RAMWeightsBytes != GiB+15*GiB/2 || r.Confidence != modelmeta.ConfidenceHigh {
		t.Fatal(r)
	}
}

func TestLlamaWholeExpertOverrides(t *testing.T) {
	in := fixture(t, llama, 32*GiB)
	moe(&in)
	in.Model.RoutedExpertTensorsTruncated = true
	in.Model.RoutedExpertWholeExpsByLayer = []bool{true, false}
	base := recommend(t, Service{}, in).Tiers[0].Args
	for _, tc := range []struct {
		rules    []string
		complete bool
	}{
		{[]string{`blk\.0\.ffn_down_exps\.weight=CPU`}, false},
		{[]string{`blk\.0\.ffn_.*exps\.bias=CPU`}, false},
		{[]string{`blk\.0\.ffn_.*exps=CPU`}, true},
		{[]string{`blk\.1\.ffn_.*exps=CPU`}, false},
		{[]string{`blk\.2\.ffn_.*exps=CPU`}, false},
		{[]string{`blk\.0\.ffn_.*_?exps=CPU`, `blk\.0\.ffn_.*exps=CUDA_Host`}, true},
		{[]string{`blk\.0\.ffn_(gate|up|down).*exps=CPU`}, false},
		{[]string{`blk\.0\.ffn_gate_exps=CPU`, `blk\.0\.ffn_up_exps=CPU`, `blk\.0\.ffn_down_exps=CPU`}, false},
		{[]string{`blk\.0\.ffn_gate_up_exps=CPU,blk\.0\.ffn_down_exps=CUDA_Host`}, false},
	} {
		args := slices.Clone(base)
		for _, rule := range tc.rules {
			args = append(args, instance.ArgEntry{Flag: "-ot", Value: rule})
		}
		r := estimate(t, Service{}, in, args, nil)
		if r.BudgetIncomplete == tc.complete {
			t.Fatal(tc, r)
		}
		if tc.complete {
			if r.Usage.RAMWeightsBytes != GiB || r.Usage.VRAMWeightsBytes != 19*GiB || r.Confidence != modelmeta.ConfidenceHigh {
				t.Fatal(tc, r)
			}
		} else if r.Usage.RAMWeightsBytes != 0 || r.Usage.VRAMWeightsBytes != 20*GiB || r.Confidence != modelmeta.ConfidenceMedium || !hasText(r.Warnings, "部分权重") {
			t.Fatal(tc, r)
		}
	}
	r := estimate(t, Service{}, in, append(base, instance.ArgEntry{Flag: "-ot", Value: `ffn_.*exps=CPU`}), nil)
	if !r.BudgetIncomplete || r.Usage.RAMWeightsBytes != GiB || r.Usage.VRAMWeightsBytes != 19*GiB || r.Confidence != modelmeta.ConfidenceMedium || !hasText(r.Warnings, "未扣减") {
		t.Fatal(r)
	}
}

func TestLlamaKVAlignmentAndFullSWA(t *testing.T) {
	in := fixture(t, llama, 24*GiB)
	in.Model.KV.Kind = modelmeta.AttentionSWA
	in.Model.KV.StandardAttentionLayers, in.Model.KV.SlidingWindowLayers, in.Model.KV.SlidingWindowSize = 16, 16, 512
	args := []instance.ArgEntry{{Flag: "-c", Value: "8193"}, {Flag: "-np", Value: "2"}}
	for _, full := range []bool{false, true} {
		if full {
			args = append(args, instance.ArgEntry{Flag: "--swa-full"})
		}
		r := estimate(t, Service{}, in, args, nil)
		if !r.Fit || r.Usage.VRAMKVBytes != in.Model.EstimateKVBytesWithSWA(4352, 2, 16, 16, full) {
			t.Fatal(full, r)
		}
	}
	in = fixture(t, llama, 21*GiB+512*MiB+ceilDiv(24*GiB, 20)+MiB)
	moe(&in)
	delete(in.Version.Capabilities, "--n-cpu-moe")
	delete(in.Version.Capabilities, "--cache-type-v")
	long := recommend(t, Service{}, in).Tiers[1]
	if !long.Fit || long.ContextLength != 8192 || long.Usage.VRAMKVBytes != GiB {
		t.Fatal(long)
	}
}

func TestLlamaFitMustSupportOff(t *testing.T) {
	in := fixture(t, llama, 24*GiB)
	cap := in.Version.Capabilities["--fit"]
	for _, values := range [][]string{{"on"}, {}} {
		cap.EnumValues = values
		in.Version.Capabilities["--fit"] = cap
		for _, tier := range recommend(t, Service{}, in).Tiers {
			if tier.Available || tier.Fit || !strings.Contains(tier.UnavailableReason, "不支持 --fit off") || estimate(t, Service{}, in, tier.Args, nil).Fit {
				t.Fatal(tier)
			}
		}
	}
	cap.EnumValues = nil
	in.Version.Capabilities["--fit"] = cap
	if tier := recommend(t, Service{}, in).Tiers[0]; !tier.Fit || flags(tier)["--fit"] != "off" {
		t.Fatal(tier)
	}
	delete(in.Version.Capabilities, "--fit")
	if tier := recommend(t, Service{}, in).Tiers[0]; !tier.Available || !tier.Fit || flags(tier).enabled("--fit") {
		t.Fatal(tier)
	}
}

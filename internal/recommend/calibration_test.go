package recommend

import (
	"path/filepath"
	"slices"
	"testing"

	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/store"
	"local-llm-monitor/internal/unitgen"
)

func TestIdleWindowAndCalibration(t *testing.T) {
	var window IdleWindow
	for i := range 4 {
		if _, _, ok := window.Observe("a", true, int64(i), 1); ok {
			t.Fatal("不足五次")
		}
	}
	window.Observe("a", false, 0, 0)
	window.Observe("a", true, 10, 10)
	for i, v := range []int64{3, 9, 4, 5, 1} {
		vram, ram, ok := window.Observe("b", true, v, 10-v)
		if ok != (i == 4) || ok && (vram != 4 || ram != 6) {
			t.Fatal(i, vram, ram, ok)
		}
	}
	st, err := store.Open(filepath.Join(t.TempDir(), "db", "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := st.Close(); err != nil {
			t.Error(err)
		}
	})
	in := fixture(t, sglang, 22*GiB, 18*GiB)
	in.Version.BinaryDigest = "digest"
	in.Host.GPUs[1].Name = "B"
	key := HardwareKey(in.Host)
	slices.Reverse(in.Host.GPUs)
	if key != HardwareKey(in.Host) {
		t.Fatal("显卡顺序影响校准键")
	}
	base := recommend(t, Service{}, in).Tiers[0]
	q := CalibrationQuery{HardwareKey: key, Framework: sglang, FrameworkDigest: in.Version.BinaryDigest, ModelFingerprint: in.Model.Fingerprint, VRAMOverheadBytes: 5 * GiB, RAMOverheadBytes: GiB}
	q.QuantKey, q.ParamsKey = in.Model.Quantization, CalibrationParamsKey(sglang, base.Args, base.Env)
	write := func(instance, id string, dv, dr int64) {
		t.Helper()
		r := store.CalibrationRecord{HardwareKey: key, Framework: sglang, FrameworkDigest: q.FrameworkDigest, ModelFingerprint: q.ModelFingerprint, QuantKey: in.Model.Quantization, ParamsKey: ParamsKey(base.Args, base.Env), InstanceID: instance, InvocationID: id,
			PredictedVRAMBytes: 10 * GiB, MeasuredVRAMBytes: 10*GiB + dv, PredictedRAMBytes: GiB, MeasuredRAMBytes: GiB + dr}
		if err := RecordCalibration(t.Context(), st, r); err != nil {
			t.Fatal(err)
		}
	}
	write("i", "one", GiB, -512*MiB)
	write("i", "one", 0, 0)
	write("ii", "one", 0, 0)
	write("i", "two", 10*MiB, -10*MiB)
	otherArgs := append(slices.Clone(base.Args), instance.ArgEntry{Flag: "--disable-cuda-graph"})
	for _, other := range []struct{ id, quant, key string }{
		{"quant", "FP8", q.ParamsKey},
		{"graph", q.QuantKey, CalibrationParamsKey(sglang, otherArgs, base.Env)},
	} {
		err := RecordCalibration(t.Context(), st, store.CalibrationRecord{HardwareKey: key, Framework: sglang, FrameworkDigest: q.FrameworkDigest, ModelFingerprint: q.ModelFingerprint, QuantKey: other.quant, ParamsKey: other.key, InstanceID: "other", InvocationID: other.id, VRAMDeltaBytes: -GiB})
		if err != nil {
			t.Fatal(err)
		}
	}
	v, r, n, applied, err := LookupCalibration(t.Context(), st, q)
	if err != nil || v != 0 || r != 0 || n != 2 || applied {
		t.Fatal(v, r, n, applied, err)
	}
	if tier := recommend(t, Service{Store: st}, in).Tiers[0]; tier.CalibrationApplied || tier.CalibrationSamples != 2 || tier.Usage != base.Usage {
		t.Fatal(tier)
	}
	write("i", "three", 2*GiB, -256*MiB)
	v, r, n, applied, err = LookupCalibration(t.Context(), st, q)
	if err != nil || !applied || n != 3 || v != 768*MiB || r != -(GiB*15/100) {
		t.Fatal(v, r, n, applied, err)
	}
	tiers := recommend(t, Service{Store: st}, in).Tiers
	if tiers[1].CalibrationSamples != 0 || tiers[2].CalibrationSamples != 0 {
		t.Fatal("其他上下文或并发数混用速度优先样本", tiers)
	}
	cal := tiers[0]
	if !cal.CalibrationApplied || cal.CalibrationSamples != 3 || cal.CalibrationDeltaVRAMBytes != v || cal.CalibrationDeltaRAMBytes != r || cal.Usage.VRAMOverheadBytes != 5*GiB+uint64(v) || int64(cal.Usage.RAMOverheadBytes) != GiB+r || cal.Usage.VRAMWeightsBytes != base.Usage.VRAMWeightsBytes || cal.Usage.VRAMKVBytes != base.Usage.VRAMKVBytes {
		t.Fatalf("校准范围: %+v", cal)
	}
	custom := estimate(t, Service{Store: st}, in, cal.Args, cal.Env)
	if !custom.CalibrationApplied || custom.Usage != cal.Usage {
		t.Fatal(custom)
	}
	if custom := estimate(t, Service{Store: st}, in, otherArgs, base.Env); custom.CalibrationApplied || custom.CalibrationSamples != 1 {
		t.Fatal(custom)
	}
	in.Model.Quantization = "FP8"
	if tier := recommend(t, Service{Store: st}, in).Tiers[0]; tier.CalibrationApplied || tier.CalibrationSamples != 1 {
		t.Fatal(tier)
	}
	q.VRAMOverheadBytes, q.RAMOverheadBytes = 10*GiB, 10*GiB
	v, r, _, _, err = LookupCalibration(t.Context(), st, q)
	if err != nil || v != GiB || r != -256*MiB {
		t.Fatal("中位数", v, r, err)
	}
	q.FrameworkDigest = "other"
	if _, _, n, ok, err := LookupCalibration(t.Context(), st, q); err != nil || n != 0 || ok {
		t.Fatal(n, ok, err)
	}
}

func TestCalibrationParamsKey(t *testing.T) {
	args := []instance.ArgEntry{{Flag: "--ctx-size", Value: "8192"}, {Flag: "--parallel", Value: "2"}, {Flag: "--cache-type-k", Value: "q8_0"}}
	aliases := []instance.ArgEntry{{Flag: "-ctk", Value: "q8_0"}, {Flag: "-np", Value: "02"}, {Flag: "-c", Value: "8192"}, {Flag: "--host", Value: "localhost"}}
	two := []unitgen.EnvPair{{Key: visibleDevices, Value: "GPU-A,GPU-B"}}
	key := CalibrationParamsKey(llama, args, two)
	if key != ParamsKey(aliases, []unitgen.EnvPair{{Key: visibleDevices, Value: "1,0"}}) || key == CalibrationParamsKey(llama, args, nil) {
		t.Fatal("参数别名、顺序或可见卡数归一化错误")
	}
	for _, fw := range []string{vllm, sglang, kt} {
		base := []instance.ArgEntry{{Flag: "--tp", Value: "2"}, {Flag: "--dp", Value: "1"}}
		canonical := []instance.ArgEntry{{Flag: "--tensor-parallel-size", Value: "2"}, {Flag: "--data-parallel-size", Value: "1"}}
		key = CalibrationParamsKey(fw, base, two)
		if key != ParamsKey(canonical, two) || key == CalibrationParamsKey(fw, nil, two) {
			t.Fatal(fw, "张量并行参数分组错误")
		}
		graph := "--disable-cuda-graph"
		if fw == vllm {
			graph = "--enforce-eager"
		}
		for _, arg := range []instance.ArgEntry{{Flag: "--dp", Value: "2"}, {Flag: graph}, {Flag: "--kv-cache-dtype", Value: "fp8_e4m3"}} {
			if key == CalibrationParamsKey(fw, append(base, arg), two) {
				t.Fatal(fw, arg)
			}
		}
	}
	if CalibrationParamsKey(sglang, nil, nil) == CalibrationParamsKey(sglang, []instance.ArgEntry{{Flag: "--enable-paged-experts"}}, nil) {
		t.Fatal("分页专家开关未分组")
	}
	eager := []instance.ArgEntry{{Flag: "--enforce-eager"}}
	noEager := []instance.ArgEntry{{Flag: "--no-enforce-eager"}}
	key = CalibrationParamsKeyWithCards(vllm, noEager, nil, 1)
	if key != CalibrationParamsKeyWithCards(vllm, nil, nil, 1) || key == CalibrationParamsKeyWithCards(vllm, eager, nil, 1) {
		t.Fatal("--no-enforce-eager 应与未设置时同组，与 --enforce-eager 不同组")
	}
	e, err := (Service{}).prepare(t.Context(), fixture(t, vllm, 22*GiB))
	if err != nil {
		t.Fatal(err)
	}
	for _, draft := range [][]instance.ArgEntry{nil, eager, noEager} {
		p, _, err := e.draft(draft)
		if err != nil {
			t.Fatal(err)
		}
		if CalibrationParamsKeyWithCards(vllm, draft, nil, 1) != calibrationKey(p, 1) {
			t.Fatal("实测和估算的校准分组不一致", draft)
		}
	}
}

func TestCalibrationVariadic(t *testing.T) {
	e, err := (Service{}).prepare(t.Context(), fixture(t, vllm, 24*GiB))
	if err != nil {
		t.Fatal(err)
	}
	key := func(values ...string) string {
		t.Helper()
		args := []instance.ArgEntry{{Flag: "--numa-bind-nodes", Values: values}}
		p, _, err := e.draft(args)
		got := CalibrationParamsKeyWithCards(vllm, args, nil, 1)
		if err != nil || got != calibrationKey(p, 1) {
			t.Fatal("实测和估算的校准分组不一致", values, err)
		}
		return got
	}
	if key("0", "1") == key("0", "2") || key("0", "1") == key("1", "0") || key("a b", "c") == key("a", "b c") {
		t.Fatal("校准分组没有区分各值及其顺序")
	}
}

func TestCalibrationHumanLength(t *testing.T) {
	const flag = "--max-model-len"
	in := fixture(t, vllm, 24*GiB)
	d := in.Version.Capabilities[flag]
	d.NumberFormat = "human_auto"
	in.Version.Capabilities[flag] = d
	e, err := (Service{}).prepare(t.Context(), in)
	if err != nil {
		t.Fatal(err)
	}
	// 旧版忽略单值的 --numa-bind-nodes，分组值必须逐字保留。
	const fixed = "c666a46e0830266eb00c5216637e332d90964ff2c2592d38355549b389f9cc34"
	const automatic = "e2b1c6444375335e2e32bdf9274b20dbd9512cfe31fca09be017afa8a2de8afa"
	for value, want := range map[string]string{"32768": fixed, "32K": fixed, "32.768k": fixed, "-1": automatic, "auto": automatic} {
		args := []instance.ArgEntry{{Flag: flag, Value: value}, {Flag: "--numa-bind-nodes", Value: "0"}}
		p, _, err := e.draft(args)
		got := CalibrationParamsKeyWithCards(vllm, args, nil, 1)
		if err != nil || got != want || calibrationKey(p, 1) != want {
			t.Errorf("长度 %s，实测分组 %s，估算分组 %s，期望 %s，错误 %v", value, got, calibrationKey(p, 1), want, err)
		}
	}
}

func TestLlamaCalibrationWithoutVisibleDevices(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "db", "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	in := fixture(t, llama, 12*GiB, 12*GiB)
	in.Model.NonExpertBytes = 15 * GiB
	in.Version.BinaryDigest = "digest"
	tier := recommend(t, Service{}, in).Tiers[0]
	if !tier.Fit || len(tier.SelectedGPUIDs) != 2 {
		t.Fatal(tier)
	}
	args := slices.DeleteFunc(slices.Clone(tier.Args), func(a instance.ArgEntry) bool { return a.Flag == "--tensor-split" })
	split := append(args, instance.ArgEntry{Flag: "--tensor-split", Value: "1,1"})
	key := CalibrationParamsKeyWithCards(llama, args, nil, 2)
	if key != CalibrationParamsKey(llama, split, nil) || key != CalibrationParamsKey(llama, tier.Args, tier.Env) ||
		key == CalibrationParamsKeyWithCards(llama, split, tier.Env, 1) || key == CalibrationParamsKey(llama, args, nil) {
		t.Fatal("显式卡数、可见显卡或张量分片数没有按优先级分组")
	}
	for _, id := range []string{"one", "two", "three"} {
		err := RecordCalibration(t.Context(), st, store.CalibrationRecord{HardwareKey: HardwareKey(in.Host), Framework: llama,
			FrameworkDigest: in.Version.BinaryDigest, ModelFingerprint: in.Model.Fingerprint, QuantKey: in.Model.Quantization,
			ParamsKey: key, InstanceID: "i", InvocationID: id, VRAMDeltaBytes: 32 * MiB})
		if err != nil {
			t.Fatal(err)
		}
	}
	s := Service{Store: st}
	cal := recommend(t, s, in).Tiers[0]
	if !cal.CalibrationApplied || cal.CalibrationDeltaVRAMBytes != 32*MiB {
		t.Fatal(cal)
	}
	for _, draft := range [][]instance.ArgEntry{args, split} {
		r := estimate(t, s, in, draft, nil)
		if !r.Fit || !r.CalibrationApplied || r.CalibrationSamples != 3 || r.Usage != cal.Usage {
			t.Fatal(r)
		}
	}
}

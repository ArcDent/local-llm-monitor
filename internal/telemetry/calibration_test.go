package telemetry

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/hostprobe"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/systemd"
)

func TestIdleCalibrationUsesAllGPUs(t *testing.T) {
	s, xml := gpuScheduler(t)
	ctx, now := t.Context(), time.Now()
	put(t, s.Instances.d.CgroupRoot, "memory.current", "4096\n")
	inst := testInstance()
	inst.Config.FrameworkVersionID = "version"
	s.List = func(context.Context, bool) ([]instance.Instance, error) { return []instance.Instance{inst}, nil }
	s.ResolveFramework = func(context.Context, string) (string, error) { return framework.FrameworkVLLM, nil }
	body := "vllm:generation_tokens_total 0\nvllm:num_requests_running 0\nvllm:num_requests_waiting 0\n"
	s.Instances.d.Transport = metricsTransport(t, &body)
	var invocation string
	s.Properties = func(context.Context, string) (systemd.UnitProperties, error) {
		return systemd.UnitProperties{ActiveState: "active", ControlGroup: "/", InvocationID: invocation}, nil
	}
	var observed []uint64
	s.OnIdleStable = func(_ context.Context, o IdleResourceObservation) { observed = append(observed, o.MeasuredVRAMBytes) }
	checkWindow := func(id string, want int) {
		t.Helper()
		invocation = id
		for range 5 {
			now = now.Add(2 * time.Second)
			check(t, s.CollectOnce(ctx, now))
		}
		if len(observed) != want {
			t.Fatal(id, observed)
		}
	}
	_, err := PatchGPUPreference(ctx, s.Store, "A", GPUPreferencePatch{Monitored: new(false)})
	check(t, err)
	checkWindow("missing-anon", 0)
	put(t, s.Instances.d.CgroupRoot, "memory.stat", "anon 0\n")
	checkWindow("zero-anon", 0)
	put(t, s.Instances.d.CgroupRoot, "memory.stat", "anon 2048\n")
	checkWindow("one", 1)
	_, err = PatchGPUPreference(ctx, s.Store, "B", GPUPreferencePatch{Monitored: new(false)})
	check(t, err)
	checkWindow("none", 2)
	if observed[0] != 24<<20 || observed[1] != 24<<20 {
		t.Fatal("关闭监控不应改变校准显存", observed)
	}
	both := *xml
	*xml = cardXML(strings.Replace(string(both), "<used_memory>12", "<used_memory>N/A", 1))
	checkWindow("missing-process", 2)
	*xml = cardXML(strings.Replace(string(both), "<free>4", "<free>N/A", 1))
	checkWindow("invalid", 2)
	_, second, _ := strings.Cut(string(both), "</gpu>")
	*xml = cardXML("<log>" + second)
	checkWindow("missing-card", 2)
	*xml = both
	put(t, s.Instances.d.CgroupRoot, "cgroup.procs", "99\n")
	checkWindow("cpu", 3)
	if observed[2] != 0 {
		t.Fatal("纯 CPU 生产实例应为实测零显存", observed)
	}
	s.List = func(context.Context, bool) ([]instance.Instance, error) {
		return []instance.Instance{inst, {ID: "other"}}, nil
	}
	s.Properties = func(_ context.Context, unit string) (systemd.UnitProperties, error) {
		if unit != inst.UnitName {
			return systemd.UnitProperties{}, systemd.ErrDisconnected
		}
		return systemd.UnitProperties{ActiveState: "active", ControlGroup: "/", InvocationID: invocation}, nil
	}
	checkWindow("incomplete", 3)
	s.List = func(context.Context, bool) ([]instance.Instance, error) { return []instance.Instance{inst}, nil }
	put(t, s.Instances.d.CgroupRoot, "cgroup.procs", "1\n2\n")
	card := hostprobe.GPUInfo{StableID: "amd:1", Vendor: "amd", Index: 2}
	s.Snapshot = func() hostprobe.HostSnapshot {
		return hostprobe.HostSnapshot{Ready: true, GPUs: []hostprobe.GPUInfo{card}}
	}
	checkWindow("amd-placeholder", 4)
	if observed[3] != 24<<20 {
		t.Fatal("AMD 核显占位卡不应影响独显实测值", observed)
	}
	card.TotalVRAMBytes = 1 << 30
	checkWindow("unsupported-amd", 4)
}

func TestSchedulerIdleStable(t *testing.T) {
	s, xml := gpuScheduler(t)
	inst := testInstance()
	inst.Config.FrameworkVersionID = "version"
	s.ResolveFramework = func(context.Context, string) (string, error) { return framework.FrameworkVLLM, nil }
	s.List = func(context.Context, bool) ([]instance.Instance, error) {
		return []instance.Instance{{ID: "stopped", UnitName: "stopped.service"}, inst}, nil
	}
	props := systemd.UnitProperties{ActiveState: "active", ControlGroup: "/", InvocationID: "first"}
	s.Properties = func(_ context.Context, unit string) (systemd.UnitProperties, error) {
		if unit == inst.UnitName {
			return props, nil
		}
		return systemd.UnitProperties{ActiveState: "inactive"}, nil
	}
	var body string
	var queued int
	s.Instances.d.Transport = metricsTransport(t, &body)
	var observed []IdleResourceObservation
	s.OnIdleStable = func(_ context.Context, obs IdleResourceObservation) {
		if !s.mu.TryLock() {
			t.Fatal("回调仍持有采样锁")
		}
		s.mu.Unlock()
		observed = append(observed, obs)
	}
	now := time.Now().Truncate(time.Minute)
	tick := func(ram, vram, processing, want int) {
		t.Helper()
		now = now.Add(2 * time.Second)
		put(t, s.Instances.d.CgroupRoot, "memory.current", fmt.Sprint(4096<<20))
		put(t, s.Instances.d.CgroupRoot, "memory.stat", fmt.Sprintf("anon %d\n", ram<<20))
		*xml = cardXML(fmt.Sprintf(`<log><gpu><uuid>A</uuid><fb_memory_usage><total>24000</total><used>16000</used><free>8000</free></fb_memory_usage>
		<processes><process_info><pid>1</pid><used_memory>%d</used_memory></process_info></processes></gpu></log>`, vram))
		if vram < 0 {
			*xml = "<broken"
		}
		body = fmt.Sprintf("vllm:generation_tokens_total 0\nvllm:num_requests_running %d\nvllm:num_requests_waiting %d\n", processing, queued)
		check(t, s.CollectOnce(t.Context(), now))
		if len(observed) != want {
			t.Fatalf("启动 %s，期望累计 %d 次回调，实际 %d 次", props.InvocationID, want, len(observed))
		}
	}
	tick(1010, 10000, 0, 0)
	tick(1000, 10160, 0, 0)
	tick(1004, 10030, 0, 0)
	tick(1012, 10005, 0, 0)
	tick(1001, 10100, 0, 1)
	obs := observed[0]
	if obs.Instance.ID != inst.ID || obs.InvocationID != "first" || obs.MeasuredRAMBytes != 1004<<20 || obs.MeasuredVRAMBytes != 10030<<20 || obs.ObservedAt != now.UnixMilli() {
		t.Fatalf("未按同一次启动的五个点分别取中位数: %+v", obs)
	}
	tick(1000, 10000, 1, 1)
	for range 5 {
		tick(1000, 10000, 0, 1)
	}
	props.InvocationID = "second"
	tick(1000, 1000, 0, 1)
	tick(1000, 1000, 0, 1)
	tick(1000, 1000, 1, 1)
	for range 4 {
		tick(1000, 1000, 0, 1)
	}
	tick(1000, 1000, 0, 2)
	if observed[1].InvocationID != "second" {
		t.Fatal(observed[1])
	}
	props.InvocationID = "third"
	tick(1000, 1300, 0, 2)
	for range 4 {
		tick(1000, 1000, 0, 2)
	}
	tick(1000, 1000, 0, 3)
	props.InvocationID = "fourth"
	tick(1000, 0, 0, 3)
	for range 5 {
		tick(1000, -1, 0, 3)
	}
	for range 4 {
		tick(1000, 0, 0, 3)
	}
	tick(1000, 0, 0, 4)
	props.InvocationID = "fifth"
	tick(1000, 0, 0, 4)
	props.InvocationID = "sixth"
	for range 4 {
		tick(1000, 0, 0, 4)
	}
	queued = 1
	tick(1000, 0, 0, 4)
	queued = 0
	tick(1129, 0, 0, 4)
	for range 4 {
		tick(1000, 0, 0, 4)
	}
	tick(1000, 0, 0, 5)
	// 再次读到旧的启动标识，不应产生第六次独立启动。
	props.InvocationID = "first"
	for range 5 {
		tick(1000, 0, 0, 5)
	}
}

func TestIdleCalibrationRevisionAndQueueRetry(t *testing.T) {
	s, _ := gpuScheduler(t)
	inst := testInstance()
	inst.Config.FrameworkVersionID = "version"
	inst.CurrentRevisionID = "first"
	s.List = func(context.Context, bool) ([]instance.Instance, error) { return []instance.Instance{inst}, nil }
	s.Properties = func(context.Context, string) (systemd.UnitProperties, error) {
		return systemd.UnitProperties{ActiveState: "active", ControlGroup: "/", InvocationID: "same-start"}, nil
	}
	s.ResolveFramework = func(context.Context, string) (string, error) { return framework.FrameworkVLLM, nil }
	body := "vllm:generation_tokens_total 0\nvllm:num_requests_running 0\nvllm:num_requests_waiting 0\n"
	s.Instances.d.Transport = metricsTransport(t, &body)
	put(t, s.Instances.d.CgroupRoot, "memory.current", "4096\n")
	put(t, s.Instances.d.CgroupRoot, "memory.stat", "anon 2048\n")
	attempts := 0
	s.OnIdleStableTry = func(_ context.Context, obs IdleResourceObservation) bool {
		if !s.mu.TryLock() {
			t.Fatal("入队时仍持有采样锁")
		}
		s.mu.Unlock()
		if obs.RevisionID != "second" || obs.Instance.CurrentRevisionID != obs.RevisionID || obs.InvocationID != "same-start" {
			t.Fatal(obs)
		}
		attempts++
		return attempts > 1
	}
	now := time.Now()
	tick := func(n, want int) {
		t.Helper()
		for range n {
			now = now.Add(2 * time.Second)
			check(t, s.CollectOnce(t.Context(), now))
		}
		if attempts != want {
			t.Fatalf("修订 %s，期望尝试入队 %d 次，实际 %d 次", inst.CurrentRevisionID, want, attempts)
		}
	}
	tick(4, 0)
	inst.CurrentRevisionID = "second"
	tick(4, 0)
	tick(1, 1)
	tick(5, 2)
	tick(5, 2)
}

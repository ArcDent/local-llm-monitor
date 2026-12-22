package telemetry

import (
	"context"
	"maps"
	"net/http"
	"testing"
	"time"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/instance"
	"local-llm-monitor/internal/systemd"
)

func TestSchedulerWaitsForLaunchBeforeIdleCalibration(t *testing.T) {
	s, _ := gpuScheduler(t)
	inst := testInstance()
	inst.Config.FrameworkVersionID = "version"
	s.List = func(context.Context, bool) ([]instance.Instance, error) { return []instance.Instance{inst}, nil }
	s.Properties = func(context.Context, string) (systemd.UnitProperties, error) {
		return systemd.UnitProperties{ActiveState: "active", ControlGroup: "/", InvocationID: "launch"}, nil
	}
	s.ResolveFramework = func(context.Context, string) (string, error) { return framework.FrameworkVLLM, nil }
	body := "vllm:generation_tokens_total 0\nvllm:num_requests_running 0\nvllm:num_requests_waiting 0\n"
	s.Instances.d.Transport = metricsTransport(t, &body)
	put(t, s.Instances.d.CgroupRoot, "memory.current", "4096\n")
	put(t, s.Instances.d.CgroupRoot, "memory.stat", "anon 2048\n")
	launching := true
	s.HasActiveLaunch = func(id string) bool { return id == inst.ID && launching }
	observed := 0
	s.OnIdleStable = func(context.Context, IdleResourceObservation) { observed++ }
	now := time.Now().Truncate(time.Minute)
	tick := func(state string, want int) {
		t.Helper()
		now = now.Add(2 * time.Second)
		check(t, s.CollectOnce(t.Context(), now))
		live, stale := s.LatestGPUSnapshot(now)
		if stale || live.InstanceStates[inst.ID] != state || observed != want {
			t.Fatalf("快照过期=%t，生产实例状态=%v，空载校准次数=%d，期望 %s、%d 次", stale, live.InstanceStates, observed, state, want)
		}
	}
	for range 5 {
		tick("starting", 0)
	}
	launching = false
	for range 4 {
		tick("running", 0)
	}
	tick("running", 1)
}

func TestSchedulerInstanceStatesWithoutGPUProcesses(t *testing.T) {
	s, _ := gpuScheduler(t)
	put(t, s.Instances.d.CgroupRoot, "cgroup.procs", "99\n")
	put(t, s.Instances.d.CgroupRoot, "memory.current", "4096\n")
	s.Instances.d.Transport = transport(func(r *http.Request) *http.Response {
		return (&llama{totals: []int{0}}).serve(r)
	})
	s.List = func(context.Context, bool) ([]instance.Instance, error) {
		return []instance.Instance{testInstance(), {ID: "new", UnitName: "new.service"},
			{ID: "lost", UnitName: "lost.service"}, {ID: "off", UnitName: "off.service"}}, nil
	}
	s.Properties = func(_ context.Context, unit string) (systemd.UnitProperties, error) {
		switch unit {
		case "new.service":
			return systemd.UnitProperties{ActiveState: "activating", ControlGroup: "/"}, nil
		case "lost.service":
			return systemd.UnitProperties{}, systemd.ErrDisconnected
		case "off.service":
			return systemd.UnitProperties{ActiveState: "inactive"}, nil
		}
		return systemd.UnitProperties{ActiveState: "active", ControlGroup: "/"}, nil
	}
	now := time.Now()
	check(t, s.CollectOnce(t.Context(), now))
	live, stale := s.LatestGPUSnapshot(now)
	want := map[string]string{"i": "running", "new": "starting", "lost": "disconnected"}
	if stale || !maps.Equal(live.InstanceStates, want) {
		t.Fatal(live.InstanceStates, stale)
	}
	for _, card := range live.Cards {
		if len(card.ManagedInstances) != 0 {
			t.Fatal("显卡上不应有托管生产实例的进程", card)
		}
	}
	copy := live.withKnownGPUs(nil, GPUPreferencesState{})
	delete(copy.InstanceStates, "new")
	if !maps.Equal(live.InstanceStates, want) {
		t.Fatal("补齐显卡时共享了生产实例状态")
	}
	delete(live.InstanceStates, "i")
	again, _ := s.LatestGPUSnapshot(now)
	if !maps.Equal(again.InstanceStates, want) {
		t.Fatal("读者修改了已发布的生产实例状态", again.InstanceStates)
	}
}

package recommend

import (
	"testing"

	"local-llm-monitor/internal/telemetry"
)

func TestEvictionUsesSnapshotInstanceStates(t *testing.T) {
	in := fixture(t, vllm, 20*GiB)
	in.Host.Memory.AvailableBytes = 7 * GiB
	in.Live.InstanceStates = map[string]string{"loading": "starting", "cpu": "running"}
	in.InstanceRAMBytes = map[string]uint64{"loading": 2 * GiB, "cpu": 3 * GiB}
	// 缺口为 2 GiB，若误把正在启动的生产实例算进去，就会优先建议停止它。
	for _, running := range []map[string]RunningInstanceInfo{nil, {"cpu": {ReclaimRAMBytes: 3 * GiB}}} {
		in.RunningInstances = running
		ev := recommend(t, Service{}, in).Tiers[0].Eviction
		if ev == nil || len(ev.Instances) != 1 || ev.Instances[0].InstanceID != "cpu" || ev.ReclaimVRAMBytes != 0 || ev.ReclaimRAMBytes != 3*GiB {
			t.Error(running, ev)
		}
	}
	in.RunningInstances = map[string]RunningInstanceInfo{}
	if ev := recommend(t, Service{}, in).Tiers[0].Eviction; ev != nil {
		t.Error("已传空的运行实例清单，不能再从匿名内存推断候选", ev)
	}
	in.RunningInstances["loading"] = RunningInstanceInfo{ReclaimRAMBytes: 2 * GiB}
	in.Live.Cards[0].Processes = []telemetry.LiveGPUProcess{{InstanceID: "loading", InstanceState: "running", UsedVRAMBytes: GiB}}
	if ev := recommend(t, Service{}, in).Tiers[0].Eviction; ev != nil {
		t.Error("显卡进程和运行实例清单不能覆盖同批次的启动状态", ev)
	}
}

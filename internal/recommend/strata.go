package recommend

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"regexp"
	"slices"

	"local-llm-monitor/internal/framework"
	"local-llm-monitor/internal/modelmeta"
	"local-llm-monitor/internal/unitgen"
)

var strataDeviceFailure = regexp.MustCompile(`(?i)(?:not enough (?:free )?|insufficient |out of )VRAM|no VRAM is left|` +
	`VRAM (?:alloc(?:ation)? failed|budget too small|failed: out of memory)|allocation failed: need [\d.]+ MiB, free [\d.]+ MiB|` +
	`cudaMalloc(?:\(\d+\) for the weight arena| \d+ MiB on CUDA\d+) failed|(?:SYCL|native head upload:) out of memory`)

func (e *engine) strataEngineSupports(flag string) bool {
	d, ok := e.catalog.Lookup(flag)
	name := e.strataModel.Engine
	return ok && (name == "" || d.SupportsEngine(name) && e.version.Capabilities[flag].SupportsEngine(name))
}

func (e *engine) definition(flag string) (*framework.ParamDef, bool) {
	if e.fw != strata {
		return e.catalog.Lookup(flag)
	}
	if flag != "--gpu" && flag != "--parallel" && flag != e.strataModel.ContextFlag() {
		return nil, false
	}
	d, ok := e.version.Capabilities[flag]
	if !ok || !e.strataEngineSupports(flag) {
		return nil, false
	}
	d.Canonical = flag
	return &d, true
}

func (e *engine) warnStrataMemory(flag string) {
	switch flag {
	case "--expert-cache", "--expert-cache-per-layer", "--no-expert-cache", "--expert-slots", "--expert-vram", "--experts",
		"--vram-experts", "--vram-experts-gb", "--ram-experts-gb", "--resident-experts", "--resident-cpu-experts", "--resident-budget-gib",
		"--cpu-experts", "--cpu-ffn", "--map-experts", "--mmap-experts", "--lock-mapped", "--ssd-experts", "--ssd-cache", "--miss",
		"--tier", "--tier-pool", "--pool-gib", "--vram-budget-gib", "--ram-budget-gib", "--vram-gib", "--ram-gib", "--ram-keep-gib",
		"--reserve-gib", "--reserve-mib", "--vram-reserve-gb", "--vram-reserve-mib", "--vram-elastic", "--vram-segment-mib", "--memory-limit-mib",
		"--kv", "--kv-swa", "--kv-grow", "--no-kv-grow", "--kv-host", "--kv-init", "--kv-offload", "--kv-pool", "--kv-prealloc", "--kv-resident",
		"--elastic", "--latent", "--act", "--keep-canonical", "--ple-io", "--ple-row-cache", "--engram-cache-mib",
		"--conversation-cache-mib", "--conversation-cache-min-free-mib", "--conversation-cache-slots", "--conversation-cache-swap-block-mib",
		"--max-ckpts", "--prefix-cache", "--prefix-cache-mib", "--slot-cache-mib", "--prompt-cache", "--prompt-cache-every", "--prompt-cache-root", "--prompt-cache-tail",
		"--chunk", "--prefill", "--prefill-chunk", "--prefill-head-alias", "--no-prefill-borrow", "--prefill-prefetch", "--prefetch", "--prefetch-width", "--io-qd",
		"--regrow", "--decode-rows", "--hybrid-rows", "--logits-rows", "--mla-exp-slab", "--mla-hipx-slab", "--tmax",
		"--batch-mtp", "--draft-fallback", "--host-selector", "--lookup-max-t", "--mtp-q4", "--mtp-window", "--spec", "--spec-block",
		"--image-cache-mib", "--mmproj-ram", "--vision-device", "--vision-mode", "--vision-reader", "--vision-resident", "--vision-idle", "--vision-idle-s",
		"drafting", "nemochonk_vision_ram_gib", "ui_resource_profile", "STRATA_RESIDENT_HEADROOM_GIB", "STRATA_NO_AUTO_CONVERSATION_CACHE",
		"STRATA_HY4_FLASH_MTP_HOST_EXPERTS", "STRATA_HY4_FLASH_PIN_EXPERT_MMAP", "STRATA_HY4_FLASH_PREFILL_BORROW",
		"STRATA_HY4_FLASH_PREFILL_LAYER_MAJOR", "STRATA_HY4_FLASH_PREFILL_LM_R", "STRATA_HY4_FLASH_PREFILL_SUPERCHUNK",
		"STRATA_INK_ELASTIC_EXPERTS", "STRATA_INK_ELASTIC_MIN_EXP_MIB", "STRATA_INKLING_PROMPT_CKPT", "STRATA_INKLING_SHARED_PREFIX",
		"STRATA_KQP_PARALLEL", "STRATA_NATIVE_DENSE_ARENA", "STRATA_SHARED_KV_POOL", "STRATA_SLOT_KV_ELASTIC":
		e.warnIncomplete("估算没有计入 " + flag + "，实际占用可能不同")
	}
}

func (s Service) strataTiers(ctx context.Context, e *engine, custom params, env []unitgen.EnvPair) ([]RecommendationTier, error) {
	if s.StrataFit == nil {
		return nil, errors.New("无法调用 Strata 官方估算，请检查框架版本")
	}
	var input []framework.LaunchEnv
	for _, pair := range env {
		if d, ok := e.catalog.Lookup(pair.Key); ok && d.Layer == framework.LayerEnv {
			e.warnStrataMemory(pair.Key)
		}
		input = append(input, framework.LaunchEnv(pair))
	}
	device := e.strataModel.StrataGPU(custom["--gpu"], input)
	env = nil
	if device.Key != "" {
		env = []unitgen.EnvPair{{Key: visibleDevices, Value: device.Value}}
	}
	// 控制包按空闲显存分配权重，重启时要算上旧进程即将释放的部分。
	for i, card := range e.cards {
		e.cards[i].FreeVRAMBytes = max(card.FreeVRAMBytes, e.concurrentFree[card.StableID])
	}
	cards, err := e.visibleCards(nil, env)
	if err != nil {
		return nil, err
	}
	// 不同档位和模拟停掉生产实例后的预算可能相同，控制包只查一次。
	type budget struct {
		name      string
		vram, ram uint64
	}
	results := make(map[budget]framework.StrataFitResult)
	pick := func(visible []gpu) gpu {
		return slices.MaxFunc(visible, func(a, b gpu) int { return cmp.Compare(a.FreeVRAMBytes, b.FreeVRAMBytes) })
	}
	var defaultContext int
	query := func(g gpu, ram, extraKV uint64) (framework.StrataFitResult, error) {
		usable := g.usable()
		// 先给新增的 KV 留出显存，交给 Strata 重新分配专家。控制包自己会预留系统内存。
		key := budget{g.Name, usable, ram}
		if extraKV < usable {
			key.vram -= extraKV
		}
		fit, ok := results[key]
		if !ok {
			var err error
			fit, err = s.StrataFit(ctx, framework.StrataFitRequest{Version: e.version, Model: e.strataModel,
				GPUName: key.name, FreeVRAMBytes: key.vram, FreeRAMBytes: key.ram})
			if err != nil {
				return fit, err
			}
			results[key] = fit
		}
		// 新增缓存已放不下时仍保留原有权重用量，不能把重启预留算成只有缓存。
		if extraKV > 0 && (extraKV >= usable || fit.DefaultContext < defaultContext) {
			fit.Verdict = "no"
		}
		return fit, nil
	}
	g := pick(cards)
	fit, err := query(g, e.ram, 0)
	if err != nil {
		return nil, err
	}
	defaultContext = fit.DefaultContext
	ids := []TierID{TierSpeed, TierLongContext, TierConcurrent}
	if custom != nil {
		ids = ids[:1]
	}
	var tiers []RecommendationTier
	for _, id := range ids {
		t, err := e.strataTier(g, fit, id, custom, query)
		if err != nil {
			return nil, err
		}
		if t.Available && !t.Fit && !t.BudgetIncomplete {
			extraKV := sub(t.Usage.VRAMKVBytes, uint64(fit.DefaultContext)*fit.KVBytesPerToken)
			t.Eviction = e.eviction(ctx, id, t, [][]gpu{cards}, func(sim *engine) bool {
				if err != nil {
					return false
				}
				visible, _ := sim.visibleCards(nil, env) // 模拟只改空闲量，显卡标识已核对。
				selected := pick(visible)
				next, queryErr := query(selected, sim.ram, extraKV)
				err = queryErr
				return err == nil && next.Known && next.Verdict != "no" && next.VRAMBytes+extraKV <= selected.usable()
			})
			if err != nil {
				return nil, err
			}
		}
		t.ID, t.Label = id, tierLabels[id]
		tiers = append(tiers, t)
	}
	return tiers, ctx.Err()
}

func (e *engine) strataTier(g gpu, base framework.StrataFitResult, id TierID, custom params,
	query func(gpu, uint64, uint64) (framework.StrataFitResult, error)) (RecommendationTier, error) {
	ctxFlag, parallel := e.contextFlags()
	length, count := base.DefaultContext, 1
	if custom != nil {
		length = custom.integer(ctxFlag, e.strataModel.ContextLength(base.DefaultContext))
		count = custom.integer(parallel, 1)
	}
	var reason string
	switch {
	case !base.Known:
		reason = "Strata 缺少这个模型的官方占用估算，请核对模型配置和权重大小。"
	case id == TierConcurrent && !e.strataEngineSupports(parallel):
		reason = "这个模型的引擎一次只处理一个请求。"
	case !e.has(ctxFlag):
		reason = "当前框架版本不支持 " + ctxFlag + "，请更换框架版本。"
	case id == TierConcurrent && !e.has(parallel):
		reason = "服务脚本没有提供 --parallel，请选择其他档位。"
	}
	if reason != "" {
		return RecommendationTier{Source: strata, Confidence: modelmeta.ConfidenceMedium, UnavailableReason: reason,
			BudgetIncomplete: true, Warnings: []string{reason}}, nil
	}
	choices := []int{length}
	if id == TierLongContext && len(base.Contexts) != 0 {
		choices = slices.Clone(base.Contexts)
		slices.Sort(choices)
		slices.Reverse(choices)
	} else if id == TierConcurrent {
		choices = []int{4, 3, 2}
	}
	var kv, extraKV uint64
	var f framework.StrataFitResult
	var fits bool
	for _, choice := range choices {
		if id == TierConcurrent {
			count = choice
		} else {
			length = choice
		}
		tokens := uint64(length) * uint64(count)
		kv = tokens * base.KVBytesPerToken
		extraKV = sub(tokens, uint64(base.DefaultContext)) * base.KVBytesPerToken
		f = base
		if extraKV > 0 {
			var err error
			f, err = query(g, e.ram, extraKV)
			if err != nil {
				return RecommendationTier{}, err
			}
		}
		if !f.Known {
			return RecommendationTier{Source: strata, BudgetIncomplete: true, UnavailableReason: "Strata 缺少这个档位的占用估算"}, nil
		}
		g.NeededVRAMBytes = f.VRAMBytes + extraKV + g.margin()
		g.DeficitBytes = sub(g.NeededVRAMBytes, g.FreeVRAMBytes)
		fits = f.Verdict != "no" && g.DeficitBytes == 0
		if fits {
			break
		}
	}
	u := ResourceUsageBreakdown{VRAMWeightsBytes: sub(f.VRAMBytes+extraKV, kv), VRAMKVBytes: kv, VRAMMarginBytes: g.margin(),
		RAMWeightsBytes: f.RAMBytes, RAMMarginBytes: e.ramMargin, RAMTotalBytes: f.RAMBytes + e.ramMargin}
	u.VRAMTotalBytes = g.NeededVRAMBytes
	t := RecommendationTier{Available: true, Source: strata, Confidence: modelmeta.ConfidenceMedium, BudgetIncomplete: e.budgetIncomplete,
		ContextLength: length, Concurrency: count, Usage: u, Fit: !e.budgetIncomplete && fits}
	if g.StableID != "" {
		t.PerGPU = []PerGPUAllocation{g.PerGPUAllocation}
		t.SelectedGPUIDs = []string{g.StableID}
		if len(e.cards) > 1 || g.Index != 0 {
			t.Env = []unitgen.EnvPair{unitgen.EnvPair(e.strataModel.StrataGPU(g.device(), nil))}
		}
	}
	for _, c := range e.cards {
		if c.StableID != g.StableID {
			t.PerGPU = append(t.PerGPU, c.PerGPUAllocation)
		}
	}
	p := params{}
	p.set(ctxFlag, length)
	if e.has(parallel) {
		p.set(parallel, count)
	}
	t.Args = e.args(p)
	if t.Fit && f.DiskReadBytes > 0 {
		t.Warnings = append(t.Warnings, fmt.Sprintf("内存放不下的 %.1f GiB 会边跑边从硬盘读，速度明显变慢", float64(f.DiskReadBytes)/GiB))
	}
	return t, nil
}

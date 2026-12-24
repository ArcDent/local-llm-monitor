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
	// 两个参数分别由引擎和服务脚本提供，按本次登记的能力和模型使用的引擎取交集。
	if flag != "--parallel" && flag != e.strataModel.ContextFlag() {
		return nil, false
	}
	d, ok := e.version.Capabilities[flag]
	if !ok || !e.strataEngineSupports(flag) {
		return nil, false
	}
	d.Canonical = flag
	return &d, true
}

func (s Service) strataTiers(ctx context.Context, e *engine, custom params, env []unitgen.EnvPair) ([]RecommendationTier, error) {
	if s.StrataFit == nil {
		return nil, errors.New("无法调用 Strata 官方估算，请检查框架版本")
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
	query := func(g gpu, ram, extraKV uint64) (framework.StrataFitResult, error) {
		usable := g.usable()
		if extraKV > 0 && extraKV >= usable {
			return framework.StrataFitResult{Known: true, Verdict: "no"}, nil
		}
		// 先给新增的 KV 留出显存，交给 Strata 重新分配专家。控制包自己会预留系统内存。
		key := budget{g.Name, usable - extraKV, ram}
		if fit, ok := results[key]; ok {
			return fit, nil
		}
		fit, err := s.StrataFit(ctx, framework.StrataFitRequest{Version: e.version, Model: e.strataModel,
			GPUName: key.name, FreeVRAMBytes: key.vram, FreeRAMBytes: key.ram})
		results[key] = fit
		return fit, err
	}
	g := pick(cards)
	fit, err := query(g, e.ram, 0)
	if err != nil {
		return nil, err
	}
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
				next, queryErr := query(pick(visible), sim.ram, extraKV)
				err = queryErr
				return err == nil && next.Known && next.Verdict != "no"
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
		reason = "Strata 官方清单里找不到这个模型，请选择清单内的规格。"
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
		if f.Verdict != "no" {
			break
		}
	}
	u := ResourceUsageBreakdown{VRAMWeightsBytes: sub(f.VRAMBytes+extraKV, kv), VRAMKVBytes: kv, VRAMMarginBytes: g.margin(),
		RAMWeightsBytes: f.RAMBytes, RAMMarginBytes: e.ramMargin, RAMTotalBytes: f.RAMBytes + e.ramMargin}
	u.VRAMTotalBytes = f.VRAMBytes + extraKV + u.VRAMMarginBytes
	g.NeededVRAMBytes = u.VRAMTotalBytes
	g.DeficitBytes = sub(g.NeededVRAMBytes, g.FreeVRAMBytes)
	t := RecommendationTier{Available: true, Source: strata, Confidence: modelmeta.ConfidenceMedium, BudgetIncomplete: e.budgetIncomplete,
		ContextLength: length, Concurrency: count, Usage: u, Fit: !e.budgetIncomplete && f.Verdict != "no"}
	if g.StableID != "" {
		t.PerGPU = []PerGPUAllocation{g.PerGPUAllocation}
		t.SelectedGPUIDs = []string{g.StableID}
		if len(e.cards) > 1 || g.Index != 0 {
			t.Env = []unitgen.EnvPair{{Key: visibleDevices, Value: g.device()}}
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
	if f.Verdict == "slower" || f.DiskReadBytes > 0 {
		amount := "部分"
		if f.DiskReadBytes > 0 {
			amount = fmt.Sprintf(" %.1f GiB ", float64(f.DiskReadBytes)/GiB)
		}
		t.Warnings = append(t.Warnings, "内存放不下的"+amount+"会边跑边从硬盘读，速度明显变慢")
	}
	return t, nil
}

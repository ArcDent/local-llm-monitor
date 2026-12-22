import { labelOf } from '../../api/label';
import type { FrameworkVersion, GPUInfo, GPUScope, HostSnapshot, InstanceInfo, RangeResponse, TimeRange } from '../../api/types';
import { assignInstanceColors, isLive, latencySeries, type Series } from '../../charts';
import { t } from '../../i18n';
import { kvScopeTagKey } from '../instances/frameworkMeta';

export interface DashboardData {
  range: TimeRange;
  history: RangeResponse;
  initialEndTS: number;
  instances: InstanceInfo[];
  names: Map<string, string>;
  frameworks: FrameworkVersion[];
  host: HostSnapshot;
}
export const GB = 2 ** 30;
export const latest = (s?: Series) => s?.points.at(-1)?.value ?? null;

export function latestNonNull(series?: Pick<Series, 'points'>, start = -Infinity, end = Infinity) {
  const points = series?.points ?? [];
  for (let i = points.length - 1; i >= 0; i--) {
    const { ts, value } = points[i];
    if (ts < start) break;
    if (ts < end && value !== null) return { ts, value };
  }
  return null;
}

export function generationSpeed(id: string, series: Pick<Series, 'points'> | undefined, { history, initialEndTS }: Pick<DashboardData, 'history' | 'initialEndTS'>) {
  const point = latestNonNull(series, history.StartTS, history.EndTS);
  if (point && history.StepMs > 0 && point.ts < initialEndTS) {
    return { ...point, source: 'speedInterval' as const, end: Math.min(point.ts + history.StepMs, initialEndTS) };
  }
  if (point) return { ...point, source: 'speedSample' as const };
  const requests = history.Requests ?? [];
  for (let i = requests.length - 1; i >= 0; i--) {
    const r = requests[i];
    if (r.FinishedTS < history.StartTS) break;
    if (r.InstanceID === id && r.FinishedTS < history.EndTS && r.PredictedTokens > 0 && r.EvalMs != null && r.EvalMs > 0) {
      return { ts: r.FinishedTS, value: r.PredictedTokens * 1000 / r.EvalMs, source: 'speedRequest' as const };
    }
  }
  const summary = history.LastRequestSpeed?.[id];
  if (
    summary &&
    summary.tokens_per_sec > 0 &&
    summary.finished_ts >= history.StartTS &&
    summary.finished_ts < history.EndTS
  ) {
    return { ts: summary.finished_ts, value: summary.tokens_per_sec, source: 'speedRequest' as const };
  }
  return null;
}

const cardKey = (g: GPUInfo) => g.StableID || `${g.Index}`;

function insertScopeBreaks(
  points: { ts: number; value: number | null }[],
  changeTimes: number[],
  stepMs: number,
  initialEndTS: number,
) {
  if (!changeTimes.length || points.length < 2) return points;
  // History buckets cover [ts, min(ts + stepMs, initialEndTS)) and already exclude pre-switch samples; SSE points are exact.
  const covers = (ts: number, pointTS: number) =>
    stepMs > 0 && pointTS < initialEndTS
      ? ts < Math.min(pointTS + stepMs, initialEndTS)
      : ts <= pointTS;
  const out: { ts: number; value: number | null }[] = [];
  let j = 0;
  for (let i = 0; i < points.length; i++) {
    const curr = points[i];
    if (i === 0) {
      while (j < changeTimes.length && covers(changeTimes[j], curr.ts)) j++;
    } else {
      const prev = points[i - 1];
      let breakAt: number | null = null;
      while (j < changeTimes.length && covers(changeTimes[j], curr.ts)) {
        breakAt = changeTimes[j++];
      }
      if (breakAt !== null && prev.value !== null && curr.value !== null) {
        // Keep null markers strictly between prev.ts and curr.ts so binary search in readAt and table ordering stay monotonic.
        const breakTs = breakAt < curr.ts
          ? breakAt
          : curr.ts - prev.ts > 1
            ? Math.max(prev.ts + 1, curr.ts - Math.max(1, Math.floor(Math.min(curr.ts - prev.ts, stepMs > 0 ? stepMs : curr.ts - prev.ts) / 2)))
            : curr.ts;
        out.push({ ts: breakTs, value: null });
      }
    }
    out.push(curr);
  }
  return out;
}

function collectScopeChanges(history: RangeResponse): number[] {
  const seen = new Set<number>();
  if (Array.isArray(history.GPUScopeChanges)) {
    for (const ts of history.GPUScopeChanges) {
      if (ts > 0) seen.add(ts);
    }
  } else if (history.GPUScopeChangedAt && history.GPUScopeChangedAt > 0) {
    seen.add(history.GPUScopeChangedAt);
  }
  return [...seen].sort((a, b) => a - b);
}

export function historyIDs(history: RangeResponse) {
  const ids = new Set<string>();
  for (const s of history.Series ?? []) if (s.ObjectType === 'instance') ids.add(s.ObjectID);
  for (const r of history.Requests ?? []) ids.add(r.InstanceID);
  for (const p of history.Latency ?? []) ids.add(p.InstanceID);
  return ids;
}

export function dashboardModel(data: DashboardData, previousColors?: Map<string, string>, colorMemory?: Map<string, string>) {
  const { history, instances, host, range } = data;
  const names = new Map(data.names);
  const frameworkByVersionId = new Map(data.frameworks.map(fw => [fw.id, fw.framework]));
  const instanceFramework = new Map<string, string>();
  for (const { instance } of instances) {
    names.set(instance.ID, labelOf(instance));
    const fwKind = frameworkByVersionId.get(instance.Config.FrameworkVersionID);
    if (fwKind) instanceFramework.set(instance.ID, fwKind);
  }
  for (const id of historyIDs(history)) if (!names.has(id)) names.set(id, id);
  const colors = assignInstanceColors(names.keys(), previousColors, colorMemory);
  const colorOf = (id: string) => colors.get(id)!;
  const breakdownColors = (ids: string[]) => assignInstanceColors([...colors.keys(), ...ids], colors, colorMemory);

  const gpuScope: GPUScope | null = history.GPUScope?.state
    ? history.GPUScope
    : host.gpu_scope?.state
      ? host.gpu_scope
      : null;
  const allScopeChanges = collectScopeChanges(history);
  const gpuScopeChanges = allScopeChanges.filter(ts => ts >= history.StartTS && ts < history.EndTS);
  const gpuScopeChangedInWindow = gpuScopeChanges.length > 0;
  const gpuScopeChangedAt = gpuScopeChanges.at(-1) ?? allScopeChanges.at(-1) ?? 0;
  const allUnmonitored = gpuScope?.state === 'all_unmonitored';
  const cards = allUnmonitored || !host.HasAvailableNVIDIA
    ? []
    : (host.GPUs ?? []).filter(g => g.Vendor === 'NVIDIA' && g.TelemetrySupported && g.monitored !== false);
  const gpuColors = assignInstanceColors(cards.map(g => `gpu-${cardKey(g)}`));
  const vram = allUnmonitored
    ? 0
    : gpuScope?.state === 'ok' && gpuScope.monitored_vram_bytes > 0
      ? gpuScope.monitored_vram_bytes / GB
      : cards.reduce((n, g) => n + g.TotalVRAMBytes, 0) / GB;
  const memory = host.Memory.TotalBytes / GB;
  const metrics = new Map<string, Series[]>();
  for (const s of history.Series ?? []) {
    const { ObjectType: type, ObjectID: id, Metric: metric } = s;
    const gpuCard = type === 'gpu' ? cards.find(g => cardKey(g) === id) : undefined;
    if (type === 'gpu' && !gpuCard || !vram && metric.includes('vram')) continue;
    const key = `${type}.${metric}`;
    const group = metrics.get(key) ?? [];
    const scale = metric.endsWith('_bytes') ? 1 / GB : metric === 'kv_ratio' ? 100 :
      type === 'instance' && metric === 'cpu_pct' ? .01 : 1;
    const rawPoints = s.Points.map(p => ({ ts: p.TS, value: p.Missing || p.Value === null ? null : p.Value * scale }));
    const points = gpuScopeChangedInWindow && (type === 'gpu' || metric.includes('vram'))
      ? insertScopeBreaks(rawPoints, gpuScopeChanges, history.StepMs, data.initialEndTS)
      : rawPoints;
    const kvTagKey = type === 'instance' && metric === 'kv_ratio' ? kvScopeTagKey(instanceFramework.get(id)) : null;
    group.push({
      id, name: gpuCard ? `GPU ${gpuCard.Index} · ${gpuCard.Name}` : type === 'host' ? t('host') : names.get(id)!,
      machine: type !== 'instance', color: gpuCard ? gpuColors.get(`gpu-${cardKey(gpuCard)}`) : type === 'host' ? 'var(--ink-2)' : colorOf(id),
      step: history.StepMs, points,
      ...(kvTagKey ? { scopeTag: t(kvTagKey) } : {}),
    });
    metrics.set(key, group);
  }
  const machine = (metric: string) => metrics.get(`host.${metric}`)?.[0];
  const gpu = (metric: string) => metrics.get(`gpu.${metric}`) ?? [];
  const all = (metric: string) => metrics.get(`instance.${metric}`) ?? [];
  const find = (id: string, metric: string) => all(metric).find(s => s.id === id);
  const speed = (id: string) => generationSpeed(id, find(id, 'generation_speed'), data);
  const running = instances.filter(i => i.status.State === 'running').map(i => i.instance.ID);
  /** 各生产实例现在的读数加起来，连同有几个能读到。历史范围取每条曲线最后一个有效值。 */
  const cover = (metric: string) => {
    const list = isLive(range) ? running.map(id => ({ id, value: latest(find(id, metric)) }))
      : all(metric).map(s => ({ id: s.id, value: latest(s) })).filter(item => item.value !== null);
    const valid = list.filter(item => item.value !== null);
    return { list, valid: valid.length, value: valid.length ? valid.reduce((sum, item) => sum + item.value!, 0) : isLive(range) && !list.length ? 0 : null };
  };
  const used = machine('memory_used_bytes');
  const allocated = new Map<number, number>();
  for (const s of all('memory_bytes')) for (const { ts, value } of s.points) {
    if (value !== null) allocated.set(ts, (allocated.get(ts) ?? 0) + value);
  }
  const other = { id: 'other', name: t('other'), color: 'var(--other)', machine: false };
  const ramParts = [...all('memory_bytes')], vramParts = [...all('vram_bytes')];
  if (used) ramParts.push({ ...used, ...other, points: used.points.map(({ ts, value }) => ({
    ts, value: value === null ? null : Math.max(0, value - (allocated.get(ts) ?? 0)),
  })) });
  const rest = machine('other_vram_bytes');
  if (rest) vramParts.push({ ...rest, ...other });
  const gpuUsed = gpu('vram_used_bytes').map(latest);
  const expectedGpuCount = gpuScope?.state === 'ok' && (gpuScope.supported_monitored_count ?? 0) > 0
    ? gpuScope.supported_monitored_count!
    : cards.length;
  // Never fall back to boot-time host.GPUs UsedVRAMBytes when telemetry is missing or unavailable.
  const vramUsed = !vram || allUnmonitored || gpuScope?.state === 'unavailable'
    ? null
    : gpuUsed.length > 0 && gpuUsed.length === expectedGpuCount && gpuUsed.every(v => v !== null)
      ? gpuUsed.reduce((a, b) => a + b)
      : null;
  const memoryUsed = used ? latest(used) : memory ? memory - host.Memory.AvailableBytes / GB : null;
  const ttft = latencySeries(history, range, 'TTFT', names);
  const itl = latencySeries(history, range, 'ITL', names);
  for (const s of [...ttft, ...itl]) s.color = colorOf(s.id);
  for (const s of itl) {
    if (instanceFramework.get(s.id) === 'vllm') {
      s.scopeTag = t('itlScopeTagStep');
    }
  }
  const kvIds = all('kv_ratio').map(s => s.id);
  const kvCheckIds = kvIds.length ? kvIds : [...names.keys()];
  const hasLlamaKv = kvCheckIds.some(id => instanceFramework.get(id) === 'llama.cpp');
  const hasActiveOnlyKv = kvCheckIds.some(id => {
    const fw = instanceFramework.get(id);
    return fw === 'sglang' || fw === 'ktransformers' || fw === 'vllm';
  });
  const kvScopeNote = hasLlamaKv && hasActiveOnlyKv
    ? t('kvScopeNoteMixed')
    : hasLlamaKv
      ? t('kvScopeNoteLlama')
      : hasActiveOnlyKv
        ? t('kvScopeNoteActiveOnly')
        : undefined;
  const hasVllmItl = itl.some(s => instanceFramework.get(s.id) === 'vllm')
    || [...names.keys()].some(id => instanceFramework.get(id) === 'vllm');
  const itlScopeNote = hasVllmItl ? t('itlScopeNoteVllm') : undefined;
  const latencyUnavailable = Object.entries(history.LatencyUnavailable ?? {})
    .filter(([, flag]) => flag)
    .map(([id]) => names.get(id) ?? id);
  /** 图上可以停的时刻：各条吞吐曲线的采样时间合在一起。 */
  const times = [...new Set((all('generation_throughput').length ? all('generation_throughput') : used ? [used] : []).flatMap(s => s.points.map(p => p.ts)))].sort((a, b) => a - b);
  return {
    names, colors, colorOf, breakdownColors, speed, gpu, all, find, cover, running, times, ttft, itl, latencyUnavailable, kvScopeNote, itlScopeNote,
    gpuScope, gpuScopeChanges, gpuScopeChangedAt, gpuScopeChangedInWindow, memory, vram, memoryUsed, vramUsed, parts: { memory: ramParts, vram: vramParts },
  };
}
export type Model = ReturnType<typeof dashboardModel>;

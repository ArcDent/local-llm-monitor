import type { FrameworkVersion, GPUScope, HostSnapshot, InstanceInfo, RangeResponse, TimeRange } from '../../api/types';
import { assignInstanceColors, formatSample, isLive, latencySeries, type Series } from '../../charts';
import { t } from '../../i18n';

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
export const numberText = (value: number | null) => formatSample({ value });
export const latest = (s?: Series) => s?.points.at(-1)?.value ?? null;

export function latestNonNull(series?: Series, start = -Infinity, end = Infinity) {
  const points = series?.points ?? [];
  for (let i = points.length - 1; i >= 0; i--) {
    const { ts, value } = points[i];
    if (ts < start) break;
    if (ts < end && value !== null) return { ts, value };
  }
  return null;
}

function generationSpeed(id: string, series: Series | undefined, { history, initialEndTS }: DashboardData) {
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

function insertScopeBreak(points: { ts: number; value: number | null }[], changedAt: number) {
  if (!changedAt || points.length < 2) return points;
  const out: { ts: number; value: number | null }[] = [];
  for (let i = 0; i < points.length; i++) {
    const curr = points[i];
    if (i > 0) {
      const prev = points[i - 1];
      if (prev.ts < changedAt && curr.ts >= changedAt && prev.value !== null && curr.value !== null) {
        out.push({ ts: changedAt, value: null });
      }
    }
    out.push(curr);
  }
  return out;
}

export function historyIDs(history: RangeResponse) {
  const ids = new Set<string>();
  for (const s of history.Series ?? []) if (s.ObjectType === 'instance') ids.add(s.ObjectID);
  for (const r of history.Requests ?? []) ids.add(r.InstanceID);
  for (const p of history.Latency ?? []) ids.add(p.InstanceID);
  return ids;
}

export interface HeroMetricItem {
  id: string;
  name: string;
  color: string;
  managed: boolean;
  value: number | null;
}

export interface HeroRequestItem {
  id: string;
  name: string;
  color: string;
  managed: boolean;
  processing: number | null;
  queued: number | null;
}

export function dashboardModel(data: DashboardData, hidden: Set<string>, previousColors?: Map<string, string>, colorMemory?: Map<string, string>) {
  const { history, instances, host, range } = data;
  const names = new Map(data.names);
  const managedIds = new Set<string>();
  for (const { instance } of instances) {
    names.set(instance.ID, instance.Config.Name);
    managedIds.add(instance.ID);
  }
  for (const id of historyIDs(history)) if (!names.has(id)) names.set(id, id);
  const colors = assignInstanceColors(names.keys(), previousColors, colorMemory);
  const colorOf = (id: string) => colors.get(id)!;
  const breakdownColors = (ids: string[]) => assignInstanceColors([...colors.keys(), ...ids], colors, colorMemory);
  const visible = new Map([...names].filter(([id]) => !hidden.has(id)));

  const gpuScope: GPUScope | null = history.GPUScope ?? host.gpu_scope ?? null;
  const gpuScopeChangedAt = history.GPUScopeChangedAt || gpuScope?.scope_changed_at || 0;
  const gpuScopeChangedInWindow = Boolean(
    gpuScopeChangedAt && gpuScopeChangedAt >= history.StartTS && gpuScopeChangedAt <= history.EndTS,
  );
  const allUnmonitored = gpuScope?.state === 'all_unmonitored';
  const cards = allUnmonitored || !host.HasAvailableNVIDIA
    ? []
    : (host.GPUs ?? []).filter(g => g.Vendor === 'NVIDIA' && g.TelemetrySupported && g.monitored !== false);
  const gpuColors = assignInstanceColors(cards.map(g => `gpu-${g.Index}`));
  const vram = allUnmonitored
    ? 0
    : gpuScope?.state === 'ok' && gpuScope.monitored_vram_bytes > 0
      ? gpuScope.monitored_vram_bytes / GB
      : cards.reduce((n, g) => n + g.TotalVRAMBytes, 0) / GB;
  const memory = host.Memory.TotalBytes / GB;
  const metrics = new Map<string, Series[]>();
  for (const s of history.Series ?? []) {
    const { ObjectType: type, ObjectID: id, Metric: metric } = s;
    const gpuCard = type === 'gpu' && cards.find(g => `${g.Index}` === id);
    if (type === 'gpu' && !gpuCard || !vram && metric.includes('vram')) continue;
    const key = `${type}.${metric}`;
    const group = metrics.get(key) ?? [];
    const scale = metric.endsWith('_bytes') ? 1 / GB : metric === 'kv_ratio' ? 100 :
      type === 'instance' && metric === 'cpu_pct' ? .01 : 1;
    const rawPoints = s.Points.map(p => ({ ts: p.TS, value: p.Missing || p.Value === null ? null : p.Value * scale }));
    const points = gpuScopeChangedInWindow && (type === 'gpu' || metric.includes('vram'))
      ? insertScopeBreak(rawPoints, gpuScopeChangedAt)
      : rawPoints;
    group.push({
      id, name: gpuCard ? `GPU ${gpuCard.Index} · ${gpuCard.Name}` : type === 'host' ? t('host') : names.get(id)!,
      machine: type !== 'instance', color: gpuCard ? gpuColors.get(`gpu-${id}`) : type === 'host' ? 'var(--ink-2)' : colorOf(id),
      step: history.StepMs, points,
    });
    metrics.set(key, group);
  }
  const machine = (metric: string) => metrics.get(`host.${metric}`)?.[0];
  const gpu = (metric: string) => metrics.get(`gpu.${metric}`) ?? [];
  const all = (metric: string) => metrics.get(`instance.${metric}`) ?? [];
  const lines = (metric: string) => all(metric).filter(s => visible.has(s.id));
  const find = (id: string, metric: string) => all(metric).find(s => s.id === id);
  const speed = (id: string) => generationSpeed(id, find(id, 'generation_speed'), data);
  const running = instances.filter(i => visible.has(i.instance.ID) && i.status.State === 'running');
  const sum = (metric: string) => {
    const values = isLive(range) ? running.map(i => latest(find(i.instance.ID, metric))) :
      lines(metric).map(latest).filter(v => v !== null);
    return values.length && values.every(v => v !== null) ? values.reduce((a, b) => a + b) : null;
  };
  const metricItems = (metric: 'generation_throughput' | 'prompt_throughput'): HeroMetricItem[] => {
    if (isLive(range)) {
      return running.map(i => ({
        id: i.instance.ID,
        name: i.instance.Config.Name,
        color: colorOf(i.instance.ID),
        managed: true,
        value: latest(find(i.instance.ID, metric)),
      }));
    }
    return lines(metric)
      .map(s => ({
        id: s.id,
        name: names.get(s.id) ?? s.id,
        color: colorOf(s.id),
        managed: managedIds.has(s.id),
        value: latest(s),
      }))
      .filter(item => item.value !== null);
  };
  const requestItems = (): HeroRequestItem[] => {
    if (isLive(range)) {
      return running.map(i => ({
        id: i.instance.ID,
        name: i.instance.Config.Name,
        color: colorOf(i.instance.ID),
        managed: true,
        processing: latest(find(i.instance.ID, 'requests_processing')),
        queued: latest(find(i.instance.ID, 'requests_queued')),
      }));
    }
    const ids = new Set<string>();
    for (const s of lines('requests_processing')) ids.add(s.id);
    for (const s of lines('requests_queued')) ids.add(s.id);
    const items: HeroRequestItem[] = [];
    for (const id of ids) {
      const processing = latest(find(id, 'requests_processing'));
      const queued = latest(find(id, 'requests_queued'));
      if (processing === null && queued === null) continue;
      items.push({
        id,
        name: names.get(id) ?? id,
        color: colorOf(id),
        managed: managedIds.has(id),
        processing,
        queued,
      });
    }
    return items;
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
  const shown = (s: Series) => s.id === other.id || visible.has(s.id);
  const ramLayers = ramParts.filter(shown), vramLayers = vramParts.filter(shown);
  const gpuUsed = gpu('vram_used_bytes').map(latest);
  const expectedGpuCount = gpuScope?.state === 'ok' && gpuScope.monitored_count > 0 ? gpuScope.monitored_count : cards.length;
  // Never fall back to boot-time host.GPUs UsedVRAMBytes when telemetry is missing or unavailable.
  const vramUsed = !vram || allUnmonitored || gpuScope?.state === 'unavailable'
    ? null
    : gpuUsed.length > 0 && gpuUsed.length === expectedGpuCount && gpuUsed.every(v => v !== null)
      ? gpuUsed.reduce((a, b) => a + b)
      : null;
  const memoryUsed = used ? latest(used) : memory ? memory - host.Memory.AvailableBytes / GB : null;
  const ttft = latencySeries(history, range, 'TTFT', visible);
  const itl = latencySeries(history, range, 'ITL', visible);
  for (const s of [...ttft, ...itl]) s.color = colorOf(s.id);
  const latencyUnavailable = Object.entries(history.LatencyUnavailable ?? {})
    .filter(([id, flag]) => flag && !hidden.has(id))
    .map(([id]) => names.get(id) ?? id);
  return {
    names, colors, colorOf, breakdownColors, speed, visible, machine, gpu, lines, find, sum,
    metricItems, requestItems,
    ttft, itl, latencyUnavailable,
    gpuScope, gpuScopeChangedAt, gpuScopeChangedInWindow,
    memory, vram, memoryUsed, vramUsed,
    ramLayers, vramLayers, parts: { memory: ramParts, vram: vramParts },
  };
}
export type Model = ReturnType<typeof dashboardModel>;

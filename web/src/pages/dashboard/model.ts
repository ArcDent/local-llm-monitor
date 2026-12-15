import type { FrameworkVersion, HostSnapshot, InstanceInfo, RangeResponse, TimeRange } from '../../api/types';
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
  if (point && history.StepMs > 2000 && point.ts < initialEndTS) {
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
  return null;
}

export function historyIDs(history: RangeResponse) {
  const ids = new Set<string>();
  for (const s of history.Series ?? []) if (s.ObjectType === 'instance') ids.add(s.ObjectID);
  for (const r of history.Requests ?? []) ids.add(r.InstanceID);
  for (const p of history.Latency ?? []) ids.add(p.InstanceID);
  return ids;
}

export function dashboardModel(data: DashboardData, hidden: Set<string>, previousColors?: Map<string, string>, colorMemory?: Map<string, string>) {
  const { history, instances, host, range } = data;
  const names = new Map(data.names);
  for (const { instance } of instances) names.set(instance.ID, instance.Config.Name);
  for (const id of historyIDs(history)) if (!names.has(id)) names.set(id, id);
  const colors = assignInstanceColors(names.keys(), previousColors, colorMemory);
  const colorOf = (id: string) => colors.get(id)!;
  const breakdownColors = (ids: string[]) => assignInstanceColors([...colors.keys(), ...ids], colors, colorMemory);
  const visible = new Map([...names].filter(([id]) => !hidden.has(id)));
  const cards = host.HasAvailableNVIDIA ? (host.GPUs ?? []).filter(g => g.Vendor === 'NVIDIA' && g.TelemetrySupported) : [];
  const gpuColors = assignInstanceColors(cards.map(g => `gpu-${g.Index}`));
  const vram = cards.reduce((n, g) => n + g.TotalVRAMBytes, 0) / GB;
  const memory = host.Memory.TotalBytes / GB;
  const metrics = new Map<string, Series[]>();
  for (const s of history.Series ?? []) {
    const { ObjectType: type, ObjectID: id, Metric: metric } = s;
    const gpu = type === 'gpu' && cards.find(g => `${g.Index}` === id);
    if (type === 'gpu' && !gpu || !vram && metric.includes('vram')) continue;
    const key = `${type}.${metric}`;
    const group = metrics.get(key) ?? [];
    const scale = metric.endsWith('_bytes') ? 1 / GB : metric === 'kv_ratio' ? 100 :
      type === 'instance' && metric === 'cpu_pct' ? .01 : 1;
    group.push({
      id, name: gpu ? `GPU ${gpu.Index} · ${gpu.Name}` : type === 'host' ? t('host') : names.get(id)!,
      machine: type !== 'instance', color: gpu ? gpuColors.get(`gpu-${id}`) : type === 'host' ? 'var(--ink-2)' : colorOf(id),
      step: history.StepMs, points: s.Points.map(p => ({ ts: p.TS, value: p.Missing || p.Value === null ? null : p.Value * scale })),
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
  const vramUsed = !vram ? null : gpuUsed.length ?
    (gpuUsed.length === cards.length && gpuUsed.every(v => v !== null) ? gpuUsed.reduce((a, b) => a + b) : null) :
    cards.reduce((n, g) => n + g.UsedVRAMBytes, 0) / GB;
  const memoryUsed = used ? latest(used) : memory ? memory - host.Memory.AvailableBytes / GB : null;
  const ttft = latencySeries(history, range, 'TTFT', visible);
  const itl = latencySeries(history, range, 'ITL', visible);
  for (const s of [...ttft, ...itl]) s.color = colorOf(s.id);
  const latencyUnavailable = Object.entries(history.LatencyUnavailable ?? {})
    .filter(([id, flag]) => flag && !hidden.has(id))
    .map(([id]) => names.get(id) ?? id);
  return { names, colors, colorOf, breakdownColors, speed, visible, machine, gpu, lines, find, sum, ttft, itl, latencyUnavailable, memory, vram, memoryUsed, vramUsed,
    ramLayers, vramLayers, parts: { memory: ramParts, vram: vramParts } };
}
export type Model = ReturnType<typeof dashboardModel>;

import { chartGroups, type ChartID } from '../../charts/catalog';
import { readAt, type Sample, type Series } from '../../charts';
import type { MessageKey } from '../../i18n';
import * as fmt from './format';
import type { Model } from './model';

/** 生成速度没有单独的开关，跟着「生成吞吐」一起显示或隐藏。 */
export type MetricID = ChartID | 'generation_speed';
interface Metric {
  id: MetricID;
  label: MessageKey;
  note: MessageKey;
  pref: ChartID;
  /** 多条曲线合成一个读数的办法。 */
  agg: 'sum' | 'max' | 'average' | 'range';
  show: (value: number | null | undefined) => string;
}
const labelOf = Object.fromEntries(chartGroups.flatMap(group => group.charts.map(chart => [chart.id, chart.label]))) as Record<ChartID, MessageKey>;
const metric = (id: ChartID, note: MessageKey, agg: Metric['agg'], show: Metric['show']): Metric => ({ id, label: labelOf[id], note, pref: id, agg, show });
export const METRICS: Metric[] = [
  metric('generation_throughput', 'noteGeneration', 'sum', fmt.rate),
  { id: 'generation_speed', label: 'speed', note: 'noteSpeed', pref: 'generation_throughput', agg: 'range', show: fmt.rate },
  metric('prompt_throughput', 'notePrompt', 'sum', fmt.rate),
  metric('requests_processing', 'noteProcessing', 'sum', fmt.count),
  metric('requests_queued', 'noteQueued', 'sum', fmt.count),
  metric('kv_ratio', 'noteKv', 'max', fmt.percent),
  metric('ttft', 'noteTtft', 'max', fmt.ms),
  metric('itl', 'noteItl', 'max', fmt.ms),
  metric('vram', 'noteEstimate', 'sum', fmt.gb),
  metric('memory', 'noteEstimate', 'sum', fmt.gb),
  metric('cpu', 'noteCpu', 'sum', fmt.cores),
  metric('gpu', 'noteGpu', 'average', fmt.percent),
  metric('power', 'notePower', 'sum', fmt.watt),
  metric('temp', 'noteTemp', 'max', fmt.degree),
];
export const metricOf = (id: MetricID) => METRICS.find(item => item.id === id)!;

/** 平时只放一张大图，三个入口各换成一组。 */
export const HOME: MetricID[] = ['ttft'];
export const PRESETS: { label: MessageKey; charts: MetricID[] }[] = [
  { label: 'presetWait', charts: ['ttft', 'requests_queued', 'prompt_throughput'] },
  { label: 'presetSlow', charts: ['generation_speed', 'itl', 'gpu'] },
  { label: 'presetVram', charts: ['vram', 'kv_ratio', 'memory'] },
];

export interface Plot { series: Series[]; stacked?: boolean; limit?: number; log?: boolean; note?: string }
export function plotOf(id: MetricID, m: Model): Plot {
  switch (id) {
    case 'kv_ratio': return { series: m.all(id), limit: 100, note: m.kvScopeNote };
    case 'ttft': return { series: m.ttft, log: true };
    case 'itl': return { series: m.itl, note: m.itlScopeNote };
    case 'vram': return { series: m.vram ? m.parts.vram : [], stacked: true, limit: m.vram };
    case 'memory': return { series: m.parts.memory, stacked: true, limit: m.memory };
    case 'cpu': return { series: m.all('cpu_pct') };
    case 'gpu': return { series: m.gpu('utilization_pct'), limit: 100 };
    case 'power': return { series: m.gpu('power_watts') };
    case 'temp': return { series: m.gpu('temperature_c') };
    default: return { series: m.all(id) };
  }
}

export const valid = (points: Sample[]) => points.filter(p => p.value !== null);
export function median(points: Sample[]): Sample | null {
  const list = [...points].sort((a, b) => a.value! - b.value!);
  return list[list.length >> 1] ?? null;
}
/** 一条曲线在某一刻的读数，ts 为空时是现在。逐请求的延迟只往前找，不会读到还没发生的请求。 */
function sampleOf(s: Series, ts: number | null): Sample | null {
  if (!s.kind) return (ts === null ? s.points.at(-1) : readAt(s, ts)[0]) ?? null;
  if (ts === null) return median(valid(s.points).slice(-5));
  if (s.kind === 'scatter') {
    const past = s.points.findLast(p => p.ts <= ts);
    return past && ts - past.ts < 90_000 ? past : null;
  }
  return s.points.find(p => p.ts <= ts && ts < p.ts + (s.step ?? 0)) ?? null;
}
/** 同一个生产实例可能又有逐请求又有每分钟分布，取离得最近的那种。 */
export function readingOf(list: Series[], ts: number | null): Sample | null {
  return list.filter(s => s.kind !== 'P95').map(s => sampleOf(s, ts)).filter((p): p is Sample => p !== null && p.value !== null).sort((a, b) => a.ts - b.ts).at(-1) ?? null;
}
export function groupByID(series: Series[]): [string, Series[]][] {
  const groups = new Map<string, Series[]>();
  for (const s of series) groups.set(s.id, [...(groups.get(s.id) ?? []), s]);
  return [...groups];
}

function combine(agg: Metric['agg'], values: number[]): number | null {
  if (!values.length) return null;
  if (agg === 'max' || agg === 'range') return Math.max(...values);
  const total = values.reduce((a, b) => a + b, 0);
  return agg === 'sum' ? total : total / values.length;
}
export interface Reading { text: string; /** 多个里挑最高的一个时写明。 */ highest: boolean }
/** 小图标题旁的读数。生成速度不能相加，写成一个范围。 */
export function summaryOf(id: MetricID, model: Model, ts: number | null): Reading {
  const { agg, show } = metricOf(id), { series } = plotOf(id, model);
  const values = groupByID(series).filter(([key, list]) => ts !== null || list[0].machine || key === 'other' || model.running.includes(key))
    .map(([, list]) => readingOf(list, ts)?.value).filter((v): v is number => typeof v === 'number');
  if (ts === null && (id === 'vram' || id === 'memory')) return { text: show(id === 'vram' ? model.vramUsed : model.memoryUsed), highest: false };
  if (agg === 'range' && values.length > 1) {
    const low = show(Math.min(...values)).replace(' tok/s', ''), high = show(Math.max(...values));
    if (`${low} tok/s` !== high) return { text: `${low}–${high}`, highest: false };
  }
  return { text: show(combine(agg, values)), highest: agg === 'max' && values.length > 1 };
}
/** 小图里的一条线：每一刻把各条曲线合成一个数，再抽到画得下的密度。 */
export function trendOf(id: MetricID, series: Series[], start: number, end: number, bins = 110): Sample[] {
  const { agg } = metricOf(id), at = new Map<number, number[]>();
  for (const s of series) if (s.kind !== 'P95') for (const p of s.points) if (p.value !== null) at.set(p.ts, [...(at.get(p.ts) ?? []), p.value]);
  const width = Math.max(1, end - start) / bins, cells = Array.from({ length: bins }, () => [] as number[]);
  for (const [ts, values] of at) cells[Math.min(bins - 1, Math.max(0, Math.floor((ts - start) / width)))].push(combine(agg, values)!);
  return cells.map((list, i) => ({ ts: start + (i + .5) * width, value: combine('average', list) }));
}

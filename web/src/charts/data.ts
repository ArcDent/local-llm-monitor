import type { RangeResponse, TimeRange } from '../api/types';
import { t } from '../i18n';
import type { Sample, Series } from './geometry';

export const isLive = (range: TimeRange) => range === '15m' || range === '1h';

const MINUTE_MS = 60000;

export function latencySeries(data: RangeResponse, range: TimeRange, metric: 'TTFT' | 'ITL', names: Map<string, string>) {
  const result: Series[] = [];
  const live = isLive(range);
  for (const [id, name] of names) {
    const requests = live ? (data.Requests?.filter(r => r.InstanceID === id) ?? []) : [];
    if (requests.length) {
      const points = requests.map(r => ({
        ts: r.FinishedTS,
        value: r[`${metric}Ms`],
        noQueue: metric === 'TTFT' && r.TTFTNoQueue,
      }));
      result.push({ id, name, points, kind: 'scatter', step: 2000 });
    }
    const distribution = data.Latency?.filter(p => p.InstanceID === id) ?? [];
    if (distribution.length) for (const kind of ['P50', 'P95'] as const) {
      const lowerBoundKey = `${metric}${kind}LowerBound` as const;
      const points = distribution.map(p => ({
        ts: p.TS,
        value: p[`${metric}${kind}`],
        noQueue: metric === 'TTFT' && p.TTFTNoQueue,
        ...(p[lowerBoundKey] ? { lowerBound: true } : {}),
      }));
      result.push({ id, name, kind, points, step: Math.max(MINUTE_MS, data.StepMs) });
    }
  }
  return result;
}

export function tableRows(series: Series[]) {
  const rows = new Map<number, Sample[][]>();
  series.forEach(({ points }, i) => {
    for (const point of points) {
      let row = rows.get(point.ts);
      if (!row) {
        row = series.map(() => []);
        rows.set(point.ts, row);
      }
      row[i].push(point);
    }
  });
  return [...rows].sort(([a], [b]) => a - b).map(([ts, cells]) => ({ ts, cells }));
}

export function readAt(series: Series, ts: number, tolerance = series.kind ? 0 : (series.step ?? 0) / 2): Sample[] {
  const { points } = series;
  let low = 0, high = points.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (points[mid].ts < ts) low = mid + 1;
    else high = mid;
  }
  if (low && (!points[low] || ts - points[low - 1].ts <= points[low].ts - ts)) low--;
  const time = points[low]?.ts;
  if (time === undefined || Math.abs(time - ts) > tolerance) return [];
  while (low && points[low - 1].ts === time) low--;
  let end = low + 1;
  while (points[end]?.ts === time) end++;
  return points.slice(low, end);
}

export function formatSample(p?: Omit<Sample, 'ts'>) {
  if (p?.value == null) return t('unavailable');
  const number = +p.value.toFixed(2);
  const prefix = `${p.estimated ? '≈' : ''}${p.lowerBound ? '≥' : ''}`;
  return `${prefix}${number}${p.noQueue ? ` ${t('noQueue')}` : ''}`;
}

const pad = (n: number) => String(n).padStart(2, '0');
export function timeLabel(ts: number, range: TimeRange, tick = false) {
  const d = new Date(ts);
  const day = `${d.getMonth() + 1}/${d.getDate()}`;
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (tick) return range === '7d' || range === '30d' ? day : clock;
  if (!isLive(range)) return `${day} ${clock}`;
  return `${clock}:${pad(d.getSeconds())}`;
}

export function timeTicks(start: number, end: number, range: TimeRange) {
  const times: number[] = [];
  if (range === '7d' || range === '30d') {
    const d = new Date(start);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() + 1);
    while (+d <= end) {
      times.push(+d);
      d.setDate(d.getDate() + (range === '7d' ? 1 : 5));
    }
  } else {
    const every = { '15m': 3, '1h': 10, '24h': 180 }[range] * 60000;
    const offset = new Date(start).getTimezoneOffset() * 60000;
    for (let ts = Math.ceil((start - offset) / every) * every + offset; ts <= end; ts += every) times.push(ts);
  }
  return times;
}

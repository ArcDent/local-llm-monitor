export interface Sample {
  ts: number;
  value: number | null;
  noQueue?: boolean;
  estimated?: boolean;
}
export interface Series {
  id: string;
  name: string;
  points: Sample[];
  kind?: 'scatter' | 'P50' | 'P95';
  color?: string;
  machine?: boolean;
  step?: number;
}
export type Scale = (value: number) => number;

export function instanceColor(id: string) {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
  return `var(--s${((hash ^ (hash >>> 8)) & 7) + 1})`;
}

export function placeLabels(ys: number[], min: number, max: number, gap = 14) {
  if ((ys.length - 1) * gap > max - min) return [];
  const order = ys.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y);
  const output: number[] = [];
  let next = min;
  for (const { y, i } of order) {
    output[i] = Math.max(y, next);
    next = output[i] + gap;
  }
  next = max;
  for (const { i } of order.reverse()) {
    output[i] = Math.min(output[i], next);
    next = output[i] - gap;
  }
  return output;
}

export function stackLayers(layers: Sample[][]) {
  const totals = new Map<number, number>();
  return layers.map(points => points.map(p => {
    const base = totals.get(p.ts) ?? 0;
    const value = p.value === null ? null : p.value + base;
    if (value !== null) totals.set(p.ts, value);
    return { ...p, base, value };
  }));
}

export function linePath(points: Sample[], x: Scale, y: Scale, maxGap = Infinity) {
  let d = '', last = -Infinity;
  for (const p of points) {
    if (p.value === null) { last = -Infinity; continue; }
    const move = last === -Infinity || p.ts - last > maxGap;
    d += `${move ? 'M' : 'L'}${+x(p.ts).toFixed(1)} ${+y(p.value).toFixed(1)}`;
    last = p.ts;
  }
  return d;
}

export function areaPath(points: (Sample & { base: number })[], x: Scale, y: Scale, maxGap = Infinity) {
  let d = '', start = 0;
  for (let i = 0; i < points.length; i++) {
    if (points[i].value === null) { start = i + 1; continue; }
    const next = points[i + 1];
    if (next && next.value !== null && next.ts - points[i].ts <= maxGap) continue;
    const run = points.slice(start, i + 1);
    d += linePath(run, x, y);
    for (const p of run.reverse()) d += `L${+x(p.ts).toFixed(1)} ${+y(p.base).toFixed(1)}`;
    d += 'Z';
    start = i + 1;
  }
  return d;
}

export function axisScale(layers: Sample[][], top: number, bottom: number, log = false, limit = 0) {
  let lo = Infinity, hi = limit;
  for (const layer of layers) for (const { value } of layer) {
    if (value === null) continue;
    if (value > 0) lo = Math.min(lo, value);
    hi = Math.max(hi, value);
  }
  const ticks: number[] = [];
  if (log) {
    const min = Number.isFinite(lo) ? Math.floor(Math.log10(lo / 1.15)) : 0;
    const max = Math.max(min + 1, Math.ceil(Math.log10(hi * 1.15)));
    const y = (v: number) => bottom - ((v > 0 ? Math.log10(v) : min) - min) / (max - min) * (bottom - top);
    for (let i = min; i <= max; i++) {
      for (const factor of max - min <= 2 && i < max ? [1, 2, 5] : [1]) ticks.push(factor * 10 ** i);
    }
    return { y, ticks };
  }
  const raw = Math.max(1, hi * (limit ? 1 : 1.06)) / 4;
  const unit = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].find(v => v * unit >= raw)! * unit;
  const max = Math.ceil(raw * 4 / step) * step;
  for (let n = 0; n * step <= max; n++) ticks.push(n * step);
  return { y: (v: number) => bottom - v / max * (bottom - top), ticks };
}

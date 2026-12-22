export interface Sample {
  ts: number;
  value: number | null;
  noQueue?: boolean;
  estimated?: boolean;
  lowerBound?: boolean;
}
export interface Series {
  id: string;
  name: string;
  points: Sample[];
  kind?: 'scatter' | 'P50' | 'P95';
  color?: string;
  machine?: boolean;
  step?: number;
  scopeTag?: string;
}
export type Scale = (value: number) => number;

const slotCount = 12;
function preferredSlot(id: string) {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
  return ((hash ^ (hash >>> 12)) >>> 0) % slotCount;
}

const slotColor = (slot: number) => `var(--c${slot + 1})`;
export function instanceColor(id: string) {
  return slotColor(preferredSlot(id));
}

export function assignInstanceColors(ids: Iterable<string>, previous?: ReadonlyMap<string, string>, memory?: ReadonlyMap<string, string>) {
  const ordered = [...new Set(ids)].sort();
  const colors = new Map<string, string>();
  const used = new Set<string>();
  // Keep visible colors first; a returning instance can reclaim only a free color.
  for (const palette of [previous, memory]) {
    if (!palette) continue;
    for (const id of ordered) {
      const color = palette.get(id);
      if (!color || used.has(color) || colors.has(id)) continue;
      colors.set(id, color);
      used.add(color);
    }
  }
  let overflow = 0;
  for (const id of ordered) {
    if (colors.has(id)) continue;
    const start = preferredSlot(id);
    let color = '';
    for (let offset = 0; offset < slotCount; offset++) {
      color = slotColor((start + offset) % slotCount);
      if (!used.has(color)) break;
    }
    while (used.has(color)) {
      const hue = (++overflow * 137.50776405) % 360;
      color = `light-dark(hsl(${hue.toFixed(5)} 70% 34%), hsl(${hue.toFixed(5)} 70% 72%))`;
    }
    used.add(color);
    colors.set(id, color);
  }
  return colors;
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

/** 从 0 到不小于 max 的整齐刻度。 */
export function niceTicks(max: number, count = 4) {
  const raw = max / count, unit = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].find(v => v * unit >= raw)! * unit;
  return Array.from({ length: Math.ceil(max / step) + 1 }, (_, n) => n * step);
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
  ticks.push(...niceTicks(Math.max(1, hi * (limit ? 1 : 1.06))));
  const max = ticks.at(-1)!;
  return { y: (v: number) => bottom - v / max * (bottom - top), ticks };
}

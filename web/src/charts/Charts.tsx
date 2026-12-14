import type { Signal } from '@preact/signals';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { TimeRange } from '../api/types';
import { t } from '../i18n';
import { areaPath, axisScale, instanceColor, linePath, stackLayers } from './geometry';
import type { Sample, Scale, Series } from './geometry';
import { formatSample, readAt, tableRows, timeLabel, timeTicks } from './data';
import './charts.css';

export interface ChartFrame {
  start: number;
  end: number;
  range: TimeRange;
  focus?: string | null;
  cursor: Signal<number | null>;
  table?: boolean;
}
export interface ChartProps {
  frame: ChartFrame;
  title: string;
  unit: string;
  series: Series[];
  stacked?: boolean;
  area?: boolean;
  limit?: number;
  log?: boolean;
}
const color = (s: Series) => s.color ?? instanceColor(s.id);
const label = (s: Series) => s.kind && s.kind !== 'scatter' ? `${s.name} ${s.kind}` : s.name;
const dim = (s: Series, frame: ChartFrame) => frame.focus && !s.machine && s.id !== frame.focus ? 'dim' : '';
const values = (points: Sample[]) => points.length ? points.map(formatSample).join(' / ') : t('unavailable');
const top = 12, bottom = 142, height = 164, left = 46;

function pointAt(frame: ChartFrame, series: Series[], ratio: number, width: number) {
  const span = frame.end - frame.start;
  const time = frame.start + Math.max(0, Math.min(1, ratio)) * span;
  let nearest = Infinity, snap = Math.round(time);
  for (const s of series) {
    const tolerance = s.kind === 'scatter' ? 8 * span / width : s.step ?? 0;
    const p = readAt(s, time, tolerance)[0];
    if (p && Math.abs(p.ts - time) < nearest) {
      nearest = Math.abs(p.ts - time);
      snap = p.ts;
    }
  }
  frame.cursor.value = snap;
}

export function Sparkline({ series, frame }: { series: Series; frame?: ChartFrame }) {
  const { points, step } = series;
  const start = frame?.start ?? points[0]?.ts ?? 0;
  const span = (frame?.end ?? points.at(-1)?.ts ?? start) - start || 1;
  const x = (ts: number) => (ts - start) / span * 72;
  const { y } = axisScale([points], 1, 17);
  const cursor = frame?.cursor.value;
  const move = (e: MouseEvent) => {
    const box = (e.currentTarget as SVGElement).getBoundingClientRect();
    if (frame) pointAt(frame, [series], (e.clientX - box.left) / (box.width || 72), 72);
  };
  const leave = () => { if (frame) frame.cursor.value = null; };
  return <svg class="spark" viewBox="0 0 72 18" width="72" height="18" aria-hidden="true"
    onMouseMove={move} onMouseEnter={move} onMouseLeave={leave} onPointerMove={move} onPointerLeave={leave}>
    <path class="ln" stroke={color(series)} d={linePath(points, x, y, step && step * 1.5)} />
    {cursor != null && <line x1={x(cursor)} x2={x(cursor)} y1="0" y2="18" stroke="var(--ink-2)" />}
  </svg>;
}

export interface Segment { name: string; color: string; value: number | null; dim?: boolean }
export function SegmentBar({ parts, total, tall }: { parts: Segment[]; total: number; tall?: boolean }) {
  let start = 0;
  return <svg class="segbar" width="100%" height={tall ? 28 : 8} aria-hidden="true">
    {parts.map(part => {
      if (!part.value || total <= 0) return null;
      const x = start;
      const width = part.value / total * 100;
      start += width;
      return <g class={part.dim ? 'dim' : ''}><rect x={`${x}%`} width={`${width}%`} height="100%" rx="4" fill={part.color} />
        {tall && width > Math.max(20, part.name.length * 2.5) &&
          <text x={`${x + width / 2}%`} y="18" text-anchor="middle">{part.name}</text>}
      </g>;
    })}
  </svg>;
}

export function TimeAxis({ frame, x, right }: { frame: ChartFrame; x: Scale; right: number }) {
  let previous = left - 30;
  return <g class="time-axis">{timeTicks(frame.start, frame.end, frame.range).map(ts => {
    const pos = x(ts);
    if (pos < previous + 46 || pos > right - 16) return null;
    previous = pos;
    return <text x={pos} y={height - 5} class="tick" text-anchor="middle">{timeLabel(ts, frame.range, true)}</text>;
  })}</g>;
}

export function ChartTable({ series, frame, title }: ChartProps) {
  return <div class="chart-table"><table class="tbl" aria-label={title}>
    <thead><tr><th>{t('time')}</th>{series.map(s => <th>{label(s)}</th>)}</tr></thead>
    <tbody>{tableRows(series).map(row => <tr>
      <td>{timeLabel(row.ts, frame.range)}</td>
      {row.cells.map((cell, i) => <td class={dim(series[i], frame)}>{values(cell)}</td>)}
    </tr>)}</tbody>
  </table></div>;
}

function Cursor({ frame, series, x, y, stacked }: ChartProps & { x: Scale; y: Scale }) {
  const ts = frame.cursor.value;
  if (ts === null) return null;
  let base = 0;
  return <g class="crosshair">
    <line x1={x(ts)} x2={x(ts)} y1={top} y2={bottom} stroke="var(--ink-2)" />
    {series.map(s => readAt(s, ts).map(p => {
      if (p.value === null) return null;
      const cy = y(base + p.value);
      if (stacked) base += p.value;
      return <circle class={`dot ${dim(s, frame)}`} cx={x(ts)} cy={cy} r="4" fill={color(s)} />;
    }))}
  </g>;
}

function Readout({ frame, series }: ChartProps) {
  const ts = frame.cursor.value;
  if (ts === null) return null;
  return <div class="readout" style={ts > (frame.start + frame.end) / 2 ? { left: 4 } : { right: 4 }}>
    <time>{timeLabel(ts, frame.range)}</time>
    {series.map(s => <div><i class="key" style={{ background: color(s) }} />{label(s)}
      <b>{values(readAt(s, ts))}</b></div>)}
  </div>;
}

function Plot(props: ChartProps) {
  const { frame, title, series, stacked, area, log, limit } = props;
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(560);
  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(220, entry.contentRect.width)));
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);
  const layers = series.map(s => s.points);
  const fills = stacked ? stackLayers(layers) : area ? layers.map(p => stackLayers([p])[0]) : null;
  const { y, ticks } = axisScale(fills ?? layers, top, bottom, log, limit);
  const curves = series.map((s, i) => ({ s, points: fills?.[i] ?? s.points, fill: fills?.[i] }));
  const right = width - 12;
  const x = (ts: number) => left + (ts - frame.start) / (frame.end - frame.start) * (right - left);
  function move(e: MouseEvent) {
    const rect = box.current!.getBoundingClientRect();
    const px = (e.clientX - rect.left) * width / (rect.width || width);
    pointAt(frame, series, (px - left) / (right - left), right - left);
  }
  const leave = () => { frame.cursor.value = null; };
  return <div class="chart" ref={box}>
    <svg class="plot" role="img" aria-label={title} viewBox={`0 0 ${width} ${height}`} width="100%" height={height}
      onMouseMove={move} onMouseEnter={move} onMouseLeave={leave}
      onPointerEnter={move} onPointerMove={move} onPointerLeave={leave}>
      {ticks.map(v => <g>
        <line x1={left} x2={right} y1={y(v)} y2={y(v)} stroke={v ? 'var(--grid)' : 'var(--axis)'} />
        <text class="tick" x={left - 7} y={y(v) + 4} text-anchor="end">{+v.toPrecision(4)}</text>
      </g>)}
      <TimeAxis frame={frame} x={x} right={right} />
      {curves.sort((a, b) => Number(a.s.id === frame.focus) - Number(b.s.id === frame.focus)).map(({ s, points, fill }) => {
        const gap = s.step ? s.step * 1.5 : Infinity;
        const scatter = s.kind === 'scatter';
        return <g class={dim(s, frame)} data-series={s.id}>
          {fill && <path class="stack-fill" fill={color(s)} d={areaPath(fill, x, y, gap)} />}
          {!scatter && <path class="ln" stroke={color(s)} stroke-dasharray={s.kind === 'P95' ? '5 3' : undefined}
            stroke-width={s.id === frame.focus ? 2.8 : 2} d={linePath(points, x, y, gap)} />}
          {points.map((p, i) => {
            if (p.value === null) return null;
            const isolated = (points[i - 1]?.value == null || p.ts - points[i - 1].ts > gap) &&
              (points[i + 1]?.value == null || points[i + 1].ts - p.ts > gap);
            if (!scatter && !isolated && !p.noQueue) return null;
            return <circle class={scatter ? 'request' : ''} r={scatter ? 3.6 : 2.3} cx={x(p.ts)} cy={y(p.value)}
              stroke={color(s)} stroke-width="1.6" fill={p.noQueue ? 'var(--surface)' : color(s)}>
              <title>{label(s)} {formatSample(p)}</title></circle>;
          })}
        </g>;
      })}
      {stacked && !!limit && <g>
        <line x1={left} x2={right} y1={y(limit)} y2={y(limit)} stroke="var(--ink-2)" stroke-dasharray="6 4" />
        <text class="tick" x={right} y={y(limit) - 4} text-anchor="end">{t('capacity', { value: +limit.toFixed(1) })}</text>
      </g>}
      <Cursor {...props} x={x} y={y} />
    </svg>
    <Readout {...props} />
  </div>;
}

export function ChartCard(props: ChartProps) {
  const { series, title, frame, unit, log } = props;
  const [table, setTable] = useState(frame.table ?? false);
  useLayoutEffect(() => setTable(frame.table ?? false), [frame.table]);
  const available = series.some(s => s.points.some(p => p.value !== null));
  return <section class="card chart-card" aria-label={title}>
    <div class="card-h"><h3>{title} <span>{unit}{log && ` · ${t('log')}`}</span></h3>
      <button class="view-btn" aria-pressed={table} onClick={() => { frame.cursor.value = null; setTable(!table); }}>{t(table ? 'plot' : 'table')}</button>
    </div>
    {!table && available && <div class="legend">{series.map(s => <span class={dim(s, frame)}>
      <i class={`key ${s.kind === 'P95' ? 'dash' : ''}`} style={{ color: color(s) }} />{label(s)}
      {s.points.some(p => p.noQueue) && <strong>○ {t('noQueue')}</strong>}
    </span>)}</div>}
    {table && series.some(s => s.points.length) ? <ChartTable {...props} /> :
      available ? <Plot {...props} /> : <div class="no-data">{t('unavailable')}</div>}
  </section>;
}

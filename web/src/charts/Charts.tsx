import type { Signal } from '@preact/signals';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { TimeRange } from '../api/types';
import { t } from '../i18n';
import { canAnimateInBrowser } from '../components/motion';
import { areaPath, axisScale, instanceColor, linePath, stackLayers } from './geometry';
import type { Sample, Scale, Series } from './geometry';
import { formatSample, readAt, tableRows, timeLabel, timeTicks } from './data';
import {
  createMultiSeriesMorphController,
  extractContinuousBand,
  extractContinuousPoints,
  pointsToNormalizedCubicSegs,
  type MultiSeriesMorphController,
  type SeriesMorphItem,
} from './motion';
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

const COMPACT_SERIES_THRESHOLD = 8;
const READOUT_VIEWPORT_MARGIN = 12;
const READOUT_COMPACT_MAX_H = 260;

function Readout({ frame, series, x, width, containerRef }: ChartProps & {
  x: Scale;
  width: number;
  containerRef: { current: HTMLDivElement | null };
}) {
  const ts = frame.cursor.value;
  const compact = series.length > COMPACT_SERIES_THRESHOLD;
  const elRef = useRef<HTMLDivElement>(null);
  const readoutRef = useRef<HTMLDivElement>(null);
  const trackingRef = useRef(false);
  const rafRef = useRef(0);

  useLayoutEffect(() => {
    if (rafRef.current) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }
    const el = elRef.current;
    const readout = readoutRef.current;
    if (ts === null || !el) {
      trackingRef.current = false;
      return;
    }
    const cx = x(ts);
    const tipW = el.offsetWidth || (compact ? 320 : 168);
    const preferRight = cx + 12 + tipW <= width - 4;
    const rawX = preferRight ? cx + 12 : cx - tipW - 12;
    let clampedX = Math.max(4, Math.min(Math.max(4, width - tipW - 4), rawX));

    let offsetY = 0;
    let above = false;
    const chartRect = containerRef.current?.getBoundingClientRect();
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;

    if (readout) {
      if (compact) {
        const cappedMaxH = Math.max(120, Math.min(READOUT_COMPACT_MAX_H, vh - READOUT_VIEWPORT_MARGIN * 2));
        readout.style.maxHeight = `${Math.round(cappedMaxH)}px`;
      } else {
        readout.style.maxHeight = '';
      }
    }

    if (chartRect && chartRect.width > 0 && chartRect.height > 0) {
      if (tipW > width - 8) {
        const minViewportX = READOUT_VIEWPORT_MARGIN - chartRect.left;
        const maxViewportX = vw - READOUT_VIEWPORT_MARGIN - tipW - chartRect.left;
        if (maxViewportX >= minViewportX) {
          clampedX = Math.max(minViewportX, Math.min(maxViewportX, rawX));
        }
      }

      const rawTipH = readout?.offsetHeight || el.offsetHeight || 0;
      if (rawTipH > 0) {
        const maxAllowedH = Math.max(120, vh - READOUT_VIEWPORT_MARGIN * 2);
        const effH = Math.min(rawTipH, compact ? Math.min(READOUT_COMPACT_MAX_H, maxAllowedH) : maxAllowedH);
        if (readout && rawTipH > maxAllowedH) {
          readout.style.maxHeight = `${Math.round(maxAllowedH)}px`;
        }
        const defaultTop = chartRect.top + 4;
        const bottomEdge = vh - READOUT_VIEWPORT_MARGIN;
        let targetTop = defaultTop;

        if (defaultTop + effH > bottomEdge) {
          const aboveTop = chartRect.top - 8 - effH;
          if (aboveTop >= READOUT_VIEWPORT_MARGIN) {
            targetTop = aboveTop;
            above = true;
          } else {
            targetTop = Math.max(READOUT_VIEWPORT_MARGIN, bottomEdge - effH);
            above = targetTop < defaultTop;
          }
        } else if (effH > chartRect.height - 4) {
          targetTop = Math.max(READOUT_VIEWPORT_MARGIN, chartRect.bottom - effH);
          above = targetTop < defaultTop;
        }
        offsetY = Math.round(targetTop - defaultTop);
      }
    }

    el.classList.toggle('is-above', above);
    const yStr = offsetY === 0 ? '0' : `${offsetY}px`;
    el.style.transform = `translate3d(${Math.round(clampedX)}px, ${yStr}, 0)`;

    if (!trackingRef.current) {
      el.classList.remove('is-tracking');
      if (canAnimateInBrowser(el)) {
        rafRef.current = window.requestAnimationFrame(() => {
          rafRef.current = 0;
          trackingRef.current = true;
          el.classList.add('is-tracking');
        });
      } else {
        trackingRef.current = true;
      }
    } else {
      el.classList.add('is-tracking');
    }
  }, [ts, x, width, series, compact, containerRef]);

  useEffect(() => () => {
    if (rafRef.current) window.cancelAnimationFrame(rafRef.current);
  }, []);

  if (ts === null) return null;
  return <div ref={elRef} class={`readout-position${compact ? ' is-compact' : ''}`}>
    <div ref={readoutRef} class={`readout is-open${compact ? ' is-compact-grid' : ''}`}>
      <time>{timeLabel(ts, frame.range)}</time>
      {series.map(s => <div><i class="key" style={{ background: color(s) }} /><span>{label(s)}</span>
        <b>{values(readAt(s, ts))}</b></div>)}
    </div>
  </div>;
}

function Plot(props: ChartProps) {
  const { frame, title, series, stacked, area, log, limit } = props;
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(560);
  const prevWidthRef = useRef(560);
  const morphRef = useRef<MultiSeriesMorphController | null>(null);
  if (!morphRef.current) morphRef.current = createMultiSeriesMorphController();
  const pathRefs = useRef(new Map<string, { line: SVGPathElement | null; area: SVGPathElement | null }>());

  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.max(220, entry.contentRect.width)));
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);

  useEffect(() => () => morphRef.current?.cancel(), []);

  const layers = series.map(s => s.points);
  const fills = stacked ? stackLayers(layers) : area ? layers.map(p => stackLayers([p])[0]) : null;
  const { y, ticks } = axisScale(fills ?? layers, top, bottom, log, limit);
  const right = width - 12;
  const spanX = Math.max(1, right - left);
  const x = (ts: number) => left + (ts - frame.start) / (frame.end - frame.start) * (right - left);

  const curves = series.map((s, i) => {
    const points = fills?.[i] ?? s.points;
    const fill = fills?.[i];
    const gap = s.step ? s.step * 1.5 : Infinity;
    const scatter = s.kind === 'scatter';
    const key = `${s.id}:${s.kind ?? ''}`;
    return {
      s,
      key,
      points,
      fill,
      gap,
      scatter,
      finalLineD: scatter ? '' : linePath(points, x, y, gap),
      finalAreaD: fill ? areaPath(fill, x, y, gap) : '',
    };
  });

  useLayoutEffect(() => {
    const resized = prevWidthRef.current !== width;
    prevWidthRef.current = width;
    const items: SeriesMorphItem[] = [];
    for (const c of curves) {
      if (c.scatter) continue;
      const refs = pathRefs.current.get(c.key);
      if (!refs?.line && !refs?.area) continue;
      let nextTopSegs = null;
      let nextBaseSegs = null;
      if (c.fill && stacked) {
        const band = extractContinuousBand(c.fill, x, y, c.gap);
        if (band) {
          nextTopSegs = pointsToNormalizedCubicSegs(band.top, bottom, { leftX: left, spanX });
          nextBaseSegs = pointsToNormalizedCubicSegs(band.base, bottom, { leftX: left, spanX });
        }
      } else {
        const pts = extractContinuousPoints(c.points, x, y, c.gap);
        if (pts) {
          nextTopSegs = pointsToNormalizedCubicSegs(pts, bottom, { leftX: left, spanX });
        }
      }
      items.push({
        key: c.key,
        lineEl: refs.line,
        areaEl: refs.area,
        nextTopSegs,
        nextBaseSegs,
        finalLineD: c.finalLineD,
        finalAreaD: c.finalAreaD,
      });
    }
    morphRef.current?.morphSeries({
      containerEl: box.current,
      items,
      leftX: left,
      spanX,
      bottomY: bottom,
      skipMorph: resized,
    });
  }, [series, frame.start, frame.end, frame.range, width, stacked, area, log, limit]);

  function setSeriesPathRef(key: string, kind: 'line' | 'area', el: SVGPathElement | null) {
    let rec = pathRefs.current.get(key);
    if (!rec) {
      if (!el) return;
      rec = { line: null, area: null };
      pathRefs.current.set(key, rec);
    }
    rec[kind] = el;
    if (!rec.line && !rec.area) {
      pathRefs.current.delete(key);
    }
  }

  function move(e: MouseEvent) {
    const rect = box.current!.getBoundingClientRect();
    const px = (e.clientX - rect.left) * width / (rect.width || width);
    pointAt(frame, series, (px - left) / (right - left), right - left);
  }
  function isInCompactReadout(target: EventTarget | null) {
    return target instanceof Node && Boolean(box.current?.querySelector('.readout.is-compact-grid')?.contains(target));
  }
  function leaveChart(e: MouseEvent | PointerEvent) {
    const related = e.relatedTarget;
    if (related instanceof Node && box.current?.contains(related)) return;
    if (isInCompactReadout(related)) return;
    frame.cursor.value = null;
  }
  function leavePlot(e: MouseEvent | PointerEvent) {
    if (isInCompactReadout(e.relatedTarget)) return;
    if (e.relatedTarget instanceof Node && box.current?.contains(e.relatedTarget)) return;
    frame.cursor.value = null;
  }
  return <div class="chart" ref={box} onMouseLeave={leaveChart} onPointerLeave={leaveChart}>
    <svg class="plot" role="img" aria-label={title} viewBox={`0 0 ${width} ${height}`} width="100%" height={height}
      onMouseMove={move} onMouseEnter={move} onMouseLeave={leavePlot}
      onPointerEnter={move} onPointerMove={move} onPointerLeave={leavePlot}>
      {ticks.map(v => <g>
        <line x1={left} x2={right} y1={y(v)} y2={y(v)} stroke={v ? 'var(--grid)' : 'var(--axis)'} />
        <text class="tick" x={left - 7} y={y(v) + 4} text-anchor="end">{+v.toPrecision(4)}</text>
      </g>)}
      <TimeAxis frame={frame} x={x} right={right} />
      {curves.sort((a, b) => Number(a.s.id === frame.focus) - Number(b.s.id === frame.focus)).map(({ s, key, points, fill, gap, scatter, finalLineD, finalAreaD }) => {
        return <g key={key} class={dim(s, frame)} data-series={s.id}>
          {fill && <path ref={el => setSeriesPathRef(key, 'area', el)} class="stack-fill" fill={color(s)} d={finalAreaD} />}
          {!scatter && <path ref={el => setSeriesPathRef(key, 'line', el)} class="ln" stroke={color(s)} stroke-dasharray={s.kind === 'P95' ? '5 3' : undefined}
            stroke-width={s.id === frame.focus ? 2.8 : 2} d={finalLineD} />}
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
    <Readout {...props} x={x} width={width} containerRef={box} />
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

import type { ReadonlySignal } from '@preact/signals';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { TimeRange } from '../../api/types';
import { areaPath, axisScale, formatSample, isLive, linePath, stackLayers, tableRows, timeLabel, type Sample, type Series } from '../../charts';
import { t } from '../../i18n';
import type { Model } from './model';
import { groupByID, metricOf, plotOf, readingOf, summaryOf, trendOf, type MetricID } from './metrics';

export interface Frame { start: number; end: number; range: TimeRange; /** 时间轴的宽度。 */ width: number }
export interface View {
  model: Model;
  frame: Frame;
  focus: string | null;
  hidden: ReadonlySet<string>;
  /** 指针或定格所在的时刻，空表示现在。 */
  at: ReadonlySignal<number | null>;
  /** 生产实例多时图例只写序号。 */
  shortName: (id: string) => string;
}

const p1 = (v: number) => +v.toFixed(1);
/* 单独一个采样点画不成线，补一个极短的横划，圆头笔触会画成一个点。 */
const dotted = (d: string) => d.replace(/M([^MLZ]+)(?=M|$)/g, 'M$1h.01');
const dimmed = (id: string, focus: string | null) => (focus && id !== focus ? ' dim' : '');
const isHidden = (s: Series, hidden: ReadonlySet<string>) => !s.machine && hidden.has(s.id);

/** 隐藏的生产实例并进「其他」，叠起来的总高度不变。 */
function stackOf(series: Series[], hidden: ReadonlySet<string>): Series[] {
  const base = series.find(s => s.id === 'other'), away = series.filter(s => isHidden(s, hidden)), sum = new Map<number, number>();
  for (const s of base ? [base, ...away] : away) for (const { ts, value } of s.points) if (value !== null) sum.set(ts, (sum.get(ts) ?? 0) + value);
  const rest = series.filter(s => s !== base && !isHidden(s, hidden)), first = base ?? away[0];
  if (!first) return rest;
  return [{ ...first, id: 'other', color: 'var(--other)', points: first.points.map(p => ({ ts: p.ts, value: p.value === null && !sum.has(p.ts) ? null : sum.get(p.ts) ?? 0 })) }, ...rest];
}

function Keys({ id, view, onFocus, onToggle }: { id: MetricID; view: View; onFocus: (id: string) => void; onToggle: (id: string) => void }) {
  const { model, hidden, focus, at, shortName } = view, { show } = metricOf(id), ts = at.value;
  return <>{groupByID(plotOf(id, model).series).map(([key, list]) => {
    const [s] = list, p = readingOf(list, ts), off = isHidden(s, hidden), text = `${p?.lowerBound ? '≥' : ''}${show(p?.value)}`;
    if (s.machine || key === 'other') return <span key={key} class="key" style={{ '--c': s.color }}><i /><span>{s.name}</span><b>{text}</b></span>;
    return <span key={key} class="key-item">
      <button type="button" class={`key${dimmed(key, focus)}${off ? ' off' : ''}`} style={{ '--c': s.color }} aria-pressed={focus === key} title={s.name} onClick={e => (e.shiftKey ? onToggle(key) : onFocus(key))}>
        <i /><span>{shortName(key)}</span>{s.scopeTag && <em class="scope-tag">{s.scopeTag}</em>}<b>{text}</b></button>
      <button type="button" class="key-eye" aria-pressed={off} aria-label={t(off ? 'curveShow' : 'curveHide', { name: s.name })} onClick={() => onToggle(key)}>{t(off ? 'show' : 'hide')}</button></span>;
  })}</>;
}

interface MainProps { id: MetricID; view: View; onFocus: (id: string) => void; onToggle: (id: string) => void; onShowAll: () => void; onRemove?: () => void }

export function MainPlot({ id, view, onFocus, onToggle, onShowAll, onRemove }: MainProps) {
  const { model, frame: { start, end, range, width: W }, focus, hidden } = view;
  const box = useRef<HTMLDivElement>(null), [H, setH] = useState(150);
  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => { if (entry.contentRect.height) setH(entry.contentRect.height); });
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);
  const { label, show } = metricOf(id), { series, stacked, limit, log, note } = plotOf(id, model), name = t(label);
  const drawn = stacked ? stackOf(series, hidden) : series.filter(s => !isHidden(s, hidden)), fills = stacked ? stackLayers(drawn.map(s => s.points)) : null;
  const { y, ticks } = axisScale(fills ?? drawn.map(s => s.points), 10, H - 4, log, limit);
  const x = (ts: number) => (ts - start) / Math.max(1, end - start) * W;
  const shown = log && ticks.length > (H - 14) / 18 ? ticks.filter(v => Number.isInteger(Math.log10(v))) : ticks.length > 3 && H < 130 ? ticks.filter((_, i) => !(i % 2)) : ticks;
  const gapOf = (s: Series) => (s.step ? s.step * 1.5 : Infinity);
  const spread = drawn.filter(s => s.kind === 'P50');
  const point = (s: Series, p: Sample) => ({ 'data-tip': 'point', 'data-metric': id, 'data-id': s.id, 'data-ts': p.ts, tabIndex: -1 });

  function curves(s: Series, i: number) {
    const dim = dimmed(s.machine || s.id === 'other' ? '' : s.id, s.machine ? null : focus), key = `${s.id}:${s.kind ?? ''}`, color = s.color!;
    if (s.kind === 'P95') return null;
    if (s.kind === 'scatter') return <g key={key} data-series={s.id}>{s.points.map(p => p.value !== null && <circle class={`pt${dim}${p.noQueue ? ' hollow' : ''}`} cx={p1(x(p.ts))} cy={p1(y(p.value))} r="5" style={{ '--c': color }} {...point(s, p)} />)}</g>;
    if (s.kind === 'P50') {
      const high = drawn.find(o => o.id === s.id && o.kind === 'P95'), step = s.step ?? 0, wide = x(start + step) > 7;
      const top = new Map(high?.points.map(p => [p.ts, p.value]));
      if (wide) return <g key={key} data-series={s.id}>{s.points.map(p => {
        if (p.value === null) return null;
        const at = p1(x(p.ts + step / 2) + (spread.indexOf(s) - (spread.length - 1) / 2) * 4), low = p1(y(p.value)), up = p1(y(top.get(p.ts) ?? p.value));
        return <g class={`bar${dim}`} stroke={color} {...point(s, p)}><path d={`M${at} ${low}V${up}`} stroke-width="1.5" /><path d={`M${at - 5} ${low}h10`} stroke-width="3" />
          <rect class="hit" stroke="none" x={at - 8} y={up - 6} width="16" height={Math.max(12, low - up + 12)} /></g>;
      })}</g>;
      const band = s.points.map(p => ({ ts: p.ts, base: p.value ?? 0, value: p.value === null ? null : top.get(p.ts) ?? p.value }));
      return <g key={key} data-series={s.id}><path class={`band${dim}`} fill={color} d={areaPath(band, x, y, gapOf(s))} /><path class={`curve${dim}`} stroke={color} d={dotted(linePath(s.points, x, y, gapOf(s)))} /></g>;
    }
    const layer = fills?.[i];
    return <g key={key} data-series={s.id}>{layer && <path class={`band${dim}${s.id === 'other' ? ' is-other' : ''}`} fill={color} d={areaPath(layer, x, y, gapOf(s))} />}
      <path class={`curve${dim}`} stroke={color} d={dotted(linePath(layer ?? s.points, x, y, gapOf(s)))} /></g>;
  }
  const some = drawn.some(s => s.points.some(p => p.value !== null)), away = series.some(s => isHidden(s, hidden));
  return <figure class="main" data-key={id} role="group" aria-label={name}>
    <figcaption><b tabIndex={0} data-tip="metric" data-id={id}>{name}</b><Keys id={id} view={view} onFocus={onFocus} onToggle={onToggle} />
      {away && <button type="button" class="show-all" onClick={onShowAll}>{t(some ? 'showAllCurves' : 'allCurvesHidden')}</button>}
      {note && <span class="scope-note">{note}</span>}
      {onRemove && <button type="button" class="x" data-verb="remove" aria-label={t('plotRemove', { name })} onClick={onRemove}>{t('collapse')}</button>}</figcaption>
    <div ref={box} class="plot">{some ? <svg role="img" aria-label={t('plotAria', { name })}>
      {shown.map(v => <path key={v} class="grid" d={`M0 ${Math.round(y(v)) + .5}H${p1(W)}`} />)}
      {drawn.map(curves)}
      {stacked && Boolean(limit) && <path class="cap" d={`M0 ${p1(y(limit!))}H${p1(W)}`} />}
      {shown.map(v => <text key={v} class="tick" x={p1(W + 8)} y={p1(y(v) + 4)}>{show(v).replace(/\.0(?!\d)/, '').replace(' tok/s', '')}</text>)}
    </svg> : !away && <p class="nothing soft">{t('noDataInRange', { range: t(range) })}</p>}</div>
  </figure>;
}

/** 小图：点一下换成大图。 */
export function SmallPlot({ id, view, canAdd, onOpen }: { id: MetricID; view: View; canAdd: boolean; onOpen: (add: boolean) => void }) {
  const { label } = metricOf(id), name = t(label);
  return <div class="small-wrap" data-key={id}>
    <button type="button" class="small" data-tip="metric" data-id={id} onClick={e => onOpen(e.shiftKey)}><SmallHead id={id} view={view} name={name} /><SmallTrend id={id} view={view} /></button>
    {canAdd && <button type="button" class="small-add" aria-label={t('plotCompare', { name })} onClick={() => onOpen(true)}>{t('plotCompareShort')}</button>}
  </div>;
}
function SmallHead({ id, view, name }: { id: MetricID; view: View; name: string }) {
  const { text, highest } = summaryOf(id, view.model, view.at.value), value = text.replace(' tok/s', '');
  return <><span class="k"><span>{name}</span>{highest && <> <span>{t('highest')}</span></>}</span><span class="v">{value}{value !== text && <small> tok/s</small>}</span></>;
}
function SmallTrend({ id, view: { model, frame: { start, end, range }, focus, hidden } }: { id: MetricID; view: View }) {
  const { series, log, limit, stacked } = plotOf(id, model), drawn = stacked ? series : series.filter(s => !isHidden(s, hidden) && s.kind !== 'P95'), points = drawn.some(s => s.kind) && isLive(range);
  const x = (ts: number) => (ts - start) / Math.max(1, end - start) * 180, trend = points ? [] : trendOf(id, drawn, start, end);
  const own = focus && !points && drawn.some(s => s.id === focus) ? trendOf(id, drawn.filter(s => s.id === focus), start, end) : [];
  const { y } = axisScale(points ? drawn.map(s => s.points) : [trend, own], 3, 32, log, limit);
  const dots = (list: Series[], color: string) => <path d={list.flatMap(s => s.points).map(p => (p.value === null ? '' : `M${p1(x(p.ts))} ${p1(y(p.value))}h.01`)).join('')} stroke={color} class="dots" />;
  return <svg viewBox="0 0 180 34" preserveAspectRatio="none" aria-hidden="true"><path class="base" d="M0 33.5H180" />
    {points ? <>{dots(drawn.filter(s => s.id !== focus), focus ? 'var(--line)' : 'var(--ink)')}{focus && dots(drawn.filter(s => s.id === focus), drawn.find(s => s.id === focus)?.color ?? 'var(--ink)')}</>
      : <><path class="s" d={dotted(linePath(trend, x, y))} />{own.length > 0 && <path class="s2" style={{ '--c': model.colorOf(focus!) }} d={dotted(linePath(own, x, y))} />}</>}</svg>;
}

const ROWS = 60;
/** 表格：最新的在最上面。采样很密时按固定的时间格各取一行，旧的行不会跟着新采样挪动。 */
export function PlotTable({ id, view: { model, frame: { start, end, range } } }: { id: MetricID; view: View }) {
  const { series } = plotOf(id, model), name = t(metricOf(id).label), all = tableRows(series).reverse();
  const size = Math.max(1, end - start) / ROWS, taken = new Set<number>();
  const rows = series.some(s => s.kind) || all.length <= ROWS ? all : all.filter(({ ts }, i) => { const cell = Math.floor(ts / size); return !i || !taken.has(cell) && taken.add(cell); });
  return <div class="scroll" tabIndex={0}><table aria-label={name}><caption>{name}</caption>
    <thead><tr><th scope="col">{t('time')}</th>{series.map(s => <th key={`${s.id}:${s.kind}`} scope="col">{[s.name, s.kind !== 'scatter' && s.kind].filter(Boolean).join(' ')}{s.scopeTag && `（${s.scopeTag}）`}</th>)}</tr></thead>
    <tbody>{rows.map(({ ts, cells }) => <tr key={ts}><td>{timeLabel(ts, range)}</td>{cells.map((cell, i) => <td key={i}>{cell.length ? cell.map(formatSample).join(' / ') : t('unavailable')}</td>)}</tr>)}</tbody></table></div>;
}

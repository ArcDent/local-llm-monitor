import { useComputed, useSignal, type ReadonlySignal } from '@preact/signals';
import type { RefObject } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { TimeRange } from '../../api/types';
import { isLive, timeLabel, timeTicks } from '../../charts';
import { topbarExtra } from '../../components/Topbar';
import { t } from '../../i18n';
import { clamp } from '../../motion/core';
import { useGlider } from '../../motion/glider';
import { systemDark } from '../../motion/themeSweep';
import { theme } from '../../styles/theme';
import { alertsOf, useAlerts } from './alerts';
import { holdPlots, swapPlots } from './chartChanges';
import { DetailTip } from './Detail';
import { EntryCaption } from './EntryCaption';
import { tok } from './format';
import { HOME, METRICS, PRESETS, type MetricID } from './metrics';
import { dashboardModel, latest, type DashboardData } from './model';
import { Now } from './Now';
import { MainPlot, PlotTable, SmallPlot, type Frame, type View } from './Plots';
import { Rows } from './Rows';
import { createStream, type Lane, type Stream } from './stream';
import { useDashboard } from './useDashboard';
import './dashboard.css';

const RANGES: TimeRange[] = ['15m', '1h', '24h', '7d', '30d'];
const MAX_MAINS = 3, STALE_MS = 10_000, NARROW = '(max-width: 860px)';
export interface DashboardPageProps { onNavigate?: (path: string) => void }

/** 时间轴的宽度。宽屏是左边那一栏，窄屏右侧留出刻度。 */
function usePlotWidth(box: RefObject<HTMLElement>, ready: boolean) {
  const [size, setSize] = useState({ width: 560, narrow: false });
  useLayoutEffect(() => {
    if (!ready || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const narrow = matchMedia(NARROW).matches, width = Math.max(0, (box.current?.clientWidth ?? 0) - (narrow ? 58 : 0));
      if (width) setSize(old => (old.width === width && old.narrow === narrow ? old : { width, narrow }));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(box.current!);
    measure();
    return () => observer.disconnect();
  }, [ready]);
  return size;
}

/** 数据停在哪一刻。推送断开，或者连着却一直没有新采样，都算停更。 */
function useStale(live: boolean, status: string, end: number | undefined) {
  const [silent, setSilent] = useState(false), at = useRef(Date.now());
  useLayoutEffect(() => { at.current = Date.now(); setSilent(false); }, [end, status]);
  useEffect(() => {
    if (!live || status !== 'live') return;
    const timer = window.setInterval(() => setSilent(Date.now() - at.current >= STALE_MS), 1000);
    return () => window.clearInterval(timer);
  }, [live, status]);
  return live && end !== undefined && (silent || status === 'reconnecting' || status === 'closed');
}

function Cursor({ at, pinned, frame }: { at: ReadonlySignal<number | null>; pinned: boolean; frame: Frame }) {
  const ts = at.value, x = ts === null ? 0 : clamp((ts - frame.start) / Math.max(1, frame.end - frame.start) * frame.width, 1, frame.width), label = clamp(x, 40, Math.max(40, frame.width - 40));
  return <>{ts !== null && <><i style={{ left: `${x.toFixed(1)}px` }} /><b style={{ left: `${label.toFixed(1)}px` }}>{pinned ? t('pinnedAt', { time: timeLabel(ts, frame.range) }) : timeLabel(ts, frame.range)}</b></>}</>;
}
function Axis({ at, pinned, frame: { start, end, range, width } }: { at: ReadonlySignal<number | null>; pinned: boolean; frame: Frame }) {
  const x = (ts: number) => (ts - start) / Math.max(1, end - start) * width, ts = at.value, cursor = ts === null ? null : clamp(x(ts), 40, Math.max(40, width - 40));
  const all = timeTicks(start, end, range).filter(tick => x(tick) > 60 && x(tick) < width - 24), step = Math.ceil(all.length / Math.max(1, Math.floor(width / 64)));
  // 指针的时间签盖住的刻度先让开。
  return <div class="axis" aria-hidden="true">{all.filter((_, i) => !(i % step)).map(tick => <span key={tick} style={{ left: `${x(tick).toFixed(1)}px`, visibility: cursor !== null && Math.abs(x(tick) - cursor) < (pinned ? 80 : 54) ? 'hidden' : '' }}>{timeLabel(tick, range, true)}</span>)}</div>;
}

export function DashboardPage({ onNavigate }: DashboardPageProps) {
  const [range, setRange] = useState<TimeRange>('15m');
  const [focus, setFocus] = useState<string | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set());
  const [chosen, setChosen] = useState<MetricID[]>(HOME);
  const [table, setTable] = useState(false);
  const { data, status, failed, retry, refreshInstances, hiddenCharts } = useDashboard(range);
  const now = data.value, live = isLive(range);
  const home = useRef<HTMLElement>(null), stage = useRef<HTMLDivElement>(null), rows = useRef<HTMLDivElement>(null), axis = useRef<HTMLDivElement>(null), tools = useRef<HTMLDivElement>(null), ranges = useRef<HTMLSpanElement>(null), rangeBar = useRef<HTMLSpanElement>(null);

  /* 定格：图形留在按下那一刻，顶部读数和实例行照常更新。换时间范围时停在同一刻。 */
  const pin = useSignal<number | null>(null), hover = useSignal<number | null>(null);
  const frozen = useRef<{ data: DashboardData; seen: Set<string> } | null>(null);
  const pinned = pin.value !== null;
  if (!pinned) frozen.current = null;
  else if (now && frozen.current && frozen.current.data.range !== now.range) frozen.current.data = now;
  const shown = frozen.current?.data ?? now;
  const at = useComputed(() => pin.value ?? hover.value);
  useLayoutEffect(() => {
    if (pin.value !== null && shown) pin.value = clamp(pin.value, shown.history.StartTS, shown.history.EndTS);
    hover.value = null;
  }, [shown?.range]);

  /* 颜色跟着生产实例走，换范围、筛选都不变。 */
  const palette = useRef(new Map<string, string>()), memory = useRef(new Map<string, string>());
  const model = useMemo(() => now && dashboardModel(now, palette.current, memory.current), [now]);
  const past = useMemo(() => (shown === now ? model : shown && dashboardModel(shown, palette.current, memory.current)), [shown, now, model]);
  useLayoutEffect(() => {
    if (!model) return;
    palette.current = model.colors;
    for (const [id, color] of model.colors) memory.current.set(id, color);
  }, [model]);

  const found = useAlerts(live, now?.initialEndTS), alerts = useMemo(() => (now ? alertsOf(now, found) : []), [now, found]);
  const end = now?.history.EndTS, stale = useStale(live && now?.range === range, status.value, end);
  const fresh = frozen.current ? alerts.filter(a => a.kind !== 'slow' && !frozen.current!.seen.has(a.uid)) : [];
  const empty = now?.instances.length === 0, ready = Boolean(now) && !empty;

  const allowed = (id: MetricID) => !hiddenCharts.includes(METRICS.find(m => m.id === id)!.pref);
  const mains = chosen.filter(allowed), smalls = METRICS.filter(m => m.id !== 'generation_throughput' && allowed(m.id) && !mains.includes(m.id)).map(m => m.id);
  const muted = allowed('ttft') || allowed('itl') ? past?.latencyUnavailable ?? [] : [];
  const presets = PRESETS.filter(p => p.charts.some(allowed));
  const { width, narrow } = usePlotWidth(axis, ready);
  useGlider(ranges, rangeBar, 'button[aria-pressed="true"]', `${range}|${ready}`);

  /* 改内容之前先记下旧图，改完以后接上。 */
  const drawn = useRef({ range: shown?.range, table, hidden, mains: mains.join() });
  const settle = useRef<(() => void) | null>(null);
  const was = drawn.current, next = { range: shown?.range, table, hidden, mains: mains.join() };
  if (was.range !== next.range || was.table !== next.table || was.hidden !== next.hidden || was.mains !== next.mains) {
    const way = was.range && next.range ? Math.sign(RANGES.indexOf(next.range) - RANGES.indexOf(was.range)) : 0;
    settle.current = !was.range ? null : was.mains !== next.mains && was.table === next.table && !way ? swapPlots(home.current) : holdPlots(home.current, way, was.table !== next.table, width);
    drawn.current = next;
  }

  /* ---------- 主带 ---------- */
  const stream = useRef<Stream | null>(null), all = useRef<HTMLCanvasElement>(null), one = useRef<HTMLCanvasElement>(null), bridge = useRef<HTMLCanvasElement>(null), over = useRef<SVGSVGElement>(null);
  const [size, setSize] = useState(0), skin = `${theme.value}|${systemDark.value}`, painted = useRef(skin);
  useLayoutEffect(() => {
    if (!ready) return;
    const made = createStream({ box: stage.current!, all: all.current!, one: one.current!, bridge: bridge.current!, over: over.current!, rows: () => rows.current });
    stream.current = made;
    const stop = at.subscribe(ts => made.read(ts));
    const seen = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => setSize(n => n + 1));
    const height = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => made.remeasure());
    seen?.observe(stage.current!);
    height?.observe(rows.current!);
    void document.fonts?.ready.then(() => setSize(n => n + 1));
    return () => { stop(); seen?.disconnect(); height?.disconnect(); made.destroy(); stream.current = null; };
  }, [ready]);
  useLayoutEffect(() => {
    if (!stream.current || !shown || !past || !model) return;
    const { times } = past, state = new Map(now!.instances.map(({ instance, status: s }) => [instance.ID, s.State]));
    const byID = new Map(past.all('generation_throughput').map(s => [s.id, new Map(s.points.map(p => [p.ts, p.value ?? NaN]))]));
    const ids = [...state.keys(), ...[...byID.keys()].filter(id => !state.has(id))];
    const lane = (id: string): Lane => ({ id, color: model.colors.get(id) ?? past.colorOf(id), raw: times.map(ts => byID.get(id)?.get(ts) ?? NaN), state: state.get(id) ?? null, rate: latest(model.find(id, 'generation_throughput')) ?? 0 });
    const lanes = ids.filter(id => !hidden.has(id)).map(lane), away = ids.filter(id => hidden.has(id)).map(lane);
    // 隐藏的合成一束灰线，总厚度不变。
    if (away.length) lanes.push({ id: '', color: 'var(--soft)', state: null, rate: 0, raw: times.map((_, i) => { const values = away.map(l => l.raw[i]).filter(Number.isFinite); return values.length ? values.reduce((a, b) => a + b, 0) : NaN; }) });
    stream.current.paint({ times, start: shown.history.StartTS, end: shown.history.EndTS, live: isLive(shown.range), lanes, focus, width, narrow, gutter: Number.parseFloat(getComputedStyle(tools.current!).paddingLeft) || 28 }, painted.current !== skin);
    painted.current = skin;
  }, [ready, now, past, focus, hidden, width, narrow, size, skin]);
  useLayoutEffect(() => { settle.current?.(); settle.current = null; });

  /* ---------- 操作 ---------- */
  const choose = (id: string) => {
    if (hidden.has(id)) setHidden(new Set([...hidden].filter(item => item !== id)));
    setFocus(focus === id ? null : id);
  };
  const toggle = (id: string) => {
    const set = new Set(hidden);
    if (!set.delete(id)) { set.add(id); if (focus === id) setFocus(null); }
    setHidden(set);
  };
  const open = (id: MetricID, add: boolean) => setChosen(add && mains.length < MAX_MAINS ? [...mains, id] : [...mains.slice(0, -1), id]);
  const pinAt = (ts: number) => {
    if (!frozen.current && now) frozen.current = { data: now, seen: new Set(alerts.map(a => a.uid)) };
    hover.value = null;
    pin.value = ts;
  };
  const release = () => { pin.value = null; hover.value = null; };
  const times = past?.times ?? [];
  const nearest = (ts: number) => times.reduce((best, item) => (Math.abs(item - ts) < Math.abs(best - ts) ? item : best), times[0] ?? ts);
  const timeAt = (e: MouseEvent) => {
    const box = axis.current!.getBoundingClientRect(), { StartTS, EndTS } = shown!.history;
    return nearest(StartTS + clamp((e.clientX - box.left) / (box.width ? width : 560), 0, 1) * (EndTS - StartTS));
  };
  const track = {
    onMouseMove: (e: MouseEvent) => { if (!pinned) hover.value = timeAt(e); },
    onMouseLeave: () => { if (!pinned) hover.value = null; },
    onClick: (e: MouseEvent) => { if (!(e.target as Element).closest('button, a, [data-tip="metric"]')) pinAt(timeAt(e)); },
  };
  const keys = useRef((_: KeyboardEvent) => {});
  keys.current = e => {
    const target = e.target as HTMLElement;
    if (e.defaultPrevented || target.closest?.('input, select, textarea, .modal-backdrop')) return;
    const plot = target.matches?.('.stream, .mains');
    if (e.key === 'Escape' && pinned) release();
    else if (e.key === 'Escape' && focus) setFocus(null);
    else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && (pinned || plot) && times.length) {
      const i = times.indexOf(nearest(pin.value ?? times.at(-1)!));
      pinAt(times[clamp(i + (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 10 : 1), 0, times.length - 1)]);
    } else if ((e.key === ' ' && target === document.body || (e.key === ' ' || e.key === 'Enter') && plot) && ready) pinned && !plot ? release() : pinAt(pin.value ?? times.at(-1) ?? end!);
    else return;
    e.preventDefault();
  };
  useEffect(() => {
    const listen = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener('keydown', listen);
    return () => window.removeEventListener('keydown', listen);
  }, []);

  /* 连接状态放在顶栏，标签页标题写最要紧的一件事。 */
  const loading = Boolean(now) && now!.range !== range && !failed;
  const state = loading || !now && !failed ? t('loading') : !live ? t('history') : stale ? t('staleAt', { time: timeLabel(end!, range) }) : t(status.value);
  useLayoutEffect(() => {
    topbarExtra.value = <span class={`conn${stale ? ' is-stale' : ''}`}><span class="conn-state" role="status" tabIndex={0} data-tip="host"><i aria-hidden="true" />{state}</span>
      {stale && <button type="button" class="accent-link" onClick={retry}>{t('reconnect')}</button>}</span>;
  }, [state, stale]);
  useEffect(() => () => { topbarExtra.value = null; }, []);
  const total = model?.cover('generation_throughput').value ?? null;
  const headline = stale ? t('closed') : alerts[0]?.title ?? (live && total ? `${tok(total)} tok/s` : t('navDashboard'));
  useEffect(() => { document.title = `${headline} · local-llm-monitor`; }, [headline]);

  const go = (path: string, label: string, cls: string) => <a class={cls} href={path} onClick={e => { if (onNavigate) { e.preventDefault(); onNavigate(path); } }}>{label}</a>;
  const problem = failed && <div class="banner bad" role="alert"><div class="banner-head"><div class="banner-body">{t('rangeFailed', { range: t(range) })}</div><button type="button" class="btn" data-verb="refresh" onClick={retry}>{t('retry')}</button></div></div>;
  if (!now || !model || !past || !shown) return <main class="dash" aria-label={t('dashboard')}><div class="dash-wait">{problem || <p class="soft">{t('loading')}</p>}</div></main>;

  const frame: Frame = { start: shown.history.StartTS, end: shown.history.EndTS, range: shown.range, width };
  const many = now.instances.length > 6, order = new Map(now.instances.map((item, i) => [item.instance.ID, i + 1]));
  const view: View = { model: past, frame, focus, hidden, at, shortName: id => (many && order.has(id) ? String(order.get(id)) : past.names.get(id) ?? id) };
  return <main ref={home} class={`dash${stale ? ' stale' : ''}${focus ? ' focusing' : ''}${many ? ' compact' : ''}${table ? ' table' : ''}`} aria-label={t('dashboard')}>
    <Now data={now} model={model} alerts={alerts} focus={focus} onFocus={choose} />
    {empty ? <div class="flow"><div class="empty"><svg viewBox="0 0 800 40" preserveAspectRatio="none" aria-hidden="true"><path d="M0 20H800" /></svg>
      <div><h2>{t('empty')}</h2><p>{go('/launch', t('navLaunch'), 'btn primary')}{go('/takeover', t('takeover'), 'btn')}</p></div></div></div>
      : <div class="flow">
        <div ref={tools} class="tools"><span ref={ranges} class="seg-set has-glider" role="group" aria-label={t('range')}>
          {RANGES.map(key => <button key={key} type="button" aria-pressed={key === range} onClick={() => setRange(key)}>{t(key)}</button>)}<span ref={rangeBar} class="flow-glider" aria-hidden="true" /></span>
          <span class="gap" />
          {presets.length > 0 && <span class="seg-set presets" role="group" aria-label={t('byProblem')}><span class="tools-label" aria-hidden="true">{t('byProblem')}</span>
            {presets.map(p => { const on = p.charts.join() === chosen.join(); return <button key={p.label} type="button" aria-pressed={on} onClick={() => setChosen(on ? HOME : p.charts)}>{t(p.label)}</button>; })}</span>}
          {fresh.length > 0 && <button type="button" class={`fresh${fresh[0].kind === 'failed' ? '' : ' warn'}`} onClick={() => {
            setFocus(fresh[0].id);
            [...rows.current?.children ?? []].find(el => (el as HTMLElement).dataset.id === fresh[0].id)?.scrollIntoView?.({ block: 'center' });
          }}>{t('freshAlert', { title: fresh[0].title })}</button>}
          <button type="button" class={`word${pinned ? ' recover' : ''}`} data-verb="pin" aria-pressed={pinned} onClick={() => (pinned ? release() : pinAt(times.at(-1) ?? end!))}>{t(pinned ? 'backToNow' : 'pin')}</button>
          <button type="button" class="word" data-verb="table" aria-pressed={table} onClick={() => setTable(!table)}>{t('tableShort')}</button></div>
        <div class="heads-box"><EntryCaption onNavigate={onNavigate} />
          <div class="heads" aria-hidden="true"><span /><span class="ttft">{t('ttft')}</span><span class="vram">{t('vram')}</span><span class="gen">{t('generation')}</span><span /></div></div>
        <div ref={stage} class="stream" role="img" tabIndex={0} aria-label={t('streamAria')} {...track}>
          <canvas ref={all} class="all" /><canvas ref={one} class="one" /><canvas ref={bridge} class="bridge" /><svg ref={over} class="over" aria-hidden="true" />
          <b class="title" tabIndex={0} data-tip="metric" data-id="generation_throughput">{t('generation')}</b></div>
        <Rows box={rows} data={now} model={model} alerts={alerts} focus={focus} stale={stale} onFocus={choose} refresh={refreshInstances} onNavigate={onNavigate} />
        {(problem || muted.length > 0 || hiddenCharts.length >= 13) && <div class="dash-notes">{problem}
          {muted.length > 0 && <p class="warn-fg" role="status">{t('latencyUnavailableNotice', { names: muted.join(t('listSeparator')) })}</p>}
          {hiddenCharts.length >= 13 && <p class="soft">{t('allChartsHidden')}{go('/settings#charts', t('goToSettings'), 'accent-link')}</p>}</div>}
        {!table && mains.length > 0 && <div class={`mains${mains.length > 2 ? ' three' : ''}`} role="group" aria-label={t('mainsAria')} tabIndex={0} {...track}>
          {mains.map(id => <MainPlot key={id} id={id} view={view} onFocus={choose} onToggle={toggle} onShowAll={() => setHidden(new Set())} onRemove={mains.length > 1 ? () => setChosen(mains.filter(item => item !== id)) : undefined} />)}
          <Axis at={at} pinned={pinned} frame={frame} /></div>}
        {table && <div class="tables">{(['generation_throughput', ...mains] as MetricID[]).filter(allowed).map(id => <PlotTable key={id} id={id} view={view} />)}</div>}
        {smalls.length > 0 && <div class="smalls">{smalls.map(id => <SmallPlot key={id} id={id} view={view} canAdd={mains.length < MAX_MAINS} onOpen={add => open(id, add)} />)}</div>}
        <div ref={axis} class={`cursor${pinned ? ' pinned' : ''}`} aria-hidden="true"><Cursor at={at} pinned={pinned} frame={frame} /></div>
      </div>}
    <DetailTip data={now} model={model} chart={{ data: shown, model: past, at: pin.value }} />
  </main>;
}

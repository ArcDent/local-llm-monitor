import { Fragment } from 'preact';
import { useComputed, useSignal } from '@preact/signals';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { TimeRange } from '../../api/types';
import { ChartCard, type ChartFrame, type ChartProps, isLive } from '../../charts';
import { chartGroups, type ChartID } from '../../charts/catalog';
import { OdometerText } from '../../components/OdometerText';
import { useSlidingGlider } from '../../components/useSlidingGlider';
import { t } from '../../i18n';
import { setTheme, theme, type Theme } from '../../styles/theme';
import '../../styles/motion.css';
import { ResourceCard, ResourcePopover, type ResourceKind } from './Resources';
import { Instances } from './Instances';
import { dashboardModel, numberText, type Model, type DashboardData } from './model';
import { useDashboard } from './useDashboard';
import './dashboard.css';

const ranges: TimeRange[] = ['15m', '1h', '24h', '7d', '30d'];
const themes: Theme[] = ['auto', 'light', 'dark'];
const HOVER_BRIDGE_MS = 85;

function Summary({ model, open, show, focus }: {
  model: Model; focus: string | null; open: ResourceKind | null; show: (kind: ResourceKind | null) => void;
}) {
  const sum = (metric: string) => numberText(model.sum(metric));
  const anchorsRef = useRef<Record<ResourceKind, HTMLElement | null>>({ vram: null, memory: null });
  const leaveTimerRef = useRef(0);

  const cancelLeave = useCallback(() => {
    if (leaveTimerRef.current) {
      window.clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = 0;
    }
  }, []);

  const handleEnter = useCallback((kind: ResourceKind) => {
    cancelLeave();
    show(kind);
  }, [cancelLeave, show]);

  const handleLeave = useCallback(() => {
    cancelLeave();
    // Crossing the gap to the popover takes time even with reduced motion.
    leaveTimerRef.current = window.setTimeout(() => {
      leaveTimerRef.current = 0;
      show(null);
    }, HOVER_BRIDGE_MS);
  }, [cancelLeave, show]);

  useEffect(() => cancelLeave, [cancelLeave]);

  return <div class="hero">
    <section class="card tile"><h3>{t('total')} tok/s</h3><div class="big"><OdometerText value={sum('generation_throughput')} /></div></section>
    <section class="card tile"><h3>{t('prompt')} tok/s</h3><div><OdometerText value={sum('prompt_throughput')} /></div></section>
    <section class="card tile"><h3>{t('requests')} {t('count')}</h3>
      <div><OdometerText value={sum('requests_processing')} /> / <OdometerText value={sum('requests_queued')} /></div></section>
    <ResourceCard
      model={model}
      focus={focus}
      kind="vram"
      open={open === 'vram'}
      cardRef={el => { anchorsRef.current.vram = el; }}
      onHoverEnter={handleEnter}
      onHoverLeave={handleLeave}
    />
    <ResourceCard
      model={model}
      focus={focus}
      kind="memory"
      open={open === 'memory'}
      cardRef={el => { anchorsRef.current.memory = el; }}
      onHoverEnter={handleEnter}
      onHoverLeave={handleLeave}
    />
    <ResourcePopover
      kind={open}
      model={model}
      anchors={anchorsRef.current}
      onHoverEnter={cancelLeave}
      onHoverLeave={handleLeave}
    />
  </div>;
}

function chartProps(id: ChartID, m: Model): Omit<ChartProps, 'frame' | 'title'> {
  switch (id) {
    case 'generation_throughput':
    case 'prompt_throughput': return { unit: 'tok/s', series: m.lines(id) };
    case 'requests_processing':
    case 'requests_queued': return { unit: t('count'), series: m.lines(id) };
    case 'kv_ratio': return { unit: '%', limit: 100, series: m.lines(id) };
    case 'ttft': return { unit: 'ms', log: true, series: m.ttft };
    case 'itl': return { unit: 'ms', series: m.itl };
    case 'vram': return { unit: 'GB', stacked: true, limit: m.vram, series: m.vramLayers };
    case 'memory': return { unit: 'GB', stacked: true, limit: m.memory, series: m.ramLayers };
    case 'cpu': {
      const host = !m.names.size && m.machine('cpu_pct');
      return host ? { unit: '%', series: [host] } : { unit: t('cores'), series: m.lines('cpu_pct') };
    }
    case 'gpu': return { unit: '%', area: true, limit: 100, series: m.gpu('utilization_pct') };
    case 'power': return { unit: 'W', area: true, series: m.gpu('power_watts') };
    case 'temp': return { unit: '°C', area: true, series: m.gpu('temperature_c') };
  }
}

function Charts({ model, frame, hidden, onNavigate }: DashboardPageProps & {
  model: Model; frame: ChartFrame; hidden: string[];
}) {
  const groups = chartGroups.map(({ title, charts }) => ({
    title, charts: charts.filter(chart => !hidden.includes(chart.id)),
  })).filter(group => group.charts.length);
  if (!groups.length) return <p class="muted">{t('allChartsHidden')} <a href="/settings" onClick={e => {
    if (onNavigate) { e.preventDefault(); onNavigate('/settings'); }
  }}>{t('goToSettings')}</a></p>;
  return <>{groups.map(({ title, charts }) => <Fragment key={title}>
    <h2>{t(title)}</h2>
    {title === 'latency' && model.latencyUnavailable.length > 0 && <div class="banner warning latency-notice" role="status">
      {t('latencyUnavailableNotice', { names: model.latencyUnavailable.join(t('listSeparator')) })}
    </div>}
    <div class={`grid c${Math.min(3, charts.length)}`}>
      {charts.map(({ id, label }) => <ChartCard key={id} frame={frame} title={t(label)} {...chartProps(id, model)} />)}
    </div>
  </Fragment>)}</>;
}

export interface DashboardPageProps { onNavigate?: (path: string) => void }

export function DashboardPage({ onNavigate }: DashboardPageProps) {
  const [focus, setFocus] = useState<string | null>(null);
  useEffect(() => {
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') setFocus(null); };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, []);
  const [range, setRange] = useState<TimeRange>('15m');
  const segRef = useRef<HTMLDivElement>(null);
  const segGliderRef = useRef<HTMLSpanElement>(null);
  useSlidingGlider(segRef, segGliderRef, 'button[aria-pressed="true"]', range);
  const [hidden, setHidden] = useState(new Set<string>());
  const [table, setTable] = useState(false);
  const cursor = useSignal<number | null>(null);
  const { data, status, failed, retry, refreshInstances, hiddenCharts } = useDashboard(range);
  // Removing a hovered chart does not fire mouseleave.
  useEffect(() => { if (hiddenCharts.length) cursor.value = null; }, [hiddenCharts]);
  const popup = useSignal<ResourceKind | null>(null);
  const paused = useComputed(() => cursor.value !== null || popup.value !== null);
  function resetHover() {
    popup.value = null;
    cursor.value = null;
  }
  const displayed = useRef<DashboardData | null>(null);
  if (!paused.value || displayed.current?.range !== range) displayed.current = data.value;
  const snapshot = displayed.current;
  useLayoutEffect(resetHover, [snapshot?.range, failed]);
  const palette = useRef(new Map<string, string>());
  const colorMemory = useRef(new Map<string, string>());
  const model = useMemo(() => snapshot && dashboardModel(snapshot, hidden, palette.current, colorMemory.current), [snapshot, hidden]);
  useLayoutEffect(() => {
    if (!model) return;
    palette.current = model.colors;
    for (const [id, color] of model.colors) colorMemory.current.set(id, color);
  }, [model]);
  const frame = snapshot && { start: snapshot.history.StartTS, end: snapshot.history.EndTS, range: snapshot.range, table, cursor, focus };
  const displayStatus = snapshot && snapshot.range !== range && !failed ? 'loading' :
    !isLive(range) ? 'history' : paused.value ? 'paused' : status.value;
  return <main class="wrap dashboard" aria-label={t('dashboard')}>
    <header class="top">
      <b>{location.hostname}</b><div class="spacer" />
      <span class="pill" role="status"><i class={displayStatus} />{t(displayStatus)}</span>
      <select class="theme" aria-label={t('theme')} value={theme.value} onChange={e => setTheme(e.currentTarget.value as Theme)}>
        {themes.map(key => <option value={key}>{t(key)}</option>)}
      </select>
    </header>
    <div class="filters">
      <div ref={segRef} class="seg" role="group" aria-label={t('range')}>
        <span ref={segGliderRef} class="seg-glider" aria-hidden="true" />
        {ranges.map(key => <button aria-pressed={key === range} onClick={() => { resetHover(); setRange(key); }}>{t(key)}</button>)}
      </div>
      <div class="chips" role="group" aria-label={t('instances')}>
        {model && [...model.names].map(([id, name]) => <button class="chip" aria-pressed={!hidden.has(id)} onClick={() => {
          resetHover();
          const next = new Set(hidden);
          if (next.has(id)) next.delete(id); else next.add(id);
          if (focus === id) setFocus(null);
          setHidden(next);
        }}><i class="key" style={{ color: model.colorOf(id) }} />{name}</button>)}
      </div>
      <div class="spacer" />
      <button class="btn" aria-pressed={table} onClick={() => { resetHover(); setTable(!table); }}>{t(table ? 'plot' : 'table')}</button>
    </div>
    {failed ? <div role="alert">{t('requestFailed')} <button class="btn" onClick={retry}>{t('retry')}</button></div> :
      snapshot && model && frame ? <>
        <Summary model={model} focus={focus} open={popup.value} show={kind => { popup.value = kind; }} />
        <Instances data={snapshot} model={model} frame={frame} onFocus={setFocus}
          onNavigate={onNavigate} refresh={refreshInstances} />
        <Charts model={model} frame={frame} hidden={hiddenCharts} onNavigate={onNavigate} />
      </> : <div>{t('loading')}</div>}
  </main>;
}

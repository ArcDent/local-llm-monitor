import { useComputed, useSignal } from '@preact/signals';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { TimeRange } from '../../api/types';
import { ChartCard, type ChartFrame, isLive, instanceColor } from '../../charts';
import { OdometerText } from '../../components/OdometerText';
import { canAnimateLayout } from '../../components/motion';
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
    if (!canAnimateLayout()) {
      show(null);
      return;
    }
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

function Charts({ model: m, frame }: { model: Model; frame: ChartFrame }) {
  const cpu = m.machine('cpu_pct');
  const hostCPU = !m.names.size && cpu;
  return <>
    <h2>{t('throughput')}</h2>
    <div class="grid c2">
      <ChartCard frame={frame} title={t('generation')} unit="tok/s" series={m.lines('generation_throughput')} />
      <ChartCard frame={frame} title={t('prompt')} unit="tok/s" series={m.lines('prompt_throughput')} />
    </div>
    <h2>{t('load')}</h2>
    <div class="grid c3">
      <ChartCard frame={frame} title={t('processing')} unit={t('count')} series={m.lines('requests_processing')} />
      <ChartCard frame={frame} title={t('queued')} unit={t('count')} series={m.lines('requests_queued')} />
      <ChartCard frame={frame} title={t('kv')} unit="%" limit={100} series={m.lines('kv_ratio')} />
    </div>
    <h2>{t('latency')}</h2>
    {m.latencyUnavailable.length > 0 && <div class="banner warning latency-notice" role="status">
      {t('latencyUnavailableNotice', { names: m.latencyUnavailable.join(t('listSeparator')) })}
    </div>}
    <div class="grid c2">
      <ChartCard frame={frame} title={t('ttft')} unit="ms" log series={m.ttft} />
      <ChartCard frame={frame} title={t('itl')} unit="ms" series={m.itl} />
    </div>
    <h2>{t('resources')}</h2>
    <div class="grid c3">
      <ChartCard frame={frame} title={t('vram')} unit="GB" stacked limit={m.vram} series={m.vramLayers} />
      <ChartCard frame={frame} title={t('memory')} unit="GB" stacked limit={m.memory} series={m.ramLayers} />
      <ChartCard frame={frame} title={t('cpu')} unit={hostCPU ? '%' : t('cores')}
        series={hostCPU ? [hostCPU] : m.lines('cpu_pct')} />
      <ChartCard frame={frame} title={t('gpu')} unit="%" area limit={100} series={m.gpu('utilization_pct')} />
      <ChartCard frame={frame} title={t('power')} unit="W" area series={m.gpu('power_watts')} />
      <ChartCard frame={frame} title={t('temp')} unit="°C" area series={m.gpu('temperature_c')} />
    </div>
  </>;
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
  const { data, status, failed, retry, refreshInstances } = useDashboard(range);
  const popup = useSignal<ResourceKind | null>(null);
  const paused = useComputed(() => cursor.value !== null || popup.value !== null);
  function resetHover() {
    popup.value = null;
    cursor.value = null;
  }
  const displayed = useRef<DashboardData | null>(null);
  if (!paused.value || displayed.current?.range !== range) displayed.current = data.value;
  const snapshot = displayed.current?.range === range ? displayed.current : null;
  const model = useMemo(() => snapshot && dashboardModel(snapshot, hidden), [snapshot, hidden]);
  const frame = snapshot && { start: snapshot.history.StartTS, end: snapshot.history.EndTS, range, table, cursor, focus };
  const displayStatus = !isLive(range) ? 'history' : paused.value ? 'paused' : status.value;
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
        }}><i class="key" style={{ color: instanceColor(id) }} />{name}</button>)}
      </div>
      <div class="spacer" />
      <button class="btn" aria-pressed={table} onClick={() => { resetHover(); setTable(!table); }}>{t(table ? 'plot' : 'table')}</button>
    </div>
    {failed ? <div role="alert">{t('requestFailed')} <button class="btn" onClick={retry}>{t('retry')}</button></div> :
      snapshot && model && frame ? <>
        <Summary model={model} focus={focus} open={popup.value} show={kind => { popup.value = kind; }} />
        <Instances data={snapshot} model={model} frame={frame} onFocus={setFocus}
          onNavigate={onNavigate} refresh={refreshInstances} />
        <Charts model={model} frame={frame} />
      </> : <div>{t('loading')}</div>}
  </main>;
}

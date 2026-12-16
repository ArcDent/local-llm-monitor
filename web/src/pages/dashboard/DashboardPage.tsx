import { Fragment } from 'preact';
import { useComputed, useSignal } from '@preact/signals';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { TimeRange } from '../../api/types';
import { ChartCard, type ChartFrame, type ChartProps, isLive } from '../../charts';
import { chartGroups, type ChartID } from '../../charts/catalog';
import { HoverSurface, isSamplingFrozen, useHoverPopover, type HoverSurfaceBindings } from '../../components/HoverSurface';
import { OdometerText } from '../../components/OdometerText';
import { useSlidingGlider } from '../../components/useSlidingGlider';
import { t } from '../../i18n';
import { setTheme, theme, type Theme } from '../../styles/theme';
import '../../styles/motion.css';
import { HeroPopover, ResourceCard, type HeroCardKind } from './Resources';
import { Instances } from './Instances';
import { dashboardModel, numberText, type Model, type DashboardData } from './model';
import { useDashboard } from './useDashboard';
import './dashboard.css';

const ranges: TimeRange[] = ['15m', '1h', '24h', '7d', '30d'];
const themes: Theme[] = ['auto', 'light', 'dark'];

function Summary({
  model,
  focus,
  heroPop,
  onNavigate,
}: {
  model: Model;
  focus: string | null;
  heroPop: HoverSurfaceBindings<HeroCardKind>;
  onNavigate?: (path: string) => void;
}) {
  const sum = (metric: string) => numberText(model.sum(metric));
  const activeKey = heroPop.activeKey;

  return <div class="hero">
    <section
      class={`card tile hero-trigger${activeKey === 'generation_throughput' ? ' is-open' : ''}`}
      tabIndex={0}
      {...heroPop.getTriggerProps('generation_throughput')}
    >
      <h3>{t('total')} tok/s</h3>
      <div class="big"><OdometerText value={sum('generation_throughput')} /></div>
    </section>
    <section
      class={`card tile hero-trigger${activeKey === 'prompt_throughput' ? ' is-open' : ''}`}
      tabIndex={0}
      {...heroPop.getTriggerProps('prompt_throughput')}
    >
      <h3>{t('prompt')} tok/s</h3>
      <div><OdometerText value={sum('prompt_throughput')} /></div>
    </section>
    <section
      class={`card tile hero-trigger${activeKey === 'requests' ? ' is-open' : ''}`}
      tabIndex={0}
      {...heroPop.getTriggerProps('requests')}
    >
      <h3>{t('requests')} {t('count')}</h3>
      <div><OdometerText value={sum('requests_processing')} /> / <OdometerText value={sum('requests_queued')} /></div>
    </section>
    <ResourceCard
      model={model}
      focus={focus}
      kind="vram"
      open={activeKey === 'vram'}
      triggerProps={heroPop.getTriggerProps('vram')}
    />
    <ResourceCard
      model={model}
      focus={focus}
      kind="memory"
      open={activeKey === 'memory'}
      triggerProps={heroPop.getTriggerProps('memory')}
    />
    <HeroPopover controller={heroPop} model={model} onNavigate={onNavigate} />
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
    <div class="row chart-group-head">
      <h2>{t(title)}</h2>
      {title === 'resources' && model.gpuScope?.state === 'all_unmonitored' && (
        <span class="badge warning">{t('heroAllUnmonitored')}</span>
      )}
      {title === 'resources' && model.gpuScopeChangedInWindow && (
        <span class="badge warning">{t('gpuScopeChangedBadge')}</span>
      )}
    </div>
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
  const [manualPaused, setManualPaused] = useState(false);
  const cursor = useSignal<number | null>(null);
  const { data, status, failed, retry, refreshInstances, hiddenCharts } = useDashboard(range);
  // Removing a hovered chart does not fire mouseleave.
  useEffect(() => { if (hiddenCharts.length) cursor.value = null; }, [hiddenCharts]);

  const heroPop = useHoverPopover<HeroCardKind>({ mode: 'tooltip' });
  const statusPop = useHoverPopover<'status'>({ mode: 'dialog' });
  const activeHeroCard = heroPop.activeKey;
  const liveRange = isLive(range);

  // Separate view-freezing contributors (chart cursor, hero tooltip) from user manual pause.
  const signalViewFrozen = useComputed(() => cursor.value !== null || isSamplingFrozen.value);
  const viewFrozen = signalViewFrozen.value || activeHeroCard !== null;
  const effectiveManualPause = liveRange && manualPaused;
  const paused = effectiveManualPause || viewFrozen;

  const closeHeroPop = heroPop.close;
  const resetHover = useCallback(() => {
    closeHeroPop({ restoreFocus: false });
    cursor.value = null;
  }, [closeHeroPop, cursor]);

  const displayed = useRef<DashboardData | null>(null);
  if (!paused || displayed.current?.range !== range) displayed.current = data.value;
  const snapshot = displayed.current;
  useLayoutEffect(resetHover, [snapshot?.range, failed, resetHover]);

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
    !liveRange ? 'history' : paused ? 'paused' : status.value;
  const refreshStateLabel = !liveRange
    ? t('streamStateHistory')
    : effectiveManualPause
      ? t('streamStateManualPaused')
      : viewFrozen
        ? t('streamStateViewFrozen')
        : t('streamStateLive');

  return <main class="wrap dashboard" aria-label={t('dashboard')}>
    <header class="top">
      <b>{location.hostname}</b><div class="spacer" />
      <button
        type="button"
        class="pill status-pill"
        aria-label={`${t('streamStatusLabel')}：${t(displayStatus)}`}
        {...statusPop.getTriggerProps('status')}
      >
        <span role="status" class="pill-status"><i class={displayStatus} />{t(displayStatus)}</span>
      </button>
      <HoverSurface
        controller={statusPop}
        mode="dialog"
        label={t('streamStatusTitle')}
        placement="bottom-end"
        className="status-surface"
        freezeSampling={false}
      >
        <div class="stack-sm">
          <dl class="identity-meta">
            <dt>{t('streamConnectionState')}</dt>
            <dd>{liveRange ? t(status.value) : t('history')}</dd>
            <dt>{t('streamRefreshState')}</dt>
            <dd>{refreshStateLabel}</dd>
          </dl>
          <div class="row">
            {liveRange && (
              <button
                type="button"
                class="btn sm"
                aria-pressed={manualPaused}
                onClick={() => setManualPaused(prev => !prev)}
              >
                {t(manualPaused ? 'resumeLive' : 'pauseLive')}
              </button>
            )}
            <button
              type="button"
              class="btn sm"
              onClick={() => {
                retry();
              }}
            >
              {t('reconnect')}
            </button>
            <div class="spacer" />
            <select
              class="theme status-theme"
              aria-label={`${t('streamStatusTitle')} ${t('theme')}`}
              value={theme.value}
              onChange={e => setTheme(e.currentTarget.value as Theme)}
            >
              {themes.map(key => <option key={key} value={key}>{t(key)}</option>)}
            </select>
          </div>
        </div>
      </HoverSurface>
      <select class="theme" aria-label={t('theme')} value={theme.value} onChange={e => setTheme(e.currentTarget.value as Theme)}>
        {themes.map(key => <option key={key} value={key}>{t(key)}</option>)}
      </select>
    </header>
    <div class="filters">
      <div ref={segRef} class="seg" role="group" aria-label={t('range')}>
        <span ref={segGliderRef} class="seg-glider" aria-hidden="true" />
        {ranges.map(key => <button key={key} aria-pressed={key === range} onClick={() => { resetHover(); setRange(key); }}>{t(key)}</button>)}
      </div>
      <div class="chips" role="group" aria-label={t('instances')}>
        {model && [...model.names].map(([id, name]) => <button key={id} class="chip" aria-pressed={!hidden.has(id)} onClick={() => {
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
        <Summary model={model} focus={focus} heroPop={heroPop} onNavigate={onNavigate} />
        <Instances data={snapshot} model={model} frame={frame} onFocus={setFocus}
          onNavigate={onNavigate} refresh={refreshInstances} />
        <Charts model={model} frame={frame} hidden={hiddenCharts} onNavigate={onNavigate} />
      </> : <div>{t('loading')}</div>}
  </main>;
}

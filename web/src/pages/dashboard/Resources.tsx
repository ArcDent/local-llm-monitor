import { useEffect, useState } from 'preact/hooks';
import { api } from '../../api/client';
import type { ResourceBreakdown, ResourceUsage } from '../../api/types';
import { SegmentBar, formatSample } from '../../charts';
import { HoverSurface, type HoverSurfaceBindings, type HoverTriggerProps } from '../../components/HoverSurface';
import { OdometerText } from '../../components/OdometerText';
import { t } from '../../i18n';
import { GB, latest, numberText, type Model } from './model';

export type ResourceKind = 'memory' | 'vram';
export type HeroCardKind =
  | 'generation_throughput'
  | 'prompt_throughput'
  | 'requests'
  | 'vram'
  | 'memory';

interface Props { kind: ResourceKind; model: Model }
const amount = (bytes: number | null) => bytes === null ? t('unavailable') : `${numberText(bytes / GB)} GB`;

function Parts({ usage }: { usage: ResourceUsage }) {
  const { MeasuredBytes: measured, Weights, KV } = usage;
  if (measured === null) return null;
  // Round cumulative boundaries so all three displayed amounts still add up.
  const cents = (bytes: number) => Math.round(bytes * 100 / GB);
  if (!Weights.Estimated && !KV.Estimated && Weights.Bytes === 0 && KV.Bytes === 0) {
    return <div class="parts">
      {t('estimateUnavailable')}
      {' · '}{t('overhead')} <em>{cents(measured) / 100}</em>
    </div>;
  }
  const weights = cents(Weights.Bytes);
  const allocated = cents(Weights.Bytes + KV.Bytes);
  return <div class="parts">
    {t('weights')} <em>{formatSample({ value: weights / 100, estimated: Weights.Estimated })}</em>
    {' · '}{t('cache')} <em>{formatSample({ value: (allocated - weights) / 100, estimated: KV.Estimated })}</em>
    {' · '}{t('overhead')} <em>{(cents(measured) - allocated) / 100}</em>
  </div>;
}

function Breakdown({ kind, model, info, error }: Props & { info?: ResourceBreakdown; error: boolean }) {
  const ram = kind === 'memory';
  const scope = ram ? null : (info?.GPUScope ?? model.gpuScope);
  if (!ram && scope?.state === 'all_unmonitored') {
    return <>
      <header>
        <b>{t('current', { kind: t(kind) })}</b>
        <b>{t('heroAllUnmonitored')}</b>
      </header>
      <div class="muted" style={{ marginTop: '6px' }}>{t('gpuScopeAllUnmonitoredHint')}</div>
    </>;
  }
  if (!info) return <span>{t(error ? 'unavailable' : 'loading')}</span>;
  if (!ram && scope?.state === 'unavailable') {
    return <>
      <header>
        <b>{t('current', { kind: t(kind) })}</b>
        <b>{t('heroUnavailable')}</b>
      </header>
      {model.gpuScopeChangedInWindow && <div class="badge warning" style={{ marginTop: '6px' }}>{t('gpuScopeChangedBadge')}</div>}
    </>;
  }
  const mem = info.Memory;
  const total = ram ? mem.TotalBytes : (scope?.state === 'ok' && scope.monitored_vram_bytes > 0 ? scope.monitored_vram_bytes : model.vram * GB);
  const free = ram ? info.FreeMemoryBytes : info.FreeVRAMBytes;
  const available = ram ? mem.AvailableBytes : free;
  const other = ram ? info.OtherMemoryBytes : info.OtherVRAMBytes;
  const instances = info.Instances ?? [];
  const colors = model.breakdownColors(instances.map(i => i.InstanceID));
  const parts = instances.map(i => {
    const usage = ram ? i.Memory : i.VRAM;
    return {
      name: model.names.get(i.InstanceID) ?? i.InstanceID,
      color: colors.get(i.InstanceID)!,
      value: usage.MeasuredBytes,
      usage,
    };
  });
  const rest = { name: t('other'), value: other, color: 'var(--other)' };
  return <>
    <header><b>{t('current', { kind: t(kind) })}</b>
      <b>{available === null ? t('unavailable') : `${numberText((total - available) / GB)} / ${amount(total)}`}</b>
    </header>
    {!ram && model.gpuScopeChangedInWindow && <div class="badge warning" style={{ marginTop: '6px' }}>{t('gpuScopeChangedBadge')}</div>}
    <SegmentBar parts={[...parts, rest]} total={total} tall />
    <ul>
      {parts.map(p => <li key={p.name}><i class="key" style={{ color: p.color }} /><span>{p.name}</span><b>{amount(p.value)}</b>
        <Parts usage={p.usage} /></li>)}
      <li><i class="key" style={{ color: rest.color }} />{rest.name}<b>{amount(other)}</b></li>
      {ram && <>
        <li class="sep"><i />{t('available')}<b>{amount(available)}</b></li>
        <li><i />{t('cached')}<b>{amount(mem.CachedBytes)}</b></li>
      </>}
      <li class={ram ? '' : 'sep'}><i />{t('free')}<b>{amount(free)}</b></li>
      {ram && <li><i />swap<b>{numberText(mem.SwapUsedBytes / GB)} / {amount(mem.SwapTotalBytes)}</b></li>}
    </ul>
  </>;
}

function MetricBreakdown({
  kind,
  model,
}: {
  kind: 'generation_throughput' | 'prompt_throughput' | 'requests';
  model: Model;
}) {
  if (kind === 'requests') {
    const items = model.requestItems();
    const procTotal = numberText(model.sum('requests_processing'));
    const queueTotal = numberText(model.sum('requests_queued'));
    return <>
      <header>
        <b>{t('requests')}</b>
        <b>{procTotal} / {queueTotal}</b>
      </header>
      {!items.length ? (
        <div class="muted" style={{ marginTop: '8px' }}>{t('noActiveInstances')}</div>
      ) : (
        <ul>
          {items.map(item => (
            <li key={item.id}>
              <i class="key" style={{ color: item.color }} />
              <span>{item.name}</span>
              <b>{numberText(item.processing)} / {numberText(item.queued)}</b>
            </li>
          ))}
        </ul>
      )}
    </>;
  }

  const items = model.metricItems(kind);
  const totalVal = model.sum(kind);
  const titleKey = kind === 'generation_throughput' ? 'total' : 'prompt';
  return <>
    <header>
      <b>{t(titleKey)}</b>
      <b>{totalVal === null ? t('unavailable') : `${numberText(totalVal)} tok/s`}</b>
    </header>
    {!items.length ? (
      <div class="muted" style={{ marginTop: '8px' }}>{t('noActiveInstances')}</div>
    ) : (
      <ul>
        {items.map(item => (
          <li key={item.id}>
            <i class="key" style={{ color: item.color }} />
            <span>{item.name}</span>
            <b>{item.value === null ? t('unavailable') : `${numberText(item.value)} tok/s`}</b>
          </li>
        ))}
      </ul>
    )}
  </>;
}

export interface HeroPopoverProps {
  controller: HoverSurfaceBindings<HeroCardKind>;
  model: Model;
  onNavigate?: (path: string) => void;
}

/**
 * Shared floating morphing popover for all five top dashboard hero cards:
 * - Generation throughput, prompt throughput, requests, VRAM, and memory;
 * - Smooth geometry morphing + directional content swap on sibling handoff;
 * - Lazy breakdown fetch with smooth height morph when VRAM/Memory data loads.
 */
export function HeroPopover({ controller, model }: HeroPopoverProps) {
  const [info, setInfo] = useState<ResourceBreakdown | undefined>(undefined);
  const [error, setError] = useState(false);

  const activeKey = controller.activeKey;
  const needsBreakdown = activeKey === 'memory' || (activeKey === 'vram' && model.gpuScope?.state !== 'all_unmonitored');

  useEffect(() => {
    if (activeKey === null) {
      setInfo(undefined);
      setError(false);
    }
  }, [activeKey]);

  useEffect(() => {
    if (!needsBreakdown) return;
    if (info !== undefined || error) return;
    let active = true;
    api.breakdown().then(
      result => {
        if (active) setInfo(result);
      },
      () => {
        if (active) setError(true);
      },
    );
    return () => { active = false; };
  }, [needsBreakdown, info, error]);

  const morphKey = needsBreakdown
    ? (info !== undefined ? 'loaded' : error ? 'error' : 'loading')
    : (activeKey ?? 'idle');

  return <HoverSurface
    controller={controller}
    mode="tooltip"
    placement="bottom-end"
    className="pop hero-pop"
    freezeSampling
    morphKey={morphKey}
  >
    {key => (
      key === 'vram' || key === 'memory'
        ? <Breakdown kind={key} model={model} info={info} error={error} />
        : <MetricBreakdown kind={key} model={model} />
    )}
  </HoverSurface>;
}

export function ResourceCard({
  kind,
  model,
  open,
  focus,
  triggerProps,
}: Props & {
  focus: string | null;
  open: boolean;
  triggerProps: HoverTriggerProps;
}) {
  const isAllUnmonitored = kind === 'vram' && model.gpuScope?.state === 'all_unmonitored';
  const isScopeUnavailable = kind === 'vram' && model.gpuScope?.state === 'unavailable';
  const used = kind === 'vram' ? model.vramUsed : model.memoryUsed;
  const interactive = kind === 'memory'
    ? Boolean(model.memory)
    : Boolean(model.vram || isAllUnmonitored || isScopeUnavailable);
  const parts = model.parts[kind].map(s => ({
    name: s.name, value: latest(s), color: s.id === 'other' ? 'var(--other)' : model.colorOf(s.id),
    dim: focus !== null && focus !== s.id,
  }));

  return <section
    class={`card tile resource hero-trigger ${kind}${open ? ' is-open' : ''}`}
    tabIndex={interactive ? 0 : undefined}
    {...(interactive ? triggerProps : {})}
  >
    <h3>{t(kind)} GB</h3>
    <div>
      {isAllUnmonitored ? (
        <span class="hero-status-text">{t('heroAllUnmonitored')}</span>
      ) : isScopeUnavailable && used === null ? (
        <OdometerText value={t('heroUnavailable')} />
      ) : (
        <>
          <OdometerText value={numberText(used)} />
          {used !== null && <small>/ <OdometerText value={numberText(model[kind])} /></small>}
        </>
      )}
    </div>
    {kind === 'vram' && model.gpuScopeChangedInWindow && (
      <span class="badge warning scope-changed-badge">{t('gpuScopeChangedBadge')}</span>
    )}
    {used !== null && model[kind] > 0 && <SegmentBar parts={parts} total={model[kind]} />}
  </section>;
}

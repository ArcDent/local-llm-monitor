import { useEffect, useState } from 'preact/hooks';
import { api } from '../../api/client';
import type { ResourceBreakdown, ResourceUsage } from '../../api/types';
import { SegmentBar, formatSample, instanceColor } from '../../charts';
import { t } from '../../i18n';
import { GB, latest, numberText, type Model } from './model';

export type ResourceKind = 'memory' | 'vram';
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

function Breakdown({ kind, model }: Props) {
  const [info, setInfo] = useState<ResourceBreakdown>();
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    api.breakdown().then(result => { if (active) setInfo(result); }, () => { if (active) setError(true); });
    return () => { active = false; };
  }, []);
  if (!info) return <span>{t(error ? 'unavailable' : 'loading')}</span>;
  const ram = kind === 'memory';
  const mem = info.Memory;
  const total = ram ? mem.TotalBytes : model.vram * GB;
  const free = ram ? info.FreeMemoryBytes : info.FreeVRAMBytes;
  const available = ram ? mem.AvailableBytes : free;
  const other = ram ? info.OtherMemoryBytes : info.OtherVRAMBytes;
  const parts = (info.Instances ?? []).map(i => {
    const usage = ram ? i.Memory : i.VRAM;
    return { name: model.names.get(i.InstanceID) ?? i.InstanceID, color: instanceColor(i.InstanceID),
      value: usage.MeasuredBytes, usage };
  });
  const rest = { name: t('other'), value: other, color: 'var(--other)' };
  return <>
    <header><b>{t('current', { kind: t(kind) })}</b>
      <b>{available === null ? t('unavailable') : `${numberText((total - available) / GB)} / ${amount(total)}`}</b>
    </header>
    <SegmentBar parts={[...parts, rest]} total={total} tall />
    <ul>
      {parts.map(p => <li><i class="key" style={{ color: p.color }} /><span>{p.name}</span><b>{amount(p.value)}</b>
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

export function ResourceCard({ kind, model, open, show, focus }: Props & {
  focus: string | null; open: boolean; show: (kind: ResourceKind | null) => void;
}) {
  const used = kind === 'vram' ? model.vramUsed : model.memoryUsed;
  const parts = model.parts[kind].map(s => ({
    name: s.name, value: latest(s), color: s.color ?? instanceColor(s.id),
    dim: focus !== null && focus !== s.id,
  }));
  const enter = () => { if (model[kind]) show(kind); };
  const leave = () => show(null);
  return <section class={`card tile resource ${kind}`} tabIndex={model[kind] ? 0 : undefined}
    onMouseEnter={enter} onMouseLeave={leave} onPointerEnter={enter} onPointerLeave={leave}
    onFocus={enter} onBlur={leave} onKeyDown={e => { if (e.key === 'Escape') leave(); }}>
    <h3>{t(kind)} GB</h3>
    <div>{numberText(used)}{used !== null && <small>/ {numberText(model[kind])}</small>}</div>
    {used !== null && <SegmentBar parts={parts} total={model[kind]} />}
    {open && <aside class="pop" role="tooltip"><Breakdown model={model} kind={kind} /></aside>}
  </section>;
}

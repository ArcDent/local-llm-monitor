import type { RefObject } from 'preact';
import { useRef, useState } from 'preact/hooks';
import type { EstimateResponse, PerGPUAllocation, RecommendationTier } from '../../api/types';
import { Disclosure, RevealButton } from '../../components/Disclosure';
import { t } from '../../i18n';
import { useAppear } from '../../motion/hooks';
import { EvictionNote } from '../instances/FailurePanel';
import { formatBytes, formatSignedBytes } from '../instances/frameworkMeta';
import type { FitBadge } from './fit';
import { basisOf } from './TierList';

const GIB = 1024 ** 3;
const gib = (bytes: number) => (bytes / GIB).toFixed(2);
const gpuName = (gpu: PerGPUAllocation) => `GPU ${gpu.index} · ${gpu.name}`;
/** 开启后这张卡还剩多少，不够时写差多少。 */
export const roomText = (gpu: PerGPUAllocation) => (gpu.deficit_bytes > 0 ? t('gpuShort', { size: formatBytes(gpu.deficit_bytes) })
  : t('gpuRoom', { left: gib(gpu.free_vram_bytes - gpu.needed_vram_bytes), free: gib(gpu.free_vram_bytes) }));
/** 最紧的那张卡。 */
export const tightest = (estimate: EstimateResponse | null) => (estimate?.per_gpu ?? []).filter(gpu => gpu.needed_vram_bytes > 0)
  .sort((a, b) => b.needed_vram_bytes / Math.max(1, b.free_vram_bytes) - a.needed_vram_bytes / Math.max(1, a.free_vram_bytes))[0] as PerGPUAllocation | undefined;

interface Props {
  figure: RefObject<HTMLDivElement>;
  estimate: EstimateResponse | null;
  badge: FitBadge | null;
  busy: boolean;
  error: string;
  /** 正好采用着某一档时，补上它的估算来源和校准修正。 */
  tier: RecommendationTier | null;
}

/** 当前草稿预计占多少。只显示真实估算，没有就留空，不借用档位的数字。 */
export function EstimateFigure({ figure, estimate, badge, busy, error, tier }: Props) {
  const [open, setOpen] = useState(false);
  const value = useRef<HTMLSpanElement>(null);
  const usage = estimate?.usage, gpu = tightest(estimate), used = (estimate?.per_gpu ?? []).filter(item => item.needed_vram_bytes > 0 || item.deficit_bytes > 0);
  const vram = usage ? gib(usage.vram_total_bytes) : '—';
  useAppear(value, vram, 0, -4);
  const parts = usage && [
    { label: t('recVramEstimate'), sizes: [usage.vram_weights_bytes, usage.vram_kv_bytes, usage.vram_overhead_bytes, usage.vram_margin_bytes] },
    { label: t('recRamEstimate'), sizes: [usage.ram_weights_bytes, usage.ram_kv_bytes, usage.ram_overhead_bytes, usage.ram_margin_bytes] },
  ];
  const delta = tier && (tier.calibration_delta_vram_bytes || tier.calibration_delta_ram_bytes);
  return <>
    <div ref={figure} class="rail-figure" role="group" aria-label={t('recEstimateTitle')} aria-busy={busy}>
      <div class="row-between"><span class="field-label">{t('recVramEstimate')}</span>
        {busy ? <span class="badge" role="status">{t('recEstimating')}</span> : badge && <span class={`badge ${badge.cls}`} role="status">{badge.label}</span>}</div>
      <div class="rail-val"><span ref={value}>{vram}</span>{usage && <small>GiB</small>}</div>
      <div class="bar-track"><div class={`bar-fill ${badge && badge.cls !== 'good' ? badge.cls : 'accent'}`} style={{ width: `${gpu ? Math.min(100, Math.round(gpu.needed_vram_bytes / Math.max(1, gpu.free_vram_bytes) * 100)) : 0}%` }} /></div>
      {gpu && <div class="row-between rail-line"><span>{gpuName(gpu)}</span><span class={`num${gpu.deficit_bytes > 0 ? ' bad-fg' : ''}`}>{roomText(gpu)}</span></div>}
      <div class="row-between rail-line"><span>{t('recRamEstimate')}</span><span class="num">{usage ? formatBytes(usage.ram_total_bytes) : '—'}</span></div>
    </div>
    {error && <p class="field-hint warn-fg" role="status">{error}</p>}
    {!estimate && !busy && !error && <p class="field-hint">{t('estimateEmpty')}</p>}
    {estimate?.warnings?.map(text => <p key={text} class="field-hint warn-fg">{text}</p>)}
    <EvictionNote eviction={estimate?.eviction} unmanagedBytes={estimate?.unmanaged_vram_bytes} />
    {estimate && <div><RevealButton open={open} onToggle={setOpen} id="launch-usage">{t('usageDetail')}</RevealButton>
      <Disclosure open={open} id="launch-usage"><div class="stack-xs rail-more">
        {used.map(item => <div key={item.stable_id || item.index} class="row-between"><span>{gpuName(item)}</span><span class={`num${item.deficit_bytes > 0 ? ' bad-fg' : ''}`}>{t('gpuNeeds', { size: formatBytes(item.needed_vram_bytes) })}，{roomText(item)}</span></div>)}
        {parts?.map(({ label, sizes: [weights, kv, overhead, margin] }) => <span key={label}>{label}：{t('recBreakdownDetail', { weights: formatBytes(weights), kv: formatBytes(kv), overhead: formatBytes(overhead), margin: formatBytes(margin) })}</span>)}
        {usage!.ram_pinned_bytes > 0 && <span>{t('recRamPinnedHint', { pinned: formatBytes(usage!.ram_pinned_bytes) })}</span>}
        <span>{basisOf({ source: tier?.source, calibration_applied: estimate.calibration_applied, calibration_samples: estimate.calibration_samples })}</span>
        {Boolean(delta) && <span>{t('recCalibrationDelta', { vram: formatSignedBytes(tier!.calibration_delta_vram_bytes ?? 0), ram: formatSignedBytes(tier!.calibration_delta_ram_bytes ?? 0) })}</span>}
      </div></Disclosure></div>}
  </>;
}

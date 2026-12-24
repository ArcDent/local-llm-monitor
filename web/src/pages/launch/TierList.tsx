import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { RecommendationResponse, RecommendationTier, RecommendationTierID } from '../../api/types';
import { InlineConfirm } from '../../components/Confirm';
import { Disclosure } from '../../components/Disclosure';
import { TierGlyph } from '../../components/Strands';
import { t, type MessageKey } from '../../i18n';
import { useGlider } from '../../motion/glider';
import { EvictionNote } from '../instances/FailurePanel';
import { formatBytes } from '../instances/frameworkMeta';
import { resolveFitBadge } from './fit';

const NAMES: Record<RecommendationTierID, MessageKey> = { speed: 'recTierSpeed', long_context: 'recTierLongContext', concurrent: 'recTierConcurrent' };
const contextText = (n: number) => (n >= 1024 && n % 1024 === 0 ? `${n / 1024}K` : String(n));

/** 估算是怎么来的，校准过几次。 */
export function basisOf(item: { source?: string; calibration_applied: boolean; calibration_samples: number }): string {
  const source = item.source === undefined ? '' : item.source === 'llama-fit-params' ? t('recSourceFramework') : item.source === 'strata' ? t('recSourceStrata')
    : !item.source || ['tensor', 'tensor_estimate', 'estimator'].includes(item.source) ? t('recSourceTensor') : item.source;
  const calibration = item.calibration_applied ? t('recCalibrationApplied', { samples: item.calibration_samples })
    : item.calibration_samples > 0 ? t('recCalibrationPending', { samples: item.calibration_samples }) : t('recNotCalibrated');
  return [source, calibration].filter(Boolean).join('，');
}

interface Props {
  recommendation: RecommendationResponse | null;
  stale: boolean;
  /** 采用着的档位。 */
  selected: RecommendationTierID | null;
  /** 在这一档的基础上又手改过参数。 */
  tweaked: RecommendationTierID | null;
  /** 采用档位会覆盖手改过的参数，要先问一句。 */
  confirmFirst: boolean;
  disabled: boolean;
  /** 提交区已经有自己的腾出建议时，这里不重复。 */
  quiet: boolean;
  onAdopt: (tier: RecommendationTier) => void;
}

/** 三档推荐，一行一档，点整行采用。 */
export function TierList({ recommendation, stale, selected, tweaked, confirmFirst, disabled, quiet, onAdopt }: Props) {
  const box = useRef<HTMLDivElement>(null), bar = useRef<HTMLSpanElement>(null);
  const [asking, setAsking] = useState<RecommendationTier | null>(null);
  const back = useRef('');
  const active = selected ?? tweaked, tiers = recommendation?.tiers ?? [];
  useGlider(box, bar, '.tier-row[aria-pressed="true"]', `${active}|${tiers.length}`, { axis: 'y' });
  // 推荐重算后，正在问的那一档可能已经变了：撤回问题，焦点回到那一行。
  useLayoutEffect(() => {
    if (!asking) return;
    if (box.current?.parentElement?.contains(document.activeElement)) back.current = asking.id;
    setAsking(null);
  }, [recommendation]);
  useLayoutEffect(() => {
    if (asking || !back.current) return;
    box.current?.querySelector<HTMLElement>(`[data-tier-id="${back.current}"]`)?.focus({ preventScroll: true });
    back.current = '';
  }, [asking]);
  if (!recommendation) return null;

  const { is_wsl2: wsl, model } = recommendation;
  const nameOf = (tier: RecommendationTier) => tier.label || t(NAMES[tier.id]);
  const spare = quiet ? undefined : tiers.find(tier => !tier.fit && tier.eviction);
  return <>
    {!recommendation.eligible && <div class="banner bad" role="status"><div class="banner-title">{t('recIneligibleTitle')}</div>{recommendation.ineligible_reason && <div class="banner-body">{recommendation.ineligible_reason}</div>}</div>}
    {tiers.length > 0 && <div ref={box} class="tier-list" role="group" aria-label={t('tierPick')}>
      <div class="tier-cols" aria-hidden="true">{(['tierColumn', 'recTierContext', 'recTierConcurrency', 'recVramEstimate', 'recRamEstimate'] as const).map(key => <span key={key}>{t(key)}</span>)}<span /></div>
      {tiers.map(tier => {
        const badge = resolveFitBadge({ available: tier.available, fit: tier.fit, isWsl2: wsl, snapshotStale: stale, unknownArchitecture: model.unknown_architecture, confidence: tier.confidence, calibrated: tier.calibration_applied });
        // 算不了的时候写明，不能显示成 0。
        const vram = tier.available ? formatBytes(tier.usage.vram_total_bytes) : t('noEstimate'), ram = tier.available ? formatBytes(tier.usage.ram_total_bytes) : t('noEstimate');
        const name = nameOf(tier), context = contextText(tier.context_length);
        return <button key={tier.id} type="button" class="tier-row" data-tier-id={tier.id} aria-pressed={active === tier.id} disabled={disabled || !tier.available}
          aria-label={t('tierSummary', { name, context, parallel: tier.concurrency, vram, ram, fit: badge.label })}
          onClick={() => { if (disabled) return; if (confirmFirst) setAsking(tier); else if (selected !== tier.id) onAdopt(tier); }}>
          <span class="tier-name"><TierGlyph n={tier.concurrency} /><span><strong>{name}</strong>
            <small>{!tier.available ? tier.unavailable_reason || t('noEstimate') : tweaked === tier.id && !selected ? t('tierTweaked') : basisOf(tier)}</small></span></span>
          <span class="tier-cell" data-label={t('recTierContext')}>{context}</span><span class="tier-cell" data-label={t('recTierConcurrency')}>{tier.concurrency}</span>
          <span class="tier-cell num" data-label={t('vram')}><b>{vram}</b></span><span class="tier-cell num" data-label={t('memory')}>{ram}</span>
          <span class="tier-fit"><span class={`badge ${badge.cls}`}>{badge.label}</span></span></button>;
      })}
      <span ref={bar} class="flow-glider-y" aria-hidden="true" /></div>}
    <Disclosure open={asking !== null}><div class="tier-ask">{asking && <div class="banner warn"><div class="banner-head"><span class="banner-body">{t('tierOverwrite', { name: nameOf(asking) })}</span>
      <InlineConfirm note="" confirmLabel={t('tierOverwriteConfirm')} onCancel={() => { back.current = asking.id; setAsking(null); }} onConfirm={() => { back.current = asking.id; onAdopt(asking); setAsking(null); }} /></div></div>}</div></Disclosure>
    {spare && <div class="tier-notes"><EvictionNote eviction={spare.eviction} unmanagedBytes={recommendation.unmanaged_vram_bytes} /></div>}
    {!spare && !quiet && recommendation.unmanaged_vram_bytes > 0 && <div class="tier-notes"><EvictionNote unmanagedBytes={recommendation.unmanaged_vram_bytes} /></div>}
  </>;
}

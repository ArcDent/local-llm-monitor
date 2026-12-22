import { useEffect, useState } from 'preact/hooks';
import { t } from '../../i18n';

const SNAPSHOT_STALE_MS = 6000;
export interface FitBadge { label: string; cls: 'good' | 'warn' | 'bad' }

/** 放得下、要再核对、放不下，三种结论。算不了的单独写「不可用」。 */
export function resolveFitBadge(params: {
  available?: boolean;
  fit: boolean;
  isWsl2: boolean;
  snapshotStale: boolean;
  unknownArchitecture: boolean;
  confidence?: 'high' | 'medium' | 'low';
  /** 有没有用本机实测校准过。没校准过的不直接说放得下。 */
  calibrated?: boolean;
}): FitBadge {
  if (params.available === false) return { label: t('recBadgeUnavailable'), cls: 'bad' };
  if (params.isWsl2 || params.snapshotStale || params.unknownArchitecture || params.confidence === 'low') return { label: t('recBadgeManualCheck'), cls: 'warn' };
  if (!params.fit) return { label: t('recBadgeNotFit'), cls: 'bad' };
  return params.calibrated === false ? { label: t('recBadgeManualCheck'), cls: 'warn' } : { label: t('recBadgeFit'), cls: 'good' };
}

/** 空闲显存的读数超过 6 秒就不再当作最新。 */
export function useSnapshotStale(snapshotTs: number | undefined, serverStale: boolean | undefined): boolean {
  const [expiredTs, setExpiredTs] = useState<number | null>(null);
  const validTs = snapshotTs && snapshotTs > 0 ? snapshotTs : null;
  const remaining = validTs !== null ? validTs + SNAPSHOT_STALE_MS - Date.now() : null;
  const expiredNow = remaining !== null && remaining <= 0;

  useEffect(() => {
    if (serverStale || validTs === null) return;
    const rawRemaining = validTs + SNAPSHOT_STALE_MS - Date.now();
    if (rawRemaining <= 0) {
      setExpiredTs(validTs);
      return;
    }
    // Clamp delay to SNAPSHOT_STALE_MS so future-skewed clocks never exceed 6s or overflow 32-bit timers.
    const timer = window.setTimeout(() => setExpiredTs(validTs), Math.min(SNAPSHOT_STALE_MS, rawRemaining));
    return () => window.clearTimeout(timer);
  }, [validTs, serverStale]);

  return Boolean(serverStale) || expiredNow || (validTs !== null && expiredTs === validTs);
}

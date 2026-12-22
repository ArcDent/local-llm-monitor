import { t } from '../../i18n';

/** 看板上的数字。读不到时一律是「—」，不写成 0。 */
type Value = number | null | undefined;
const show = (text: (v: number) => string) => (v: Value) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : text(v));
const short = (v: number) => (v < 10 ? +v.toFixed(1) : Math.round(v)).toString();

export const tok = show(v => (v >= 10000 ? `${(v / 1000).toFixed(1)}K` : v >= 100 ? Math.round(v).toLocaleString('en-US') : short(v)));
export const rate = show(v => `${tok(v)} tok/s`);
export const count = show(short);
export const percent = show(v => `${Math.round(v)}%`);
export const ms = show(v => (v >= 1000 ? `${short(v / 1000)} s` : `${short(v)} ms`));
export const gb = show(v => `${v.toFixed(1)} GB`);
export const watt = show(v => `${Math.round(v)} W`);
export const degree = show(v => `${Math.round(v)} °C`);
export const cores = show(v => `${short(v)} ${t('cores')}`);
export function span(value: number) {
  const s = Math.max(0, Math.round(value / 1000));
  return s < 60 ? t('spanSeconds', { n: s }) : s < 3600 ? t('spanMinutes', { n: Math.floor(s / 60) }) : s < 86400 ? t('spanHours', { n: Math.floor(s / 3600) }) : t('spanDays', { n: Math.floor(s / 86400) });
}

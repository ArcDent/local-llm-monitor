import { Disclosure } from '../../components/Disclosure';
import { t } from '../../i18n';
import { entryState, readyCount, useForward } from '../entry/forward';

/** 列头上面的统一端口链接。没开启时不出现，第一次读到的结果直接排好，之后开关变了才展开或收起。 */
export function EntryCaption({ onNavigate }: { onNavigate?: (path: string) => void }) {
  const { info, error } = useForward(5000);
  if (!info && !error) return null;
  const { word } = entryState(info, Boolean(error)), missing = info?.status?.unknown_models?.[0]?.model;
  const [text, warn] = error || !info ? [t('captionUnknown'), false] : word === 'entryError' ? [t('captionError'), true]
    : word === 'entryWaiting' ? [t('captionWaiting'), true] : word === 'entryStarting' ? [t('captionStarting'), false] : missing ? [t('captionMissing', { id: missing }), true] : [t('captionReady', { count: readyCount(info) }), false];
  return <div class="entry-caption"><Disclosure open={info ? info.config.enabled : true}>
    <a class={warn ? 'warn' : undefined} href="/settings#entry" onClick={e => { if (onNavigate) { e.preventDefault(); onNavigate('/settings#entry'); } }}>{text}</a></Disclosure></div>;
}

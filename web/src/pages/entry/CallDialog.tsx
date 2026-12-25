import { useState } from 'preact/hooks';
import type { ForwardInfo } from '../../api/types';
import { CopyButton } from '../../components/CopyCmd';
import { ModalFrame } from '../../components/ModalFrame';
import { t } from '../../i18n';
import { entryState, quoted } from './forward';

/** 现在给不出调用方法的原因，写真实状态。 */
function blocked(info: ForwardInfo | null, failed: boolean): string {
  const state = entryState(info, failed);
  if (failed || !info) return t('callUnread');
  if (!info.config.enabled) return t('callOff');
  if (!state.live) return t('callNotLive', { state: t(state.word) });
  if (!info.applied) return t('callNotApplied');
  return info.models.length ? '' : t('callNoModels');
}

function CallBody({ info, first }: { info: ForwardInfo; first?: string }) {
  const ids = info.models.map(item => item.model_id);
  const [picked, setPicked] = useState(first && ids.includes(first) ? first : ids[0]);
  const id = ids.includes(picked) ? picked : ids[0];
  const { config, status, default_key_file } = info, keyFile = config.key_file || default_key_file;
  const url = `${config.tls_cert ? 'https' : 'http'}://${status!.listen}/v1`;
  const sample = `curl ${quoted(`${url}/chat/completions`)} \\
  -H "Authorization: Bearer ${t('callKeySlot')}" \\
  -H "Content-Type: application/json" \\
  -d '{"model": "${id}", "messages": [{"role": "user", "content": "${t('callHello')}"}]}'`;
  const row = (label: string, value: string) => <div class="call-row"><span class="field-label">{label}</span><span class="mono call-value">{value}</span>
    <CopyButton key={value} value={value} label={t('copyThing', { what: label })} /></div>;
  return <div class="modal-scroll stack-sm">
    {ids.length > 1 && <div class="field"><label for="call-id">{t('callPick')}</label>
      <select id="call-id" class="select mono" value={id} onChange={e => setPicked(e.currentTarget.value)}>{ids.map(item => <option key={item} value={item}>{item}</option>)}</select></div>}
    <div class="call-list">{row(t('callBase'), url)}{row(t('modelIds'), id)}{row(t('callKeyFile'), keyFile)}</div>
    <p class="field-hint">{t('callKeyHint')}</p>
    <pre class="well">cat {keyFile}</pre>
    <div class="row-between"><span class="field-label">{t('callSample')}</span><CopyButton key={id} value={sample} label={t('copyThing', { what: t('callSampleShort') })} /></div>
    <pre class="well">{sample}</pre>
  </div>;
}

/** 怎么调用。first 是先看哪个标识，不写就看第一个。 */
export function CallDialog({ open, first, info, failed, onClose }: { open: boolean; first?: string; info: ForwardInfo | null; failed: boolean; onClose: () => void }) {
  const why = blocked(info, failed);
  return <ModalFrame open={open} label={t('callTitle')} className="entry-modal">
    <h2>{t('callTitle')}</h2>
    {why || !info ? <p>{why}</p> : <CallBody info={info} first={first} />}
    <div class="modal-actions"><button type="button" class="btn" onClick={onClose}>{t('close')}</button></div>
  </ModalFrame>;
}

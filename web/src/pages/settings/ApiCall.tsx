import { useId, useState } from 'preact/hooks';
import type { ApiAccess } from '../../api/types';
import { CopyButton } from '../../components/CopyCmd';
import { ModalFrame } from '../../components/ModalFrame';
import { t } from '../../i18n';
import { quoted } from '../entry/forward';
import { domainsOf, hostsOf, KIND, kindIn, liveOf, urlOf } from './apiAccess';

const LOCAL_COMMAND = 'llmon ls';
export const CopyRow = ({ label, value }: { label: string; value: string }) => <div class="call-row"><span class="field-label">{label}</span><span class="mono call-value">{value}</span><CopyButton key={value} value={value} text={t('copyShort')} label={t('copyThing', { what: label || value })} /></div>;
export const CopyWell = ({ label, value }: { label: string; value: string }) => <div class="well secret-well"><div class="row-between"><span class="field-label">{label}</span><CopyButton key={value} value={value} text={t('copyShort')} /></div><code class="mono is-pre">{value}</code></div>;

function CallBody({ info }: { info: ApiAccess }) {
  const hosts = hostsOf(info), id = useId();
  const all = [...liveOf(info).map(address => { const url = urlOf(address, info.config.port); return [url, `${url}，${t(KIND[kindIn(hosts, address)])}`]; }), ...domainsOf(info.keys).map(domain => [`https://${domain}`, `https://${domain}，${t('apiCallDomain')}`])];
  const [picked, setPicked] = useState(all[0]?.[0] ?? ''), from = all.some(([url]) => url === picked) ? picked : all[0]?.[0] ?? '';
  const url = `${from}/api/v1`, auth = `curl -H "Authorization: Bearer ${t('onceSlot')}"`;
  const fact = (what: string, note: string) => <><dt>{what}</dt><dd>{note}</dd></>;
  return <div class="modal-scroll stack-sm">
    {!info.config.enabled && <div class="banner warn"><div class="banner-body">{t('apiCallOff')}</div></div>}
    {!info.keys.length && <div class="banner accent"><div class="banner-body">{t('apiCallNoKey')}</div></div>}
    {from && <><div class="field"><label for={id}>{t('apiCallFrom')}</label><select id={id} class="select mono" value={from} onChange={e => setPicked(e.currentTarget.value)}>{all.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></div>
      {from.startsWith('https:') && <p class="field-hint">{t('apiCallProxy')}</p>}
      <div class="call-list"><CopyRow label={t('apiBase')} value={url} /></div><CopyWell label={t('apiCallSample')} value={`${auth} ${quoted(`${url}/info`)}\n${auth} ${quoted(`${url}/instances`)}`} /></>}
    <CopyWell label={t('apiCallLocal')} value={LOCAL_COMMAND} />
    <h3 class="qr-title">{t('apiCallTrouble')}</h3><dl class="adopt-facts">{fact(t('apiRefused'), t('apiRefusedNote'))}{fact('401', t('api401'))}{fact('403', t('api403'))}{fact('421', t('api421'))}</dl>
  </div>;
}

/** 怎么调用管理 API。没有密钥、没开启时照样能看。 */
export function ApiCall({ open, info, onClose }: { open: boolean; info: ApiAccess; onClose: () => void }) {
  return <ModalFrame open={open} label={t('apiCallTitle')} className="entry-modal"><h2>{t('apiCallTitle')}</h2><CallBody info={info} />
    <div class="modal-actions"><button type="button" class="btn" onClick={onClose}>{t('close')}</button></div></ModalFrame>;
}

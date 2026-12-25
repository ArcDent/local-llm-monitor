import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { api } from '../../api/client';
import { labelOf } from '../../api/label';
import type { ForwardInfo, InstanceInfo } from '../../api/types';
import { Disclosure } from '../../components/Disclosure';
import { ValueList } from '../../components/ValueList';
import { t } from '../../i18n';
import { type Forward, idProblem, idsOf, isTailscale, joinAddr, ownerOf, reasonOf, sameID, suggestID, takenOf } from '../entry/forward';

interface Row { on: boolean; ids: string[]; error?: string; at?: number }
interface Props {
  forward: Forward;
  info: ForwardInfo;
  /** null 表示还没读到。 */
  instances: InstanceInfo[] | null;
  link: (path: string, label: string, cls?: string) => ComponentChildren;
  onOpened: (info: ForwardInfo) => void;
}
const hostOf = (listen: string) => listen.replace(/:\d+$/, '');

/** 第一次开启：选给谁用，再把已有的生产实例挂上去。 */
export function EntrySetup({ forward, info, instances, link, onOpened }: Props) {
  const [place, setPlace] = useState<'local' | 'lan'>('local');
  const [hosts, setHosts] = useState<string[]>([]);
  const [remote, setRemote] = useState('');
  const [rows, setRows] = useState<Record<string, Row>>({});
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const root = useRef<HTMLFormElement>(null);
  const port = info.suggested_listen.split(':').at(-1)!, list = instances ?? [];
  const nameOf = (id: string) => { const item = list.find(({ instance }) => instance.ID === id); return item ? labelOf(item.instance) : id; };

  // 其他设备能连的地址，从远程访问和现有生产实例用着的里面找。
  useEffect(() => { void api.remote().then(({ config }) => setHosts(config.listen ? [hostOf(config.listen)] : []), () => {}); }, []);
  // 这里没有填证书的地方，只列不用证书的 Tailscale 地址。
  const candidates = [...new Set([...hosts, ...list.map(({ instance }) => instance.Config.ListenHost)].filter(isTailscale).map(host => joinAddr(host.replace(/^\[|\]$/g, ''), port)))];
  const listen = place === 'local' ? info.suggested_listen : candidates.length ? (candidates.includes(remote) ? remote : candidates[0]) : remote.trim();

  const rowOf = ({ instance, status }: InstanceInfo): Row => {
    const had = idsOf(info.models, instance.ID);
    return rows[instance.ID] ?? { on: had.length > 0 || status.State === 'running', ids: had.length ? had : [suggestID(instance.Config)] };
  };
  const put = (id: string, row: Row) => setRows(now => ({ ...now, [id]: row }));
  const picked = list.filter(item => rowOf(item).on), count = picked.filter(item => rowOf(item).ids.some(id => id.trim())).length;

  function reject(id: string, row: Row, at: number, why: string) {
    put(id, { ...row, error: why, at });
    requestAnimationFrame(() => root.current?.querySelector(`[data-instance="${id}"]`)?.querySelectorAll<HTMLInputElement>('.value-row input')[at]?.focus());
  }
  async function submit(e: Event) {
    e.preventDefault();
    if (busy) return;
    setError('');
    const used = new Map<string, string>();
    for (const item of picked) {
      const { ID } = item.instance, row = rowOf(item), ids = row.ids.map(id => id.trim());
      for (const [at, id] of ids.entries()) {
        const own = ownerOf(info.models, id), twin = used.get(id.toLowerCase());
        const why = idProblem(id, ids, at, own && own.instance_id !== ID ? nameOf(own.instance_id) : undefined) || (twin ? t('entrySameAs', { name: twin }) : '');
        if (why) { reject(ID, row, at, why); return; }
      }
      for (const id of ids) used.set(id.toLowerCase(), labelOf(item.instance));
    }
    for (const item of picked) {
      const { ID } = item.instance, row = rowOf(item), ids = row.ids.map(id => id.trim());
      if (ids.join('\n') === idsOf(info.models, ID).join('\n')) continue;
      setBusy(ID);
      try { forward.setIDs(ID, (await api.setModelIDs(ID, ids, idsOf(info.models, ID))).model_ids); }
      catch (err) {
        const taken = takenOf(err)?.[0], at = taken ? ids.findIndex(id => sameID(id, taken.model_id)) : 0;
        setBusy('');
        void forward.reload();
        reject(ID, row, Math.max(0, at), t('entryRowFailed', { reason: taken ? t('modelIdTaken', { name: taken.label || nameOf(taken.instance_id) }) : reasonOf(err) }));
        return;
      }
    }
    setBusy('open');
    try { onOpened(await api.setForward({ ...info.config, enabled: true, listen })); }
    catch (err) { setError(reasonOf(err)); setBusy(''); }
  }

  const choice = (id: 'local' | 'lan', label: string, note: string) => <label class="entry-choice"><input type="radio" name="entry-place" value={id} checked={place === id} disabled={Boolean(busy)} onChange={() => setPlace(id)} />
    <span><b>{label}</b><small class="soft">{note}</small></span></label>;
  return <form ref={root} class="stack" onSubmit={e => void submit(e)}>
    <div><div class="entry-choices" role="radiogroup" aria-label={t('entryPlace')}>{choice('local', t('entryLocal'), info.suggested_listen)}{choice('lan', t('entryLan'), t('entryLanNote'))}</div>
      <Disclosure open={place === 'lan'}><div class="entry-host field"><label for="entry-host">{t('listenHost')}</label>
        {candidates.length ? <select id="entry-host" class="select mono" value={listen} disabled={Boolean(busy)} onChange={e => setRemote(e.currentTarget.value)}>{candidates.map(item => <option key={item} value={item}>{item}</option>)}</select>
          : <input id="entry-host" class="input mono" value={remote} placeholder={`100.64.0.10:${port}`} disabled={Boolean(busy)} onInput={e => setRemote(e.currentTarget.value)} />}
        <span class="field-hint">{t('entryListenHint')}</span></div></Disclosure></div>
    <div><div class="pick-head"><h2>{t('entryPick')}</h2></div>
      {!instances ? <p class="soft">{t('loadingShort')}</p> : !list.length ? <p class="soft">{t('entryNoInstances')}{link('/launch', t('navLaunch'))}</p>
        : <div class="line-list">{list.map(item => {
          const { instance, status } = item, { ID } = instance, row = rowOf(item), name = labelOf(instance), had = idsOf(info.models, ID).length > 0, stopped = status.State === 'stopped' || status.State === 'failed';
          const note = stopped && <small class="soft">{t('entryStoppedNote')}</small>;
          return <div key={ID} class="line-item" data-instance={ID}><div class="entry-pick">
            {had ? <div class="entry-name"><b>{name}</b><span class="badge accent">{t('entryAdded')}</span>{note}</div>
              : <label class="entry-name"><input type="checkbox" checked={row.on} disabled={Boolean(busy)} onChange={e => put(ID, { ...row, on: e.currentTarget.checked, error: undefined })} /><span><b>{name}</b>{note}</span></label>}
            <ValueList values={row.ids} errors={row.error ? row.ids.map((_, at) => (at === row.at ? row.error! : '')) : undefined} label={t('modelIdsOf', { name })} removeLabel={t('modelIdRemove')} addLabel={t('modelIdAdd')} min={had ? 0 : 1}
              disabled={Boolean(busy)} onChange={ids => put(ID, { on: row.on, ids })} />
            <span class="status-mark">{busy === ID ? t('saving') : <><i class={`status-dot ${stopped ? 'off' : status.State === 'running' ? 'good' : 'warn'}`} />{t(status.State)}</>}</span></div></div>;
        })}</div>}</div>
    <p class="field-hint">{t('entryKeyNote')}<span class="mono">{info.config.key_file || info.default_key_file}</span>{t('entryKeyNoteEnd')}</p>
    {error && <div class="banner bad" role="alert"><div class="banner-body">{error}</div></div>}
    <div class="row"><button type="submit" class="btn primary lg" data-verb="commit" disabled={Boolean(busy) || !instances || !listen}>{busy ? t('entryOpening') : count ? t('entryOpenWith', { count }) : t('entryOpenEmpty')}</button></div>
  </form>;
}

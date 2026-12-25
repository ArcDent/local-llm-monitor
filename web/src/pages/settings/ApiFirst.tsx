import { useId, useRef, useState } from 'preact/hooks';
import type { ApiAccess, ApiConfig } from '../../api/types';
import { Disclosure } from '../../components/Disclosure';
import { reasonOf } from '../../components/usePolled';
import { t } from '../../i18n';
import { downOf, focusProblem, hostsOf, kindIn, liveOf, LOCAL, portOf, urlOf } from './apiAccess';
import { checkKey, ChoicePair, Group, HostPicks, type KeyDraft, type KeyErrors, KeyFields, type KeyPlan, planKey, Problem, Warn, WhoPick } from './ApiKeyFields';

interface Props {
  info: ApiAccess;
  draft: KeyDraft;
  set: (patch: Partial<KeyDraft>) => void;
  /** 提交途中拦住离开。 */
  busy: boolean;
  run: (work: () => Promise<void>) => Promise<void>;
  save: (config: ApiConfig) => Promise<ApiAccess>;
  /** 设置已经存成，去建密钥。成不成都会换到开启后的样子。 */
  onCreate: (plan: KeyPlan, now: ApiAccess) => Promise<void>;
  /** 只开启，不建密钥。 */
  onOpened: () => void;
}

/** 第一次用：给谁用、哪里能用、第一把密钥，一次提交。 */
export function ApiFirst({ info, draft, set, busy, run, save, onCreate, onOpened }: Props) {
  const hosts = hostsOf(info), others = hosts.some(host => host.kind !== 'local'), saved = info.config;
  const [where, setWhere] = useState<'local' | 'net' | null>(() => (saved.addresses.some(address => address !== LOCAL) ? 'net' : null));
  const [picked, setPicked] = useState<string[]>(() => {
    if (saved.addresses.some(address => address !== LOCAL)) return saved.addresses;
    const tail = hosts.filter(host => host.kind === 'tailscale' && !host.address.includes(':'));
    return tail.length === 1 ? [tail[0].address] : [];
  });
  const [port, setPort] = useState(String(saved.port));
  const [errors, setErrors] = useState<KeyErrors & { hosts?: string; port?: string }>({});
  const [fail, setFail] = useState('');
  const [doing, setDoing] = useState<'key' | 'open'>('key');
  const [warned, setWarned] = useState(false);
  const root = useRef<HTMLFormElement>(null), go = useRef<HTMLButtonElement>(null), portID = useId();

  // 没自己选过时跟着给谁用走。没有别的地址可选时不自动换。
  const place = where ?? (draft.who === 'phone' && others ? 'net' : 'local'), listen = place === 'net' && others ? picked : [LOCAL];
  const plan = planKey(draft, info, listen, portOf(port) || saved.port);
  const changed = !saved.enabled || saved.port !== portOf(port) || saved.addresses.join() !== listen.join();
  const again = warned && !changed, down = again ? downOf(info) : [];

  function change(patch: Partial<KeyDraft>) {
    set(patch.who === 'phone' && !others ? { ...patch, domainsOpen: true } : patch);
    setErrors(now => ({ ...now, ...('name' in patch || 'who' in patch ? { name: '' } : {}), ...('domains' in patch ? { domains: [] } : {}), addrs: '' }));
  }
  function submit(withKey: boolean) {
    if (busy) return;
    const n = portOf(port), key = withKey ? checkKey(plan, info.keys) : null, found = { hosts: listen.length ? '' : t('apiHostRequired'), port: n ? '' : t('apiPortInvalid'), ...key };
    setErrors(found);
    if (withKey) set({ domains: plan.domains, ...(key?.domains?.some(Boolean) ? { domainsOpen: true } : {}) });
    if (found.hosts || found.port || key) { focusProblem(root.current); return; }
    setDoing(withKey ? 'key' : 'open');
    setFail('');
    void run(async () => {
      let now = info;
      if (changed) {
        try { now = await save({ enabled: true, port: n, addresses: listen }); }
        catch (err) { setFail(t('apiSaveFailed', { reason: reasonOf(err) })); requestAnimationFrame(() => go.current?.focus()); return; }
      }
      if (!withKey) { onOpened(); return; }
      const live = liveOf(now), usable = !plan.phone || plan.picked.some(item => item.kind === 'domain') ? live.length > 0 : plan.picked.some(item => live.includes(item.id));
      if (!usable && !again) { setWarned(true); requestAnimationFrame(() => go.current?.focus()); return; }
      await onCreate(plan, now);
    });
  }

  return <form ref={root} onSubmit={e => { e.preventDefault(); submit(true); }}><fieldset class="bare stack api-form" disabled={busy}>
    <WhoPick value={draft.who} onPick={who => change({ who })} />
    <Group title={t('apiWhere')} bad={Boolean(errors.hosts)}>
      <ChoicePair label={t('apiWhere')} value={place} onPick={setWhere} options={[['local', 'apiWhereLocal', LOCAL], ['net', 'apiWhereNet', t('apiWhereNetNote')]]} />
      <Disclosure open={others && place === 'net'}><HostPicks hosts={hosts} picked={picked} onToggle={(address, on) => { setPicked(on ? [...picked, address] : picked.filter(item => item !== address)); setErrors({ ...errors, hosts: '' }); }} />
        <Problem>{errors.hosts}</Problem><Warn show={picked.some(address => kindIn(hosts, address) === 'lan')}>{t('apiLanNote')}</Warn></Disclosure>
      <Disclosure open={!others && (place === 'net' || plan.phone)}><p class="field-hint api-nowhere">{t('apiNowhere')}</p></Disclosure>
      <div class="inline-field"><label for={portID}>{t('apiPort')}</label><input id={portID} class="input mono api-port" value={port} inputMode="numeric" autocomplete="off" aria-invalid={errors.port ? true : undefined}
        onInput={e => { setPort(e.currentTarget.value); setErrors({ ...errors, port: '' }); }} /></div><Problem>{errors.port}</Problem></Group>
    <Group title={t('apiFirstKey')}><KeyFields draft={draft} set={change} plan={plan} info={info} errors={errors} port={portOf(port) || saved.port} /></Group>
    {fail && <div class="banner bad" role="alert"><div class="banner-body">{fail}</div></div>}
    {down.length > 0 && <div class="banner warn" role="alert"><div class="banner-title">{t('apiNotLive')}</div><DownList info={info} /></div>}
    <div class="row"><button ref={go} type="submit" class="btn primary lg" data-verb="commit">{t(busy && doing === 'key' ? 'apiCreating' : again ? 'apiCreateAnyway' : 'apiOpenWith')}</button>
      <button type="button" class="btn lg" onClick={() => (again ? onOpened() : submit(false))}>{t(busy && doing === 'open' ? 'apiOpening' : again ? 'apiSkipKey' : 'apiOpenOnly')}</button></div>
  </fieldset></form>;
}

/** 没监听上的地址，一条一行写明原因。 */
export function DownList({ info }: { info: ApiAccess }) {
  return <div class="line-list api-bad">{downOf(info).map(({ address, state, reason }) => <div key={address} class="line-item addr-bad">
    <span class="status-mark"><i class={`status-dot ${state === 'waiting' ? 'warn' : 'bad'}`} /><span class="mono">{urlOf(address, info.config.port)}</span></span><p class="field-hint">{reason}</p></div>)}</div>;
}

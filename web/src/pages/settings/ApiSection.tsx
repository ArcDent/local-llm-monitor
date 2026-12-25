import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { api, ApiError } from '../../api/client';
import type { ApiAccess, ApiConfig } from '../../api/types';
import { copyText } from '../../components/copyText';
import { Icon } from '../../components/Icon';
import { hold } from '../../components/leaveGuard';
import { keepFocusAway, ModalFrame } from '../../components/ModalFrame';
import type { Notice } from '../../components/Notice';
import { reasonOf, usePolled } from '../../components/usePolled';
import { t } from '../../i18n';
import { still } from '../../motion/core';
import { useSmoothHeight, useSwap } from '../../motion/hooks';
import { downOf, hostsOf, kindIn, liveOf, LOCAL, stateOf, urlOf } from './apiAccess';
import { ApiCall } from './ApiCall';
import { ApiFirst, DownList } from './ApiFirst';
import { type KeyDraft, type KeyPlan, NEW_KEY } from './ApiKeyFields';
import { ApiKeys, type NewState } from './ApiKeys';
import { ApiListen, type Ask } from './ApiListen';
import { ApiResult, type Minted } from './ApiResult';

const CLOSED: NewState = { open: false, direct: false, why: '' };
/** 状态行最多直接列几个地址。 */
const SHORT = 3;

export function ApiSection({ active, notice, onDirty }: { active: boolean; notice: Notice; onDirty: (dirty: boolean) => void }) {
  const { info, error, reload, accept, patch } = usePolled(api.apiAccess, 3000, active);
  const [draft, setDraft] = useState<KeyDraft>(NEW_KEY), [form, setForm] = useState<NewState>(CLOSED);
  const [busy, setBusy] = useState(false), [saving, setSaving] = useState(false), [dirty, setDirty] = useState(false), [calling, setCalling] = useState(false);
  const [result, setResult] = useState<Minted | null>(null);
  const [asking, setAsking] = useState<Ask | null>(null), [askBusy, setAskBusy] = useState(false);
  /** 第一次用的表单已经存了设置、密钥还没结果，先不换画面。 */
  const [setup, setSetup] = useState(false);
  const latest = useRef(info);
  latest.current = info;
  const title = useRef<HTMLHeadingElement>(null), body = useRef<HTMLDivElement>(null), head = useRef<HTMLDivElement>(null), toggle = useRef<HTMLInputElement>(null);
  /** 画面换过去以后焦点去哪。direct 表示直接换，不做交接。 */
  const land = useRef<'' | 'state' | 'title' | 'result' | 'form'>(''), direct = land.current === 'result' || land.current === 'form';

  const fresh = result?.key.id ?? '';
  const view = !info ? 'wait' : setup || !info.config.enabled && !info.keys.length ? 'first' : 'daily';
  useSwap(body, view === 'daily' ? 'daily' : 'before', direct || !info);
  // 没监听上的地址直接出现，没有了才收高。
  const downs = info && view === 'daily' ? downOf(info).length : 0, downsWas = useRef(0);
  useSmoothHeight(head, downs, downs > downsWas.current);
  useLayoutEffect(() => { downsWas.current = downs; }, [downs]);
  useLayoutEffect(() => {
    const to = land.current;
    land.current = '';
    if (!to || view === 'wait') return;
    if (to === 'state') head.current?.querySelector<HTMLElement>('b')?.focus({ preventScroll: true });
    if (to !== 'form' && title.current!.getBoundingClientRect().top < 72) title.current!.scrollIntoView?.({ block: 'center', behavior: 'instant' });
    // 关闭前问过一次，等弹窗退掉再给焦点。
    if (to === 'title') { keepFocusAway(); requestAnimationFrame(() => title.current?.focus({ preventScroll: true })); }
  }, [view]);
  useEffect(() => { onDirty(dirty); }, [dirty]);
  useEffect(() => () => { hold.value = null; }, []);

  const set = (next: Partial<KeyDraft>) => setDraft(now => ({ ...now, ...next }));
  /** 从点下到有结果，拦住切分区和离开。 */
  async function run(work: () => Promise<void>) {
    const mine = { ask: () => notice.show(t('apiBusy'), { tone: 'warn' }) };
    hold.value = mine;
    setBusy(true);
    try { await work(); }
    finally { setBusy(false); if (hold.peek() === mine) hold.value = null; }
  }
  /** 建一把。没建成时按 say 写出原因，填过的内容都留着。 */
  async function mint(plan: KeyPlan, before: ApiAccess, say: 'keyFailed' | 'apiHalf'): Promise<string> {
    try {
      const { key, secret } = await api.createApiKey({ name: plan.name, scope: plan.scope, domains: plan.domains });
      // 都还没监听上时，给已经选好的地址。
      const now = latest.current ?? before, live = liveOf(now), hosts = hostsOf(now), from = live.length ? live : now.config.addresses;
      const at = from.find(address => kindIn(hosts, address) !== 'local') ?? from[0] ?? LOCAL;
      patch(old => ({ ...old, keys: [...old.keys.filter(item => item.id !== key.id), key] }));
      setResult({ key, secret, machine: now.machine_id, addrs: plan.addrs, base: `${urlOf(at, now.config.port)}/api/v1` });
      setDraft(NEW_KEY);
      return '';
    } catch (err) {
      // 断网或者等太久时，密钥可能已经建好，让人先看清单。
      if (err instanceof ApiError && err.status >= 400) return t(say, { reason: reasonOf(err) });
      void reload();
      return t('keyLost', { name: plan.name });
    }
  }
  async function revoke(id: string, before = () => {}): Promise<string> {
    try { await api.revokeApiKey(id); }
    catch (err) {
      if (!(err instanceof ApiError) || err.status !== 404) {
        if (err instanceof ApiError && err.status >= 400) return reasonOf(err);
        const now = await api.apiAccess().catch(() => null);
        if (!now || now.keys.some(key => key.id === id)) return t('keyRevokeUnknown');
      }
    }
    before();
    // 关着，又吊销了最后一把，会换回第一次用的样子。
    if (info && !info.config.enabled && info.keys.length === 1) land.current = 'title';
    patch(now => ({ ...now, keys: now.keys.filter(key => key.id !== id) }));
    return '';
  }
  async function save(config: ApiConfig): Promise<ApiAccess> {
    setSaving(true);
    const next = await api.setApiAccess(config).finally(() => setSaving(false));
    if (view === 'daily') {
      if (!next.config.enabled && !next.keys.length) land.current = 'title';
      notice.show(t(!next.config.enabled ? next.keys.length ? 'apiClosedKeep' : 'apiClosed' : downOf(next).length ? 'apiSavedPart' : 'apiSaved'), next.config.enabled && downOf(next).length ? { tone: 'warn' } : {});
    } else setSetup(true);
    accept(next);
    return next;
  }
  async function confirmAsk() {
    if (!asking || askBusy) return;
    setAskBusy(true);
    await asking.run();
    setAskBusy(false);
    setAsking(null);
  }
  function goSettings(focusAt: ScrollLogicalPosition) {
    toggle.current?.closest('section')?.scrollIntoView?.({ block: focusAt, behavior: still() ? 'instant' : 'smooth' });
    toggle.current?.focus({ preventScroll: true });
  }
  const copy = (value: string) => void copyText(value).then(() => notice.show(t('copiedValue', { value })), () => notice.show(t('copyFailedSelect'), { tone: 'warn' }));

  function daily(info: ApiAccess) {
    const { tone, word } = stateOf(info), live = liveOf(info);
    return <>
      <div ref={head}><div class="entry-head api-state"><div class="stack-xs"><div class="row"><span class="status-mark" role="status"><i class={`status-dot ${error ? 'bad' : tone}`} /><b tabIndex={-1}>{error ? t('entryReadFailed') : word}</b></span></div>
        {error ? <p class="bad-fg">{error}</p> : <>{live.slice(0, SHORT).map(address => { const url = `${urlOf(address, info.config.port)}/api/v1`; return <div key={address}><button type="button" class="copy-line mono" data-verb="copy" aria-label={t('copyThing', { what: `${t('apiBase')} ${url}` })} onClick={() => copy(url)}>{url}<Icon name="copy" size={13} /></button></div>; })}
          {live.length > SHORT && <div><button type="button" class="accent-link" onClick={() => setCalling(true)}>{t('apiMoreAddrs', { count: live.length - SHORT })}</button></div>}</>}</div>
        <div class="row">{error && <button type="button" class="btn" data-verb="refresh" onClick={() => void reload()}>{t('retry')}</button>}<button type="button" class="btn" data-verb="peek" onClick={() => setCalling(true)}>{t('callTitle')}</button>
          <button type="button" class="btn" onClick={() => goSettings('start')}>{t('entryEdit')}</button></div></div>
        {!error && downOf(info).length > 0 && <DownList info={info} />}</div>
      <ApiKeys info={info} fresh={fresh} draft={draft} set={set} form={form} onForm={next => { setForm(next); if (!next.open) setDraft(NEW_KEY); }} busy={busy} locked={saving} quiet={dirty} notice={notice} revoke={revoke} goEnable={() => goSettings('center')}
        patch={change => patch(now => ({ ...now, keys: change(now.keys) }))} create={plan => void run(async () => {
          setForm(now => ({ ...now, why: '' }));
          const why = await mint(plan, info, 'keyFailed');
          setForm(why ? { open: true, direct: true, why } : { open: false, direct: true, why: '' });
        })} />
      <ApiListen info={info} toggle={toggle} locked={busy} save={save} ask={setAsking} onDirty={setDirty} />
      <ApiCall open={calling} info={info} onClose={() => setCalling(false)} />
    </>;
  }

  return <>
    <div class="pick-head entry-title"><h2 ref={title} tabIndex={-1}>{t('settingsApi')}</h2></div>
    <p class="page-sub block-gap">{t('apiIntro')}</p>
    <div ref={body} class="swap-box"><div>
      {!info ? error ? <div class="banner bad" role="alert"><div class="banner-head"><div class="banner-body">{t('apiReadFailed')}</div><button type="button" class="btn" data-verb="refresh" onClick={() => void reload()}>{t('retry')}</button></div></div>
        : <p class="soft" role="status">{t('apiLoading')}</p>
        : view === 'first' ? <ApiFirst info={info} draft={draft} set={set} busy={busy} run={run} save={save} onOpened={() => { land.current = 'state'; setSetup(false); notice.show(t('apiOpened')); }}
          onCreate={async (plan, now) => {
            const why = await mint(plan, now, 'apiHalf');
            land.current = why ? 'form' : 'result';
            if (why) setForm({ open: true, direct: true, why });
            setSetup(false);
          }} /> : daily(info)}</div></div>
    <ModalFrame open={asking !== null} label={asking?.title ?? ''}><h2>{asking?.title}</h2><p>{asking?.body}</p><div class="modal-actions">
      <button type="button" class="btn" disabled={askBusy} onClick={() => setAsking(null)}>{t('cancel')}</button>
      <button type="button" class={`btn ${asking?.danger ? 'danger-solid' : 'primary'}`} disabled={askBusy} onClick={() => void confirmAsk()}>{asking?.label}</button></div></ModalFrame>
    {/* 放在最后，别的弹窗开着时它也在最上面。 */}
    <ApiResult result={result} stale={Boolean(error)} revoke={revoke} onClose={() => { keepFocusAway(); setResult(null); }} onRevoked={name => { keepFocusAway(); setResult(null); notice.show(t('keyRevoked', { name })); }} />
  </>;
}

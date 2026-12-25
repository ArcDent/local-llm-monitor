import type { ComponentChildren, JSX } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { api } from '../../api/client';
import { labelOf } from '../../api/label';
import type { ForwardConfig, ForwardInfo, Instance, InstanceInfo } from '../../api/types';
import { copyText } from '../../components/copyText';
import { Disclosure } from '../../components/Disclosure';
import { Icon } from '../../components/Icon';
import { ModalFrame } from '../../components/ModalFrame';
import type { Notice } from '../../components/Notice';
import { SaveBar } from '../../components/SaveBar';
import { t, type MessageKey } from '../../i18n';
import { still } from '../../motion/core';
import { useSwap } from '../../motion/hooks';
import { AdoptDialog, AdoptPanel } from '../entry/Adopt';
import { CallDialog } from '../entry/CallDialog';
import { addressOf, entryState, readyCount, reasonOf, useForward } from '../entry/forward';
import { EntryModels } from './EntryModels';
import { EntrySetup } from './EntrySetup';

const FIELDS: [keyof ForwardConfig, MessageKey][] = [['enabled', 'entrySwitch'], ['listen', 'listenHost'], ['key_file', 'entryKeyFile'], ['tls_cert', 'entryCert'], ['tls_key', 'entryCertKey']];
/** 刚保存完，统一端口要过一会才读到，隔这么久还没用上才提示。 */
const LAG_MS = 2500;
function useLasting(on: boolean): boolean {
  const [late, setLate] = useState(false);
  useEffect(() => {
    if (!on) { setLate(false); return; }
    const timer = window.setTimeout(() => setLate(true), LAG_MS);
    return () => window.clearTimeout(timer);
  }, [on]);
  return on && late;
}

/** 提示条：出现时直接显示全文，没有了才收高。 */
function Tip({ show, tone, children }: { show: boolean; tone: string; children: ComponentChildren }) {
  return <Disclosure open={show} direct><div class="entry-tip"><div class={`banner ${tone}`} role="status"><div class="banner-head">{children}</div></div></div></Disclosure>;
}

interface Props { active: boolean; notice: Notice; onDirty: (dirty: boolean) => void; onNavigate?: (path: string) => void }
export function EntrySection({ active, notice, onDirty, onNavigate }: Props) {
  const [adoptBusy, setAdoptBusy] = useState(false);
  const forward = useForward(3000, active || adoptBusy), { info, error, reload, accept } = forward;
  const [instances, setInstances] = useState<InstanceInfo[] | null>(null);
  const [draft, setDraft] = useState<ForwardConfig | null>(null);
  const [saveError, setSaveError] = useState('');
  const [busy, setBusy] = useState<'save' | 'restart' | null>(null);
  const [closing, setClosing] = useState(false);
  const [calling, setCalling] = useState<{ id?: string } | null>(null);
  const [adopting, setAdopting] = useState<Instance | null>(null);
  const [wanted, setWanted] = useState<{ id: string } | null>(null);
  const body = useRef<HTMLDivElement>(null), title = useRef<HTMLHeadingElement>(null), settings = useRef<HTMLElement>(null), listen = useRef<HTMLInputElement>(null);
  const grab = useRef(false), opened = useRef(false);

  const saved = info?.config, fresh = Boolean(saved && !saved.enabled && !saved.listen);
  const view = !info ? 'wait' : fresh ? 'setup' : 'daily';
  // 读到以前没有旧内容可以交接，只在第一次开启时换过去。
  useSwap(body, view === 'daily' ? 'daily' : 'before');
  useEffect(() => { setAdoptBusy(info?.adopt?.state === 'running'); }, [info?.adopt?.state]);
  const adoptMark = `${info?.adopt?.state}|${info?.adopt?.step}`;
  useEffect(() => {
    if (!active) return;
    let off = false;
    void api.instances().then(({ instances: list }) => { if (!off) setInstances((list ?? []).filter(item => !item.instance.DeletedAt)); }, () => { if (!off) setInstances(now => now ?? []); });
    return () => { off = true; };
  }, [active, adoptMark]);
  useLayoutEffect(() => {
    if (view !== 'daily' || !opened.current) return;
    opened.current = false;
    const head = body.current?.querySelector<HTMLElement>('.entry-head b');
    head?.focus({ preventScroll: true });
    if (head && head.getBoundingClientRect().top < 72) body.current!.scrollIntoView?.({ block: 'start', behavior: 'instant' });
  }, [view]);

  const now = draft ?? saved, changes = saved && now ? FIELDS.filter(([key]) => (typeof now[key] === 'string' ? now[key].trim() : now[key]) !== saved[key]).map(([, label]) => label) : [];
  const dirty = changes.length > 0 && !fresh;
  useEffect(() => { onDirty(dirty); }, [dirty]);

  const list = instances ?? [];
  const nameOf = (id: string) => { const found = list.find(({ instance }) => instance.ID === id); return found ? labelOf(found.instance) : id; };
  const addressFor = (id: string) => { const found = list.find(({ instance }) => instance.ID === id); return found ? addressOf(found.instance.Config) : ''; };
  const go = (path: string) => onNavigate?.(path);
  const link = (path: string, label: string, cls = 'accent-link') => <a class={cls} href={path} onClick={e => { if (onNavigate) { e.preventDefault(); onNavigate(path); } }}>{label}</a>;
  const copy = (value: string) => void copyText(value).then(() => notice.show(t('copiedValue', { value })), () => notice.show(t('copyFailedSelect'), { tone: 'warn' }));

  async function save(next: ForwardConfig) {
    setBusy('save');
    setSaveError('');
    try {
      accept(await api.setForward({ ...next, listen: next.listen.trim(), key_file: next.key_file.trim(), tls_cert: next.tls_cert.trim(), tls_key: next.tls_key.trim() }));
      setDraft(null);
      notice.show(t(next.enabled ? 'entrySaved' : 'entryClosed'));
    } catch (err) { setSaveError(reasonOf(err)); }
    finally { setBusy(null); setClosing(false); }
  }
  async function restart() {
    setBusy('restart');
    setSaveError('');
    try { accept(await api.restartForward()); notice.show(t('entryRestarted')); }
    catch (err) { setSaveError(reasonOf(err)); }
    finally { setBusy(null); }
  }

  const state = entryState(info, Boolean(error)), stale = useLasting(Boolean(info?.config.enabled && !info.applied && !error));
  const missing = info?.config.enabled ? info.status?.unknown_models?.[0]?.model : undefined, lastMissing = useRef('');
  if (missing) lastMissing.current = missing;
  const down = Boolean(info?.config.enabled && !info.status && (info.service === 'stopped' || info.service === 'failed'));
  const active_ = info?.status?.active ?? 0;

  function daily(info: ForwardInfo, now: ForwardConfig) {
    const owner = now.listen.trim() !== info.config.listen && list.find(({ instance }) => addressOf(instance.Config) === now.listen.trim());
    const set = (patch: Partial<ForwardConfig>) => { setDraft({ ...now, ...patch }); setSaveError(''); };
    const text = (key: 'listen' | 'key_file' | 'tls_cert' | 'tls_key', props: JSX.InputHTMLAttributes<HTMLInputElement> = {}) => <input id={`entry-${key}`} class="input mono" type="text" value={now[key]} disabled={busy === 'save'}
      autocomplete="off" spellcheck={false} {...props} onInput={e => set({ [key]: e.currentTarget.value })} />;
    const restartButton = <button type="button" class="btn" data-verb="refresh" disabled={busy !== null} onClick={() => void restart()}>{t(busy === 'restart' ? 'restarting' : 'entryRestart')}</button>;
    return <>
      <div class="entry-head"><div class="stack-xs">
        <div class="row"><span class="status-mark" role="status"><i class={`status-dot ${state.tone}`} /><b tabIndex={-1}>{t(state.word)}</b></span>
          {state.live && <span class="soft">{t('entryReady', { count: readyCount(info) })}{active_ > 0 && t('entryActive', { count: active_ })}</span>}</div>
        {state.live && <div><button type="button" class="copy-line mono" data-verb="copy" aria-label={t('copyThing', { what: `${t('settingsEntry')} ${info.status!.listen}` })} onClick={() => copy(info.status!.listen)}>{info.status!.listen}<Icon name="copy" size={13} /></button></div>}
        {state.reason && <p class={state.tone === 'bad' ? 'bad-fg' : 'warn-fg'}>{state.reason}</p>}</div>
        <div class="row">{error && <button type="button" class="btn" data-verb="refresh" onClick={() => void reload()}>{t('retry')}</button>}{down && !error && restartButton}
          <button type="button" class="btn" onClick={() => setCalling({})}>{t('callTitle')}</button>
          <button type="button" class="btn" onClick={() => { settings.current?.scrollIntoView?.({ block: 'start', behavior: still() ? 'instant' : 'smooth' }); listen.current?.focus({ preventScroll: true }); }}>{t('entryEdit')}</button></div></div>
      <Tip show={stale && !down} tone="warn"><div class="banner-body">{t(info.status ? 'entryStale' : 'entryUnreached')}{info.service_reason}</div></Tip>
      <Tip show={info.outdated && !error} tone="accent"><div class="banner-body">{t('entryOutdated', { count: active_ })}</div>{restartButton}</Tip>
      <Tip show={Boolean(missing) && !error} tone="warn"><div class="banner-body">{t('entryMissing')}<span class="model-id">{missing ?? lastMissing.current}</span>{t('entryMissingEnd')}</div>
        <button type="button" class="btn" data-verb="add" onClick={() => setWanted({ id: missing ?? '' })}>{t('modelIdAdd')}</button></Tip>
      <EntryModels forward={forward} info={info} instances={list} nameOf={nameOf} notice={notice} wanted={wanted} link={link} onCall={id => setCalling({ id })} />
      <section ref={settings} class="list-group" aria-label={t('entrySettings')}><form onSubmit={e => { e.preventDefault(); if (dirty && !busy) apply(now); }}>
        <div class="pick-head"><h2>{t('settings')}</h2></div>
        <label class="check-row block-gap"><input type="checkbox" checked={now.enabled} disabled={busy === 'save'} onChange={e => set({ enabled: e.currentTarget.checked })} />{t('entryEnable')}</label>
        <div class="field-grid">
          <div class="field"><label for="entry-listen">{t('listenHost')}</label>{text('listen', { ref: listen })}<span class="field-hint">{t('entryListenHint')}</span>
            {owner && <div class="row field-hint"><span class="warn-fg">{t('entryPortOwner', { port: now.listen.trim().split(':').at(-1)!, name: labelOf(owner.instance) })}</span>
              {owner.status.State === 'running' && <button type="button" class="accent-link" onClick={() => setAdopting(owner.instance)}>{t('entryAdoptThis')}</button>}</div>}</div>
          <div class="field"><label for="entry-key_file">{t('entryKeyFile')}</label>{text('key_file', { placeholder: t('entryKeyAuto') })}<span class="field-hint">{t('entryKeyHint')}</span></div>
          <div class="field"><label for="entry-tls_cert">{t('entryCert')}</label>{text('tls_cert', { placeholder: '/etc/llm/tls.crt' })}</div>
          <div class="field"><label for="entry-tls_key">{t('entryCertKey')}</label>{text('tls_key', { placeholder: '/etc/llm/tls.key' })}</div></div>
        {saveError && <div class="banner bad model-warn" role="alert"><div class="banner-body">{saveError}</div></div>}
        <SaveBar label={t('entrySaveBar')} items={dirty ? [changes.map(key => t(key)).join(t('listSeparator'))] : []}>
          <button type="button" class="btn ghost" data-verb="cancel" disabled={busy !== null} onClick={() => { setDraft(null); setSaveError(''); listen.current?.focus({ preventScroll: true }); }}>{t('discard')}</button>
          <button type="submit" class="btn primary" data-verb="commit" disabled={busy !== null}>{t(busy === 'save' ? 'saving' : 'remoteApply')}</button></SaveBar></form></section>
    </>;
  }
  /** 关闭会中断请求，先问一次。 */
  function apply(next: ForwardConfig) { if (saved?.enabled && !next.enabled) setClosing(true); else void save(next); }

  return <>
    <div class="pick-head entry-title"><h2 ref={title} tabIndex={-1}>{t('settingsEntry')}</h2></div>
    <p class="page-sub block-gap">{t('entryIntro')}</p>
    <AdoptPanel forward={forward} nameOf={nameOf} addressFor={addressFor} grab={grab} home={() => title.current} onNavigate={go} />
    <div ref={body} class="swap-box"><div>
      {!info ? error ? <div class="banner bad" role="alert"><div class="banner-head"><div class="banner-body">{error}</div><button type="button" class="btn" data-verb="refresh" onClick={() => void reload()}>{t('retry')}</button></div></div>
        : <p class="soft" role="status">{t('entryLoading')}</p>
        : fresh ? <EntrySetup forward={forward} info={info} instances={instances} link={link} onOpened={next => {
          opened.current = true;
          accept(next);
          notice.show(t('entryOpened', { count: next.models.length }));
        }} /> : daily(info, now!)}</div></div>
    <CallDialog open={calling !== null} first={calling?.id} info={info} failed={Boolean(error)} onClose={() => setCalling(null)} />
    <AdoptDialog target={adopting} info={info} nameOf={nameOf} draft={changes.some(key => key !== 'listenHost')} onClose={() => setAdopting(null)}
      onAccepted={next => { grab.current = true; setAdopting(null); setDraft(null); accept(next); }} />
    <ModalFrame open={closing} label={t('entryCloseTitle')}><h2>{t('entryCloseTitle')}</h2><p>{t('entryCloseBody', { count: active_ })}</p>
      <div class="modal-actions"><button type="button" class="btn" disabled={busy !== null} onClick={() => setClosing(false)}>{t('cancel')}</button>
        <button type="button" class="btn primary" disabled={busy !== null} onClick={() => { if (now) void save(now); }}>{t('entryCloseConfirm')}</button></div></ModalFrame>
  </>;
}

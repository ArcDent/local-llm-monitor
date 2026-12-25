import type { RefObject } from 'preact';
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import type { ApiAccess, ApiConfig } from '../../api/types';
import { session } from '../../auth/session';
import { Disclosure } from '../../components/Disclosure';
import { SaveBar } from '../../components/SaveBar';
import { reasonOf } from '../../components/usePolled';
import { t } from '../../i18n';
import { focusProblem, hostsOf, kindIn, portOf } from './apiAccess';
import { HostPicks, Problem, Warn } from './ApiKeyFields';

interface Draft { on: boolean; picked: string[]; port: string }
/** 要先问一次的改动，确认以后走 run。 */
export interface Ask { title: string; body: string; label: string; danger: boolean; run: () => Promise<void> }
interface Props {
  info: ApiAccess;
  /** 「修改设置」「去开启」把焦点放到这里。 */
  toggle: RefObject<HTMLInputElement>;
  /** 正在新建密钥，等它完了再存。 */
  locked: boolean;
  save: (config: ApiConfig) => Promise<unknown>;
  ask: (ask: Ask) => void;
  onDirty: (dirty: boolean) => void;
}
const same = (a: string[], b: string[]) => a.length === b.length && a.every(item => b.includes(item));

/** 监听设置：开关、地址和端口，底部保存条。会让人连不上的改动先问一次。 */
export function ApiListen({ info, toggle, locked, save, ask, onDirty }: Props) {
  const saved = info.config, clean: Draft = { on: saved.enabled, picked: saved.addresses, port: String(saved.port) };
  const [draft, setDraft] = useState<Draft | null>(null), now = draft ?? clean;
  const [errors, setErrors] = useState({ hosts: '', port: '', save: '' });
  const [busy, setBusy] = useState(false);
  const root = useRef<HTMLFormElement>(null), portID = useId();
  const hosts = hostsOf(info);
  const changes = [now.on !== saved.enabled && t('apiSwitch'), !same(now.picked, saved.addresses) && t('apiAddrs'), now.port.trim() !== clean.port && t('apiPort')].filter((item): item is string => Boolean(item));
  const dirty = changes.length > 0, back = !saved.enabled && info.keys.length > 0, last = useRef(info.keys.length);
  if (back) last.current = info.keys.length;
  useEffect(() => { onDirty(dirty); return () => onDirty(false); }, [dirty]);

  const set = (patch: Partial<Draft>) => { setDraft({ ...now, ...patch }); setErrors({ hosts: '', port: '', save: '' }); };
  async function commit(next: ApiConfig) {
    setBusy(true);
    try {
      await save(next);
      setDraft(null);
      requestAnimationFrame(() => toggle.current?.focus({ preventScroll: true }));
    }
    catch (err) { setErrors({ hosts: '', port: '', save: t('apiSaveFailed', { reason: reasonOf(err) }) }); }
    finally { setBusy(false); }
  }
  function apply() {
    const port = portOf(now.port), gone = saved.addresses.filter(address => !now.picked.includes(address)), next = { enabled: now.on, port, addresses: now.picked };
    if (!now.picked.length || !port) { setErrors({ hosts: now.picked.length ? '' : t('apiHostRequired'), port: port ? '' : t('apiPortInvalid'), save: '' }); focusProblem(root.current); return; }
    const run = () => commit(next), stay = session.value?.scope === 'remote' ? t('apiStay') : '';
    if (!saved.enabled) { void run(); return; }
    if (!now.on) {
      const recent = info.keys.filter(key => Date.now() - key.last_used_at < 86400000).map(key => key.name), names = recent.slice(0, 3).join(t('listSeparator'));
      ask({ title: t('apiCloseTitle'), label: t('entryCloseConfirm'), danger: true, run, body: (recent.length ? t('apiCloseRecent', { names: recent.length > 3 ? t('apiCloseMany', { names, count: recent.length }) : names }) : '')
        + t('apiCloseBody') + (info.keys.length ? t('apiCloseKeys', { count: info.keys.length }) : '') + stay });
    } else if (port !== saved.port) ask({ title: t('apiPortTitle', { port }), body: t('apiPortBody') + stay, label: t('apiApply'), danger: false, run });
    else if (gone.length) ask({ title: t('apiDropTitle', { addresses: gone.join(t('listSeparator')) }), body: t('apiDropBody'), label: t('apiApply'), danger: false, run });
    else void run();
  }

  return <section class="list-group api-form" aria-label={t('apiListen')}><form ref={root} onSubmit={e => { e.preventDefault(); if (dirty && !busy && !locked) apply(); }}>
    <div class="pick-head"><h2>{t('apiListen')}</h2></div>
    <fieldset class="bare" disabled={busy}>
      <label class="check-row"><input ref={toggle} type="checkbox" checked={now.on} onChange={e => set({ on: e.currentTarget.checked })} />{t('apiEnable')}</label>
      <Disclosure open={back}><p class="field-hint api-return">{t('apiReturn', { count: last.current })}</p></Disclosure>
      <div class="stack"><div data-bad={errors.hosts ? '' : undefined}><span class="field-label">{t('apiAddrs')}</span>
        <HostPicks hosts={hosts} picked={now.picked} onToggle={(address, on) => set({ picked: on ? [...now.picked, address] : now.picked.filter(item => item !== address) })} /><Problem>{errors.hosts}</Problem>
        <Warn show={now.picked.some(address => kindIn(hosts, address) === 'lan')}>{t('apiLanNote')}</Warn></div>
        <div><div class="inline-field"><label for={portID}>{t('apiPort')}</label><input id={portID} class="input mono api-port" value={now.port} inputMode="numeric" autocomplete="off" aria-invalid={errors.port ? true : undefined}
          onInput={e => set({ port: e.currentTarget.value })} /></div><Problem>{errors.port}</Problem></div></div>
    </fieldset>
    {errors.save && <div class="banner bad model-warn" role="alert"><div class="banner-body">{errors.save}</div></div>}
    <SaveBar label={t('apiSaveBar')} items={dirty ? [changes.join(t('listSeparator'))] : []}>
      <button type="button" class="btn ghost" data-verb="cancel" disabled={busy} onClick={() => { setDraft(null); setErrors({ hosts: '', port: '', save: '' }); toggle.current?.focus({ preventScroll: true }); }}>{t('discard')}</button>
      <button type="submit" class="btn primary" data-verb="commit" disabled={busy || locked}>{t(busy ? 'saving' : 'remoteApply')}</button></SaveBar></form></section>;
}

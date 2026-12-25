import type { ComponentChildren } from 'preact';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { api, ApiError } from '../../api/client';
import type { ApiAccess, ApiKey, KeyScope } from '../../api/types';
import { Disclosure } from '../../components/Disclosure';
import { MenuButton } from '../../components/Menu';
import { ModalFrame } from '../../components/ModalFrame';
import type { Notice } from '../../components/Notice';
import { reasonOf } from '../../components/usePolled';
import { t } from '../../i18n';
import { arrive, fade } from '../../motion/changes';
import { useSlide, useSmoothHeight, useSwap } from '../../motion/hooks';
import { cleanDomains, dateText, domainProblem, focusProblem, nameProblem, SCOPES, usedText } from './apiAccess';
import { checkKey, DomainFold, type KeyDraft, type KeyErrors, KeyFields, type KeyPlan, planKey, Problem, ScopePick, WhoPick } from './ApiKeyFields';

const same = (a: ApiKey, b: ApiKey) => a.name === b.name && a.scope === b.scope && a.domains.join() === b.domains.join();
/** 超过这么多把才给查找框。 */
const FIND_OVER = 8;

interface RowProps {
  item: ApiKey;
  info: ApiAccess;
  notice: Notice;
  onSaved: (key: ApiKey) => void;
  /** 编辑时发现已经被别处吊销。 */
  onGone: (row: HTMLElement | null) => void;
  onRevoke: () => void;
}
function KeyRow({ item, info, notice, onSaved, onGone, onRevoke }: RowProps) {
  const [mode, setMode] = useState<'' | 'edit' | 'domains'>('');
  const shown = useRef<string>(mode), row = useRef<HTMLDivElement>(null), slot = useRef<HTMLDivElement>(null);
  if (mode) shown.current = mode;
  useSwap(slot, shown.current);
  // 展开以后才能放焦点，所以写在这里，不写在表单里。
  useLayoutEffect(() => { if (mode === 'edit') slot.current?.querySelector<HTMLElement>('.input')?.focus({ preventScroll: true }); }, [mode]);
  const scope = SCOPES.find(({ id }) => id === item.scope)!, extra = item.domains.length - 1;
  function close() { setMode(''); row.current?.querySelector<HTMLElement>('[aria-haspopup]')?.focus({ preventScroll: true }); }
  const created = <div class="soft">{t('keyCreatedAt', { time: dateText(item.created_at) })}</div>;
  return <div ref={row} class="line-item" data-key={item.id}><div class="line-row key-row"><div class="line-main">
    <div class="key-top"><span class="line-name" tabIndex={-1}>{item.name}</span><span class={`badge scope-${item.scope}${scope.tone}`}>{t(scope.label)}</span></div>
    <div class="line-sub key-sub"><span class="mono">{item.id}</span>
      {item.domains.length > 0 ? <span class="key-domain"><span class="mono key-domain-one">{item.domains[0]}</span><button type="button" class="accent-link" aria-expanded={mode === 'domains'} onClick={() => setMode(mode === 'domains' ? '' : 'domains')}>
        {mode === 'domains' ? t('keyCollapse') : extra > 0 ? t('keyDomainsMore', { count: extra }) : t('keyDetails')}</button></span> : <span>{t('keyDomainNone')}</span>}
      <span class="key-used">{usedText(item)}</span></div></div>
    <MenuButton label={t('keyMore', { name: item.name })} items={[{ label: t('keyEdit'), onSelect: () => setMode('edit') }, { label: t('keyRevoke'), danger: true, onSelect: onRevoke }]} /></div>
    <Disclosure open={mode !== ''}><div ref={slot} class="swap-box"><div>{mode === 'edit' ? <EditForm key="edit" item={item} info={info} created={created} onCancel={close}
      onSaved={key => { onSaved(key); close(); notice.show(t('keySaved', { name: key.name })); }} onGone={() => onGone(row.current)} />
      : <div key="domains" class="entry-inline key-domains">{item.domains.map(domain => <div key={domain} class="mono">{domain}</div>)}{created}</div>}</div></div></Disclosure></div>;
}

function EditForm({ item, info, created, onCancel, onSaved, onGone }: { item: ApiKey; info: ApiAccess; created: ComponentChildren; onCancel: () => void; onSaved: (key: ApiKey) => void; onGone: () => void }) {
  const [name, setName] = useState(item.name), [scope, setScope] = useState<KeyScope>(item.scope), [domains, setDomains] = useState(item.domains), [open, setOpen] = useState(item.domains.length > 0);
  const [errors, setErrors] = useState<KeyErrors>({}), [fail, setFail] = useState(''), [busy, setBusy] = useState(false);
  const root = useRef<HTMLFormElement>(null), id = useId(), from = useRef(item);
  async function submit(e: Event) {
    e.preventDefault();
    if (busy) return;
    // 三项一起存，别处刚改过时不能拿旧的盖回去。
    if (!same(from.current, item)) {
      from.current = item;
      setName(item.name); setScope(item.scope); setDomains(item.domains); setErrors({});
      setFail(t('keyChanged'));
      return;
    }
    const list = cleanDomains(domains), found = { name: nameProblem(name.trim(), info.keys, item.id), domains: list.map(domainProblem) }, bad = found.domains.some(Boolean);
    setDomains(list);
    setErrors(found);
    if (bad) setOpen(true);
    if (found.name || bad) { focusProblem(root.current); return; }
    setBusy(true);
    setFail('');
    try {
      const { key } = await api.updateApiKey(item.id, { name: name.trim(), scope, domains: list });
      setBusy(false);
      onSaved(key);
    }
    catch (err) {
      setBusy(false);
      if (err instanceof ApiError && err.status === 404) onGone(); else setFail(t('apiSaveFailed', { reason: reasonOf(err) }));
    }
  }
  return <form ref={root} onSubmit={e => void submit(e)} onKeyDown={e => { if (e.key === 'Escape' && !e.isComposing && !busy) { e.stopPropagation(); onCancel(); } }}><fieldset class="bare stack api-form key-edit" disabled={busy}>{created}
    <div class="entry-host field"><label for={id}>{t('keyName')}</label><input id={id} class="input" value={name} maxLength={40} autocomplete="off" aria-invalid={errors.name ? true : undefined}
      onInput={e => { setName(e.currentTarget.value); setErrors({ ...errors, name: '' }); }} /><Problem>{errors.name}</Problem></div>
    <div><span class="field-label">{t('keyScope')}</span><ScopePick value={scope} onPick={setScope} /></div>
    <DomainFold values={domains} onChange={next => { setDomains(next); setErrors({ ...errors, domains: [] }); }} open={open} onToggle={setOpen} errors={errors.domains} keys={info.keys} port={info.config.port} />
    {fail && <div class="banner bad" role="alert"><div class="banner-body">{fail}</div></div>}
    <div class="row"><button type="submit" class="btn primary" data-verb="commit">{t(busy ? 'saving' : 'keySave')}</button><button type="button" class="btn ghost" data-verb="cancel" onClick={onCancel}>{t('cancel')}</button><span class="field-hint">{t('keySaveHint')}</span></div>
  </fieldset></form>;
}

/** 新建表单的开合和没建成的原因，从第一次用的那张表单换过来时也用。 */
export interface NewState { open: boolean; direct: boolean; why: string }
interface Props {
  info: ApiAccess;
  /** 结果弹窗还开着的那把，关掉以后才进清单。 */
  fresh: string;
  draft: KeyDraft;
  set: (patch: Partial<KeyDraft>) => void;
  form: NewState;
  onForm: (next: NewState) => void;
  busy: boolean;
  /** 正在存监听设置，等它完了再新建。 */
  locked: boolean;
  /** 保存条升起来时，这里的主按钮退成描边。 */
  quiet: boolean;
  create: (plan: KeyPlan) => void;
  goEnable: () => void;
  notice: Notice;
  patch: (change: (keys: ApiKey[]) => ApiKey[]) => void;
  revoke: (id: string, before: () => void) => Promise<string>;
}

/** 新建和清单。只有自己点出来的增删才移动。 */
export function ApiKeys({ info, fresh, draft, set, form, onForm, busy, locked, quiet, create, goEnable, notice, patch, revoke }: Props) {
  const [find, setFind] = useState('');
  const [errors, setErrors] = useState<KeyErrors>({});
  const [changes, setChanges] = useState(0);
  const [doomed, setDoomed] = useState<ApiKey | null>(null), [revoking, setRevoking] = useState(false), [why, setWhy] = useState('');
  const [, tick] = useState(0);
  const root = useRef<HTMLElement>(null), box = useRef<HTMLDivElement>(null), addButton = useRef<HTMLButtonElement>(null), newForm = useRef<HTMLFormElement>(null), was = useRef(fresh), enabled = useRef(info.config.enabled);
  const token = `${changes}|${fresh}`;
  useSmoothHeight(box, token);
  useSlide(box, token);
  // 「3 分钟前」自己会变旧。
  useEffect(() => { const timer = window.setInterval(() => tick(n => n + 1), 30000); return () => window.clearInterval(timer); }, []);

  const all = info.keys.filter(key => key.id !== fresh).sort((a, b) => b.created_at - a.created_at), word = find.trim().toLowerCase(), searching = all.length > FIND_OVER && word;
  const hits = searching ? all.filter(key => [key.name, key.id, ...key.domains].some(text => text.toLowerCase().includes(word))) : all;
  const rowOf = (id: string) => root.current?.querySelector<HTMLElement>(`[data-key="${id}"]`);
  const home = () => addButton.current?.focus({ preventScroll: true });
  const plan = planKey(draft, info, info.config.addresses, info.config.port), off = !info.config.enabled;

  // 弹窗关掉以后新的一行才进来，看得见它落在哪。
  useLayoutEffect(() => {
    const id = was.current;
    was.current = fresh;
    if (!id || fresh || root.current?.closest('[inert]')) return;
    const row = rowOf(id);
    if (!row) { home(); return; }
    arrive(row);
    row.querySelector<HTMLElement>('.line-name')?.focus({ preventScroll: true });
    if (row.getBoundingClientRect().top < 72 || row.getBoundingClientRect().bottom > innerHeight) row.scrollIntoView?.({ block: 'center', behavior: 'instant' });
  }, [fresh]);
  useLayoutEffect(() => {
    if (!form.open) return;
    setErrors({});
    newForm.current?.querySelector<HTMLElement>('.input')?.focus({ preventScroll: !form.why });
  }, [form.open]);
  // 从「去开启」过去开好了，回到没填完的表单。
  useLayoutEffect(() => {
    const before = enabled.current;
    enabled.current = info.config.enabled;
    if (!before && info.config.enabled && form.open) newForm.current?.scrollIntoView?.({ block: 'nearest' });
  }, [info.config.enabled]);

  function submit(e: Event) {
    e.preventDefault();
    if (busy || locked || off && plan.phone) return;
    const found = checkKey(plan, info.keys);
    set({ domains: plan.domains, ...(found?.domains?.some(Boolean) ? { domainsOpen: true } : {}) });
    setErrors(found ?? {});
    if (found) { focusProblem(newForm.current); return; }
    setFind('');
    create(plan);
  }
  async function confirmRevoke() {
    if (!doomed || revoking) return;
    setRevoking(true);
    setWhy('');
    const { id, name } = doomed, reason = await revoke(id, () => { fade(rowOf(id)); setChanges(n => n + 1); });
    setRevoking(false);
    if (reason) { setWhy(reason); return; }
    setDoomed(null);
    requestAnimationFrame(home);
    notice.show(t('keyRevoked', { name }));
  }
  const close = () => { onForm({ open: false, direct: false, why: '' }); home(); };

  return <section ref={root} aria-label={t('keys')}>
    <div class="pick-head entry-tools"><h2>{all.length ? t('keyCount', { count: all.length }) : t('keys')}</h2>
      {all.length > FIND_OVER && <input class="input model-search" type="search" value={find} placeholder={t('keyFind')} aria-label={t('keyFindLabel')} onInput={e => setFind(e.currentTarget.value)} />}
      <button ref={addButton} type="button" class={form.open || quiet ? 'btn' : 'btn primary'} data-verb="add" aria-expanded={form.open} disabled={busy} onClick={() => (form.open ? close() : onForm({ open: true, direct: false, why: '' }))}>{t('keyNew')}</button></div>
    <Disclosure open={form.open} direct={form.direct}><form ref={newForm} onSubmit={submit} onKeyDown={e => { if (e.key === 'Escape' && !e.isComposing && !busy) { e.stopPropagation(); close(); } }}><fieldset class="bare stack api-form key-new" disabled={busy}>
      <WhoPick value={draft.who} onPick={who => { set({ who }); setErrors({}); }} />
      <KeyFields draft={draft} set={next => { set(next); setErrors({ name: 'name' in next ? '' : errors.name, domains: 'domains' in next ? [] : errors.domains, addrs: '' }); }} plan={plan} info={info} errors={errors} port={info.config.port} />
      {form.why ? <div class="banner bad" role="alert"><div class="banner-body">{form.why}</div></div>
        : off && (plan.phone ? <div class="banner warn" role="status"><div class="banner-head"><div class="banner-body">{t('keyOffPhone')}</div><button type="button" class="btn" onClick={goEnable}>{t('keyGoEnable')}</button></div></div>
          : <div class="banner accent" role="status"><div class="banner-body">{t('keyOffApp')}</div></div>)}
      <div class="row"><button type="submit" class="btn primary" data-verb="commit" disabled={busy || locked || off && plan.phone}>{t(busy ? 'apiCreating' : 'keyCreate')}</button><button type="button" class="btn ghost" data-verb="cancel" onClick={close}>{t('cancel')}</button></div>
    </fieldset></form></Disclosure>
    <div ref={box} class="line-list">{hits.map(item => <KeyRow key={item.id} item={item} info={info} notice={notice} onSaved={key => patch(keys => keys.map(old => (old.id === key.id ? key : old)))}
      onRevoke={() => { setWhy(''); setDoomed(item); }} onGone={row => { fade(row); setChanges(n => n + 1); patch(keys => keys.filter(key => key.id !== item.id)); requestAnimationFrame(home); notice.show(t('keyGone'), { tone: 'warn' }); }} />)}</div>
    {!hits.length && <p class="soft" role="status">{all.length ? t('keyNotFound', { word: find.trim() }) : t('keyEmpty')}</p>}
    <ModalFrame open={doomed !== null} label={t('keyRevokeTitle', { name: doomed?.name ?? '' })}><h2>{t('keyRevokeTitle', { name: doomed?.name ?? '' })}</h2><p>{t('keyRevokeBody')}</p>{why && <p class="bad-fg" role="alert">{why}</p>}
      <div class="modal-actions"><button type="button" class="btn" disabled={revoking} onClick={() => setDoomed(null)}>{t('cancel')}</button>
        <button type="button" class="btn danger-solid" disabled={revoking} onClick={() => void confirmRevoke()}>{t(revoking ? 'keyRevoking' : 'keyRevokeConfirm')}</button></div></ModalFrame>
  </section>;
}

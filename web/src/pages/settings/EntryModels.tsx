import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { api } from '../../api/client';
import { labelOf } from '../../api/label';
import type { ForwardInfo, InstanceInfo, ModelIDOwner } from '../../api/types';
import { Disclosure } from '../../components/Disclosure';
import { MenuButton } from '../../components/Menu';
import type { Notice } from '../../components/Notice';
import { t } from '../../i18n';
import { fade } from '../../motion/changes';
import { useSlide, useSmoothHeight } from '../../motion/hooks';
import { type Forward, idProblem, idsOf, modelState, ownerOf, reasonOf, sameID, takenOf } from '../entry/forward';

/** 超过这么多个标识才给查找框。 */
const FIND_OVER = 8;
type What = 'move' | 'rename' | 'remove';
interface Asking { id: string; what: What }

interface Props {
  forward: Forward;
  info: ForwardInfo;
  instances: InstanceInfo[];
  nameOf: (id: string) => string;
  notice: Notice;
  /** 从提示条点「添加标识」时带过来的标识，每点一次换一个新对象。 */
  wanted: { id: string } | null;
  link: (path: string, label: string, cls?: string) => ComponentChildren;
  onCall: (id: string) => void;
}

/** 标识清单：谁在用、能不能调用，加、改名、换归属和去掉。只有自己点出来的增删换位才移动。 */
export function EntryModels({ forward, info, instances, nameOf, notice, wanted, link, onCall }: Props) {
  const [find, setFind] = useState('');
  const [adding, setAdding] = useState(false);
  const [addTo, setAddTo] = useState('');
  const [addID, setAddID] = useState('');
  const [asking, setAsking] = useState<Asking | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [changes, setChanges] = useState(0);
  const root = useRef<HTMLElement>(null), box = useRef<HTMLDivElement>(null), addButton = useRef<HTMLButtonElement>(null), addInput = useRef<HTMLInputElement>(null);
  /** 改名后仍是同一行，展开着的表单才能照常收起。 */
  const rowKeys = useRef(new Map<string, string>()), rows = useRef(0);
  const keyOf = (id: string) => { if (!rowKeys.current.has(id)) rowKeys.current.set(id, String(++rows.current)); return rowKeys.current.get(id)!; };
  useSmoothHeight(box, changes);
  useSlide(box, String(changes));

  const stateOf = (id: string) => instances.find(({ instance }) => instance.ID === id)?.status.State;
  const all = [...info.models].sort((a, b) => nameOf(a.instance_id).localeCompare(nameOf(b.instance_id)));
  const word = find.trim().toLowerCase(), searching = all.length > FIND_OVER && word, hits = searching ? all.filter(item => item.model_id.toLowerCase().includes(word)) : all;
  const target = addTo || instances[0]?.instance.ID || '';

  useLayoutEffect(() => {
    if (!wanted) return;
    openAdd(wanted.id);
  }, [wanted]);
  useLayoutEffect(() => { if (adding) addInput.current?.focus({ preventScroll: true }); }, [adding, wanted]);
  useLayoutEffect(() => { if (asking) root.current?.querySelector<HTMLElement>('.entry-inline :is(input, select, button)')?.focus({ preventScroll: true }); }, [asking]);

  function openAdd(id: string) { setAsking(null); setAddID(id); setError(''); setAdding(true); }
  function closeAdd() { setAdding(false); setError(''); addButton.current?.focus({ preventScroll: true }); }
  function ask(item: ModelIDOwner, what: What) {
    setAdding(false);
    setError('');
    setDraft(what === 'rename' ? item.model_id : instances.find(({ instance }) => instance.ID !== item.instance_id)?.instance.ID ?? '');
    setAsking({ id: item.model_id, what });
  }
  const moreOf = (id: string) => [...root.current?.querySelectorAll<HTMLElement>('[data-id]') ?? []].find(el => el.dataset.id === id)?.querySelector<HTMLElement>('[aria-haspopup]');
  function closeAsk() { if (asking) moreOf(asking.id)?.focus({ preventScroll: true }); setAsking(null); setError(''); }

  /** 存一个生产实例的整组标识。成功后按结果显示，清单跟着移动。before 在清单更新之前走，要淡出的那一行这时还在。 */
  async function store(instance: string, ids: string[], move?: Record<string, string>, before = () => {}): Promise<boolean> {
    setBusy(true);
    setError('');
    try {
      const saved = await api.setModelIDs(instance, ids, idsOf(info.models, instance), move);
      before();
      setChanges(n => n + 1);
      forward.setIDs(instance, saved.model_ids);
      void forward.reload();
      return true;
    } catch (err) {
      const own = takenOf(err)?.[0];
      setError(own ? t('modelIdTaken', { name: own.label || nameOf(own.instance_id) }) : reasonOf(err));
      void forward.reload();
      return false;
    } finally { setBusy(false); }
  }
  const takenBy = (id: string, but?: string) => { const own = ownerOf(info.models, id); return own && !(but && sameID(own.model_id, but)) ? nameOf(own.instance_id) : undefined; };

  async function add(e: Event) {
    e.preventDefault();
    if (busy || !target) return;
    const id = addID.trim(), why = idProblem(id, [id], 0, takenBy(id));
    if (why) { setError(why); addInput.current?.focus({ preventScroll: true }); return; }
    if (!await store(target, [...idsOf(info.models, target), id])) return;
    closeAdd();
    notice.show(t('modelAdded', { id, name: nameOf(target) }));
  }
  async function confirm(item: ModelIDOwner, what: What) {
    if (busy) return;
    const { model_id: id, instance_id: owner } = item, own = idsOf(info.models, owner);
    if (what === 'move') {
      if (!draft || !await store(draft, [...idsOf(info.models, draft), id], { [id]: owner })) return;
      closeAsk();
      notice.show(t('modelMoved', { id, name: nameOf(draft) }));
    } else if (what === 'rename') {
      const next = draft.trim(), why = idProblem(next, [next], 0, takenBy(next, id));
      if (why) { setError(why); return; }
      if (next !== id) {
        if (!await store(owner, own.map(old => (old === id ? next : old)), undefined, () => { rowKeys.current.set(next, keyOf(id)); rowKeys.current.delete(id); })) return;
        notice.show(t('modelRenamed', { id, next }));
      }
      setAsking(null);
      requestAnimationFrame(() => moreOf(next)?.focus({ preventScroll: true }));
    } else {
      const row = moreOf(id)?.closest<HTMLElement>('.line-item');
      if (!await store(owner, own.filter(old => old !== id), undefined, () => fade(row))) return;
      setAsking(null);
      addButton.current?.focus({ preventScroll: true });
      notice.show(t('modelRemoved', { id }));
    }
  }

  const problem = error && <p class="field-hint bad-fg" role="alert">{error}</p>;
  const option = ({ instance, status }: InstanceInfo, state = true) => <option key={instance.ID} value={instance.ID}>{labelOf(instance)}{state && `，${t(status.State)}`}</option>;
  function form(item: ModelIDOwner, what: What) {
    const { model_id: id, instance_id: owner } = item, buttons = (label: string, verb = 'commit') => <div class="row">
      <button type="submit" class="btn primary" data-verb={verb} disabled={busy}>{label}</button><button type="button" class="btn ghost" data-verb="cancel" disabled={busy} onClick={closeAsk}>{t('cancel')}</button></div>;
    return <form class="entry-inline" onSubmit={e => { e.preventDefault(); void confirm(item, what); }}
      onKeyDown={e => { if (e.key === 'Escape' && !e.isComposing && !busy) { e.stopPropagation(); closeAsk(); } }}>
      {what === 'move' && <><div class="field"><label for={`move-${id}`}>{t('moveTo')}</label><select id={`move-${id}`} class="select" value={draft} disabled={busy} onChange={e => { setDraft(e.currentTarget.value); setError(''); }}>
        {instances.filter(({ instance }) => instance.ID !== owner).map(info => option(info))}</select>{problem}</div>
        <p class="field-hint">{t('moveBody', { id, name: nameOf(draft), from: nameOf(owner) })}{stateOf(draft) !== 'running' && t('moveIdle', { name: nameOf(draft) })}</p>{buttons(t('moveConfirmTo'))}</>}
      {what === 'rename' && <><div class="field"><label for={`rename-${id}`}>{t('modelNewID')}</label><input id={`rename-${id}`} class="input mono" value={draft} autocomplete="off" spellcheck={false} disabled={busy} aria-invalid={error ? true : undefined}
        onInput={e => { setDraft(e.currentTarget.value); setError(''); }} />{problem}</div><p class="field-hint">{t('modelIdsGone', { ids: id })}</p>{buttons(t('modelRenameConfirm'))}</>}
      {what === 'remove' && <><p>{t('modelGone', { id })}{idsOf(info.models, owner).length === 1 && t('directOnly', { name: nameOf(owner) })}</p>{problem}{buttons(t('modelRemoveConfirm'), 'danger')}</>}
    </form>;
  }

  return <section ref={root} class="list-group" aria-label={t('modelIds')}>
    <div class="pick-head entry-tools"><h2>{all.length ? t('modelCount', { count: all.length }) : t('modelIds')}</h2>
      {all.length > FIND_OVER && <input class="input model-search" type="search" value={find} placeholder={t('modelFind')} aria-label={t('modelFind')} onInput={e => setFind(e.currentTarget.value)} />}
      <button ref={addButton} type="button" class="btn" data-verb="add" aria-expanded={adding} disabled={!instances.length} onClick={() => (adding ? closeAdd() : openAdd(''))}>{t('modelIdAdd')}</button></div>
    <Disclosure open={adding}><form class="entry-add" onSubmit={e => void add(e)} onKeyDown={e => { if (e.key === 'Escape' && !e.isComposing && !busy) { e.stopPropagation(); closeAdd(); } }}>
      <div class="field"><label for="entry-add-to">{t('instances')}</label><select id="entry-add-to" class="select" value={target} disabled={busy} onChange={e => setAddTo(e.currentTarget.value)}>{instances.map(item => option(item, false))}</select></div>
      <div class="field"><label for="entry-add-id">{t('modelIds')}</label><input ref={addInput} id="entry-add-id" class="input mono" value={addID} placeholder="chat" autocomplete="off" spellcheck={false} disabled={busy} aria-invalid={error && adding ? true : undefined}
        onInput={e => { setAddID(e.currentTarget.value); setError(''); }} /></div>
      <div class="row"><button type="submit" class="btn primary" data-verb="commit" disabled={busy}>{t(busy ? 'saving' : 'add')}</button><button type="button" class="btn ghost" data-verb="cancel" disabled={busy} onClick={closeAdd}>{t('cancel')}</button></div>
      {adding && problem}</form></Disclosure>
    <div ref={box} class="line-list">{hits.map(item => {
      const { model_id: id, instance_id: owner } = item, state = modelState(info, owner), mine = asking?.id === id ? asking : null;
      return <div key={keyOf(id)} class="line-item" data-key={keyOf(id)} data-id={id}><div class="line-row"><div class="line-main"><div class="model-id">{id}</div>
        <div class="line-sub">{link(`/instances/${encodeURIComponent(owner)}`, nameOf(owner))}<span class="status-mark"><i class={`status-dot ${state.tone}`} /><span class={state.fg}>{t(state.word)}</span></span></div>
        {state.reason && <p class="field-hint">{state.reason}</p>}</div>
        <MenuButton label={t('modelMore', { id })} items={[{ label: t('callTitle'), onSelect: () => onCall(id) }, instances.length > 1 && { label: t('modelMove'), onSelect: () => ask(item, 'move') },
          { label: t('modelRename'), onSelect: () => ask(item, 'rename') }, { label: t('modelIdRemove'), danger: true, onSelect: () => ask(item, 'remove') }]} /></div>
        <Disclosure open={Boolean(mine)}>{mine && form(item, mine.what)}</Disclosure></div>;
    })}</div>
    {!hits.length && <p class="soft" role="status">{all.length ? t('modelNotFound', { id: find.trim() }) : t('modelEmpty')}</p>}
  </section>;
}

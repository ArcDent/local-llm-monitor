import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { api } from '../../api/client';
import { labelOf } from '../../api/label';
import type { Instance } from '../../api/types';
import { copyText } from '../../components/copyText';
import { Icon } from '../../components/Icon';
import type { Notice } from '../../components/Notice';
import { ValueList } from '../../components/ValueList';
import { t } from '../../i18n';
import { useSwap } from '../../motion/hooks';
import { CallDialog } from './CallDialog';
import { type Forward, idProblem, idsOf, ownerOf, reasonOf, takenOf } from './forward';
import { type Move, MoveDialog } from './MoveDialog';

/** 收起时最多先列几个。 */
const SHORT = 2;

interface EditorProps {
  instance: Instance;
  running: boolean;
  forward: Forward;
  nameOf: (id: string) => string;
  notice: Notice;
  onClose: () => void;
}

/** 就地编辑这个生产实例的标识，保存后马上生效，不用重启。 */
function ModelEditor({ instance, running, forward: { info, reload, setIDs }, nameOf, notice, onClose }: EditorProps) {
  const models = info!.models, name = instance.Config.Name;
  const [before, setBefore] = useState(() => idsOf(models, instance.ID));
  const [list, setList] = useState(() => (before.length ? before : ['']));
  const [checked, setChecked] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [move, setMove] = useState<Move | null>(null);
  const root = useRef<HTMLFormElement>(null);
  useLayoutEffect(() => { root.current?.querySelector('input')?.focus({ preventScroll: true }); }, []);

  const ids = list.map(id => id.trim());
  const other = (id: string) => { const own = ownerOf(models, id); return own && own.instance_id !== instance.ID ? own : undefined; };
  const taken = ids.flatMap(id => other(id) ?? []);
  // 别处正在用的一输完就写明归谁，其余的点了保存才报。
  const errors = ids.map((id, at) => { const own = other(id); return own ? t('modelIdTaken', { name: nameOf(own.instance_id) }) : checked ? idProblem(id, ids, at) : ''; });
  const gone = before.filter(id => !ids.includes(id));

  async function commit(next: string[], from: Move['from'] = []) {
    setBusy(true);
    setError('');
    try {
      const saved = await api.setModelIDs(instance.ID, next, before, from.length ? Object.fromEntries(from.map(item => [item.model_id, item.instance_id])) : undefined);
      setMove(null);
      setIDs(instance.ID, saved.model_ids);
      void reload();
      notice.show(t(next.length ? 'modelIdsSaved' : 'modelIdsCleared'));
      onClose();
    } catch (err) {
      const now = takenOf(err);
      setMove(null);
      if (now) {
        await reload();
        if (from.length && now[0]) notice.show(t('moveChanged', { id: now[0].model_id, name: now[0].label || nameOf(now[0].instance_id) }), { tone: 'warn' });
        else setError(reasonOf(err));
      } else { setError(reasonOf(err)); void reload(); }
    } finally { setBusy(false); }
  }
  function submit(e: Event) {
    e.preventDefault();
    if (busy) return;
    // 整组一起存，别处刚加的不能被盖掉。
    const now = idsOf(models, instance.ID);
    if (now.join('\n') !== before.join('\n')) { setBefore(now); setList(now.length ? now : ['']); setError(t('modelIdsChanged')); return; }
    // 只剩一个空行时等于全部去掉。
    if (ids.length === 1 && !ids[0] && before.length) { void commit([]); return; }
    const bad = ids.findIndex((id, at) => idProblem(id, ids, at));
    setChecked(true);
    if (bad >= 0) { root.current?.querySelectorAll('input')[bad]?.focus({ preventScroll: true }); return; }
    if (taken.length) setMove({ from: taken, to: labelOf(instance), idle: !running });
    else void commit(ids);
  }
  return <form ref={root} class="stack-sm" onSubmit={submit} onKeyDown={e => { if (e.key === 'Escape' && !e.isComposing && !busy) { e.stopPropagation(); onClose(); } }}>
    <ValueList values={list} errors={errors} label={t('modelIds')} removeLabel={t('modelIdRemove')} addLabel={t('modelIdAdd')} placeholder={name} disabled={busy}
      onChange={next => { setList(next); setChecked(false); setError(''); }} />
    {gone.length > 0 && <p class="field-hint warn-fg" role="status">{t('modelIdsGone', { ids: gone.join(t('listSeparator')) })}{!ids.some(Boolean) && t('directOnlyLater')}</p>}
    {error && <p class="field-hint bad-fg" role="alert">{error}</p>}
    <div class="row"><button type="submit" class="btn primary" data-verb="commit" disabled={busy || ids.join('\n') === before.join('\n')}>{t(busy ? 'saving' : taken.length ? 'moveHere' : 'save')}</button>
      <button type="button" class="btn ghost" data-verb="cancel" disabled={busy} onClick={onClose}>{t('cancel')}</button></div>
    <MoveDialog move={move} nameOf={nameOf} busy={busy} onCancel={() => setMove(null)} onConfirm={() => void commit(
      ids.map(id => move!.from.find(item => item.model_id.toLowerCase() === id.toLowerCase())?.model_id ?? id), move!.from)} />
  </form>;
}

interface Props extends Omit<EditorProps, 'onClose'> {
  disabled: boolean;
  onNavigate: (path: string) => void;
}

/** 详情页标题下的一行：在统一端口上叫什么、改名、怎么调用。 */
export function ModelLine({ instance, running, forward, nameOf, notice, disabled, onNavigate }: Props) {
  const { info, error, reload } = forward;
  const [editing, setEditing] = useState(false);
  const [all, setAll] = useState(false);
  const [calling, setCalling] = useState(false);
  const host = useRef<HTMLDivElement>(null), focus = useRef('');
  useSwap(host, editing ? 'edit' : all ? 'all' : 'view');
  useLayoutEffect(() => {
    if (focus.current) host.current?.querySelectorAll<HTMLElement>(focus.current)[focus.current === '.copy-line' ? SHORT : 0]?.focus({ preventScroll: true });
    focus.current = '';
  }, [editing, all]);

  const ids = info ? idsOf(info.models, instance.ID) : [], shown = all ? ids : ids.slice(0, SHORT);
  const copy = (id: string) => void copyText(id).then(() => notice.show(t('copiedValue', { value: id })), () => notice.show(t('copyFailedSelect'), { tone: 'warn' }));
  const link = (label: string, run: () => void, verb?: string) => <button type="button" class="accent-link" data-verb={verb} disabled={disabled} onClick={run}>{label}</button>;
  const view = error ? <div class="model-line"><span>{t('entryReadFailed')}</span><span class="model-ops">{link(t('retry'), () => void reload(), 'refresh')}</span></div>
    : !info ? <div class="model-line"><span class="soft">{t('loadingShort')}</span></div>
    : <div class="model-line">
      {shown.map(id => <button key={id} type="button" class="copy-line model-id" data-verb="copy" aria-label={t('copyThing', { what: `${t('modelIds')} ${id}` })} onClick={() => copy(id)}>{id}<Icon name="copy" size={13} /></button>)}
      {!ids.length && <span>{t('modelIdsNone')}</span>}
      {shown.length < ids.length && link(t('modelIdsMore', { count: ids.length - shown.length }), () => { focus.current = '.copy-line'; setAll(true); })}
      <span class="model-ops">{link(t(ids.length ? 'edit' : 'add'), () => setEditing(true), 'select')}
        {ids.length > 0 && link(t('callTitle'), () => setCalling(true))}
        {!info.config.enabled && link(t('entryOffLink'), () => onNavigate('/settings#entry'))}</span></div>;
  return <div class="model-block"><span class="soft model-tag">{t('modelIds')}</span>
    <div ref={host} class="model-host swap-box"><div>{editing && info
      ? <ModelEditor instance={instance} running={running} forward={forward} nameOf={nameOf} notice={notice} onClose={() => { focus.current = '.model-ops button'; setEditing(false); }} />
      : view}</div></div>
    <CallDialog open={calling} first={ids[0]} info={info} failed={Boolean(error)} onClose={() => setCalling(false)} /></div>;
}

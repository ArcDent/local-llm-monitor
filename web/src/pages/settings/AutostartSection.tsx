import { useEffect, useRef, useState } from 'preact/hooks';
import { api, ApiError } from '../../api/client';
import { labelOf } from '../../api/label';
import type { InstanceInfo } from '../../api/types';
import { Icon } from '../../components/Icon';
import type { Notice } from '../../components/Notice';
import { SaveBar } from '../../components/SaveBar';
import { Switch } from '../../components/Switch';
import { t } from '../../i18n';
import { useSlide } from '../../motion/hooks';

interface Props {
  active: boolean;
  /** 从生产实例详情过来时，标出是哪一个。 */
  highlight?: string;
  notice: Notice;
  onDirty: (dirty: boolean) => void;
}

function formatOrderError(err: unknown): string {
  if (!(err instanceof ApiError)) return t('requestFailed');
  if (err.status !== 409) return err.message;
  let guidance = '';
  if (err.code === 'revision_conflict') {
    guidance = t('autostartOrderRevisionConflict');
  } else if (err.code === 'conflict') {
    guidance = t('autostartOrderBusyConflict');
  } else if (err.code === 'manual_edit') {
    guidance = t('autostartOrderManualEditConflict');
  } else {
    return t('autostartOrderConflict', { reason: err.message });
  }
  return err.message && err.message !== guidance ? `${guidance}\n${err.message}` : guidance;
}

const byOrder = (a: InstanceInfo, b: InstanceInfo) =>
  a.instance.Config.StartOrder - b.instance.Config.StartOrder || a.instance.Config.Name.localeCompare(b.instance.Config.Name);

/** 开关拨动后只提交那一个实例；顺序调完再一起保存。 */
export function AutostartSection({ active, highlight, notice, onDirty }: Props) {
  const [items, setItems] = useState<InstanceInfo[] | null>(null);
  const [order, setOrder] = useState<string[] | null>(null);
  const [moved, setMoved] = useState<string | null>(null);
  const [pending, setPending] = useState<{ id: string; on: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const list = useRef<HTMLDivElement>(null);

  const saved = (items ?? []).map(item => item.instance.ID);
  const kept = order?.filter(id => saved.includes(id));
  const ids = kept ? [...kept, ...saved.filter(id => !kept.includes(id))] : saved;
  const rows = ids.map(id => items!.find(item => item.instance.ID === id)!);
  const changed = ids.join() !== saved.join();
  const busy = saving || pending !== null;
  useSlide(list, ids.join(), moved);
  useEffect(() => { onDirty(changed); }, [changed]);

  async function load() {
    try {
      const { instances } = await api.instances();
      setItems(instances.filter(item => !item.instance.DeletedAt).sort(byOrder));
      setError('');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('requestFailed'));
    }
  }
  // 每次进来都重新读，避免拿着别处改过的旧修订提交。
  useEffect(() => { if (active) void load(); }, [active]);

  const latest = useRef(items);
  latest.current = items;
  async function toggle(id: string, on: boolean, undoable = true) {
    const item = latest.current?.find(row => row.instance.ID === id);
    if (!item) return;
    const { instance } = item;
    setPending({ id, on });
    setError('');
    try {
      await api.setAutostartOrder([{ InstanceID: id, BaseRevisionID: instance.CurrentRevisionID, Autostart: on, StartOrder: instance.Config.StartOrder }]);
      await load();
      notice.show(t(on ? 'autostartOn' : 'autostartOff', { name: labelOf(instance) }), { undo: undoable ? () => void toggle(id, !on, false) : undefined });
    } catch (err) {
      setError(formatOrderError(err));
    } finally {
      setPending(null);
    }
  }
  function move(id: string, by: -1 | 1, button: HTMLButtonElement) {
    const next = [...ids], at = next.indexOf(id), to = at + by;
    if (to < 0 || to >= next.length) return;
    [next[at], next[to]] = [next[to], next[at]];
    setOrder(next.join() === saved.join() ? null : next);
    setMoved(id);
    // 焦点跟着被移动的实例，到头时换到同一行还能点的按钮。
    const pair = button.parentElement!;
    window.setTimeout(() => (button.disabled ? pair.querySelector<HTMLElement>('button:not(:disabled)') : button)?.focus({ preventScroll: true }), 0);
  }
  async function save() {
    setSaving(true);
    setError('');
    try {
      await api.setAutostartOrder(rows.map(({ instance }, i) => ({
        InstanceID: instance.ID, BaseRevisionID: instance.CurrentRevisionID, Autostart: instance.Config.Autostart, StartOrder: i + 1,
      })));
      await load();
      setOrder(null);
      notice.show(t('autostartOrderSaved'));
    } catch (err) {
      setError(formatOrderError(err));
    } finally {
      setSaving(false);
    }
  }

  let rank = 0;
  return <>
    <div class="pick-head"><h2>{t('autostart')}</h2></div>
    <p class="page-sub block-gap">{t('autostartOrderHint')}</p>
    {error && <div class="banner bad block-gap" role="alert"><div class="banner-head"><div class="banner-body">{error}</div>
      <button type="button" class="btn" data-verb="refresh" disabled={busy} onClick={() => void load()}>{t('gpuRefreshLive')}</button></div></div>}
    {!items ? !error && <p class="soft">{t('loadingData')}</p> : !rows.length ? <p class="soft">{t('autostartEmpty')}</p>
      : <div ref={list} class="line-list auto-list">{rows.map(({ instance }, i) => {
        const { ID: id, Config: { Autostart } } = instance, name = labelOf(instance);
        const on = pending?.id === id ? pending.on : Autostart;
        return <div key={id} data-key={id} class={`line-item${on ? '' : ' is-off'}${highlight === id ? ' is-targeted' : ''}`} role="group" aria-label={name}><div class="line-row slim">
          <span class="auto-rank num">{on ? ++rank : '—'}</span>
          <div class="line-main"><span class="line-name">{name}</span></div>
          <div class="auto-move">
            <button type="button" class="icon-btn sm" data-verb="up" aria-label={`${t('moveUp')} ${name}`} title={t('moveUp')} disabled={busy || i === 0} onClick={e => move(id, -1, e.currentTarget)}><Icon name="up" /></button>
            <button type="button" class="icon-btn sm" data-verb="down" aria-label={`${t('moveDown')} ${name}`} title={t('moveDown')} disabled={busy || i === rows.length - 1} onClick={e => move(id, 1, e.currentTarget)}><Icon name="down" /></button>
          </div>
          <Switch label={t('autostartToggle', { name })} checked={on} disabled={busy} onChange={next => void toggle(id, next)} />
        </div></div>;
      })}</div>}
    <SaveBar label={t('autostartSaveBar')} items={changed ? [t('autostartOrderChanged')] : []}>
      <button type="button" class="btn ghost" data-verb="cancel" disabled={busy} onClick={() => { setMoved(null); setOrder(null); }}>{t('discard')}</button>
      <button type="button" class="btn primary" disabled={busy} onClick={() => void save()}>{t(saving ? 'saving' : 'saveAutostartOrder')}</button>
    </SaveBar>
  </>;
}

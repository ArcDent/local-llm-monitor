import type { RefObject } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { api, ApiError } from '../../api/client';
import { labelOf } from '../../api/label';
import type { InstanceInfo } from '../../api/types';
import { Icon } from '../../components/Icon';
import { t, type MessageKey } from '../../i18n';
import { fade } from '../../motion/changes';
import { failureOf, type Alert } from './alerts';
import { count, gb, ms, tok } from './format';
import { groupByID, readingOf } from './metrics';
import { latest, type DashboardData, type Model } from './model';

type Action = 'start' | 'stop' | 'restart' | 'rollback';
interface Ask { id: string; what: Exclude<Action, 'start'>; state: string; revision: string; /** 提问时有几个请求会中断，读不到时为空。 */ busy: number | null; recheck: boolean }
const NAMES: Record<Action, MessageKey> = { start: 'start', stop: 'stop', restart: 'restart', rollback: 'rollback' };
const DOING: Record<Action, MessageKey> = { start: 'doingStart', stop: 'doingStop', restart: 'doingRestart', rollback: 'doingRollback' };
const NOTICE_MS = 12_000, POLL_MS = 2000;

function actionsOf({ instance, status }: InstanceInfo): Action[] {
  if (status.State === 'running' || status.State === 'disconnected') return ['restart', 'stop'];
  if (status.State === 'starting') return ['stop'];
  if (status.State === 'unavailable') return [];
  return status.State === 'failed' && instance.LastHealthyRevisionID && instance.LastHealthyRevisionID !== instance.CurrentRevisionID ? ['rollback', 'start'] : ['start'];
}

interface Props {
  box: RefObject<HTMLDivElement>;
  data: DashboardData;
  model: Model;
  alerts: Alert[];
  focus: string | null;
  /** 数据停更时不能放心操作，先停用按钮。 */
  stale: boolean;
  onFocus: (id: string) => void;
  refresh: () => Promise<void>;
  onNavigate?: (path: string) => void;
}

/** 每个生产实例一行：是谁，现在怎么样，能做什么。 */
export function Rows({ box, data, model, alerts, focus, stale, onFocus, refresh, onNavigate }: Props) {
  const [ask, setAsk] = useState<Ask | null>(null);
  const [doing, setDoing] = useState<Record<string, Action>>({});
  const [failures, setFailures] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<{ id: string; text: string } | null>(null);
  const [logs, setLogs] = useState<ReadonlySet<string>>(new Set());
  const [starting, setStarting] = useState<string[]>([]);
  const back = useRef<{ id: string; what: string } | null>(null);
  const latency = new Map(groupByID(model.ttft));

  function busyOf({ instance: { ID: id }, status }: InstanceInfo): number | null {
    if (status.State !== 'running') return 0;
    const now = latest(model.find(id, 'requests_processing')), queued = latest(model.find(id, 'requests_queued'));
    return now === null || queued === null ? null : now + queued;
  }
  /* 确认期间一直核对：连接、状态、修订变了就撤回，会中断的请求变多了要再核对一次。 */
  const asked = ask && data.instances.find(item => item.instance.ID === ask.id);
  const gone = !ask ? '' : stale ? 'askStale' : !asked || asked.status.State !== ask.state || !actionsOf(asked).includes(ask.what) ? 'askStateChanged' : asked.instance.CurrentRevisionID !== ask.revision ? 'askRevisionChanged' : '';
  const active = gone ? null : ask, busy = active && asked ? busyOf(asked) : null;
  useLayoutEffect(() => {
    if (!ask || !gone) return;
    setNotice({ id: ask.id, text: t(gone) });
    setAsk(null);
  }, [ask, gone]);
  useLayoutEffect(() => {
    if (ask && !gone && ask.busy !== null && (busy === null || busy > ask.busy)) setAsk({ ...ask, busy, recheck: true });
  }, [ask, gone, busy]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [notice]);
  useLayoutEffect(() => {
    const row = [...box.current?.children ?? []].find(el => (el as HTMLElement).dataset.id === (active?.id ?? back.current?.id));
    if (active) row?.querySelector<HTMLElement>('[data-op="cancel"]')?.focus({ preventScroll: true });
    else if (back.current) {
      (row?.querySelector<HTMLElement>(`[data-op="${back.current.what}"]:not(:disabled)`) ?? row?.querySelector('a'))?.focus({ preventScroll: true });
      back.current = null;
    }
  }, [active?.id, active?.what]);

  // 异步启动后每 2 秒看一次，直到不再是「启动中」。推送也是 2 秒一次，不能让重画把计时推后。
  const again = useRef(refresh);
  again.current = refresh;
  const loading = starting.filter(id => data.instances.some(item => item.instance.ID === id && item.status.State === 'starting')).join('\n');
  useEffect(() => {
    if (!loading) return;
    let over = false, timer = 0;
    const next = () => { timer = window.setTimeout(() => void again.current().catch(() => { /* 下一轮再试。 */ }).finally(() => { if (!over) next(); }), POLL_MS); };
    next();
    return () => { over = true; window.clearTimeout(timer); };
  }, [loading]);

  async function run(id: string, what: Action) {
    setAsk(null);
    setNotice(null);
    setFailures(({ [id]: _, ...rest }) => rest);
    setDoing(now => ({ ...now, [id]: what }));
    try {
      const status = what === 'start' ? await api.start(id, { async: true }) : what === 'rollback' ? (await api.rollback(id, { last_healthy: true }), null) : (await api[what](id), null);
      if (status?.State === 'failed') setFailures(now => ({ ...now, [id]: status.Reason || t('requestFailed') }));
      await refresh();
      if (status?.State === 'starting') setStarting(now => [...now.filter(item => item !== id), id]);
    } catch (err) {
      setFailures(now => ({ ...now, [id]: err instanceof ApiError ? err.message : t('requestFailed') }));
    } finally {
      setDoing(({ [id]: _, ...rest }) => rest);
    }
  }
  function press(item: InstanceInfo, what: Action) {
    const { instance: { ID: id, CurrentRevisionID: revision }, status } = item;
    if (what === 'start') { void run(id, what); return; }
    setNotice(null);
    setAsk({ id, what, state: status.State, revision, busy: busyOf(item), recheck: false });
  }
  function cancel(row: HTMLElement | null) {
    fade(row?.querySelector<HTMLElement>('.sure'));
    back.current = active;
    setAsk(null);
  }

  return <div ref={box} class="insts" role="table" aria-label={t('instances')}>{data.instances.map((item, index) => {
    const { instance: { ID: id }, status } = item, name = labelOf(item.instance), state = status.State, act = doing[id], asking = active?.id === id ? active : null;
    const bad = state === 'failed' && !act, off = bad || state === 'stopped', alert = alerts.find(a => a.id === id), can = actionsOf(item), path = `/instances/${encodeURIComponent(id)}`;
    const read = (metric: string) => (state === 'running' ? latest(model.find(id, metric)) : null);
    const ttft = data.history.LatencyUnavailable?.[id] ? null : state === 'running' ? readingOf(latency.get(id) ?? [], null) : null;
    const first = `${ttft?.lowerBound ? '≥' : ''}${ms(ttft?.value)}`, memory = gb(latest(model.find(id, 'vram_bytes')));
    let note = t(act ? DOING[act] : state), tone = '';
    if (asking) {
      const what = t(NAMES[asking.what]);
      note = asking.what === 'rollback' ? t('askRollback') : busy === null ? t('askUnknown', { name: what }) : busy > 0 ? t(asking.recheck ? 'askBusyMore' : 'askBusy', { name: what, count: count(busy) }) : t('askIdle', { name: what, instance: name });
      tone = 'warn';
    } else if (failures[id] && !act) [note, tone] = [failures[id], 'bad'];
    else if (notice?.id === id) [note, tone] = [notice.text, 'warn'];
    else if (bad) [note, tone] = [t('startFailedNote', { reason: failureOf(item) }), 'bad'];
    else if (state === 'disconnected' || state === 'unavailable') [note, tone] = [[t(state), status.Reason].filter(Boolean).join('，'), state === 'disconnected' ? 'warn' : ''];
    else if (alert && !act) [note, tone] = [alert.text, 'warn'];
    const link = <a href={path} data-tip="instance" data-id={id} aria-label={t('openInstance', { name })} onClick={e => { if (onNavigate && !e.metaKey && !e.ctrlKey) { e.preventDefault(); onNavigate(path); } }}>{name}</a>;
    const button = (what: Action, icon: boolean) => <button key={what} type="button" class={icon ? 'ico' : 'act'} data-op={what} aria-label={t('actOn', { action: t(NAMES[what]), name })} title={icon ? t(NAMES[what]) : undefined}
      disabled={stale || Boolean(act) || state === 'disconnected'} onClick={() => press(item, what)}>{icon ? <Icon name={what === 'restart' ? 'restart' : 'stop'} size={16} /> : t(NAMES[what])}</button>;
    const lines = status.TailLogs?.trim(), hint = status.OOMDiagnosis?.eviction?.instances.map(x => x.name).join('、');
    const cls = [state !== 'running' && 'off', state === 'stopped' && 'flat', bad && 'bad', focus && focus !== id && 'dim', state === 'running' && !tone && 'fine', asking && 'asking'].filter(Boolean).join(' ');
    return <div key={id} class={`inst ${cls}`} role="row" tabIndex={0} data-id={id} aria-selected={focus === id} style={{ '--c': model.colorOf(id) }}
      onClick={e => { if (!(e.target as Element).closest('button, a, pre')) onFocus(id); }}
      onKeyDown={e => {
        if (e.key === 'Escape' && asking) { e.preventDefault(); e.stopPropagation(); cancel(e.currentTarget); }
        else if (e.key === 'Enter' && e.target === e.currentTarget) onFocus(id);
      }}>
      <div class="who" role="cell"><b><i class="no">{index + 1}</i>{link}</b><span key={asking?.recheck ? 'again' : 'note'} class={asking?.recheck ? `${tone} bump` : tone} role={tone === 'bad' && failures[id] ? 'alert' : undefined}>{note}</span></div>
      <span class="n ttft" role="cell">{off ? '' : first}</span>
      <span class="n vram" role="cell" data-tip="part" data-id={id}>{off ? '' : memory}</span>
      <span class="n gen" role="cell">{state === 'running' ? tok(read('generation_throughput')) : ''}</span>
      <span class="ops" role="cell">{!bad && can.map(what => button(what, what !== 'start'))}</span>
      <span class="sub" role="cell">{!off && !asking && <><span>{t('subFirst', { value: first })}</span><span>{t('subProcessing', { value: count(read('requests_processing')) })}</span>
        <span>{t('subQueued', { value: count(read('requests_queued')) })}</span><span>{t('subMemory', { value: memory })}</span></>}</span>
      {asking && <span key="sure" class="sure">
        <button type="button" class="act danger" data-verb={asking.what === 'stop' ? 'danger' : 'refresh'} onClick={() => (asking.recheck ? setAsk({ ...asking, busy, recheck: false }) : void run(id, asking.what))}>
          {t(asking.recheck ? 'askRecheck' : 'askConfirm', { name: t(NAMES[asking.what]) })}</button>
        <button type="button" class="act" data-op="cancel" data-verb="cancel" onClick={e => cancel(e.currentTarget.closest('.inst'))}>{t('cancel')}</button></span>}
      {bad && !asking && <div key="fix" class="fix"><span>{hint && t('stopToFree', { names: hint })}</span>
        {lines && <button type="button" class="word" aria-expanded={logs.has(id)} onClick={() => setLogs(now => { const next = new Set(now); if (!next.delete(id)) next.add(id); return next; })}>{t(logs.has(id) ? 'hideLogs' : 'showLogs')}</button>}
        <a class="word" href={path} onClick={e => { if (onNavigate) { e.preventDefault(); onNavigate(path); } }}>{t('editParams')}</a>{can.map(what => button(what, false))}</div>}
      {bad && !asking && logs.has(id) && <pre key="logs">{lines}</pre>}
    </div>;
  })}</div>;
}

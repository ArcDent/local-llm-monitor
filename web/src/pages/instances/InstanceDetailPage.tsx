import { useSignal } from '@preact/signals';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { api, ApiError } from '../../api/client';
import { labelOf } from '../../api/label';
import type {
  ApiFailure, FrameworkVersion, Instance, InstanceConfig, InstanceDetail, InstanceInfo, OOMDiagnosis, Rollback, SuggestedParamDiff,
} from '../../api/types';
import { copyText } from '../../components/copyText';
import { InlineConfirm, OpSlot } from '../../components/Confirm';
import { Disclosure } from '../../components/Disclosure';
import { HelpTip } from '../../components/HelpTip';
import { Icon } from '../../components/Icon';
import { useUnsaved } from '../../components/leaveGuard';
import { MenuButton } from '../../components/Menu';
import { ModalFrame } from '../../components/ModalFrame';
import { useNotice } from '../../components/Notice';
import { SaveBar } from '../../components/SaveBar';
import { t, type MessageKey } from '../../i18n';
import { AdoptDialog, AdoptPanel } from '../entry/Adopt';
import { addressOf, isLoopback, useForward } from '../entry/forward';
import { ModelLine } from '../entry/ModelLine';
import { stateLabel, stateTone } from '../settings/HardwareSection';
import { changeText, cleanConfig, diffConfig, useConfigDraft } from './configDraft';
import { checkArgs, usePendingArg } from './ConfigFields';
import { ConfigForm } from './ConfigForm';
import { FailurePanel } from './FailurePanel';
import { applySuggestedChangesToArgs, kvScopeDetailKey } from './frameworkMeta';
import { ManualEditModal } from './ManualEditModal';
import { RecentFlow } from './RecentFlow';
import { RenameTitle } from './RenameTitle';
import { ChangeList, RevisionList } from './RevisionList';

export interface InstanceDetailPageProps {
  instanceId: string;
  onNavigate?: (path: string) => void;
}

type Lifecycle = 'start' | 'stop' | 'restart';
/** 正在确认的操作，连同打开确认时看到的情况。rev 是要回退到的修订。 */
interface Asking { what: 'stop' | 'restart' | 'save' | 'rollback' | 'delete' | 'revision'; rev?: string; seen: InstanceDetail }
type PendingWrite =
  | { kind: 'save'; config: InstanceConfig; summary: string; baseRevisionId?: string; then?: Lifecycle; resave?: boolean }
  | { kind: 'rollback'; body: Rollback; asked: Asking };

const changedSince = ({ what, seen }: Asking, now: InstanceDetail) => now.status.State !== seen.status.State ? 'askStateChanged'
  : now.instance.CurrentRevisionID !== seen.instance.CurrentRevisionID
    // 「回退并启动」回到最近启动成功的修订，它变了就不是弹窗里写的那一份了。
    || what === 'rollback' && now.instance.LastHealthyRevisionID !== seen.instance.LastHealthyRevisionID ? 'askRevisionChanged' : null;

const POLL_BASE_MS = 2000;
const POLL_BACKOFF_MAX_MS = 6000;

function isPollableState(state: string | undefined): boolean {
  return state === 'starting' || state === 'disconnected' || state === 'unavailable';
}

const reasonOf = (err: unknown) => (err instanceof ApiError ? err.message : t('requestFailed'));
/** 开机自启的顺位，只数已开启自启的生产实例。 */
function bootRank(id: string, list: InstanceInfo[]): number {
  return list.filter(item => item.instance.Config.Autostart && !item.instance.DeletedAt)
    .sort((a, b) => a.instance.Config.StartOrder - b.instance.Config.StartOrder || a.instance.Config.Name.localeCompare(b.instance.Config.Name))
    .findIndex(item => item.instance.ID === id) + 1;
}

export function InstanceDetailPage({ instanceId, onNavigate }: InstanceDetailPageProps) {
  const [detail, setDetail] = useState<InstanceDetail | null>(null);
  const [command, setCommand] = useState('');
  const [commandError, setCommandError] = useState('');
  const [frameworks, setFrameworks] = useState<FrameworkVersion[]>([]);
  const [frameworksError, setFrameworksError] = useState('');
  const [allInstances, setAllInstances] = useState<InstanceInfo[]>([]);
  const [instancesListError, setInstancesListError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<Lifecycle | 'save' | 'resave' | 'rollback' | 'delete' | 'check' | 'port' | null>(null);
  const [error, setError] = useState('');
  const [revisionConflict, setRevisionConflict] = useState(false);
  const notice = useNotice();
  const manualEdit = useSignal<{ detail: ApiFailure; pending: PendingWrite } | null>(null);
  const [oomDiagnosis, setOomDiagnosis] = useState<OOMDiagnosis | null>(null);
  const [oomApplied, setOomApplied] = useState(false);
  const [filled, setFilled] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const pendingArg = usePendingArg();
  const [asking, setAsking] = useState<Asking | null>(null);
  const askNow = useRef(asking);
  const [summary, setSummary] = useState('');
  const [pollRestartNonce, setPollRestartNonce] = useState(0);
  const forward = useForward();
  const [adopting, setAdopting] = useState<Instance | null>(null);
  const [portRefused, setPortRefused] = useState(false);
  const grabAdopt = useRef(false);
  const mountedRef = useRef(true);
  const detailSeq = useRef(0);
  const startSeq = useRef(0);
  const pollSeq = useRef(0);
  const opSlot = useRef<HTMLDivElement>(null);
  const refocus = useRef('');
  const framework = frameworks.find(item => item.id === detail?.instance.Config.FrameworkVersionID);
  const form = useConfigDraft(detail?.instance, framework);
  useUnsaved(form.dirty);

  const loadAll = useCallback(async (preserveError = false): Promise<InstanceDetail | null> => {
    const seq = ++detailSeq.current, started = startSeq.current;
    setLoading(true);
    if (!preserveError) {
      setError('');
      setRevisionConflict(false);
    }
    try {
      const [detRes, cmdRes, fwRes, listRes] = await Promise.all([
        api.instance(instanceId).then(
          value => ({ ok: true as const, value }),
          err => ({ ok: false as const, err }),
        ),
        api.commandPreview(instanceId).then(
          value => ({ ok: true as const, value }),
          err => ({ ok: false as const, err }),
        ),
        api.frameworks().then(
          value => ({ ok: true as const, value }),
          err => ({ ok: false as const, err }),
        ),
        api.instances().then(
          value => ({ ok: true as const, value }),
          err => ({ ok: false as const, err }),
        ),
      ]);
      if (!mountedRef.current || seq !== detailSeq.current) return null;
      if (!detRes.ok) {
        if (!preserveError) {
          setError(reasonOf(detRes.err));
        }
        setPollRestartNonce(n => n + 1);
        return null;
      }
      // 读取途中点了启动的，状态以启动结果为准，其余照常更新。
      setDetail(prev => (prev && started !== startSeq.current ? { ...detRes.value, status: prev.status } : detRes.value));
      if (isPollableState(detRes.value.status.State)) {
        setPollRestartNonce(n => n + 1);
      }
      if (cmdRes.ok) {
        setCommand(cmdRes.value.command);
        setCommandError('');
      } else {
        setCommand('');
        setCommandError(reasonOf(cmdRes.err));
      }
      if (fwRes.ok) {
        setFrameworks(fwRes.value.frameworks ?? []);
        setFrameworksError('');
      } else {
        setFrameworksError(reasonOf(fwRes.err));
      }
      if (listRes.ok) {
        setAllInstances(listRes.value.instances ?? []);
        setInstancesListError('');
      } else {
        setInstancesListError(reasonOf(listRes.err));
      }
      return detRes.value;
    } finally {
      if (mountedRef.current && seq === detailSeq.current) setLoading(false);
    }
  }, [instanceId]);

  useEffect(() => {
    mountedRef.current = true;
    void loadAll();
    return () => {
      mountedRef.current = false;
    };
  }, [loadAll]);

  const pollMode = detail?.status.State === 'starting'
    ? 'starting'
    : detail?.status.State === 'disconnected' || detail?.status.State === 'unavailable'
      ? 'degraded'
      : null;

  useEffect(() => {
    if (!pollMode) return;
    const myPollSeq = ++pollSeq.current;
    let disposed = false;
    let timer: number | undefined;
    let backoffAttempt = 0;

    const nextDelay = (useBackoff: boolean) => {
      if (!useBackoff) {
        backoffAttempt = 0;
        return POLL_BASE_MS;
      }
      const delay = Math.min(POLL_BACKOFF_MAX_MS, POLL_BASE_MS * (2 ** backoffAttempt));
      backoffAttempt = Math.min(backoffAttempt + 1, 2);
      return delay;
    };

    const poll = async () => {
      const reqDetailSeq = detailSeq.current;
      try {
        const next = await api.instance(instanceId);
        if (disposed || !mountedRef.current || myPollSeq !== pollSeq.current) return;
        const supersededByLoad = reqDetailSeq !== detailSeq.current;
        if (!supersededByLoad) {
          setDetail(prev => {
            if (!prev) return next;
            // Preserve Config reference when ID and revision are unchanged so ArgsEditor keeps unsaved edits even if UpdatedAt changes.
            if (
              prev.instance.ID === next.instance.ID &&
              prev.instance.CurrentRevisionID === next.instance.CurrentRevisionID
            ) {
              return { ...next, instance: { ...next.instance, Config: prev.instance.Config } };
            }
            return next;
          });
        }
        if (supersededByLoad) {
          timer = window.setTimeout(() => void poll(), nextDelay(pollMode === 'degraded'));
        } else if (next.status.State === 'starting') {
          timer = window.setTimeout(() => void poll(), nextDelay(false));
        } else if (next.status.State === 'disconnected' || next.status.State === 'unavailable') {
          timer = window.setTimeout(() => void poll(), nextDelay(true));
        }
      } catch {
        if (!disposed && mountedRef.current && myPollSeq === pollSeq.current) {
          timer = window.setTimeout(() => void poll(), nextDelay(true));
        }
      }
    };

    timer = window.setTimeout(() => void poll(), nextDelay(pollMode === 'degraded'));
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [instanceId, pollMode, pollRestartNonce]);

  // 接过地址会换掉直连地址，每走一步都重新读一次。
  const adopt = forward.info?.adopt, adoptMark = adopt?.instance_id === instanceId ? `${adopt.started_at}|${adopt.state}|${adopt.step}` : '', lastAdopt = useRef<string | null>(null);
  useEffect(() => {
    if (!forward.info) return;
    const was = lastAdopt.current;
    lastAdopt.current = adoptMark;
    if (was !== null && was !== adoptMark) void loadAll(true);
  }, [adoptMark, Boolean(forward.info)]);

  const statusState = detail?.status.State;
  const statusInvocationId = detail?.status.InvocationID ?? '';
  const inlineOom = detail?.status.OOMDiagnosis;
  useEffect(() => {
    if (statusState !== 'failed') {
      setOomDiagnosis(null);
      setOomApplied(false);
      return;
    }
    if (inlineOom) {
      setOomDiagnosis(inlineOom.kind !== 'none' ? inlineOom : null);
      return;
    }
    let cancelled = false;
    void api.oomDiagnosis(instanceId).then(res => {
      if (cancelled) return;
      setOomDiagnosis(res && res.kind !== 'none' ? res : null);
    }).catch(() => {
      if (!cancelled) setOomDiagnosis(null);
    });
    return () => {
      cancelled = true;
    };
  }, [instanceId, statusState, statusInvocationId, inlineOom]);

  // 按钮换了一组以后，焦点落到对应的按钮上，不丢到页面开头。
  useLayoutEffect(() => {
    if (!refocus.current || busy || asking) return;
    const at = document.activeElement;
    if (!at || at === document.body || at.matches(':disabled, [inert] *')) (opSlot.current?.closest('.detail')?.querySelector<HTMLElement>(`[data-op="${refocus.current}"]:not(:disabled)`) ?? opSlot.current?.querySelector<HTMLElement>('button:not(:disabled)'))?.focus({ preventScroll: true });
    refocus.current = '';
  });

  // 核对只是读一次，还没动手，这时照样可以撤回和取消。
  const locked = busy !== null && busy !== 'check';
  const gone = asking && detail && !locked ? changedSince(asking, detail) : null;
  // 渲染时就作废，不等下面的副作用收起确认，免得迟到的核对正好赶在中间放行。
  askNow.current = gone ? null : asking;
  useEffect(() => { if (gone) { closeAsk(); notice.show(t(gone), { tone: 'warn' }); } }, [gone]);

  function closeAsk() {
    refocus.current = asking?.rev ?? asking?.what ?? '';
    setAsking(null);
    manualEdit.value = null;
    setBusy(now => (now === 'check' ? null : now));
  }

  /** 点确认时再读一次，和打开确认时看到的不一样就撤回。没保存的参数留在草稿里。 */
  async function confirm(run: () => void, asked = asking) {
    if (!asked || busy) return;
    // 等待期间可能已经撤回、取消，或者又打开了另一个确认。
    const over = () => !mountedRef.current || askNow.current !== asking;
    setBusy('check');
    try {
      const now = await api.instance(instanceId), changed = changedSince(asked, now);
      if (over()) return;
      setBusy(null);
      if (!changed) { run(); return; }
      closeAsk();
      setDetail(now);
      notice.show(t(changed), { tone: 'warn' });
      void loadAll(true);
    } catch (err) {
      if (over()) return;
      setBusy(null);
      closeAsk();
      setError(reasonOf(err));
    }
  }

  function applyFix(changes: SuggestedParamDiff[]) {
    if (!changes.length) return;
    form.edit(now => ({ ...now, Args: applySuggestedChangesToArgs(now.Args ?? [], changes, framework) }));
    setOomApplied(true);
    setFilled(n => n + 1);
  }

  function navigateTo(path: string) {
    if (onNavigate) {
      onNavigate(path);
    } else {
      window.history.pushState(null, '', path);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
  }
  const link = (path: string, label: string, cls = 'accent-link') => <a class={cls} href={path} onClick={e => { e.preventDefault(); navigateTo(path); }}>{label}</a>;

  function begin(what: NonNullable<typeof busy>) {
    setBusy(what);
    // 删除期间弹窗还开着，只是按钮不能点。
    if (what !== 'delete') setAsking(null);
    setPortRefused(false);
    setError('');
    setRevisionConflict(false);
  }

  /** 只换界面上的名字，配置草稿和运行状态都不动。 */
  async function rename(name: string, undoable = true) {
    const before = detail?.instance.DisplayName ?? '';
    const { DisplayName } = await api.renameInstance(instanceId, name);
    if (!mountedRef.current) return;
    setDetail(prev => (prev ? { ...prev, instance: { ...prev.instance, DisplayName } } : prev));
    // 改名前发出的读取还带着旧名称，重新读一次让它们作废。
    void loadAll(true);
    notice.show(DisplayName ? t('renamed', { name: DisplayName }) : t('renameRestored', { name: detail?.instance.Config.Name ?? '' }),
      { undo: undoable ? () => { rename(before, false).catch(err => { if (mountedRef.current) setError(reasonOf(err)); }); } : undefined });
  }

  /** saved 是刚存好的修订号，启停失败时要说明配置已经存下来了。 */
  async function runLifecycle(action: Lifecycle, saved?: number) {
    begin(action);
    const name = detail ? labelOf(detail.instance) : '';
    const done = () => notice.show(saved ? t('savedAndRan', { num: saved, action: t(action), name }) : t(action === 'stop' ? 'stoppedNotice' : action === 'start' ? 'startedNotice' : 'restartedNotice', { name }));
    const fail = (reason: string) => setError(saved ? t('savedButFailed', { num: saved, action: t(action), reason }) : reason);
    let hadError = false;
    let skipReload = false;
    try {
      if (action === 'start') {
        const nextStatus = await api.start(instanceId, { async: true });
        startSeq.current++;
        setDetail(prev => (prev ? { ...prev, status: nextStatus } : prev));
        if (isPollableState(nextStatus.State)) {
          skipReload = true;
          setPollRestartNonce(n => n + 1);
        } else if (nextStatus.State === 'failed') {
          skipReload = true;
          hadError = true;
          if (saved) fail(nextStatus.Reason || t('requestFailed'));
        } else {
          done();
        }
      } else {
        await api[action](instanceId);
        done();
      }
    } catch (err) {
      hadError = true;
      if (err instanceof ApiError && err.code === 'port_in_use') setPortRefused(true);
      else fail(reasonOf(err));
    } finally {
      refocus.current = 'main';
      setBusy(null);
      if (!skipReload) {
        await loadAll(hadError);
      }
    }
  }

  /** 直连端口被别的进程占着时换一个空闲的，存成新修订并启动。 */
  async function changePort() {
    begin('port');
    try {
      const next = await api.changePort(instanceId);
      startSeq.current++;
      setDetail(prev => (prev ? { ...prev, ...next } : prev));
      notice.show(t('portChanged', { port: next.instance.Config.ListenPort }));
      refocus.current = 'main';
      setPollRestartNonce(n => n + 1);
      await loadAll();
    } catch (err) {
      setError(reasonOf(err));
      await loadAll(true);
    } finally { setBusy(null); }
  }

  const revisionNumber = (now: InstanceDetail | null) => now?.revisions?.find(rev => rev.ID === now.instance.CurrentRevisionID)?.RevNum ?? 0;
  /** 写入成功后读回最新配置，草稿换到新的修订上。读不回来时返回 0，页面先换成写入接口给的配置。 */
  async function settle(written: Instance): Promise<number> {
    manualEdit.value = null;
    setSummary('');
    setOomApplied(false);
    const now = await loadAll();
    if (!now) setDetail(prev => (prev ? { ...prev, instance: written } : prev));
    form.adopt(now?.instance ?? written);
    return revisionNumber(now);
  }

  function tellSaved(num: number, message: MessageKey) {
    if (num) notice.show(t(message, { num }));
    else notice.show(t('savedNotRefreshed'), { tone: 'warn' });
  }

  async function executeSave(write: Extract<PendingWrite, { kind: 'save' }>, forceOverwrite = false) {
    begin(write.resave ? 'resave' : 'save');
    const { config, baseRevisionId } = write;
    try {
      const written = await api.saveInstance(instanceId, {
        config,
        ...(baseRevisionId ? { base_revision_id: baseRevisionId } : {}),
        ...(write.summary ? { summary: write.summary } : {}),
        ...(forceOverwrite ? { force_overwrite: true } : {}),
      });
      const num = await settle(written);
      if (write.then) await runLifecycle(write.then, num);
      else tellSaved(num, detail?.status.State === 'running' ? 'savedNeedsRestart' : 'savedForNextStart');
      if (write.resave) refocus.current = 'main';
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === 'manual_edit') {
        manualEdit.value = { detail: err.detail, pending: write };
      } else {
        manualEdit.value = null;
        setRevisionConflict(err instanceof ApiError && err.status === 409 && err.code === 'revision_conflict');
        setError(write.resave ? t('resaveFailed', { reason: reasonOf(err) }) : reasonOf(err));
      }
    } finally {
      setBusy(null);
    }
  }

  async function executeRollback(body: Rollback, asked: Asking, forceOverwrite = false) {
    begin('rollback');
    const before = detail?.instance.CurrentRevisionID;
    try {
      const written = await api.rollback(instanceId, forceOverwrite ? { ...body, force_overwrite: true } : body);
      const num = await settle(written);
      tellSaved(num, 'last_healthy' in body ? 'rolledBackAndStarted' : detail?.status.State === 'running' ? 'savedNeedsRestart' : 'savedForNextStart');
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === 'manual_edit') {
        manualEdit.value = { detail: err.detail, pending: { kind: 'rollback', body, asked } };
        return;
      }
      manualEdit.value = null;
      setError(reasonOf(err));
      // 一起重新启动时，配置可能已经换好、只是没启动起来，两件事分开说。
      if ('last_healthy' in body) {
        const now = await loadAll(true);
        if (now && now.instance.CurrentRevisionID !== before) {
          form.adopt(now.instance);
          setError(t('savedButFailed', { num: revisionNumber(now), action: t('start'), reason: reasonOf(err) }));
        }
      }
    } finally {
      setBusy(null);
    }
  }

  async function handleOverwriteConfirm() {
    if (!manualEdit.value || busy) return;
    const { pending } = manualEdit.value;
    if (pending.kind === 'save') await executeSave(pending, true);
    // 看差异期间别处可能换了配置，覆盖前按最初确认时看到的再核对一次。
    else await confirm(() => void executeRollback(pending.body, pending.asked, true), pending.asked);
  }

  async function handleConfirmDelete() {
    begin('delete');
    try {
      await api.deleteInstance(instanceId);
      form.discard();
      setBusy(null);
      setAsking(null);
      // 等离开保护撤掉再走，删掉的实例不需要再问草稿。
      window.setTimeout(() => navigateTo('/'));
    } catch (err) {
      setBusy(null);
      setAsking(null);
      setError(reasonOf(err));
    }
  }

  function submit(then?: Lifecycle) {
    if (!form.draft || !form.base || busy) return;
    if (checkArgs(form.draft.Args ?? [], framework)) { setAsking(null); setAttempt(n => n + 1); return; }
    void executeSave({ kind: 'save', config: cleanConfig(form.draft), summary: summary.trim(), baseRevisionId: form.base.revisionId, then });
  }
  /** 配置一项不改，再存一次，服务定义会按新的框架版本重写。 */
  function resave(btn: HTMLButtonElement) {
    if (!form.base || busy) return;
    btn.style.minWidth = `${btn.offsetWidth}px`;
    void executeSave({ kind: 'save', config: form.base.config, summary: t('resaveConfig'), baseRevisionId: form.base.revisionId, resave: true });
  }
  async function loadLatest() {
    const now = await loadAll();
    if (!now) return;
    form.adopt(now.instance);
    setOomApplied(false);
  }

  const back = <nav class="breadcrumb" aria-label={t('backToDashboard')}><a href="/" onClick={e => { e.preventDefault(); navigateTo('/'); }}><Icon name="chevRight" size={12} class="back" />{t('navDashboard')}</a></nav>;
  if (!detail || !form.draft) return <main class="page-body" aria-label={t('instanceDetailTitle')}>{back}
    {loading ? <p class="soft">{t('loadingData')}</p> : <div class="banner bad" role="alert"><div class="banner-head"><div class="banner-body">{error}</div>
      <button type="button" class="btn" data-verb="refresh" onClick={() => void loadAll()}>{t('retry')}</button></div></div>}</main>;

  const { instance, status } = detail, cfg = instance.Config, { draft, dirty } = form;
  const state = status.State, running = state === 'running', unknown = state === 'disconnected' || state === 'unavailable';
  const idle = state === 'stopped' || state === 'failed', working = busy !== null;
  const revisions = [...(detail.revisions ?? [])].sort((a, b) => b.RevNum - a.RevNum);
  const healthy = revisions.find(rev => rev.ID === instance.LastHealthyRevisionID), currentNum = revisions.find(rev => rev.ID === instance.CurrentRevisionID)?.RevNum ?? 0;
  const broken = !unknown && (state === 'failed' || status.CrashLoop || Boolean(status.TailLogs) || Boolean(status.Reason));
  const canRollback = broken && Boolean(instance.LastHealthyRevisionID);
  // 正在运行的还是上一份配置。只改过开机自启时不用重启，不算。
  const waiting = running && !broken && currentNum > 0 && healthy !== undefined && healthy.ID !== instance.CurrentRevisionID && diffConfig(healthy.Config, cfg, framework).length > 0;
  const versionName = (id: string) => { const found = frameworks.find(item => item.id === id); return found ? `${found.framework} ${found.version}` : id; };
  const address = addressOf(cfg), path = encodeURIComponent(instance.ID), rank = bootRank(instance.ID, allInstances);
  const portTaken = !running && !unknown && (portRefused || Boolean(status.port_in_use));
  // 每页同一时刻只有一个实心主按钮，保存条出来后其余都退成描边。
  // 重存之前启动和重启一定会被拦下，不让点。待人工核对时先处理进程，不催着重存。
  const needsResave = Boolean(instance.NextStartBlockedReason) && detail.next_start_action === 'resave' && !status.needs_review;
  const main = dirty ? null : portTaken ? 'port' : canRollback ? 'rollback' : idle ? (needsResave ? 'resave' : 'start') : unknown ? 'refresh' : waiting && !needsResave ? 'pending' : null;
  const primary = (id: string) => `btn${main === id ? ' primary' : ''}`;
  const blockedNote = instance.NextStartBlockedReason && `${t('nextStartBlocked')}：${instance.NextStartBlockedReason}`;
  const conflict = revisionConflict || form.stale;
  const resaveSlot = needsResave && (idle || running) && <div class="resave-slot">{dirty ? <span class="soft">{t('resaveWithEdits')}</span>
    : <button type="button" class={primary('resave')} data-verb="commit" disabled={working && busy !== 'resave' || conflict} aria-disabled={busy === 'resave'}
      onClick={e => { const btn = e.currentTarget; pendingArg.guard(() => resave(btn)); }}>{t(busy === 'resave' ? 'saving' : 'resaveConfig')}</button>}</div>;
  const nameOf = (id: string) => { const found = id === instance.ID ? instance : allInstances.find(item => item.instance.ID === id)?.instance; return found ? labelOf(found) : id; };
  const canAdopt = running && !status.needs_review && forward.info !== null && !forward.error && forward.info.adopt?.state !== 'running' && !isLoopback(cfg.ListenHost)
    && !(forward.info.config.enabled && forward.info.config.listen === address);
  const copyAddress = () => void copyText(address).then(() => notice.show(t('copiedValue', { value: address })), () => notice.show(t('copyFailedSelect'), { tone: 'warn' }));
  const ask = (what: Asking['what'], rev?: string) => { closeAsk(); refocus.current = ''; setAsking({ what, rev, seen: detail }); };
  const cancelAsk = () => { if (!locked) closeAsk(); };
  const sure = asking?.what === 'stop' || asking?.what === 'restart' ? asking.what : null;

  const more = <MenuButton label={t('moreActions')} text disabled={working} items={[
    { label: t('refreshState'), verb: 'refresh', disabled: loading, onSelect: () => { void loadAll(); } },
    canAdopt && { label: t('adoptMenu'), hint: t('adoptMenuHint'), onSelect: () => setAdopting(instance) },
    { label: t('copyInstance'), hint: t('copyInstanceHint'), verb: 'add', onSelect: () => navigateTo(`/launch?copy=${path}`) },
    { label: t('deleteInstance'), danger: true, onSelect: () => ask('delete') },
  ]} />;
  const stopBtn = <button type="button" class="btn" data-op="stop" data-verb="danger" disabled={working} onClick={() => (running ? ask('stop') : void runLifecycle('stop'))}>{t(busy === 'stop' ? 'stopping' : 'stop')}</button>;
  const ops = sure
    ? <InlineConfirm note={sure === 'stop' ? t('stopNote') : t('restartNote', { num: currentNum })} confirmLabel={t(sure === 'stop' ? 'confirmStop' : 'confirmRestart')} danger={sure === 'stop'}
      verb={sure === 'stop' ? 'danger' : 'refresh'} busy={locked} onCancel={cancelAsk} onConfirm={() => void confirm(() => void runLifecycle(sure))} />
    : <div class="row">
      {unknown && <button type="button" class={primary('refresh')} data-op="main" data-verb="refresh" disabled={working || loading} onClick={() => void loadAll()}>{t('refreshState')}</button>}
      {idle && <button type="button" class={primary('start')} data-op="main" disabled={working || needsResave} onClick={() => void runLifecycle('start')}>{t(busy === 'start' ? 'starting' : 'start')}</button>}
      {running && <button type="button" class="btn" data-op="restart" data-verb="refresh" disabled={working || needsResave} onClick={() => ask('restart')}>{t(busy === 'restart' ? 'restarting' : 'restart')}</button>}
      {!unknown && state !== 'stopped' && stopBtn}{more}</div>;

  const next: Lifecycle | null = running ? 'restart' : idle ? 'start' : null;
  return <main class="page-body" aria-label={t('instanceDetailTitle')}><div class="detail">
    {back}
    <div class="page-head"><div class="page-head-main">
      <RenameTitle key={instance.ID} instance={instance} onRename={name => rename(name)}><span class="status-mark" role="status"><i class={`status-dot ${stateTone(state)}`} />{stateLabel(state)}</span></RenameTitle>
      <ModelLine instance={instance} running={running} forward={forward} nameOf={nameOf} notice={notice} disabled={working} onNavigate={navigateTo} />
      <div class="meta-line"><span>{framework ? `${framework.framework} ${framework.version}` : cfg.FrameworkVersionID}</span>
        <button type="button" class="copy-line mono" data-verb="copy" aria-label={t('copyAddress', { address })} onClick={copyAddress}>{address}<Icon name="copy" size={13} /></button>{isLoopback(cfg.ListenHost) && <span>{t('localOnly')}</span>}</div></div>
      <div ref={opSlot} class="page-actions"><OpSlot mode={sure ? `confirm-${sure}` : state}>{ops}</OpSlot></div></div>

    <AdoptPanel forward={forward} only={instance.ID} nameOf={nameOf} addressFor={() => address} grab={grabAdopt} onNavigate={navigateTo}
      home={() => opSlot.current?.closest('.detail')?.querySelector<HTMLElement>('.title-tail button')} />

    <div class="route-urgent-slot stack-sm">
      {conflict ? <div class="banner bad" role="alert"><div class="banner-title">{t('revisionConflictTitle')}</div><div class="banner-body">{t('revisionConflictHint')}</div>
        <div class="row"><button type="button" class="btn" data-verb="refresh" disabled={working || loading} onClick={() => void loadLatest()}>{t('loadLatestConfig')}</button></div></div>
        : error && <div class="banner bad" role="alert"><div class="banner-body">{error}</div></div>}
      {portTaken ? <div class="banner bad" role="alert"><div class="banner-title">{t('portTakenTitle')}</div><div class="banner-body">{t('portTakenBody', { port: cfg.ListenPort })}</div>
        <div class="row"><button type="button" class={primary('port')} data-verb="commit" disabled={working || dirty} onClick={() => void changePort()}>{t(busy === 'port' ? 'portChanging' : 'portChange')}</button></div></div>
        : broken ? <FailurePanel status={status} diagnosis={state === 'failed' ? oomDiagnosis : null} applied={oomApplied} disabled={working} onApply={applyFix} also={blockedNote ? [blockedNote] : []}>
        {(canRollback || resaveSlot) && <>{canRollback && <button type="button" class={primary('rollback')} disabled={working} onClick={() => ask('rollback')}>{healthy ? t('rollbackAndStart', { num: healthy.RevNum }) : t('rollbackLastHealthy')}</button>}{resaveSlot}</>}</FailurePanel> : null}
      {unknown && <div class="banner warn" role="status"><div class="banner-title">{stateLabel(state)}</div><div class="banner-body">{status.Reason || t('stateUnknownNote')}</div></div>}
    </div>
    <Disclosure open={Boolean(blockedNote) && !broken}><div class="pending-pad"><div class="banner warn" role="alert"><div class="banner-head">
      <div class="banner-text"><div class="banner-title">{t('nextStartBlocked')}</div><div class="banner-body">{instance.NextStartBlockedReason}</div></div>{resaveSlot}</div></div></div></Disclosure>
    <Disclosure open={running && Boolean(status.start_warning)}><div class="pending-pad"><div class="banner accent" role="status"><div class="banner-body">{status.start_warning}</div></div></div></Disclosure>
    <Disclosure open={waiting}><div class="pending-pad"><div class="banner accent" role="status"><div class="banner-head"><div class="banner-body">{t('savedNeedsRestart', { num: currentNum })}</div>
      <button type="button" class={primary('pending')} data-verb="refresh" disabled={working || needsResave} onClick={() => ask('restart')}>{t('restartToApply')}</button></div></div></div></Disclosure>

    <RecentFlow id={instance.ID} live={running || state === 'starting'} />

    <div class="detail-cols">
      <div class="stack-sm">{frameworksError && <div class="banner warn" role="status">{t('frameworksAuxLoadFailed', { reason: frameworksError })}</div>}
        <ConfigForm key={instance.ID} draft={draft} framework={framework} strata={draft.ModelPath === instance.Config.ModelPath ? detail.strata : undefined} disabled={working} command={command} commandError={commandError} attempt={attempt} filled={filled} pending={pendingArg.pending} onEdit={form.edit} /></div>
      <section aria-label={t('basicInfoTitle')}><div class="pick-head"><h2>{t('basicInfoTitle')}</h2>
        {framework && <HelpTip label={t('scopeHelp')}><p><strong>{t('kvScopeLabel')}</strong><br />{t(kvScopeDetailKey(framework.framework))}</p>
          {framework.framework === 'vllm' && <p><strong>{t('itlScopeLabel')}</strong><br />{t('itlScopeVllmDetail')}</p>}</HelpTip>}</div>
        <dl class="kv-structured">
          <div class="kv-cell"><dt>{t('modelWeights')}</dt><dd><span class="mono">{cfg.ModelPath}</span></dd></div>
          {Boolean(cfg.CompanionPaths?.length) && <div class="kv-cell"><dt>{t('companionPaths')}</dt><dd>{cfg.CompanionPaths!.map(item => <span key={item} class="mono">{item}</span>)}</dd></div>}
          <div class="kv-cell"><dt>{t('keyFilePath')}</dt><dd>{cfg.APIKeyFile ? <span class="mono">{cfg.APIKeyFile}</span> : t('notSet')}</dd></div>
          <div class="kv-cell"><dt>{t('autostart')}</dt><dd><span>{instancesListError ? t('autostartAuxLoadFailed', { reason: instancesListError }) : rank ? t('bootRank', { rank }) : t('disabled')}</span>
            {link(`/settings?instance=${path}#autostart`, t('adjust'))}</dd></div>
          <div class="kv-cell"><dt>{t('instanceUnit')}</dt><dd><span class="mono">{instance.UnitName}</span>{cfg.OriginalUnitName && <span class="soft">{t('takenOverFrom', { unit: cfg.OriginalUnitName })}</span>}</dd></div>
        </dl></section></div>

    {revisions.length > 0 && <RevisionList instance={instance} revisions={revisions} frameworks={frameworks} busy={locked} dirty={dirty}
      target={asking?.rev} onOpen={id => { ask('revision', id); void loadAll(true); }} onClose={cancelAsk} onRollback={rev => void confirm(() => void executeRollback({ revision_id: rev.ID }, asking!))} />}

    <SaveBar label={t('unsavedParams')} items={form.changes.length > 4 ? [...form.changes.slice(0, 3).map(changeText), t('moreChanges', { count: form.changes.length - 3 })] : form.changes.map(changeText)}
      mode={asking?.what === 'save' ? 'confirm-save' : `edit-${next}`}
      extra={<div class="field"><input id="change-summary" class="input" aria-label={t('changeSummary')} placeholder={t('changeSummaryPlaceholder')} value={summary} disabled={working} onInput={e => setSummary(e.currentTarget.value)} /></div>}>
      {asking?.what === 'save' ? <InlineConfirm note={t('stopNote')} confirmLabel={t('confirmSaveRestart')} verb="refresh" busy={locked} onCancel={cancelAsk} onConfirm={() => void confirm(() => submit('restart'))} />
        : <div class="row"><button type="button" class="btn ghost" data-verb="cancel" disabled={working} onClick={() => { form.discard(); setSummary(''); setOomApplied(false); }}>{t('discard')}</button>
          <button type="button" class={next ? 'btn' : 'btn primary'} data-verb="commit" disabled={working || conflict} onClick={() => pendingArg.guard(() => submit())}>{t(busy === 'save' ? 'saving' : 'saveOnly')}</button>
          {next && <button type="button" class="btn primary" data-op="save" data-verb="commit" disabled={working || conflict} onClick={() => pendingArg.guard(() => (next === 'restart' ? ask('save') : submit('start')))}>{t(next === 'restart' ? 'saveAndRestart' : 'saveAndStart')}</button>}</div>}
    </SaveBar>
    {notice.node}
    {pendingArg.dialog}

    <AdoptDialog target={adopting} info={forward.info} nameOf={nameOf} draft={dirty} onClose={() => setAdopting(null)}
      onAccepted={info => { grabAdopt.current = true; setAdopting(null); forward.accept(info); }} />
    <ManualEditModal detail={manualEdit.value?.detail ?? null} busy={working} onOverwrite={() => void handleOverwriteConfirm()} onAbandon={() => { manualEdit.value = null; }} />
    <ModalFrame open={asking?.what === 'rollback'} label={t('rollbackAndStartTitle')}>
      <h2>{healthy ? t('rollbackAndStart', { num: healthy.RevNum }) : t('rollbackLastHealthy')}？</h2>
      {healthy && <ChangeList changes={diffConfig(cfg, healthy.Config, framework, { schedule: true, versionName })} notes={dirty ? [t('rollbackDropsDraft')] : []} />}
      <div class="modal-actions"><button type="button" class="btn" disabled={locked} onClick={cancelAsk}>{t('cancel')}</button>
        <button type="button" class="btn primary" disabled={locked} onClick={() => void confirm(() => void executeRollback({ last_healthy: true }, asking!))}>{t('rollbackAndStartConfirm')}</button></div>
    </ModalFrame>
    <ModalFrame open={asking?.what === 'delete'} label={t('deleteModalTitle')}>
      <h2>{t('deleteModalAsk', { name: labelOf(instance) })}</h2>
      <p>{instance.DisplayName && t('deleteUnitNote', { unit: instance.UnitName })}{t('deleteModalBody')}</p>
      {cfg.OriginalUnitName && <div class="banner warn"><div class="banner-body">{t('deleteAdoptedNote', { unit: cfg.OriginalUnitName })}</div><div>{link('/takeover', t('goRestoreFirst'))}</div></div>}
      <div class="modal-actions"><button type="button" class="btn" onClick={cancelAsk} disabled={locked}>{t('cancel')}</button>
        <button type="button" class="btn danger-solid" onClick={() => void confirm(() => void handleConfirmDelete())} disabled={locked}>{t('confirmDelete')}</button></div>
    </ModalFrame>
  </div></main>;
}

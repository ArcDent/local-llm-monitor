import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';
import type { DownloadJob, DownloadJobState } from '../../api/types';
import { Fold } from '../../components/Disclosure';
import { t, type MessageKey } from '../../i18n';
import { appear, arrive, dropFading, fade, settle } from '../../motion/changes';
import { useAppear, useSlide, useSmoothHeight } from '../../motion/hooks';
import { formatSize, frameworkName, reasonOf } from './shared';
import { isActive, isDone, type DownloadJobs } from './useDownloadJobs';

const STAGES: Record<DownloadJobState, MessageKey> = {
  queued: 'downloadQueued', downloading: 'downloading', verifying: 'downloadVerifying', extracting: 'downloadExtracting', installing: 'downloadInstalling',
  registering: 'registering', done: 'downloadDone', completed: 'downloadDone', failed: 'downloadFailed', cancelled: 'downloadCancelled',
};
/** 用 uv 安装的框架，阶段文字由这里定，不用后端的句子。 */
const UV_STAGES: Record<string, MessageKey> = {
  ...STAGES, registering: 'installRegister', venv: 'installVenv', resolve: 'installResolve', install: 'downloadInstalling', cancelling: 'downloadCancelling',
};
const SOURCES: Record<string, MessageKey> = { official: 'indexPresetOfficial', tuna: 'indexPresetTuna' };
/** 来源只在算依赖、下载和结束以后有用，其余阶段不写。 */
const SOURCED = new Set(['resolve', 'download', 'downloading', 'verifying', 'extracting', 'done', 'completed', 'failed', 'cancelled']);
/** 这几个阶段直接换字，返回再快也不会忽明忽暗。 */
const DIRECT = new Set(['cancelling', 'cancelled', 'failed']);

const isUV = (job: DownloadJob) => Boolean(job.framework) && job.framework !== 'llama.cpp';
const nameOf = (job: DownloadJob) => `${frameworkName(job.framework)} ${job.tag}`;

function sourceOf(job: DownloadJob): string {
  if (!isUV(job)) return 'GitHub';
  const source = job.source_summary ?? '';
  return SOURCES[source] ? t(SOURCES[source]) : source;
}

/** 没下完的包有多大。只是整包大小之和，写到一位小数就够。 */
function roughSize(bytes: number): string {
  const mib = bytes / 1024 ** 2;
  return mib >= 1024 ? `${(mib / 1024).toFixed(1)} GiB` : `${Math.max(1, Math.round(mib))} MiB`;
}

function lineOf(job: DownloadJob, stage: string): ComponentChildren {
  const progress = job.progress;
  if (stage === 'download' && progress) {
    return <>{t('packagesDone', { count: progress.done })}{progress.left > 0 && <>{t('packagesLeftBefore')}<b>{progress.left}</b>{t('packagesLeftAfter')}
      <span class="keep">{t('packagesLeftSize')}<b>{roughSize(progress.left_bytes)}</b></span></>}</>;
  }
  if (stage === 'cancelling' || isUV(job)) return t(UV_STAGES[stage] ?? 'downloading');
  const parts = [job.stage_detail || t(STAGES[job.state] ?? 'downloading')];
  if (isActive(job) && job.total_bytes > 0) parts.unshift(`${formatSize(job.downloaded_bytes)} / ${formatSize(job.total_bytes)}`);
  if (isDone(job) && job.asset_name) {
    const checked = job.main_sha256_ok && (!job.companion_asset_name || job.companion_sha256_ok);
    parts.push(t(checked ? 'checksumOK' : 'checksumIncomplete'));
  }
  return parts.join('，');
}

interface TaskRowProps { job: DownloadJob; cancelling: boolean; past?: boolean; skip?: boolean; onCancel: () => void }

/** skip 表示这一次直接到位，不做任何过渡。 */
function TaskRow({ job, cancelling, past = false, skip = false, onCancel }: TaskRowProps) {
  const row = useRef<HTMLDivElement>(null), line = useRef<HTMLDivElement>(null), src = useRef<HTMLSpanElement>(null);
  const idle = useRef<HTMLSpanElement>(null), limit = useRef<HTMLSpanElement>(null), stop = useRef<HTMLButtonElement>(null);
  const name = nameOf(job), running = isActive(job), failed = job.state === 'failed', progress = job.progress;
  const stage = !running ? job.state : cancelling ? 'cancelling' : job.state === 'installing' && progress ? progress.stage : job.state;
  const known = running && !isUV(job) && job.total_bytes > 0, share = known ? Math.min(1, job.downloaded_bytes / job.total_bytes) : 0;
  const source = SOURCED.has(stage) ? sourceOf(job) : '';
  const quietFor = stage === 'download' && progress && progress.done > 0 && progress.left > 0 && progress.idle_minutes >= 3;
  const nearLimit = running && !cancelling && progress && progress.limit_minutes > 0 && progress.elapsed_minutes >= progress.limit_minutes - 10;
  // 按钮要去掉时焦点还在上面，就交给这一行的状态文字。
  const handOver = !running && stop.current !== null && document.activeElement === stop.current;
  useSmoothHeight(row, `${stage}|${quietFor}|${nearLimit}`, skip);
  const was = useRef(stage);
  useLayoutEffect(() => {
    if (handOver) line.current?.focus({ preventScroll: true });
    if (was.current === stage) return;
    was.current = stage;
    if (skip || DIRECT.has(stage)) settle(line.current); else appear(line.current, 0, 0);
  });
  useAppear(src, Boolean(source), 0, 0, skip);
  useAppear(idle, Boolean(quietFor), 0, 0, skip);
  useAppear(limit, Boolean(nearLimit), 0, 0, skip);
  const soft = stage === 'queued' || stage === 'cancelling' || stage === 'cancelled';
  return <div ref={row} class={`task-item${known ? '' : ' no-bar'}${running ? '' : ' is-ended'}${stage === 'download' ? ' is-down' : ''}${failed ? ' is-failed' : ''}`}
    data-key={past ? undefined : job.id} role="group" aria-label={name}>
    <div class="task-name"><strong>{name}</strong>{source && <span ref={src} class="task-src">{source}</span>}</div>
    {known && <div class="task-progress" role="progressbar" aria-label={name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)}>
      <div class="task-progress-fill" style={{ width: `${share * 100}%` }} /></div>}
    <div class="task-note">
      <div ref={line} class={`task-line${soft ? ' soft' : ''}`} tabIndex={running ? undefined : -1}>{failed
        ? <><b class="bad-fg">{t('downloadFailed')}</b>{Boolean(job.finished_at) && <span class="task-time num">{new Date(job.finished_at!).toLocaleString('zh-CN', { hour12: false })}</span>}</>
        : lineOf(job, stage)}</div>
      {(quietFor || nearLimit) && <div class="task-hints">
        {quietFor && <span ref={idle}>{t('packageIdle', { minutes: progress!.idle_minutes })}</span>}
        {nearLimit && <span ref={limit} class="warn-fg">{t('installLimit', { elapsed: progress!.elapsed_minutes, limit: progress!.limit_minutes })}</span>}</div>}
      {job.cleanup_pending && <div class="task-tip warn-fg">{t('cleanupPendingNotice')}</div>}
      {failed && job.error && <div class="task-why">{job.error}</div>}
    </div>
    {running && <button ref={stop} type="button" class="btn ghost sm" data-verb="cancel" aria-label={t('cancelTask', { name })} aria-disabled={cancelling}
      onClick={() => { if (!cancelling) onCancel(); }}>{t('cancel')}</button>}
  </div>;
}

/** 失败以后，同一个安装包又装过一次。重装被取消不算，旧失败还没解决。 */
function retried(job: DownloadJob, jobs: DownloadJob[]): boolean {
  return job.state === 'failed' && jobs.some(other => other.created_at > job.created_at && other.state !== 'cancelled'
    && other.framework === job.framework && other.tag === job.tag && other.asset_name === job.asset_name);
}

interface Shown { ready: boolean; active: Set<string>; now: Set<string>; past: Set<string>; spoken: { key: string; text: string } }

/** 安装任务一行一个。打开页面前就结束的、失败后重装过的收进一行，其余失败的一直摆出来。 */
export function FrameworkTasks({ state, onError }: { state: DownloadJobs; onError: (message: string) => void }) {
  const [open, setOpen] = useState(false);
  const band = useRef<HTMLElement>(null), count = useRef<HTMLSpanElement>(null), pastBox = useRef<HTMLDivElement>(null);
  const shown = useRef<Shown>({ ready: false, active: new Set(), now: new Set(), past: new Set(), spoken: { key: '', text: '' } });
  const past = state.jobs.filter(job => (state.earlier.has(job.id) || retried(job, state.jobs)) && !job.cleanup_pending);
  const now = state.jobs.filter(job => !past.includes(job));
  const token = `${now.map(job => job.id).join('\n')}|${past.length > 0}`;
  const before = shown.current;
  const broken = state.jobs.filter(job => job.state === 'failed' && before.active.has(job.id));
  // 第一次读到列表，或者这次有任务刚失败，整批直接到位：错误第一帧就要能看全。
  const skip = !before.ready || broken.length > 0;
  // 这时页面还是旧的。要停的动画得赶在各行测量之前停下，旧失败的影子也得在它离开之前复制。
  if (broken.length) { settle(band.current); dropFading(); }
  else if (before.ready) {
    for (const el of band.current?.querySelectorAll<HTMLElement>(':scope > [data-key]') ?? []) {
      if (past.some(job => job.id === el.dataset.key) && before.now.has(el.dataset.key!)) fade(el, 4);
      if (el === pastBox.current && !past.length) fade(el);
    }
  }
  const after: Shown = {
    ready: state.ready, active: new Set(state.jobs.filter(isActive).map(job => job.id)), now: new Set(now.map(job => job.id)), past: new Set(past.map(job => job.id)),
    // 同一个版本连续失败两次，文字一样，要换节点才会再播报。
    spoken: broken.length ? { key: broken.map(job => job.id).join(), text: broken.map(job => t('installFailedFor', { name: nameOf(job) })).join('，') } : before.spoken,
  };
  shown.current = after;
  useSmoothHeight(band, token, skip);
  useSlide(band, token, null, skip);
  useLayoutEffect(() => {
    if (skip) return;
    for (const el of band.current?.querySelectorAll<HTMLElement>(':scope > .task-item') ?? []) {
      const id = el.dataset.key!;
      // 收回来的旧失败从折叠行的方向回来；新任务等别的行和面板基本让开再显出来。
      if (before.past.has(id)) arrive(el, 0, 4);
      else if (!before.now.has(id)) arrive(el, 0, 0, .65);
    }
    if (past.length && !before.past.size) arrive(pastBox.current, 0, 0);
    else if (past.length !== before.past.size && !open) appear(count.current, 0, past.length > before.past.size ? -4 : 4);
  }, [token, past.length]);
  const row = (job: DownloadJob, folded: boolean) => <TaskRow key={job.id} job={job} past={folded} skip={skip} cancelling={state.cancelling.has(job.id)}
    onCancel={() => { onError(''); state.cancel(job.id).catch(err => onError(reasonOf(err))); }} />;
  const empty = !state.jobs.length && !state.pollError;
  return <section ref={band} class={`task-band${empty ? ' is-empty' : ''}`} aria-label={empty ? undefined : t('recentDownloads')}>
    <span class="sr" aria-live="assertive"><span key={after.spoken.key}>{after.spoken.text}</span></span>
    {state.pollError && <div class="banner bad row-alert" role="alert"><div class="banner-head"><div class="banner-body">{state.pollError}</div>
      <button type="button" class="btn" data-verb="refresh" disabled={state.refreshing} onClick={state.refresh}>{t('refreshJobs')}</button></div></div>}
    {now.map(job => row(job, false))}
    {past.length > 0 && <div ref={pastBox} data-key="past"><Fold id="past-tasks" title={t('pastDownloads')} summary={<span ref={count} class="task-count">{t('pastDownloadsCount', { count: past.length })}</span>}
      open={open} onToggle={setOpen}><div class="task-past">{past.map(job => row(job, true))}</div></Fold></div>}
  </section>;
}

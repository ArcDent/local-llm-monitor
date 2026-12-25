import { useRef, useState } from 'preact/hooks';
import type { SwitchJob } from '../../api/types';
import { CopyCmd } from '../../components/CopyCmd';
import { Fold } from '../../components/Disclosure';
import { t, type MessageKey } from '../../i18n';
import { useSmoothHeight } from '../../motion/hooks';
import { STAGE_COUNT, stageOf, Stepper } from './Stepper';

export function isJobSucceeded(state: string): boolean {
  return state === 'succeeded' || state === 'completed';
}

export function isJobRolledBack(state: string): boolean {
  return state === 'rolled_back' || state === 'external_restored';
}

export function isJobFailed(state: string): boolean {
  return state === 'failed' || state === 'rollback_failed';
}

export function isJobTerminal(state: string): boolean {
  return isJobSucceeded(state) || isJobRolledBack(state) || isJobFailed(state);
}

const stepMap: Record<string, MessageKey> = {
  prepare: 'stepPrepare',
  render: 'stepRender',
  stop: 'stepStop',
  wait_port: 'stepWaitPort',
  start: 'stepStart',
  ownership: 'stepOwnership',
  health: 'stepHealth',
  auth: 'stepAuth',
  text: 'stepText',
  image: 'stepImage',
  enable: 'stepEnable',
  disable: 'stepDisable',
  refresh_chain: 'stepRefreshChain',
};

function formatStep(step: string): string {
  const inner = step.replace(/^rollback_/, ''), label = stepMap[inner] ? t(stepMap[inner]) : inner;
  return inner === step ? label : t('stepRollback', { step: label });
}

function stateBadge(job: SwitchJob): { text: string; tone: string } {
  const { State: state } = job;
  if (isJobSucceeded(state)) return { text: t('jobStateSucceeded'), tone: 'good' };
  // 恢复方向的来源是生产实例，中断后还在跑的是它，原服务没有恢复。
  if (state === 'external_restored' && job.Direction !== 'restore') return { text: t('jobStateExternalRestored'), tone: 'warn' };
  if (isJobRolledBack(state)) return { text: t('jobStateRolledBack'), tone: 'warn' };
  if (isJobFailed(state)) return { text: t(neverStopped(job) ? 'jobStateNotStarted' : 'jobStateFailed'), tone: 'bad' };
  if (job.Step.startsWith('rollback_')) return { text: t('jobStateRollingBack'), tone: 'warn' };
  return { text: t('jobStateStage', { stage: (stageOf(job.Step) ?? 0) + 1, total: STAGE_COUNT }), tone: 'accent' };
}

/** 停在准备阶段，来源服务一直在跑。 */
const neverStopped = (job: SwitchJob) => job.ErrorMessage.includes('未停止来源服务');
/** systemd 作业状态没有核对清楚，这时不能直接给启停命令。 */
const needsReview = (job: SwitchJob) => /作业状态待(?:人工)?核对/.test(job.ErrorMessage);

function recoveryCommands(job: SwitchJob): string {
  const lines = job.ErrorMessage.split('\n').map(line => line.trim()).filter(line => line.includes('systemctl --user '));
  if (lines.length) return lines.map(line => line.slice(line.indexOf('systemctl --user '))).join('\n');
  if (needsReview(job)) return '';
  return `systemctl --user disable --now ${job.TargetUnit}\nsystemctl --user enable --now ${job.SourceUnit}`;
}

function formatTime(ts: number): string {
  return ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : t('none');
}

interface JobProps {
  job: SwitchJob;
  onNavigate?: (path: string) => void;
}

/** 当前任务：五个阶段、结果和需要人工处理的事都直接摆出来。 */
export function JobPanel({ job, onNavigate }: JobProps) {
  const card = useRef<HTMLElement>(null);
  const [logs, setLogs] = useState(false);
  const restoring = job.Direction === 'restore', badge = stateBadge(job), done = isJobSucceeded(job.State), failed = isJobFailed(job.State);
  // 回滚后 Step 记的是回滚步骤，原来卡在哪一步写在错误说明里。
  const broken = /失败步骤: ?(?:rollback_)?(\w+)/.exec(job.ErrorMessage)?.[1] ?? (job.Step.startsWith('rollback_') ? '' : job.Step);
  const stopped = isJobRolledBack(job.State) || failed || job.Step.startsWith('rollback_');
  const stage = done ? STAGE_COUNT : stageOf(stopped ? broken : job.Step);
  const commands = failed && !neverStopped(job) ? recoveryCommands(job) : '';
  const reason = job.ErrorMessage.split('\n').filter(line => !line.includes('systemctl --user ')).join('\n').trim();
  useSmoothHeight(card, `${job.State}|${job.Step}|${logs}`);
  const go = (path: string, label: string) => <a class="accent-link" href={path} onClick={e => { if (onNavigate) { e.preventDefault(); onNavigate(path); } }}>{label}</a>;

  return <section ref={card} class="job-surface" aria-label={t('jobProgressTitle')} tabIndex={-1}>
    <div class="row"><h2>{t(restoring ? 'jobDirectionRestore' : 'jobDirectionSwitch')}</h2><span class={`badge ${badge.tone}`} role="status">{badge.text}</span>
      <span class="mono soft">{job.SourceUnit} → {job.TargetUnit}</span></div>
    {stage !== null && <Stepper stage={stage} failed={stopped} note={stopped ? formatStep(broken) : formatStep(job.Step)} />}

    {done && <div class="banner good" role="status">
      <div class="banner-head"><span class="banner-title">{t(restoring ? 'restoreSuccessTitle' : 'takeoverSuccessTitle')}</span>
        {!restoring && job.InstanceID && go(`/instances/${encodeURIComponent(job.InstanceID)}`, t('viewInstance'))}</div>
      {!restoring && <div class="banner-body">{t('takeoverReminderUnitKept')}{t('takeoverReminderPrometheus')}</div>}</div>}
    {done && reason && <div class="banner warn" role="status"><div class="banner-body">{reason}</div>{go('/settings#autostart', t('reviewAutostart'))}</div>}

    {isJobRolledBack(job.State) && <div class="rollback-strip" role="alert"><div class="stack-xs">
      <strong class="warn-fg">{restoring ? t('jobRestoreRolledBackTitle', { target: job.TargetUnit, source: job.SourceUnit }) : t('jobRolledBackTitle', { source: job.SourceUnit })}</strong>
      <span>{t(restoring ? 'jobRestoreRolledBackDesc' : 'jobRolledBackDesc', { target: job.TargetUnit })}</span></div></div>}

    {failed && <div class="banner bad" role="alert">
      <div class="banner-title">{t(neverStopped(job) ? 'jobNotStartedTitle' : needsReview(job) ? 'jobReviewTitle' : 'jobFailedTitle')}</div>
      <div class="banner-body">{t(neverStopped(job) ? 'jobNotStartedDesc' : commands ? 'jobManualRecover' : 'jobReviewDesc')}</div>
      {commands && <CopyCmd command={commands} />}</div>}

    {!done && reason && <pre class="well err">{reason}</pre>}
    {job.TailLogs && <Fold id="job-logs" title={t('jobLogs')} summary={job.TailLogs.trim().split('\n').at(-1)} open={logs || !done} onToggle={setLogs}><pre class="well log">{job.TailLogs}</pre></Fold>}
  </section>;
}

/** 过去的切换和恢复收成一行，点开可以再看某一次的结果。 */
export function JobHistory({ jobs, activeId, onSelect }: { jobs: SwitchJob[]; activeId?: string; onSelect: (job: SwitchJob) => void }) {
  const [open, setOpen] = useState(false);
  const time = (job: SwitchJob) => formatTime(job.UpdatedAt || job.CreatedAt);
  return <div class="fold-list list-group" data-key="history">
    <Fold id="job-history" title={t('jobHistoryTitle')} summary={t('jobHistorySummary', { count: jobs.length, time: time(jobs[0]) })} open={open} onToggle={setOpen}>
      <div class="fold-body line-list">{jobs.map(job => {
        const badge = stateBadge(job);
        return <div key={job.ID} class={`line-item${job.ID === activeId ? ' is-targeted' : ''}`}><div class="line-row">
          <div class="line-main"><span class="mono">{job.SourceUnit} → {job.TargetUnit}</span>
            <div class="line-sub"><span>{t(job.Direction === 'restore' ? 'jobDirectionRestore' : 'jobDirectionSwitch')}</span><span class="mono">{job.ListenHost}:{job.ListenPort}</span></div></div>
          <span class="line-end"><span class={`badge ${badge.tone}`}>{badge.text}</span><span class="soft num">{time(job)}</span></span>
          <button type="button" class="btn ghost sm" data-verb="link" aria-label={t('jobViewResult', { units: `${job.SourceUnit} → ${job.TargetUnit}` })} disabled={job.ID === activeId}
            onClick={() => onSelect(job)}>{t('view')}</button></div></div>;
      })}</div>
    </Fold>
  </div>;
}

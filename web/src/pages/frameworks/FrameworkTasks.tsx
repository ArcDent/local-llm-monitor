import { useRef, useState } from 'preact/hooks';
import { api } from '../../api/client';
import type { DownloadJob, DownloadJobState } from '../../api/types';
import { Fold } from '../../components/Disclosure';
import { t, type MessageKey } from '../../i18n';
import { useSlide, useSmoothHeight } from '../../motion/hooks';
import { formatSize, frameworkName, reasonOf } from './shared';
import { isActive, isDone, type DownloadJobs } from './useDownloadJobs';

const STAGES: Record<DownloadJobState, MessageKey> = {
  queued: 'downloadQueued', downloading: 'downloading', verifying: 'downloadVerifying', extracting: 'downloadExtracting', installing: 'downloadInstalling',
  registering: 'registering', done: 'downloadDone', completed: 'downloadDone', failed: 'downloadFailed', cancelled: 'downloadCancelled',
};

function noteOf(job: DownloadJob): string {
  const stage = job.stage_detail || t(STAGES[job.state] ?? 'downloading'), parts = [stage];
  if (isActive(job) && job.total_bytes > 0) parts.unshift(`${formatSize(job.downloaded_bytes)} / ${formatSize(job.total_bytes)}`);
  if (isDone(job) && job.asset_name) {
    const checked = job.main_sha256_ok && (!job.companion_asset_name || job.companion_sha256_ok);
    parts.push(t(checked ? 'checksumOK' : 'checksumIncomplete'));
  }
  if (job.source_summary) parts.push(job.source_summary);
  if (job.cleanup_pending) parts.push(t('cleanupPendingNotice'));
  return parts.join('，');
}

function TaskRow({ job, busy, onCancel }: { job: DownloadJob; busy: boolean; onCancel: () => void }) {
  const row = useRef<HTMLDivElement>(null);
  const name = `${frameworkName(job.framework)} ${job.tag}`, running = isActive(job), failed = job.state === 'failed';
  const known = running && job.total_bytes > 0, share = known ? Math.min(1, job.downloaded_bytes / job.total_bytes) : 0;
  useSmoothHeight(row, job.state);
  return <div ref={row} class="task-item" data-key={job.id} role="group" aria-label={name}>
    <strong>{name}</strong>
    {known && <div class="task-progress" role="progressbar" aria-label={name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)}>
      <div class="task-progress-fill" style={{ width: `${share * 100}%` }} /></div>}
    <span class={`task-note${failed ? ' bad-fg' : job.cleanup_pending ? ' warn-fg' : ''}`} role={failed ? 'alert' : undefined}>
      {failed ? `${t('downloadFailed')}${job.error ? `：${job.error}` : ''}` : noteOf(job)}</span>
    {running && <button type="button" class="btn ghost sm" data-verb="cancel" aria-label={t('cancelTask', { name })} disabled={busy} onClick={onCancel}>{t('cancel')}</button>}
  </div>;
}

/** 安装任务一行一个。打开页面前就结束的收进一行，失败的一直摆出来。 */
export function FrameworkTasks({ state, onError }: { state: DownloadJobs; onError: (message: string) => void }) {
  const [open, setOpen] = useState(false);
  const band = useRef<HTMLElement>(null);
  const past = state.jobs.filter(job => state.earlier.has(job.id) && !job.cleanup_pending);
  const now = state.jobs.filter(job => !past.includes(job));
  const token = now.map(job => job.id).join('\n');
  useSmoothHeight(band, token);
  useSlide(band, token);
  const row = (job: DownloadJob) => <TaskRow key={job.id} job={job} busy={state.busy}
    onCancel={() => { onError(''); state.change(() => api.cancelFrameworkDownload(job.id)).catch(err => onError(reasonOf(err))); }} />;
  if (!state.jobs.length && !state.pollError) return null;
  return <section ref={band} class="task-band" aria-label={t('recentDownloads')}>
    {state.pollError && <div class="banner bad row-alert" role="alert"><div class="banner-head"><div class="banner-body">{state.pollError}</div>
      <button type="button" class="btn" data-verb="refresh" disabled={state.refreshing} onClick={state.refresh}>{t('refreshJobs')}</button></div></div>}
    {now.map(row)}
    {past.length > 0 && <Fold id="past-tasks" title={t('pastDownloads')} summary={t('pastDownloadsCount', { count: past.length })} open={open} onToggle={setOpen}>{past.map(row)}</Fold>}
  </section>;
}

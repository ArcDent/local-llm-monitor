import type { ComponentChildren } from 'preact';
import type { DownloadJob, DownloadJobState } from '../../api/types';
import { TaskBand, type TaskView } from '../../components/TaskBand';
import { t, type MessageKey } from '../../i18n';
import { formatSize, frameworkName, reasonOf, usesUV } from './shared';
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

function sourceOf(job: DownloadJob): string {
  if (!usesUV(job.framework)) return 'GitHub';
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
  if (stage === 'cancelling' || usesUV(job.framework)) return t(UV_STAGES[stage] ?? 'downloading');
  const parts = [job.stage_detail || t(STAGES[job.state] ?? 'downloading')];
  if (isActive(job) && job.total_bytes > 0) parts.unshift(`${formatSize(job.downloaded_bytes)} / ${formatSize(job.total_bytes)}`);
  if (isDone(job) && job.asset_name) {
    const checked = job.main_sha256_ok && (!job.companion_asset_name || job.companion_sha256_ok);
    parts.push(t(checked ? 'checksumOK' : 'checksumIncomplete'));
  }
  return parts.join('，');
}

/** 失败以后，同一个安装包又装过一次。重装被取消不算，旧失败还没解决。 */
function retried(job: DownloadJob, jobs: DownloadJob[]): boolean {
  return job.state === 'failed' && jobs.some(other => other.created_at > job.created_at && other.state !== 'cancelled'
    && other.framework === job.framework && other.tag === job.tag && other.asset_name === job.asset_name);
}

/** 安装任务。打开页面前就结束的、失败后重装过的收进一行。 */
export function FrameworkTasks({ state, onError }: { state: DownloadJobs; onError: (message: string) => void }) {
  const tasks = state.jobs.map((job): TaskView => {
    const active = isActive(job), stopping = state.cancelling.has(job.id), progress = job.progress;
    const stage = !active ? job.state : stopping ? 'cancelling' : job.state === 'installing' && progress ? progress.stage : job.state;
    const quiet = stage === 'download' && progress && progress.done > 0 && progress.left > 0 && progress.idle_minutes >= 3;
    const near = active && !stopping && progress && progress.limit_minutes > 0 && progress.elapsed_minutes >= progress.limit_minutes - 10;
    return {
      id: job.id, name: `${frameworkName(job.framework)} ${job.tag}`, source: SOURCED.has(stage) ? sourceOf(job) : '', stage, active, stopping,
      failed: job.state === 'failed', line: lineOf(job, stage), tall: stage === 'download', why: job.error, finishedAt: job.finished_at,
      share: active && !usesUV(job.framework) && job.total_bytes > 0 ? Math.min(1, job.downloaded_bytes / job.total_bytes) : null,
      idle: quiet ? t('packageIdle', { minutes: progress.idle_minutes }) : undefined,
      limit: near ? t('installLimit', { elapsed: progress.elapsed_minutes, limit: progress.limit_minutes }) : undefined,
      tip: job.cleanup_pending ? t('cleanupPendingNotice') : undefined,
      past: (state.earlier.has(job.id) || retried(job, state.jobs)) && !job.cleanup_pending,
    };
  });
  return <TaskBand id="past-tasks" tasks={tasks} ready={state.ready} pollError={state.pollError} refreshing={state.refreshing} onRefresh={state.refresh}
    words={{ band: t('recentDownloads'), past: t('pastDownloads'), failed: t('downloadFailed'), failedFor: name => t('installFailedFor', { name }) }}
    onCancel={id => { onError(''); state.cancel(id).catch(err => onError(reasonOf(err))); }} />;
}

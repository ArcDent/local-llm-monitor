import type { StrataJob } from '../../api/types';
import { TaskBand, type TaskView } from '../../components/TaskBand';
import { t, type MessageKey } from '../../i18n';
import { formatSize, reasonOf } from '../frameworks/shared';
import { isRunning, type StrataJobs } from './useStrata';

const LINES: Record<StrataJob['state'], MessageKey> = {
  queued: 'strataQueued', engine: 'strataEngineStage', preparing: 'strataPreparing', done: 'strataDone', failed: 'strataFailed', cancelled: 'strataCancelled', interrupted: 'strataInterrupted',
};
/** 官方脚本的步骤名是英文，按里面的词认出在做什么。 */
const STEPS: [RegExp, MessageKey][] = [
  [/download/i, 'strataWeights'], [/checking/i, 'strataChecking'], [/writing/i, 'strataWriting'], [/preparing the model/i, 'strataProcessing'],
];

function lineOf(job: StrataJob): string {
  const line = t(job.state === 'preparing' ? STEPS.find(([words]) => words.test(job.step_title))?.[1] ?? 'strataPreparing' : LINES[job.state]);
  return isRunning(job) && job.total_bytes > 0 ? `${formatSize(job.done_bytes)} / ${formatSize(job.total_bytes)}，${line}` : line;
}

/** 失败、取消或中断以后，同一个模型又准备过一次。 */
const redone = (job: StrataJob, jobs: StrataJob[]) => !isRunning(job) && job.state !== 'done'
  && jobs.some(other => other.id !== job.id && other.updated_at > job.updated_at && other.title === job.title && other.state !== 'cancelled');

/** 准备模型的任务。取消、失败和中断的可以接着来，下载过的部分都还在。 */
export function StrataTasks({ state, onError }: { state: StrataJobs; onError: (message: string) => void }) {
  const act = (run: Promise<unknown>) => { onError(''); run.catch(err => onError(reasonOf(err))); };
  const tasks = state.jobs.map((job): TaskView => {
    const active = isRunning(job), stopping = state.cancelling.has(job.id), stage = stopping ? 'cancelling' : job.state;
    return {
      id: job.id, name: job.title, stage, active, stopping, failed: job.state === 'failed', line: stopping ? t('downloadCancelling') : lineOf(job),
      share: active && job.total_bytes > 0 ? Math.min(1, job.done_bytes / job.total_bytes) : null,
      why: [job.error, job.hint].filter(Boolean).join('\n'), finishedAt: job.finished_at, again: !active && job.state !== 'done',
      past: state.earlier.has(job.id) || redone(job, state.jobs),
    };
  });
  return <TaskBand id="past-strata" tasks={tasks} ready={state.ready} pollError={state.pollError} refreshing={state.refreshing} onRefresh={state.refresh}
    words={{ band: t('strataTasks'), past: t('strataPast'), failed: t('strataFailed'), failedFor: name => t('strataFailedFor', { name }), again: name => t('strataResume', { name }) }}
    onCancel={id => act(state.cancel(id))} onAgain={id => { if (!state.busy) act(state.retry(id)); }} />;
}

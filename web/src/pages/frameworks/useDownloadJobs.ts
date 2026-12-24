import { useCallback, useEffect, useRef } from 'preact/hooks';
import { api } from '../../api/client';
import type { DownloadJob, FrameworkVersion } from '../../api/types';
import { usePolledJobs } from '../../components/usePolledJobs';

export function isDone(job: DownloadJob): boolean {
  return job.state === 'done' || job.state === 'completed';
}
export function isActive(job: DownloadJob): boolean {
  return !isDone(job) && job.state !== 'cancelled' && job.state !== 'failed';
}

/** 安装任务。装好后通知列表更新。 */
export function useDownloadJobs(frameworks: FrameworkVersion[], listReady: boolean, onRegistered: () => Promise<void>) {
  const pendingCheck = useRef<DownloadJob[]>([]);
  const notifiedIds = useRef(new Set<string>());
  const removedVersionIds = useRef(new Set<string>());

  const notifyRegistered = useCallback((job: DownloadJob, initial = false) => {
    if (!isDone(job) || notifiedIds.current.has(job.id)) return;
    notifiedIds.current.add(job.id);
    if (!initial) {
      void onRegistered();
    } else if (job.framework_version_id || job.repair_version_id) {
      pendingCheck.current.push(job);
    }
  }, [onRegistered]);
  const state = usePolledJobs<DownloadJob>({
    read: async () => {
      const result = await api.frameworkDownloads();
      removedVersionIds.current = new Set(result.removed_version_ids ?? []);
      return result.jobs;
    },
    stop: api.cancelFrameworkDownload,
    isActive,
    isSettled: job => isDone(job) || job.state === 'cancelled',
    onJobs: (jobs, initial) => { for (const job of jobs) notifyRegistered(job, initial); },
  });

  // Reconcile initial finished jobs against the server framework snapshot; skip jobs whose versions the server reports as removed.
  useEffect(() => {
    if (!listReady || !pendingCheck.current.length) return;
    const fwMap = new Map(frameworks.map(fw => [fw.id, fw]));
    const needsRefresh = pendingCheck.current.some(job => {
      const targetId = job.framework_version_id || job.repair_version_id;
      if (!targetId) return false;
      const jobTs = job.finished_at || job.updated_at || 0;
      const existing = fwMap.get(targetId);
      if (!existing) return !removedVersionIds.current.has(targetId);
      if (existing.probe_status !== 'ready') return true;
      if (jobTs > 0 && existing.updated_at > 0 && jobTs > existing.updated_at) return true;
      return false;
    });
    pendingCheck.current = [];
    if (needsRefresh) void onRegistered();
  }, [state.jobs, frameworks, listReady, onRegistered]);

  return state;
}
export type DownloadJobs = ReturnType<typeof useDownloadJobs>;

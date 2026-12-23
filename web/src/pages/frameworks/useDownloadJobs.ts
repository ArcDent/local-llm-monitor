import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { api } from '../../api/client';
import type { DownloadJob, FrameworkVersion } from '../../api/types';
import { reasonOf } from './shared';

export function isDone(job: DownloadJob): boolean {
  return job.state === 'done' || job.state === 'completed';
}
export function isActive(job: DownloadJob): boolean {
  return !isDone(job) && job.state !== 'cancelled' && job.state !== 'failed';
}

/** 安装任务：有任务在跑时每 1.5 秒读一次，装好后通知列表更新。 */
export function useDownloadJobs(frameworks: FrameworkVersion[], listReady: boolean, onRegistered: () => Promise<void>) {
  const [jobs, setJobs] = useState<DownloadJob[]>([]);
  const pendingCheck = useRef<DownloadJob[]>([]);
  const notifiedIds = useRef(new Set<string>());
  const removedVersionIds = useRef(new Set<string>());
  const initialSyncDoneRef = useRef(false);
  /** 打开页面时就已经结束的任务，和这次新装的分开显示。 */
  const earlier = useRef(new Set<string>());
  const fetchSeq = useRef(0);
  const [refreshJobs, setRefreshJobs] = useState(true);
  const [pollError, setPollError] = useState('');
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState<ReadonlySet<string>>(new Set());

  const notifyRegistered = useCallback((job: DownloadJob, initial = false) => {
    if (!isDone(job) || notifiedIds.current.has(job.id)) return;
    notifiedIds.current.add(job.id);
    if (!initial) {
      void onRegistered();
    } else if (job.framework_version_id || job.repair_version_id) {
      pendingCheck.current.push(job);
    }
  }, [onRegistered]);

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
  }, [jobs, frameworks, listReady, onRegistered]);

  useEffect(() => {
    if (busy || (!refreshJobs && !jobs.some(isActive))) return;
    let disposed = false;
    let timer: number;
    async function readJobs() {
      const seq = ++fetchSeq.current;
      const stale = () => disposed || seq !== fetchSeq.current;
      try {
        const result = await api.frameworkDownloads();
        if (stale()) return;
        const isInitialSync = !initialSyncDoneRef.current;
        if (isInitialSync) {
          initialSyncDoneRef.current = true;
          earlier.current = new Set(result.jobs.filter(job => isDone(job) || job.state === 'cancelled').map(job => job.id));
        }
        setPollError('');
        removedVersionIds.current = new Set(result.removed_version_ids ?? []);
        setJobs(result.jobs);
        for (const job of result.jobs) notifyRegistered(job, isInitialSync);
      } catch (err) {
        if (stale()) return;
        setPollError(reasonOf(err));
        if (!refreshJobs) timer = window.setTimeout(readJobs, 1500);
      } finally {
        if (!stale()) setRefreshJobs(false);
      }
    }
    if (refreshJobs) void readJobs();
    else timer = window.setTimeout(readJobs, 1500);
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [busy, jobs, refreshJobs, notifyRegistered]);

  // 回到这个标签页时补读一次，别处开始的任务也能看到。
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState !== 'hidden') setRefreshJobs(true); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);

  /** 开始一个任务。请求没有回应时回读列表，不重复提交。失败时把原因抛给调用方显示。 */
  const start = useCallback(async (request: () => Promise<DownloadJob>, onStarted: (job: DownloadJob) => void) => {
    fetchSeq.current++;
    setBusy(true);
    try {
      const job = await request();
      setJobs(current => [job, ...current.filter(old => old.id !== job.id)]);
      // 面板收起和新任务出现放在同一次更新里，两处高度才会一起走。
      onStarted(job);
      notifyRegistered(job);
    } catch (err) {
      setRefreshJobs(true);
      throw err;
    } finally {
      setBusy(false);
    }
  }, [notifyRegistered]);

  /** 取消一个任务，各任务互不影响。任务留在原来的位置。 */
  const cancel = useCallback(async (id: string) => {
    setCancelling(current => new Set(current).add(id));
    try {
      const job = await api.cancelFrameworkDownload(id);
      fetchSeq.current++;
      setJobs(current => current.map(old => old.id === id ? job : old));
      notifyRegistered(job);
    } catch (err) {
      setRefreshJobs(true);
      throw err;
    } finally {
      setCancelling(current => new Set([...current].filter(other => other !== id)));
    }
  }, [notifyRegistered]);

  return { jobs, busy, cancelling, pollError, refreshing: refreshJobs, ready: initialSyncDoneRef.current, earlier: earlier.current, start, cancel, refresh: () => setRefreshJobs(true) };
}
export type DownloadJobs = ReturnType<typeof useDownloadJobs>;

import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { api } from '../../api/client';
import type { StrataFamily, StrataJob, StrataPrepared } from '../../api/types';
import { usePolledJobs } from '../../components/usePolledJobs';
import { reasonOf } from '../frameworks/shared';

export const usable = (item: StrataPrepared) => !item.files_missing && item.engine_ready;
export const isRunning = (job: StrataJob) => job.state === 'queued' || job.state === 'engine' || job.state === 'preparing';

interface Models { version: string; families: StrataFamily[]; prepared: StrataPrepared[] }

/** 某个 Strata 版本能准备的模型，和已经准备好的。没有版本时不读。 */
export function useStrataModels(version: string) {
  const [data, setData] = useState<Models | null>(null);
  const [error, setError] = useState('');
  const seq = useRef(0);
  const reload = useCallback(async () => {
    const mine = ++seq.current;
    setError('');
    if (!version) { setData(null); return; }
    try {
      const res = await api.strataModels(version);
      if (mine === seq.current) setData({ version, families: res.families ?? [], prepared: res.prepared ?? [] });
    } catch (err) {
      if (mine === seq.current) setError(reasonOf(err));
    }
  }, [version]);
  useEffect(() => {
    void reload();
    return () => { seq.current++; };
  }, [reload]);
  const ready = data !== null && data.version === version;
  return { ready, loading: Boolean(version) && !ready && !error, families: ready ? data.families : [], prepared: ready ? data.prepared : [], error, reload };
}

/** 准备模型的任务。这次页面打开以后准备好的，用 onPrepared 告诉调用方。 */
export function useStrataJobs(enabled: boolean, onPrepared: (job: StrataJob) => void) {
  const running = useRef(new Set<string>());
  const state = usePolledJobs<StrataJob>({
    enabled,
    read: async () => (await api.strataJobs()).jobs ?? [],
    stop: api.cancelStrata,
    isActive: isRunning,
    isSettled: job => job.state === 'done' || job.state === 'cancelled',
    onJobs: jobs => {
      for (const job of jobs) {
        if (isRunning(job)) running.current.add(job.id);
        else if (running.current.delete(job.id) && job.state === 'done') onPrepared(job);
      }
    },
  });
  const { start } = state;
  return { ...state, retry: (id: string) => start(() => api.retryStrata(id)) };
}
export type StrataJobs = ReturnType<typeof useStrataJobs>;

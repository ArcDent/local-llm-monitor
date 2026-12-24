import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { ApiError } from '../api/client';
import { t } from '../i18n';

interface Source<J> {
  /** 关着时不读，打开后马上读一次。 */
  enabled?: boolean;
  read: () => Promise<J[]>;
  stop: (id: string) => Promise<J>;
  isActive: (job: J) => boolean;
  /** 打开页面时就已经是这样的任务，收进以前的那一行。 */
  isSettled: (job: J) => boolean;
  /** 每次读到或改到任务时调用，initial 表示打开页面后的第一次。 */
  onJobs: (jobs: J[], initial: boolean) => void;
}

/** 后台任务列表：有任务在跑时每 1.5 秒读一次，开始和取消后马上更新。 */
export function usePolledJobs<J extends { id: string }>({ enabled = true, ...source }: Source<J>) {
  const [jobs, setJobs] = useState<J[]>([]);
  const at = useRef(source);
  at.current = source;
  const readOnce = useRef(false);
  /** 打开页面时就已经结束的任务，和这次新开始的分开显示。 */
  const earlier = useRef(new Set<string>());
  const seq = useRef(0);
  const [due, setDue] = useState(true);
  const [pollError, setPollError] = useState('');
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    if (!enabled || busy || (!due && !jobs.some(job => at.current.isActive(job)))) return;
    let disposed = false;
    let timer: number;
    async function look() {
      const mine = ++seq.current;
      const stale = () => disposed || mine !== seq.current;
      try {
        const next = await at.current.read();
        if (stale()) return;
        const initial = !readOnce.current;
        if (initial) {
          readOnce.current = true;
          earlier.current = new Set(next.filter(job => at.current.isSettled(job)).map(job => job.id));
        }
        setPollError('');
        setJobs(next);
        at.current.onJobs(next, initial);
      } catch (err) {
        if (stale()) return;
        setPollError(err instanceof ApiError ? err.message : t('requestFailed'));
        if (!due) timer = window.setTimeout(look, 1500);
      } finally {
        if (!stale()) setDue(false);
      }
    }
    if (due) void look();
    else timer = window.setTimeout(look, 1500);
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [enabled, busy, jobs, due]);

  // 回到这个标签页时补读一次，别处开始的任务也能看到。
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState !== 'hidden') setDue(true); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);

  /** 开始一个任务。请求没有回应时回读列表，不重复提交。失败时把原因抛给调用方显示。 */
  const start = useCallback(async (request: () => Promise<J>, onStarted?: (job: J) => void) => {
    seq.current++;
    setBusy(true);
    try {
      const job = await request();
      earlier.current.delete(job.id);
      setJobs(current => [job, ...current.filter(old => old.id !== job.id)]);
      // 面板收起和新任务出现放在同一次更新里，两处高度才会一起走。
      onStarted?.(job);
      at.current.onJobs([job], false);
    } catch (err) {
      setDue(true);
      throw err;
    } finally {
      setBusy(false);
    }
  }, []);

  /** 取消一个任务，各任务互不影响。任务留在原来的位置。 */
  const cancel = useCallback(async (id: string) => {
    setCancelling(current => new Set(current).add(id));
    try {
      const job = await at.current.stop(id);
      seq.current++;
      setJobs(current => current.map(old => old.id === id ? job : old));
      at.current.onJobs([job], false);
    } catch (err) {
      setDue(true);
      throw err;
    } finally {
      setCancelling(current => new Set([...current].filter(other => other !== id)));
    }
  }, []);

  const refresh = useCallback(() => setDue(true), []);
  return { jobs, busy, cancelling, pollError, refreshing: due, ready: readOnce.current, earlier: earlier.current, start, cancel, refresh };
}

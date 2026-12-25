import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { ApiError } from '../api/client';
import { t } from '../i18n';

export const reasonOf = (err: unknown) => (err instanceof ApiError ? err.message : t('requestFailed'));

/** 读一份状态并定时更新。内容没变就不重画，偶尔一次读不到也不算失败。read 每次渲染都可以是新的函数。 */
export function usePolled<T extends object>(read: () => Promise<T>, every: number | ((now: T | null) => number), enabled = true) {
  const [info, setInfo] = useState<T | null>(null);
  const [error, setError] = useState('');
  const seq = useRef(0), misses = useRef(0), text = useRef(''), reader = useRef(read);
  reader.current = read;

  const accept = useCallback((next: T) => {
    seq.current++;
    misses.current = 0;
    setError('');
    const now = JSON.stringify(next);
    if (now === text.current) return;
    text.current = now;
    setInfo(next);
  }, []);
  const reload = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const next = await reader.current();
      if (mine === seq.current) accept(next);
      return next;
    } catch (err) {
      if (mine === seq.current && (++misses.current > 1 || !text.current)) setError(reasonOf(err));
      return null;
    }
  }, []);
  /** 改好以后先按结果显示，下一次读取再核对。之前发出去的读取作废。 */
  const patch = useCallback((change: (now: T) => T) => {
    seq.current++;
    text.current = '';
    setInfo(now => now && change(now));
  }, []);

  const pace = typeof every === 'number' ? every : every(info);
  useEffect(() => {
    if (!enabled) return;
    let timer = 0, off = false;
    const look = async () => {
      if (document.visibilityState !== 'hidden') await reload();
      if (!off) timer = window.setTimeout(look, pace);
    };
    void look();
    return () => { off = true; window.clearTimeout(timer); };
  }, [enabled, pace]);
  useEffect(() => {
    if (!enabled) return;
    const onVisible = () => { if (document.visibilityState !== 'hidden') void reload(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [enabled]);
  return { info, error, reload, accept, patch };
}

import { signal } from '@preact/signals';
import { useEffect } from 'preact/hooks';

/** 当前页面有没有还没保存的改动。切页前由外壳询问一次。 */
export const unsaved = signal(false);

export function useUnsaved(dirty: boolean) {
  useEffect(() => { unsaved.value = dirty; }, [dirty]);
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (unsaved.peek()) e.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => {
      window.removeEventListener('beforeunload', warn);
      unsaved.value = false;
    };
  }, []);
}

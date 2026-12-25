import { signal } from '@preact/signals';
import { useEffect } from 'preact/hooks';

/** 当前页面有没有还没保存的改动。切页前由外壳询问一次。 */
export const unsaved = signal(false);

/** 正在新建密钥，或者只显示一次的密钥还开着。这时切分区、后退、去别的页面都先交给 ask，由它决定什么时候走 go。 */
export const hold = signal<{ ask(go: () => void): void } | null>(null);

export function useUnsaved(dirty: boolean) {
  useEffect(() => { unsaved.value = dirty; }, [dirty]);
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (unsaved.peek() || hold.peek()) e.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => {
      window.removeEventListener('beforeunload', warn);
      unsaved.value = false;
    };
  }, []);
}

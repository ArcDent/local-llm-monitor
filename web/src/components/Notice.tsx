import { useCallback, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { t } from '../i18n';
import { animate, EXIT, FLOW, schedule, still, TURN_MS } from '../motion/core';

interface Entry { id: number; message: string; tone: 'good' | 'warn'; undo?: () => void }
const KEEP_MS = 3500, UNDO_MS = 6500;

function NoticeBox({ entry, onClose }: { entry: Entry; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(() => {});
  useLayoutEffect(() => {
    const el = box.current!, slot = el.parentElement!;
    let edge = 8, timer = 0, since = 0, left = entry.undo ? UNDO_MS : KEEP_MS, gone = false;
    // 提示不盖住刚刚点击的按钮，会盖住时换到顶上。
    const pressed = document.activeElement?.closest('button');
    const under = pressed && !el.contains(pressed) && !still() && pressed.getBoundingClientRect().bottom > el.getBoundingClientRect().top - 8;
    slot.style.top = under ? `${(document.querySelector<HTMLElement>('.app-nav')?.offsetHeight ?? 64) + 12}px` : '';
    slot.style.bottom = under ? 'auto' : '';
    if (under) edge = -8;
    animate(el, [{ opacity: .3, transform: `translateY(${edge}px)` }, { opacity: 1, transform: 'none' }], { duration: TURN_MS, easing: FLOW });
    const leave = close.current = () => {
      if (gone) return;
      gone = true;
      window.clearTimeout(timer);
      el.inert = true;
      animate(el, [{ opacity: 1 }, { opacity: 0, transform: `translateY(${edge}px)` }], { duration: 140, easing: EXIT, fill: 'forwards' });
      schedule(140, onClose);
    };
    // 鼠标或键盘焦点停在上面时暂停计时。
    const go = () => { if (!timer && !gone) { since = Date.now(); timer = window.setTimeout(leave, left); } };
    const hold = () => { if (!timer) return; window.clearTimeout(timer); timer = 0; left = Math.max(900, left - (Date.now() - since)); };
    const off = new AbortController(), on = { signal: off.signal };
    el.addEventListener('pointerenter', hold, on);
    el.addEventListener('focusin', hold, on);
    el.addEventListener('pointerleave', () => { if (!el.contains(document.activeElement)) go(); }, on);
    el.addEventListener('focusout', e => { if (!el.contains(e.relatedTarget as Node | null) && !el.matches(':hover')) go(); }, on);
    go();
    return () => { off.abort(); window.clearTimeout(timer); };
  }, []);
  return <div ref={box} class={`banner ${entry.tone}${entry.undo ? ' has-undo' : ''}`} role="status" style={{ '--left': `${UNDO_MS}ms` }}>
    <div class="banner-body">{entry.message}</div>
    {entry.undo && <button type="button" class="btn sm" data-verb="cancel" onClick={() => { const { undo } = entry; close.current(); undo?.(); }}>{t('undo')}</button>}
    <button type="button" class="btn ghost sm" data-verb="cancel" onClick={() => close.current()}>{t('close')}</button>
  </div>;
}

/** 操作完成的提示，不推挤页面内容，几秒后自己收起。能撤销的多留一会并显示剩余时间。 */
export function useNotice() {
  const [entry, setEntry] = useState<Entry | null>(null);
  const seq = useRef(0);
  const show = useCallback((message: string, options: { tone?: Entry['tone']; undo?: () => void } = {}) => {
    setEntry({ id: ++seq.current, message, tone: options.tone ?? 'good', undo: options.undo });
  }, []);
  const clear = useCallback(() => setEntry(null), []);
  const node = <div class="feedback-slot">
    {entry && <NoticeBox key={entry.id} entry={entry} onClose={() => setEntry(now => (now?.id === entry.id ? null : now))} />}
  </div>;
  return { node, show, clear };
}
export type Notice = ReturnType<typeof useNotice>;

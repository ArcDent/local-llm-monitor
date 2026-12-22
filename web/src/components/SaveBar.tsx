import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { t } from '../i18n';
import { still } from '../motion/core';
import { usePresence } from '../motion/hooks';
import { OpSlot } from './Confirm';

interface Props {
  label: string;
  /** 改了哪几项。空数组表示没有改动，保存条收回。 */
  items: string[];
  extra?: ComponentChildren;
  /** 换一组按钮时变化，例如进入行内确认。 */
  mode?: string;
  children: ComponentChildren;
}

/** 有改动才从底部升起，写明改了哪几项。 */
export function SaveBar({ label, items, extra, mode = 'edit', children }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const open = items.length > 0;
  const present = usePresence(box, open);
  const shown = useRef({ items, extra, mode, children });
  if (open) shown.current = { items, extra, mode, children };

  useLayoutEffect(() => {
    const el = box.current, { style } = document.documentElement;
    if (!open || !el) return;
    // 提示条和页底要给保存条让位。所在分区没显示时高度是 0，不用让。
    const room = () => {
      const height = Math.max(0, ...[...document.querySelectorAll<HTMLElement>('.save-bar')].map(bar => bar.offsetHeight));
      style.setProperty('--save-bar-h', height ? `${height + 12}px` : '0px');
    };
    room();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(room);
    observer?.observe(el);
    const at = document.activeElement;
    if (at?.matches('input, textarea, select') && !el.contains(at)) {
      const hidden = at.getBoundingClientRect().bottom + 14 - el.getBoundingClientRect().top;
      if (hidden > 0 && hidden < innerHeight / 2) window.scrollBy?.({ top: hidden, behavior: still() ? 'instant' : 'smooth' });
    }
    return () => { observer?.disconnect(); style.setProperty('--save-bar-h', '0px'); };
  }, [open]);

  if (!present) return null;
  const now = shown.current;
  return <div ref={box} class="save-bar" role="region" aria-label={label}>
    <div class="save-note" role="status"><strong>{t('unsaved')}</strong>{now.items.map(item => <span key={item}>{item}</span>)}</div>
    {now.extra}
    <OpSlot mode={now.mode} class="save-ops">{now.children}</OpSlot>
  </div>;
}

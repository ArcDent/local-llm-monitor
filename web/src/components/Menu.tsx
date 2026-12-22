import type { ComponentChildren, RefObject } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { t } from '../i18n';
import { usePresence } from '../motion/hooks';
import { Icon } from './Icon';

interface PopoverProps {
  open: boolean;
  anchor: RefObject<HTMLElement>;
  /** back 为 true 时焦点回到触发按钮。 */
  onClose: (back: boolean) => void;
  label: string;
  class?: string;
  /** dialog 是说明，不是一列菜单项：Tab 照常走，离开浮层才收起。 */
  role?: 'menu' | 'dialog';
  children: ComponentChildren;
}

/** 点按钮弹出的浮层：菜单用方向键换项，Escape 收起，点到外面或页面滚动也收起。 */
export function MenuSurface({ open, anchor, onClose, label, class: cls = '', role = 'menu', children }: PopoverProps) {
  const box = useRef<HTMLDivElement>(null);
  const [above, setAbove] = useState(false);
  const present = usePresence(box, open, { y: above ? 5 : -5, inMs: 170, outMs: 120 });
  const shown = useRef(children);
  if (open) shown.current = children;
  const close = useRef(onClose);
  close.current = onClose;

  useLayoutEffect(() => {
    const el = box.current, from = anchor.current;
    if (!open || !el || !from) return;
    const a = from.getBoundingClientRect(), w = el.offsetWidth, h = el.offsetHeight;
    const below = a.bottom + 8 + h <= innerHeight - 12 || a.top < h + 12;
    let left = Math.min(a.right - w, innerWidth - w - 12);
    if (left < 12) left = Math.max(12, Math.min(a.left, innerWidth - w - 12));
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(below ? Math.min(a.bottom + 8, innerHeight - h - 12) : Math.max(12, a.top - h - 8))}px`;
    setAbove(!below);
    const items = () => [...el.querySelectorAll<HTMLElement>('[role=menuitem]:not(:disabled)')];
    (items()[0] ?? el).focus({ preventScroll: true });
    const off = new AbortController(), on = { capture: true, signal: off.signal };
    document.addEventListener('pointerdown', e => {
      const at = e.target as Node;
      if (!el.contains(at) && !from.contains(at)) close.current(false);
    }, on);
    window.addEventListener('scroll', e => { if (!el.contains(e.target as Node)) close.current(false); }, { ...on, passive: true });
    window.addEventListener('resize', () => close.current(false), on);
    if (role === 'dialog') document.addEventListener('focusin', e => { if (!el.contains(e.target as Node)) close.current(false); }, on);
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close.current(true); return; }
      if (role === 'dialog' || !el.contains(document.activeElement)) return;
      if (e.key === 'Tab') { close.current(true); return; }
      const list = items(), i = list.indexOf(document.activeElement as HTMLElement);
      const next = ({ ArrowDown: (i + 1) % list.length, ArrowUp: (i - 1 + list.length) % list.length, Home: 0, End: list.length - 1 } as Record<string, number>)[e.key];
      if (next !== undefined) { e.preventDefault(); list[next]?.focus(); }
    }, on);
    return () => off.abort();
  }, [open, present]);

  if (!present) return null;
  return <div ref={box} class={`pop-surface ${cls}`} role={role} aria-label={label} tabIndex={-1}>{open ? children : shown.current}</div>;
}

export interface MenuItem {
  label: string;
  hint?: string;
  danger?: boolean;
  disabled?: boolean;
  verb?: string;
  onSelect: () => void;
}

/** 低频操作收在这里。选中后焦点先还给按钮，后续的确认或弹窗可以接着移动焦点。 */
export function MenuButton({ label, items, text = false, disabled }: { label: string; items: (MenuItem | false | null | undefined)[]; text?: boolean; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const close = (back: boolean) => {
    setOpen(false);
    if (back) button.current?.focus({ preventScroll: true });
  };
  return <>
    <button ref={button} type="button" class={text ? 'btn' : 'icon-btn sm'} data-verb="peek" aria-haspopup="menu" aria-expanded={open}
      aria-label={label} disabled={disabled} onClick={() => setOpen(now => !now)}>
      {text ? <>{t('more')}<Icon name="chevDown" size={12} /></> : <Icon name="more" size={16} class="ico-more" />}
    </button>
    <MenuSurface open={open} anchor={button} onClose={close} label={label} class="is-menu">
      {items.filter((item): item is MenuItem => Boolean(item)).map(item => <button key={item.label} type="button" role="menuitem"
        class={`menu-item${item.danger ? ' is-danger' : ''}`} data-verb={item.verb ?? (item.danger ? 'danger' : 'select')} disabled={item.disabled}
        onClick={() => { close(true); item.onSelect(); }}>
        <span>{item.label}</span>{item.hint && <small>{item.hint}</small>}
      </button>)}
    </MenuSurface>
  </>;
}

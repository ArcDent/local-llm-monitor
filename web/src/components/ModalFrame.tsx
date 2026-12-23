import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { still } from '../motion/core';

const CLOSE_MS = 150;
/** 第一个弹窗打开前的焦点，最后一个关掉后还回去。 */
let returnFocus: Element | null = null;

/** 打开着的弹窗。几个叠着时，页面里排在最后的显示在最上面，只有它响应焦点和按键。 */
const openDialogs = () => [...document.querySelectorAll<HTMLElement>('.modal-card[aria-modal]')];
// Each confirmation puts cancel or abandon first. Never trigger a primary or destructive action on Escape.
const cancelOf = (dialog: HTMLElement) => dialog.querySelector<HTMLButtonElement>('.modal-actions > button:first-child:not(.primary, .danger, :disabled)');
const focusable = (dialog: HTMLElement) => [...dialog.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href], [tabindex]')]
  .filter(el => el.tabIndex >= 0 && !el.matches(':disabled, input[type="hidden"]') && !el.closest('[hidden], [inert]'));
const focusInside = (dialog: HTMLElement) => (cancelOf(dialog) ?? focusable(dialog)[0] ?? dialog).focus();
const giveBack = (el: Element | null) => { if (el instanceof HTMLElement && el.isConnected && !el.matches(':disabled')) el.focus(); };

interface Props {
  open: boolean;
  label: string;
  className?: string;
  children: ComponentChildren;
}

export function ModalFrame({ open, label, className = '', children }: Props) {
  const [rendered, setRendered] = useState(open);
  const snapshot = useRef<ComponentChildren>(children);
  const backdropRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  if (open) snapshot.current = children;

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog) return;
    const others = () => openDialogs().filter(el => el !== dialog), onTop = () => openDialogs().at(-1) === dialog;
    const previousFocus = document.activeElement;
    if (!others().length) returnFocus = previousFocus;
    const guardFocus = (e: FocusEvent) => {
      if (onTop() && !dialog.contains(e.target as Node)) focusInside(dialog);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (!onTop()) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        // 关掉上面的以后，下面那个的监听还会收到同一次按键，要一起拦住。
        e.stopImmediatePropagation();
        cancelOf(dialog)?.click();
      } else if (e.key === 'Tab') {
        e.preventDefault();
        const items = focusable(dialog);
        const index = items.findIndex(el => el === document.activeElement);
        const next = e.shiftKey ? items[index - 1] ?? items.at(-1) : items[index + 1] ?? items[0];
        (next ?? dialog).focus();
      }
    };
    if (onTop()) focusInside(dialog);
    document.addEventListener('focusin', guardFocus);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('focusin', guardFocus);
      document.removeEventListener('keydown', onKeyDown, true);
      const top = others().at(-1);
      if (!top) giveBack(returnFocus);
      else if (top.contains(previousFocus)) giveBack(previousFocus);
      else if (!top.contains(document.activeElement)) focusInside(top);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (open) {
      setRendered(true);
      return;
    }
    if (!rendered) return;
    if (still()) {
      setRendered(false);
      return;
    }
    if (
      typeof document !== 'undefined' &&
      backdropRef.current?.contains(document.activeElement) &&
      document.activeElement instanceof HTMLElement
    ) {
      document.activeElement.blur();
    }
    const timer = window.setTimeout(() => setRendered(false), CLOSE_MS);
    return () => window.clearTimeout(timer);
  }, [open, rendered]);

  if (!open && !rendered) return null;

  return <div
    ref={el => {
      backdropRef.current = el;
      if (!el) return;
      el.toggleAttribute('inert', !open);
      el.inert = !open;
    }}
    class={`modal-backdrop${open ? '' : ' is-closing'}`}
    aria-hidden={open ? undefined : 'true'}
    onClickCapture={e => { if (!open) { e.preventDefault(); e.stopPropagation(); } }}
  >
    <div
      ref={dialogRef}
      tabIndex={-1}
      class={`modal-card ${className}`.trim()}
      role={open ? 'dialog' : undefined}
      aria-modal={open ? 'true' : undefined}
      aria-label={open ? label : undefined}
    >
      {open ? children : snapshot.current}
    </div>
  </div>;
}

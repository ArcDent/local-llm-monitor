import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { schedule } from '../motion/core';

const CLOSE_MS = 150;
/** 第一个弹窗打开前的焦点，最后一个关掉后还回去。 */
let returnFocus: Element | null = null;

/** 关掉弹窗后焦点另有去处时先调用，不再还给原来的按钮。 */
export const keepFocusAway = () => { returnFocus = null; };

/** 打开着、看得见的弹窗。几个叠着时，页面里排在最后的显示在最上面，只有它响应焦点和按键。 */
const openDialogs = () => [...document.querySelectorAll<HTMLElement>('.modal-card[aria-modal]')].filter(el => !el.closest('[hidden]'));
// Each confirmation puts cancel or abandon first. Never trigger a primary or destructive action on Escape.
const cancelOf = (dialog: HTMLElement) => dialog.querySelector<HTMLButtonElement>('.modal-actions > button:first-child:not(.primary, .danger, .danger-ghost, :disabled)');
const focusable = (dialog: HTMLElement) => [...dialog.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href], [tabindex]')]
  .filter(el => el.tabIndex >= 0 && !el.matches(':disabled, input[type="hidden"]') && !el.closest('[hidden], [inert]'));
const focusInside = (dialog: HTMLElement) => ((dialog.dataset.locked !== undefined && dialog.querySelector<HTMLElement>('h2[tabindex]')) || (cancelOf(dialog) ?? focusable(dialog)[0] ?? dialog)).focus();
const giveBack = (el: Element | null) => { if (el instanceof HTMLElement && el.isConnected && !el.matches(':disabled')) el.focus(); };

interface Props {
  open: boolean;
  label: string;
  className?: string;
  /** 里面有只显示一次的内容：不响应 Esc，焦点先给标题，关掉的第一帧就清空，不留旧内容。 */
  locked?: boolean;
  children: ComponentChildren;
}

export function ModalFrame({ open, label, className = '', locked = false, children }: Props) {
  const [rendered, setRendered] = useState(open);
  const snapshot = useRef<ComponentChildren>(children);
  const backdropRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  if (open) snapshot.current = locked ? null : children;
  // 渲染时页面上还是打开的样子，这时记下来，退场从眼前接着走。
  const was = useRef(open), from = useRef<Record<string, string>>({});
  if (was.current && !open && dialogRef.current && backdropRef.current) {
    const card = getComputedStyle(dialogRef.current), back = getComputedStyle(backdropRef.current);
    from.current = { '--card-o': card.opacity, '--card-t': card.transform, '--back-o': back.opacity, ...(locked ? { height: `${dialogRef.current.offsetHeight}px` } : {}) };
  }
  was.current = open;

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
        if (!locked) cancelOf(dialog)?.click();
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
    if (
      typeof document !== 'undefined' &&
      backdropRef.current?.contains(document.activeElement) &&
      document.activeElement instanceof HTMLElement
    ) {
      document.activeElement.blur();
    }
    const timer = schedule(CLOSE_MS, () => setRendered(false));
    return () => timer.cancel();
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
    style={open ? undefined : { '--back-o': from.current['--back-o'] }}
    onClickCapture={e => { if (!open) { e.preventDefault(); e.stopPropagation(); } }}
  >
    <div
      ref={dialogRef}
      tabIndex={-1}
      class={`modal-card ${className}`.trim()}
      style={open ? undefined : from.current}
      data-locked={locked ? '' : undefined}
      role={open ? 'dialog' : undefined}
      aria-modal={open ? 'true' : undefined}
      aria-label={open ? label : undefined}
    >
      {open ? children : snapshot.current}
    </div>
  </div>;
}

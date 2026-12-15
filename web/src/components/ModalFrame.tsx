import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { canAnimateInBrowser } from './motion';

const CLOSE_MS = 160;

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
    const previousFocus = document.activeElement;
    // Each confirmation puts cancel or abandon first. Never trigger a primary or destructive action on Escape.
    const cancel = () => dialog.querySelector<HTMLButtonElement>('.modal-actions > button:first-child:not(.primary, .danger, :disabled)');
    const focusable = () => [...dialog.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href], [tabindex]')]
      .filter(el => el.tabIndex >= 0 && !el.matches(':disabled, input[type="hidden"]') && !el.closest('[hidden], [inert]'));
    const focusInside = () => (cancel() ?? focusable()[0] ?? dialog).focus();
    const guardFocus = (e: FocusEvent) => {
      if (!dialog.contains(e.target as Node)) focusInside();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cancel()?.click();
      } else if (e.key === 'Tab') {
        e.preventDefault();
        const items = focusable();
        const index = items.findIndex(el => el === document.activeElement);
        const next = e.shiftKey ? items[index - 1] ?? items.at(-1) : items[index + 1] ?? items[0];
        (next ?? dialog).focus();
      }
    };
    focusInside();
    document.addEventListener('focusin', guardFocus);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('focusin', guardFocus);
      document.removeEventListener('keydown', onKeyDown, true);
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected && !previousFocus.matches(':disabled')) {
        previousFocus.focus();
      }
    };
  }, [open]);

  useLayoutEffect(() => {
    if (open) {
      setRendered(true);
      return;
    }
    if (!rendered) return;
    if (!canAnimateInBrowser(backdropRef.current)) {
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
      class={`modal ${className}`.trim()}
      role={open ? 'dialog' : undefined}
      aria-modal={open ? 'true' : undefined}
      aria-label={open ? label : undefined}
    >
      {open ? children : snapshot.current}
    </div>
  </div>;
}

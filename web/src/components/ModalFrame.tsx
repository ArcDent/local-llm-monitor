import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { canAnimateInBrowser } from './motion';

const CLOSE_MS = 160;

interface Props {
  open: boolean;
  label: string;
  className?: string;
  children: ComponentChildren;
}

/**
 * Animated modal shell: renders backdrop blur + pop-in on open, plays a 140ms retract fade-out
 * in real browsers while removing dialog semantics immediately, and unmounts synchronously in jsdom
 * or reduced-motion environments.
 */
export function ModalFrame({ open, label, className = '', children }: Props) {
  const [rendered, setRendered] = useState(open);
  const [closing, setClosing] = useState(false);
  const snapshot = useRef<ComponentChildren>(children);
  const labelRef = useRef(label);
  const backdropRef = useRef<HTMLDivElement>(null);

  if (open) {
    snapshot.current = children;
    labelRef.current = label;
  }

  useEffect(() => {
    if (open) {
      setClosing(false);
      setRendered(true);
      return;
    }
    if (!rendered) return;
    if (!canAnimateInBrowser(backdropRef.current)) {
      setClosing(false);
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
    setClosing(true);
    const timer = window.setTimeout(() => {
      setClosing(false);
      setRendered(false);
    }, CLOSE_MS);
    return () => window.clearTimeout(timer);
  }, [open, rendered]);

  if (!open && !rendered) return null;

  const isClosing = !open && closing;
  return <div
    ref={backdropRef}
    class={`modal-backdrop${isClosing ? ' is-closing' : ''}`}
    aria-hidden={isClosing ? 'true' : undefined}
  >
    <div
      class={`modal ${className}`.trim()}
      role={isClosing ? undefined : 'dialog'}
      aria-modal={isClosing ? undefined : 'true'}
      aria-label={isClosing ? undefined : (open ? label : labelRef.current)}
    >
      {open ? children : snapshot.current}
    </div>
  </div>;
}

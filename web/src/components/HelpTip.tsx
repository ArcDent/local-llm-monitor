import type { ComponentChildren } from 'preact';
import { useRef, useState } from 'preact/hooks';
import { MenuSurface } from './Menu';

/** 点开才看的说明，可以放能复制的命令。 */
export function HelpTip({ label, children }: { label: string; children: ComponentChildren }) {
  const [open, setOpen] = useState(false), button = useRef<HTMLButtonElement>(null);
  const close = (back: boolean) => {
    setOpen(false);
    if (back) button.current?.focus({ preventScroll: true });
  };
  return <>
    <button ref={button} type="button" class="btn ghost sm" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(now => !now)}>{label}</button>
    <MenuSurface open={open} anchor={button} onClose={close} label={label} role="dialog" class="is-help">{children}</MenuSurface>
  </>;
}

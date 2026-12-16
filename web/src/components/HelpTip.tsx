import type { ComponentChildren } from 'preact';
import {
  HoverSurface,
  useHoverPopover,
  type HoverPlacement,
  type HoverSurfaceMode,
} from './HoverSurface';

export interface HelpTipProps {
  /** Accessible button label (and dialog aria-label when mode='dialog'). */
  label: string;
  /** Optional heading displayed inside the help surface. */
  title?: string;
  /** Tooltip hint text or rich interactive/copyable content. */
  children: ComponentChildren;
  /** 'tooltip' for plain read-only hints (default); 'dialog' when containing commands or interactive controls. */
  mode?: HoverSurfaceMode;
  /** Preferred 8-direction placement (default 'bottom-start'). */
  placement?: HoverPlacement;
  /** Extra CSS class name on the trigger button. */
  className?: string;
  /** Extra CSS class name on the floating surface. */
  surfaceClassName?: string;
}

export function HelpTip({
  label,
  title,
  children,
  mode = 'tooltip',
  placement = 'bottom-start',
  className = '',
  surfaceClassName = '',
}: HelpTipProps) {
  const pop = useHoverPopover({ mode });

  return <span class="help-tip">
    <button
      type="button"
      class={`help-tip-trigger${pop.open ? ' is-open' : ''}${className ? ` ${className}` : ''}`}
      aria-label={label}
      {...pop.getTriggerProps()}
    >
      <span aria-hidden="true">?</span>
    </button>
    <HoverSurface
      controller={pop}
      mode={mode}
      label={label}
      placement={placement}
      className={`help-tip-surface${surfaceClassName ? ` ${surfaceClassName}` : ''}`}
      freezeSampling={false}
    >
      {title && <strong class="help-tip-title">{title}</strong>}
      <div class="help-tip-body">{children}</div>
    </HoverSurface>
  </span>;
}

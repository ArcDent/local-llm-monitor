import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { t } from '../i18n';
import { appear } from '../motion/changes';
import { useSmoothHeight } from '../motion/hooks';

/** 一组操作按钮的固定位置。mode 变化时新的一组从侧面接上，所在行的高度跟着走。 */
export function OpSlot({ mode, class: cls = '', children }: { mode: string; class?: string; children: ComponentChildren }) {
  const box = useRef<HTMLDivElement>(null);
  const was = useRef(mode);
  useLayoutEffect(() => {
    if (was.current === mode) return;
    was.current = mode;
    appear(box.current?.firstElementChild as HTMLElement | null, mode.startsWith('confirm') ? 8 : -8, 0);
  }, [mode]);
  useSmoothHeight(box, mode);
  return <div ref={box} class={`op-slot ${cls}`.trim()}>{children}</div>;
}

interface Props {
  note: ComponentChildren;
  confirmLabel: string;
  busy?: boolean;
  danger?: boolean;
  verb?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

/** 行内两步确认。焦点先落在取消上，Escape 等同取消。 */
export function InlineConfirm({ note, confirmLabel, busy, danger, verb, onConfirm, onCancel }: Props) {
  const cancel = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { cancel.current?.focus({ preventScroll: true }); }, []);
  return <div class="inline-confirm" role="group" onKeyDown={e => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onCancel(); }
  }}>
    <span class="soft confirm-note">{note}</span>
    <span class="inline-confirm-btns">
      <button ref={cancel} type="button" class="pill-btn cancel" data-verb="cancel" disabled={busy} onClick={onCancel}>{t('cancel')}</button>
      <button type="button" class={`pill-btn ${danger ? 'danger' : 'solid'}`} data-verb={verb} disabled={busy} onClick={onConfirm}>{confirmLabel}</button>
    </span>
  </div>;
}

import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { animate, clamp, ease, EXIT, FLOW, still, tween, TURN_MS, type Handle } from '../motion/core';
import { Icon } from './Icon';

/**
 * 按真实高度展开和收起，半途反向时从当前高度接着走。
 * 收起后内容默认卸载，草稿要放在外面；keep 表示一直保留在页面里。
 * direct 表示这次展开第一帧就完整显示，警告和错误用它。
 */
export function Disclosure({ open, id, keep = false, direct = false, children }: { open: boolean; id?: string; keep?: boolean; direct?: boolean; children: ComponentChildren }) {
  const shell = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  const runs = useRef<Handle[]>([]);
  const shown = useRef<ComponentChildren>(children);
  const first = useRef(true);
  const [mounted, setMounted] = useState(open);
  if (open) shown.current = children;

  useLayoutEffect(() => {
    const box = shell.current, body = inner.current;
    if (!box || !body) return;
    if (open) setMounted(true);
    if (first.current) {
      first.current = false;
      box.hidden = !open;
      return;
    }
    const from = box.hidden ? 0 : box.getBoundingClientRect().height;
    const css = box.hidden ? null : getComputedStyle(body);
    const start = { opacity: css?.opacity ?? '0', transform: css && css.transform !== 'none' ? css.transform : `translateY(${css ? 0 : -6}px)` };
    for (const run of runs.current) run.cancel();
    runs.current = [];
    box.toggleAttribute('inert', !open);
    body.style.opacity = '';
    const done = () => {
      runs.current = [];
      box.style.height = '';
      body.style.opacity = '';
      box.hidden = !open;
      if (open) return;
      shown.current = null;
      setMounted(false);
    };
    if (still() || open && direct) { done(); return; }
    box.hidden = false;
    box.style.height = 'auto';
    const full = Math.max(1, box.scrollHeight), to = open ? full : 0;
    box.style.height = `${from}px`;
    // 走到一半再反向时按剩下的高度缩短时间，和箭头折返的时间一致。
    const ms = Math.max(90, TURN_MS * clamp(Math.abs(to - from) / full, .25, 1));
    // 展开途中内容换了高矮时，从眼前的高度接着走到新高度，仍在原定时刻停下。
    const natural = body.offsetHeight;
    let base = from, goal = to, passed = 0, last = 0, now = from;
    runs.current = [
      animate(body, [start, open ? { opacity: 1, transform: 'none' } : { opacity: 0, transform: 'translateY(-6px)' }], { duration: open ? ms : 105, easing: open ? FLOW : EXIT }),
      tween(ms, p => {
        const fresh = open ? full + body.offsetHeight - natural : 0;
        if (Math.abs(fresh - goal) > .5) { base = now; goal = fresh; passed = ease.flow(last); }
        last = p;
        now = base + (goal - base) * (ease.flow(p) - passed) / (1 - passed || 1);
        box.style.height = `${now.toFixed(2)}px`;
        if (!open && p * ms > 100) body.style.opacity = '0';
      }, done, ease.linear),
    ];
  }, [open]);
  useLayoutEffect(() => () => { for (const run of runs.current) run.cancel(); }, []);

  return <div ref={shell} class="reveal-shell" id={id}>
    <div ref={inner} class="reveal-inner">{(open || mounted || keep) && (open || keep ? children : shown.current)}</div>
  </div>;
}

interface FoldProps {
  title: ComponentChildren;
  summary?: ComponentChildren;
  open: boolean;
  onToggle: (open: boolean) => void;
  id: string;
  /** 收起后内容仍留在页面里，提交前的校验要用到时打开。 */
  keep?: boolean;
  mono?: boolean;
  children: ComponentChildren;
}

/** 一行摘要：收起时右侧写当前值，点开就地修改。展开后摘要淡出，同一个值不出现两次。 */
export function Fold({ title, summary, open, onToggle, id, keep, mono, children }: FoldProps) {
  return <div class="fold-item">
    <button type="button" class="fold-btn" aria-expanded={open} aria-controls={id} onClick={() => onToggle(!open)}>
      <span class="fold-left"><Icon name="chevRight" size={14} class="fold-chev" />{title}</span>
      <span class={`fold-summary${mono ? ' mono' : ''}`} aria-hidden={open ? 'true' : undefined}>{summary}</span>
    </button>
    <Disclosure open={open} id={id} keep={keep}>{children}</Disclosure>
  </div>;
}

/** 带箭头的文字按钮，点开下面的一段内容。 */
export function RevealButton({ open, onToggle, id, children }: { open: boolean; onToggle: (open: boolean) => void; id: string; children: ComponentChildren }) {
  return <button type="button" class="btn ghost sm" aria-expanded={open} aria-controls={id} onClick={() => onToggle(!open)}>
    <Icon name="chevRight" size={13} class="fold-chev" />{children}
  </button>;
}

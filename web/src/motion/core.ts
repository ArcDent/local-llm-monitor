/*
 * 动画的统一入口。所有动画都登记在这里，系统切到减少动态效果时一起落到终态。
 * 单测环境没有 Element.animate，按「不动画」处理，状态立即到位。
 */

/** 一次点击带动的变化都用 TURN_MS，切页用 PAGE_MS，同一次操作里的各部分因此同时停下。 */
export const TURN_MS = 260;
export const PAGE_MS = 380;

export const FLOW = 'cubic-bezier(.32,.16,.24,1)';
export const TOUCH = 'cubic-bezier(.22,1,.36,1)';
export const EXIT = 'cubic-bezier(.4,0,1,1)';

export interface Handle {
  /** 停在原处，不触发完成回调。 */
  cancel(): void;
  /** 直接到终态。 */
  finish(): void;
}

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

const active = new Set<Handle>();
const IDLE: Handle = { cancel() {}, finish() {} };
const quiet = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  ? window.matchMedia('(prefers-reduced-motion: reduce)')
  : null;

export function still(): boolean {
  return typeof Element === 'undefined' || typeof Element.prototype.animate !== 'function' || Boolean(quiet?.matches);
}

quiet?.addEventListener?.('change', () => {
  if (!quiet.matches) return;
  for (const handle of [...active]) handle.finish();
});

export function cubicBezier(x1: number, y1: number, x2: number, y2: number) {
  const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
  const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
  const at = (t: number) => ((ax * t + bx) * t + cx) * t;
  return (x: number) => {
    if (x <= 0 || x >= 1) return clamp(x, 0, 1);
    let lo = 0, hi = 1, t = x;
    for (let i = 0; i < 24 && Math.abs(at(t) - x) > 1e-6; i++) {
      if (at(t) < x) lo = t; else hi = t;
      t = (lo + hi) / 2;
    }
    return ((ay * t + by) * t + cy) * t;
  };
}

export const ease = {
  flow: cubicBezier(.32, .16, .24, 1),
  exit: cubicBezier(.4, 0, 1, 1),
  linear: (t: number) => t,
};

function track(stop: () => void, end: () => void): Handle {
  let open = true;
  const close = (then: () => void) => () => {
    if (!open) return;
    open = false;
    active.delete(handle);
    stop();
    then();
  };
  const handle: Handle = { cancel: close(() => {}), finish: close(end) };
  active.add(handle);
  return handle;
}

export function tween(ms: number, step: (p: number) => void, done?: () => void, curve = ease.flow): Handle {
  if (ms <= 0 || still()) { step(1); done?.(); return IDLE; }
  const t0 = performance.now();
  let frame = 0;
  const handle = track(() => cancelAnimationFrame(frame), () => { step(1); done?.(); });
  frame = requestAnimationFrame(function run(now) {
    const p = clamp((now - t0) / ms, 0, 1);
    if (p >= 1) { handle.finish(); return; }
    frame = requestAnimationFrame(run);
    step(curve(p));
  });
  return handle;
}

export function animate(el: Element | null | undefined, frames: Keyframe[], options: KeyframeAnimationOptions): Handle {
  if (!el || still()) return IDLE;
  const anim = el.animate(frames, options);
  const handle = track(() => anim.cancel(), () => {});
  const drop = () => active.delete(handle);
  // 带 fill: 'forwards' 的动画停在末帧，由调用方撤掉。
  anim.finished.then(drop, drop);
  return handle;
}

export function schedule(ms: number, done: () => void): Handle {
  if (ms <= 0 || still()) { done(); return IDLE; }
  let timer = 0;
  const handle = track(() => window.clearTimeout(timer), done);
  timer = window.setTimeout(() => handle.finish(), ms);
  return handle;
}

import type { RefObject } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { appear, isResizing, resizeFrom, slideFrom } from './changes';
import { animate, EXIT, FLOW, schedule, still, TURN_MS, type Handle } from './core';

/** token 变化让内容高度改变时，容器从原来的高度走到新高度。skip 表示这次直接到位。 */
export function useSmoothHeight(box: RefObject<HTMLElement>, token: unknown, skip = false) {
  const last = useRef<{ token: unknown; height: number } | null>(null);
  useLayoutEffect(() => {
    const el = box.current, was = last.current;
    if (!el) { last.current = null; return; }
    if (was && was.token === token && isResizing(el)) return;
    if (was && was.token !== token && !skip) resizeFrom(el, was.height);
    last.current = { token, height: isResizing(el) ? was!.height : el.getBoundingClientRect().height };
  });
}

/** 列表里带 data-key 的行在 token 变化后换了位置时，从原位滑过去。位置相对列表记，滚动过页面也不会多走。 */
export function useSlide(box: RefObject<HTMLElement>, token: string, lead?: string | null, skip = false) {
  const last = useRef<{ token: string; at: Map<string, DOMRect> } | null>(null);
  useLayoutEffect(() => {
    if (!box.current || still()) return;
    const items = [...box.current.querySelectorAll<HTMLElement>('[data-key]')].map((el): [string, HTMLElement] => [el.dataset.key!, el]);
    const base = box.current.getBoundingClientRect();
    const shift = (r: DOMRect, way: number) => new DOMRect(r.x + base.x * way, r.y + base.y * way, r.width, r.height);
    if (last.current && last.current.token !== token && !skip) {
      slideFrom(new Map([...last.current.at].map(([key, r]) => [key, shift(r, 1)])), items, lead);
    }
    last.current = { token, at: new Map(items.map(([key, el]) => [key, shift(el.getBoundingClientRect(), -1)])) };
  });
}

interface Seen { height: number; ghost: HTMLElement; old: number; now: number }
const opacityOf = (el: Element | null | undefined) => (el?.isConnected ? Number(getComputedStyle(el).opacity) : 0);

/**
 * 同一块地方换成另一份内容：旧内容先淡完，新内容随后显出，高度从眼前走到新高度。
 * 半途换回刚才那份时，高度和透明度都从眼前的值接着走。box 里只放一个元素，样式加 swap-box。skip 表示这次直接到位。
 */
export function useSwap(box: RefObject<HTMLElement>, token: string, skip = false) {
  const last = useRef(token), seen = useRef<Seen | null>(null);
  const live = useRef<{ from: string; ghost: HTMLElement; runs: Handle[] } | null>(null);
  // 渲染时页面上还是旧内容，这时留一份影子。
  if (last.current !== token && !skip && !seen.current && box.current && !still()) {
    const inner = box.current.firstElementChild!, ghost = document.createElement('div'), copy = inner.cloneNode(true) as HTMLElement;
    const picked = inner.querySelectorAll('select');
    copy.querySelectorAll('select').forEach((select, i) => { select.value = picked[i].value; });
    for (const node of [copy, ...copy.querySelectorAll('[id]')]) node.removeAttribute('id');
    for (const node of copy.querySelectorAll('.modal-backdrop')) node.remove();
    ghost.className = 'swap-ghost';
    ghost.setAttribute('aria-hidden', 'true');
    ghost.inert = true;
    ghost.append(copy);
    seen.current = { height: box.current.getBoundingClientRect().height, ghost, old: opacityOf(live.current?.ghost), now: opacityOf(inner) };
  }
  const stop = () => {
    for (const run of live.current?.runs ?? []) run.cancel();
    live.current?.ghost.remove();
    live.current = null;
  };
  useLayoutEffect(() => {
    const from = last.current, was = seen.current, el = box.current;
    if (from === token) return;
    last.current = token;
    seen.current = null;
    const back = live.current?.from === token && (was?.old ?? 0) > .02;
    stop();
    if (!was || !el || was.height <= 0) return;
    resizeFrom(el, was.height);
    if (!back) el.append(was.ghost);
    live.current = { from, ghost: was.ghost, runs: [
      animate(was.ghost, [{ opacity: was.now }, { opacity: 0 }], { duration: TURN_MS * .4, easing: 'linear', fill: 'forwards' }),
      animate(el.firstElementChild, back ? [{ opacity: was.old }, { opacity: 1 }] : [{ opacity: 0 }, { opacity: 0, offset: .4 }, { opacity: 1 }], { duration: TURN_MS, easing: 'linear' }),
      schedule(TURN_MS, stop),
    ] };
  }, [token]);
  useLayoutEffect(() => stop, []);
}

/** 换值后轻轻落下一次。第一次出现不动，skip 表示这次直接到位。 */
export function useAppear(box: RefObject<HTMLElement>, token: unknown, dx = 0, dy = -5, skip = false) {
  const last = useRef(token);
  useLayoutEffect(() => {
    if (last.current === token) return;
    last.current = token;
    if (!skip) appear(box.current, dx, dy);
  });
}

/** 从屏幕边缘升起和收回，半途反向时从当前位置接着走。返回是否还要留在页面里。 */
export function usePresence(box: RefObject<HTMLElement>, open: boolean, { y = 18, inMs = TURN_MS, outMs = 160 } = {}) {
  const [mounted, setMounted] = useState(open);
  const runs = useRef<Handle[]>([]);
  const was = useRef(open);
  const present = open || mounted;
  useLayoutEffect(() => {
    if (open) setMounted(true);
    const el = box.current;
    if (!el) return;
    el.inert = !open;
    if (was.current === open) return;
    was.current = open;
    if (still()) { if (!open) setMounted(false); return; }
    const now = runs.current.length ? getComputedStyle(el) : null;
    const from: Keyframe = now ? { opacity: now.opacity, transform: now.transform === 'none' ? 'translateY(0)' : now.transform }
      : open ? { opacity: 0, transform: `translateY(${y}px)` } : { opacity: 1, transform: 'translateY(0)' };
    const to: Keyframe = open ? { opacity: 1, transform: 'translateY(0)' } : { opacity: 0, transform: `translateY(${y}px)` };
    for (const run of runs.current) run.cancel();
    const ms = open ? inMs : outMs;
    const anim = animate(el, [from, to], { duration: ms, easing: open ? FLOW : EXIT, fill: 'forwards' });
    runs.current = [anim, schedule(ms, () => {
      runs.current = [];
      if (open) anim.cancel(); else setMounted(false);
    })];
  }, [open, present]);
  useLayoutEffect(() => () => { for (const run of runs.current) run.cancel(); }, []);
  return present;
}

/** 窗口是不是放不下左右两栏。 */
export function useNarrow() {
  const query = '(max-width: 1179px)';
  const [narrow, setNarrow] = useState(() => Boolean(window.matchMedia?.(query)?.matches));
  useEffect(() => {
    const media = window.matchMedia?.(query);
    const sync = () => setNarrow(media.matches);
    media?.addEventListener?.('change', sync);
    return () => media?.removeEventListener?.('change', sync);
  }, []);
  return narrow;
}

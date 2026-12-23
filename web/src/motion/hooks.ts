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

import type { RefObject } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { animate, ease, still, tween, TURN_MS, type Handle } from './core';

interface Span { from: number; to: number; cross: number }

/** 一组控件共用一条选中标记，点到哪一项就走到哪一项。中断时从当前位置接着走，两端都不倒退。 */
export function createGlider(box: HTMLElement, bar: HTMLElement, axis: 'x' | 'y', ms: number) {
  let now: Span | null = null;
  let run: Handle | null = null;
  let target: HTMLElement | null = null;
  // 横排换成竖排时，上一次写的宽高不能留下。
  Object.assign(bar.style, { width: '', height: '', top: '', bottom: '' });

  function measure(el: HTMLElement): Span & { line: number | null } {
    const outer = box.getBoundingClientRect(), r = el.getBoundingClientRect();
    if (axis === 'y') return { from: r.top - outer.top + box.scrollTop, to: r.bottom - outer.top + box.scrollTop, cross: r.left - outer.left, line: null };
    const from = r.left - outer.left + box.scrollLeft, bottom = r.bottom - outer.top + box.scrollTop;
    // 折成多行时标记落在目标那一行的底边。
    return { from, to: from + r.width, cross: r.top - outer.top, line: outer.height - bottom > 12 ? Math.round(bottom - 2) : null };
  }
  function draw(from: number, to: number, cross: number) {
    now = { from, to, cross };
    bar.style.transform = axis === 'x' ? `translateX(${from.toFixed(2)}px)` : `translateY(${from.toFixed(2)}px)`;
    bar.style[axis === 'x' ? 'width' : 'height'] = `${Math.max(0, to - from).toFixed(2)}px`;
  }
  function stop() { run?.cancel(); run = null; }
  function hide() { stop(); bar.style.opacity = '0'; now = target = null; }
  function moveTo(el: HTMLElement | null, immediate = false) {
    if (!el?.isConnected) { hide(); return; }
    target = el;
    const next = measure(el);
    if (next.to <= next.from) { bar.style.opacity = '0'; return; }
    bar.style.opacity = '1';
    if (!run && now && Math.abs(next.from - now.from) + Math.abs(next.to - now.to) + Math.abs(next.cross - now.cross) < .5) return;
    const prev = now;
    stop();
    if (axis === 'x') {
      bar.style.top = next.line === null ? '' : `${next.line}px`;
      bar.style.bottom = next.line === null ? '' : 'auto';
    }
    const wrapped = prev !== null && Math.abs(next.cross - prev.cross) > 8;
    if (!prev || immediate || wrapped || still()) {
      draw(next.from, next.to, next.cross);
      if (wrapped) animate(bar, [{ opacity: 0 }, { opacity: 1 }], { duration: 120 });
      return;
    }
    const a = next.from - prev.from, b = next.to - prev.to;
    // 途中两端各向外伸一点，伸出的量不超过位移的一半，所以不会倒退。
    const stretch = a * b > 0 && Math.abs(a + b) >= 48 ? Math.min(8, .12 * (next.to - next.from), Math.abs(a) / 2, Math.abs(b) / 2) : 0;
    run = tween(ms, p => {
      const q = ease.flow(p), out = 2 * stretch * q * (1 - q);
      draw(prev.from + a * q - out, prev.to + b * q + out, next.cross);
    }, () => { run = null; }, ease.linear);
  }
  const sync = () => { if (target?.isConnected && !run) moveTo(target, true); };
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(sync);
  observer?.observe(box);
  return { moveTo, hide, destroy() { stop(); observer?.disconnect(); } };
}
export type Glider = ReturnType<typeof createGlider>;

/** selected 变化时把标记移到 selector 命中的那一项，没有命中就隐藏。 */
export function useGlider(
  box: RefObject<HTMLElement>, bar: RefObject<HTMLElement>, selector: string, selected: unknown,
  { axis = 'x', ms = TURN_MS, onMove }: { axis?: 'x' | 'y'; ms?: number; onMove?: boolean } = {},
) {
  const glider = useRef<Glider | null>(null);
  useLayoutEffect(() => {
    if (!box.current || !bar.current) return;
    glider.current = createGlider(box.current, bar.current, axis, ms);
    glider.current.moveTo(box.current.querySelector<HTMLElement>(selector), true);
    return () => { glider.current?.destroy(); glider.current = null; };
  }, [axis, ms, selector]);
  useLayoutEffect(() => {
    if (onMove !== false) glider.current?.moveTo(box.current?.querySelector<HTMLElement>(selector) ?? null);
  }, [selected]);
  return glider;
}

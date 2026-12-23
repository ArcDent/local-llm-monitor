import { animate, clamp, ease, EXIT, FLOW, schedule, still, tween, TURN_MS, type Handle } from './core';

/* 局部内容的接续：先读当前可见位置，再改内容，从原处走到新位置。不缩放文字，不推迟数据更新。 */

const moving = new Map<HTMLElement, Handle>();
const accents = new WeakMap<Element, Handle>();

/** 从 from 高度走到内容现在的高度。上一次还没走完时从眼前的高度接着走。 */
export function resizeFrom(box: HTMLElement, from: number, ms = TURN_MS): void {
  const prior = moving.get(box);
  if (prior) from = box.getBoundingClientRect().height;
  prior?.cancel();
  const rect = box.getBoundingClientRect();
  if (still() || Math.abs(rect.height - from) < .5 || rect.top >= innerHeight) return;
  const { style } = box, { height, overflow, overflowAnchor } = style;
  // 测量时避免页面变短后视口立刻被夹到新的页底。
  const y = window.scrollY;
  style.overflow = 'clip';
  style.overflowAnchor = 'none';
  style.height = `${from}px`;
  if (y - window.scrollY > 1) window.scrollTo(0, y);
  const restore = () => {
    moving.delete(box);
    Object.assign(style, { height, overflow, overflowAnchor });
  };
  const handle = tween(ms, p => { style.height = `${from + (rect.height - from) * p}px`; }, restore);
  moving.set(box, { cancel() { handle.cancel(); restore(); }, finish() { handle.finish(); } });
}
export const isResizing = (box: HTMLElement) => moving.has(box);

export function appear(el: HTMLElement | null | undefined, dx = 0, dy = 5, ms = TURN_MS): void {
  if (!el?.isConnected || still() || el.hidden) return;
  const prior = accents.get(el);
  const now = getComputedStyle(el);
  const start: Keyframe = prior && now.transform !== 'none'
    ? { opacity: now.opacity, transform: now.transform }
    : { opacity: .3, transform: `translate(${dx}px,${dy}px)` };
  prior?.cancel();
  accents.set(el, animate(el, [start, { opacity: 1, transform: 'none' }], { duration: ms, easing: FLOW }));
}

/** 新内容要占用别人刚让出的位置：先等旧内容让开，再显出来，停下的时刻不变。 */
export function arrive(el: HTMLElement | null | undefined, dx = 0, dy = -10, wait = .4): void {
  if (!el?.isConnected || still()) return;
  appear(el, dx, dy);
  animate(el, [{ opacity: 0 }, { opacity: 0, offset: wait }, { opacity: 1 }], { duration: TURN_MS });
}

/** 列表换位：before 是换之前每一项的位置，从原位平移过去。lead 是主动移动的那一项，途中盖在别的行上面。 */
export function slideFrom(before: Map<string, DOMRect>, items: Iterable<[string, HTMLElement]>, lead?: string | null): void {
  if (still()) return;
  for (const [key, el] of items) {
    accents.get(el)?.cancel();
    const a = before.get(key), b = el.getBoundingClientRect();
    if (!a?.width || !b.width) continue;
    const dx = a.left - b.left, dy = a.top - b.top;
    if (Math.abs(dx) + Math.abs(dy) < .5) continue;
    accents.set(el, animate(el, [{ transform: `translate(${dx}px,${dy}px)` }, { transform: 'none' }], { duration: TURN_MS, easing: FLOW }));
    if (key !== lead) continue;
    el.classList.add('is-flip-lead');
    schedule(TURN_MS, () => el.classList.remove('is-flip-lead'));
  }
}

/** 要删掉的内容先在原位留一份不能操作的影子，淡完再撤，其余内容同时补位。dy 让影子朝去向挪一小段。 */
export function fade(el: HTMLElement | null | undefined, dy = 0): void {
  if (!el?.isConnected || still()) return;
  const r = el.getBoundingClientRect();
  if (!r.width || r.bottom < 0 || r.top > innerHeight) return;
  const ghost = el.cloneNode(true) as HTMLElement, now = getComputedStyle(el);
  for (const node of [ghost, ...ghost.querySelectorAll('[id]')]) node.removeAttribute('id');
  ghost.inert = true;
  ghost.setAttribute('aria-hidden', 'true');
  ghost.dataset.fading = '';
  Object.assign(ghost.style, {
    position: 'fixed', left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`,
    margin: '0', zIndex: '5', pointerEvents: 'none', font: now.font, color: now.color, display: now.display, gridTemplateColumns: now.gridTemplateColumns,
  });
  document.body.append(ghost);
  animate(ghost, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: `translateY(${dy}px)` }], { duration: TURN_MS * .4, easing: EXIT, fill: 'forwards' });
  schedule(TURN_MS * .4, () => ghost.remove());
}

/** 立即收掉 box 里还在走的高度、位移和淡入。新内容第一帧就要看清时用。 */
export function settle(box: HTMLElement | null): void {
  if (!box || still()) return;
  for (const [el, handle] of [...moving]) if (box.contains(el)) handle.cancel();
  for (const anim of box.getAnimations({ subtree: true })) anim.finish();
}

/** 立即撤掉所有正在淡出的影子，免得挡住要马上看清的内容。 */
export function dropFading(): void {
  for (const ghost of document.querySelectorAll('[data-fading]')) ghost.remove();
}

export function clearChanges(): void {
  for (const handle of [...moving.values()]) handle.cancel();
}

if (typeof window !== 'undefined') {
  window.addEventListener('resize', clearChanges);
  window.addEventListener('pagehide', clearChanges);
  // Tab 移入新内容时先解除裁剪，避免焦点环被挡住。
  document.addEventListener('focusin', e => {
    const target = e.target as HTMLElement;
    for (const [box, handle] of moving) {
      if (!box.contains(target) || target.getBoundingClientRect().bottom <= box.getBoundingClientRect().bottom) continue;
      requestAnimationFrame(() => {
        if (document.activeElement === target && moving.get(box) === handle) handle.cancel();
      });
    }
  });
}

interface Place { o: number; d: number; hold: number }
export interface TurnOptions {
  /** 标记移动的方向，0 表示直接切换。 */
  dir?: number;
  /** 横向的标签为 true。 */
  row?: boolean;
  /** 启动标记，和内容从同一刻起算。 */
  lead?: () => void;
  /** 可以在这里滚动页面，旧内容会停在原来的屏幕位置。 */
  relayout?: () => void;
  /** 跟着同一进度走。 */
  follow?: (q: number) => void;
}

/** 目录和内容一起切换：旧内容跟着标记离开，新内容从同一方向进来，和标记同一帧到位。 */
export function createPager(panes: Map<string, HTMLElement>) {
  const live = new Map<HTMLElement, Place>();
  let run: Handle | null = null;
  let goal: HTMLElement | undefined;
  const all = () => [...panes.values()];

  function paint(pane: HTMLElement, row: boolean, at: Place) {
    live.set(pane, at);
    pane.style.opacity = at.o.toFixed(3);
    pane.style.transform = `translate(${(row ? at.d : 0).toFixed(2)}px,${((row ? 0 : at.d) + at.hold).toFixed(2)}px)`;
  }
  function settle() {
    for (const pane of all()) {
      pane.hidden = pane !== goal;
      pane.inert = false;
      pane.classList.remove('is-leaving');
      pane.style.opacity = pane.style.transform = '';
    }
    live.clear();
    run = null;
  }
  function show(id: string, { dir = 0, row = false, lead, relayout, follow }: TurnOptions = {}) {
    const next = panes.get(id);
    if (!next) return;
    const was = new Map(all().filter(pane => !pane.hidden).map(pane => [pane, live.get(pane) ?? { o: 1, d: 0, hold: 0 }]));
    if (next === goal && dir && (run || was.has(next))) return;
    run?.cancel();
    goal = next;
    if (!dir || still()) { settle(); relayout?.(); follow?.(1); lead?.(); return; }
    const tops = new Map([...was.keys()].map(pane => [pane, pane.getBoundingClientRect().top]));
    for (const pane of all()) {
      const leaving = pane !== next && was.has(pane);
      pane.hidden = pane !== next && !leaving;
      pane.inert = leaving;
      pane.classList.toggle('is-leaving', leaving);
    }
    relayout?.();
    for (const [pane, at] of was) at.hold += tops.get(pane)! - pane.getBoundingClientRect().top;
    // 先退字再进字，两组文字不叠在一起。横向位移不超过窄屏的页边距，免得撑出横向滚动。
    const shift = dir * (row ? 16 : 24), start = was.get(next) ?? { o: 0, d: -shift, hold: 0 }, gate = start.o ? 0 : .3;
    const frame = (p: number) => {
      const q = ease.flow(p);
      for (const [pane, at] of was) if (pane !== next) paint(pane, row, { o: at.o * (1 - clamp(p / .36, 0, 1)), d: at.d + shift * q, hold: at.hold });
      paint(next, row, { o: start.o + (1 - start.o) * clamp((p - gate) / (.85 - gate), 0, 1), d: start.d * (1 - q), hold: start.hold * (1 - q) });
      follow?.(q);
    };
    frame(0);
    lead?.();
    run = tween(TURN_MS, frame, settle, ease.linear);
  }
  return { show, destroy() { run?.cancel(); } };
}

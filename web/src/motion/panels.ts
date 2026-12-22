import { animate, clamp, cubicBezier, ease, FLOW, PAGE_MS, still, tween, type Handle } from './core';

/*
 * 切页。每页有自己的揭开方式，形状来自那一页的内容，这是特意做的区分，不要合并成一种。
 * 时长和曲线都跟顶栏标记一样：边扫到哪里，哪里的内容才动，最后同一刻停下。
 */

export type RouteID = 'dashboard' | 'launch' | 'takeover' | 'frameworks' | 'settings' | 'detail';
type Way = 'left' | 'right' | 'up' | 'down';
interface Cell { x: number; y: number; w: number; h: number; to: Way; at: number }
interface Ghost { el: HTMLElement; back: HTMLElement; ink: HTMLElement; top: number; q: number; cells?: Cell[]; edges: HTMLElement[]; drift: [number, number] }

const END = PAGE_MS + 60, LEAD = 26, SOFT = 18, STAGGER = .42;
const timeAt = cubicBezier(.16, .32, 1, .24); // ease.flow 的反函数
const active: Handle[] = [];
let ghost: Ghost | null = null;
let run: Handle | null = null;
let watch: MutationObserver | null = null;
let watchTimer = 0;

function drop() {
  run?.cancel();
  run = null;
  ghost?.el.remove();
  ghost = null;
}
function rest() {
  watch?.disconnect();
  watch = null;
  window.clearTimeout(watchTimer);
  for (const handle of active.splice(0)) handle.cancel();
}
export function clearPanels() {
  drop();
  rest();
}

/* 一页拆成几格，每格有一条边朝 to 的方向扫过。at 是起步先后，0 最早，1 最晚。 */
export function cells(route: RouteID, dir: number, W: number, H: number, axis: number): Cell[] {
  const along: Way = dir > 0 ? 'right' : 'left';
  switch (route) {
    case 'launch': // 从中线向两边分开
      return [{ x: 0, y: 0, w: W / 2, h: H, to: 'left', at: 0 }, { x: W / 2, y: 0, w: W / 2, h: H, to: 'right', at: 0 }];
    case 'takeover': { // 五列依次落下，对应切换的五个阶段
      const n = W < 640 ? 3 : 5;
      return Array.from({ length: n }, (_, i) => ({ x: W * i / n, y: 0, w: W / n, h: H, to: 'down', at: (dir > 0 ? i : n - 1 - i) / (n - 1) }));
    }
    case 'frameworks': // 四条横带从下往上依次掠过，对应四个框架
      return Array.from({ length: 4 }, (_, i) => ({ x: 0, y: H * i / 4, w: W, h: H / 4, to: along, at: (3 - i) / 3 }));
    case 'detail': // 从吞吐带那条线向上下张开
      return [{ x: 0, y: 0, w: W, h: axis, to: 'up', at: 0 }, { x: 0, y: axis, w: W, h: H - axis, to: 'down', at: 0 }];
    default: // 一条边横扫过去
      return [{ x: 0, y: 0, w: W, h: H, to: along, at: 0 }];
  }
}
const flat = (cell: Cell) => cell.to === 'left' || cell.to === 'right';
const reachOf = (cell: Cell) => flat(cell) ? cell.w : cell.h;
// 有先后的几格挤在同一段时间里走完，最后一格和标记同时到。
const local = (cell: Cell, q: number, list: Cell[]) => list.length > 2 ? clamp((q - cell.at * STAGGER) / (1 - STAGGER), 0, 1) : q;

function mask(list: Cell[], q: number, lead: number) {
  const angle = { right: 90, left: 270, down: 180, up: 0 };
  return list.map(cell => {
    const u = local(cell, q, list);
    const edge = -SOFT + (reachOf(cell) + SOFT) * u + (q > 0 ? lead * Math.min(1, u * 6) : 0);
    return `linear-gradient(${angle[cell.to]}deg, transparent ${edge.toFixed(1)}px, #000 ${(edge + SOFT).toFixed(1)}px) ${cell.x.toFixed(2)}px ${cell.y.toFixed(2)}px / ${(cell.w + .6).toFixed(2)}px ${(cell.h + .6).toFixed(2)}px no-repeat`;
  }).join(', ');
}

function make(className: string, ...children: HTMLElement[]) {
  const el = document.createElement('div');
  el.className = className;
  el.append(...children);
  return el;
}

/** 旧画面按离开时的位置留一份影子。滚到中段再切页时，不会闪回旧页第一屏。 */
export function leavePage(content: HTMLElement | null, top: number) {
  rest();
  if (still() || !content) return;
  // 连点时影子还在，接着把它扫完，不把刚露出的半张新页重新盖上。
  if (ghost) return;
  const r = content.getBoundingClientRect(), copy = content.cloneNode(true) as HTMLElement;
  const drawn = content.querySelectorAll('canvas');
  copy.querySelectorAll('canvas').forEach((canvas, i) => { if (drawn[i].width) canvas.getContext('2d')?.drawImage(drawn[i], 0, 0); });
  copy.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
  copy.querySelectorAll('.mobile-sticky-bar, .save-bar, .feedback-slot, .hover-surface, .pop-surface, .modal-backdrop').forEach(el => el.remove());
  Object.assign(copy.style, { position: 'absolute', left: `${r.left}px`, width: `${r.width}px`, top: `${r.top - top}px` });
  // 影子的祖先不滚动，粘住的内容要按当时的位置放好。
  const stuck = content.querySelectorAll<HTMLElement>('.settings-nav, .estimate-rail');
  copy.querySelectorAll<HTMLElement>('.settings-nav, .estimate-rail').forEach((el, i) => {
    const live = stuck[i], frame = live.parentElement!.getBoundingClientRect();
    Object.assign(el.style, { position: 'relative', top: `${live.getBoundingClientRect().top - frame.top}px` });
  });
  // 背景和旧文字分开遮。文字先退一步，新旧两组文字不会叠印。
  const ink = make('outgoing-ink', copy), back = make('route-ghost', ink), el = make('route-exit', back);
  back.inert = true;
  back.setAttribute('aria-hidden', 'true');
  el.style.top = `${top}px`;
  document.body.append(el);
  stuck.forEach((live, i) => { const el = copy.querySelectorAll('.settings-nav, .estimate-rail')[i]; if (el) el.scrollLeft = live.scrollLeft; });
  ghost = { el, back, ink, top, q: 0, edges: [], drift: [0, 0] };
}

const PARTS: Record<RouteID, string> = {
  dashboard: '.insts .inst:not(.bad), .mains, .smalls, .stream canvas',
  launch: '.pick-head, #launch-model-select, .fw-card, .tier-cols, .tier-row, .launch-main .fold-item, .estimate-rail',
  takeover: '.job-surface, .list-group > .pick-head, .list-group .line-row, .proposal-box, .takeover > .fold-list',
  frameworks: '.acquire-box, .task-item, .fw-group > h2, .fw-group .line-item',
  settings: '.settings-nav a > span, .settings-panel:not([hidden]) :is(.pick-head, .page-sub, .gpu-row-wrap, .host-line, .line-item, .add-row, h3, .toggle-row, .check-row, .field)',
  detail: '.breadcrumb, .flow-reads > *, .detail-cols > *, .rev-row',
};
const PUSH: Record<Way, [number, number]> = { right: [-16, 0], left: [16, 0], down: [0, -14], up: [0, 14] };

/** 新页挂上之后调用。数据晚到的内容出现时，按剩下的时间接着进场。 */
export function enterPage(route: RouteID, root: HTMLElement, direction: number, top: number) {
  rest();
  if (still()) { drop(); return; }
  const began = performance.now();
  const W = innerWidth, H = innerHeight - top;
  const band = root.querySelector('.ribbon')?.getBoundingClientRect();
  const list = cells(route, direction, W, H, clamp(band ? band.top + band.height / 2 - top : H * .4, 60, Math.max(61, H - 60)));
  const seen = new WeakSet<Element>();

  function play(node: Element | null, frames: Keyframe[], ms: number, delay = 0) {
    if (!node) return;
    const box = node.getBoundingClientRect();
    if (!box.height || box.top >= innerHeight || box.bottom <= 0) return;
    const late = performance.now() - began;
    active.push(animate(node, frames, { duration: Math.max(180, ms - Math.max(0, late - delay)), delay: Math.max(0, delay - late), fill: 'backwards', easing: FLOW }));
  }
  // 一个元素开始动的时刻，就是揭开的边扫到它的时刻。
  function reach(node: Element) {
    const r = node.getBoundingClientRect();
    const px = route === 'launch' ? r.left + r.width / 2 : direction > 0 ? r.left : r.right;
    const x = clamp(px, 1, W - 1), y = clamp(r.top - top + Math.min(r.height / 2, 40), 1, Math.max(1, H - 1));
    const cell = list.find(c => x >= c.x && x <= c.x + c.w && y >= c.y && y <= c.y + c.h) ?? list[0];
    const near = { right: r.left - cell.x, left: cell.x + cell.w - r.right, down: r.top - top - cell.y, up: cell.y + cell.h - (r.bottom - top) }[cell.to];
    const u = clamp(near / reachOf(cell), 0, 1);
    return { cell, wait: Math.min(PAGE_MS * .56, PAGE_MS * timeAt(list.length > 2 ? cell.at * STAGGER + u * (1 - STAGGER) : u)) };
  }
  function bring(node: Element) {
    if (seen.has(node)) return;
    seen.add(node);
    if (route === 'dashboard') {
      // 历史曲线从左画到现在，画到右端时各生产实例接上来。
      if (node.matches('canvas')) {
        const bridge = node.matches('.bridge');
        play(node, [{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0% 0 0)' }], bridge ? 120 : 340, bridge ? 320 : 0);
      } else play(node, [{ opacity: .1, transform: 'translateX(14px)' }, { opacity: 1, transform: 'none' }], 260, END - 260);
      return;
    }
    const { cell, wait } = reach(node), [x, y] = PUSH[cell.to];
    play(node, [{ transform: `translate(${x}px,${y}px)`, opacity: .1 }, { transform: 'none', opacity: 1 }], END - wait, wait);
  }
  function sweep() {
    root.querySelectorAll(PARTS[route]).forEach(bring);
    const extra = root.querySelector(route === 'launch' ? '.link-box' : route === 'detail' ? '.ribbon' : ':not(*)');
    if (!extra || seen.has(extra)) return;
    seen.add(extra);
    // 每页只有一处自己的图形，画完时刚好和其他内容一起停下。
    if (route === 'launch') play(extra, [{ clipPath: 'inset(-999px 100% -999px 0)' }, { clipPath: 'inset(-999px 0% -999px 0)' }], 240, END - 240);
    else play(extra, [{ clipPath: 'inset(-9px 100% -9px 0)' }, { clipPath: 'inset(-9px -9px -9px 0)' }], END);
  }
  // 标题只淡入，不移动。计时错开只影响视觉，不延迟按钮、键盘焦点和数据更新。
  play(root.querySelector('.page-head'), [{ opacity: .2 }, { opacity: 1 }], PAGE_MS);
  sweep();
  if (typeof MutationObserver !== 'undefined') {
    watch = new MutationObserver(sweep);
    watch.observe(root, { childList: true, subtree: true });
    watchTimer = window.setTimeout(() => { watch?.disconnect(); watch = null; }, 1200);
  }

  if (!ghost) return;
  const exit = ghost, from = exit.q;
  run?.cancel();
  // 连点换到第三页时，影子按原来的形状扫完，形状不会中途突变。
  if (!exit.cells) {
    exit.cells = list;
    exit.edges = list.map(() => {
      const edge = document.createElement('i');
      edge.className = 'route-edge';
      return edge;
    });
    exit.drift = route === 'takeover' ? [0, 10] : route === 'launch' || route === 'detail' ? [0, 0] : [direction * 14, 0];
    exit.el.append(...exit.edges);
  }
  const shape = exit.cells;
  const frame = (p: number) => {
    const q = exit.q = from + (1 - from) * ease.flow(p);
    exit.back.style.mask = mask(shape, q, 0);
    exit.ink.style.mask = mask(shape, q, LEAD);
    const page = exit.ink.firstElementChild as HTMLElement;
    page.style.transform = `translate(${(exit.drift[0] * q).toFixed(2)}px,${(exit.drift[1] * q).toFixed(2)}px)`;
    page.style.opacity = (1 - .5 * q).toFixed(3);
    // 边线画出这一页揭开的形状，两头淡，走到头就消失。
    shape.forEach((cell, i) => {
      const u = local(cell, q, shape), at = reachOf(cell) * u, edge = exit.edges[i];
      const x = cell.to === 'right' ? cell.x + at : cell.to === 'left' ? cell.x + cell.w - at : cell.x;
      const y = cell.to === 'down' ? cell.y + at : cell.to === 'up' ? cell.y + cell.h - at : cell.y;
      Object.assign(edge.style, {
        width: `${flat(cell) ? 1.5 : cell.w}px`, height: `${flat(cell) ? cell.h : 1.5}px`,
        transform: `translate(${x.toFixed(2)}px,${y.toFixed(2)}px)`, opacity: (Math.min(1, u * 8, (1 - u) * 5) * .7).toFixed(3),
      });
      edge.dataset.axis = flat(cell) ? 'y' : 'x';
    });
  };
  frame(0);
  run = tween(PAGE_MS, frame, () => { run = null; drop(); }, ease.linear);
}

if (typeof window !== 'undefined') {
  // 一旦操作页面内容，未结束的入场让位，避免移动鼠标下的目标或影响高度测量。
  document.addEventListener('pointerdown', e => { if ((e.target as Element).closest?.('main')) clearPanels(); }, true);
  document.addEventListener('focusin', e => { if ((e.target as Element).closest?.('main')) clearPanels(); });
  for (const type of ['wheel', 'touchmove', 'pagehide']) window.addEventListener(type, clearPanels, { passive: true });
}

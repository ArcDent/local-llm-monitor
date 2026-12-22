import { arrive } from '../../motion/changes';
import { animate, EXIT, FLOW, schedule, still, TURN_MS } from '../../motion/core';

/*
 * 图形的接续。旧图留一份影子先淡出，新图随后接上，和上方的标记一起停下。
 * 两个函数都在改内容之前调用，返回的函数在改完以后调用。
 */

const clearGhosts = (home: HTMLElement) => home.querySelectorAll('.chart-ghost').forEach(el => el.remove());
function ghost(home: HTMLElement, copy: HTMLElement, r: DOMRect, ms: number, easing: string) {
  const origin = home.getBoundingClientRect();
  copy.classList.add('chart-ghost');
  copy.inert = true;
  copy.setAttribute('aria-hidden', 'true');
  Object.assign(copy.style, { left: `${r.left - origin.left}px`, top: `${r.top - origin.top}px`, width: `${r.width}px`, height: `${r.height}px` });
  home.append(copy);
  animate(copy, [{ opacity: 1 }, { opacity: 0 }], { duration: ms, easing, fill: 'forwards' });
  schedule(ms, () => copy.remove());
}

const PLOTS: [string, string, 'now' | 'end' | ''][] = [['.stream', 'canvas:not(.bridge), .over', 'now'], ['.mains', '.plot svg, .axis', 'now'], ['.smalls', '.small svg', 'end'], ['.tables', '.scroll', '']];
/**
 * 换时间范围、切表格、隐藏曲线。way 是标记移动的方向：范围变长时过去的内容往右压缩，变短时往左展开，「现在」始终停在右端。
 * whole 表示大图和表格整块互换。
 */
export function holdPlots(home: HTMLElement | null, way: number, whole: boolean, width: number): (() => void) | null {
  if (!home || still()) return null;
  clearGhosts(home);
  // 只隐藏一条曲线时两张图大半相同，全程互相替换，画面不会先暗一下。
  const mix = !way && !whole, list = whole ? [['.mains', '', ''], ['.tables', '', '']] as typeof PLOTS : PLOTS;
  const pick = (box: HTMLElement, query: string) => (query ? [...box.querySelectorAll<HTMLElement>(query)] : [box]);
  const from = (at: string) => (at === 'now' ? `${width}px 50%` : '100% 50%');
  for (const [selector, query, at] of list) {
    const box = home.querySelector<HTMLElement>(selector), r = box?.getBoundingClientRect();
    if (!box || !r?.width || !r.height || r.top >= innerHeight) continue;
    const copy = box.cloneNode(true) as HTMLElement, drawn = box.querySelectorAll('canvas');
    copy.querySelectorAll('canvas').forEach((canvas, i) => { if (drawn[i].width) canvas.getContext('2d')?.drawImage(drawn[i], 0, 0); });
    copy.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
    // 影子只留图形。读数、图例和按钮已经换成新的，不能叠两份。
    if (!whole) {
      const captions = box.querySelectorAll<HTMLElement>('figcaption');
      copy.querySelectorAll<HTMLElement>('figcaption').forEach((el, i) => { el.style.height = `${captions[i].offsetHeight}px`; el.replaceChildren(); });
      copy.querySelectorAll('.small-add, .title, .bridge').forEach(el => el.remove());
      copy.querySelectorAll<HTMLElement>('.k, .v').forEach(el => { el.style.visibility = 'hidden'; });
    }
    ghost(home, copy, r, mix ? TURN_MS : TURN_MS * .4, mix ? 'linear' : EXIT);
    if (way && at) for (const el of pick(copy, query)) animate(el, [{ transform: 'none', transformOrigin: from(at) }, { transform: `scaleX(${1 - .08 * way})`, transformOrigin: from(at) }], { duration: TURN_MS, easing: FLOW, fill: 'forwards' });
  }
  return () => {
    for (const [selector, query, at] of list) {
      const box = home.querySelector<HTMLElement>(selector);
      if (!box) continue;
      for (const el of pick(box, query)) {
        if (!el.getClientRects().length) continue;
        if (mix) animate(el, [{ opacity: 0 }, {}], { duration: TURN_MS, easing: 'linear' });
        else animate(el, [{ opacity: 0 }, {}], { duration: TURN_MS * .75, delay: TURN_MS * .25, easing: FLOW, fill: 'backwards' });
        if (way && at) animate(el, [{ transform: `scaleX(${1 + .08 * way})`, transformOrigin: from(at) }, { transform: 'none', transformOrigin: from(at) }], { duration: TURN_MS, easing: FLOW });
      }
    }
  };
}

/** 换大图：留在同一行的滑到新位置，换走的先淡出，新来的等位置让出来再显出来。不缩放文字，也不从别的图上横穿过去。 */
export function swapPlots(home: HTMLElement | null): (() => void) | null {
  if (!home || still()) return null;
  clearGhosts(home);
  const items = () => [...home.querySelectorAll<HTMLElement>('.small-wrap, .main')].filter(el => !el.closest('.chart-ghost'));
  const before = new Map(items().map(el => [el, { r: el.getBoundingClientRect(), copy: el.cloneNode(true) as HTMLElement, plot: el.querySelector('.plot')?.getBoundingClientRect() }]));
  const quick = 'cubic-bezier(0,.6,.2,1)', away = TURN_MS * .4;
  return () => {
    const after = new Set(items());
    for (const [el, was] of before) {
      const r = after.has(el) ? el.getBoundingClientRect() : null, dx = r ? was.r.left - r.left : 0, dy = r ? was.r.top - r.top : 0;
      if (!r || Math.abs(dx) > 2 && Math.abs(dy) > 2) {
        ghost(home, was.copy, was.r, away, quick);
        if (r) arrive(el, 0, 0, .55);
        continue;
      }
      if (Math.abs(dx) + Math.abs(dy) > 2) animate(el, [{ transform: `translate(${dx}px,${dy}px)` }, { transform: 'none' }], { duration: TURN_MS, easing: FLOW });
      // 大图的张数变了，图形高度跟着变：旧图形淡出，新图形接上。
      const copy = was.copy.querySelector<HTMLElement>('.plot');
      if (was.plot && copy && Math.abs(was.r.height - r.height) > 2) {
        ghost(home, copy, was.plot, away, quick);
        animate(el.querySelector('.plot'), [{ opacity: 0 }, { opacity: 0, offset: .25 }, { opacity: 1 }], { duration: TURN_MS });
      }
    }
    for (const el of after) if (!before.has(el)) arrive(el, 0, el.matches('.main') ? 8 : 0, .55);
  };
}

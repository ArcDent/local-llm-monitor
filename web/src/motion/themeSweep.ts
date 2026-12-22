import { signal } from '@preact/signals';
import { setTheme, theme, type Theme } from '../styles/theme';
import { still } from './core';
import { clearPanels } from './panels';

/* 换外观时新配色从点击处展开。只截取旧画面，下面露出的是可操作的真实页面，表单、图表和焦点都是原来的节点。 */

interface Sweep { target: 'light' | 'dark'; request: Theme; applied?: Theme; transition?: ViewTransition; animation?: Animation }

const system = typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;
/** 系统当前的明暗，随系统设置更新。 */
export const systemDark = signal(Boolean(system?.matches));
system?.addEventListener?.('change', () => { systemDark.value = system.matches; });

const resolve = (value: Theme) => value === 'auto' ? (systemDark.value ? 'dark' : 'light') : value;
const root = document.documentElement;
let sweep: Sweep | null = null;

/** 从跟随系统开始，先换到相反的颜色，再换回来，最后回到跟随系统。前两下都能看见页面变色。 */
export function nextTheme(now: Theme): Theme {
  const same = systemDark.value ? 'dark' : 'light', other = systemDark.value ? 'light' : 'dark';
  return now === 'auto' ? other : now === other ? same : 'auto';
}

/* 一条封闭曲线画主体，另外两对曲线围出边缘细线。各帧顶点数量固定，由浏览器做帧间插值。 */
function frames(x: number, y: number, dark: boolean): Keyframe[] {
  const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  const step = Math.min(9, Math.max(4, radius * .006)), angle = Math.atan2(innerHeight / 2 - y, innerWidth / 2 - x), count = 32;
  const rays = Array.from({ length: count }, (_, i) => {
    const a = 2 * Math.PI * i / count, phase = a - angle;
    return { x: Math.cos(a), y: Math.sin(a), phase, spread: 1 + .088 * Math.sin(phase * 3) + .045 * Math.sin(phase * 5 + .7) };
  });
  type Point = [number, number];
  const coord = ([u, v]: Point) => `${(x + u).toFixed(2)} ${(y + v).toFixed(2)}`;
  const handle = (a: Point, b: Point, c: Point): Point => [a[0] + (b[0] - c[0]) / 6, a[1] + (b[1] - c[1]) / 6];
  return Array.from({ length: 9 }, (_, i) => {
    const t = i / 8, base = radius * 1.18 * t, wave = Math.sin(Math.PI * t);
    let path = `M-1 -1 H${innerWidth + 1} V${innerHeight + 1} H-1 Z`;
    for (const band of [0, .86, 1.04, 1.74, 1.83]) {
      const pts = rays.map((ray): Point => {
        const bend = Math.sin(ray.phase * 4 + t * 4) * (dark ? 1 : -1);
        const r = base * ray.spread + step * wave * (bend * 4 + band * (1.65 + bend * .6));
        return [ray.x * r, ray.y * r];
      });
      path += `M${coord(pts[0])}`;
      for (let j = 0; j < count; j++) {
        const here = pts[j], next = pts[(j + 1) % count];
        path += `C${coord(handle(here, next, pts[(j + count - 1) % count]))} ${coord(handle(next, here, pts[(j + 2) % count]))} ${coord(next)}`;
      }
      path += 'Z';
    }
    return { clipPath: `path(evenodd, "${path}")` };
  });
}

export function finishSweep() {
  const run = sweep;
  if (!run) return;
  sweep = null;
  run.animation?.cancel();
  run.transition?.skipTransition();
  delete root.dataset.themeSweep;
  delete root.dataset.liveTheme;
  if (run.applied === run.request) return;
  // 折返到底时旧画面已经盖回来，图标直接落位，不再从中间状态变一遍。
  root.dataset.themeSnap = '';
  setTheme(run.request);
  void root.offsetWidth;
  delete root.dataset.themeSnap;
}

export function changeTheme(e: MouseEvent) {
  const request = nextTheme(sweep?.request ?? theme.peek()), target = resolve(request);
  if (sweep && target === sweep.target) { sweep.request = request; return; }
  if (sweep && !sweep.animation) { sweep.request = request; finishSweep(); return; }
  if (sweep?.animation?.playState === 'running') {
    // 已在移动的分界沿原路折返，不先把整页闪到终点再重播。
    sweep.request = request;
    sweep.target = target;
    root.dataset.themeSweep = target;
    sweep.animation.reverse();
    return;
  }
  finishSweep();
  if (target === resolve(theme.peek()) || still() || !document.startViewTransition || !CSS.supports('clip-path', 'path(evenodd, "M0 0H1V1Z")')) {
    setTheme(request);
    return;
  }
  const rect = (e.currentTarget as Element).getBoundingClientRect(), pointed = e.detail > 0;
  const x = pointed ? e.clientX : rect.left + rect.width / 2, y = pointed ? e.clientY : rect.top + rect.height / 2;
  const run: Sweep = sweep = { target, request };
  clearPanels();
  root.dataset.themeSweep = target;
  run.transition = document.startViewTransition(() => {
    if (sweep !== run) return;
    // 去掉根元素的快照名，浏览器才会在旧画面下对真实控件做点击命中。
    root.dataset.liveTheme = '';
    setTheme(request);
    run.applied = request;
  });
  const cleanup = () => { if (sweep === run) finishSweep(); };
  run.transition.ready.then(() => {
    if (sweep !== run) return;
    run.animation = root.animate(frames(x, y, target === 'dark'), {
      pseudoElement: '::view-transition-old(root)', duration: innerWidth < 640 ? 555 : 690, fill: 'both', easing: 'cubic-bezier(.32,.13,.23,1)',
    });
    run.animation.onfinish = cleanup;
  }).catch(cleanup);
  run.transition.finished.then(cleanup, cleanup);
}

window.matchMedia?.('(prefers-reduced-motion: reduce)')?.addEventListener?.('change', finishSweep);
for (const type of ['pagehide', 'resize', 'popstate', 'wheel', 'touchmove', 'scroll']) window.addEventListener(type, finishSweep, { passive: true });
for (const type of ['pointerdown', 'keydown', 'click']) {
  document.addEventListener(type, e => { if (sweep && !(e.target as Element).closest?.('.theme-btn')) finishSweep(); }, true);
}

import { clamp, ease, still, tween, TURN_MS, type Handle } from './core';

/*
 * 按键反馈只画在控件边缘。线条的走法由操作的用途决定，点击位置决定起笔点。
 * 不缩放文字，不推迟操作。用途优先读 data-verb，其次看可访问状态和按钮类型。
 */

const TARGET = 'button, a[href], input[type=checkbox], input[type=radio], [role=switch], .insts .inst';
const INK_MS = 380;
const VERBS: [string, string][] = [
  ['.danger, .danger-solid, .danger-ghost', 'danger'],
  ['.cancel, .modal-actions button:first-child', 'cancel'],
  ['.icon-btn', 'theme'],
  ['[role=switch], input[type=checkbox], input[type=radio]', 'switch'],
  ['.fw-card, .template-item, .tier-row', 'choice'],
  ['.small-add', 'add'],
  ['.small, .key, .seg, .insts .inst', 'plot'],
  ['.key-eye, .badge-btn', 'peek'],
  ['.primary, .pill-btn.solid, [type=submit]', 'commit'],
  ['.seg-set button, [aria-pressed]', 'select'],
  ['a[href]', 'link'],
];
const NS = 'http://www.w3.org/2000/svg';
const live = new Map<Element, { svg: SVGSVGElement; handle?: Handle }>();
let touch = { x: 0, y: 0, moved: false };

function verbOf(el: HTMLElement): string {
  if (el.dataset.verb) return el.dataset.verb;
  if (el.hasAttribute('aria-haspopup')) return 'peek';
  if (el.hasAttribute('aria-expanded')) return el.getAttribute('aria-expanded') === 'true' ? 'collapse' : 'expand';
  return VERBS.find(([query]) => el.matches(query))?.[1] ?? 'trace';
}
function control(e: Event): HTMLElement | null {
  const from = e.target;
  if (!(from instanceof Element) || still() || from.closest('[inert], :disabled, [aria-disabled=true], pre')) return null;
  const el = from.closest<HTMLElement>(TARGET);
  // 有滑动标记的一组控件由标记回应，再画线条会同时出现两条线。
  return el?.parentElement?.querySelector(':scope > :is(.flow-glider, .flow-glider-y)') ? null : el;
}
function stop(el: Element) {
  const entry = live.get(el);
  if (!entry) return;
  live.delete(el);
  entry.handle?.cancel();
  entry.svg.remove();
}
const reset = () => { for (const el of [...live.keys()]) stop(el); };

function strokesOf(kind: string, el: HTMLElement, w: number, h: number, x: number): [string, number?, number?][] {
  const m = w / 2, y = h / 2;
  // 看板的文字按钮选中时有自己的下划线，描边落在同一条线上，不出现上下两条。
  const b = el.matches('.seg-set button, .word') ? h - 3.5 : h - 1;
  const pressed = el.getAttribute('aria-pressed') === 'true';
  switch (kind) {
    case 'pin': return [-1, 1].map(side => {
      const from = m + side * (pressed ? 1 : m - 2), to = m + side * (pressed ? m - 2 : 1);
      return [`M${from} ${b - 1} H${to} v-4`];
    });
    case 'table': return [0, 1, 2].map(i => [`M${i * w / 3 + 1} ${b - 1} h${w / 3 - 3}`, 2]);
    // 红色短括线向内收拢，不显示表示成功的对勾。
    case 'danger': return [[0, 1], [w, -1]].map(([edge, dx]) => [`M${edge + dx * 8} 1 H${edge} V${b} h${dx * 8}`, 2]);
    case 'theme': case 'refresh': case 'switch': {
      const cx = el.matches('[role=switch]') ? (el.getAttribute('aria-checked') === 'true' ? y : w - y) : m, r = Math.min(y, m) + 1;
      return kind === 'refresh' && w > h * 1.35
        ? [[`M${y} 0 H${w - y} a${y} ${y} 0 0 1 0 ${h} H${y} a${y} ${y} 0 0 1 0 ${-h}`]]
        : [[`M${cx} ${y - r} a${r} ${r} 0 1 1 -.01 0`]];
    }
    case 'up': case 'down': return [1, w - 1].map(side => [`M${side} ${kind === 'up' ? b : 1} V${kind === 'up' ? 1 : b}`]);
    case 'expand': case 'collapse': {
      const end = kind === 'collapse' ? 1 : b;
      return [[`M${x} ${end} H1`], [`M${x} ${end} H${w - 1}`]];
    }
    case 'choice': {
      const inset = Math.min(10, y / 2);
      return [[0, 1], [w, -1]].map(([edge, sign]) => [`M${m} ${b} H${edge + sign * inset} Q${edge} ${b} ${edge} ${b - inset} V${inset} Q${edge} 0 ${edge + sign * inset} 0 H${m}`]);
    }
    case 'commit': return [[`M2 ${b} C${m * .62} ${b} ${m * .74} ${b - 2} ${m} ${b - 2}`], [`M${w - 2} ${b} C${w - m * .62} ${b} ${w - m * .74} ${b - 2} ${m} ${b - 2}`]];
    case 'remove': return [[`M${m - 2} ${b} H1 V${y}`], [`M${m + 2} ${b} H${w - 1} V${y}`]];
    case 'cancel': return [[`M1 ${b} H${m}`], [`M${w - 1} ${b} H${m}`]];
    case 'add': return [[`M1 ${y} V${b} H${m}`], [`M${w - 1} ${y} V${b} H${m}`]];
    case 'select': return [[`M${x} ${b} H1`], [`M${x} ${b} H${w - 1}`]];
    case 'copy': return [[`M1 ${y} V${b} H${w - 5} M5 ${b - 4} H${w - 1} V${y}`]];
    case 'peek': return [[`M1 1 H${w - 1}`, 1.4], [`M${w - 1} ${b} H1`, 1.4]];
    case 'link': return [[`M1 ${b - 1} H${w - 1}`]];
    default: return [-1, 0, 1].map(i => [`M1 ${b - 3} C${m} ${b - 3 + i * 4} ${m} ${b - 3 - i * 4} ${w - 1} ${b - 3}`, 1.35, i ? .55 : 1]);
  }
}

function draw(el: HTMLElement, e: MouseEvent | KeyboardEvent, held: boolean) {
  const rect = el.getBoundingClientRect(), { width: w, height: h } = rect;
  if (w < 3 || h < 3 || rect.bottom < 0 || rect.top >= innerHeight) return;
  stop(el);
  const kind = verbOf(el), css = getComputedStyle(el);
  const pointed = 'clientX' in e && e.detail > 0;
  const x = pointed ? clamp(e.clientX - rect.left, 1, w - 1) : w / 2;
  const solid = el.matches('.primary, .pill-btn.solid, .danger-solid, .act.danger');
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.dataset.ink = kind;
  svg.setAttribute('width', String(w));
  svg.setAttribute('height', String(h));
  Object.assign(svg.style, {
    position: 'fixed', left: `${rect.left}px`, top: `${rect.top}px`, pointerEvents: 'none', overflow: 'visible',
    zIndex: el.closest('.modal-card, .pop-surface, .hover-surface') ? '101' : '45',
    color: kind === 'danger' ? 'var(--bad)' : solid ? css.color : kind === 'plot' ? css.getPropertyValue('--c') || 'var(--accent)' : 'var(--accent)',
  });
  const wash = document.createElementNS(NS, 'rect');
  for (const [key, value] of Object.entries({ width: w, height: h, rx: Math.min(parseFloat(css.borderTopLeftRadius) || 3, h / 2), fill: 'currentColor', opacity: 0 })) wash.setAttribute(key, String(value));
  svg.append(wash);
  const strokes = strokesOf(kind, el, w, h, x).map(([d, width = 1.8, alpha = 1]) => {
    const path = document.createElementNS(NS, 'path');
    for (const [key, value] of Object.entries({ d, fill: 'none', stroke: 'currentColor', 'stroke-width': width, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', pathLength: 1, 'stroke-dasharray': '1 1', opacity: alpha })) path.setAttribute(key, String(value));
    svg.append(path);
    return path;
  });
  document.body.append(svg);
  // 按钮被确认区、切页或下一行替换时，不把旧轮廓画在新文字上。
  const owner = el.closest('.op-slot, .insts .inst');
  const entry: { svg: SVGSVGElement; handle?: Handle } = { svg };
  live.set(el, entry);
  const tail = kind === 'refresh' || kind === 'plot' || kind === 'trace' || kind === 'link';

  function paint(t: number) {
    // 和它带动的变化同一刻画完，之后只剩淡出。
    const drawn = clamp(t * INK_MS / TURN_MS, 0, 1), progress = ease.flow(drawn);
    if (!el.isConnected || el.closest('[inert], [hidden]')) {
      const group = owner?.isConnected ? owner.querySelector('.inline-confirm-btns, .sure, .ops, button')?.getBoundingClientRect() : null;
      if (!group?.width) { stop(el); return; }
      svg.style.transform = `translate(${group.right - rect.right}px,${group.bottom - rect.bottom}px)`;
      svg.style.clipPath = 'inset(calc(100% - 3px) 0 0)';
      wash.style.display = 'none';
    } else {
      const now = el.getBoundingClientRect();
      if (now.width && now.height) svg.style.transform = `translate(${now.left - rect.left + (now.width - w) / 2}px,${now.top - rect.top}px)`;
    }
    svg.style.opacity = String(1 - ease.exit(clamp((t - .5) / .5, 0, 1)));
    wash.setAttribute('opacity', String((kind === 'danger' ? .14 : .105) * (1 - progress)));
    strokes.forEach((path, i) => {
      const step = kind === 'table' ? ease.flow(clamp((drawn - i * .13) / .74, 0, 1)) : progress;
      path.setAttribute('stroke-dashoffset', String(1 - (tail ? 1.92 : 1) * step));
    });
  }
  // 按住时只给浅色底，抬起才画线。长按和快速点击都不会把同一笔重播两次。
  paint(0);
  entry.handle = tween(held ? 225 : INK_MS, held ? t => { wash.setAttribute('opacity', String(.11 * (1 - t))); } : paint, () => stop(el), ease.linear);
}

/** 在整页上挂按键反馈，返回卸载函数。 */
export function installInk(): () => void {
  const off = new AbortController(), on = { capture: true, signal: off.signal };
  document.addEventListener('pointerdown', e => {
    touch = { x: e.clientX, y: e.clientY, moved: false };
    const el = control(e);
    // 触屏以完成点击为准，滚动时不着色。
    if (el && e.isPrimary && !e.button && e.pointerType !== 'touch') draw(el, e, true);
  }, on);
  document.addEventListener('pointermove', e => {
    if (e.pointerType === 'touch' && Math.hypot(e.clientX - touch.x, e.clientY - touch.y) > 8) touch.moved = true;
  }, { ...on, passive: true });
  document.addEventListener('keydown', e => {
    if (e.repeat || (e.key !== ' ' && e.key !== 'Enter')) return;
    const el = control(e);
    if (el && !(e.key === ' ' && el.matches('a, .insts .inst'))) draw(el, e, !el.matches('.insts .inst'));
  }, on);
  document.addEventListener('click', e => {
    const el = control(e);
    if (el && !e.button && !((e as PointerEvent).pointerType === 'touch' && touch.moved)) draw(el, e, false);
  }, on);
  document.addEventListener('pointercancel', reset, on);
  window.addEventListener('pagehide', reset, on);
  window.addEventListener('resize', reset, on);
  // 页面滚动时清理已随正文离开的反馈，保留固定顶栏上的。
  window.addEventListener('scroll', e => {
    for (const el of [...live.keys()]) if (!el.closest('.app-nav, .modal-backdrop') || (e.target !== document && (e.target as Element).contains?.(el))) stop(el);
  }, { ...on, passive: true });
  return () => { off.abort(); reset(); };
}

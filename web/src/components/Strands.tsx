/*
 * 流线图形。线的根数、粗细和断点都对应真实数值，不做纯装饰。
 * LaunchLink：开启生产里从选中的档位接到提交区，根数等于并发数，放不下时线到不了提交区。
 * Ribbon：生产实例详情里最近 15 分钟的生成吞吐，停止时线尾收成一根，启动后重新张开。
 */
import { useEffect, useLayoutEffect, useMemo, useRef } from 'preact/hooks';
import { clamp, still, tween, TURN_MS, type Handle } from '../motion/core';

const MAX = 12;
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
// 并发数减少时，多出来的线并到最后一根上，看起来是收拢而不是消失。
const slot = (i: number, n: number) => (n <= 1 ? 0 : Math.min(i, n - 1) / (n - 1) - .5);
const count = (n: number) => clamp(Math.round(n) || 1, 1, MAX);

/** 档位行前面的小图，根数等于并发数。 */
export function TierGlyph({ n }: { n: number }) {
  const k = count(n);
  return <svg class="tier-glyph" viewBox="0 0 30 22" width="30" height="22" fill="none" aria-hidden="true">{Array.from({ length: k }, (_, i) => {
    const y = (11 + slot(i, k) * Math.min(18, k * 2.6)).toFixed(2);
    return <path key={i} d={`M1 11C12 11 13 ${y} 29 ${y}`} />;
  })}</svg>;
}

const W = 720, H = 58, MID = H / 2, LINES = 9;
export function Ribbon({ values, color, live }: { values: number[]; color: string; live: boolean }) {
  const paths = useRef<(SVGPathElement | null)[]>([]);
  const dot = useRef<HTMLElement>(null);
  const open = useRef(live ? 1 : 0);
  const run = useRef<Handle | null>(null);
  const list = useMemo(() => (values.length > 1 ? values : [0, 0]), [values]);

  function paint() {
    const n = list.length, peak = Math.max(1, ...list);
    paths.current.forEach((path, i) => {
      const at = i / (LINES - 1) - .5;
      const pts = list.map((v, k) => {
        const u = k / (n - 1);
        // 停止只改变最近这一小段，历史保持原样。
        const tail = clamp((u - .84) / .16, 0, 1);
        const keep = 1 - tail * tail * (3 - 2 * tail) * (1 - open.current);
        return [u * W, MID + Math.sin(u * 7.3 + 1) * 3.2 * keep + at * (1.5 + v / peak * (H - 13)) * keep];
      });
      let d = `M${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(2)}`;
      for (let k = 1; k < pts.length; k++) {
        const [x0, y0] = pts[k - 1], [x1, y1] = pts[k], m = ((x0 + x1) / 2).toFixed(1);
        d += `C${m} ${y0.toFixed(2)} ${m} ${y1.toFixed(2)} ${x1.toFixed(1)} ${y1.toFixed(2)}`;
      }
      path?.setAttribute('d', d);
    });
    if (!dot.current) return;
    dot.current.style.top = `calc(${((MID + Math.sin(8.3) * 3.2 * open.current) / H * 100).toFixed(2)}% - 4px)`;
    dot.current.classList.toggle('off', open.current < .5);
  }
  const draw = useRef(paint);
  draw.current = paint;

  useLayoutEffect(() => { draw.current(); }, [list]);
  useLayoutEffect(() => {
    const from = open.current, to = live ? 1 : 0;
    run.current?.cancel();
    run.current = null;
    if (from === to) return;
    if (still()) { open.current = to; draw.current(); return; }
    run.current = tween(TURN_MS, p => { open.current = mix(from, to, p); draw.current(); }, () => { run.current = null; });
  }, [live]);
  useEffect(() => () => run.current?.cancel(), []);

  return <div class="ribbon" style={{ '--c': color }}>
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" fill="none" aria-hidden="true">{Array.from({ length: LINES }, (_, i) =>
      <path key={i} ref={el => { paths.current[i] = el; }} vector-effect="non-scaling-stroke" stroke-opacity={i === 0 || i === LINES - 1 ? 1 : .48} />)}</svg>
    <i ref={dot} class="ribbon-now" />
  </div>;
}

export type LinkFit = 'good' | 'warn' | 'bad';
interface Line { at: number; ink: number }
interface Shape { y0: number; s0: number; y1: number; s1: number; reach: number; lines: Line[] }

interface LinkProps {
  n: number;
  fit: LinkFit;
  /** 换档位、换框架或结论变化时变化，连线随之变形。 */
  token: string;
  /** 每加一次，亮线走一趟，说明结果已经接到提交区。 */
  pulse: number;
  /** 连线两端：采用的那一档和提交区里的读数。 */
  ends: () => (HTMLElement | null | undefined)[];
}
// 入场时两端还在移动，按落位后的位置接线。
const shift = (el: Element | null | undefined) => (el ? new DOMMatrixReadOnly(getComputedStyle(el).transform).m42 : 0);

export function LaunchLink({ n, fit, token, pulse, ends }: LinkProps) {
  const svg = useRef<SVGSVGElement>(null);
  const spark = useRef<SVGGElement>(null);
  const now = useRef<Shape | null>(null), goal = useRef<Shape | null>(null);
  const move = useRef<Handle | null>(null), flash = useRef<Handle | null>(null);
  const latest = useRef({ n, fit, ends });
  latest.current = { n, fit, ends };

  function paint(v: Shape) {
    const el = svg.current, w = el?.clientWidth;
    if (!el || !w) return;
    // 两端离得太远时淡出，长页滚动后不留下横穿页面的斜线。
    el.style.opacity = clamp(1 - (Math.abs(v.y1 - v.y0) - 260) / 220, 0, 1).toFixed(3);
    const wires = el.querySelectorAll<SVGPathElement>(':scope > path'), sparks = el.querySelectorAll<SVGPathElement>('.spark');
    v.lines.forEach((l, i) => {
      const a = (v.y0 + l.at * v.s0).toFixed(2), b = (v.y1 + l.at * v.s1).toFixed(2);
      const d = `M0 ${a}C${(w * .55).toFixed(1)} ${a} ${(w * .45).toFixed(1)} ${b} ${w} ${b}`;
      wires[i].setAttribute('d', d);
      sparks[i].setAttribute('d', d);
      wires[i].style.strokeOpacity = l.ink.toFixed(3);
      wires[i].setAttribute('stroke-dasharray', `${v.reach.toFixed(4)} 2`);
    });
  }
  function sync(animated: boolean) {
    const box = svg.current?.getBoundingClientRect();
    if (!svg.current || !box?.width) return;
    const [from, to] = latest.current.ends(), a = from?.getBoundingClientRect(), b = to?.getBoundingClientRect();
    if (!a?.height || !b?.height) { svg.current.style.opacity = '0'; now.current = null; return; }
    const { n: size, fit: result } = latest.current, k = count(size);
    goal.current = {
      y0: a.top - shift(from) + a.height / 2 - box.top, s0: Math.min(30, k * 4.5),
      y1: b.top - shift(to?.closest('.estimate-rail')) + b.height / 2 - box.top, s1: Math.min(b.height - 20, k * 13),
      reach: result === 'bad' ? .56 : 1, lines: Array.from({ length: MAX }, (_, i) => ({ at: slot(i, k), ink: i === 0 || i >= k - 1 ? 1 : .5 })),
    };
    svg.current.dataset.fit = result;
    // 滚动和改尺寸只换终点，正在走的变形接着走完。
    if (move.current && !animated) return;
    const start = now.current;
    move.current?.cancel();
    move.current = null;
    if (!start || !animated || still()) { now.current = goal.current; paint(goal.current); return; }
    move.current = tween(TURN_MS, p => {
      const end = goal.current!;
      now.current = {
        y0: mix(start.y0, end.y0, p), s0: mix(start.s0, end.s0, p), y1: mix(start.y1, end.y1, p), s1: mix(start.s1, end.s1, p), reach: mix(start.reach, end.reach, p),
        lines: end.lines.map((l, i) => ({ at: mix(start.lines[i].at, l.at, p), ink: mix(start.lines[i].ink, l.ink, p) })),
      };
      paint(now.current);
    }, () => { move.current = null; });
  }
  const run = useRef(sync);
  run.current = sync;

  const first = useRef(true);
  useLayoutEffect(() => { run.current(!first.current); first.current = false; }, [token]);
  useEffect(() => {
    const follow = () => run.current(false), off = new AbortController();
    window.addEventListener('scroll', follow, { passive: true, signal: off.signal });
    window.addEventListener('resize', follow, { signal: off.signal });
    const watch = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(follow);
    const area = svg.current?.closest('.launch-grid');
    if (area) for (const part of area.children) watch?.observe(part);
    return () => { off.abort(); watch?.disconnect(); move.current?.cancel(); flash.current?.cancel(); };
  }, []);
  // 连线自己在动时不再叠加亮线。
  useEffect(() => {
    if (!pulse) return;
    flash.current?.cancel();
    const layer = spark.current, el = svg.current;
    layer?.setAttribute('opacity', '0');
    if (!layer || !el?.clientWidth || still() || move.current || el.dataset.fit === 'bad') return;
    const lines = layer.querySelectorAll('path');
    flash.current = tween(460, p => {
      layer.setAttribute('opacity', String(p < .75 ? 1 : (1 - p) * 4));
      lines.forEach((path, i) => path.setAttribute('stroke-dashoffset', (.22 - clamp(p * 1.25 - (i % 4) * .045, 0, 1.25)).toFixed(4)));
    }, () => layer.setAttribute('opacity', '0'));
  }, [pulse]);

  return <svg ref={svg} class="launch-link" aria-hidden="true" fill="none">
    {Array.from({ length: MAX }, (_, i) => <path key={i} pathLength={1} />)}
    <g ref={spark} opacity="0">{Array.from({ length: MAX }, (_, i) => <path key={i} pathLength={1} class="spark" />)}</g>
  </svg>;
}

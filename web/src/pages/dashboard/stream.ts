import { niceTicks } from '../../charts';
import { t } from '../../i18n';
import { clamp, ease, tween, TURN_MS, type Handle } from '../../motion/core';
import { span, tok } from './format';

/*
 * 主带：每个生产实例是一束线，束越厚吞吐越高。左边是历史，右边一小段连接桥把线送到它自己的那一行。
 * 线条很多，画在画布上。历史和连接桥分成两块画布，聚焦和启停只重画右边一小块。
 */

export interface Lane { id: string; color: string; raw: number[]; /** 没有对应行的历史实例为空。 */ state: string | null; rate: number }
export interface StreamView {
  times: number[];
  start: number;
  end: number;
  live: boolean;
  lanes: Lane[];
  focus: string | null;
  /** 时间轴的宽度，窄屏右侧要留出刻度。 */
  width: number;
  narrow: boolean;
  gutter: number;
}
type Edge = [x: number, top: number, bottom: number];
interface Path extends Lane { avg: Float64Array; here: Float64Array; top: Float64Array; bottom: Float64Array; y: number | null; tail: Edge[] }
interface Layout { view: StreamView; W: number; H: number; scale: number; high: number; radius: number; x: (ts: number) => number; paths: Path[] }
interface Bridge { p: number; grow: boolean; tail: Edge[]; run?: Handle }
interface Parts { box: HTMLElement; all: HTMLCanvasElement; one: HTMLCanvasElement; bridge: HTMLCanvasElement; over: SVGSVGElement; rows: () => HTMLElement | null }

const has = Number.isFinite, p1 = (v: number) => Math.round(v * 10) / 10;
const LEVELS = 6, BEND = 36;
/* 每一层在上一层的两条线中间再加一条，束变厚时线从中间长出来，原有的不挪位置。 */
const THREADS: [number, number][] = [[0, 0], [1, 1]];
for (let level = 2; level <= 6; level++) for (let k = 1; k < 2 ** (level - 1); k += 2) THREADS.push([k / 2 ** (level - 1), level]);

function threads(g: CanvasRenderingContext2D, edges: (Edge | null)[], ink: string, width: number, alpha = 1) {
  const bins: (Path2D | undefined)[] = [];
  for (const [at, level] of THREADS) {
    let pen = 0;
    for (let i = 1; i < edges.length; i++) {
      const a = edges[i - 1], b = edges[i];
      if (!a || !b) { pen = 0; continue; }
      const thick = b[2] - b[1];
      const shade = level === 0 ? 1 : level === 1 ? Math.min(1, thick / 3) : clamp((thick / 2 ** (level - 1) - 2.3) / 2, 0, 1) * .86, bin = Math.round(shade * LEVELS);
      if (!bin) { pen = 0; continue; }
      const path = bins[bin] ??= new Path2D();
      if (pen !== bin) path.moveTo(a[0], a[1] + (a[2] - a[1]) * at);
      path.lineTo(b[0], b[1] + thick * at);
      pen = bin;
    }
  }
  g.strokeStyle = ink;
  g.lineWidth = width;
  g.lineJoin = 'round';
  bins.forEach((path, bin) => { if (path) { g.globalAlpha = bin / LEVELS * alpha; g.stroke(path); } });
  g.globalAlpha = 1;
}

/** 前后各 r 个采样的平均，读不到的按 0 算，边缘因此自然收窄。 */
function mean(values: ArrayLike<number>, r: number) {
  const n = values.length, out = new Float64Array(n);
  let sum = 0, count = 0;
  const add = (i: number, sign: number) => { if (i >= 0 && i < n) { sum += sign * (has(values[i]) ? values[i] : 0); count += sign; } };
  for (let i = 0; i < r; i++) add(i, 1);
  for (let i = 0; i < n; i++) { add(i + r, 1); add(i - r - 1, -1); out[i] = sum / count; }
  return out;
}

function fit(canvas: HTMLCanvasElement, W: number, H: number, left = 0) {
  const dpr = Math.min(2, window.devicePixelRatio || 1), w = Math.max(1, Math.round(W)), h = Math.max(1, Math.round(H));
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    Object.assign(canvas.style, { width: `${w}px`, height: `${h}px` });
  }
  canvas.style.left = `${left}px`;
  const g = canvas.getContext('2d')!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  return g;
}

function node(tag: string, attrs: Record<string, string | number>, text?: string) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
  if (text !== undefined) el.textContent = text;
  return el;
}

export function createStream({ box, all, one, bridge, over, rows }: Parts) {
  let geo: Layout | null = null;
  let cursor: number | null = null;
  const states = new Map<string, string | null>(), bridges = new Map<string, Bridge>(), tails = new Map<string, Edge[]>();
  const probe = document.createElement('i');
  const reads = node('g', {});
  probe.hidden = true;
  box.append(probe);
  let inks = new Map<string, string>();
  // 画布不认 CSS 变量，借一个隐藏元素读出当前外观下的实际颜色。
  const inkOf = (color: string) => {
    let ink = inks.get(color);
    if (!ink) { probe.style.color = color; ink = getComputedStyle(probe).color; inks.set(color, ink); }
    return ink;
  };

  function layout(view: StreamView): Layout {
    const { times, lanes, width, start, end } = view, W = box.clientWidth, H = box.clientHeight, n = times.length;
    const step = n > 1 ? (times[n - 1] - times[0]) / (n - 1) : 1, radius = view.live ? Math.max(3, Math.round(16_000 / step)) : 4;
    const smooth = (values: ArrayLike<number>) => mean(mean(values, radius), radius);
    const paths: Path[] = lanes.map(lane => ({ ...lane, avg: smooth(lane.raw), here: smooth(lane.raw.map(v => (has(v) ? 1 : 0))), top: new Float64Array(n), bottom: new Float64Array(n), y: null, tail: [] }));
    let peak = 10;
    for (let i = 0; i < n; i++) peak = Math.max(peak, paths.reduce((sum, path) => sum + path.avg[i], 0));
    const gap = paths.length > 6 ? 3 : 6, high = niceTicks(peak).at(-1)!, scale = Math.max(.1, (H - 36 - gap * (paths.length - 1)) / high);
    for (let i = 0; i < n; i++) {
      let y = H / 2 - (paths.reduce((sum, path) => sum + path.avg[i] * scale + gap * path.here[i], 0) - gap) / 2;
      for (const path of paths) { path.top[i] = y; y += path.avg[i] * scale; path.bottom[i] = y; y += gap * path.here[i]; }
    }
    return { view, W, H, scale, high, radius, x: ts => (ts - start) / Math.max(1, end - start) * width, paths };
  }

  /** 连接桥的两端：左端接历史的最后一刻，右端对准那一行。相邻两束不会交叉。 */
  function reach(G: Layout) {
    const list = [...rows()?.children ?? []] as HTMLElement[], n = G.view.times.length;
    if (G.view.narrow || !list.length || !n) return;
    const origin = box.getBoundingClientRect().top, Ws = G.view.width, length = G.W - Ws - 2;
    const at = new Map(list.map(el => [el.dataset.id, (el.firstElementChild ?? el).getBoundingClientRect()]));
    const limit = Math.min(...list.map(el => el.offsetHeight || 56)) * .6, scale = Math.min(G.scale, limit / Math.max(1, ...G.paths.map(path => path.rate)));
    const back = Math.min(6, n - 1), run = Math.max(1, Ws - G.x(G.view.times[n - 1 - back]));
    const floor = new Float64Array(BEND + 1).fill(-1e9);
    const bend = (edge: Float64Array, to: number) => {
      const from = edge[n - 1], slope = clamp((from - edge[n - 1 - back]) / run, -1.1, 1.1) * length;
      return (u: number) => from * (1 + 2 * u) * (1 - u) ** 2 + slope * u * (1 - u) ** 2 + to * u * u * (3 - 2 * u);
    };
    for (const path of G.paths) {
      const rect = at.get(path.id);
      if (!rect) continue;
      path.y = rect.top + rect.height / 2 - origin;
      if (!has(path.raw[n - 1])) continue;
      const half = path.rate * scale / 2, top = bend(path.top, path.y - half), bottom = bend(path.bottom, path.y + half);
      path.tail = [[Ws, path.top[n - 1], path.bottom[n - 1]]];
      for (let j = 1; j <= BEND; j++) {
        const u = j / BEND, up = Math.max(top(u), floor[j] + 1), down = Math.max(up, bottom(u));
        floor[j] = down;
        path.tail.push([Ws + u * length, up, down]);
      }
      tails.set(path.id, path.tail);
    }
  }

  function paintBridges() {
    if (!geo) return;
    const { view, W, H, paths } = geo;
    bridge.style.display = view.narrow ? 'none' : '';
    if (view.narrow) return;
    const g = fit(bridge, Math.max(2, W - view.width), H, view.width);
    g.save();
    g.translate(-view.width, 0);
    for (const path of paths) {
      if (path.state === null) continue;
      const ink = inkOf(path.color), alpha = view.focus && view.focus !== path.id ? .34 : 1, width = view.focus === path.id ? 1.4 : 1.1, moving = bridges.get(path.id);
      if (moving) {
        const tail = moving.grow && path.tail.length ? path.tail : moving.tail, at = (tail.length - 1) * clamp(moving.p, 0, 1), i = Math.floor(at);
        if (tail.length < 2 || moving.p <= .005) continue;
        const part = tail.slice(0, i + 1), a = tail[i], b = tail[i + 1];
        // 线头落在两段之间，按比例补一小段，长出来的过程才连续。
        if (b) part.push([a[0] + (b[0] - a[0]) * (at - i), a[1] + (b[1] - a[1]) * (at - i), a[2] + (b[2] - a[2]) * (at - i)]);
        threads(g, part, ink, width, alpha);
      } else if (path.state === 'running' || path.state === 'disconnected') threads(g, path.tail, ink, width, alpha);
      else if (path.state === 'starting' && path.y !== null) {
        // 还在加载，不画进度，只留一截虚线。
        g.globalAlpha = alpha;
        g.strokeStyle = ink;
        g.lineWidth = 1.5;
        g.setLineDash([3, 5]);
        g.beginPath();
        g.moveTo(view.width + (W - view.width) * .45, path.y);
        g.lineTo(W - 2, path.y);
        g.stroke();
        g.setLineDash([]);
      }
    }
    g.restore();
  }

  /** 启动时线从左往右接上，停止时沿原路收回。中途反过来就从当前位置接着走。 */
  function connect(id: string, grow: boolean) {
    const before = bridges.get(id), from = before?.p ?? (grow ? 0 : 1), to = grow ? 1 : 0, tail = tails.get(id) ?? before?.tail ?? [];
    before?.run?.cancel();
    if (!grow && tail.length < 2) { bridges.delete(id); return; }
    const now: Bridge = { p: from, grow, tail };
    bridges.set(id, now);
    now.run = tween(Math.max(80, TURN_MS * Math.max(.25, Math.abs(to - from))), p => {
      now.p = from + (to - from) * p;
      paintBridges();
    }, () => {
      if (bridges.get(id) === now) bridges.delete(id);
      if (!grow) tails.delete(id);
      paintBridges();
    }, ease.flow);
  }
  function follow(paths: Path[]) {
    for (const { id, state } of paths) {
      const was = states.get(id);
      states.set(id, state);
      if (was === undefined || was === state) continue;
      if (state === 'failed') { bridges.get(id)?.run?.cancel(); bridges.delete(id); tails.delete(id); }
      else if (state === 'running') connect(id, true);
      else if (was === 'running' && state === 'stopped') connect(id, false);
    }
  }

  function overlay(G: Layout) {
    const { view, W, H } = G, unit = niceTicks(G.high)[1], y = H - 4, left = view.narrow ? view.width + 8 : view.gutter, middle = y - unit * G.scale / 2;
    const step = view.times.length > 1 ? (view.times.at(-1)! - view.times[0]) / (view.times.length - 1) : 0;
    const out = [
      node('path', { class: 'scale', d: `M${left + 6} ${p1(y - unit * G.scale)}h-6V${y}h6` }),
      node('text', { x: left + 12, y: p1(middle - 4) }, view.narrow ? tok(unit) : `${tok(unit)} tok/s`),
      node('text', { class: 'sub', x: left + 12, y: p1(middle + 13) }, view.narrow ? 'tok/s' : t('streamAverage', { span: span((G.radius * 2 + 1) * step) })),
    ];
    // 停止的圆圈和故障的叉画在最上层，聚焦别人时也不变淡。
    if (!view.narrow) for (const path of G.paths) {
      if (path.y === null) continue;
      const x = p1(W - 8), at = p1(path.y);
      if (path.state === 'failed') out.push(node('path', { class: 'failed-mark', d: `M${x - 4} ${at - 4}L${x + 4} ${at + 4}M${x + 4} ${at - 4}L${x - 4} ${at + 4}` }));
      else if (path.state === 'stopped') out.push(node('circle', { class: 'stopped-mark', cx: x, cy: at, r: 3.5 }));
    }
    over.replaceChildren(...out, reads);
    read(cursor);
  }

  /** 在指针所在的时刻，把读数写在每一束中间。太薄的束不写，聚焦的那一束总是写。 */
  function read(ts: number | null) {
    cursor = ts;
    const out: Element[] = [];
    if (geo && ts !== null) {
      const { view, H, paths, x } = geo, i = view.times.findIndex(time => time >= ts), at = p1(x(ts)), flip = at > view.width - 60;
      if (view.narrow) out.push(node('path', { class: 'scale', d: `M${at} 8V${H}` }));
      if (i >= 0) for (const path of paths) {
        const mine = path.id === view.focus;
        if (!has(path.raw[i]) || view.focus && !mine || path.bottom[i] - path.top[i] < 11 && !mine) continue;
        out.push(node('text', { x: at + (flip ? -8 : 8), y: p1((path.top[i] + path.bottom[i]) / 2 + 4.5), 'text-anchor': flip ? 'end' : 'start' }, tok(path.raw[i])));
      }
    }
    reads.replaceChildren(...out);
  }

  /** 行的高度变了，只重算连接桥。 */
  function remeasure() {
    if (!geo) return;
    reach(geo);
    paintBridges();
    overlay(geo);
  }

  return {
    read, remeasure,
    paint(view: StreamView, recolor: boolean) {
      if (recolor) inks = new Map();
      if (!box.clientWidth || !box.clientHeight || !view.width) return;
      const G = geo = layout(view), n = view.times.length;
      reach(G);
      follow(G.paths);
      const g = fit(all, view.width, G.H), top = fit(one, view.width, G.H);
      for (const path of G.paths) {
        const edges: (Edge | null)[] = Array.from({ length: n }, (_, i) => (has(path.raw[i]) ? [G.x(view.times[i]), path.top[i], path.bottom[i]] : null));
        // 最后一个采样离「现在」还差一小段，补到交界处，和连接桥接上。
        const last = edges.at(-1);
        if (last && last[0] < view.width) edges.push([view.width, last[1], last[2]]);
        const ink = inkOf(path.color);
        threads(g, edges, ink, 1.1);
        if (path.id === view.focus) threads(top, edges, ink, 1.4);
      }
      paintBridges();
      overlay(G);
    },
    destroy() {
      for (const { run } of bridges.values()) run?.cancel();
      probe.remove();
    },
  };
}
export type Stream = ReturnType<typeof createStream>;

/*
 * 流线图形与图标（v2）。
 * 1. Stream 去掉右侧 [ 32.5 刻度支架，流线直达右端与运行中模型色块栏对齐，支持聚焦平滑压淡。
 * 2. 新增 Spark（看板双列迷你折线，支持叠加聚焦模型色线）、MetricPlot（展开详图）、TierGlyph（推荐并发流线）。
 */
(function (root) {
  'use strict';
  const { h } = preact, { useRef, useLayoutEffect } = preactHooks;
  const { clamp, mix, value, still, rate, onChange, TURN } = Motion;
  const ok = Number.isFinite;

  const PATHS = {
    down: 'M4 6l4 4 4-4', right: 'M6 4l4 4-4 4', left: 'M10 3.5L5.5 8l4.5 4.5', more: 'M3.4 8h.01M8 8h.01M12.6 8h.01',
    check: 'M3 8.6l3.2 3.2L13 4.6', cross: 'M4 4l8 8M12 4l-8 8', alert: 'M8 2.8v6.4M8 12.8v.1',
    settings: 'M2 4.8h6.2M12 4.8h2M2 11.2h2M7.8 11.2H14M10.1 2.9a1.9 1.9 0 1 1 0 3.8 1.9 1.9 0 0 1 0-3.8M5.9 9.3a1.9 1.9 0 1 1 0 3.8 1.9 1.9 0 0 1 0-3.8',
    ops: 'M2.5 3.4a.9.9 0 0 1 .9-.9h3.2a.9.9 0 0 1 .9.9v3.2a.9.9 0 0 1-.9.9H3.4a.9.9 0 0 1-.9-.9zM8.5 3.4a.9.9 0 0 1 .9-.9h3.2a.9.9 0 0 1 .9.9v3.2a.9.9 0 0 1-.9.9H9.4a.9.9 0 0 1-.9-.9zM2.5 9.4a.9.9 0 0 1 .9-.9h3.2a.9.9 0 0 1 .9.9v3.2a.9.9 0 0 1-.9.9H3.4a.9.9 0 0 1-.9-.9zM11 8.6v4.8M8.6 11h4.8',
    restart: 'M12.5 8a4.5 4.5 0 1 1-1.4-3.3M12.6 2.6v2.6H10', stop: 'M4.5 4.5h7v7h-7z', play: 'M5.4 3.7l6.8 4.3-6.8 4.3z',
    gpu: 'M1.6 2.8v10.4M1.6 4.6h11.6a1 1 0 0 1 1 1v4.6a1 1 0 0 1-1 1H1.6M4.6 11.2v1.8M8.2 11.2v1.8M9.8 6a1.9 1.9 0 1 1 0 3.8 1.9 1.9 0 0 1 0-3.8',
    find: 'M7 2.6a4.4 4.4 0 1 1 0 8.8 4.4 4.4 0 0 1 0-8.8M10.3 10.3l3.2 3.2', broken: 'M1.5 8h3.6M7 8h2M10.9 8h3.6',
    menu: 'M4 6 L12 6 L8 11 Z', plus: 'M8 3v10M3 8h10',
    edit: 'M10.9 3l2.1 2.1-7.4 7.4-2.7.6.6-2.7zM9.4 4.5l2.1 2.1',
    copy: 'M6 5.5V3.5a1 1 0 0 1 1-1h5.5a1 1 0 0 1 1 1V9a1 1 0 0 1-1 1h-2M3.5 6H9a1 1 0 0 1 1 1v5.5a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1',
    up: 'M8 12.8V3.5M4.2 7.2L8 3.4l3.8 3.8', downArrow: 'M8 3.2v9.3M4.2 8.8L8 12.6l3.8-3.8',
    sliders: 'M2.5 5h11M2.5 11h11M6 3.2v3.6M10.5 9.2v3.6',
  };
  function Icon({ name, size = 16, cls }) {
    const ring = name === 'trying', solid = ['more', 'menu'].includes(name);
    const ref = useRef(null);
    useLayoutEffect(() => {
      if (!ring) return;
      const start = performance.now();
      return visibleLoop(ref.current, now => { ref.current.style.transform = `rotate(${still() ? 0 : ((now - start) / rate() % 1040) * 360 / 1040}deg)`; });
    }, [ring]);
    if (['left', 'right', 'down', 'edit', 'menu', 'more'].includes(name)) size = 16;
    return h('svg', { ref, 'data-icon': name, class: cls, width: size, height: size, viewBox: ring ? '0 0 12 12' : '0 0 16 16', fill: solid ? 'currentColor' : 'none', stroke: solid ? 'none' : 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' },
      name === 'more' ? [3.4, 8, 12.6].map(cx => h('circle', { cx, cy: 8, r: 1 })) : h('path', { d: ring ? 'M10.5 6A4.5 4.5 0 1 1 6 1.5' : PATHS[name] }));
  }
  function visibleLoop(el, paint) {
    let frame;
    const layer = el.closest('.layer');
    const tick = now => {
      cancelAnimationFrame(frame);
      const r = el.getBoundingClientRect(), b = layer?.getBoundingClientRect();
      if (!el.isConnected || document.hidden || el.closest('.rest,[inert]') || b && (r.top >= b.bottom || r.bottom <= b.top)) return;
      paint(now); if (!still()) frame = requestAnimationFrame(tick);
    };
    const start = () => tick(performance.now());
    const watch = new MutationObserver(start);
    if (layer) watch.observe(layer, { attributes: true, attributeFilter: ['class', 'inert'] });
    const off = onChange(start); layer?.addEventListener('scroll', start); document.addEventListener('visibilitychange', start); start();
    return () => { cancelAnimationFrame(frame); off(); watch.disconnect(); layer?.removeEventListener('scroll', start); document.removeEventListener('visibilitychange', start); };
  }
  function Axis({ end, rangeMs, offline, cls = 'axis' }) {
    if (!end) return null;
    const first = end - rangeMs, cross = new Date(first).toDateString() !== new Date(end).toDateString();
    const label = t => { const d = new Date(t); return offline && cross ? `${d.getMonth() + 1}月${d.getDate()}日\n${Data.clock(t)}` : Data.clock(t); };
    return h('div', { class: cls }, h('span', null, label(first)), !cross && cls === 'stream-axis' && h('span', null, Data.clock(end - rangeMs / 2)), h('span', null, offline ? label(end) : '现在'));
  }

  const Brand = ({ size = 20, mono }) => h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
    h('path', { fill: mono ? 'currentColor' : '#A79CFF', d: 'M3.02 10.54C4.71 9.51 6.64 8.91 8.78 8.91S13.93 10.97 16.5 10.97S19.51 10.63 20.9 10.11A9.1 9.1 0 1 1 3.02 10.54Z', opacity: mono ? .42 : 1 }),
    h('path', { fill: mono ? 'currentColor' : '#5B67F0', d: 'M3.1 13.89C4.71 12.86 6.64 12.26 8.78 12.26S13.93 14.32 16.5 14.32S19.51 13.89 21.01 13.29A9.1 9.1 0 0 1 3.1 13.89Z' }),
    h('path', { stroke: 'currentColor', 'stroke-width': 2.7, 'stroke-linecap': 'round', d: 'M19.6 6.06A9.65 9.65 0 1 1 14.98 2.82' }));

  const Shape = ({ state }) => {
    const p = { fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round' };
    const body = { running: h('circle', { cx: 6, cy: 6, r: 4.2, fill: 'currentColor' }), starting: [h('circle', { cx: 6, cy: 6, r: 3.9, ...p }), h('path', { d: 'M6 2.1a3.9 3.9 0 0 1 0 7.8z', fill: 'currentColor' })], stopped: h('circle', { cx: 6, cy: 6, r: 3.9, ...p }), failed: h('path', { d: 'M2.6 2.6l6.8 6.8M9.4 2.6l-6.8 6.8', ...p, 'stroke-width': 1.9 }), disconnected: h('path', { d: 'M1 6h2.6M5 6h2M8.4 6H11', ...p, 'stroke-width': 1.9 }), unavailable: h('path', { d: 'M2.4 6h7.2', ...p, 'stroke-width': 1.9 }) }[state];
    return h('svg', { class: `shape is-${state}`, width: 12, height: 12, viewBox: '0 0 12 12', 'aria-hidden': 'true' }, body);
  };

  /** 推荐档位前的并发流线小图，根数对应并发槽位数。 */
  function Capacity({ g, name }) {
    const parts = g.legacy ? [['used', g.usedOnly]] : [...g.parts.map(p => [p.id, p.gib]), ['other', g.other]];
    parts.push(['free', Math.max(0, g.total - parts.reduce((sum, p) => sum + p[1], 0))]);
    const host = useRef(null), current = useRef(new Map());
    useLayoutEffect(() => {
      const to = new Map(parts), from = current.current;
      const ids = [...new Set([...to.keys(), ...from.keys()])];
      const bars = ids.map(id => {
        const el = document.createElement('span'); el.dataset.id = id;
        if (['other', 'used', 'free'].includes(id)) el.className = id;
        else el.style.background = partColor(id);
        return el;
      });
      function partColor(id) { return name(id)?.color || [...host.current.children].find(el => el.dataset.id === id)?.style.background || 'var(--soft)'; }
      host.current.replaceChildren(...bars);
      const draw = t => {
        const next = new Map(); ids.forEach((id, i) => {
          const v = mix(from.get(id) || 0, to.get(id) || 0, t); next.set(id, v);
          bars[i].style.flexGrow = v;
          const gap = i === 0 ? 0 : !from.has(id) ? t : !to.has(id) ? 1 - t : 1;
          bars[i].style.marginLeft = gap * 3 + 'px';
          if (t === 1 && !to.has(id)) { bars[i].remove(); next.delete(id); }
        }); current.current = next;
      };
      draw(from.size ? 0 : 1); const run = Motion.tween(from.size ? TURN : 0, draw); return () => run.cancel();
    }, [JSON.stringify(parts)]);
    return h('div', { class: 'track', ref: host });
  }
  function TierGlyph({ n }) {
    const k = clamp(n, 1, 4);
    return h('svg', { class: 'tier-glyph', width: 22, height: 26, 'aria-hidden': 'true' }, Array.from({ length: k }, (_, i) => h('path', { d: `M1 ${13 + (i - (k - 1) / 2) * 6}h20` })));
  }

  function fit(canvas, W, H) {
    const dpr = Math.max(2, Math.min(3, window.devicePixelRatio || 1));
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
      canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
      canvas.style.width = `${W}px`; canvas.style.height = `${H}px`;
    }
    const g = canvas.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    return g;
  }
  const inkCache = new Map();
  function inkOf(host, color, theme) {
    const k = `${theme}|${color}`;
    if (inkCache.has(k)) return inkCache.get(k);
    const probe = document.createElement('i');
    probe.style.cssText = `color:${color};display:none`;
    host.append(probe);
    const ink = getComputedStyle(probe).color;
    probe.remove();
    inkCache.set(k, ink);
    return ink;
  }
  const LEVELS = 6, THREADS = [[0, 0], [1, 1]];
  for (let level = 2; level <= 6; level++) for (let k = 1; k < 2 ** (level - 1); k += 2) THREADS.push([k / 2 ** (level - 1), level]);
  function threads(g, edges, ink, width, alphaMul = 1) {
    const bins = [];
    for (const [at, level] of THREADS) {
      let pen = 0;
      for (let i = 1; i < edges.length; i++) {
        const a = edges[i - 1], b = edges[i];
        if (!a || !b) { pen = 0; continue; }
        const thick = b[2] - b[1];
        const shade = b[3] * (level === 0 ? 1 : level === 1 ? Math.min(1, thick / 3) : clamp((thick / 2 ** (level - 1) - 2.3) / 2, 0, 1) * .86);
        const bin = Math.round(shade * LEVELS);
        if (!bin) { pen = 0; continue; }
        const path = bins[bin] ??= new Path2D();
        if (pen !== bin) path.moveTo(a[0], a[1] + (a[2] - a[1]) * at);
        path.lineTo(b[0], b[1] + thick * at);
        pen = bin;
      }
    }
    g.strokeStyle = ink; g.lineWidth = width; g.lineJoin = 'round';
    bins.forEach((path, bin) => { if (path) { g.globalAlpha = (bin / LEVELS) * alphaMul; g.stroke(path); } });
    g.globalAlpha = 1;
  }
  const mean = (list, r) => list.map((_, i) => { let sum = 0, n = 0; for (let k = Math.max(0, i - r); k <= Math.min(list.length - 1, i + r); k++) { if (ok(list[k])) sum += list[k]; n++; } return sum / n; });
  const soft = list => mean(mean(list, 3), 3);
  const nice = v => { const step = 10 ** Math.floor(Math.log10(Math.max(10, v))); return Math.ceil(v / step * 2) / 2 * step; };

  function Stream({ lanes, focusLane, height, version, shift, theme, label, focusId, end, offline, rangeMs = 900_000 }) {
    const box = useRef(null), canvas = useRef(null), high = useRef(0), slide = useRef(null), at = useRef(0);
    const initial = useRef(true);
    const strengths = useRef(new Map()).current, overlay = useRef(new Map()).current;
    if (focusLane) overlay.set(focusLane.id, focusLane);
    const draw = useRef(null);
    draw.current = () => {
      const W = box.current?.clientWidth, H = parseFloat(box.current?.closest('.stream-wrap')?.style.getPropertyValue('--H')) || height;
      if (!W) return;
      const g = fit(canvas.current, W, H), right = W - 2;
      const list = lanes.map(lane => {
        const raw = [...(lane.past || []), ...lane.series];
        return { id: lane.id, ink: inkOf(box.current, lane.color, theme), raw, avg: soft(raw), here: soft(raw.map(v => (ok(v) ? 1 : 0))) };
      });
      if (!list.length) return;
      const n = list[0].avg.length, extra = n - Data.POINTS, dx = right / (Data.POINTS - 1);
      const peak = Math.max(10, ...list[0].avg.map((_, i) => list.reduce((sum, l) => sum + l.avg[i], 0)));
      if (peak > high.current || peak < high.current * .45) high.current = nice(peak);
      const gap = list.length > 6 ? 3 : 7, scale = Math.max(8, H - 14 - gap * (list.length - 1)) / high.current;
      const edges = list.map(() => []);
      for (let i = 0; i < n; i++) {
        const x = (i - extra) * dx + at.current * 3 * dx;
        let y = H / 2 - (list.reduce((sum, l) => sum + l.avg[i] * scale + gap * l.here[i], 0) - gap) / 2;
        list.forEach((l, k) => {
          const thick = Math.max(l.here[i] > .15 ? 2.2 : 0, l.avg[i] * scale);
          edges[k].push(ok(l.raw[i]) && l.here[i] > 0 ? [x, y, y + thick, Math.min(1, l.here[i] * 3)] : null);
          y += thick + gap * l.here[i];
        });
      }
      g.save(); g.beginPath(); g.rect(0, 0, right + 1.5, H); g.clip();
      list.forEach((l, k) => {
        const v = strengths.get(l.id);
        threads(g, edges[k], l.ink, 1.1 + .2 * (v?.line.now || 0), mix(.24, 1, v?.alpha.now ?? 1));
      });
      for (const [id, lane] of overlay) {
        const raw = [...(lane.past || []), ...lane.series];
        const over = soft(raw).map((v, i) => {
          const thickness = Math.max(2.2, v * scale);
          return ok(raw[i]) ? [(i - (raw.length - Data.POINTS) + at.current * 3) * dx, H / 2 - thickness / 2, H / 2 + thickness / 2, 1] : null;
        });
        threads(g, over, inkOf(box.current, lane.color, theme), 1.3, strengths.get(id)?.alpha.now || 0);
      }
      g.restore();
    };
    useLayoutEffect(() => {
      for (const lane of [...lanes, ...overlay.values()]) {
        const id = lane.id, chosen = id === focusId;
        const alpha = overlay.has(id) ? Number(chosen) : Number(!focusId || chosen);
        if (!strengths.has(id)) {
          const drawNext = () => draw.current();
          strengths.set(id, { alpha: value(overlay.has(id) && strengths.size && !initial.current ? 0 : alpha, drawNext), line: value(+chosen, drawNext) });
        }
        const v = strengths.get(id);
        if (v.alpha.goal !== alpha) v.alpha.go(alpha, 180, () => { if (!alpha && overlay.has(id)) overlay.delete(id); });
        if (v.line.goal !== +chosen) v.line.go(+chosen, 180);
      }
      initial.current = false; draw.current();
    }, [version, height, theme, lanes.map(l => l.id).join(), focusId, rangeMs]);
    const seen = useRef(shift);
    useLayoutEffect(() => {
      if (seen.current === shift) return;
      seen.current = shift;
      slide.current ??= value(0, v => { at.current = v; draw.current?.(); });
      slide.current.set(1); slide.current.go(0, TURN);
    }, [shift]);
    useLayoutEffect(() => {
      document.fonts?.ready.then(() => box.current && draw.current());
      const watch = new ResizeObserver(() => draw.current());
      watch.observe(box.current);
      return () => { watch.disconnect(); slide.current?.stop(); strengths.forEach(v => { v.line.stop(); v.alpha.stop(); }); };
    }, []);
    return h('div', { class: 'stream-canvas', ref: box, role: 'img', 'aria-label': label },
      h('canvas', { ref: canvas, style: { height: `${height}px` } }),
      h(Axis, { cls: 'stream-axis', end, offline, rangeMs }));
  }

  /* ---------- 迷你折线（对照网页第二张图） ---------- */
  function sparkPath(values, lo, hi, W, H) {
    if (!values || !values.length) return '';
    const span = Math.max(.001, hi - lo);
    const y = v => (1 - (v - lo) / span) * (H - 6) + 3;
    let d = '', pen = false;
    values.forEach((v, i) => {
      if (!ok(v)) { pen = false; return; }
      const x = (i / Math.max(1, values.length - 1)) * W;
      d += `${pen ? 'L' : 'M'}${x.toFixed(1)} ${y(v).toFixed(2)}`;
      pen = true;
    });
    return d.replace(/M([^MLZ]+)(?=M|$)/g, 'M$1h.01');
  }
  function Spark({ series, focusSeries, focusColor, focusId }) {
    const hi = Math.max(1, ...series.filter(ok), ...(focusSeries || []).filter(ok)) * 1.08;
    const mainD = sparkPath(series, 0, hi, 180, 30);
    const svg = useRef(null), state = useRef({ id: focusId, q: +!!focusId, a: +!!focusId }).current;
    const focusD = focusSeries ? sparkPath(focusSeries, 0, hi, 180, 30) : '';
    useLayoutEffect(() => {
      const el = svg.current, group = el.querySelector('g');
      const paint = (q, a) => {
        state.q = q; state.a = a; el.style.setProperty('--q', q);
        group.style.opacity = a;
        el.querySelector('.spark-gap')?.setAttribute('opacity', 1 - q);
      };
      const put = () => { group.lastElementChild.style.stroke = focusColor || ''; for (const line of group.children) line.setAttribute('d', focusD); };
      if (state.id === focusId) { if (focusId && !state.switching) put(); paint(state.q, state.a); return; }
      state.run?.cancel();
      const swap = !!state.id && !!focusId, from = state.q, old = state.a;
      state.id = focusId; state.switching = swap;
      if (focusId && !swap) put();
      state.run = Motion.tween(180, t => {
        if (state.switching && t >= .4) { put(); state.switching = false; }
        paint(mix(from, +!!focusId, Motion.ease.flow(t)), swap ? (t < .4 ? old * (1 - Motion.ease.flow(t / .4)) : Motion.ease.flow((t - .4) / .6)) : mix(old, +!!focusId, Motion.ease.flow(t)));
      }, () => { if (!focusId) put(); }, Motion.ease.linear);
    }, [focusId, focusD]);
    useLayoutEffect(() => () => state.run?.cancel(), []);
    return h('svg', { ref: svg, class: 'spark', viewBox: '0 0 180 30', preserveAspectRatio: 'none', 'aria-hidden': 'true' },
      h('path', { class: 'spark-base', d: 'M0 29.5H180' }),
      mainD && h('path', { class: 'spark-main', d: mainD, 'stroke-dasharray': '4 3', 'stroke-dashoffset': 0 }),
      mainD && h('path', { class: 'spark-main spark-gap', d: mainD, 'stroke-dasharray': '3 4', 'stroke-dashoffset': 3 }),
      h('g', null, h('path', { class: 'isolate' }), h('path', { class: 'spark-focus' })));
  }

  /* ---------- 指标展开详图 ---------- */
  function MetricPlot({ breakdown, unit, end, offline, rangeMs = 900_000 }) {
    const W = 320, H = 84;
    const all = breakdown.flatMap(b => b.series || []).filter(ok);
    const lo = all.length ? Math.min(0, ...all) : 0;
    const hi = all.length ? Math.max(lo + 1, ...all) * 1.1 : 1;
    const mid = (lo + hi) / 2;
    const fmtTick = v => {
      if (unit === '%') return `${Math.round(v)}%`;
      if (unit === 'GiB') return `${v.toFixed(1)}`;
      if (unit === 'ms' && v >= 1000) return `${(v / 1000).toFixed(1)}s`;
      return String(Math.round(v));
    };
    return h('div', { class: 'mexp-plot' },
      h('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', height: H, fill: 'none', 'aria-hidden': 'true' },
        [4, H / 2, H - 3].map((yy, i) => h('path', { key: i, class: 'grid', d: `M0 ${yy}H${W}` })),
        breakdown.map(b => {
          const d = sparkPath(b.series, lo, hi, W, H);
          return d && h('path', { key: b.id, class: 'mexp-curve', style: { stroke: b.color }, d });
        })),
      h('div', { class: 'mexp-ticks' }, h('span', null, fmtTick(hi)), h('span', null, fmtTick(mid)), h('span', null, fmtTick(lo))),
      h(Axis, { end, offline, rangeMs }));
  }

  /* ---------- 详情九股流线、下载流线、单卡曲线 ---------- */
  const LINES = 9, RW = 720;
  function Ribbon({ series, color, live, height = 78, version }) {
    const paths = useRef([]), dot = useRef(null), open = useRef(live ? 1 : 0), run = useRef(null), draw = useRef(null);
    const list = mean(series, 1), H = height, MID = H / 2;
    draw.current = () => {
      const n = list.length, peak = Math.max(1, ...list);
      paths.current.forEach((path, i) => {
        const at = i / (LINES - 1) - .5;
        let d = '', px, py;
        for (let k = 0; k < n; k++) {
          const u = k / (n - 1), tail = clamp((u - .84) / .16, 0, 1), keep = 1 - tail * tail * (3 - 2 * tail) * (1 - open.current);
          const x = u * RW, y = MID + Math.sin(u * 7.3 + 1) * 3.2 * keep + at * (1.5 + list[k] / peak * (H - 13)) * keep;
          if (!ok(series[k])) { px = undefined; continue; }
          if (px === undefined) d += `M${x.toFixed(1)} ${y.toFixed(2)}`;
          else { const m = ((px + x) / 2).toFixed(1); d += `C${m} ${py.toFixed(2)} ${m} ${y.toFixed(2)} ${x.toFixed(1)} ${y.toFixed(2)}`; }
          px = x; py = y;
        }
        path?.setAttribute('d', d);
      });
      if (!dot.current) return;
      dot.current.style.top = `calc(${((MID + Math.sin(8.3) * 3.2 * open.current) / H * 100).toFixed(2)}% - 4px)`;
      dot.current.classList.toggle('off', open.current < .5);
    };
    useLayoutEffect(() => { draw.current(); }, [version, height]);
    useLayoutEffect(() => {
      run.current ??= value(open.current, v => { open.current = v; draw.current?.(); });
      if (run.current.goal !== (live ? 1 : 0)) run.current.go(live ? 1 : 0, TURN);
    }, [live]);
    useLayoutEffect(() => () => run.current?.stop(), []);
    return h('div', { class: 'ribbon', style: { '--c': color, height: `${height}px` } },
      h('svg', { viewBox: `0 0 ${RW} ${H}`, preserveAspectRatio: 'none', fill: 'none', 'aria-hidden': 'true' }, Array.from({ length: LINES }, (_, i) =>
        h('path', { key: i, ref: el => { paths.current[i] = el; }, 'vector-effect': 'non-scaling-stroke', 'stroke-opacity': i === 0 || i === LINES - 1 ? 1 : .48 }))),
      h('i', { ref: dot, class: 'ribbon-now' }));
  }

  const POUR = 7, smooth = v => { const t = clamp(v, 0, 1); return t * t * (3 - 2 * t); };
  function Pour({ p, calm, label, tall = 32 }) {
    const box = useRef(null), paths = useRef([]), rest = useRef(null), dot = useRef(null), glint = useRef(null), fold = useRef(null);
    const s = useRef({ at: p, amp: .6, t: 0, fold: calm ? 1 : 0, last: p, when: performance.now(), rate: 0, fast: 0 }).current;
    const paint = useRef(null);
    s.goal = p; s.calm = calm;
    paint.current = () => {
      const W = box.current?.getBoundingClientRect().width || box.current?.clientWidth;
      if (!W) return;
      const head = 4 + (W - 8) * s.at, mid = tall / 2, open = s.amp * (1 - s.fold), end = Math.max(2, Math.ceil(head / 5)), kAmp = tall / 32;
      for (let i = 0; i < POUR; i++) {
        let d = '';
        for (let k = 0; k <= end; k++) {
          const x = head * k / end, env = open * smooth(x / 30) * smooth((head - x) / 46);
          const y = mid + env * kAmp * ((i / (POUR - 1) - .5) * 23 * (.64 + .36 * Math.sin(x * .045 - s.t * 2.6)) + Math.sin(x * .07 - s.t * 3.4) * 1.8);
          d += `${k ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(2)}`;
        }
        paths.current[i]?.setAttribute('d', d);
      }
      rest.current.setAttribute('d', head < W - 5 ? `M${(head + 5).toFixed(1)} ${mid}H${W}` : 'M0 0');
      dot.current.setAttribute('cx', head.toFixed(1)); dot.current.style.opacity = 1 - s.fold;
      const run = (s.t * 1.1 % 1.35) * W, tail = clamp(run - 44, 0, W);
      glint.current.setAttribute('d', still() ? `M0 ${mid}H${W}` : `M${tail.toFixed(1)} ${mid}H${clamp(run, 0, W).toFixed(1)}`); glint.current.style.opacity = still() ? 0 : s.fold;
    };
    useLayoutEffect(() => {
      const now = performance.now(), gone = now - s.when;
      if (p > s.last && gone > 0) { s.rate = mix(s.rate, (p - s.last) / gone, .35); s.fast = Math.max(s.fast * .99, s.rate); s.when = now; }
      s.last = p;
      if (still()) { Object.assign(s, { at: p, amp: .8, t: 0, fold: calm ? 1 : 0 }); paint.current(); }
    }, [p, calm]);
    useLayoutEffect(() => {
      fold.current ??= value(s.fold, v => { s.fold = v; paint.current(); });
      if (fold.current.goal !== (calm ? 1 : 0)) fold.current.go(calm ? 1 : 0, TURN);
    }, [calm]);
    useLayoutEffect(() => {
      let last = performance.now();
      const off = visibleLoop(box.current, now => {
        const dt = Math.min(.05, (now - last) / 1000) / rate(); last = now;
        const lively = now - s.when > 700 * rate() ? .18 : s.fast ? clamp(.28 + .72 * s.rate / s.fast, .28, 1) : .6;
        if (still()) Object.assign(s, { at: s.goal, amp: .8, t: 0, fold: s.calm ? 1 : 0 });
        else { s.t += dt; s.at += (s.goal - s.at) * (1 - Math.exp(-dt / .14)); s.amp += (lively - s.amp) * (1 - Math.exp(-dt / .22)); }
        paint.current();
      });
      const watch = new ResizeObserver(() => paint.current()); watch.observe(box.current);
      return () => { off(); watch.disconnect(); fold.current?.stop(); };
    }, []);
    return h('span', { class: 'pour', style: { height: `${tall}px` }, ref: box, role: 'progressbar', 'aria-label': label, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': calm ? undefined : Math.floor(p * 100) },
      h('svg', { height: tall, fill: 'none', 'aria-hidden': 'true' },
        h('path', { ref: rest, class: 'rest-line' }),
        Array.from({ length: POUR }, (_, i) => h('path', { key: i, ref: el => { paths.current[i] = el; }, 'stroke-opacity': i === 0 || i === POUR - 1 ? 1 : .5 })),
        h('path', { ref: glint, class: 'glint' }),
        h('circle', { ref: dot, r: 3.2, cy: tall / 2 })));
  }

  function Line({ values, low, high, limit, height = 80 }) {
    const y = v => (1 - (v - low) / (high - low)) * (height - 6) + 3;
    let d = '', pen = false;
    values.forEach((v, i) => {
      if (!ok(v)) { pen = false; return; }
      d += `${pen ? 'L' : 'M'}${(i / (values.length - 1) * RW).toFixed(1)} ${y(clamp(v, low, high)).toFixed(2)}`;
      pen = true;
    });
    return h('svg', { class: 'line', viewBox: `0 0 ${RW} ${height}`, preserveAspectRatio: 'none', height, fill: 'none', 'aria-hidden': 'true' },
      [low, (low + high) / 2, high].map(v => h('path', { key: v, class: 'grid', d: `M0 ${y(v)}H${RW}` })),
      limit && limit < high && h('path', { class: 'limit', d: `M0 ${y(limit)}H${RW}` }),
      h('path', { class: 'curve', d }));
  }

  root.Strands = { Capacity, Axis, Icon, Brand, Shape, TierGlyph, Stream, Spark, MetricPlot, Ribbon, Line, Pour, mix };
})(window);

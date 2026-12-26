/*
 * 流线图形和图标。画法照网页：stream.ts 的分层补线，Strands.tsx 的九根线。
 * 线的根数、厚度和断点都对应真实数值，不做纯装饰。
 */
(function (root) {
  'use strict';
  const { h } = preact, { useRef, useLayoutEffect, useEffect } = preactHooks;
  const { clamp, mix, value, still, rate, onChange, TURN } = Motion;
  const ok = Number.isFinite;

  /* ---------- 图标，16 格、1.5 圆头线，沿用 web/src/components/Icon.tsx，后四个是手机新增的 ---------- */
  const PATHS = {
    down: 'M4 6l4 4 4-4', right: 'M6 4l4 4-4 4', left: 'M10 3.5L5.5 8l4.5 4.5', more: 'M3.4 8h.01M8 8h.01M12.6 8h.01', check: 'M3 8.6l3.2 3.2L13 4.6', cross: 'M4 4l8 8M12 4l-8 8', alert: 'M8 2.8v6.4M8 12.8v.1',
    settings: 'M2 4.8h6.2M12 4.8h2M2 11.2h2M7.8 11.2H14M10.1 2.9a1.9 1.9 0 1 1 0 3.8 1.9 1.9 0 0 1 0-3.8M5.9 9.3a1.9 1.9 0 1 1 0 3.8 1.9 1.9 0 0 1 0-3.8',
    restart: 'M12.5 8a4.5 4.5 0 1 1-1.4-3.3M12.6 2.6v2.6H10', stop: 'M4.5 4.5h7v7h-7z',
    gpu: 'M1.6 2.8v10.4M1.6 4.6h11.6a1 1 0 0 1 1 1v4.6a1 1 0 0 1-1 1H1.6M4.6 11.2v1.8M8.2 11.2v1.8M9.8 6a1.9 1.9 0 1 1 0 3.8 1.9 1.9 0 0 1 0-3.8',
    find: 'M7 2.6a4.4 4.4 0 1 1 0 8.8 4.4 4.4 0 0 1 0-8.8M10.3 10.3l3.2 3.2', broken: 'M1.5 8h3.6M7 8h2M10.9 8h3.6', dots: 'M3.4 8h.01M8 8h.01M12.6 8h.01',
  };
  const Icon = ({ name, size = 16, cls }) => h('svg', { class: cls, width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'stroke-width': name === 'dots' || name === 'more' ? 2 : 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' }, h('path', { d: PATHS[name] }));
  /** 圆环里的水面，和网站图标是同一个图形。 */
  const Brand = ({ size = 20, mono }) => h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': 'true' },
    h('path', { fill: mono ? 'currentColor' : '#A79CFF', d: 'M3.02 10.54C4.71 9.51 6.64 8.91 8.78 8.91S13.93 10.97 16.5 10.97S19.51 10.63 20.9 10.11A9.1 9.1 0 1 1 3.02 10.54Z', opacity: mono ? .42 : 1 }),
    h('path', { fill: mono ? 'currentColor' : '#5B67F0', d: 'M3.1 13.89C4.71 12.86 6.64 12.26 8.78 12.26S13.93 14.32 16.5 14.32S19.51 13.89 21.01 13.29A9.1 9.1 0 0 1 3.1 13.89Z' }),
    h('path', { stroke: 'currentColor', 'stroke-width': 2.7, 'stroke-linecap': 'round', d: 'M19.6 6.06A9.65 9.65 0 1 1 14.98 2.82' }));
  /** 六种状态各有自己的形状，不靠颜色分辨。 */
  const Shape = ({ state }) => {
    const p = { fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round' };
    const body = { running: h('circle', { cx: 6, cy: 6, r: 4.2, fill: 'currentColor' }), starting: [h('circle', { cx: 6, cy: 6, r: 3.9, ...p }), h('path', { d: 'M6 2.1a3.9 3.9 0 0 1 0 7.8z', fill: 'currentColor' })], stopped: h('circle', { cx: 6, cy: 6, r: 3.9, ...p }), failed: h('path', { d: 'M2.6 2.6l6.8 6.8M9.4 2.6l-6.8 6.8', ...p, 'stroke-width': 1.9 }), disconnected: h('path', { d: 'M1 6h2.6M5 6h2M8.4 6H11', ...p, 'stroke-width': 1.9 }), unavailable: h('path', { d: 'M2.4 6h7.2', ...p, 'stroke-width': 1.9 }) }[state];
    return h('svg', { class: `shape is-${state}`, width: 12, height: 12, viewBox: '0 0 12 12', 'aria-hidden': 'true' }, body);
  };

  /* ---------- 画布 ---------- */
  function fit(canvas, W, H) {
    const dpr = Math.max(2, Math.min(3, window.devicePixelRatio || 1));
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) { canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr); canvas.style.width = `${W}px`; canvas.style.height = `${H}px`; }
    const g = canvas.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    return g;
  }
  function inkOf(host, color) {
    const probe = document.createElement('i');
    probe.style.cssText = `color:${color};display:none`;
    host.append(probe);
    const ink = getComputedStyle(probe).color;
    probe.remove();
    return ink;
  }
  /* 每一层在上一层的两条线中间再加一条，束变厚时线从中间长出来，原有的不挪位置。 */
  const LEVELS = 6, THREADS = [[0, 0], [1, 1]];
  for (let level = 2; level <= 6; level++) for (let k = 1; k < 2 ** (level - 1); k += 2) THREADS.push([k / 2 ** (level - 1), level]);
  function threads(g, edges, ink, width) {
    const bins = [];
    for (const [at, level] of THREADS) {
      let pen = 0;
      for (let i = 1; i < edges.length; i++) {
        const a = edges[i - 1], b = edges[i];
        if (!a || !b) { pen = 0; continue; }
        const thick = b[2] - b[1];
        const shade = b[3] * (level === 0 ? 1 : level === 1 ? Math.min(1, thick / 3) : clamp((thick / 2 ** (level - 1) - 2.3) / 2, 0, 1) * .86), bin = Math.round(shade * LEVELS);
        if (!bin) { pen = 0; continue; }
        const path = bins[bin] ??= new Path2D();
        if (pen !== bin) path.moveTo(a[0], a[1] + (a[2] - a[1]) * at);
        path.lineTo(b[0], b[1] + thick * at);
        pen = bin;
      }
    }
    g.strokeStyle = ink; g.lineWidth = width; g.lineJoin = 'round';
    bins.forEach((path, bin) => { if (path) { g.globalAlpha = bin / LEVELS; g.stroke(path); } });
    g.globalAlpha = 1;
  }
  const mean = (list, r) => list.map((_, i) => { let sum = 0, n = 0; for (let k = Math.max(0, i - r); k <= Math.min(list.length - 1, i + r); k++) { if (ok(list[k])) sum += list[k]; n++; } return sum / n; });
  /* 和网页一样平均两遍，读不到的按 0 算，一束的两头因此慢慢收成尖。 */
  const soft = list => mean(mean(list, 3), 3);
  const nice = v => { const step = 10 ** Math.floor(Math.log10(Math.max(10, v))); return Math.ceil(v / step * 2) / 2 * step; };

  /**
   * 看板的生成吞吐：每个实例一束，厚度就是吞吐。30 秒接一段，整体左移，「现在」固定在右端。
   * version 变一次就重画一次；shift 变一次，说明刚接上 3 个新点。
   */
  function Stream({ lanes, height, version, shift, theme, label }) {
    const box = useRef(null), canvas = useRef(null), high = useRef(0), slide = useRef(null), at = useRef(0);
    const draw = useRef(null);
    draw.current = () => {
      const W = box.current.clientWidth, H = height;
      if (!W) return;
      const g = fit(canvas.current, W, H), right = W - 46;
      const list = lanes.map(lane => { const raw = [...(lane.past || []), ...lane.series]; return { ink: inkOf(box.current, lane.color), avg: soft(raw), here: soft(raw.map(v => (ok(v) ? 1 : 0))) }; });
      if (!list.length) return;
      const n = list[0].avg.length, extra = n - Data.POINTS, dx = right / (Data.POINTS - 1);
      const peak = Math.max(10, ...list[0].avg.map((_, i) => list.reduce((sum, l) => sum + l.avg[i], 0)));
      if (peak > high.current || peak < high.current * .45) high.current = nice(peak);
      const gap = list.length > 6 ? 3 : 6, scale = Math.max(8, H - 14 - gap * (list.length - 1)) / high.current;
      const edges = list.map(() => []);
      for (let i = 0; i < n; i++) {
        const x = (i - extra) * dx + at.current * 3 * dx;
        // 间隔也跟着慢慢张开，实例开始或停下时，旁边的线缓缓让位，不会挤成一堵墙。
        let y = H / 2 - (list.reduce((sum, l) => sum + l.avg[i] * scale + gap * l.here[i], 0) - gap) / 2;
        list.forEach((l, k) => {
          const thick = l.avg[i] * scale;
          edges[k].push(l.here[i] > 0 ? [x, y, y + thick, Math.min(1, l.here[i] * 3)] : null);
          y += thick + gap * l.here[i];
        });
      }
      g.save(); g.beginPath(); g.rect(0, 0, right + 1.5, H); g.clip();
      list.forEach((l, k) => threads(g, edges[k], l.ink, 1.1));
      g.restore();
      const unit = high.current / 2, tall = unit * scale, ink = inkOf(box.current, 'var(--ink)');
      g.strokeStyle = ink; g.lineWidth = 1.5; g.beginPath();
      g.moveTo(right + 13, H - 4 - tall); g.lineTo(right + 8, H - 4 - tall); g.lineTo(right + 8, H - 4); g.lineTo(right + 13, H - 4); g.stroke();
      g.fillStyle = ink; g.font = `600 12px Hanken, sans-serif`; g.textBaseline = 'middle';
      g.fillText(unit >= 1000 ? `${unit / 1000}K` : String(unit), right + 17, H - 4 - tall / 2);
    };
    useLayoutEffect(() => { draw.current(); }, [version, height, theme, lanes.length]);
    const seen = useRef(shift);
    useLayoutEffect(() => {
      if (seen.current === shift) return;
      seen.current = shift;
      slide.current ??= value(0, v => { at.current = v; draw.current?.(); });
      slide.current.set(1);
      slide.current.go(0, TURN);
    }, [shift]);
    useEffect(() => {
      document.fonts?.ready.then(() => box.current && draw.current());
      const watch = new ResizeObserver(() => draw.current());
      watch.observe(box.current);
      return () => { watch.disconnect(); slide.current?.stop(); };
    }, []);
    const end = Data.now();
    return h('figure', { class: 'stream', ref: box, role: 'img', 'aria-label': label },
      h('canvas', { ref: canvas, style: { height: `${height}px` } }),
      h('figcaption', null, h('span', null, Data.clock(end - 900_000)), h('span', null, Data.clock(end - 450_000)), h('span', null, '现在')));
  }

  /** 详情里的九根线。停止时线尾收成一根，启动后重新张开，只动最近这一小段。 */
  const LINES = 9, W = 720;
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
          const x = u * W, y = MID + Math.sin(u * 7.3 + 1) * 3.2 * keep + at * (1.5 + list[k] / peak * (H - 13)) * keep;
          if (!k) d = `M${x.toFixed(1)} ${y.toFixed(2)}`;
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
    useEffect(() => () => run.current?.stop(), []);
    return h('div', { class: 'ribbon', style: { '--c': color, height: `${height}px` } },
      h('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', fill: 'none', 'aria-hidden': 'true' }, Array.from({ length: LINES }, (_, i) =>
        h('path', { key: i, ref: el => { paths.current[i] = el; }, 'vector-effect': 'non-scaling-stroke', 'stroke-opacity': i === 0 || i === LINES - 1 ? 1 : .48 }))),
      h('i', { ref: dot, class: 'ribbon-now' }));
  }

  /**
   * 下载进度，和看板的流线是同一种线。已下载的部分是七股往前流的细线，在最前端收成一个点，没下载的是一根细线。
   * 线鼓得越开说明下得越快，没有数据进来就慢慢瘪下去。calm 时七股收成一根直线，一小段亮光往前扫，表示正在核对或安装。
   */
  const POUR = 7, TALL = 32, smooth = v => { const t = clamp(v, 0, 1); return t * t * (3 - 2 * t); };
  function Pour({ p, calm, label }) {
    const box = useRef(null), paths = useRef([]), rest = useRef(null), dot = useRef(null), glint = useRef(null), fold = useRef(null);
    const s = useRef({ at: p, amp: .6, t: 0, fold: calm ? 1 : 0, last: p, when: performance.now(), rate: 0, fast: 0 }).current;
    const paint = useRef(null);
    s.goal = p; s.calm = calm;
    paint.current = () => {
      const W = box.current?.clientWidth;
      if (!W) return;
      const head = 4 + (W - 8) * s.at, mid = TALL / 2, open = s.amp * (1 - s.fold), end = Math.max(2, Math.ceil(head / 5));
      for (let i = 0; i < POUR; i++) {
        let d = '';
        for (let k = 0; k <= end; k++) {
          const x = head * k / end, env = open * smooth(x / 30) * smooth((head - x) / 46);
          const y = mid + env * ((i / (POUR - 1) - .5) * 23 * (.64 + .36 * Math.sin(x * .045 - s.t * 2.6)) + Math.sin(x * .07 - s.t * 3.4) * 2 + Math.sin(x * .11 - s.t * 4.2 + i * .9) * 1.1);
          d += `${k ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(2)}`;
        }
        paths.current[i]?.setAttribute('d', d);
      }
      rest.current.setAttribute('d', head < W - 5 ? `M${(head + 5).toFixed(1)} ${mid}H${W}` : 'M0 0');
      dot.current.setAttribute('cx', head.toFixed(1)); dot.current.style.opacity = 1 - s.fold;
      const run = (s.t * 1.1 % 1.35) * W, tail = clamp(run - 44, 0, W); // 亮光扫到头，歇一下再来
      glint.current.setAttribute('d', still() ? `M0 ${mid}H${W}` : `M${tail.toFixed(1)} ${mid}H${clamp(run, 0, W).toFixed(1)}`); glint.current.style.opacity = s.fold;
    };
    useLayoutEffect(() => { // 新数据到了：算出这一小段的快慢
      const now = performance.now(), gone = now - s.when;
      if (p > s.last && gone > 0) { s.rate = mix(s.rate, (p - s.last) / gone, .35); s.fast = Math.max(s.fast * .99, s.rate); s.when = now; }
      s.last = p;
      if (still()) { Object.assign(s, { at: p, amp: .8, t: 0, fold: calm ? 1 : 0 }); paint.current(); }
    }, [p, calm]);
    useLayoutEffect(() => {
      fold.current ??= value(s.fold, v => { s.fold = v; });
      if (fold.current.goal !== (calm ? 1 : 0)) fold.current.go(calm ? 1 : 0, TURN);
    }, [calm]);
    useEffect(() => {
      let frame = 0, last = performance.now();
      const step = now => {
        frame = requestAnimationFrame(step);
        const dt = Math.min(.05, (now - last) / 1000) / rate();
        last = now;
        if (box.current.closest('.rest')) return; // 切到别的画面时不画
        const lively = now - s.when > 700 * rate() ? .1 : s.fast ? clamp(.25 + .75 * s.rate / s.fast, .25, 1) : .6;
        s.t += dt; s.at += (s.goal - s.at) * (1 - Math.exp(-dt / .14)); s.amp += (lively - s.amp) * (1 - Math.exp(-dt / .22));
        paint.current();
      };
      const start = () => { cancelAnimationFrame(frame); last = performance.now(); if (still()) { Object.assign(s, { at: s.goal, amp: .8, t: 0, fold: s.calm ? 1 : 0 }); paint.current(); } else frame = requestAnimationFrame(step); };
      const off = onChange(start), watch = new ResizeObserver(() => paint.current());
      watch.observe(box.current); start();
      return () => { cancelAnimationFrame(frame); off(); watch.disconnect(); fold.current?.stop(); };
    }, []);
    return h('span', { class: 'pour', ref: box, role: 'progressbar', 'aria-label': label, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': calm ? undefined : Math.floor(p * 100) },
      h('svg', { height: TALL, fill: 'none', 'aria-hidden': 'true' }, h('path', { ref: rest, class: 'rest-line' }), Array.from({ length: POUR }, (_, i) => h('path', { key: i, ref: el => { paths.current[i] = el; }, 'stroke-opacity': i === 0 || i === POUR - 1 ? 1 : .5 })), h('path', { ref: glint, class: 'glint' }), h('circle', { ref: dot, r: 3.5, cy: TALL / 2 })));
  }

  /** 显卡的利用率和温度。缺样处断开。 */
  function Line({ values, low, high, limit, height = 80 }) {
    const y = v => (1 - (v - low) / (high - low)) * (height - 6) + 3;
    let d = '', pen = false;
    values.forEach((v, i) => {
      if (!ok(v)) { pen = false; return; }
      d += `${pen ? 'L' : 'M'}${(i / (values.length - 1) * W).toFixed(1)} ${y(clamp(v, low, high)).toFixed(2)}`;
      pen = true;
    });
    return h('svg', { class: 'line', viewBox: `0 0 ${W} ${height}`, preserveAspectRatio: 'none', height, fill: 'none', 'aria-hidden': 'true' },
      [low, (low + high) / 2, high].map(v => h('path', { key: v, class: 'grid', d: `M0 ${y(v)}H${W}` })),
      limit && limit < high && h('path', { class: 'limit', d: `M0 ${y(limit)}H${W}` }),
      h('path', { class: 'curve', d }));
  }

  root.Strands = { Icon, Brand, Shape, Stream, Ribbon, Line, Pour, mix };
})(window);

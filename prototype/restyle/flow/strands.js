/*
 * 流线图形。线的根数、粗细和断点都对应真实数值，不做纯装饰。
 * link：开启生产里从选中的档位接到提交区，根数等于并发数，放不下时线到不了提交区。
 * ribbon：生产实例详情里最近 15 分钟的生成吞吐，停止时线尾收成一根，启动后重新张开。
 */
const FlowStrands = (() => {
  'use strict';
  const { h, s, clamp } = Kit;
  const MAX = 12;
  const mix = (a, b, t) => a + (b - a) * t;
  // 并发数减少时，多出来的线并到最后一根上，看起来是收拢而不是消失。
  const slot = (i, n) => n <= 1 ? 0 : Math.min(i, n - 1) / (n - 1) - .5;
  const count = n => clamp(Math.round(Number(n)) || 1, 1, MAX);

  function glyph(n) {
    const k = count(n);
    return s('svg', { class: 'tier-glyph', viewBox: '0 0 30 22', width: 30, height: 22, fill: 'none', 'aria-hidden': 'true' },
      Array.from({ length: k }, (_, i) => {
        const y = 11 + slot(i, k) * Math.min(18, k * 2.6);
        return s('path', { d: `M1 11C12 11 13 ${y.toFixed(2)} 29 ${y.toFixed(2)}` });
      }));
  }

  function link() {
    const wires = Array.from({ length: MAX }, () => s('path', { pathLength: 1 }));
    const sparks = Array.from({ length: MAX }, () => s('path', { pathLength: 1, class: 'spark' }));
    const sparkLayer = s('g', { opacity: 0 }, sparks);
    const svg = s('svg', { class: 'launch-link', 'aria-hidden': 'true', fill: 'none' }, wires, sparkLayer);
    let now = null, goal = null, move = null, flash = null;

    function shape(n) {
      const k = count(n);
      return Array.from({ length: MAX }, (_, i) => ({ at: slot(i, k), ink: i === 0 || i >= k - 1 ? 1 : .5 }));
    }
    function paint(v) {
      const w = svg.clientWidth;
      if (!w) return;
      // 两端离得太远时淡出，长页滚动后不留下横穿页面的斜线。
      svg.style.opacity = clamp(1 - (Math.abs(v.y1 - v.y0) - 260) / 220, 0, 1).toFixed(3);
      v.lines.forEach((l, i) => {
        const a = v.y0 + l.at * v.s0, b = v.y1 + l.at * v.s1;
        const d = `M0 ${a.toFixed(2)}C${(w * .55).toFixed(1)} ${a.toFixed(2)} ${(w * .45).toFixed(1)} ${b.toFixed(2)} ${w} ${b.toFixed(2)}`;
        wires[i].setAttribute('d', d);
        sparks[i].setAttribute('d', d);
        wires[i].style.strokeOpacity = l.ink.toFixed(3);
        wires[i].setAttribute('stroke-dasharray', `${v.reach.toFixed(4)} 2`);
      });
    }
    function set(next, animated) {
      goal = { y0: next.y0, s0: next.s0, y1: next.y1, s1: next.s1, reach: next.fit === 'bad' ? .56 : 1, lines: shape(next.n) };
      svg.dataset.fit = next.fit;
      // 滚动和改尺寸只换终点，正在走的变形接着走完。
      if (move && !animated) return;
      const from = now;
      move?.cancel(); move = null;
      if (!from || !animated || Kit.still()) { now = goal; paint(now); return; }
      move = Kit.tween(FlowChanges.TURN_MS, p => {
        now = {
          y0: mix(from.y0, goal.y0, p), s0: mix(from.s0, goal.s0, p),
          y1: mix(from.y1, goal.y1, p), s1: mix(from.s1, goal.s1, p), reach: mix(from.reach, goal.reach, p),
          lines: goal.lines.map((l, i) => ({ at: mix(from.lines[i].at, l.at, p), ink: mix(from.lines[i].ink, l.ink, p) })),
        };
        paint(now);
      }, () => { move = null; }, { ease: Kit.ease.flow });
    }
    // 重新计算或重新采用同一档时连线不动，用一小段亮线说明已经接到提交区。连线自己在动时不再叠加。
    function pulse() {
      flash?.cancel(); flash = null;
      sparkLayer.setAttribute('opacity', '0');
      if (Kit.still() || move || svg.dataset.fit === 'bad' || !svg.clientWidth) return;
      const end = () => { flash = null; sparkLayer.setAttribute('opacity', '0'); };
      const run = Kit.tween(460, p => {
        sparkLayer.setAttribute('opacity', String(p < .75 ? 1 : (1 - p) * 4));
        sparks.forEach((path, i) => path.setAttribute('stroke-dashoffset', (.22 - clamp(p * 1.25 - (i % 4) * .045, 0, 1.25)).toFixed(4)));
      }, end, { ease: Kit.ease.flow });
      flash = { cancel() { run.cancel(); end(); } };
    }
    return {
      el: svg, set, pulse,
      state: () => now && { ...now, moving: !!move },
      destroy() { move?.cancel(); flash?.cancel(); },
    };
  }

  function ribbon({ values, color, live }) {
    const W = 720, H = 58, mid = H / 2, LINES = 9;
    const list = values.length ? values : [0, 0];
    const peak = Math.max(1, ...list);
    const paths = Array.from({ length: LINES }, (_, i) => s('path', {
      'vector-effect': 'non-scaling-stroke',
      'stroke-opacity': i === 0 || i === LINES - 1 ? 1 : .48,
    }));
    const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', fill: 'none', 'aria-hidden': 'true' }, paths);
    const dot = h('i', { class: 'ribbon-now' });
    const el = h('div', { class: 'ribbon', style: { '--c': color } }, svg, dot);
    let open = live ? 1 : 0, run = null;

    function paint() {
      const n = list.length;
      paths.forEach((path, i) => {
        const at = i / (LINES - 1) - .5;
        const pts = list.map((v, k) => {
          const t = k / (n - 1);
          // 停止只改变最近这一小段，历史保持原样。
          const tail = clamp((t - .84) / .16, 0, 1);
          const keep = 1 - tail * tail * (3 - 2 * tail) * (1 - open);
          const swing = Math.sin(t * 7.3 + 1) * 3.2 * keep;
          return [t * W, mid + swing + at * (1.5 + v / peak * (H - 13)) * keep];
        });
        let d = `M${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(2)}`;
        for (let k = 1; k < pts.length; k++) {
          const [x0, y0] = pts[k - 1], [x1, y1] = pts[k], m = (x0 + x1) / 2;
          d += `C${m.toFixed(1)} ${y0.toFixed(2)} ${m.toFixed(1)} ${y1.toFixed(2)} ${x1.toFixed(1)} ${y1.toFixed(2)}`;
        }
        path.setAttribute('d', d);
      });
      dot.style.top = `calc(${((mid + Math.sin(8.3) * 3.2 * open) / H * 100).toFixed(2)}% - 4px)`;
      dot.classList.toggle('off', open < .5);
    }
    function setLive(next, animated = true) {
      const from = open, to = next ? 1 : 0;
      run?.cancel(); run = null;
      if (from === to) return;
      if (!animated || Kit.still()) { open = to; paint(); return; }
      run = Kit.tween(FlowChanges.TURN_MS, p => { open = mix(from, to, p); paint(); }, () => { run = null; }, { ease: Kit.ease.flow });
    }
    paint();
    return { el, setLive, level: () => open, destroy() { run?.cancel(); } };
  }

  return { glyph, link, ribbon };
})();

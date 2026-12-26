/*
 * 手机样式稿的动画底层。做法照 web/src/motion/core.ts：所有动画都登记在这里，
 * 系统关掉动画时一起落到终态；中途换方向时从眼前的位置接着走。
 */
(function (root) {
  'use strict';
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const mix = (a, b, t) => a + (b - a) * t;
  const TURN = 260, PAGE = 380;
  const FLOW = 'cubic-bezier(.32,.16,.24,1)', TOUCH = 'cubic-bezier(.22,1,.36,1)', EXIT = 'cubic-bezier(.4,0,1,1)';

  function cubicBezier(x1, y1, x2, y2) {
    const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
    const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
    const at = t => ((ax * t + bx) * t + cx) * t;
    return x => {
      if (x <= 0 || x >= 1) return clamp(x, 0, 1);
      let lo = 0, hi = 1, t = x;
      for (let i = 0; i < 24 && Math.abs(at(t) - x) > 1e-6; i++) { if (at(t) < x) lo = t; else hi = t; t = (lo + hi) / 2; }
      return ((ay * t + by) * t + cy) * t;
    };
  }
  const ease = { flow: cubicBezier(.32, .16, .24, 1), touch: cubicBezier(.22, 1, .36, 1), exit: cubicBezier(.4, 0, 1, 1), linear: t => t };

  const quiet = root.matchMedia('(prefers-reduced-motion: reduce)');
  const active = new Set(), subs = new Set();
  let mode = 'normal'; // normal | slow | off，演示条里选
  const still = () => quiet.matches || mode === 'off';
  const rate = () => (mode === 'slow' ? 1 / .35 : 1);
  const finishAll = () => { for (const handle of [...active]) handle.finish(); };
  function setMode(next) {
    mode = next;
    if (still()) finishAll();
    document.documentElement.style.setProperty('--mul', still() ? 0 : rate());
    document.documentElement.toggleAttribute('data-still', still());
    subs.forEach(fn => fn());
  }
  quiet.addEventListener('change', () => setMode(mode));

  const IDLE = { cancel() {}, finish() {} };
  function track(stop, end) {
    let open = true;
    const close = then => () => { if (!open) return; open = false; active.delete(handle); stop(); then(); };
    const handle = { cancel: close(() => {}), finish: close(end) };
    active.add(handle);
    return handle;
  }
  function tween(ms, step, done, curve = ease.flow) {
    if (ms <= 0 || still()) { step(1); done?.(); return IDLE; }
    const t0 = performance.now(), length = ms * rate();
    let frame = 0;
    const handle = track(() => cancelAnimationFrame(frame), () => { step(1); done?.(); });
    frame = requestAnimationFrame(function run(now) {
      const p = clamp((now - t0) / length, 0, 1);
      if (p >= 1) { handle.finish(); return; }
      frame = requestAnimationFrame(run);
      step(curve(p));
    });
    return handle;
  }
  function animate(el, frames, options) {
    if (!el || still()) return IDLE;
    const anim = el.animate(frames, { ...options, duration: options.duration * rate(), delay: (options.delay || 0) * rate() });
    const handle = track(() => anim.cancel(), () => {});
    anim.finished.then(() => active.delete(handle), () => active.delete(handle));
    return handle;
  }

  /**
   * 一个能中途反向的 0 到 1 的值。go(1) 走过去，走到一半再 go(0) 从眼前的值接着走；
   * 手势直接用 set 拖着走。剩下的路短，时间按比例缩短，但不少于 120ms。
   */
  function value(from, paint) {
    let now = from, goal = from, run = null;
    const put = v => { now = v; paint(v); };
    return {
      get now() { return now; }, get goal() { return goal; }, get moving() { return Boolean(run); },
      set(v) { run?.cancel(); run = null; goal = v; put(v); },
      go(to, ms = TURN, done, curve = ease.flow) {
        run?.cancel(); run = null; goal = to;
        const start = now, left = Math.abs(to - start);
        if (left < .001) { put(to); done?.(); return; }
        run = tween(left > .98 ? ms : Math.max(120, ms * left), p => put(mix(start, to, p)), () => { run = null; done?.(); }, curve);
      },
      stop() { run?.cancel(); run = null; },
    };
  }

  root.Motion = { TURN, PAGE, FLOW, TOUCH, EXIT, clamp, mix, ease, still, rate, setMode, get mode() { return mode; }, tween, animate, value, finishAll, onChange: fn => { subs.add(fn); return () => subs.delete(fn); } };
  setMode(new URLSearchParams(location.search).get('motion') || 'normal');
})(window);

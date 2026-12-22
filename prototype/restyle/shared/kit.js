/*
 * 四套样稿共用的工具：DOM、比例尺、路径、统一动效调度、触屏防误触、状态容器。
 * 不含任何主题样式，画成什么样由各套自己决定。
 *
 * 动效与减动效铁律：
 * - 统一管理 rAF tween 与 WAAPI animate：cancel() 放弃过期回调，finish() 立即落地终态。
 * - 系统 prefers-reduced-motion: reduce 优先级最高；解除后自动恢复用户原选择且不补播历史动画。
 * - 三态动效速度（正常 1× / 慢放 0.35× / 关闭）：慢放仅作用于用户操作与生命周期切换，不延长 2 秒采样微过渡。
 */
(function (root) {
  'use strict';

  const NS = 'http://www.w3.org/2000/svg';
  const ok = Number.isFinite;
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

  /* ---------- 触屏拖动判定（统一拦截 >8px 滚动与 pointercancel） ---------- */
  const touchState = { active: false, dragged: false, x: 0, y: 0, id: null };
  addEventListener('pointerdown', e => {
    if (e.pointerType !== 'touch') { touchState.active = false; touchState.dragged = false; return; }
    touchState.active = true; touchState.dragged = false; touchState.id = e.pointerId;
    touchState.x = e.clientX; touchState.y = e.clientY;
  }, { capture: true, passive: true });
  addEventListener('pointermove', e => {
    if (!touchState.active || e.pointerId !== touchState.id) return;
    if (Math.hypot(e.clientX - touchState.x, e.clientY - touchState.y) > 8) touchState.dragged = true;
  }, { capture: true, passive: true });
  addEventListener('pointercancel', e => {
    if (e.pointerId === touchState.id) touchState.dragged = true;
  }, { capture: true, passive: true });
  const wasDragged = () => touchState.dragged;
  const isCoarse = () => root.matchMedia('(pointer: coarse)').matches;

  /* ---------- 统一动效调度器 ---------- */
  const quiet = root.matchMedia('(prefers-reduced-motion: reduce)');
  const qMotion = new URLSearchParams(location.search).get('motion');
  let userMode = (qMotion === 'slow' || qMotion === 'off') ? qMotion : 'normal';
  let finishingAll = false;
  const activeAnims = new Set();
  const motionSubs = new Set();

  const osReduced = () => quiet.matches;
  const effectiveMode = () => (osReduced() || finishingAll) ? 'off' : userMode;
  const effectiveRate = () => {
    const m = effectiveMode();
    return m === 'off' ? 0 : m === 'slow' ? 0.35 : 1;
  };
  const still = () => effectiveMode() === 'off';

  function syncMotionAttrs() {
    const m = effectiveMode();
    const doc = document.documentElement;
    if (m === 'normal') {
      delete doc.dataset.motion;
      doc.style.setProperty('--motion-mul', '1');
      doc.style.setProperty('--sample-mul', '1');
    } else if (m === 'slow') {
      doc.dataset.motion = 'slow';
      doc.style.setProperty('--motion-mul', (1 / 0.35).toFixed(3));
      doc.style.setProperty('--sample-mul', '1');
    } else {
      doc.dataset.motion = 'off';
      doc.style.setProperty('--motion-mul', '0');
      doc.style.setProperty('--sample-mul', '0');
    }
  }

  function finishAll() {
    finishingAll = true;
    syncMotionAttrs();
    const snap = [...activeAnims];
    activeAnims.clear();
    for (const h of snap) {
      try { h.finish(); } catch {}
    }
    finishingAll = false;
    syncMotionAttrs();
  }

  function setMode(next) {
    if (!['normal', 'slow', 'off'].includes(next)) return;
    const prevEff = effectiveMode();
    userMode = next;
    const nextEff = effectiveMode();
    if (nextEff === 'off' && prevEff !== 'off') finishAll();
    else syncMotionAttrs();
    for (const fn of motionSubs) fn(nextEff, userMode);
  }

  function duration(baseMs, sampling = false) {
    const rate = effectiveRate();
    if (!rate || baseMs <= 0) return 0;
    return sampling ? baseMs : Math.round(baseMs / rate);
  }

  quiet.addEventListener('change', () => {
    if (quiet.matches) finishAll();
    else syncMotionAttrs();
    for (const fn of motionSubs) fn(effectiveMode(), userMode);
  });
  syncMotionAttrs();

  /* ---------- 精确三次贝塞尔缓动求解与流线三曲线 ---------- */
  function cubicBezier(x1, y1, x2, y2) {
    const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
    const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
    const sampleX = t => ((ax * t + bx) * t + cx) * t;
    const sampleY = t => ((ay * t + by) * t + cy) * t;
    const slopeX = t => (3 * ax * t + 2 * bx) * t + cx;
    return function (x) {
      if (x <= 0) return 0;
      if (x >= 1) return 1;
      let t = x;
      for (let i = 0; i < 6; i++) {
        const dx = sampleX(t) - x;
        const d = slopeX(t);
        if (Math.abs(dx) < 1e-6) break;
        if (Math.abs(d) < 1e-6) break;
        t = clamp(t - dx / d, 0, 1);
      }
      let lo = 0, hi = 1;
      if (Math.abs(sampleX(t) - x) > 1e-5) {
        t = x;
        for (let i = 0; i < 12; i++) {
          const sx = sampleX(t);
          if (sx < x) lo = t; else hi = t;
          t = (lo + hi) * 0.5;
        }
      }
      return sampleY(t);
    };
  }
  const ease = {
    touch: cubicBezier(0.22, 1, 0.36, 1),
    flow: cubicBezier(0.32, 0.16, 0.24, 1),
    exit: cubicBezier(0.4, 0, 1, 1),
    linear: t => t,
  };

  /* 托管延时器：系统/演示条开启减动效时同步瞬达终态并清理 timer */
  function schedule(ms, done, opts = {}) {
    const dur = duration(ms, Boolean(opts.sampling));
    if (dur <= 0) { done?.(); return NOOP_HANDLE; }
    let closed = false;
    const handle = {
      cancel() {
        if (closed) return;
        closed = true;
        clearTimeout(tid);
        activeAnims.delete(handle);
      },
      finish() {
        if (closed) return;
        closed = true;
        clearTimeout(tid);
        activeAnims.delete(handle);
        done?.();
      },
    };
    activeAnims.add(handle);
    const tid = setTimeout(() => handle.finish(), dur);
    return handle;
  }

  /* 纯位移纵向 FLIP：仅做 translateY，绝不缩放行文字或控件 */
  const rowMoves = new WeakMap();
  function flipY(items, mutate, ms = 230, opts = {}) {
    const list = [...items];
    const before = new Map(list.map(el => [el, el.getBoundingClientRect().top]));
    // 连续换位先记住屏幕位置，再撤销旧位移，否则第二次测量会重复叠加上一轮的偏移。
    for (const el of list) rowMoves.get(el)?.cancel();
    mutate();
    if (still()) return [];
    const handles = [];
    const activeEl = opts.activeEl || null;
    for (const el of list) {
      const y0 = before.get(el);
      if (y0 == null || !el.isConnected) continue;
      const dy = y0 - el.getBoundingClientRect().top;
      if (Math.abs(dy) < 0.5) continue;
      const isActive = el === activeEl;
      if (isActive) el.classList.add('is-flip-lead');
      const h = animate(el, [
        { transform: `translateY(${dy}px)` },
        { transform: 'translateY(0)' },
      ], { duration: ms, easing: opts.easing || 'cubic-bezier(.32,.16,.24,1)' });
      if (isActive) {
        const origFinish = h.finish, origCancel = h.cancel;
        const clean = () => el.classList.remove('is-flip-lead');
        const wait = schedule(ms, clean);
        h.cancel = () => { wait.cancel(); clean(); origCancel(); };
        h.finish = () => { wait.finish(); clean(); origFinish(); };
      }
      rowMoves.set(el, h);
      handles.push(h);
    }
    return handles;
  }

  /*
   * 数学单调保证的双端轻伸展共享指示线（Astra 附则 1 定稿公式）：
   * q = flowEase(p)
   * A = min(8, 0.12 * targetSize, |dS|/2, |dE|/2)  （中心位移 < 24px 或两端反向时 A = 0）
   * e = 2 * A * q * (1 - q)
   * S = S0 + dS * q - e ; E = E0 + dE * q + e
   */
  function glider(container, opts = {}) {
    const axis = opts.axis === 'y' ? 'y' : 'x';
    const ms = opts.duration ?? 220;
    const bar = h('span', { class: opts.className || (axis === 'y' ? 'flow-glider-y' : 'flow-glider'), 'aria-hidden': 'true' });
    if (getComputedStyle(container).position === 'static') container.style.position = 'relative';
    container.append(bar);
    let cur = null; /* { s, e, cross } */
    let animHandle = null;
    let lastTarget = null;
    let legSeq = 0;
    const history = [];
    const trace = [];

    function measure(el) {
      if (!el || !el.isConnected) return null;
      const cr = container.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      if (axis === 'x') {
        const s = r.left - cr.left + container.scrollLeft;
        const cross = r.top - cr.top + container.scrollTop;
        const bottomY = r.bottom - cr.top + container.scrollTop;
        return { s, e: s + r.width, cross, bottomY, contH: cr.height };
      }
      const s = r.top - cr.top + container.scrollTop;
      return { s, e: s + r.height, cross: r.left - cr.left + container.scrollLeft, bottomY: 0, contH: cr.height };
    }

    function applyCross(m) {
      if (axis !== 'x' || !m) return;
      /* 容器折成多行时将下划线锚定到目标项所在行底边，避免悬停在容器最底行 */
      if (m.contH - m.bottomY > 12) {
        bar.style.top = `${Math.round(m.bottomY - 2)}px`;
        bar.style.bottom = 'auto';
      } else {
        bar.style.top = '';
        bar.style.bottom = '';
      }
    }

    function applyRect(s, e) {
      const sz = Math.max(0, e - s);
      if (axis === 'x') {
        bar.style.transform = `translateX(${s.toFixed(2)}px)`;
        bar.style.width = `${sz.toFixed(2)}px`;
      } else {
        bar.style.transform = `translateY(${s.toFixed(2)}px)`;
        bar.style.height = `${sz.toFixed(2)}px`;
      }
      cur = { s, e, cross: cur ? cur.cross : 0 };
    }

    function moveTo(targetEl, immediate = false) {
      lastTarget = targetEl;
      if (!targetEl || !targetEl.isConnected) {
        if (animHandle) { animHandle.cancel(); animHandle = null; }
        bar.style.opacity = '0';
        cur = null;
        return;
      }
      const next = measure(targetEl);
      if (!next || (next.e - next.s) <= 0) { bar.style.opacity = '0'; return; }
      /* 已经停在目标位置且无进行中动画时直接跳过，避免定时刷新空跑 rAF 与覆盖历史 */
      if (!animHandle && cur && Math.abs(next.s - cur.s) < 0.25 && Math.abs(next.e - cur.e) < 0.25 && Math.abs(next.cross - cur.cross) < 0.25) {
        bar.style.opacity = '1';
        applyCross(next);
        return;
      }
      /* 附则 1：中断前先保留当前视觉边界，再取消旧动画，绝不先 finish 跳终态 */
      const prev = cur ? { ...cur } : null;
      if (animHandle) { animHandle.cancel(); animHandle = null; }
      bar.style.opacity = '1';
      /* 换行检测：不在同一行时直接切换，绝不斜线穿字 */
      const wrapped = prev && Math.abs(next.cross - prev.cross) > 8;
      if (!prev || immediate || wrapped || still()) {
        cur = { ...next };
        applyCross(next);
        applyRect(next.s, next.e);
        cur.cross = next.cross;
        if (wrapped && !still()) animate(bar, [{ opacity: 0 }, { opacity: 1 }], { duration: 120, easing: 'ease-out' });
        return;
      }
      applyCross(next);
      const dS = next.s - prev.s;
      const dE = next.e - prev.e;
      const cDelta = ((next.s + next.e) - (prev.s + prev.e)) * 0.5;
      const targetSize = next.e - next.s;
      const sameDir = (dS >= 0 && dE >= 0) || (dS <= 0 && dE <= 0);
      const A = (sameDir && Math.abs(cDelta) >= 24)
        ? Math.min(8, 0.12 * targetSize, Math.abs(dS) * 0.5, Math.abs(dE) * 0.5)
        : 0;
      const totalDist = Math.max(Math.abs(dS), Math.abs(dE));
      const runMs = totalDist < 24 ? Math.max(120, Math.round(ms * 0.72)) : ms;
      const leg = ++legSeq;
      history.length = 0;
      animHandle = tween(runMs, p => {
        const q = ease.flow(p);
        const eVal = 2 * A * q * (1 - q);
        const sPos = prev.s + dS * q - eVal;
        const ePos = prev.e + dE * q + eVal;
        applyRect(sPos, ePos);
        cur.cross = next.cross;
        const rec = { leg, p, s: sPos, e: ePos, w: ePos - sPos, s0: prev.s, e0: prev.e, dS, dE, targetSize, A };
        history.push(rec);
        trace.push(rec);
        if (trace.length > 300) trace.shift();
        opts.onFrame?.(sPos, ePos, p);
      }, () => {
        animHandle = null;
        cur = { ...next };
        applyRect(next.s, next.e);
        cur.cross = next.cross;
      }, { ease: ease.linear });
    }

    const ro = new ResizeObserver(() => {
      if (lastTarget && lastTarget.isConnected && !animHandle) moveTo(lastTarget, true);
    });
    ro.observe(container);

    return {
      el: bar,
      moveTo,
      hide() { if (animHandle) { animHandle.cancel(); animHandle = null; } bar.style.opacity = '0'; cur = null; lastTarget = null; },
      current: () => cur ? { ...cur } : null,
      history: () => history.slice(),
      trace: () => trace.slice(),
      clearTrace() { trace.length = 0; history.length = 0; },
      destroy() { if (animHandle) animHandle.cancel(); ro.disconnect(); bar.remove(); },
    };
  }

  const motion = {
    mode: effectiveMode,
    userMode: () => userMode,
    osReduced,
    rate: effectiveRate,
    duration,
    setMode,
    finishAll,
    schedule,
    onChange(fn) { motionSubs.add(fn); return () => motionSubs.delete(fn); },
  };

  /* ---------- DOM 辅助 ---------- */
  function fill(el, props, kids) {
    for (const [k, v] of Object.entries(props || {})) {
      if (v == null || v === false) continue;
      if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (k === 'style' && typeof v === 'object') for (const [p, x] of Object.entries(v)) el.style.setProperty(p, x);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    return el;
  }
  const h = (tag, props, ...kids) => fill(document.createElement(tag), props, kids);
  const s = (tag, props, ...kids) => fill(document.createElementNS(NS, tag), props, kids);
  const set = (el, attrs) => { for (const [k, v] of Object.entries(attrs)) if (v == null) el.removeAttribute(k); else if (el.getAttribute(k) !== String(v)) el.setAttribute(k, v); return el; };
  const text = (el, value) => { if (el.textContent !== value) el.textContent = value; return el; };

  /* 按键保留旧节点的列表更新，节点复用才能保住焦点与过渡 */
  function keyed(parent, items, key, make, update) {
    const old = new Map([...parent.children].filter(n => n.dataset.key).map(n => [n.dataset.key, n]));
    let at = parent.firstElementChild;
    for (const item of items) {
      const k = String(key(item));
      let node = old.get(k);
      if (node) old.delete(k); else { node = make(item); node.dataset.key = k; }
      if (node !== at) parent.insertBefore(node, at); else at = at.nextElementSibling;
      update?.(node, item);
    }
    for (const node of old.values()) node.remove();
  }

  /* ---------- 比例尺与路径 ---------- */
  function linear(d0, d1, r0, r1) {
    const k = (r1 - r0) / ((d1 - d0) || 1), f = v => r0 + (v - d0) * k;
    f.invert = p => d0 + (p - r0) / k;
    return f;
  }
  function logScale(d0, d1, r0, r1) {
    const a = Math.log10(d0), g = linear(a, Math.log10(d1), r0, r1);
    return v => g(Math.log10(Math.max(v, d0)));
  }
  function niceStep(max, count = 4) {
    if (!(max > 0)) return 1;
    const raw = max / count, p = 10 ** Math.floor(Math.log10(raw));
    return [1, 2, 2.5, 5, 10].find(m => m * p >= raw - 1e-9) * p;
  }
  function ticks(max, count = 4) {
    const step = niceStep(max, count), out = [];
    for (let v = 0; v <= Math.ceil(max / step - 1e-9) * step + 1e-9; v += step) out.push(+v.toFixed(6));
    return out;
  }
  const LOG_TICKS = [.01, .03, .1, .3, 1, 3, 10, 30, 100, 300, 1000];
  function logTicks(min, max) {
    const lo = [...LOG_TICKS].reverse().find(v => v <= min) ?? LOG_TICKS[0], hi = LOG_TICKS.find(v => v >= max) ?? LOG_TICKS[LOG_TICKS.length - 1];
    return LOG_TICKS.filter(v => v >= lo && v <= (hi > lo ? hi : lo * 10));
  }
  const TIME_STEPS = [1, 2, 3, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440, 2880, 7200, 14400].map(m => m * 60e3);
  function timeTicks(t0, t1, count = 5) {
    const step = TIME_STEPS.find(v => (t1 - t0) / v <= count) || TIME_STEPS[TIME_STEPS.length - 1];
    const off = new Date(t0).getTimezoneOffset() * 60e3, out = [];
    for (let t = Math.ceil((t0 - off) / step) * step + off; t <= t1; t += step) out.push(t);
    return out;
  }

  /* 路径：遇到 NaN 断开，不连成假线 */
  const p1 = v => Math.round(v * 10) / 10;
  function line(ts, vs, x, y) {
    let d = '', pen = false;
    for (let i = 0; i < ts.length; i++) {
      if (!ok(vs[i])) { pen = false; continue; }
      d += (pen ? 'L' : 'M') + p1(x(ts[i])) + ' ' + p1(y(vs[i]));
      pen = true;
    }
    return d;
  }
  function area(ts, lo, hi, x, y) {
    let d = '', run = [];
    const flush = () => {
      if (run.length > 1) d += 'M' + run.map(i => p1(x(ts[i])) + ' ' + p1(y(hi[i]))).join('L') + 'L' + run.reverse().map(i => p1(x(ts[i])) + ' ' + p1(y(lo[i]))).join('L') + 'Z';
      run = [];
    };
    for (let i = 0; i < ts.length; i++) if (ok(hi[i]) && ok(lo[i])) run.push(i); else flush();
    flush();
    return d;
  }
  function stack(lists) {
    const n = lists[0]?.length || 0, base = new Array(n).fill(0);
    return lists.map(vs => {
      const lo = base.slice(), hi = new Array(n);
      for (let i = 0; i < n; i++) { if (ok(vs[i])) base[i] += vs[i]; hi[i] = ok(vs[i]) ? base[i] : NaN; }
      return { lo, hi };
    });
  }
  function nearest(ts, t) {
    let a = 0, b = ts.length - 1;
    while (a < b) { const m = (a + b) >> 1; if (ts[m] < t) a = m + 1; else b = m; }
    return a > 0 && t - ts[a - 1] < ts[a] - t ? a - 1 : a;
  }
  const maxOf = (...lists) => { let m = 0; for (const vs of lists) for (const v of vs) if (v > m) m = v; return m; };
  const last = vs => { for (let i = vs.length - 1; i >= Math.max(0, vs.length - 3); i--) if (ok(vs[i])) return vs[i]; return NaN; };

  function makeWay(labels, x, half) { for (const el of labels) el.style.visibility = x != null && Math.abs(parseFloat(el.style.left) - x) < half ? 'hidden' : ''; }

  /* ---------- 统一托管的补间与 WAAPI 动画 ---------- */
  const easeOut = t => 1 - (1 - t) ** 3;
  const NOOP_HANDLE = { cancel() {}, finish() {} };

  function tween(ms, fn, done, opts = {}) {
    const dur = duration(ms, Boolean(opts.sampling));
    const ease = opts.ease || easeOut;
    if (dur <= 0) { fn(1); done?.(); return NOOP_HANDLE; }
    const t0 = performance.now();
    let rafId = 0, closed = false;
    const handle = {
      cancel() {
        if (closed) return;
        closed = true;
        cancelAnimationFrame(rafId);
        activeAnims.delete(handle);
      },
      finish() {
        if (closed) return;
        closed = true;
        cancelAnimationFrame(rafId);
        activeAnims.delete(handle);
        fn(1);
        done?.();
      },
    };
    activeAnims.add(handle);
    rafId = requestAnimationFrame(function step(now) {
      if (closed) return;
      const p = clamp((now - t0) / dur, 0, 1);
      fn(ease(p));
      if (p < 1) rafId = requestAnimationFrame(step);
      else handle.finish();
    });
    return handle;
  }

  function animate(el, keyframes, opts = {}) {
    if (!el || typeof el.animate !== 'function') return NOOP_HANDLE;
    const dur = duration(opts.duration ?? 180, Boolean(opts.sampling));
    if (dur <= 0) return NOOP_HANDLE;
    const anim = el.animate(keyframes, { ...opts, duration: dur });
    let closed = false;
    const handle = {
      cancel() {
        if (closed) return;
        closed = true;
        activeAnims.delete(handle);
        try { anim.cancel(); } catch {}
      },
      finish() {
        if (closed) return;
        closed = true;
        activeAnims.delete(handle);
        try { anim.finish(); } catch {}
      },
    };
    activeAnims.add(handle);
    anim.finished.then(() => { closed = true; activeAnims.delete(handle); }).catch(() => { closed = true; activeAnims.delete(handle); });
    return handle;
  }

  function flip(els, mutate, ms = 200, easing = 'cubic-bezier(.22,1,.36,1)') {
    const before = new Map(els.map(el => [el, el.getBoundingClientRect()]));
    mutate();
    if (still()) return;
    for (const [el, a] of before) {
      const b = el.getBoundingClientRect();
      if (!b.width || !a.width) continue;
      const dx = a.left - b.left, dy = a.top - b.top, sx = a.width / b.width, sy = a.height / b.height;
      if (Math.abs(dx) + Math.abs(dy) < 1 && Math.abs(sx - 1) + Math.abs(sy - 1) < .01) continue;
      animate(el, [{ transformOrigin: '0 0', transform: `translate(${dx}px,${dy}px) scale(${sx},${sy})` }, { transformOrigin: '0 0', transform: 'none' }], { duration: ms, easing });
    }
  }

  /* 换大图 FLIP：手机端不做跨屏位移 */
  function settle(els, act, ms = 200) {
    const first = new Map(els().map(el => [el.dataset.key, el.getBoundingClientRect()]));
    act();
    queueMicrotask(() => {
      if (still() || isCoarse()) return;
      for (const el of els()) {
        const a = first.get(el.dataset.key), b = el.getBoundingClientRect();
        if (!a || !b.width || Math.abs(a.left - b.left) + Math.abs(a.top - b.top) < 2) continue;
        const k = a.width / b.width, dx = a.left - b.left, dy = a.top - b.top;
        const fade = k > 1.05 || (k > .95 && Math.abs(dx) > 2 && Math.abs(dy) > 2);
        animate(el, [
          fade ? { opacity: 0 } : { transformOrigin: '0 0', transform: `translate(${dx}px,${dy}px) scale(${k})`, opacity: k < .95 ? .65 : 1 },
          fade ? { opacity: 1 } : { transformOrigin: '0 0', transform: 'none', opacity: 1 },
        ], { duration: ms, easing: 'cubic-bezier(.2,.8,.2,1)' });
      }
    });
  }

  /* 数字直出：普通 2 秒采样 0ms 瞬更，不做逐位滚数 */
  function digits(el, value) {
    const next = String(value);
    if (el.dataset.value === next) return;
    el.dataset.value = next;
    el.textContent = next;
  }

  /*
   * 整页共用一个只读悬浮面板：
   * - 取消宽高补间，宽高随新内容立即确定，杜绝裁切。
   * - 锚点距离 <= 160px 时 130ms 位移，> 160px 时直切并 100ms 轻淡入；手机端不飞移。
   * - 粗指针触屏上，已自带点击聚焦功能的按钮不抢占点击，仅独立信息锚点触屏开合。
   */
  function panel({ className, draw, side = 'below', gap = 8, onOpen, fadeOutMs = 0, position }) {
    const body = h('div', { class: 'panel-body' }), box = h('div', { class: className, role: 'tooltip', id: 'panel' }, body);
    box.style.visibility = 'hidden';
    document.body.append(box);
    let anchor = null, data = null, opening = 0, closing = 0, fadeHandle = null, lastPos = null;
    function defaultPosition() {
      const a = anchor.getBoundingClientRect(), w = body.offsetWidth, hh = body.offsetHeight, W = document.documentElement.clientWidth, H = innerHeight;
      const x = Math.round(clamp(a.left + (a.width > w ? 0 : (a.width - w) / 2), 12, Math.max(12, W - w - 12)));
      const room = side === 'below' ? H - a.bottom - gap - 8 >= hh || a.top < hh : a.top - gap - 8 < hh;
      const y = Math.round(clamp(room ? a.bottom + gap : a.top - gap - hh, 8, Math.max(8, H - hh - 8)));
      return { x, y, side: room ? 'below' : 'above' };
    }
    function place(moving) {
      if (!anchor?.isConnected) return hide(true);
      const pos = position ? position(anchor, body, data) : defaultPosition();
      if (!pos) return hide(true);
      const { x, y } = pos;
      const dist = lastPos ? Math.hypot(x - lastPos.x, y - lastPos.y) : Infinity;
      const glide = Boolean(moving) && !still() && !isCoarse() && dist <= 160 && (!position || lastPos.side === pos.side);
      box.classList.toggle('moving', glide);
      box.style.transform = `translate(${x}px,${y}px)`;
      box.dataset.side = pos.side;
      if (position) box.toggleAttribute('data-scroll', body.scrollHeight > body.clientHeight + 1);
      if (moving && !glide && !still()) {
        animate(box, [{ opacity: 0 }, { opacity: 1 }], { duration: 100, easing: 'ease-out' });
      }
      lastPos = pos;
      return true;
    }
    function render() { body.replaceChildren(); return draw(body, data) !== false; }
    function show(el, d) {
      clearTimeout(closing); clearTimeout(opening);
      if (fadeHandle) { fadeHandle.cancel(); fadeHandle = null; }
      const was = anchor;
      if (was === el) return;
      const go = () => {
        was?.removeAttribute('aria-describedby');
        anchor = el; data = d;
        if (!render()) return hide(true);
        el.setAttribute('aria-describedby', 'panel');
        if (!place(Boolean(was))) return;
        box.style.visibility = ''; box.dataset.open = '1';
        onOpen?.(true);
      };
      if (was) go(); else opening = setTimeout(go, 90);
    }
    function hide(immediate = true) {
      clearTimeout(opening); clearTimeout(closing);
      if (fadeHandle) { fadeHandle.cancel(); fadeHandle = null; }
      if (!anchor) { box.style.visibility = 'hidden'; return; }
      anchor.removeAttribute('aria-describedby');
      anchor = null; lastPos = null; delete box.dataset.open;
      onOpen?.(false);
      if (!immediate && fadeOutMs > 0 && !still()) {
        fadeHandle = schedule(fadeOutMs, () => {
          fadeHandle = null;
          if (!anchor) box.style.visibility = 'hidden';
        });
      } else {
        box.style.visibility = 'hidden';
      }
    }
    const later = () => { clearTimeout(opening); clearTimeout(closing); closing = setTimeout(() => hide(false), 120); };
    box.addEventListener('pointerenter', () => { clearTimeout(closing); if (fadeHandle) { fadeHandle.cancel(); fadeHandle = null; } });
    box.addEventListener('pointerleave', later);
    addEventListener('keydown', e => { if (e.key === 'Escape' && anchor) { hide(true); e.stopImmediatePropagation(); e.preventDefault(); } }, true);
    addEventListener('scroll', () => anchor && place(false), { passive: true });
    if (position) {
      const update = () => { if (anchor) place(false); };
      addEventListener('resize', update);
      window.visualViewport?.addEventListener('resize', update);
      window.visualViewport?.addEventListener('scroll', update);
    }
    addEventListener('pointerdown', e => { if (anchor && !anchor.contains(e.target) && !box.contains(e.target)) hide(true); });
    return {
      attach(el, d) {
        if (el.ownerSVGElement !== undefined && !el.hasAttribute('tabindex')) el.setAttribute('tabindex', -1);
        el.addEventListener('pointerenter', e => { if (e.pointerType !== 'touch') show(el, d); });
        el.addEventListener('pointerleave', e => { if (e.pointerType !== 'touch') later(); });
        el.addEventListener('focus', () => { if (el.matches(':focus-visible')) show(el, d); });
        el.addEventListener('blur', later);
        el.addEventListener('click', e => {
          if (e.pointerType !== 'touch' || wasDragged()) return;
          /* 触屏优先级：本身承担聚焦/换图操作的按钮只执行主操作，不与悬浮面板冲突 */
          if (el.tagName === 'BUTTON' && !el.hasAttribute('data-panel-touch')) return;
          anchor === el ? hide() : show(el, d);
        });
        return el;
      },
      refresh() { if (!anchor) return; if (!anchor.isConnected || !render()) hide(); else place(false); },
      hide, get open() { return Boolean(anchor); }, get anchor() { return anchor; },
    };
  }

  /* 极小的状态容器：set 之后合并到下一微任务通知一次 */
  function store(init) {
    const state = { ...init }, subs = new Set();
    let queued = null;
    return {
      state,
      on(fn) { subs.add(fn); return () => subs.delete(fn); },
      set(patch) {
        const changed = Object.keys(patch).filter(k => state[k] !== patch[k]);
        if (!changed.length) return;
        const before = queued?.before || { ...state };
        Object.assign(state, patch);
        if (queued) { changed.forEach(k => queued.keys.add(k)); return; }
        queued = { before, keys: new Set(changed) };
        queueMicrotask(() => { const q = queued; queued = null; for (const fn of subs) fn(state, q.keys, q.before); });
      },
    };
  }

  root.Kit = {
    motion, ease, cubicBezier, glider, flipY, panel, h, s, set, text, keyed, linear, logScale, ticks, logTicks, timeTicks,
    line, area, stack, nearest, maxOf, last, tween, animate, flip, settle, makeWay, digits,
    store, still, wasDragged, isCoarse, clamp, ok, p1,
  };
})(window);

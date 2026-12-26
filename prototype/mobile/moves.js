/*
 * 换页、内容交接、悬浮栏变形。依据 .local/手机软件/动效终稿.md。
 * 换页只裁画面不拉伸文字：上面那一页是不透明的，前沿走到哪里，哪里才换成新内容，所以不会叠字。
 */
(function (root) {
  'use strict';
  const { h, Component, render } = preact, { useRef, useLayoutEffect, useEffect, useState } = preactHooks;
  const { TURN, PAGE, clamp, mix, ease, tween, value, still, animate, FLOW, EXIT, rate } = Motion;
  const NS = 'http://www.w3.org/2000/svg';

  /* ---------- 前沿 ---------- */
  const n1 = v => v.toFixed(1);
  /*
   * 竖向前沿横着扫：x = W·q + 4q(1−q)·d(y)。d(y) 是走到一半时这一高度领先多少，
   * 头尾都是零，所以每一处同时出发、同时到边，和选中线一起停。dir 小于 0 时左右镜像。
   */
  function across(q, W, H, dir, lead, cuts, tip) {
    const X = v => n1(dir > 0 ? v : W - v), back = dir > 0 ? 0 : W, k = 4 * q * (1 - q), at = y => clamp(W * q + k * lead(y), 0, W);
    const ys = new Set([0, H, ...(cuts || []), ...(tip === undefined ? [] : [tip])]);
    if (!cuts) for (let y = 0; y < H; y += 5) ys.add(y);
    const list = [...ys].filter(y => y >= 0 && y <= H).sort((m, n) => m - n);
    let line = `M${X(at(list[0]))} 0`;
    for (let i = 1; i < list.length; i++) {
      if (cuts) line += `L${X(at(list[i - 1] + .5))} ${n1(list[i])}L${X(at(Math.min(H, list[i] + .5)))} ${n1(list[i])}`; // 直边：先走到台阶，再横过去
      else line += `L${X(at(list[i]))} ${n1(list[i])}`;
    }
    return { clip: `${line}L${back} ${H}L${back} 0Z`, line };
  }
  const FRONTS = {
    // 看板：一个宽弧，最前端对准流线图的中线
    dash: (q, W, H, o) => across(q, W, H, o.dir, y => { const u = (y - (o.at[0] ?? H / 3)) / 160; return 56 * Math.max(0, 1 - u * u) ** 2; }),
    // 显卡：每块内容一个圆头，像显存条往前填。单卡是读数、显存、两张图，多卡每张一块
    gpu: (q, W, H, o) => across(q, W, H, o.dir, y => { let d = 0; for (const [top, end] of o.at) { const u = (y - (top + end) / 2) / Math.max(1, (end - top) / 2); if (Math.abs(u) < 1) d = Math.max(d, 36 * Math.sqrt(1 - u * u)); } return d; }),
    // 设置：按分区一级一级落后
    set: (q, W, H, o) => across(q, W, H, o.dir, y => { let i = 0; o.at.forEach((top, k) => { if (y >= top) i = k; }); return -14 * i; }, o.at),
    // 推理机器那一页：从右边推进来，所点那一行的箭头走在最前，上下各 96 之外是竖直边
    box: (q, W, H, o) => across(q, W, H, -1, y => 52 * Math.max(0, 1 - Math.abs(y - o.at[0]) / 96), null, o.at[0]),
    // 通知那一页：也从右边来，但整条边是斜的，上端比下端领先 64，在所点那一行正好是基准位置
    notes: (q, W, H, o) => across(q, W, H, -1, y => 64 * (o.at[0] - y) / H),
    // 绑定：像取景框，从点的地方四边一起张开
    bind: (q, W, H, o) => {
      const [v, u = W / 2] = o.at, l = (1 - q) * u, t = (1 - q) * v, r = u + q * (W - u), b = v + q * (H - v), c = Math.min(8 * (1 - q), (r - l) / 2, (b - t) / 2), a = `A${n1(c)} ${n1(c)} 0 0 1 `;
      return { clip: `M${n1(l + c)} ${n1(t)}H${n1(r - c)}${a}${n1(r)} ${n1(t + c)}V${n1(b - c)}${a}${n1(r - c)} ${n1(b)}H${n1(l + c)}${a}${n1(l)} ${n1(b - c)}V${n1(t + c)}${a}${n1(l + c)} ${n1(t)}Z`, line: 'M0 0' };
    },
    // 详情：从所点那一行向上下张开。短的一侧不足 96 就不画边线
    detail: (q, W, H, o) => { const a = o.at[0], up = n1(a * (1 - q)), down = n1(a + (H - a) * q); return { clip: `M0 ${up}H${W}V${down}H0Z`, line: (a >= 96 ? `M0 ${up}H${W}` : '') + (H - a >= 96 ? `M0 ${down}H${W}` : '') || 'M0 0' }; },
  };

  /**
   * 一次换页。top 是盖在上面、被裁切的那一层，0 全看不见，1 全看见。
   * 点击走 go，返回手势直接 set，松手再 go，用的是同一个进度。
   */
  function createWipe(box, top, kind, options, onStep) {
    const W = box.clientWidth, H = box.clientHeight, svg = document.createElementNS(NS, 'svg'), path = document.createElementNS(NS, 'path');
    svg.setAttribute('class', 'edge'); svg.append(path); box.append(svg);
    if (options.color) path.style.stroke = options.color;
    const opts = { dir: 1, at: [], ...options };
    const v = value(options.from ?? 0, p => {
      const { clip, line } = FRONTS[kind](p, W, H, opts);
      top.style.clipPath = `path("${clip}")`;
      path.setAttribute('d', line);
      path.style.opacity = clamp(Math.min(p, 1 - p) / .12, 0, 1) * (options.color ? 1 : 0); // 标签切换不画细线，免得和选中线抢
      onStep?.(p);
    });
    v.set(options.from ?? 0);
    return {
      kind, top, get p() { return v.now; }, get goal() { return v.goal; },
      go(to, done, ms = PAGE) { v.go(to, ms, done); }, set(p) { v.set(p); },
      clear() { v.stop(); top.style.clipPath = ''; svg.remove(); },
    };
  }

  /** 画面的影子。画布内容要另外抄一份，滚动位置也要跟上。 */
  function shadow(el) {
    const copy = el.cloneNode(true), from = [el, ...el.querySelectorAll('*')], to = [copy, ...copy.querySelectorAll('*')];
    from.forEach((node, i) => {
      if (node.tagName === 'CANVAS' && node.width) to[i].getContext('2d').drawImage(node, 0, 0);
      if (node.tagName === 'INPUT') to[i].value = node.value;
    });
    copy.setAttribute('aria-hidden', 'true'); copy.inert = true;
    copy.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'));
    return copy;
  }
  const keepScroll = (el, copy) => { copy.scrollTop = el.scrollTop; };

  /** 元素离开时留一份影子淡出，真正的元素已经不在了，点不到。 */
  function leave(el, frames, ms = 120) {
    if (!el || still()) return;
    const copy = shadow(el);
    copy.style.pointerEvents = 'none';
    el.parentElement.append(copy);
    keepScroll(el, copy);
    const anim = animate(copy, frames, { duration: ms, easing: EXIT, fill: 'forwards' });
    let timer = 0;
    const off = Motion.onChange(() => { if (still()) drop(); });
    const drop = () => { clearTimeout(timer); off(); anim.cancel(); copy.remove(); };
    timer = setTimeout(drop, ms * rate());
  }

  /* ---------- 内容交接：旧的前四成淡完，新的后六成显出，高度同时走到位 ---------- */
  const out = (from, t) => from * (1 - clamp(t / .4, 0, 1));
  const into = (from, t) => (from ? mix(from, 1, clamp(t, 0, 1)) : clamp((t - .4) / .6, 0, 1));

  class Swap extends Component {
    getSnapshotBeforeUpdate(prev) {
      if (prev.k === this.props.k || still() || this.props.now) return null;
      return { k: prev.k, tall: this.box.getBoundingClientRect().height, ghost: shadow(this.inner), o: this.run ? +this.inner.style.opacity || 0 : 1 };
    }
    componentDidUpdate(prev, _, snap) {
      if (prev.k !== this.props.k && !snap) { this.end(); return; }
      if (!snap) return;
      const same = this.ghost && this.gk === this.props.k ? +this.ghost.style.opacity || 0 : 0;
      this.end();
      const { box, inner } = this, to = box.getBoundingClientRect().height;
      snap.ghost.classList.add('swap-ghost');
      this.ghost = snap.ghost; this.gk = snap.k;
      box.append(snap.ghost);
      box.style.overflow = 'hidden';
      const step = t => {
        box.style.height = `${mix(snap.tall, to, ease.flow(t))}px`;
        snap.ghost.style.opacity = out(snap.o, t);
        inner.style.opacity = into(same, t);
      };
      // 第一帧先落回旧高度和不透明度，避免在 rAF 前闪一帧终态
      step(0);
      this.run = tween(TURN, step, () => this.end(), ease.linear);
    }
    end() {
      this.run?.cancel(); this.run = null;
      this.ghost?.remove(); this.ghost = null;
      if (this.box) this.box.style.cssText = '';
      if (this.inner) this.inner.style.opacity = '';
    }
    componentWillUnmount() { this.end(); }
    render({ children, cls = '' }) { return h('div', { class: `swap ${cls}`, ref: el => { this.box = el; } }, h('div', { ref: el => { this.inner = el; } }, children)); }
  }

  /**
   * 悬浮栏。标签、操作、确认是同一个外壳：下沿不动，宽、高、圆角和里面的内容用同一个进度。
   * 换页时进度由换页带着走，返回手势拖到一半，栏也停在一半。
   */
  class Dock extends Component {
    size() {
      const el = this.inner.firstElementChild, wide = this.props.mode === 'sure';
      return { w: el.offsetWidth + 2, h: el.offsetHeight + 2, r: wide ? 12 : (48 + 16 * this.props.fs) / 2 };
    }
    put({ w, h: tall, r }) { Object.assign(this.box.style, { width: `${w}px`, height: `${tall}px`, borderRadius: `${r}px` }); this.at = { w, h: tall, r }; }
    componentDidMount() { this.put(this.size()); }
    getSnapshotBeforeUpdate(prev) {
      if (prev.k === this.props.k) return null;
      return { k: prev.k, at: this.at, ghost: shadow(this.inner), o: this.inner.style.opacity === '' ? 1 : +this.inner.style.opacity };
    }
    componentDidUpdate(prev, _, snap) {
      if (!snap) {
        if (!this.run) this.put(this.size());
        if (prev.hidden && !this.props.hidden) animate(this.box, [{ transform: 'translateY(100px)' }, { transform: 'none' }], { duration: this.props.pace, easing: FLOW });
        return;
      }
      const same = this.ghost && this.gk === this.props.k ? +this.ghost.style.opacity || 0 : 0;
      this.end();
      const to = this.size();
      if (still() || this.props.now) { this.put(to); return; }
      this.ghost = snap.ghost; this.gk = snap.k; snap.ghost.classList.add('ghost');
      this.box.append(snap.ghost);
      const step = t => {
        const q = ease.flow(t);
        this.put({ w: mix(snap.at.w, to.w, q), h: mix(snap.at.h, to.h, q), r: mix(snap.at.r, to.r, q) });
        snap.ghost.style.opacity = out(snap.o, t);
        this.inner.style.opacity = into(same, t);
      };
      step(0);
      this.run = tween(prev.k === 'tabs' || this.props.k === 'tabs' ? this.props.pace : TURN, step, () => this.end(), ease.linear);
    }
    /** 返回手势：把另一份内容先摆好，跟着手指换。p 是详情还剩多少，1 是没动。 */
    peek(p, vnode, k) {
      if (!this.ghost || this.gk !== k) { this.end(); this.ghost = document.createElement('div'); this.ghost.className = 'dock-in ghost'; this.gk = k; render(vnode, this.ghost); this.box.append(this.ghost); }
      const t = 1 - p;
      this.inner.style.opacity = out(1, t); this.ghost.style.opacity = into(0, t);
    }
    /** 手势取消，回到原样。 */
    unpeek(left) {
      if (!this.ghost) return;
      const a = +this.inner.style.opacity, b = +this.ghost.style.opacity, ghost = this.ghost, inner = this.inner;
      this.run = tween(Math.max(120, PAGE * left), t => { ghost.style.opacity = mix(b, 0, clamp(t * 1.6, 0, 1)); inner.style.opacity = mix(a, 1, t); }, () => this.end(), ease.linear);
    }
    end() {
      this.run?.cancel(); this.run = null;
      this.ghost?.remove(); this.ghost = null;
      if (this.inner) this.inner.style.opacity = '';
      if (this.box && this.inner?.firstElementChild) this.put(this.size());
    }
    componentWillUnmount() { this.run?.cancel(); }
    render({ children, hidden, away, label }) { return h('div', { class: 'dock', hidden, inert: away, role: 'group', 'aria-label': label, ref: el => { this.box = el; } }, h('div', { class: 'dock-in', ref: el => { this.inner = el; } }, children)); }
  }

  /** 选中的短线。途中两端各向外伸一点再收回，伸出的量不超过位移的一半，所以不会倒退。 */
  function Glider({ index, count, inset = 0, wide = 32, ms = PAGE }) {
    const bar = useRef(null), at = useRef(null), run = useRef(null), now = useRef(index);
    now.current = index;
    const spot = i => { const w = (bar.current.parentElement.clientWidth - inset * 2) / count; return inset + w * i + w / 2 - wide / 2; };
    const put = (a, b) => { at.current = [a, b]; bar.current.style.transform = `translateX(${a}px)`; bar.current.style.width = `${b - a}px`; };
    useLayoutEffect(() => {
      const from = at.current, a = spot(index), b = a + wide;
      run.current?.cancel(); run.current = null;
      if (!from || still() || Math.abs(from[0] - a) < .5) { put(a, b); return; }
      const da = a - from[0], db = b - from[1], out = Math.min(8, Math.abs(da) / 2, Math.abs(db) / 2);
      run.current = tween(ms, t => { const q = ease.flow(t), e = 2 * out * q * (1 - q); put(from[0] + da * q - e, from[1] + db * q + e); }, () => { run.current = null; }, ease.linear);
    }, [index]);
    useEffect(() => { const watch = new ResizeObserver(() => { if (bar.current && !run.current) put(spot(now.current), spot(now.current) + wide); }); watch.observe(bar.current.parentElement); return () => { watch.disconnect(); run.current?.cancel(); }; }, []);
    return h('i', { class: 'glider', ref: bar });
  }

  /** 展开和收起。半途反向从当前高度接着走。收完才把内容拿掉。 */
  function Fold({ open, children, cls = '', rise, fresh, snapIn, tag = 'div' }) {
    const box = useRef(null), inner = useRef(null), run = useRef(null), last = useRef(children);
    const init = useRef(open && !fresh), openRef = useRef(open);
    const [kept, setKept] = useState(open);
    openRef.current = open;
    if (open) last.current = children;
    const show = open || kept;
    const paint = p => {
      if (!box.current || !inner.current) return;
      box.current.style.height = p >= 1 ? '' : `${p * inner.current.getBoundingClientRect().height}px`;
      box.current.style.overflow = p >= 1 || rise ? '' : 'hidden';
      box.current.style.pointerEvents = openRef.current ? '' : 'none';
      inner.current.style.opacity = p >= 1 ? '' : clamp((p - .25) / .75, 0, 1);
      if (rise) inner.current.style.transform = p >= 1 ? '' : `translateY(${(1 - p) * 14}px)`;
    };
    useLayoutEffect(() => {
      if (open && !kept) setKept(true);
      if (!box.current) return;
      run.current ??= value((init.current || (open && snapIn)) && !rise ? 1 : 0, paint);
      if (open && snapIn) { run.current.set(1); return; }
      // 刚挂载或半途转向时立刻同步当前高度，避免首帧闪到终态
      paint(run.current.now);
      if (run.current.goal !== (open ? 1 : 0)) run.current.go(open ? 1 : 0, TURN, () => { if (!openRef.current) setKept(false); });
    }, [open, show]);
    useEffect(() => () => run.current?.stop(), []);
    if (!show) return null;
    return h(tag, { ref: box, class: `fold-box ${cls}`, 'aria-hidden': open ? undefined : 'true', inert: !open || undefined }, h('div', { ref: inner, class: 'fold-in' }, open ? children : last.current));
  }

  /** 列表行的进出和换序：新增 260 展开，删掉留影子 260 收起，开启 flip 时换序 260 滑到新位置。 */
  class Rows extends Component {
    constructor(props) { super(props); this.runs = new Map(); this.drops = new Map(); }
    getSnapshotBeforeUpdate(prev) {
      if (prev.scope !== this.props.scope || still() || this.props.calm || !this.box) return null;
      const base = this.box.getBoundingClientRect().top, order = [], items = new Map();
      for (const el of this.box.querySelectorAll(`:scope > [data-${this.props.attr}]`)) {
        const k = el.dataset[this.props.attr];
        order.push(k);
        items.set(k, { top: el.getBoundingClientRect().top - base, h: el.getBoundingClientRect().height, el });
      }
      return { order, items };
    }
    componentDidUpdate(prev, _, snap) {
      if (prev.scope !== this.props.scope) { this.end(); return; }
      if (!snap || !this.box) return;
      const { attr, ids, tail, flip, dropCls } = this.props, prevSet = new Set(snap.order), nextSet = new Set(ids), map = new Map();
      for (const el of this.box.querySelectorAll(`:scope > [data-${attr}]`)) map.set(el.dataset[attr], el);
      const base = this.box.getBoundingClientRect().top;
      for (const k of ids) {
        if (prevSet.has(k)) continue;
        const el = map.get(k); if (!el) continue;
        const d = this.drops.get(k), fromH = d ? d.el.getBoundingClientRect().height : 0, fromO = d ? +d.el.style.opacity || 0 : 0;
        d?.stop(); this.stopKey(k);
        const toH = el.getBoundingClientRect().height;
        el.style.overflow = 'hidden'; el.style.minHeight = '0';
        const step = p => { el.style.height = `${mix(fromH, toH, p)}px`; el.style.opacity = mix(fromO, 1, clamp((p - .25) / .75, 0, 1)); };
        step(0);
        const clear = () => { el.style.height = el.style.overflow = el.style.opacity = el.style.minHeight = ''; };
        const run = tween(TURN, step, () => { clear(); this.runs.delete(k); });
        this.runs.set(k, { cancel: () => { run.cancel(); clear(); } });
      }
      for (let i = 0; i < snap.order.length; i++) {
        const k = snap.order[i]; if (nextSet.has(k)) continue;
        const info = snap.items.get(k); if (!info) continue;
        const ghost = shadow(info.el);
        if (dropCls) ghost.className = dropCls;
        ghost.removeAttribute(`data-${attr}`); ghost.style.overflow = 'hidden'; ghost.style.minHeight = '0'; ghost.style.pointerEvents = 'none';
        let ref = tail ? this.box.querySelector(tail) : null;
        for (let j = i + 1; j < snap.order.length; j++) { const after = map.get(snap.order[j]); if (after) { ref = after; break; } }
        this.box.insertBefore(ghost, ref);
        const step = p => { ghost.style.height = `${info.h * (1 - p)}px`; ghost.style.opacity = clamp((1 - p - .25) / .75, 0, 1); };
        step(0);
        const clean = () => { ghost.remove(); this.drops.delete(k); };
        const run = tween(TURN, step, clean);
        this.drops.set(k, { el: ghost, stop: () => { run.cancel(); clean(); } });
      }
      if (flip && snap.order.filter(k => nextSet.has(k)).join() !== ids.filter(k => prevSet.has(k)).join()) {
        for (const k of ids) {
          const el = map.get(k), old = snap.items.get(k); if (!el || !old) continue;
          this.stopKey(k);
          const dy = old.top - (el.getBoundingClientRect().top - base); if (Math.abs(dy) < .5) continue;
          el.style.transform = `translateY(${dy}px)`;
          const run = tween(TURN, p => { el.style.transform = `translateY(${dy * (1 - p)}px)`; }, () => { el.style.transform = ''; this.runs.delete(k); });
          this.runs.set(k, { cancel: () => { run.cancel(); el.style.transform = ''; } });
        }
      }
    }
    stopKey(k) { this.runs.get(k)?.cancel(); this.runs.delete(k); }
    end() { this.runs.forEach(r => r.cancel()); this.runs.clear(); this.drops.forEach(d => d.stop()); this.drops.clear(); }
    componentWillUnmount() { this.end(); }
    render({ tag = 'div', cls = '', children }) { return h(tag, { class: cls, ref: el => { this.box = el; } }, children); }
  }

  /* ---------- 明暗：照网页 themeSweep.ts，从点击处展开，旧画面盖在上面一点点让开 ---------- */
  function sweepFrames(x, y, W, H, dark) {
    const radius = Math.hypot(Math.max(x, W - x), Math.max(y, H - y)), step = Math.min(9, Math.max(4, radius * .006)), angle = Math.atan2(H / 2 - y, W / 2 - x), count = 32;
    const rays = Array.from({ length: count }, (_, i) => { const a = 2 * Math.PI * i / count, phase = a - angle; return { x: Math.cos(a), y: Math.sin(a), phase, spread: 1 + .088 * Math.sin(phase * 3) + .045 * Math.sin(phase * 5 + .7) }; });
    const coord = ([u, v]) => `${(x + u).toFixed(2)} ${(y + v).toFixed(2)}`, lean = (a, b, c) => [a[0] + (b[0] - c[0]) / 6, a[1] + (b[1] - c[1]) / 6];
    return Array.from({ length: 9 }, (_, i) => {
      const t = i / 8, base = radius * 1.18 * t, wave = Math.sin(Math.PI * t);
      let path = `M-1 -1 H${W + 1} V${H + 1} H-1 Z`;
      for (const band of [0, .86, 1.04, 1.74, 1.83]) {
        const pts = rays.map(ray => { const bend = Math.sin(ray.phase * 4 + t * 4) * (dark ? 1 : -1), r = base * ray.spread + step * wave * (bend * 4 + band * (1.65 + bend * .6)); return [ray.x * r, ray.y * r]; });
        path += `M${coord(pts[0])}`;
        for (let j = 0; j < count; j++) { const here = pts[j], next = pts[(j + 1) % count]; path += `C${coord(lean(here, next, pts[(j + count - 1) % count]))} ${coord(lean(next, here, pts[(j + 2) % count]))} ${coord(next)}`; }
        path += 'Z';
      }
      return { clipPath: `path(evenodd, "${path}")` };
    });
  }
  let sweeping = null;
  function sweepTheme(phone, x, y, dark, apply) {
    if (still()) { sweeping?.cancel(); apply(); return; }
    const prev = sweeping ? sweeping.freeze() : null;
    const prevScrolls = prev ? [...prev.querySelectorAll('.layer')].map(el => [el, el.scrollTop]) : [];
    const old = document.createElement('div');
    old.className = 'fade-theme'; old.dataset.theme = dark ? 'light' : 'dark'; old.style.background = 'var(--page)'; old.style.color = 'var(--ink)';
    const live = [...phone.children].filter(el => !el.classList.contains('fade-theme'));
    const copies = live.map(shadow);
    old.append(...copies);
    if (prev) old.append(prev);
    phone.append(old);
    live.forEach((el, i) => keepScroll(el, copies[i]));
    prevScrolls.forEach(([el, top]) => { el.scrollTop = top; });
    apply();
    const anim = old.animate(sweepFrames(x, y, phone.clientWidth, phone.clientHeight, dark), { duration: 555 * rate(), fill: 'both', easing: 'cubic-bezier(.32,.13,.23,1)' });
    const off = Motion.onChange(() => { if (still()) ctrl.cancel(); });
    const ctrl = {
      cancel() { off(); anim.cancel(); old.remove(); if (sweeping === ctrl) sweeping = null; },
      freeze() {
        off();
        // 没走完又点时，连同未揭开的部分一起定格当旧画面
        const clip = getComputedStyle(old).clipPath;
        anim.cancel();
        old.className = 'fade-prev';
        old.style.clipPath = clip && clip !== 'none' ? clip : '';
        if (sweeping === ctrl) sweeping = null;
        return old;
      },
    };
    sweeping = ctrl;
    anim.finished.then(() => ctrl.cancel(), () => {});
  }

  root.Moves = { createWipe, shadow, keepScroll, leave, Swap, Dock, Glider, Fold, Rows, sweepTheme };
})(window);

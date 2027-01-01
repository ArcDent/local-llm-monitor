/*
 * 换页裁切、内容交接、四格悬浮栏变形与竖向滑块（v2）。
 * 新增 ops 双圆弧脉冲揭开前沿、GliderY（推荐档位竖向选中线）与保存条/开启生产提交条的悬浮栏变形。
 */
(function (root) {
  'use strict';
  const { h, Component, render } = preact, { useRef, useLayoutEffect, useState } = preactHooks;
  const { TURN, PAGE, clamp, mix, ease, tween, value, still, animate, FLOW } = Motion;
  const NS = 'http://www.w3.org/2000/svg';

  const n1 = v => v.toFixed(1);
  function across(q, W, H, dir, lead, cuts, tip) {
    const X = v => n1(dir > 0 ? v : W - v), back = dir > 0 ? 0 : W, k = 4 * q * (1 - q), at = y => clamp(W * q + k * lead(y), 0, W);
    const ys = new Set([0, H, ...(cuts || []), ...(tip === undefined ? [] : [tip])]);
    if (!cuts) for (let y = 0; y < H; y += 5) ys.add(y);
    const list = [...ys].filter(y => y >= 0 && y <= H).sort((m, n) => m - n);
    let line = `M${X(at(list[0]))} 0`;
    for (let i = 1; i < list.length; i++) {
      if (cuts) line += `L${X(at(list[i - 1] + .5))} ${n1(list[i])}L${X(at(Math.min(H, list[i] + .5)))} ${n1(list[i])}`;
      else line += `L${X(at(list[i]))} ${n1(list[i])}`;
    }
    return { clip: `${line}L${back} ${H}L${back} 0Z`, line };
  }
  const FRONTS = {
    dash: (q, W, H, o) => across(q, W, H, o.dir, y => { const u = (y - (o.at[0] ?? H / 3)) / 160; return 56 * Math.max(0, 1 - u * u) ** 2; }),
    // 管理操作台：双圆弧脉冲前沿（顶部双入口 + 服务与资源清单），滚出视口时兜底 [0.28H, 0.62H]
    ops: (q, W, H, o) => across(q, W, H, o.dir, y => {
      let d = 0;
      for (const cy of (o.at.length ? o.at : [H * .28, H * .62])) {
        const u = (y - cy) / 92;
        if (Math.abs(u) < 1) d = Math.max(d, 42 * (1 - u * u) ** 2);
      }
      return d;
    }),
    gpu: (q, W, H, o) => across(q, W, H, o.dir, y => { let d = 0; for (const [top, end] of o.at) { const u = (y - (top + end) / 2) / Math.max(1, (end - top) / 2); if (Math.abs(u) < 1) d = Math.max(d, 36 * Math.sqrt(1 - u * u)); } return d; }),
    set: (q, W, H, o) => across(q, W, H, o.dir, y => { let i = 0; o.at.forEach((top, k) => { if (y >= top) i = k; }); return -14 * i; }, o.at),
    box: (q, W, H, o) => across(q, W, H, -1, y => 52 * Math.max(0, 1 - Math.abs(y - (o.at[0] ?? H / 2)) / 96), null, o.at[0] ?? H / 2),
    notes: (q, W, H, o) => across(q, W, H, -1, y => 64 * ((o.at[0] ?? H / 2) - y) / H),
    bind: (q, W, H, o) => {
      const [v, u = W / 2] = o.at, l = (1 - q) * u, t = (1 - q) * v, r = u + q * (W - u), b = v + q * (H - v), c = Math.min(8 * (1 - q), (r - l) / 2, (b - t) / 2), a = `A${n1(c)} ${n1(c)} 0 0 1 `;
      return { clip: `M${n1(l + c)} ${n1(t)}H${n1(r - c)}${a}${n1(r)} ${n1(t + c)}V${n1(b - c)}${a}${n1(r - c)} ${n1(b)}H${n1(l + c)}${a}${n1(l)} ${n1(b - c)}V${n1(t + c)}${a}${n1(l + c)} ${n1(t)}Z`, line: 'M0 0' };
    },
    detail: (q, W, H, o) => { const a = o.at[0], up = n1(a * (1 - q)), down = n1(a + (H - a) * q); return { clip: `M0 ${up}H${W}V${down}H0Z`, line: (a >= 96 ? `M0 ${up}H${W}` : '') + (H - a >= 96 ? `M0 ${down}H${W}` : '') || 'M0 0' }; },
  };

  function createWipe(box, top, kind, options, onStep) {
    const W = box.clientWidth, H = box.clientHeight, svg = document.createElementNS(NS, 'svg'), path = document.createElementNS(NS, 'path');
    svg.setAttribute('class', 'edge'); svg.append(path); box.append(svg);
    if (options.color) path.style.stroke = options.color;
    const opts = { dir: 1, at: [], ...options };
    const fn = FRONTS[kind] || FRONTS.box;
    const v = value(options.from ?? 0, p => {
      const { clip, line } = fn(p, W, H, opts);
      top.style.clipPath = `path("${clip}")`;
      path.setAttribute('d', line);
      path.style.opacity = clamp(Math.min(p, 1 - p) / .12, 0, 1) * (options.color ? 1 : 0);
      onStep?.(p);
    });
    v.set(options.from ?? 0);
    return {
      kind, top, get p() { return v.now; }, get goal() { return v.goal; },
      go(to, done, ms = PAGE) { v.go(to, ms, done); }, set(p) { v.set(p); },
      clear() { v.stop(); top.style.clipPath = ''; svg.remove(); },
    };
  }

  function silent(el) {
    el.inert = true; el.setAttribute('aria-hidden', 'true'); return el;
  }
  function shadow(el) {
    // 不能深拷贝含密钥的子树，连临时副本也只建空输入框。
    const clone = node => {
      if (node.nodeType !== 1) return node.cloneNode();
      if (node.matches('input[type=password],input[name=key]')) {
        const blank = document.createElement('input'); blank.className = node.className;
        blank.type = 'password'; blank.placeholder = '••••••••'; return blank;
      }
      const copy = node.cloneNode(false);
      for (const child of node.childNodes) copy.append(clone(child));
      if (node.tagName === 'CANVAS' && node.width) copy.getContext('2d').drawImage(node, 0, 0);
      if (node.tagName === 'SELECT') copy.value = node.value;
      copy.removeAttribute('id'); return copy;
    };
    return silent(clone(el));
  }
  const keepScroll = (el, copy) => { copy.scrollTop = el.scrollTop; };

  const out = (from, t) => from * (1 - clamp(t / .4, 0, 1));
  const into = (from, t) => (from ? mix(from, 1, clamp(t, 0, 1)) : clamp((t - .4) / .6, 0, 1));

  function lockIncoming(inner, locked) {
    inner.inert = locked;
    inner.style.pointerEvents = locked ? 'none' : '';
  }

  class Swap extends Component {
    getSnapshotBeforeUpdate(prev) {
      if (prev.k === this.props.k || still() || this.props.now) return null;
      return { k: prev.k, tall: this.box.getBoundingClientRect().height, ghost: shadow(this.inner), o: this.run ? +this.inner.style.opacity || 0 : 1, way: prev.at !== this.props.at ? this.props.way || 0 : 0 };
    }
    componentDidUpdate(prev, _, snap) {
      if (this.props.now || (prev.k !== this.props.k && !snap)) { this.end(); return; }
      if (!snap) return;
      const same = this.ghost && this.gk === this.props.k ? +this.ghost.style.opacity || 0 : 0;
      this.end();
      const { box, inner } = this, to = box.getBoundingClientRect().height;
      snap.ghost.classList.add('swap-ghost');
      this.ghost = snap.ghost; this.gk = snap.k;
      box.append(snap.ghost); box.style.overflow = 'hidden';
      const step = t => {
        box.style.height = `${mix(snap.tall, to, ease.flow(t))}px`;
        snap.ghost.style.opacity = out(snap.o, t);
        inner.style.opacity = into(same, t);
        if (snap.way) { snap.ghost.style.transform = `translateX(${16 * snap.way * ease.flow(clamp(t / .4, 0, 1))}px)`; inner.style.transform = `translateX(${-16 * snap.way * (1 - ease.flow(clamp((t - .4) / .6, 0, 1)))}px)`; }
        lockIncoming(this.inner, t < 0.4);
      };
      step(0);
      this.run = tween(this.props.ms || TURN, step, () => this.end(), ease.linear);
    }
    end() {
      this.run?.cancel(); this.run = null;
      this.ghost?.remove(); this.ghost = null;
      if (this.box) this.box.style.cssText = '';
      if (this.inner) { this.inner.style.opacity = this.inner.style.transform = ''; lockIncoming(this.inner, false); }
    }
    componentWillUnmount() { this.end(); }
    render({ children, cls = '' }) { return h('div', { class: `swap ${cls}`, ref: el => { this.box = el; } }, h('div', { ref: el => { this.inner = el; } }, children)); }
  }

  /** 同一块内容换了高度：外高从眼前的值接着走，内容当场到位，新出现的部分淡入。 */
  class Tall extends Component {
    getSnapshotBeforeUpdate(prev) { return prev.k !== this.props.k && !still() && this.box ? this.box.getBoundingClientRect().height : null; }
    componentDidUpdate(_, __, from) {
      if (from === null) return;
      this.end();
      const box = this.box, to = box.getBoundingClientRect().height, fresh = this.props.now ? [] : [...box.querySelectorAll('[data-fresh]')];
      const step = t => { const q = ease.flow(t); box.style.height = `${mix(from, to, q)}px`; fresh.forEach(el => { el.style.opacity = into(0, t); }); };
      box.style.overflow = 'hidden'; box.style.minHeight = '0'; step(0);
      this.run = tween(TURN, step, () => this.end(), ease.linear); this.fresh = fresh;
    }
    end() { this.run?.cancel(); this.run = null; this.fresh?.forEach(el => { el.style.opacity = ''; }); this.fresh = null; if (this.box) this.box.style.height = this.box.style.overflow = this.box.style.minHeight = ''; }
    componentWillUnmount() { this.end(); }
    render({ children, cls = '' }) { return h('div', { class: cls, ref: el => { this.box = el; } }, children); }
  }

  class Dock extends Component {
    size() {
      const el = this.inner.firstElementChild;
      const mode = this.props.mode;
      const r = mode === 'sure' || mode === 'bar' ? 18 : (48 + 16 * this.props.fs) / 2;
      return { w: el.offsetWidth + 2, h: el.offsetHeight + 2, r };
    }
    measure() { this.props.measure(this.at.h * (1 - this.tuck.now)); }
    put({ w, h: tall, r }) { Object.assign(this.box.style, { width: `${w}px`, height: `${tall}px`, borderRadius: `${r}px` }); this.at = { w, h: tall, r }; this.measure(); }
    componentDidMount() {
      this.tuck = value(+this.props.tucked, p => { this.box.style.setProperty('--tuck', p); this.measure(); });
      this.put(this.size()); this.tuck.set(+this.props.tucked);
    }
    getSnapshotBeforeUpdate(prev) {
      if (prev.k === this.props.k || prev.hidden || this.props.hidden) return null;
      return { k: prev.k, at: this.at, ghost: shadow(this.inner), o: this.inner.style.opacity === '' ? 1 : +this.inner.style.opacity };
    }
    componentDidUpdate(prev, _, snap) {
      if (prev.tucked !== this.props.tucked) this.tuck.go(+this.props.tucked);
      if (this.props.hidden) { this.end(false); return; }
      if (prev.hidden) {
        this.put(this.size());
        animate(this.box, [{ transform: 'translateY(100px)' }, { transform: 'none' }], { duration: TURN, easing: FLOW });
        return;
      }
      if (!snap) {
        if (this.peekFrom) return;
        const to = this.size();
        // 读数换行时更新目标尺寸，不提前解除交接前 40% 的点击锁。
        if (this.run && this.ghost) { Object.assign(this.dest, to); return; }
        if (this.run && this.dest?.h === to.h && this.dest?.w === to.w) return;
        if (this.at.h !== to.h || this.at.w !== to.w) {
          const from = this.at; this.end(false); this.dest = to;
          this.run = tween(TURN, p => this.put({ w: mix(from.w, to.w, p), h: mix(from.h, to.h, p), r: mix(from.r, to.r, p) }), () => this.end());
        }
        return;
      }
      const same = this.ghost && this.gk === this.props.k ? +this.ghost.style.opacity || 0 : 0;
      this.end(false);
      const to = this.dest = this.size();
      const cancel = this.inner.querySelector('.sure button');
      if (still() || this.props.now) { this.put(to); cancel?.focus({ preventScroll: true }); return; }
      this.ghost = snap.ghost; this.gk = snap.k; snap.ghost.classList.add('ghost');
      this.box.append(snap.ghost);
      const step = t => {
        const q = ease.flow(t);
        this.put({ w: mix(snap.at.w, to.w, q), h: mix(snap.at.h, to.h, q), r: mix(snap.at.r, to.r, q) });
        snap.ghost.style.opacity = prev.tucked ? 0 : out(snap.o, t);
        this.inner.style.opacity = this.props.tucked ? 0 : into(same, t);
        const unlocking = this.inner.inert && t >= .4;
        lockIncoming(this.inner, t < 0.4);
        if (unlocking) cancel?.focus({ preventScroll: true });
      };
      step(0);
      const page = [prev.k, this.props.k].some(k => k === 'tabs' || k === 'launch') && !prev.tucked && !this.props.tucked && prev.mode !== 'sure' && this.props.mode !== 'sure';
      this.run = tween(page ? this.props.pace : TURN, step, () => this.end(), ease.linear);
    }
    peek(p, vnode, k) {
      if (!this.peekFrom || this.gk !== k) {
        this.end();
        this.peekFrom = { ...this.at };
        this.ghost = silent(document.createElement('div'));
        this.ghost.className = 'dock-in ghost';
        this.gk = k;
        render(vnode, this.ghost);
        this.box.append(this.ghost);
        const target = this.ghost.firstElementChild;
        this.peekTo = target ? { w: target.offsetWidth + 2, h: target.offsetHeight + 2, r: (48 + 16 * this.props.fs) / 2 } : this.peekFrom;
      }
      const t = 1 - p, q = ease.flow(t);
      if (this.peekFrom && this.peekTo) this.put({ w: mix(this.peekFrom.w, this.peekTo.w, q), h: mix(this.peekFrom.h, this.peekTo.h, q), r: mix(this.peekFrom.r, this.peekTo.r, q) });
      this.inner.style.opacity = out(1, t); this.ghost.style.opacity = into(0, t);
    }
    unpeek(left) {
      if (!this.peekFrom) return;
      const a = +this.inner.style.opacity, b = +this.ghost.style.opacity, ghost = this.ghost, inner = this.inner;
      const cur = { ...this.at }, backTo = this.peekFrom || this.size();
      this.run = tween(Math.max(120, PAGE * left), t => {
        const q = ease.flow(t);
        this.put({ w: mix(cur.w, backTo.w, q), h: mix(cur.h, backTo.h, q), r: mix(cur.r, backTo.r, q) });
        ghost.style.opacity = mix(b, 0, clamp(t * 1.6, 0, 1));
        inner.style.opacity = mix(a, 1, t);
      }, () => this.end(), ease.linear);
    }
    end(settle = true) {
      this.run?.cancel(); this.run = null;
      if (this.peekFrom && this.ghost) { render(null, this.ghost); this.peekFrom = null; }
      this.ghost?.remove(); this.ghost = null;
      if (this.inner) { this.inner.style.opacity = ''; lockIncoming(this.inner, false); }
      if (settle && this.box && this.inner?.firstElementChild) this.put(this.size());
    }
    componentWillUnmount() { this.tuck.stop(); this.run?.cancel(); if (this.peekFrom && this.ghost) render(null, this.ghost); }
    render({ children, hidden, tucked, away, label }) { return h('div', { class: 'dock', hidden, inert: away || tucked, role: 'group', 'aria-label': label, ref: el => { this.box = el; } }, h('div', { class: 'dock-in', ref: el => { this.inner = el; } }, children)); }
  }

  function Glider({ index, count, inset = 0, wide = 32, ms = PAGE, full = false }) {
    const bar = useRef(null), at = useRef(null), run = useRef(null), now = useRef(index);
    now.current = index;
    const spot = i => {
      const pw = bar.current.parentElement.clientWidth - inset * 2;
      const w = pw / count;
      if (full) return [inset + w * i, inset + w * (i + 1)];
      const a = inset + w * i + w / 2 - wide / 2;
      return [a, a + wide];
    };
    const put = (a, b) => { at.current = [a, b]; bar.current.style.transform = `translateX(${a}px)`; bar.current.style.width = `${Math.max(0, b - a)}px`; };
    useLayoutEffect(() => {
      const from = at.current, [a, b] = spot(index);
      run.current?.cancel(); run.current = null;
      if (!from || still() || Math.abs(from[0] - a) < .5) { put(a, b); return; }
      const da = a - from[0], db = b - from[1], out = Math.min(8, Math.abs(da) / 2, Math.abs(db) / 2);
      run.current = tween(ms, t => { const q = ease.flow(t), e = 2 * out * q * (1 - q); put(from[0] + da * q - e, from[1] + db * q + e); }, () => { run.current = null; }, ease.linear);
    }, [index, count]);
    useLayoutEffect(() => {
      const watch = new ResizeObserver(() => { if (bar.current && !run.current) { const [a, b] = spot(now.current); put(a, b); } });
      watch.observe(bar.current.parentElement);
      return () => { watch.disconnect(); run.current?.cancel(); };
    }, []);
    return h('i', { class: 'glider', ref: bar });
  }

  /** 竖向选中线（用于开启生产三档推荐）。 */
  function GliderY({ selector, watchKey }) {
    const bar = useRef(null), at = useRef(null), run = useRef(null);
    const measure = () => {
      const host = bar.current?.parentElement, hit = host?.querySelector(selector);
      if (!host || !hit) return null;
      const hr = host.getBoundingClientRect(), r = hit.getBoundingClientRect();
      return [r.top - hr.top + 8, r.bottom - hr.top - 8];
    };
    const put = (a, b) => { at.current = [a, b]; bar.current.style.transform = `translateY(${a}px)`; bar.current.style.height = `${Math.max(12, b - a)}px`; };
    useLayoutEffect(() => {
      const next = measure();
      if (!next) { if (bar.current) bar.current.style.opacity = '0'; return; }
      bar.current.style.opacity = '1';
      const from = at.current;
      run.current?.cancel(); run.current = null;
      if (!from || still() || Math.abs(from[0] - next[0]) < .5) { put(next[0], next[1]); return; }
      run.current = tween(TURN, p => put(mix(from[0], next[0], p), mix(from[1], next[1], p)), () => { run.current = null; });
    }, [watchKey]);
    useLayoutEffect(() => () => run.current?.cancel(), []);
    return h('i', { class: 'glider-y', ref: bar });
  }

  /** 晚 120ms 再淡入的提示，读得快时根本不出现。 */
  function Late({ children, ...rest }) {
    const ref = useRef(null);
    useLayoutEffect(() => { const run = animate(ref.current, [{ opacity: 0 }, { opacity: 1 }], { duration: 170, delay: 120, fill: 'both', easing: FLOW }); return () => run.cancel(); }, []);
    return h('p', { ref, ...rest }, children);
  }

  function Fold({ open, children, cls = '', snapIn, tag = 'div', ms = TURN }) {
    const box = useRef(null), inner = useRef(null), run = useRef(null), last = useRef(children);
    const init = useRef(open), openRef = useRef(open);
    const [kept, setKept] = useState(open);
    openRef.current = open;
    if (open) last.current = children;
    const show = open || kept;
    const paint = p => {
      if (!box.current || !inner.current) return;
      box.current.style.height = p >= 1 ? '' : `${p * inner.current.getBoundingClientRect().height}px`;
      box.current.style.overflow = p >= 1 ? '' : 'hidden';
      box.current.style.pointerEvents = openRef.current ? '' : 'none';
      inner.current.style.opacity = p >= 1 ? '' : clamp((p - .25) / .75, 0, 1);
      if (ms === 180) inner.current.style.transform = `scale(${.94 + .06 * p})`;
    };
    useLayoutEffect(() => {
      if (open && !kept) setKept(true);
      if (!box.current) return;
      run.current ??= value(init.current || (open && snapIn) ? 1 : 0, paint);
      if (open && snapIn) { run.current.set(1); return; }
      paint(run.current.now);
      if (run.current.goal !== (open ? 1 : 0)) run.current.go(open ? 1 : 0, ms, () => { if (!openRef.current) setKept(false); });
    }, [open, show, snapIn]);
    useLayoutEffect(() => () => run.current?.stop(), []);
    if (!show) return null;
    return h(tag, { ref: box, class: `fold-box ${cls}`, 'aria-hidden': open ? undefined : 'true', inert: !open || undefined }, h('div', { ref: inner, class: 'fold-in' }, open ? children : last.current));
  }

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
          el.style.transform = ''; const dy = old.top - (el.getBoundingClientRect().top - base); if (Math.abs(dy) < .5) continue;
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
    const old = silent(document.createElement('div'));
    old.className = 'fade-theme'; old.dataset.theme = dark ? 'light' : 'dark'; old.style.background = 'var(--page)'; old.style.color = 'var(--ink)';
    const live = [...phone.children].filter(el => !el.classList.contains('fade-theme'));
    const copies = live.map(shadow);
    old.append(...copies);
    if (prev) old.append(prev);
    phone.append(old);
    live.forEach((el, i) => keepScroll(el, copies[i]));
    prevScrolls.forEach(([el, top]) => { el.scrollTop = top; });
    apply();
    const anim = animate(old, sweepFrames(x, y, phone.clientWidth, phone.clientHeight, dark), { duration: 555, fill: 'both', easing: FLOW }, () => ctrl.cancel());
    const off = Motion.onChange(() => { if (still()) ctrl.cancel(); });
    const ctrl = {
      cancel() { off(); anim.cancel(); old.remove(); if (sweeping === ctrl) sweeping = null; },
      freeze() {
        off();
        const clip = getComputedStyle(old).clipPath;
        anim.cancel(); old.className = 'fade-prev'; old.style.clipPath = clip && clip !== 'none' ? clip : '';
        if (sweeping === ctrl) sweeping = null;
        return old;
      },
    };
    sweeping = ctrl;

  }


  // 退出期间只剩无交互的画面和拦截层，原触发按钮在最后一帧才拿回焦点。
  class Popup extends Component {
    getSnapshotBeforeUpdate(prev) {
      if (!prev.kind || this.props.kind || still()) return null;
      const copy = shadow(this.box.firstElementChild);
      const menu = this.box.querySelector('.menu,.sheet-body');
      if (menu) this.scroll = menu.scrollTop;
      return copy;
    }
    componentDidMount() { this.componentDidUpdate({}); }
    componentDidUpdate(prev, _, copy) {
      const { kind, trigger, fault } = this.props, box = this.box;
      if (prev.kind === kind && !fault) return;
      this.run?.cancel();
      if (kind) {
        const resumed = this.last === kind && this.ghost;
        this.last = kind; this.trigger = trigger || this.trigger;
        this.ghost?.remove(); this.ghost = null;
        const body = box.querySelector('.menu,.save,.sheet'), distance = body.matches('.save,.sheet') ? 14 : body.style.bottom ? 5 : -5;
        const from = resumed ? +box.style.opacity : 0, y = resumed ? this.y : distance;
        const step = p => { box.style.opacity = mix(from, 1, p); this.y = y * (1 - p); body.style.transform = `translateY(${this.y}px)`; };
        box.dataset.phase = 'entering'; step(0);
        this.run = tween(fault ? 0 : 170, step, () => { box.dataset.phase = 'open'; });
        if (!resumed) body.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
      } else if (prev.kind) {
        box.dataset.phase = 'exiting'; this.ghost = copy;
        if (copy) { box.append(copy); const menu = copy.querySelector('.menu,.sheet-body'); if (menu) menu.scrollTop = this.scroll; }
        const from = +box.style.opacity;
        this.run = tween(120, p => { box.style.opacity = from * (1 - p); }, () => {
          copy?.remove(); this.ghost = null; delete box.dataset.phase;
          this.props.closed(); this.trigger?.focus({ preventScroll: true }); this.trigger = null;
        }, ease.exit);
      }
    }
    componentWillUnmount() { this.run?.cancel(); }
    render({ children }) { return h('div', { class: 'popup', ref: el => { this.box = el; } }, children); }
  }

  function installPress(phone, ctx) {
    const active = new Map(), blocked = new Set();
    let finger, released, serial = 0;
    const draw = (g, p) => {
      g.p = p; g.el.style.setProperty('--p', p); g.el.rail?.(p);
    };
    function stop(g, reset = true) {
      if (!g) return;
      clearTimeout(g.timer); cancelAnimationFrame(g.frame); g.run?.cancel(); active.delete(g.el);
      if (reset) draw(g, 0);
    }
    const valid = g => !g.invalid && g.el.isConnected && !g.el.disabled && !g.el.closest('[inert],.rest,[hidden]') && g.key === ctx.key(g.el);
    function rise(g) {
      clearTimeout(g.timer); g.run?.cancel();
      const from = g.p;
      g.run = tween(Math.max(1000 / 120, 60 * (1 - from)), t => {
        draw(g, mix(from, 1, t));
        if (g.p >= .8 && g.quick && !g.frame && !still()) g.frame = requestAnimationFrame(() => release(g));
      }, null, ease.touch);
    }
    function release(g, cancelled = false) {
      if (active.get(g.el) !== g) return;
      stop(g, false);
      if (g.p < .001 || still()) { draw(g, 0); return; }
      const from = g.p; active.set(g.el, g);
      g.run = tween(cancelled ? Math.max(1000 / 120, 60 * from) : 120, t => draw(g, from * (1 - t)), () => active.delete(g.el), cancelled ? ease.touch : ease.exit);
    }
    function cancel(hard = false) {
      const g = finger || released; if (!g) return;
      finger = released = null; blocked.add(g.id);
      if (hard) stop(g); else release(g, true);
      ctx.unhold();
    }
    const down = e => {
      if (e.button) return;
      if (!phone.contains(e.target)) { cancel(); return; }
      if (finger) { cancel(); blocked.add(e.pointerId); return; }
      released = null; blocked.delete(e.pointerId);
      const el = e.target.closest('button');
      if (!el || el.disabled || el.closest('[inert]')) { blocked.add(e.pointerId); return; }
      const old = active.get(el); stop(old, false);
      const g = finger = { el, id: e.pointerId, seq: ++serial, p: old?.p || 0, key: ctx.key(el), rect: el.getBoundingClientRect(), x: e.clientX, y: e.clientY };
      ctx.hold(el); active.set(el, g);
      if (e.pointerType === 'touch' && el.closest('.layer,.menu,.dialog-body')) g.timer = setTimeout(() => { if (finger === g && valid(g)) rise(g); }, 100);
      else rise(g);
    };
    const move = e => {
      if (!finger || finger.id !== e.pointerId) return;
      const { rect: r, x, y } = finger, a = e.clientX, b = e.clientY;
      if (a < r.left || a > r.right || b < r.top || b > r.bottom || Math.hypot(a - x, b - y) >= 8) cancel();
    };
    function up(e) {
      move(e);
      if (finger?.id !== e.pointerId) return;
      if (!valid(finger)) { cancel(true); return; }
      released = finger; finger = null; clearTimeout(released.timer);
      const g = released;
      g.frame = requestAnimationFrame(() => { if (released === g) { ctx.unhold(); release(g, true); released = null; } });
    }
    addEventListener('pointerdown', down, true); addEventListener('pointermove', move, true); addEventListener('pointerup', up, true);
    for (const type of ['lostpointercapture', 'pointercancel']) addEventListener(type, e => { if (finger?.id === e.pointerId) cancel(); }, true);
    addEventListener('blur', () => cancel());
    phone.addEventListener('scroll', e => { if (finger && e.target.contains(finger.el)) cancel(); }, true);
    phone.addEventListener('keydown', e => {
      if (!e.repeat && ['Enter', ' '].includes(e.key) && e.target.matches('button')) down({ target: e.target, pointerId: -1 });
    }, true);
    phone.addEventListener('keyup', e => { if (finger?.id === -1 && e.key === ' ') up({ pointerId: -1 }); }, true);
    phone.addEventListener('click', e => {
      const el = e.target.closest('button');
      const g = released || (finger?.id === -1 ? finger : null);
      if (e.target.closest('[inert],.popup[data-phase=exiting]') || (e.detail && (blocked.has(e.pointerId) || !g || !valid(g) || g.el !== el)) || (el && el.disabled)) {
        if (!el && !e.target.closest('.popup[data-phase=exiting],[inert]')) return;
        e.preventDefault(); e.stopImmediatePropagation(); cancel(true); return;
      }
      if (!el) return;
      const hit = g || { el, key: ctx.key(el), seq: ++serial, p: 0 };
      const p = hit.p; stop(hit); released = finger = null;
      // 先清旧控件再执行业务，只有原入口仍在时才恢复按压进度。
      const after = () => {
        ctx.unhold();
        if (!valid(hit) || still() || hit.seq !== serial || el.matches('.auto-arrows button')) return;
        active.set(el, hit); draw(hit, p); hit.frame = 0;
        if (p >= .8) release(hit); else { hit.quick = true; rise(hit); }
      };
      phone.addEventListener('click', after, { once: true });
    }, true);
    const validate = () => {
      for (const g of active.values()) if (!valid(g)) {
        if (g === finger || g === released) { blocked.add(g.id); g.invalid = true; }
        stop(g);
      }
    };
    const clear = () => { cancel(true); for (const g of active.values()) stop(g); blocked.clear(); };
    Motion.onChange(() => { if (still()) for (const g of active.values()) if (g !== finger) stop(g); });
    return { validate, clear, cancel };
  }

  root.Moves = { cancelTheme: () => sweeping?.cancel(), createWipe, shadow, keepScroll, silent, installPress, Popup, Swap, Tall, Late, Dock, Glider, GliderY, Fold, Rows, sweepTheme };
})(window);

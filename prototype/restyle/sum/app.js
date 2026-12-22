/*
 * 合计：每行的生成吞吐是一个加数，大括号合到右边的总数。
 * 专属主动作：行内色条与单 Canvas 总和色块共用累计占比边界，同帧 180ms 同步重分配（误差 <= 1px）；大括号仅在几何高度变化时平滑重算。
 * 交互逻辑在 shared/board.js，这里只管画。
 */
(function () {
  'use strict';
  const { h, s, set, text, keyed, linear, logScale, timeTicks, line, area, stack, tween, settle, makeWay, digits, panel, clamp, ok, p1, wasDragged } = Kit;
  const board = Board.create(), { RANGES, PRESETS, fmt } = board;
  const app = document.getElementById('app');
  const color = slot => `var(--c${slot})`;
  const tight = matchMedia('(max-width: 1240px)'), gutter = () => tight.matches ? 42 : 0;
  let ui = {};
  let lastOp = null;

  /* 颜色缓存供总和 Canvas 渲染使用 */
  let palCache = null, palKey = '';
  function getPal() {
    const key = (document.documentElement.dataset.theme || 'auto') + '|' + matchMedia('(prefers-color-scheme: dark)').matches;
    if (palCache && palKey === key) return palCache;
    palKey = key;
    const probe = h('i', { hidden: true });
    document.body.append(probe);
    const read = name => { probe.style.color = `var(--${name})`; return getComputedStyle(probe).color; };
    palCache = { page: read('page'), mute: read('mute'), rest: read('rest') };
    for (let i = 1; i <= 12; i++) palCache['c' + i] = read('c' + i);
    probe.remove();
    return palCache;
  }

  /* ---------- 悬浮明细 ---------- */
  const tip = panel({
    className: 'panel',
    draw(body, p) {
      const d = board.detail(p.kind, p.arg);
      if (!d) return false;
      body.append(h('h3', { class: d.slot ? 'who-band' : null, style: d.slot ? { '--c': color(d.slot) } : null }, d.title), h('div', { class: 'in' },
        h('div', { class: 'pv fat' + (String(d.value).length > 7 || /[\u4e00-\u9fff]/.test(d.value) ? ' long' : '') }, d.value, ' ', h('small', null, d.unit)),
        d.note ? h('p', null, d.note) : null,
        d.rows.length ? h('dl', null, d.rows.map(r => h('div', { style: { '--c': r.slot || d.slot ? color(r.slot || d.slot) : 'var(--soft)' } },
          h('dt', null, r.label, r.est ? h('em', null, '估算') : null, r.sub ? h('em', null, r.sub) : null), h('dd', null, r.value),
          ok(r.share) ? h('div', { class: 'share' + (r.est ? ' est' : '') }, h('i', { style: { width: p1(r.share * 100) + '%' } })) : null))) : null,
        d.logs?.length ? h('pre', null, d.logs.join('\n')) : null));
    },
  });

  /* ---------- 页面骨架 ---------- */
  const ICON = { restart: 'M13 8a5 5 0 1 1-1.5-3.6M13.2 1.8v3h-3', stop: 'M4 4h8v8H4z', theme: 'M8 2a6 6 0 1 0 0 12zM8 2a6 6 0 0 1 0 12' };
  const icon = name => s('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: name === 'restart' ? 'none' : 'currentColor', stroke: 'currentColor', 'stroke-width': name === 'restart' ? 2.2 : 0, 'aria-hidden': 'true' }, s('path', name === 'theme' ? { d: 'M8 2a6 6 0 1 0 0 12z' } : { d: ICON[name] }), name === 'theme' ? s('circle', { cx: 8, cy: 8, r: 6, fill: 'none', 'stroke-width': 2, stroke: 'currentColor' }) : null);

  let scaleTween = null, braceTween = null, lastBraceH = 0;
  let curBounds = new Map(); // id -> { p0, p1 }
  let hitRects = []; // [{ id, x0, x1 }]

  function build(view) {
    ui = {};
    scaleTween?.cancel(); braceTween?.cancel();
    lastBraceH = 0; curBounds.clear(); hitRects = [];
    const dark = () => (document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')) === 'dark';
    const word = (label, on) => h('button', { type: 'button', class: 'word', onclick: on }, label);
    const cell = (cls, label) => h('span', { class: 'n ' + cls, 'data-label': label || null });
    ui.conn = h('span'); ui.num = h('span', { class: 'num fat' });
    ui.totalCv = h('canvas', { class: 'total-cv', 'aria-hidden': 'true' });
    ui.total = tip.attach(h('div', {
      class: 'total', tabindex: 0,
      onclick: e => {
        if (wasDragged() || !hitRects.length) return;
        const x = e.clientX - ui.total.getBoundingClientRect().left;
        const hit = hitRects.find(r => x >= r.x0 && x <= r.x1);
        if (hit) board.focus(hit.id);
      },
    }, ui.totalCv, ui.num), { kind: 'total', arg: 'gen' });
    ui.say = h('div', { class: 'say', 'aria-live': 'off' });
    ui.rowsBox = h('div', { class: 'rows', role: 'table', 'aria-label': '生产实例' });
    ui.brace = s('path', { fill: 'none', stroke: 'currentColor', 'stroke-width': 5 });
    ui.pre = tip.attach(cell('c-pre', '提示处理吞吐'), { kind: 'total', arg: 'pre' });
    ui.load = tip.attach(cell('c-load', '处理中 / 排队'), { kind: 'total', arg: 'run' });
    ui.vram = tip.attach(cell('c-vram'), { kind: 'vram' });
    ui.capsBox = h('section', { class: 'caps', 'aria-label': '显存和内存' });
    ui.ranges = Object.keys(RANGES).map(r => h('button', { type: 'button', 'data-r': r, onclick: () => board.range(r) }, RANGES[r].label));
    ui.presets = Object.keys(PRESETS).map(k => h('button', { type: 'button', 'data-k': k, onclick: () => swap(() => board.preset(k)) }, PRESETS[k].label));
    ui.pause = word('定格', () => board.pause()); ui.table = word('表格', () => board.table());
    ui.note = h('button', { type: 'button', class: 'fresh', hidden: true });
    ui.mainsBox = h('div', { class: 'mains', role: 'group', 'aria-label': '大图，左右键逐点看' }); ui.axis = h('div', { class: 'axis', 'aria-hidden': 'true' });
    ui.line = h('i'); ui.time = h('b'); ui.cursor = h('div', { class: 'cursor', 'aria-hidden': 'true' }, ui.line, ui.time);
    ui.tables = h('div', { class: 'tables' }); ui.smallsBox = h('div', { class: 'smalls' });
    const none = !view.rows.length;
    app.replaceChildren(
      h('header', { class: 'top' },
        h('a', { class: 'brand', href: '#', 'aria-label': '看板' }, s('svg', { width: 22, height: 28, viewBox: '0 0 22 28', fill: 'none', stroke: 'currentColor', 'stroke-width': 4 }, s('path', { d: 'M2 2C9 2 10 4 10 8C10 12 11 14 20 14C11 14 10 16 10 20C10 24 9 26 2 26' }))),
        h('nav', { 'aria-label': '主导航' }, Board.NAV.map((n, i) => h('a', { href: '#', 'aria-current': i ? null : 'page' }, n))),
        tip.attach(h('span', { class: 'conn', role: 'status', tabindex: 0 }, h('i'), ui.conn), { kind: 'host' }),
        h('button', { class: 'theme', type: 'button', 'aria-label': '切换明暗', onclick: () => board.theme(dark() ? 'light' : 'dark') }, icon('theme'))),
      none ? h('section', { class: 'empty' }, h('div', null, h('h2', null, '还没有生产实例'), h('p', null, h('button', { class: 'act', type: 'button' }, '开启生产'), h('button', { class: 'act', type: 'button' }, '接管已有服务'))),
        h('div', { class: 'total-head' }, h('span', null, '总生成吞吐'), h('span', null, 'tok/s')), h('div', { class: 'brace' }, s('svg', { 'aria-hidden': 'true' }, ui.brace)), ui.total)
        : h('section', { class: 'sum', 'aria-label': '现在' },
          h('div', { class: 'heads', 'aria-hidden': 'true' }, h('span'), h('span', { class: 'c-ttft' }, '首 token 延迟'), h('span', { class: 'c-pre' }, '提示处理吞吐'), h('span', { class: 'c-load' }, '处理中 / 排队'), h('span', { class: 'c-vram' }, '显存'), h('span'), h('span', { class: 'wide' }, '生成吞吐')),
          h('div', { class: 'total-head' }, h('span', null, '总生成吞吐'), h('span', null, 'tok/s')),
          ui.rowsBox, h('div', { class: 'brace' }, s('svg', { 'aria-hidden': 'true' }, ui.brace)), ui.total,
          h('div', { class: 'foot' }, h('span', { class: 'who' }, '合计'), h('span', { class: 'n c-ttft' }), ui.pre, ui.load, ui.vram), ui.say),
      ui.capsBox,
      ...(none ? [] : [
        h('div', { class: 'tools' }, h('span', { class: 'set', role: 'group', 'aria-label': '时间范围' }, ui.ranges), h('span', { class: 'gap' }), ui.note, h('span', { class: 'set', role: 'group', 'aria-label': '按问题看' }, ui.presets), ui.pause, ui.table),
        ui.charts = h('section', { class: 'charts', 'aria-label': '图' }, ui.mainsBox, ui.axis, ui.tables, ui.cursor), ui.smallsBox]));
    if (!none) {
      board.track(ui.mainsBox, e => { const r = ui.mainsBox.getBoundingClientRect(), d = board.view().data; return clamp(linear(d.t0, d.t1, gutter(), r.width).invert(e.clientX - r.left), d.t0, d.t1); }, '[data-time]');
      new ResizeObserver(() => { const v = board.view(); if (ui.charts.isConnected) { drawMains(v); drawCursor(v); } }).observe(ui.charts);
    }
    new ResizeObserver(() => { if (ui.total.isConnected) { const v = board.view(); frame(v, true); drawSharedScale(v, false, true); } }).observe(ui.total);
  }

  /* ---------- 大括号平滑形态 + 字号 ---------- */
  function bracePath(w, H) {
    const a = w * .12, b = w * .44, c = w * .9, m = H / 2, t = Math.min(22, H / 5);
    return `M${a} 3C${b - 3} 3 ${b} ${t * .5} ${b} ${t + 6}L${b} ${p1(m - t)}C${b} ${p1(m - t * .3)} ${p1(b + (c - b) * .3)} ${m} ${c} ${m}C${p1(b + (c - b) * .3)} ${m} ${b} ${p1(m + t * .3)} ${b} ${p1(m + t)}L${b} ${p1(H - t - 6)}C${b} ${p1(H - t * .5)} ${b - 3} ${H - 3} ${a} ${H - 3}`;
  }
  function frame(v, animateBrace = false) {
    const box = ui.total.getBoundingClientRect(), H = Math.round(box.height), w = ui.brace.ownerSVGElement.clientWidth || 50;
    if (H > 10) {
      if (animateBrace && lastBraceH > 10 && Math.abs(H - lastBraceH) >= 2) {
        const fromH = lastBraceH;
        braceTween?.cancel();
        braceTween = tween(180, p => set(ui.brace, { d: bracePath(w, fromH + (H - fromH) * p) }));
      } else {
        braceTween?.cancel();
        set(ui.brace, { d: bracePath(w, H) });
      }
      lastBraceH = H;
    }
    const peak = Math.max(ok(v.total.gen) ? v.total.gen : 0, ...(v.rows.length ? board.totals({ ...v, data: v.recent }, 'gen').filter(ok) : [0]));
    const tpl = fmt.tok(Math.max(10, peak)).replace(/\d/g, '8');
    const probe = h('span', { class: 'num fat', style: { 'font-size': '100px', visibility: 'hidden' } });
    digits(probe, tpl.length > 2 ? tpl : '8.8'); ui.total.append(probe);
    const wide = Math.max(1, probe.offsetWidth); probe.remove();
    ui.num.style.fontSize = Math.round(Math.min((box.width - 28) / wide * 100, H * 1.14)) + 'px';
  }

  /* ---------- 同尺单 Canvas 总和色块 + 行内加数条（累计边界一次取整，误差 <= 1px） ---------- */
  function drawSharedScale(v, userAction = false, immediate = false) {
    const cv = ui.totalCv;
    if (!cv || !ui.total.isConnected) return;
    const W = Math.round(ui.total.clientWidth), H = Math.round(ui.total.clientHeight);
    if (!W || !H) return;
    const dpr = Math.min(2, devicePixelRatio || 1);
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
      cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
    }
    const ctx = cv.getContext('2d');
    const tot = ok(v.total.gen) ? v.total.gen : 0;
    const target = new Map();
    let cum = 0;
    const activeIds = [];
    if (tot > 0 && !v.stale) {
      for (const r of v.rows) {
        const g = r.status === 'running' && ok(r.now.gen) && r.now.gen > 0 ? r.now.gen : 0;
        const p0 = cum / tot;
        cum += g;
        const p1v = cum / tot;
        target.set(r.id, { p0, p1: p1v, slot: r.slot, dimmed: r.dimmed, active: g > 0 });
        if (g > 0) activeIds.push(r.id);
      }
    } else {
      for (const r of v.rows) target.set(r.id, { p0: 0, p1: 0, slot: r.slot, dimmed: r.dimmed, active: false });
    }
    const lastActiveId = activeIds[activeIds.length - 1] || null;
    const startMap = new Map();
    for (const r of v.rows) {
      const prev = curBounds.get(r.id);
      startMap.set(r.id, prev ? { p0: prev.p0, p1: prev.p1 } : { p0: target.get(r.id).p0, p1: target.get(r.id).p0 });
    }
    const anyMoved = !immediate && curBounds.size > 0 && v.rows.some(r => {
      const a = startMap.get(r.id), b = target.get(r.id);
      return Math.abs(a.p0 - b.p0) > 1e-4 || Math.abs(a.p1 - b.p1) > 1e-4;
    });

    const paintFrame = t => {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      const pal = getPal();
      hitRects = [];
      const rowEls = new Map([...ui.rowsBox.children].map(el => [el.dataset.key, el]));
      for (const r of v.rows) {
        const a = startMap.get(r.id), b = target.get(r.id);
        const p0 = a.p0 + (b.p0 - a.p0) * t;
        const p1v = a.p1 + (b.p1 - a.p1) * t;
        curBounds.set(r.id, { p0, p1: p1v });
        const left = Math.round(W * p0);
        const right = (r.id === lastActiveId && t === 1) ? W : Math.round(W * p1v);
        const w = Math.max(0, right - left);
        const rowEl = rowEls.get(r.id);
        if (rowEl) {
          const bar = rowEl.querySelector('.bar');
          const barI = bar?.firstElementChild;
          if (barI) {
            const barW = bar.clientWidth || W;
            barI.style.width = barW === W ? `${w}px` : `${Math.round(barW * (p1v - p0))}px`;
          }
        }
        if (w <= 0) continue;
        ctx.fillStyle = v.stale ? pal.mute : (r.dimmed ? pal.mute : pal['c' + r.slot]);
        ctx.fillRect(left, 0, w, H);
        if (r.dimmed && !v.stale) {
          ctx.save();
          ctx.globalAlpha = 0.25;
          ctx.fillStyle = pal['c' + r.slot];
          ctx.fillRect(left, 0, w, H);
          ctx.restore();
        }
        /* >= 4 CSS px 单侧 1px 内分隔线；2-4px 与 <2px 纯色无最小宽度 */
        if (w >= 4 && right < W) {
          ctx.fillStyle = pal.page;
          ctx.fillRect(right - 1, 0, 1, H);
        }
        hitRects.push({ id: r.id, x0: left, x1: right });
      }
    };

    scaleTween?.cancel();
    scaleTween = tween(anyMoved ? 180 : 0, paintFrame, null, { sampling: !userAction, ease: t => 1 - (1 - t) ** 4 });
  }

  function restoreRowFocus(id, what) {
    queueMicrotask(() => {
      const row = ui.rowsBox?.querySelector(`.row[data-key="${id}"]`);
      if (!row) return;
      const btn = (what && row.querySelector(`button[data-op="${what}"]`)) || row.querySelector('.who b') || row;
      btn?.focus({ preventScroll: true });
    });
  }

  function drawSum(v, userAction = false) {
    const tot = v.total.gen, f = v.state.focus;
    app.classList.toggle('stale', v.stale); app.classList.toggle('focusing', Boolean(f)); app.classList.toggle('compact', v.rows.length > 6); app.classList.toggle('table', v.state.table);
    text(ui.conn, v.stale ? `数据停在 ${fmt.clock(v.now, true)}，正在重连` : '实时');
    digits(ui.num, v.coverage.gen.missing ? '—' : fmt.tok(tot));
    ui.total.classList.toggle('idle', !(tot > 0) || v.coverage.gen.missing);
    if (v.rows.length) {
      digits(ui.pre, fmt.tok(v.total.pre)); text(ui.load, `${fmt.count(v.total.run)} / ${fmt.count(v.total.que)}`); text(ui.vram, fmt.gb(v.vram.list.reduce((a, x) => a + x.gb, 0)));
      ui.load.classList.toggle('hot', v.alerts.some(a => a.kind === 'queue'));
      const say = v.idle ? [`空闲 ${v.idle.text}`, '停下前', `${fmt.tok(v.idle.last)} tok/s`]
        : v.coverage.gen.missing ? ['暂无数据', '', '']
        : v.share ? [v.share.id, tot > 0 && ok(v.share.gen) ? '占' : '', tot > 0 && ok(v.share.gen) ? fmt.pct(v.share.gen / tot * 100) : ok(v.share.gen) ? '没有在生成' : '暂无数据']
        : v.coverage.gen.partial ? ['部分采样', `${v.coverage.gen.valid}/${v.coverage.gen.running}`, '个生产实例有数据'] : [];
      if (ui.say.dataset.v !== say.join()) { ui.say.dataset.v = say.join(); ui.say.replaceChildren(...(say.length ? [h('span', null, say[0]), h('span', null, say[1] + ' ', h('b', null, say[2]))] : [])); }
      drawRows(v);
      drawSharedScale(v, userAction);
    }
    const caps = [...v.cards.map(c => ({ key: 'v' + c.index, label: v.cards.length > 1 ? `显存 ${c.index + 1}` : '显存', u: c, kind: 'vram', arg: c.index })), { key: 'ram', label: '内存', u: v.ram, kind: 'ram' }];
    keyed(ui.capsBox, caps, c => c.key, c => h('div', null, tip.attach(h('div', { class: 'cap-head', tabindex: 0 }, h('span', null, c.label), h('b'), h('strong')), { kind: c.kind, arg: c.arg }), h('div', { class: 'track' })), (el, c) => {
      const [head, track] = el.children;
      const swapOn = c.kind === 'ram' && v.host.swapUsed > 0.25;
      const oomOn = c.kind === 'vram' && c.u.oomAlerts?.length > 0;
      const reclaimSet = new Set(c.u.reclaimIds || []);
      text(head.children[1], `${c.u.used.toFixed(1)} / ${c.u.total} GB`);
      text(head.children[2], oomOn ? `显存不足 · 剩 ${fmt.gb(c.u.free)}` : swapOn ? `swap 已用 ${fmt.gb(v.host.swapUsed)}` : `剩 ${fmt.gb(c.u.free)}`);
      head.children[2].classList.toggle('oom', oomOn);
      head.children[2].style.color = oomOn ? '' : swapOn ? 'var(--warn)' : '';
      keyed(track, [{ key: 'other', gb: c.u.others }, ...c.u.list.map(x => ({ key: x.id, slot: x.slot, gb: x.gb })), { key: 'free', gb: c.u.free }], p => p.key,
        p => p.slot ? tip.attach(h('button', { type: 'button', 'aria-label': p.key, style: { '--c': color(p.slot), 'flex-grow': 0 }, onclick: () => { if (!wasDragged()) board.focus(p.key); } }), c.kind === 'vram' ? { kind: 'seg', arg: p.key } : { kind: 'ram' }) : h('span', { class: p.key }),
        (n, p) => {
          n.classList.toggle('dim', Boolean(f) && f !== p.key && Boolean(p.slot));
          n.classList.toggle('reclaim', reclaimSet.has(p.key));
          if (p.key === 'free') n.classList.toggle('oom', oomOn);
          n.style.flexGrow = Math.max(.0001, p.gb).toFixed(3);
        });
    });
  }

  function drawRows(v) {
    let layoutChanged = false;
    keyed(ui.rowsBox, v.rows, r => r.id, r => {
      const el = h('div', { class: 'row', role: 'row', tabindex: 0, style: { '--c': color(r.slot) }, onclick: e => { if (!wasDragged() && !e.target.closest('button, pre')) board.focus(r.id); }, onkeydown: e => { if (e.key === 'Enter' && e.target === el) board.focus(r.id); } },
        h('div', { class: 'who', role: 'cell' }, tip.attach(h('b', { tabindex: -1 }, h('i', { class: 'no' }, r.slot), r.id), { kind: 'inst', arg: r.id }), h('span')),
        h('span', { class: 'n c-ttft', role: 'cell' }), h('span', { class: 'n c-pre', role: 'cell' }), h('span', { class: 'n c-load', role: 'cell' }), tip.attach(h('span', { class: 'n c-vram', role: 'cell' }), { kind: 'seg', arg: r.id }),
        h('span', { class: 'ops', role: 'cell' }), h('span', { class: 'bar', 'aria-hidden': 'true' }, h('i')), h('span', { class: 'add fat', role: 'cell' }), h('span', { class: 'sub', role: 'cell' }));
      return el;
    }, (el, r) => {
      const [who, ttft, pre, load, vram, ops, , add, sub] = el.children, bad = r.status === 'failed', off = bad || r.status === 'stopped', hint = r.alert?.hint || '';
      for (const [k, on] of Object.entries({ off: r.status !== 'running', flat: r.status === 'stopped', bad, dim: r.dimmed, fine: r.fine, asking: Boolean(r.ask) })) el.classList.toggle(k, on);
      el.setAttribute('aria-selected', String(r.focused));
      const noteEl = who.children[1], prevNote = noteEl.textContent;
      text(noteEl, r.note); noteEl.className = r.level;
      if (r.ask && prevNote && prevNote !== r.note && r.confirmChanged) {
        noteEl.classList.remove('bump'); void noteEl.offsetWidth; noteEl.classList.add('bump');
      }
      text(ttft, off ? '' : fmt.sec(r.now.ttft)); text(pre, off ? '' : fmt.tok(r.now.pre)); text(load, off ? '' : `${fmt.count(r.now.run)} / ${fmt.count(r.now.que)}`); text(vram, off ? '' : fmt.gb(r.now.vram));
      text(sub, off || r.ask ? '' : `首 token ${fmt.sec(r.now.ttft)}\u2003处理中 ${fmt.count(r.now.run)}\u2003排队 ${fmt.count(r.now.que)}\u2003显存 ${fmt.gb(r.now.vram)}`);
      add.classList.toggle('word', bad);
      if (r.status === 'running') digits(add, fmt.tok(r.now.gen)); else { delete add.dataset.value; text(add, bad ? '不可用' : ''); }
      const sig = [r.status, r.pending, r.ask, r.rollbackTarget?.num || '', hint, v.stale].join('|');
      if (el.dataset.sig === sig) return;
      el.dataset.sig = sig;
      layoutChanged = true;
      el.querySelectorAll('.sure, .fix, pre').forEach(n => n.remove());
      const button = (what, label) => {
        const small = what === 'restart' || what === 'stop';
        return h('button', {
          type: 'button', class: small ? 'ico' : 'act', 'data-op': what,
          'aria-label': label, title: small ? label : null, disabled: v.stale,
          onclick: () => { lastOp = { id: r.id, what }; board.ask(r.id, what); },
        }, small ? icon(what) : label);
      };
      ops.replaceChildren(...(bad ? [] : r.can.map(w => button(w, { restart: '重启', stop: '停止', start: '启动' }[w]))));
      if (r.ask) {
        const confirmLabel = r.confirm === 'rollback' && r.rollbackTarget ? `确认回退 #${r.rollbackTarget.num}` : `确认${r.ask}`;
        const yes = h('button', { type: 'button', class: 'act danger', onclick: () => board.confirm() }, confirmLabel);
        const cancel = h('button', {
          type: 'button', class: 'act',
          onclick: () => { const op = lastOp?.id === r.id ? lastOp.what : null; board.cancel(); restoreRowFocus(r.id, op); },
        }, '取消');
        el.append(h('span', { class: 'sure' }, yes, cancel));
        cancel.focus({ preventScroll: true });
      }
      if (bad && !r.ask) {
        const log = h('pre', { hidden: true }, r.logs.join('\n'));
        const rbBtn = r.can.includes('rollback') && r.rollbackTarget ? button('rollback', `回退到 #${r.rollbackTarget.num}`) : null;
        el.append(h('div', { class: 'fix' }, h('span', null, hint), r.logs.length ? h('button', {
          type: 'button', class: 'word', 'aria-expanded': 'false',
          onclick: e => {
            log.hidden = !log.hidden; e.currentTarget.setAttribute('aria-expanded', String(!log.hidden));
            text(e.currentTarget, log.hidden ? '看日志' : '收起日志');
            frame(board.view(), true);
          },
        }, '看日志') : null, rbBtn, button('start', '启动')), log);
      }
    });
    if (layoutChanged) queueMicrotask(() => frame(board.view(), true));
  }

  /* ---------- 图 ---------- */
  function facet(d, vs, most = d.live ? 64 : 110) {
    const k = Math.max(1, Math.round(d.n / most)), size = k * d.step, ts = [], out = [];
    let cur = null, sum = 0, cnt = 0, any = 0;
    const flush = () => { if (cur == null) return; ts.push(clamp((cur + .5) * size, d.t0, d.t1)); out.push(cnt ? sum / cnt : NaN); };
    for (let i = 0; i < d.n; i++) {
      const g = Math.ceil(d.times[i] / size) - 1;
      if (g !== cur) { flush(); cur = g; sum = cnt = 0; }
      if (ok(vs[i])) { sum += vs[i]; cnt++; any++; }
    }
    flush();
    if (ts.length) { ts.unshift(d.t0); out.unshift(out[0]); ts.push(d.t1); out.push(out[out.length - 1]); }
    return { ts, vs: out, any };
  }
  const shownOf = v => v.rows.filter(r => !r.hidden);
  function drawMains(v) {
    const on = !v.state.table;
    ui.mainsBox.style.display = on ? '' : 'none'; ui.axis.style.display = on ? '' : 'none';
    if (!on) return;
    const todo = [];
    keyed(ui.mainsBox, v.mains, m => m.key, m => h('figure', { class: 'main' }, h('figcaption', null, tip.attach(h('b', { tabindex: 0 }, m.label), { kind: 'metric', arg: m.key }), h('span', { class: 'keys', style: { display: 'contents' } }), h('button', { type: 'button', class: 'show-all', hidden: true, onclick: () => board.showAllHidden() }, '全部显示'), h('span', { class: 'key mark-key' }, s('svg', { width: 15, height: 12, viewBox: '-1 -3 17 12', 'aria-hidden': 'true' }, s('path', { d: 'M0 -2h14l-4 5 4 5h-14z', fill: 'none', stroke: 'currentColor', 'stroke-width': 2 })), '保存配置'), h('button', { type: 'button', class: 'x', 'aria-label': `把${m.label}收回小图`, onclick: e => { e.stopPropagation(); swap(() => board.demote(m.key)); } }, '收起')), h('div', { class: 'plot' }, s('svg', { role: 'img', 'aria-label': `${m.label}随时间的变化` }))),
      (el, m) => todo.push([el, m]));
    for (const [el, m] of todo) drawMain(el, m, v, m === v.mains[0]);
    const W = ui.mainsBox.clientWidth, d = v.data, X = linear(d.t0, d.t1, gutter(), W), long = d.t1 - d.t0 > 26 * 3600e3;
    ui.axis.replaceChildren(...timeTicks(d.t0, d.t1, W < 420 ? 4 : W < 900 ? 6 : 9).filter(t => X(t) > 20 && X(t) < W - 20).map(t => h('span', { style: { left: p1(X(t)) + 'px' } }, long ? fmt.day(t) : fmt.clock(t))));
  }
  function drawMain(el, m, v, top) {
    const plot = el.querySelector('.plot'), svg = plot.firstChild, W = ui.mainsBox.clientWidth, H = plot.clientHeight || 110, d = v.data, ax = board.axis(v, m.key, H > 170 ? 4 : 3), f = v.state.focus, base = H - 1, L = gutter();
    const fold = vs => facet(d, vs, clamp(Math.round((W - L) / (d.live ? 21 : 12)), 24, d.live ? 64 : 110));
    const X = linear(d.t0, d.t1, L, W), Y = ax.log ? logScale(ax.lo, ax.hi, base, 8) : linear(ax.lo, ax.hi, base, 8), back = [], front = [];
    const fill = id => f && f !== id ? `color-mix(in oklab, ${color(v.sim.byId[id].slot)} 22%, var(--mute))` : color(v.sim.byId[id].slot);
    const ticks = ax.log && base / (ax.ticks.length - 1) < 20 ? ax.ticks.filter(t => Number.isInteger(Math.log10(t))) : ax.ticks;
    for (const t of ticks) if (t > ax.lo) back.push(s('path', { class: 'grid', d: `M${L} ${Math.round(Y(t)) + .5}H${W}` }));
    if (m.scope === 'host') { const g = fold(d.host[m.key]); back.push(s('path', { class: 'pile', fill: 'var(--ink)', d: area(g.ts, g.vs.map(u => ok(u) ? ax.lo : NaN), g.vs, X, Y) })); }
    else if (m.points) drawPoints(v, m, d, X, Y, fill, back, front);
    else if (m.sum) {
      const hid = v.rows.filter(r => r.hidden), extra = m.key === 'vram' ? d.host.other : m.key === 'ram' ? d.host.otherRam : null;
      const under = extra || hid.length ? d.times.map((_, i) => (extra && ok(extra[i]) ? extra[i] : 0) + hid.reduce((t, r) => t + (d.inst[r.id][m.key][i] || 0), 0)) : null;
      const list = [...(under ? [{ fill: 'var(--soft)', g: fold(under) }] : []), ...shownOf(v).map(r => ({ id: r.id, fill: fill(r.id), g: fold(d.inst[r.id][m.key]) })).filter(x => x.g.any)];
      stack(list.map(x => x.g.vs)).forEach((b, i) => { const p = s('path', { class: 'pile', fill: list[i].fill, d: area(list[i].g.ts, b.lo, b.hi, X, Y) }); back.push(p); });
      if (ax.cap) front.push(s('path', { class: 'cap', d: `M${L} ${p1(Y(ax.cap))}H${W}` }));
    } else for (const r of shownOf(v)) { const g = fold(d.inst[r.id][m.key]); if (g.any) (f === r.id ? front : back).push(s('path', { class: 'rope', stroke: fill(r.id), d: line(g.ts, g.vs, X, Y) })); }
    back.push(s('path', { class: 'base', d: `M${L} ${base}H${W}` }));
    el.querySelector('.mark-key').hidden = !(top && v.marks.some(k => k.kind !== 'failed'));
    if (top) for (const k of v.marks) {
      const r = v.rows.find(o => o.id === k.id), x = p1(clamp(X(k.t), L + 6, W - 6)), bad = k.kind === 'failed'; if (!r || r.hidden) continue;
      front.push(s('g', null, s('path', { d: `M${x} 0V${base}`, stroke: bad ? 'var(--bad)' : 'var(--ink)', 'stroke-width': 2 }), bad ? s('path', { d: `M${x - 6} -6l12 12M${x + 6} -6l-12 12`, stroke: 'var(--bad)', 'stroke-width': 4 }) : s('path', { d: x > W - 16 ? `M${x} -2h-14l4 5 -4 5h14z` : `M${x} -2h14l-4 5 4 5h-14z`, fill: color(r.slot), stroke: 'var(--ink)', 'stroke-width': 2 }), tip.attach(s('rect', { class: 'hit', x: x - 12, y: -12, width: 30, height: 26 }), { kind: 'mark', arg: k })));
    }
    svg.replaceChildren(...back, ...front, ...ticks.map(t => s('text', { class: 'tick', x: L - 8, y: p1(Y(t) + 4) }, board.tick(m.key, t))));
    const seen = r => { const q = d.inst[r.id][m.key]; return q.points ? q.points.length : q.p50 ? q.p50.length : q.some(ok); };
    keyed(el.querySelector('.keys'), m.scope === 'host' ? [{ id: '', slot: 0 }] : v.rows.filter(seen), r => r.id || 'host',
      r => r.slot ? h('span', { class: 'key-item' },
        h('button', { type: 'button', class: 'key', 'data-id': r.id, style: { '--c': color(r.slot) }, onclick: e => { e.stopPropagation(); e.shiftKey ? board.toggleHidden(r.id) : board.focus(r.id); } }, h('i'), h('span', null, v.rows.length > 6 ? r.slot : r.id), h('b')),
        h('button', { type: 'button', class: 'key-eye', onclick: e => { e.stopPropagation(); board.toggleHidden(r.id); } }, '隐藏'))
        : h('span', { class: 'key', 'data-id': 'host' }, h('b')),
      (wrap, r) => {
        const n = wrap.classList.contains('key') ? wrap : wrap.querySelector('.key');
        n.classList.toggle('dim', Boolean(f) && f !== r.id); n.classList.toggle('off', Boolean(r.hidden));
        text(n.lastChild, fmt.of(m.key, board.valueAt(v, m.key, r.id || undefined)));
        const eye = wrap.querySelector('.key-eye');
        if (eye) {
          text(eye, r.hidden ? '显示' : '隐藏');
          eye.setAttribute('aria-pressed', String(Boolean(r.hidden)));
          eye.setAttribute('aria-label', `${r.hidden ? '显示' : '隐藏'} ${r.id}`);
        }
      });
    const showAll = el.querySelector('.show-all');
    if (showAll) {
      showAll.hidden = !(m.scope === 'inst' && v.state.hidden.size > 0);
      text(showAll, v.allHidden ? '所有曲线已隐藏 · 全部显示' : '全部显示');
    }
  }
  function drawPoints(v, m, d, X, Y, fill, back, front) {
    const rows = shownOf(v), bars = rows.filter(r => d.inst[r.id][m.key].p50?.length).map(r => r.id), every = d.live ? 60e3 : d.step, wide = X(every) - X(0), w = clamp(wide / bars.length * .5, 3, 9);
    for (const r of rows.sort((a, b) => bars.includes(b.id) - bars.includes(a.id))) {
      const q = d.inst[r.id][m.key], c = fill(r.id), to = v.state.focus === r.id ? front : back;
      if (q.points) { for (const p of q.points) to.push(tip.attach(s('circle', { class: 'pt', 'data-time': p.t, cx: p1(X(p.t)), cy: p1(Y(p.v)), r: 5.5, fill: c }), { kind: 'req', arg: p.req })); continue; }
      if (wide > 8) {
        const shift = (bars.indexOf(r.id) - (bars.length - 1) / 2) * (w + 2) - wide / 2;
        q.p50.forEach((p, i) => { const x = p1(X(p.t) + shift), y = Y(p.v), y2 = Y(q.p95[i].v); if (x > X(d.t0) + w / 2 + 3) to.push(tip.attach(s('g', { 'data-time': p.t - every / 2, fill: c }, s('rect', { x: p1(x - w / 2), y: p1(y2), width: p1(w), height: p1(Math.max(1, y - y2)), opacity: .55 }), s('rect', { x: p1(x - w / 2 - 3), y: p1(y - 2), width: p1(w + 6), height: 4 }), s('rect', { class: 'hit', x: p1(x - 9), y: p1(y2 - 6), width: 18, height: p1(y - y2 + 12) })), { kind: 'minute', arg: { id: r.id, key: m.key, t: p.t, p50: p.v, p95: q.p95[i].v } })); });
        continue;
      }
      const ts = [], a = [], b = [];
      q.p50.forEach((p, i) => { if (i && p.t - q.p50[i - 1].t > every * 1.5) { ts.push(p.t - 1); a.push(NaN); b.push(NaN); } ts.push(p.t); a.push(p.v); b.push(q.p95[i].v); });
      to.push(s('path', { fill: c, opacity: .3, d: area(ts, a, b, X, Y) }), s('path', { class: 'rope', stroke: c, d: line(ts, a, X, Y) }));
    }
  }
  function drawSmalls(v, light) {
    keyed(ui.smallsBox, v.smalls, m => m.key, m => h('div', { class: 'small-wrap' },
      tip.attach(h('button', { type: 'button', class: 'small', onclick: e => swap(() => board.promote(m.key, e.shiftKey)) }, h('span', { class: 'k' }, m.label), h('span', { class: 'v' }), s('svg', { viewBox: '0 0 200 30', preserveAspectRatio: 'none', 'aria-hidden': 'true' })), { kind: 'metric', arg: m.key }),
      h('button', { type: 'button', class: 'small-add', 'aria-label': `将 ${m.label} 加入第 3 张大图`, title: '加入第 3 张大图', onclick: () => swap(() => board.promote(m.key, true)) }, '+ 对比')), (wrap, m) => {
      const el = wrap.firstElementChild, addBtn = wrap.lastElementChild;
      addBtn.hidden = v.mains.length >= 3;
      const rd = board.reading(v, m.key);
      text(el.children[0], `${m.label} ${rd.prefix}`.trim()); text(el.children[1], rd.text);
      if (light) return;
      const d = v.data, f = v.state.focus, X = linear(d.t0, d.t1, 0, 200), ax = board.axis(v, m.key), kids = [];
      if (m.points) {
        const Y = ax.log ? logScale(ax.lo, ax.hi, 28, 3) : linear(0, ax.hi, 28, 3), ps = shownOf(v).flatMap(r => (d.inst[r.id][m.key].points || d.inst[r.id][m.key].p50).map(p => ({ ...p, id: r.id })));
        const dots = (list, c) => list.length ? s('path', { d: list.map(p => `M${p1(X(p.t))} ${p1(Y(p.v))}h.01`).join(''), stroke: c, 'stroke-width': 4, 'stroke-linecap': 'square', 'vector-effect': 'non-scaling-stroke' }) : null;
        if (!d.live) for (const r of shownOf(v)) { const g = board.trail(v, m.key, r.id, 60); kids.push(s('path', { class: 'rope', stroke: !f ? 'var(--ink)' : f === r.id ? color(r.slot) : 'var(--mute)', d: line(g.ts, g.vs, X, Y), 'vector-effect': 'non-scaling-stroke' })); }
        else kids.push(dots(ps.filter(p => p.id !== f), f ? 'var(--mute)' : 'var(--ink)'), f ? dots(ps.filter(p => p.id === f), color(v.sim.byId[f].slot)) : null);
      } else {
        const Y = linear(ax.lo, ax.hi, 30, 2), shape = vs => { const g = facet(d, vs); return area(g.ts, g.vs.map(u => ok(u) ? ax.lo : NaN), g.vs, X, Y); };
        kids.push(s('path', { class: 'all', d: shape(board.totals(v, m.key)) }));
        if (f && m.scope !== 'host') kids.push(s('path', { fill: color(v.sim.byId[f].slot), d: shape(board.totals(v, m.key, f)) }));
      }
      el.children[2].replaceChildren(...kids.filter(Boolean));
    });
  }
  const swap = act => settle(() => [...ui.smallsBox.children, ...ui.mainsBox.children], act, 180);

  function drawCursor(v) {
    const on = v.at != null && !v.state.table, d = v.data, W = ui.mainsBox.clientWidth, x = on ? clamp(linear(d.t0, d.t1, gutter(), W)(d.times[v.index]), 1, W - 1) : 0, held = v.pinned && v.state.hover == null;
    ui.cursor.classList.toggle('on', on); ui.cursor.classList.toggle('pinned', held);
    const mid = clamp(x, held ? 54 : 32, W - (held ? 54 : 32));
    makeWay(ui.axis.children, on ? mid : null, held ? 76 : 50);
    if (on) { ui.line.style.left = p1(x) + 'px'; ui.time.style.left = p1(mid) + 'px'; text(ui.time, (held ? '定格于 ' : '') + v.atText); }
  }
  function drawTools(v) {
    ui.ranges.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.r === v.state.range)));
    ui.presets.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.k === v.preset)));
    ui.table.setAttribute('aria-pressed', String(v.state.table));
    text(ui.pause, v.pinned ? '回到现在' : '定格'); ui.pause.setAttribute('aria-pressed', String(v.pinned));
    const news = v.freshAlerts || [];
    const badCnt = news.filter(a => a.kind === 'failed').length;
    const queCnt = news.filter(a => a.kind === 'queue').length;
    ui.note.hidden = !news.length;
    if (news.length) {
      const first = news[0];
      ui.note.classList.toggle('warn', !badCnt);
      text(ui.note, badCnt ? `现在有 ${badCnt} 个生产实例故障，查看` : queCnt ? `现在有 ${queCnt} 个生产实例在排队，查看` : `现在：${first.title}`);
      ui.note.onclick = first.id ? () => {
        board.focus(first.id);
        ui.rowsBox?.querySelector(`.row[data-key="${first.id}"]`)?.scrollIntoView({ behavior: Kit.still() ? 'auto' : 'smooth', block: 'center' });
      } : null;
    }
  }
  function drawTables(v) {
    ui.tables.style.display = v.state.table ? '' : 'none';
    if (!v.state.table) return;
    keyed(ui.tables, v.mains, m => m.key, m => h('div', { class: 'scroll', tabindex: 0 }, h('table', null, h('caption', null, m.label), h('thead', null, h('tr')), h('tbody'))), (wrap, m) => {
      const t = board.tableOf(v, m.key);
      const theadRow = wrap.querySelector('thead tr'), tbody = wrap.querySelector('tbody');
      let anchorKey = null, anchorOffset = 0;
      if (wrap.scrollTop > 0) {
        const wr = wrap.getBoundingClientRect();
        for (const tr of tbody.children) {
          if (tr.dataset.key === 'latest') continue;
          const r = tr.getBoundingClientRect();
          if (r.bottom > wr.top + 30) { anchorKey = tr.dataset.key; anchorOffset = r.top - wr.top; break; }
        }
      }
      if (theadRow.dataset.head !== t.head.join('|')) {
        theadRow.dataset.head = t.head.join('|');
        theadRow.replaceChildren(...t.head.map(x => h('th', { scope: 'col' }, x)));
      }
      const items = t.rows.map((cells, i) => ({ key: t.rowKeys[i], cells }));
      keyed(tbody, items, it => it.key, it => h('tr', null, it.cells.map(x => h('td', null, x))), (tr, it) => {
        while (tr.children.length < it.cells.length) tr.append(h('td'));
        while (tr.children.length > it.cells.length) tr.lastElementChild.remove();
        it.cells.forEach((x, ci) => text(tr.children[ci], x));
      });
      if (anchorKey) {
        const hit = tbody.querySelector(`tr[data-key="${anchorKey}"]`);
        if (hit) wrap.scrollTop += hit.getBoundingClientRect().top - wrap.getBoundingClientRect().top - anchorOffset;
      }
    });
  }

  /* ---------- 接线 ---------- */
  board.on((v, why) => {
    if (why.has('init')) { tip.hide(); build(v); }
    const light = (why.size === 1 && why.has('hover')) || (why.size === 1 && why.has('pin'));
    const userAction = why.has('status') || why.has('focus');
    if (!light) drawSum(v, userAction);
    if (why.has('init') || why.has('tick')) frame(v, false);
    if (!v.rows.length) return;
    const held = why.size === 1 && why.has('tick') && Boolean(tip.anchor?.ownerSVGElement);
    if (!light) {
      if (!held) drawMains(v);
      if (v.state.table) drawTables(v);
    } else for (const el of ui.mainsBox.children) {
      for (const n of el.querySelectorAll('.key[data-id]')) {
        text(n.lastChild, fmt.of(el.dataset.key, board.valueAt(v, el.dataset.key, n.dataset.id === 'host' ? undefined : n.dataset.id)));
      }
    }
    if (why.has('table')) { drawMains(v); drawTables(v); }
    drawSmalls(v, light); drawTools(v); drawCursor(v);
    if (!light) tip.refresh();
  });
  tight.addEventListener('change', () => { const v = board.view(); if (v.rows.length) drawMains(v); });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { palCache = null; drawSharedScale(board.view(), false, true); });
  document.fonts.ready.then(() => { const v = board.view(); frame(v, false); drawSharedScale(v, false, true); });
  board.start();
  Board.demo(board, 'sum');
})();

/*
 * 流线：每个实例是一束线，束越厚吞吐越高，从左边的刚才经独立连接桥流进右边它自己的那一行。
 * 专属主动作：上线接通时连接桥自左向右生长（320ms），停机时沿旧桥收束退回（220ms），故障瞬切红叉在独立 SVG 顶层。
 * 交互逻辑在 shared/board.js，这里只管画。
 */
(function () {
  'use strict';
  const { h, s, set, text, keyed, linear, logScale, timeTicks, line, area, stack, tween, makeWay, digits, panel, clamp, ok, p1, wasDragged } = Kit;
  const initialTheme = document.documentElement.dataset.theme;
  const board = Board.create(), { M, RANGES, PRESETS, fmt } = board;
  if (initialTheme) board.theme(initialTheme);
  const app = document.getElementById('app');
  const color = slot => `var(--c${slot})`;
  let ui = {};
  let lastOp = null;

  /* ---------- 悬浮明细（流线显式启用 80ms 平滑退场，Esc/失效仍立即关闭） ---------- */
  const tip = panel({
    className: 'panel',
    fadeOutMs: 80,
    position: positionDetail,
    draw(body, p) {
      const d = board.detail(p.kind, p.arg);
      if (!d) return false;
      body.append(h('h3', { style: d.slot ? { '--c': color(d.slot) } : null }, d.slot ? h('i') : null, d.title), h('div', { class: 'pv' }, d.value, ' ', h('small', null, d.unit)));
      if (d.note) body.append(h('p', null, d.note + (p.kind === 'metric' && p.arg === 'gen' ? ' 流线主带采用两次移动平均便于看清走势，顶部总数与表格为原始采样。' : '')));
      if (d.rows.length) body.append(h('dl', null, d.rows.map(r => h('div', { style: { '--c': r.slot || d.slot ? color(r.slot || d.slot) : 'currentColor' } },
        h('dt', null, r.label, r.est ? h('em', null, '估算') : null, r.sub ? h('em', null, r.sub) : null), h('dd', null, r.value), ok(r.share) ? sheaf(r.share) : null))));
      if (d.logs?.length) body.append(h('pre', null, d.logs.join('\n')));
    },
  });
  // 实例的名称、状态和操作共用一块避让区域。图表数据点只避让自身。
  function positionDetail(anchor, body) {
    const row = anchor.closest('.rows .row');
    const a = (row || anchor).getBoundingClientRect();
    const view = window.visualViewport;
    const left = (view?.offsetLeft || 0) + 12, top = (view?.offsetTop || 0) + 10;
    const right = left + (view?.width || document.documentElement.clientWidth) - 24;
    const bottom = top + (view?.height || innerHeight) - 20;
    const gap = 14;
    if (a.bottom < top || a.top > bottom || a.right < left || a.left > right) return null;
    body.style.maxWidth = `${right - left}px`;
    const w = body.offsetWidth;
    const full = body.scrollHeight;
    const spaceAbove = a.top - top - gap, spaceBelow = bottom - a.bottom - gap;
    const beside = a.left - left >= w + gap ? 'left' : right - a.right >= w + gap ? 'right' : null;
    if (beside && (row || Math.max(spaceAbove, spaceBelow) < full)) {
      body.style.maxHeight = `${bottom - top}px`;
      return {
        x: Math.round(beside === 'left' ? a.left - gap - w : a.right + gap),
        y: Math.round(clamp(a.top + (a.height - body.offsetHeight) / 2, top, bottom - body.offsetHeight)),
        side: beside,
      };
    }
    const below = spaceBelow >= full || (spaceAbove < full && spaceBelow >= spaceAbove);
    const space = below ? spaceBelow : spaceAbove;
    if (space < 72) return null;
    body.style.maxHeight = `${Math.floor(space)}px`;
    return {
      x: Math.round(clamp(a.left + (a.width - w) / 2, left, right - w)),
      y: Math.round(below ? a.bottom + gap : a.top - gap - body.offsetHeight),
      side: below ? 'below' : 'above',
    };
  }
  function sheaf(share) {
    const n = share > 0 ? Math.max(1, Math.round(share * 20)) : 0, svg = s('svg', { class: 'share', viewBox: '0 0 280 14', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
    for (let i = 0; i < n; i++) { const y = 7 + (i - (n - 1) / 2) * Math.min(3, 12 / Math.max(1, n)); svg.append(s('path', { d: `M0 ${p1(y)}H${p1(280 * Math.max(.04, share))}`, stroke: 'var(--c)', 'stroke-width': 1.1, 'vector-effect': 'non-scaling-stroke' })); }
    return svg;
  }

  /* ---------- 页面骨架 ---------- */
  const ICON = {
    restart: 'M12.5 8a4.5 4.5 0 1 1-1.4-3.3M12.6 2.6v2.6H10', stop: 'M4.5 4.5h7v7h-7z', sun: 'M8 5.2a2.8 2.8 0 1 1 0 5.6 2.8 2.8 0 0 1 0-5.6M8 1.5v1.4M8 13.1v1.4M1.5 8h1.4M13.1 8h1.4M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1',
  };
  const icon = name => s('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' }, s('path', { d: ICON[name] }));

  let entryMode = new URLSearchParams(location.search).get('entry') || 'on';
  const qLink = () => {
    const p = new URLSearchParams({ from: 'dashboard' });
    if (entryMode !== 'on') p.set('entry', entryMode);
    if (new URLSearchParams(location.search).has('nodemo')) p.set('nodemo', '1');
    const dt = document.documentElement.dataset.theme;
    if (dt === 'light' || dt === 'dark') p.set('theme', dt);
    const m = Kit.motion.userMode();
    if (m && m !== 'normal') p.set('motion', m);
    const s = p.toString();
    return s ? `?${s}` : '';
  };
  function syncSiteLinks() {
    const query = qLink();
    for (const link of app.querySelectorAll('a[data-site]')) {
      link.href = `site.html${query}#/${link.dataset.site}`;
    }
  }
  Kit.motion.onChange(syncSiteLinks);

  function build(view) {
    ui.rangeGlider?.destroy();

    ui = { rows: new Map(), caps: new Map(), mains: new Map() };
    const fig = (key, label) => { const num = h('span', { class: 'num' }), of = h('span', { class: 'of' }); return ui[key] = { num, of, box: tip.attach(h('div', { class: 'mid', tabindex: 0 }, h('span', { class: 'label' }, label), num, of), { kind: 'total', arg: key }) }; };
    ui.conn = h('span'); ui.total = h('span', { class: 'num' }); ui.aside = h('span', { class: 'aside' });
    ui.capsBox = h('div', { class: 'caps' });
    const word = (label, on, props) => h('button', { type: 'button', class: 'word', onclick: on, ...props }, label);
    ui.ranges = Object.keys(RANGES).map(r => h('button', { type: 'button', 'data-r': r, onclick: () => board.range(r) }, RANGES[r].label));
    ui.presets = Object.keys(PRESETS).map(k => h('button', { type: 'button', 'data-k': k, onclick: () => swap(() => board.preset(k)) }, PRESETS[k].label));
    ui.pause = word('定格', () => board.pause(), { 'data-verb': 'pin' }); ui.table = word('表格', () => board.table(), { 'data-verb': 'table' });
    ui.note = h('button', { type: 'button', class: 'fresh', hidden: true });
    ui.rowsBox = h('div', { class: 'rows', role: 'table', 'aria-label': '生产实例' });
    ui.all = h('canvas', { class: 'all' }); ui.one = h('canvas', { class: 'one' }); ui.bridge = h('canvas', { class: 'bridge' }); ui.over = s('svg', { 'aria-hidden': 'true' });
    ui.stream = h('figure', { class: 'stream', role: 'img', 'aria-label': '生成吞吐随时间的变化，每束线是一个实例，越厚越快' }, ui.all, ui.one, ui.bridge, ui.over, tip.attach(h('b', { class: 'title', tabindex: 0 }, '生成吞吐'), { kind: 'metric', arg: 'gen' }),
      ui.markKey = h('span', { class: 'mark-key' }, s('svg', { viewBox: '-6 -6 12 12', 'aria-hidden': 'true' }, s('path', { d: 'M0 -5L5 0L0 5L-5 0Z', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5 })), '保存配置'));
    ui.mainsBox = h('div', { class: 'mains', role: 'group', 'aria-label': '大图，左右键逐点看' }); ui.axis = h('div', { class: 'axis', 'aria-hidden': 'true' });
    ui.line = h('i'); ui.time = h('b'); ui.cursor = h('div', { class: 'cursor', 'aria-hidden': 'true' }, ui.line, ui.time);
    ui.smallsBox = h('div', { class: 'smalls' });
    ui.tables = h('div', { class: 'tables' });
    const none = !view.rows.length;
    const navRoutes = [null, 'launch', 'takeover', 'frameworks', 'settings'];
    app.replaceChildren(
      h('header', { class: 'top' },
        h('a', { class: 'brand', href: '#', 'aria-label': 'local-llm-monitor 看板' },
          s('svg', { width: 34, height: 22, viewBox: '0 0 34 22', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round' }, [1, 6, 11, 16, 21].map(y => s('path', { d: `M1 11C16 11 18 ${y} 33 ${y}` }))),
          h('span', { class: 'brand-word' }, 'local-llm-monitor')),
        h('nav', { 'aria-label': '主导航' }, Board.NAV.map((n, i) => h('a', {
          href: navRoutes[i] ? `site.html${qLink()}#/${navRoutes[i]}` : '#', 'data-site': navRoutes[i],
          'aria-current': i ? null : 'page',
        }, n))),
        tip.attach(h('span', { class: 'conn', role: 'status', tabindex: 0 }, h('i'), ui.conn), { kind: 'host' }),
        FlowTopbar.themeButton('theme', board.theme),
        FlowTopbar.sessionButton({
          settings: { 'data-site': 'settings#remote', href: `site.html${qLink()}#/settings#remote` },
          logout: { 'data-site': 'login', href: `site.html${qLink()}#/login` },
        })),
      h('section', { class: 'now', 'aria-label': '现在' },
        h('div', { class: 'figs' },
          h('div', null, h('span', { class: 'label' }, '总生成吞吐'), tip.attach(h('div', { class: 'big', tabindex: 0 }, ui.total, ui.aside), { kind: 'total', arg: 'gen' })),
          fig('pre', '提示处理吞吐').box, fig('run', '处理中').box, fig('que', '排队').box),
        ui.capsBox),
      h('main', { class: 'flow' }, none
        ? h('div', { class: 'empty' }, s('svg', { viewBox: '0 0 800 40', preserveAspectRatio: 'none' }, s('path', { d: 'M0 20H800', stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-dasharray': '3 7', 'vector-effect': 'non-scaling-stroke' })),
          h('div', null, h('h2', null, '还没有生产实例'), h('p', null, h('a', { class: 'act', href: `site.html${qLink()}#/launch`, 'data-site': 'launch' }, '开启生产'), h('a', { class: 'act', href: `site.html${qLink()}#/takeover`, 'data-site': 'takeover' }, '接管已有服务'))))
        : [
          h('div', { class: 'tools' }, ui.rangeBox = h('span', { class: 'seg-set has-glider', role: 'group', 'aria-label': '时间范围' }, ui.ranges), h('span', { class: 'gap' }), h('span', { class: 'seg-set presets', role: 'group', 'aria-label': '按问题看' }, h('span', { class: 'tools-label', 'aria-hidden': 'true' }, '按问题看'), ui.presets), ui.note, ui.pause, ui.table),
          h('div', { class: 'heads-box' }, ui.entry = h('div', { class: 'entry-caption', hidden: true }), h('div', { class: 'heads', 'aria-hidden': 'true' }, h('span'), h('span', { class: 'ttft' }, '首 token 延迟'), h('span', { class: 'vram' }, '显存'), h('span', { class: 'gen' }, '生成吞吐'), h('span'))),
          ui.stream, ui.rowsBox, ui.mainsBox, ui.tables, ui.smallsBox, ui.cursor,
        ]));
    if (!none) {
      drawEntry();
      ui.rangeGlider = Kit.glider(ui.rangeBox, { axis: 'x', duration: FlowChanges.TURN_MS });
      const toTime = e => { const r = ui.stream.getBoundingClientRect(), d = board.view().data; return clamp(d.t0 + (e.clientX - r.left) / timeWidth() * (d.t1 - d.t0), d.t0, d.t1); };
      board.track(ui.stream, toTime); board.track(ui.mainsBox, toTime, '[data-time]');
      new ResizeObserver(() => { const v = board.view(); if (ui.stream.isConnected) { paint(v); drawMains(v); drawCursor(v); } }).observe(ui.stream);
    }
  }
  const narrow = matchMedia('(max-width: 860px)');
  const timeWidth = () => narrow.matches ? ui.stream.clientWidth - 58 : ui.mainsBox.parentElement.clientWidth * (ui.stream.clientWidth ? parseFloat(getComputedStyle(ui.mainsBox.parentElement).gridTemplateColumns) / ui.mainsBox.parentElement.clientWidth : .5);

  /* ---------- 统一端口的链接 ---------- */
  const ENTRY = {
    off: null, on: ['统一端口 · 3 个标识可调用', ''], unknown: ['统一端口状态未知', ''],
    error: ['统一端口出错，查看', 'warn'], missing: ['有请求用了没添加的标识 Chat-v2，查看', 'warn'],
  };
  /** 首次读到的结果直接排好，停在看板时开关变了才展开或收起。换字不动。 */
  let entryAnim = null, shutting = false;
  function drawEntry(animated = false) {
    const box = ui.entry, now = ENTRY[entryMode] ?? null, open = !box.hidden;
    const fill = () => {
      box.hidden = !now;
      if (now) box.replaceChildren(h('a', { class: now[1], 'data-site': 'settings#entry', href: `site.html${qLink()}#/settings#entry` }, now[0]));
    };
    if (!animated || Boolean(now) === (open && !shutting)) { fill(); return; }
    shutting = !now;
    if (Kit.still()) { fill(); return; }
    const from = open ? box.getBoundingClientRect().height : 0, op = open ? getComputedStyle(box).opacity : 0;
    if (now) fill();
    entryAnim?.cancel();
    const to = now ? box.scrollHeight : 0;
    entryAnim = Kit.animate(box, [{ height: `${from}px`, opacity: op }, { height: `${to}px`, opacity: now ? 1 : 0 }], { duration: FlowChanges.TURN_MS, easing: 'cubic-bezier(.32,.16,.24,1)', fill: now ? 'none' : 'forwards' });
    if (!now) Kit.motion.schedule(FlowChanges.TURN_MS, () => { if (!ENTRY[entryMode]) { fill(); entryAnim?.cancel(); } });
  }

  /* ---------- 现在 ---------- */
  function drawNow(v) {
    app.classList.toggle('stale', v.stale); app.classList.toggle('focusing', Boolean(v.state.focus));
    app.classList.toggle('compact', v.rows.length > 6); app.classList.toggle('table', v.state.table);
    text(ui.conn, v.stale ? `数据停在 ${fmt.clock(v.now, true)}，正在重连` : '实时');
    digits(ui.total, v.coverage.gen.missing ? '—' : fmt.tok(v.total.gen));
    const aside = v.idle ? ['空闲 ' + v.idle.text, `停下前 ${fmt.tok(v.idle.last)} tok/s`]
      : v.coverage.gen.missing ? ['暂无数据', '']
      : v.share ? ['tok/s', `${v.share.id} 占 ${ok(v.share.gen) ? fmt.tok(v.share.gen) : '—'}`]
      : v.coverage.gen.partial ? ['tok/s', `${v.coverage.gen.valid}/${v.coverage.gen.running} 个生产实例有数据`]
      : ['tok/s', ''];
    if (ui.aside.dataset.v !== aside.join()) { ui.aside.dataset.v = aside.join(); ui.aside.replaceChildren(h(v.idle ? 'b' : 'span', null, aside[0]), h('span', null, aside[1])); }
    digits(ui.pre.num, fmt.tok(v.total.pre)); digits(ui.run.num, fmt.count(v.total.run)); digits(ui.que.num, fmt.count(v.total.que));
    for (const k of ['pre', 'run', 'que']) text(ui[k].of, v.share
      ? `其中 ${ok(v.share[k]) ? (k === 'pre' ? fmt.tok(v.share.pre) : fmt.count(v.share[k])) : '—'}`
      : v.coverage[k]?.partial ? `${v.coverage[k].valid}/${v.coverage[k].running} 有数据` : '');
    ui.que.box.classList.toggle('hot', v.alerts.some(a => a.kind === 'queue'));
    const caps = [...v.cards.map(c => ({ key: 'v' + c.index, label: v.cards.length > 1 ? `显存 ${c.index + 1}` : '显存', u: c, kind: 'vram', arg: c.index })), { key: 'ram', label: '内存', u: v.ram, kind: 'ram' }];
    keyed(ui.capsBox, caps, c => c.key, c => {
      const el = h('div', null, tip.attach(h('div', { class: 'cap-head', tabindex: 0 }, h('span', { class: 'label' }, c.label), h('b'), h('strong')), { kind: c.kind, arg: c.arg }), h('div', { class: 'track' }));
      return el;
    }, (el, c) => {
      const [head, track] = el.children;
      const swapOn = c.kind === 'ram' && v.host.swapUsed > 0.25;
      const oomOn = c.kind === 'vram' && c.u.oomAlerts?.length > 0;
      const reclaimSet = new Set(c.u.reclaimIds || []);
      text(head.children[1], `${c.u.used.toFixed(1)} / ${c.u.total} GB`);
      text(head.children[2], oomOn ? `显存不足 · 剩 ${fmt.gb(c.u.free)}` : swapOn ? `swap 已用 ${fmt.gb(v.host.swapUsed)}` : `剩 ${fmt.gb(c.u.free)}`);
      head.children[2].classList.toggle('oom', oomOn);
      head.children[2].style.color = oomOn ? '' : swapOn ? 'var(--warn)' : '';
      const parts = [{ key: 'other', gb: c.u.others }, ...c.u.list.map(x => ({ key: x.id, slot: x.slot, gb: x.gb })), { key: 'free', gb: c.u.free }];
      keyed(track, parts, p => p.key, p => p.slot
        ? tip.attach(h('button', { type: 'button', class: 'seg', 'aria-label': p.key, style: { background: color(p.slot), 'flex-grow': 0 }, onclick: () => { if (!wasDragged()) board.focus(p.key); } }), c.kind === 'vram' ? { kind: 'seg', arg: p.key } : { kind: 'ram' })
        : h('span', { class: p.key }), (n, p) => {
          n.classList.toggle('dim', Boolean(v.state.focus) && v.state.focus !== p.key && p.key !== 'free');
          n.classList.toggle('reclaim', reclaimSet.has(p.key));
          if (p.key === 'free') n.classList.toggle('oom', oomOn);
          n.style.flexGrow = Math.max(.0001, p.gb).toFixed(3);
        });
    });
  }

  function restoreRowFocus(id, what) {
    queueMicrotask(() => {
      const row = ui.rowsBox?.querySelector(`.row[data-key="${id}"]`);
      if (!row) return;
      const btn = (what && row.querySelector(`button[data-op="${what}"]`)) || row.querySelector('.who b') || row;
      btn?.focus({ preventScroll: true });
    });
  }

  function drawRows(v) {
    let layoutChanged = false;
    keyed(ui.rowsBox, v.rows, r => r.id, r => {
      const el = h('div', { class: 'row', role: 'row', tabindex: 0, style: { '--c': color(r.slot) }, onclick: e => { if (!wasDragged() && !e.target.closest('button, pre, a')) board.focus(r.id); }, onkeydown: e => { if (e.key === 'Enter' && e.target === el) board.focus(r.id); } },
        h('div', { class: 'who', role: 'cell' }, h('b', { tabindex: -1 }, h('i', { class: 'no' }, r.slot), tip.attach(h('a', { 'aria-label': `查看 ${r.id} 的生产实例详情` }, r.id), { kind: 'inst', arg: r.id })), h('span')),
        h('span', { class: 'n ttft', role: 'cell' }), tip.attach(h('span', { class: 'n vram', role: 'cell' }), { kind: 'seg', arg: r.id }), h('span', { class: 'n gen', role: 'cell' }), h('span', { class: 'ops', role: 'cell' }), h('span', { class: 'sub', role: 'cell' }));
      return el;
    }, (el, r) => {
      const [who, ttft, vram, gen, ops, sub] = el.children, bad = r.status === 'failed', off = bad || r.status === 'stopped', hint = r.alert?.hint || '';
      el.classList.toggle('off', r.status !== 'running'); el.classList.toggle('flat', r.status === 'stopped'); el.classList.toggle('bad', bad); el.classList.toggle('dim', r.dimmed); el.classList.toggle('fine', r.fine);
      el.classList.toggle('asking', Boolean(r.ask));
      el.setAttribute('aria-selected', String(r.focused));
      const link = who.querySelector('a');
      const route = `instances/${encodeURIComponent(r.id)}/${r.status}`;
      if (link.dataset.site !== route) set(link, { 'data-site': route, href: `site.html${qLink()}#/${route}` });
      const noteEl = who.children[1];
      const prevNote = noteEl.textContent;
      text(noteEl, r.note); noteEl.className = r.level;
      if (r.ask && prevNote && prevNote !== r.note && r.confirmChanged) {
        noteEl.classList.remove('bump'); void noteEl.offsetWidth; noteEl.classList.add('bump');
      }
      text(ttft, off ? '' : fmt.sec(r.now.ttft)); text(vram, off ? '' : fmt.gb(r.now.vram));
      if (off || r.ask) {
        if (sub.childElementCount) sub.replaceChildren();
      } else {
        if (!sub.childElementCount) sub.append(...Array.from({ length: 4 }, () => h('span')));
        const readings = [`首 token ${fmt.sec(r.now.ttft)}`, `处理中 ${fmt.count(r.now.run)}`, `排队 ${fmt.count(r.now.que)}`, `显存 ${fmt.gb(r.now.vram)}`];
        readings.forEach((value, index) => text(sub.children[index], value));
      }
      if (r.status === 'running') digits(gen, fmt.tok(r.now.gen)); else if (gen.textContent) { gen.textContent = ''; delete gen.dataset.value; }
      const sig = [r.status, r.pending, r.ask, r.rollbackTarget?.num || '', hint, v.stale].join('|');
      if (el.dataset.sig === sig) return;
      el.dataset.sig = sig;
      layoutChanged = true;
      const prevConfirm = el.querySelector('.sure');
      if (prevConfirm && !r.ask && !bad && !v.stale && !Kit.still()) {
        const ghost = h('span', { class: 'confirm-exit', 'aria-hidden': 'true', inert: true },
          [...prevConfirm.children].map(btn => h('span', { class: btn.className }, btn.textContent)));
        el.append(ghost);
        Kit.animate(ghost, [{ opacity: 1 }, { opacity: 0 }], { duration: 140, easing: 'cubic-bezier(.4,0,1,1)', fill: 'forwards' });
        Kit.motion.schedule(140, () => ghost.remove());
      }
      el.querySelectorAll('.sure, .fix, pre').forEach(n => n.remove());
      if (bad || r.ask || v.stale) el.querySelector('.confirm-exit')?.remove();
      const button = (what, label) => h('button', {
        type: 'button', class: what === 'restart' || what === 'stop' ? 'ico' : 'act',
        'data-op': what, 'aria-label': label, title: what === 'restart' || what === 'stop' ? label : null,
        disabled: v.stale, onclick: () => { lastOp = { id: r.id, what }; board.ask(r.id, what); },
      }, what === 'restart' || what === 'stop' ? icon(what) : label);
      ops.replaceChildren(...(bad ? [] : r.can.map(w => button(w, { restart: '重启', stop: '停止', start: '启动' }[w]))));
      if (r.ask) {
        const confirmLabel = r.confirm === 'rollback' && r.rollbackTarget ? `确认回退 #${r.rollbackTarget.num}` : `确认${r.ask}`;
        const yes = h('button', { type: 'button', class: 'act danger', 'data-verb': r.confirm === 'stop' ? 'danger' : 'refresh', onclick: () => board.confirm() }, confirmLabel);
        const cancel = h('button', {
          type: 'button', class: 'act', 'data-verb': 'cancel',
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
            remeasureBridges(board.view());
          },
        }, '看日志') : null, h('a', { class: 'word', 'data-site': route, href: `site.html${qLink()}#/${route}` }, '改参数'), rbBtn, button('start', '启动')), log);
      }
    });
    if (layoutChanged && geo) queueMicrotask(() => remeasureBridges(board.view()));
  }

  /* ---------- 流线（历史层与右侧独立连接桥解耦） ---------- */
  const THREADS = (() => {
    const out = [[0, 0], [1, 1]];
    for (let l = 2; l <= 6; l++) for (let k = 1; k < 2 ** (l - 1); k += 2) out.push([k / 2 ** (l - 1), l]);
    return out;
  })();
  const BINS = 6;
  function threads(g, pts, ink, width, alphaMul = 1) {
    const bins = new Array(BINS + 1).fill(null);
    for (const [f, l] of THREADS) {
      const div = 2 ** Math.max(0, l - 1);
      let pen = 0;
      for (let i = 1; i < pts.length; i++) {
        const p = pts[i - 1], c = pts[i];
        if (!p || !c) { pen = 0; continue; }
        const th = c[2] - c[1], a = l === 0 ? 1 : l === 1 ? Math.min(1, th / 3) : clamp((th / div - 2.3) / 2, 0, 1) * .86, q = Math.round(a * BINS);
        if (!q) { pen = 0; continue; }
        const path = bins[q] ||= new Path2D();
        if (pen !== q) path.moveTo(p[0], p[1] + (p[2] - p[1]) * f);
        path.lineTo(c[0], c[1] + th * f);
        pen = q;
      }
    }
    g.strokeStyle = ink; g.lineWidth = width; g.lineJoin = 'round';
    bins.forEach((path, q) => { if (path) { g.globalAlpha = (q / BINS) * alphaMul; g.stroke(path); } });
    g.globalAlpha = 1;
  }
  function mean(vs, r) {
    const n = vs.length, out = new Float64Array(n);
    let sum = 0, cnt = 0;
    const add = (i, k) => { if (i >= 0 && i < n) { sum += k * (ok(vs[i]) ? vs[i] : 0); cnt += k; } };
    for (let i = 0; i < r; i++) add(i, 1);
    for (let i = 0; i < n; i++) { add(i + r, 1); add(i - r - 1, -1); out[i] = sum / cnt; }
    return out;
  }
  let paletteCache = null, paletteThemeKey = '';
  function getPalette() {
    const key = document.documentElement.dataset.skin + '|' + (document.documentElement.dataset.theme || 'auto') + '|' + matchMedia('(prefers-color-scheme: dark)').matches;
    if (paletteCache && paletteThemeKey === key) return paletteCache;
    paletteThemeKey = key;
    const cs = getComputedStyle(document.documentElement);
    const probe = h('i', { hidden: true });
    document.body.append(probe);
    const read = name => { probe.style.color = `var(--${name})`; return getComputedStyle(probe).color; };
    paletteCache = { soft: read('soft'), bad: read('bad'), ink: read('ink') };
    for (let i = 1; i <= 12; i++) paletteCache['c' + i] = read('c' + i);
    probe.remove();
    return paletteCache;
  }

  let geo = null;
  const lastTail = new Map();
  const bridgeState = new Map(); // id -> { mode: 'grow'|'retract', p, tail }
  const bridgeHandles = new Map();

  function computeBridges(G, v) {
    if (!G || G.narrow) return;
    const box = ui.stream.getBoundingClientRect();
    const rects = new Map([...ui.rowsBox.children].map(el => [el.dataset.key, el.firstElementChild.getBoundingClientRect()]));
    const rowH = Math.min(...[...ui.rowsBox.children].map(el => el.offsetHeight || 56));
    const kr = Math.min(G.k, rowH * .6 / Math.max(1, ...v.rows.map(x => x.now.gen || 0)));
    const len = G.W - G.Ws - 2, back = Math.min(6, G.n - 1), run = Math.max(1, G.Ws - G.X(G.d.times[G.n - 1 - back])), BEND = 36;
    const floor = new Float64Array(BEND + 1).fill(-1e9);
    const bend = (edge, y1) => { const y0 = edge[G.n - 1], m = clamp((y0 - edge[G.n - 1 - back]) / run, -1.1, 1.1) * len; return u => y0 * (1 + 2 * u) * (1 - u) ** 2 + m * u * (1 - u) ** 2 + y1 * u * u * (3 - 2 * u); };
    for (const l of G.lanes) {
      if (!l.row) continue;
      const el = rects.get(l.id);
      if (!el) continue;
      l.y = el.top + el.height / 2 - box.top;
      l.end = (l.row.now.gen || 0) * kr;
      l.tail = [];
      if (!ok(l.raw[G.n - 1])) continue;
      const a = bend(l.top, l.y - l.end / 2), b = bend(l.bot, l.y + l.end / 2);
      l.tail.push([G.Ws, l.top[G.n - 1], l.bot[G.n - 1]]);
      for (let j = 1; j <= BEND; j++) { const u = j / BEND, up = Math.max(a(u), floor[j] + 1), down = Math.max(up, b(u)); floor[j] = down; l.tail.push([G.Ws + u * len, up, down]); }
      lastTail.set(l.id, l.tail);
    }
  }

  function layout(v) {
    const W = ui.stream.clientWidth, H = ui.stream.clientHeight, Ws = timeWidth(), d = v.data, n = d.n;
    const shown = v.rows.filter(r => !r.hidden), hid = v.rows.filter(r => r.hidden), r = d.live ? Math.max(3, Math.round(16e3 / d.step)) : 4;
    const lanes = shown.map(x => ({ id: x.id, slot: x.slot, raw: d.inst[x.id].gen, row: x }));
    if (hid.length) lanes.push({ id: null, raw: d.times.map((_, i) => { let t = NaN; for (const x of hid) { const u = d.inst[x.id].gen[i]; if (ok(u)) t = (t || 0) + u; } return t; }) });
    for (const l of lanes) { l.avg = mean(mean(l.raw, r), r); l.here = mean(mean(l.raw.map(u => ok(u) ? 1 : 0), r), r); }
    let peak = 0;
    for (let i = 0; i < n; i++) { let t = 0; for (const l of lanes) t += l.avg[i]; if (t > peak) peak = t; }
    const gap = lanes.length > 6 ? 3 : 6, hi = Kit.ticks(Math.max(peak, 10), 4).pop(), k = Math.max(.1, (H - 36 - gap * (lanes.length - 1)) / hi), X = linear(d.t0, d.t1, 0, Ws);
    for (const l of lanes) { l.top = new Float64Array(n); l.bot = new Float64Array(n); }
    for (let i = 0; i < n; i++) {
      let t = 0; for (const l of lanes) t += l.avg[i] * k + gap * l.here[i];
      let y = H / 2 - (t - gap) / 2;
      for (const l of lanes) { l.top[i] = y; y += l.avg[i] * k; l.bot[i] = y; y += gap * l.here[i]; }
    }
    const G = { W, H, Ws, n, X, k, hi, lanes, d, r, narrow: narrow.matches };
    computeBridges(G, v);
    return G;
  }

  function historyPointsOf(l, G) {
    const pts = new Array(G.n);
    for (let i = 0; i < G.n; i++) pts[i] = ok(l.raw[i]) ? [G.X(G.d.times[i]), l.top[i], l.bot[i]] : null;
    if (pts[0]) pts.unshift([0, pts[0][1], pts[0][2]]);
    return pts;
  }

  function fit(cv, W, H, left = 0) {
    const dpr = Math.min(2, devicePixelRatio || 1);
    const cw = Math.max(1, Math.round(W)), ch = Math.max(1, Math.round(H));
    if (cv.width !== Math.round(cw * dpr) || cv.height !== Math.round(ch * dpr)) {
      cv.width = Math.round(cw * dpr); cv.height = Math.round(ch * dpr);
      cv.style.width = cw + 'px'; cv.style.height = ch + 'px';
    }
    cv.style.left = left + 'px';
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, cw, ch);
    return g;
  }

  /* 右侧独立连接桥绘制：聚焦、接通生长、停机收束均只重画右侧 ~8.5% 区域 */
  function paintBridges(v) {
    const G = geo;
    if (!G || !G.W || !G.H) return;
    if (G.narrow) { ui.bridge.style.display = 'none'; return; }
    ui.bridge.style.display = '';
    const bw = Math.max(2, G.W - G.Ws);
    const g = fit(ui.bridge, bw, G.H, G.Ws);
    const pal = getPalette();
    const f = v.state.focus;
    g.save();
    g.translate(-G.Ws, 0);
    for (const l of G.lanes) {
      if (!l.row) continue;
      const ink = pal['c' + l.slot] || pal.soft;
      const alpha = f && f !== l.id ? .34 : 1;
      const w = f === l.id ? 1.4 : 1.1;
      const st = l.row.status;
      const anim = bridgeState.get(l.id);
      if (anim) {
        const src = anim.mode === 'retract' ? (anim.tail || []) : (l.tail?.length ? l.tail : (anim.tail || []));
        if (src.length >= 2 && anim.p > 0.005) {
          /* 末端亚段几何插值：线头连续流淌，杜绝 36 段取整跳点 */
          const pos = (src.length - 1) * clamp(anim.p, 0, 1);
          const idx = Math.floor(pos);
          const frac = pos - idx;
          const sliced = src.slice(0, idx + 1);
          if (frac > 1e-4 && idx + 1 < src.length) {
            const a = src[idx], b = src[idx + 1];
            sliced.push([a[0] + (b[0] - a[0]) * frac, a[1] + (b[1] - a[1]) * frac, a[2] + (b[2] - a[2]) * frac]);
          }
          if (sliced.length >= 2) threads(g, sliced, ink, w, alpha);
        }
        continue;
      }
      if (st === 'running' || st === 'disconnected') {
        if (l.tail?.length >= 2) threads(g, l.tail, ink, w, alpha);
      } else if (st === 'starting' && ok(l.y)) {
        /* 启动中：静态 55% 长度虚线，不画虚假百分比 */
        g.save();
        g.globalAlpha = alpha;
        g.strokeStyle = ink; g.lineWidth = 1.5; g.setLineDash([3, 5]);
        g.beginPath();
        g.moveTo(G.Ws + (G.W - G.Ws) * .45, l.y);
        g.lineTo(G.W - 2, l.y);
        g.stroke();
        g.restore();
      }
    }
    g.restore();
  }

  function startBridgeAnim(id, mode) {
    /* 反向中断继承当前绘制进度：生长到 58% 停机即从 58% 直接收束 */
    const prev = bridgeState.get(id);
    const startP = prev ? prev.p : (mode === 'grow' ? 0 : 1);
    const targetP = mode === 'grow' ? 1 : 0;
    bridgeHandles.get(id)?.cancel();
    bridgeHandles.delete(id);
    const tail = lastTail.get(id) || prev?.tail;
    if (mode === 'retract' && (!tail || tail.length < 2)) { bridgeState.delete(id); paintBridges(board.view()); return; }
    // 下一帧开始前看板会先重绘一次。先放入起点，避免这一帧直接画出终点。
    bridgeState.set(id, { mode, p: startP, tail });
    const dist = Math.abs(targetP - startP);
    const ms = Math.max(80, Math.round(FlowChanges.TURN_MS * Math.max(0.25, dist)));
    const handle = tween(ms, p => {
      const q = Kit.ease.flow(p);
      bridgeState.set(id, { mode, p: startP + (targetP - startP) * q, tail });
      paintBridges(board.view());
    }, () => {
      bridgeHandles.delete(id);
      bridgeState.delete(id);
      if (mode === 'retract') lastTail.delete(id);
      paintBridges(board.view());
    }, { ease: Kit.ease.linear });
    if (!Kit.still()) bridgeHandles.set(id, handle);
  }

  function cancelBridgeAnim(id) {
    bridgeHandles.get(id)?.cancel();
    bridgeHandles.delete(id);
    bridgeState.delete(id);
  }

  function remeasureBridges(v) {
    if (!geo || !v.rows.length) return;
    computeBridges(geo, v);
    paintBridges(v);
    overlay(v, geo);
  }

  function paint(v) {
    const G = geo = layout(v);
    if (!G.W || !G.H) return;
    const g = fit(ui.all, G.Ws, G.H, 0), one = fit(ui.one, G.Ws, G.H, 0);
    const pal = getPalette();
    for (const l of G.lanes) {
      const ink = l.slot ? pal['c' + l.slot] : pal.soft;
      const pts = historyPointsOf(l, G);
      threads(g, pts, ink, 1.1);
      if (l.id && l.id === v.state.focus) threads(one, pts, ink, 1.4);
    }
    paintBridges(v);
    overlay(v, G);
  }

  function overlay(v, G) {
    const kids = [];
    const unit = Kit.ticks(G.hi, 4)[1], y = G.H - 4, x0 = G.narrow ? G.Ws + 8 : parseFloat(getComputedStyle(app.querySelector('.top')).paddingLeft), mid = y - unit * G.k / 2;
    kids.push(s('path', { class: 'scale', d: `M${x0 + 6} ${p1(y - unit * G.k)}h-6V${y}h6` }), s('text', { x: x0 + 12, y: p1(mid - 4) }, G.narrow ? String(unit) : `${unit} tok/s`), s('text', { class: 'sub', x: x0 + 12, y: p1(mid + 13) }, G.narrow ? 'tok/s' : `${fmt.span((G.r * 2 + 1) * G.d.step)}平均`));
    /* 停止圆圈与故障红叉独立画在 SVG 顶层，永不随聚焦降透明度 */
    if (!G.narrow) {
      for (const l of G.lanes) {
        if (!l.row || !ok(l.y)) continue;
        const st = l.row.status;
        if (st === 'failed') {
          const x = p1(G.W - 8), ly = p1(l.y);
          kids.push(s('path', { d: `M${x - 4} ${ly - 4}L${x + 4} ${ly + 4}M${x + 4} ${ly - 4}L${x - 4} ${ly + 4}`, stroke: 'var(--bad)', 'stroke-width': 1.8, fill: 'none' }));
        } else if (st === 'stopped') {
          kids.push(s('circle', { cx: p1(G.W - 8), cy: p1(l.y), r: 3.5, stroke: 'var(--soft)', 'stroke-width': 1.5, fill: 'var(--page)' }));
        }
      }
    }
    for (const m of v.marks) {
      const l = G.lanes.find(o => o.id === m.id); if (!l) continue;
      let i = Kit.nearest(G.d.times, m.t); while (i > 0 && !ok(l.raw[i])) i--;
      if (!ok(l.raw[i])) continue;
      const x = p1(G.X(G.d.times[i])), my = p1((l.top[i] + l.bot[i]) / 2), bad = m.kind === 'failed';
      kids.push(s('g', { transform: `translate(${x},${my})` }, s('path', { d: bad ? 'M-5 -5L5 5M5 -5L-5 5' : 'M0 -5L5 0L0 5L-5 0Z', fill: bad ? 'none' : 'var(--page)', stroke: bad ? 'var(--bad)' : 'var(--ink)', 'stroke-width': bad ? 2.2 : 1.5 }), tip.attach(s('circle', { class: 'hit', r: 13 }), { kind: 'mark', arg: m })));
    }
    ui.markKey.hidden = !v.marks.some(m => m.kind !== 'failed');
    ui.reads = s('g');
    ui.over.replaceChildren(...kids, ui.reads);
    drawReads(v);
  }

  function drawReads(v) {
    if (!geo || !ui.reads) return;
    const out = [], i = v.index, d = v.data;
    if (v.at != null) {
      const x = geo.X(d.times[i]), left = x > geo.Ws - 60;
      for (const l of geo.lanes) {
        const u = l.raw[i]; if (!ok(u) || (v.state.focus && l.id !== v.state.focus)) continue;
        if (l.bot[i] - l.top[i] < 11 && l.id !== v.state.focus) continue;
        out.push(s('text', { x: p1(x + (left ? -8 : 8)), y: p1((l.top[i] + l.bot[i]) / 2 + 4.5), 'text-anchor': left ? 'end' : 'start' }, fmt.tok(u)));
      }
    }
    if (geo.narrow && v.at != null) { const x = p1(geo.X(d.times[i])); out.unshift(s('path', { class: 'scale', d: `M${x} 8V${geo.H}` })); }
    ui.reads.replaceChildren(...out);
  }

  /* ---------- 大图 ---------- */
  const instOf = v => v.rows.filter(r => !r.hidden);
  function drawMains(v) {
    const keys = v.mains.filter(m => m.key !== 'gen');
    ui.mainsBox.classList.toggle('three', keys.length > 2); ui.mainsBox.hidden = v.state.table; ui.mainsBox.style.display = v.state.table ? 'none' : '';
    if (v.state.table) return;
    const todo = [];
    keyed(ui.mainsBox, [...keys, { key: 'axis' }], m => m.key, m => {
      if (m.key === 'axis') return ui.axis;
      const svg = s('svg', { role: 'img', 'aria-label': `${m.label}随时间的变化` });
      return h('figure', { class: 'main' }, h('figcaption', null, tip.attach(h('b', { tabindex: 0 }, m.label), { kind: 'metric', arg: m.key }), h('span', { class: 'keys', style: { display: 'contents' } }), h('button', { type: 'button', class: 'show-all', hidden: true, onclick: () => board.showAllHidden() }, '全部显示'), h('button', { type: 'button', class: 'x', 'data-verb': 'remove', 'aria-label': `把${m.label}收回小图`, onclick: () => swap(() => board.demote(m.key)) }, '收起')), h('div', { class: 'plot' }, svg));
    }, (el, m) => { if (m.key !== 'axis') todo.push([el, m]); });
    for (const [el, m] of todo) drawMain(el, m, v);
    const W = timeWidth(), d = v.data, X = linear(d.t0, d.t1, 0, W), long = d.t1 - d.t0 > 26 * 3600e3;
    ui.axis.replaceChildren(...timeTicks(d.t0, d.t1, W < 420 ? 4 : 6).filter(t => X(t) > 60 && X(t) < W - 24).map(t => h('span', { style: { left: p1(X(t)) + 'px' } }, long ? fmt.day(t) : fmt.clock(t))));
  }
  function drawMain(el, m, v) {
    const plot = el.querySelector('.plot'), svg = plot.firstChild, W = timeWidth(), H = plot.clientHeight || 120, d = v.data, ax = board.axis(v, m.key, H > 170 ? 4 : 3);
    const X = linear(d.t0, d.t1, 0, W), Y = ax.log ? logScale(ax.lo, ax.hi, H - 4, 10) : linear(ax.lo, ax.hi, H - 4, 10), out = [], f = v.state.focus;
    const dim = id => f && f !== id ? ' dim' : '', ticks = ax.log && (H - 14) / (ax.ticks.length - 1) < 18 ? ax.ticks.filter(t => Number.isInteger(Math.log10(t))) : ax.ticks;
    for (const t of ticks) { const y = Math.round(Y(t)) + .5; out.push(s('path', { class: 'grid', d: `M0 ${y}H${p1(W)}` })); }
    const late = [];
    if (m.scope === 'host') {
      const vs = d.host[m.key];
      out.push(s('path', { class: 'band', fill: 'var(--ink)', d: area(d.times, vs.map(u => ok(u) ? ax.lo : NaN), vs, X, Y) }), s('path', { class: 'curve', stroke: 'var(--ink)', d: line(d.times, vs, X, Y) }));
    } else if (m.points) {
      const bars = instOf(v).filter(r => d.inst[r.id][m.key].p50?.length).map(r => r.id);
      for (const r of instOf(v)) {
        const q = d.inst[r.id][m.key], c = color(r.slot);
        if (q.points) { for (const p of q.points) late.push(tip.attach(s('circle', { class: 'pt' + dim(r.id), 'data-inst': r.id, 'data-time': p.t, cx: p1(X(p.t)), cy: p1(Y(p.v)), r: 5, fill: c }), { kind: 'req', arg: p.req })); continue; }
        const every = d.live ? 60e3 : d.step, wide = X(every) - X(0);
        if (wide > 7) {
          const shift = (bars.indexOf(r.id) - (bars.length - 1) / 2) * 4;
          q.p50.forEach((p, i) => { const mid = p.t - every / 2, x = p1(X(mid) + shift), y = p1(Y(p.v)); late.push(tip.attach(s('g', { class: 'bar' + dim(r.id), 'data-inst': r.id, 'data-time': mid, stroke: c }, s('path', { d: `M${x} ${y}V${p1(Y(q.p95[i].v))}`, 'stroke-width': 1.5 }), s('path', { d: `M${x - 5} ${y}h10`, 'stroke-width': 3 }), s('rect', { class: 'hit', stroke: 'none', x: x - 8, y: p1(Y(q.p95[i].v)) - 6, width: 16, height: Math.max(12, y - Y(q.p95[i].v) + 12) })), { kind: 'minute', arg: { id: r.id, key: m.key, t: p.t, p50: p.v, p95: q.p95[i].v } })); });
          continue;
        }
        const ts = [], a = [], b = [];
        q.p50.forEach((p, i) => { if (i && p.t - q.p50[i - 1].t > every * 1.5) { ts.push(p.t - 1); a.push(NaN); b.push(NaN); } ts.push(p.t); a.push(p.v); b.push(q.p95[i].v); });
        out.push(s('path', { class: 'band' + dim(r.id), 'data-inst': r.id, fill: c, d: area(ts, a, b, X, Y) }));
        late.unshift(s('path', { class: 'curve' + dim(r.id), 'data-inst': r.id, stroke: c, d: line(ts, a, X, Y) }));
      }
    } else if (m.stack) {
      const list = [...instOf(v).map(r => ({ slot: r.slot, id: r.id, vs: d.inst[r.id][m.key] }))], hid = v.rows.filter(r => r.hidden);
      const base = d.host[m.key === 'vram' ? 'other' : 'otherRam'].map((u, i) => (ok(u) ? u : 0) + hid.reduce((t, r) => t + (d.inst[r.id][m.key][i] || 0), 0));
      stack([base, ...list.map(x => x.vs)]).forEach((b, i) => { const x = list[i - 1], c = x ? color(x.slot) : 'var(--soft)'; out.push(s('path', { class: 'band' + (x ? dim(x.id) : ''), 'data-inst': x ? x.id : null, style: { opacity: x ? null : .3 }, fill: c, d: area(d.times, b.lo, b.hi, X, Y) }), s('path', { class: 'curve' + (x ? dim(x.id) : ''), 'data-inst': x ? x.id : null, stroke: c, d: line(d.times, b.hi, X, Y) })); });
      if (ax.cap) out.push(s('path', { class: 'cap', d: `M0 ${p1(Y(ax.cap))}H${p1(W)}` }));
    } else for (const r of instOf(v)) out.push(s('path', { class: 'curve' + dim(r.id), 'data-inst': r.id, stroke: color(r.slot), d: line(d.times, d.inst[r.id][m.key], X, Y) }));
    const labels = ticks.map(t => s('text', { class: 'tick', x: p1(W + 8), y: p1(Y(t) + 4) }, board.tick(m.key, t)));
    svg.replaceChildren(...out, ...late, ...labels);
    const keys = el.querySelector('.keys');
    const seen = r => { const q = d.inst[r.id][m.key]; return q.points ? q.points.length : q.p50 ? q.p50.length : q.some(ok); };
    const list = m.scope === 'host' ? [{ id: '', slot: 0 }] : v.rows.filter(seen);
    keyed(keys, list, r => r.id || 'host', r => r.slot
      ? h('span', { class: 'key-item' },
        h('button', { type: 'button', class: 'key', 'data-id': r.id, style: { '--c': color(r.slot) }, onclick: e => e.shiftKey ? board.toggleHidden(r.id) : board.focus(r.id) }, h('i'), h('span', null, v.rows.length > 6 ? r.slot : r.id), h('b')),
        h('button', { type: 'button', class: 'key-eye', onclick: () => board.toggleHidden(r.id) }, '隐藏'))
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

  /* ---------- 小图 ---------- */
  function drawSmalls(v, only) {
    keyed(ui.smallsBox, v.smalls.filter(m => m.key !== 'gen'), m => m.key, m => h('div', { class: 'small-wrap' },
      tip.attach(h('button', { type: 'button', class: 'small', title: null, onclick: e => swap(() => board.promote(m.key, e.shiftKey)) }, h('span', { class: 'k' }, m.label), h('span', { class: 'v' }), s('svg', { viewBox: '0 0 180 34', preserveAspectRatio: 'none', 'aria-hidden': 'true' })), { kind: 'metric', arg: m.key }),
      h('button', { type: 'button', class: 'small-add', 'aria-label': `将 ${m.label} 加入第 3 张大图`, title: '加入第 3 张大图', onclick: () => swap(() => board.promote(m.key, true)) }, '+ 对比')),
      (wrap, m) => {
        const el = wrap.firstElementChild, addBtn = wrap.lastElementChild;
        addBtn.hidden = v.mains.length >= 3;
        const rd = board.reading(v, m.key);
        text(el.children[0], `${m.label} ${rd.prefix}`.trim()); text(el.children[1], rd.text);
        if (only) return;
        const svg = el.children[2], d = v.data, X = linear(d.t0, d.t1, 0, 180), kids = [s('path', { class: 'base', d: 'M0 33.5H180', 'vector-effect': 'non-scaling-stroke' })], f = v.state.focus;
        if (m.points) {
          const ps = instOf(v).flatMap(r => (d.inst[r.id][m.key].points || d.inst[r.id][m.key].p50).map(p => ({ ...p, id: r.id, slot: r.slot }))), ax = board.axis(v, m.key), Y = ax.log ? logScale(ax.lo, ax.hi, 32, 3) : linear(0, ax.hi, 32, 3);
          if (!d.live) for (const r of instOf(v)) { const g = board.trail(v, m.key, r.id, 72); kids.push(s('path', { class: f === r.id ? 's2' : 's', style: { '--c': color(r.slot) }, d: line(g.ts, g.vs, X, Y), 'vector-effect': 'non-scaling-stroke' })); }
          const dot = (list, c) => list.length ? s('path', { d: list.map(p => `M${p1(X(p.t))} ${p1(Y(p.v))}h.01`).join(''), stroke: c, 'stroke-width': 3.2, 'stroke-linecap': 'round', 'vector-effect': 'non-scaling-stroke' }) : null;
          if (d.live) kids.push(dot(ps.filter(p => p.id !== f), f ? 'var(--line)' : 'var(--ink)'), f ? dot(ps.filter(p => p.id === f), color(v.sim.byId[f].slot)) : null);
        } else {
          const step = Math.max(1, Math.floor(d.n / 110)), pick = vs => { const o = []; for (let i = d.n % step; i < d.n; i += step) { let t = 0, c = 0; for (let j = i; j < i + step; j++) if (ok(vs[j])) { t += vs[j]; c++; } o.push(c ? t / c : NaN); } return o; };
          const ts = []; for (let i = d.n % step; i < d.n; i += step) ts.push(d.times[Math.min(d.n - 1, i + step - 1)]);
          const all = pick(board.totals(v, m.key)), ax = board.axis(v, m.key), Y = linear(ax.lo, ax.hi, 33, 2);
          kids.push(s('path', { class: 's', d: line(ts, all, X, Y), 'vector-effect': 'non-scaling-stroke' }));
          if (f && m.scope !== 'host') kids.push(s('path', { class: 's2', style: { '--c': color(v.sim.byId[f].slot) }, d: line(ts, pick(board.totals(v, m.key, f)), X, Y), 'vector-effect': 'non-scaling-stroke' }));
        }
        svg.replaceChildren(...kids.filter(Boolean));
      });
  }
  /* 换大图：留在同一行的滑到新位置，换走的先淡出，新来的等位置让出来再显出来。
     不缩放文字，也不从别的图上横穿过去。 */
  function swap(act) {
    dropGhosts();
    if (Kit.still()) { act(); return; }
    // 旧图一开始就快速退下，滑过来的标题不会碰到它。
    const ms = FlowChanges.TURN_MS, easing = 'cubic-bezier(.32,.16,.24,1)', quick = 'cubic-bezier(0,.6,.2,1)';
    const items = () => [...ui.smallsBox.children, ...ui.mainsBox.querySelectorAll('.main')];
    const before = new Map(items().map(el => {
      const plot = el.querySelector('.plot');
      return [el, { rect: el.getBoundingClientRect(), copy: el.cloneNode(true), plot: plot?.getBoundingClientRect() }];
    }));
    act();
    queueMicrotask(() => {
      const after = new Set(items());
      for (const [el, was] of before) {
        const now = after.has(el) && el.getBoundingClientRect();
        const dx = now ? was.rect.left - now.left : 0, dy = now ? was.rect.top - now.top : 0;
        if (!now || Math.abs(dx) > 2 && Math.abs(dy) > 2) { leaveGhost(was.copy, was.rect, ms * .4, quick); if (now) FlowChanges.arrive(el, 0, 0, .55); continue; }
        if (Math.abs(dx) + Math.abs(dy) > 2) Kit.animate(el, [{ transform: `translate(${dx}px,${dy}px)` }, { transform: 'none' }], { duration: ms, easing });
        // 大图的张数变了，图形高度跟着变：旧图形淡出，新图形接上。
        if (was.plot && Math.abs(was.rect.height - now.height) > 2) {
          leaveGhost(was.copy.querySelector('.plot'), was.plot, ms * .4, quick);
          Kit.animate(el.querySelector('.plot'), [{ opacity: 0 }, { opacity: 0, offset: .25 }, { opacity: 1 }], { duration: ms, easing: 'linear' });
        }
      }
      for (const el of after) if (!before.has(el)) FlowChanges.arrive(el, 0, el.matches('.main') ? 8 : 0, .55);
    });
  }

  function drawCursor(v) {
    const on = v.at != null, x = on && geo ? clamp(geo.X(v.data.times[v.index]), 1, geo.Ws) : 0;
    ui.cursor.classList.toggle('on', on); ui.cursor.classList.toggle('pinned', v.pinned && v.state.hover == null);
    makeWay(ui.axis.children, on ? clamp(x, 40, geo.Ws - 40) : null, v.pinned && v.state.hover == null ? 80 : 54);
    if (on) { ui.line.style.left = p1(x) + 'px'; ui.time.style.left = p1(clamp(x, 40, geo.Ws - 40)) + 'px'; text(ui.time, (v.pinned && v.state.hover == null ? '定格于 ' : '') + v.atText); }
    drawReads(v);
  }
  function drawTools(v) {
    ui.ranges.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.r === v.state.range)));
    const activeRangeBtn = ui.ranges.find(b => b.dataset.r === v.state.range);
    if (ui.rangeGlider && activeRangeBtn) ui.rangeGlider.moveTo(activeRangeBtn, !ui.rangeGlider.current());
    ui.presets.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.k === v.preset)));
    ui.table.setAttribute('aria-pressed', String(v.state.table));
    text(ui.pause, v.pinned ? '回到现在' : '定格');
    ui.pause.setAttribute('aria-pressed', String(v.pinned));
    ui.pause.classList.toggle('recover', v.pinned);
    /* 定格中出现新告警：固定槽位提示且不隐藏排查组合，点击定位实时行而不解除定格 */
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

  /* 原地复用表格容器与历史行，保留滚动锚点与键盘焦点 */
  function drawTables(v) {
    ui.tables.hidden = !v.state.table; ui.tables.style.display = v.state.table ? '' : 'none';
    if (!v.state.table) return;
    keyed(ui.tables, v.mains, m => m.key, m => h('div', { class: 'scroll', tabindex: 0 }, h('table', null, h('caption', null, m.label), h('thead', null, h('tr')), h('tbody'))), (wrap, m) => {
      const t = board.tableOf(v, m.key);
      const theadRow = wrap.querySelector('thead tr');
      const tbody = wrap.querySelector('tbody');
      /* 记录当前第一条可见历史行时间与像素偏移 */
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
  const prevStatus = new Map();
  /* 换时间范围、切表格、隐藏实例：旧图留一份影子先淡出，新图随后接上，和上方标记一起停下。
     「现在」始终在右端不动。时间范围变长，过去的内容往右压缩；变短，往左展开。和标记移动的方向相同。 */
  let shownRange = null;
  const dropGhosts = () => app.querySelectorAll('.chart-ghost').forEach(node => node.remove());
  function leaveGhost(copy, r, ms = FlowChanges.TURN_MS * .4, easing = 'cubic-bezier(.4,0,1,1)') {
    const home = app.getBoundingClientRect();
    copy.classList.add('chart-ghost');
    copy.inert = true;
    copy.setAttribute('aria-hidden', 'true');
    Object.assign(copy.style, { left: `${r.left - home.left}px`, top: `${r.top - home.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    app.append(copy);
    Kit.animate(copy, [{ opacity: 1 }, { opacity: 0 }], { duration: ms, easing, fill: 'forwards' });
    Kit.motion.schedule(ms, () => copy.remove());
  }
  function holdCharts(way, whole) {
    dropGhosts();
    if (Kit.still()) return null;
    // 只是隐藏或恢复一条曲线时，两张图大半相同，全程互相替换，画面不会先暗一下。
    const mix = !way && !whole;
    const ms = FlowChanges.TURN_MS, easing = 'cubic-bezier(.32,.16,.24,1)';
    const now = `${timeWidth()}px 50%`;
    const boxes = whole ? [[ui.mainsBox], [ui.tables]]
      : [[ui.stream, 'canvas:not(.bridge), svg:not(.mark-key svg)', now], [ui.mainsBox, '.plot svg, .axis', now], [ui.smallsBox, '.small svg', '100% 50%'], [ui.tables, '.scroll']];
    const parts = ([box, query]) => query ? [...box.querySelectorAll(query)] : [box];
    for (const entry of boxes) {
      const [box, , origin] = entry, r = box.getBoundingClientRect();
      if (!r.width || !r.height || r.top >= innerHeight) continue;
      const copy = box.cloneNode(true), canvases = box.querySelectorAll('canvas');
      copy.querySelectorAll('canvas').forEach((node, i) => { if (canvases[i].width) node.getContext('2d').drawImage(canvases[i], 0, 0); });
      copy.querySelectorAll('.bridge, [id]').forEach(node => node.matches('.bridge') ? node.remove() : node.removeAttribute('id'));
      // 影子只留图形。读数、图例和按钮已经换成新的，不能叠两份。
      if (!whole) {
        const captions = box.querySelectorAll('figcaption');
        copy.querySelectorAll('figcaption').forEach((node, i) => { node.style.height = `${captions[i].offsetHeight}px`; node.replaceChildren(); });
        copy.querySelectorAll('.small-add, .title, .mark-key').forEach(node => node.remove());
        copy.querySelectorAll('.k, .v').forEach(node => { node.style.visibility = 'hidden'; });
      }
      if (mix) leaveGhost(copy, r, ms, 'linear'); else leaveGhost(copy, r);
      if (way) for (const node of parts([copy, entry[1]])) Kit.animate(node, [{ transform: 'none' }, { transform: `scaleX(${1 - .08 * way})` }].map(f => ({ ...f, transformOrigin: origin })), { duration: ms, easing, fill: 'forwards' });
    }
    return () => {
      for (const entry of boxes) for (const node of parts(entry)) {
        if (!node.getClientRects().length) continue;
        if (mix) Kit.animate(node, [{ opacity: 0 }, {}], { duration: ms, easing: 'linear' });
        else Kit.animate(node, [{ opacity: 0 }, {}], { duration: ms * .75, delay: Kit.motion.duration(ms * .25), easing, fill: 'backwards' });
        if (way) Kit.animate(node, [{ transform: `scaleX(${1 + .08 * way})` }, { transform: 'none' }].map(f => ({ ...f, transformOrigin: entry[2] })), { duration: ms, easing });
      }
    };
  }
  board.on((v, why) => {
    if (why.has('init')) {
      tip.hide(); prevStatus.clear(); lastTail.clear();
      for (const h of bridgeHandles.values()) h.cancel();
      bridgeHandles.clear(); bridgeState.clear();
      build(v);
      if (entering) {
        entering = false;
        if (!Kit.still() && !v.stale && !v.rows.some(row => row.status === 'failed')) {
          if (sourceIndex > 0) {
            const nav = app.querySelector('.top nav');
            const marker = Kit.glider(nav, { duration: FlowChanges.PAGE_MS });
            marker.moveTo(nav.children[sourceIndex], true);
            marker.moveTo(nav.children[0]);
            Kit.motion.schedule(FlowChanges.PAGE_MS + 5, () => marker.destroy());
          }
          queueMicrotask(() => FlowPanels.enter('dashboard', app));
        }
      }
    }
    if (why.has('conn') || why.has('status')) FlowTheme.finish();
    if (why.has('theme')) {
      syncSiteLinks();
      try { localStorage.setItem('llm-monitor-theme', v.state.theme); } catch {}
      // 地址里带着外观时一起改，刷新后不会变回去。
      const url = new URL(location.href);
      if (url.searchParams.has('theme') && url.searchParams.get('theme') !== v.state.theme) {
        if (v.state.theme === 'auto') url.searchParams.delete('theme'); else url.searchParams.set('theme', v.state.theme);
        history.replaceState(null, '', url);
      }
    }
    const hoverOnly = why.size === 1 && why.has('hover');
    const focusOnly = why.size === 1 && why.has('focus');
    const light = hoverOnly || (why.size === 1 && why.has('pin'));
    if (!light) drawNow(v);
    if (!v.rows.length) return;
    const order = Object.keys(RANGES), way = Math.sign(order.indexOf(v.state.range) - order.indexOf(shownRange || v.state.range));
    shownRange = v.state.range;
    const arrive = !why.has('init') && (way || why.has('table') || why.has('hidden')) ? holdCharts(way, why.has('table')) : null;
    const held = why.size === 1 && why.has('tick') && Boolean(tip.anchor?.ownerSVGElement);
    if (focusOnly) {
      /* 聚焦变化复用已有 SVG 图层原位切 .dim，令主流线/连接桥/曲线/图例共享同一 160ms 强调过渡 */
      drawRows(v);
      paint(v);
      if (!v.state.table) {
        const f = v.state.focus;
        for (const el of ui.mainsBox.querySelectorAll('.main')) {
          for (const node of el.querySelectorAll('[data-inst]')) {
            node.classList.toggle('dim', Boolean(f) && node.dataset.inst !== f);
          }
          for (const keyBtn of el.querySelectorAll('.key[data-id]')) {
            const id = keyBtn.dataset.id;
            if (id !== 'host') keyBtn.classList.toggle('dim', Boolean(f) && id !== f);
          }
        }
      }
      drawSmalls(v, false); drawTools(v); drawCursor(v);
      return;
    }
    if (!light) {
      drawRows(v);
      for (const r of v.rows) {
        const prev = prevStatus.get(r.id);
        if (prev && prev !== r.status) {
          if (r.status === 'failed') { cancelBridgeAnim(r.id); lastTail.delete(r.id); }
          else if (prev !== 'running' && r.status === 'running') startBridgeAnim(r.id, 'grow');
          else if (prev === 'running' && r.status === 'stopped') startBridgeAnim(r.id, 'retract');
        }
        prevStatus.set(r.id, r.status);
      }
      if (!held) paint(v);
      if (why.has('table')) {
        drawMains(v);
        drawTables(v);
      } else {
        if (!v.state.table && !held) drawMains(v);
        if (v.state.table) drawTables(v);
      }
    } else if (!v.state.table) {
      for (const el of ui.mainsBox.querySelectorAll('.main')) {
        for (const n of el.querySelectorAll('.key[data-id]')) {
          text(n.lastChild, fmt.of(el.dataset.key, board.valueAt(v, el.dataset.key, n.dataset.id === 'host' ? undefined : n.dataset.id)));
        }
      }
    }
    drawSmalls(v, light); drawTools(v); drawCursor(v);
    arrive?.();
    if (!light) tip.refresh();
  });
  const repaint = () => { paletteCache = null; if (geo && board.view().rows.length) paint(board.view()); };
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', repaint);
  document.fonts.ready.then(repaint);
  const source = new URLSearchParams(location.search).get('from');
  const sourceIndex = ['dashboard', 'launch', 'takeover', 'frameworks', 'settings'].indexOf(source);
  let entering = sourceIndex >= 0;
  board.start();
  Board.demo(board, 'flow', e => FlowTheme.change(e, board.theme, 'toggle'));
  document.querySelector('.demo')?.append(h('span', null, '统一端口'), ...[['on', '开着'], ['off', '没开'], ['unknown', '读不到'], ['error', '出错'], ['missing', '有没添加的标识']].map(([mode, label]) =>
    h('button', { type: 'button', onclick: () => { entryMode = mode; syncSiteLinks(); if (ui.entry?.isConnected) drawEntry(true); } }, label)));
})();

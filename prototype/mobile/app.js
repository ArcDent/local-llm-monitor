/*
 * 手机软件样式稿。交互照 .local/手机软件/交互终稿.md，长相照 界面终稿.md，动效照 动效终稿.md。
 * 数据是假的，不连任何接口。改状态一律走 commit，画面跟着状态走。
 */
(function () {
  'use strict';
  const { h, render, Fragment, Component } = preact, { useRef, useState, useEffect, useLayoutEffect } = preactHooks;
  const { TURN, PAGE, clamp, mix, tween, value, animate, still, ease, FLOW, EXIT } = Motion;
  const { Icon, Brand, Shape, Stream, Ribbon, Line, Pour } = Strands;
  const { createWipe, shadow, keepScroll, leave, Swap, Dock, Glider, Fold, Rows, sweepTheme } = Moves;
  const params = new URLSearchParams(location.search), phone = document.getElementById('phone'), $ = (q, root = phone) => root.querySelector(q);

  /* ---------- 状态 ---------- */
  const FRESH = { machines: [], cur: 0, tab: 'dash', topk: 'dash', under: null, detail: null, shown: null, instant: false, pace: PAGE, bind: null, menu: null, ask: null, doing: {}, why: {}, snack: null, edit: null, sub: null, subShown: null, up: { st: 'idle' }, net: 'wifi', noPerm: false, typing: false, open: {}, q: '', only: false, gone: {}, shade: null, tall: 160, busy: false };
  const PREFS = { failed: true, crash: true, exited: true, queue: true, slow: true, hot: true, lost: true, temp: 85 };
  const S = { ...FRESH, prefs: { ...PREFS }, theme: params.get('theme') || 'auto', ver: 'v0.3.0', seen: '', w: +params.get('w') || 390, fs: +params.get('fs') || 1, scene: params.get('scene') || 'daily', v: 0, shift: 0 };
  const paint = () => render(h(App), phone);
  /** 停在设置首屏，上面什么都没盖着。下载时离开过，就不再自动安装。 */
  const atHome = () => S.tab === 'set' && !S.sub && !S.bind && !S.menu && !S.ask && (!S.shade || S.shade === 'allow');
  const commit = patch => { Object.assign(S, patch); if (S.up.auto && !atHome()) S.up.auto = false; paint(); sawUp(); };
  /** 版本那一行真的露出来了才算看过，机器多的时候它可能还在下面。 */
  function sawUp() {
    if (!atHome() || !UP_NEW.has(S.up.st) || S.seen === NEW.v) return;
    const row = $('[data-row="up"]')?.getBoundingClientRect(), end = phone.getBoundingClientRect().bottom - 100;
    if (row && row.top + 40 < end) { S.seen = NEW.v; paint(); }
  }
  const m = () => S.machines[S.cur], it = id => m()?.insts.find(x => x.id === id);
  let timers = [];
  const later = (ms, fn) => { const id = setTimeout(fn, ms); timers.push(id); return id; };

  const NEW = { v: 'v0.4.0', size: 9 }, UP_NEW = new Set(['new', 'allow', 'ready']);

  /* ---------- 文字和数字 ---------- */
  const NAMES = { running: '运行中', starting: '启动中', stopped: '已停止', failed: '失败', disconnected: '连接断开', unavailable: '不可用' };
  const OPS = { start: '启动', stop: '停止', restart: '重启', abort: '停止加载' }, DOING = { check: '正在核对状态', stop: '正在停止', restart: '正在重启', start: '正在启动', abort: '正在停止加载' };
  const tok = v => (v >= 10_000 ? `${(v / 1000).toFixed(1)}K` : v >= 1000 ? Math.round(v).toLocaleString('en-US') : String(Math.round(v)));
  const ms = v => (v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`), gib = v => `${+v.toFixed(1)} GiB`, pct = v => `${Math.round(v * 100)}%`;
  const ago = ts => { const min = Math.max(1, Math.round((Data.now() - ts) / 60_000)); return min < 60 ? `${min} 分钟` : min < 1440 ? `${Math.floor(min / 60)} 小时` : `${Math.floor(min / 1440)} 天`; };
  const secs = ts => { const s = Math.max(1, Math.round((Data.now() - ts) / 1000)); return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${s % 60} 秒`; };
  const ROUTES = { lan: '经局域网', ts: '经 Tailscale', domain: '经域名' };
  const idle = x => x.state === 'running' && !x.gen && !x.prompt && !x.proc && !x.queue;
  const usedOf = g => (g.legacy ? g.usedOnly : g.parts.reduce((n, p) => n + p.gib, 0) + g.other);
  const alerts = () => m().alerts.filter(a => (a.kind === 'gpu' ? S.prefs.temp <= (m().gpus.find(g => g.index === a.gpu)?.temp ?? 0) : true));

  /* ---------- 换页 ---------- */
  const layers = {}, ORDER = ['dash', 'gpu', 'set'];
  let wipe = null, dock = null, tabSnap = null;
  const midOf = el => { const box = phone.getBoundingClientRect(), r = el.getBoundingClientRect(); return [r.top - box.top, r.bottom - box.top]; };
  /** 前沿的轮廓从那一页的真实内容量出来，滚到哪里就按哪里算。 */
  function profile(key) {
    const layer = layers[key], H = phone.clientHeight, seen = list => list.map(midOf).filter(([a, b]) => b > 40 && a < H - 40).map(([a, b]) => [Math.max(0, a), Math.min(H, b)]);
    if (key === 'dash') { const rows = seen([...layer.querySelectorAll('.inst')]), at = seen([...layer.querySelectorAll('.stream canvas')])[0] || (rows.length ? [rows[0][0], rows.at(-1)[1]] : [0, H]); return { at: [(at[0] + at[1]) / 2] }; }
    if (key === 'gpu') { const blocks = layer.querySelectorAll('.card').length === 1 ? layer.querySelectorAll('[data-block]') : layer.querySelectorAll('.card'); return { at: seen([...blocks]) }; }
    return { at: [0, ...[...layer.querySelectorAll('[data-step]')].map(el => midOf(el)[0]).filter(y => y > 0 && y < H)] };
  }
  function settle() { wipe?.clear(); wipe = null; tabSnap?.remove(); tabSnap = null; }
  /** 剩下的路短，时间按比例缩短，换页、选中线、悬浮栏用同一个数，才能同一帧停下。 */
  const pace = left => { S.pace = left > .98 ? PAGE : Math.max(120, PAGE * left); };
  function switchTab(to) {
    if (S.busy) return;
    if (to === S.tab && !wipe) { const el = layers[to], from = el.scrollTop; if (from) { const run = tween(TURN, p => { el.scrollTop = from * (1 - p); }); for (const type of ['pointerdown', 'wheel']) el.addEventListener(type, () => run.cancel(), { once: true, passive: true }); } return; }
    if (wipe && !tabSnap && to === S.under) { // 半途点回去，沿原路退
      pace(wipe.p);
      commit({ tab: to, topk: to, under: S.topk });
      layers[to].style.zIndex = 1; layers[S.under].style.zIndex = 2;
      wipe.go(0, () => { settle(); clearZ(); commit({ under: null }); });
      return;
    }
    if (to === S.tab) return;
    const from = S.tab, dir = ORDER.indexOf(to) > ORDER.indexOf(from) ? 1 : -1;
    let snap = null;
    if (wipe && !still()) {
      // 半途点第三个标签：把眼前没走完的底页和裁切中的顶页一起留作底图
      snap = document.createElement('div');
      snap.className = 'tab-snap'; snap.setAttribute('aria-hidden', 'true'); snap.inert = true;
      const scrolls = [];
      const addCopy = el => { if (!el) return; const c = shadow(el); c.classList.remove('rest', 'lock'); c.style.zIndex = ''; snap.append(c); scrolls.push([el, c]); };
      if (tabSnap) {
        const prevScrolls = [...tabSnap.querySelectorAll('.layer')].map(el => [el, el.scrollTop]);
        snap.append(...tabSnap.childNodes);
        prevScrolls.forEach(([el, top]) => scrolls.push([{ scrollTop: top }, el]));
      } else {
        const base = wipe.top === layers[S.under] ? layers[S.topk] : layers[S.under];
        addCopy(base);
      }
      addCopy(wipe.top);
      settle(); clearZ();
      tabSnap = snap;
      phone.append(snap);
      scrolls.forEach(([src, dst]) => keepScroll(src, dst));
    } else if (wipe) { settle(); clearZ(); }
    pace(1);
    commit({ tab: to, topk: to, under: snap ? null : from, menu: null, ask: null });
    if (!snap) layers[from].style.zIndex = 1;
    layers[to].style.zIndex = 2;
    wipe = createWipe(phone, layers[to], to, { dir, ...profile(to) });
    wipe.go(1, () => { settle(); clearZ(); commit({ under: null }); });
  }
  const clearZ = () => Object.values(layers).forEach(el => { if (el) el.style.zIndex = ''; });
  const rowOf = id => { const row = [...(layers[S.tab]?.querySelectorAll('[data-inst]') ?? [])].find(el => el.dataset.inst === id); if (!row) return null; const [a, b] = midOf(row), H = phone.clientHeight; return b < 40 || a > H - 40 ? null : (Math.max(a, 40) + Math.min(b, H)) / 2; };
  function openDetail(id, direct) {
    if (S.busy || !it(id)) return;
    if (wipe) { settle(); clearZ(); }
    const axis = direct ? null : rowOf(id);
    pace(1);
    if (S.sub) { sink(0); S.tab = 'dash'; }
    commit({ detail: id, shown: id, sub: null, subShown: null, instant: Boolean(direct), topk: 'detail', under: S.tab, menu: null, ask: null });
    S.instant = false;
    layers.detail.scrollTop = 0;
    const done = () => { settle(); commit({ under: null }); };
    if (axis === null) { if (!direct) animate(layers.detail, [{ opacity: 0 }, { opacity: 1 }], { duration: 150 }); done(); return; }
    wipe = createWipe(phone, layers.detail, 'detail', { at: [axis], color: it(id).color });
    wipe.go(1, done);
  }
  /** 盖在标签页上面的那一页：实例详情，或者设置里的下一层。 */
  const mid = el => midOf(el).reduce((a, b) => a + b) / 2;
  const sourceOf = sub => { const row = layers.set?.querySelector(`[data-row="${sub.id || sub.kind}"]`); return row ? mid(row) : sub.at; };
  const over = () => (S.detail ? { key: 'detail', kind: 'detail', opts: () => ({ at: [rowOf(S.detail) ?? phone.clientHeight * .5], color: it(S.detail)?.color || 'var(--accent)' }) } : S.sub ? { key: 'sub', kind: S.sub.kind, opts: () => ({ at: [sourceOf(S.sub)] }), step: sink } : null);
  /** 悬浮栏跟着下一层的进度往下沉，0 是原位，1 是完全看不见。 */
  function sink(p) { phone.style.setProperty('--sink', p); }
  function openSub(kind, e, id) {
    if (S.busy) return;
    if (wipe) { settle(); clearZ(); }
    const at = e ? mid(e.currentTarget) : phone.clientHeight / 2, sub = { kind, id, at };
    pace(1);
    commit({ sub, subShown: sub, topk: 'sub', under: 'set', menu: null, ask: null, edit: null });
    layers.sub.scrollTop = 0;
    const done = () => { settle(); commit({ under: null }); };
    if (!e) { sink(1); done(); return; }
    wipe = createWipe(phone, layers.sub, kind, { at: [at] }, sink);
    wipe.go(1, done);
  }
  function closeTop() {
    const t = over();
    if (!t) return;
    const mine = wipe?.top === layers[t.key];
    if (!wipe) commit({ under: S.tab });
    if (!mine) { settle(); wipe = createWipe(phone, layers[t.key], t.kind, { ...t.opts(), from: 1 }, t.step); }
    pace(wipe.p);
    commit({ detail: null, sub: null, ask: null, edit: null });
    wipe.go(0, () => { settle(); commit({ shown: null, subShown: null, topk: S.tab, under: null }); });
  }
  /** 返回：先取消确认，再收展开的，再退页。 */
  function back() {
    if (S.menu) { closeMenu(); return true; }
    if (S.ask) { closeSure(); commit({ ask: null }); return true; }
    if (S.shade) { commit({ shade: null }); return true; }
    if (S.bind) { stepBack(); return true; }
    if (S.detail && S.open.log) { commit({ open: { ...S.open, log: false } }); return true; }
    if (S.edit) { if (dirty()) commit({ ask: { id: 'drop' } }); else commit({ edit: null }); return true; }
    if (S.detail || S.sub) { closeTop(); return true; }
    if (S.tab !== 'dash') { switchTab('dash'); return true; }
    return false;
  }
  /** 从左边缘往里拖：和点返回是同一个进度，松手过三分之一就走完，否则退回。途中整条栏不收点击。 */
  function gesture(e) {
    const box = phone.getBoundingClientRect(), x0 = e.clientX - box.left;
    const t = over();
    if (x0 > 24 || !t || S.bind || S.ask || S.menu || S.busy || S.shade || e.button) return;
    if (S.edit) { if (dirty()) { commit({ ask: { id: 'drop' } }); return; } commit({ edit: null }); }
    const W = phone.clientWidth;
    let live = false, last = [0, performance.now()], speed = 0;
    const move = ev => {
      const dx = ev.clientX - box.left - x0;
      if (!live) {
        if (dx < 8) return;
        live = true;
        settle();
        commit({ under: S.tab, busy: true });
        wipe = createWipe(phone, layers[t.key], t.kind, { ...t.opts(), from: 1 }, t.step);
      }
      const at = clamp(dx / (W * .82), 0, 1), now = performance.now();
      speed = (at - last[0]) / Math.max(1, now - last[1]); last = [at, now];
      wipe.set(1 - at); if (t.key === 'detail') dock?.peek(1 - at, h(Tabs), 'tabs');
    };
    const up = () => {
      removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up);
      if (!live) return;
      S.busy = false;
      if (last[0] > .34 || speed > .0012) { pace(wipe.p); commit({ detail: null, sub: null }); wipe.go(0, () => { settle(); commit({ shown: null, subShown: null, topk: S.tab, under: null }); }); }
      else { dock?.unpeek(1 - wipe.p); wipe.go(1, () => { settle(); commit({ under: null }); }); paint(); }
    };
    addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up);
  }
  /** 整屏先退旧的，再显新的。换机器用，免得新机器名配着旧读数。 */
  function turnOver(change) {
    const el = layers[S.tab], old = shadow(el);
    if (!still()) { old.style.zIndex = 3; el.parentElement.append(old); keepScroll(el, old); }
    change();
    layers[S.tab].scrollTop = 0;
    if (still()) return;
    const fresh = layers[S.tab];
    fresh.style.opacity = 0;
    tween(PAGE, t => { old.style.opacity = 1 - clamp(t / .4, 0, 1); fresh.style.opacity = clamp((t - .4) / .6, 0, 1); }, () => { old.remove(); fresh.style.opacity = ''; }, ease.linear);
  }
  const tallOf = x => (x.insts.length <= 3 && !x.alerts.length ? 160 : 80);

  /* ---------- 启停 ---------- */
  /** 每个实例各记各的批次。状态从别处变了就加一，迟到的旧回调因此写不进来。 */
  const turns = {}, bump = id => (turns[id] = (turns[id] || 0) + 1);
  /** 确认展开后焦点落在「取消」，按钮被悬浮栏挡住时把那一行往上让。 */
  function showAsk() {
    const box = $('.inst-ask, .sure');
    box?.querySelector('button')?.focus({ preventScroll: true });
    const row = box?.closest('.inst'), el = layers[S.tab];
    if (!row) return;
    const over = midOf(row)[0] + 190 * S.fs - (phone.clientHeight - 112), from = el.scrollTop;
    if (over > 0) tween(TURN, p => { el.scrollTop = from + over * p; });
  }
  function ask(id, what) {
    const x = it(id);
    if (m().offline) { check(id); return; }
    commit({ ask: { id, what, state: x.state, busy: x.proc + x.queue }, why: { ...S.why, [id]: '' } });
    showAsk();
  }
  /** 数据过期时先核对，读不到就说明，不排队补发。 */
  function check(id) {
    commit({ doing: { ...S.doing, [id]: 'check' }, why: { ...S.why, [id]: '' } });
    later(1100, () => commit({ doing: { ...S.doing, [id]: null }, why: { ...S.why, [id]: '暂时连不上，没有执行' } }));
  }
  const put = (id, patch) => { const x = it(id); if (x) Object.assign(x, patch); };
  function run(id, what) {
    if (m().offline) { check(id); return; }
    const mine = bump(id), box = m(), live = () => turns[id] === mine && S.machines.includes(box);
    commit({ ask: null, doing: { ...S.doing, [id]: 'check' }, why: { ...S.why, [id]: '' } });
    later(420, () => { if (live() && S.doing[id]) commit({ doing: { ...S.doing, [id]: what } }); });
    later(1100, () => {
      if (!live()) return;
      if (what === 'stop' || what === 'abort') { put(id, { state: 'stopped', gen: null, prompt: 0, proc: 0, queue: 0, vram: 0, since: Data.now() }); m().gpus.forEach(g => { g.parts = g.parts.filter(p => p.id !== id); }); }
      else { put(id, { state: 'starting', gen: null, prompt: 0, proc: 0, queue: 0, startAt: Data.now(), reason: '' }); box.alerts = box.alerts.filter(a => a.inst !== id); }
      commit({ doing: { ...S.doing, [id]: null }, v: S.v + 1 });
      if (what === 'start' || what === 'restart') later(6500, () => { const x = it(id); if (live() && x?.state === 'starting') { put(id, { state: 'running', gen: 0, prompt: 0, vram: 8, since: Data.now(), kv: .01 }); m().gpus[0]?.parts.some(p => p.id === id) || m().gpus[0]?.parts.push({ id, gib: 8 }); commit({ v: S.v + 1 }); later(2500, () => { put(id, { gen: 44, prompt: 210, proc: 1 }); commit({ v: S.v + 1 }); }); } });
    });
  }

  /* ---------- 菜单、提示条 ---------- */
  function openMenu(kind, e, data) { const box = phone.getBoundingClientRect(), r = e.currentTarget.getBoundingClientRect(); commit({ menu: { kind, data, top: r.bottom - box.top, bottom: box.bottom - r.top, right: box.right - r.right, back: e.currentTarget } }); }
  function closeMenu() { const el = $('.menu'); leave(el, [{ opacity: 1 }, { opacity: 0 }], 120); S.menu?.back?.focus?.({ preventScroll: true }); commit({ menu: null }); }
  let snackTimer = 0, undos = [];
  function snack(text, act) { clearTimeout(snackTimer); commit({ snack: { text, act, key: Math.random() } }); snackTimer = setTimeout(() => { undos = []; commit({ snack: null }); }, act ? 6500 : 3500); }
  /** 改完能撤销。连着改了几次，就从最后一次往回一步步撤，每一步都回到当时的样子。 */
  function undoable(text, change) {
    const x = box(), was = x && { x, addrs: x.addrs, route: x.route }, prefs = S.prefs;
    change();
    undos.push({ text, revert: () => { if (was) Object.assign(was.x, { addrs: was.addrs, route: was.route }); S.prefs = prefs; } });
    snack(text, ['撤销', undo]);
  }
  function undo() { undos.pop()?.revert(); const last = undos.at(-1); if (last) snack(last.text, ['撤销', undo]); else { clearTimeout(snackTimer); commit({ snack: null }); } }

  /* ---------- 部件 ---------- */
  const State = ({ x }) => h('span', { class: `state ${x.state}` }, h(Shape, { state: x.state }), NAMES[x.state]);
  const layer = (key, cls, ...children) => h('div', { key, class: `layer ${cls} ${S.topk !== key && S.under !== key ? 'rest' : ''} ${S.under === key || S.busy ? 'lock' : ''}`, ref: el => { layers[key] = el; }, onScroll: e => { e.currentTarget.classList.toggle('scrolled', e.currentTarget.scrollTop > 4); sawUp(); }, tabIndex: -1, inert: S.topk !== key }, children);
  const addrState = a => ({ ok: ['running', '已连通', 'good'], never: ['stopped', '还没连上过', ''], trying: ['dots', '正在试', ''], fail: ['failed', a.reason || '连接超时', 'bad'], other: ['unavailable', '不是同一台，已停止使用', 'bad'] })[a.state];
  function Addr({ a, using, children, sub }) {
    const [shape, text, tone] = addrState(a);
    return h('li', { class: 'addr' }, h('div', null, h('b', null, a.url), h('small', { class: tone }, shape === 'dots' ? h(Icon, { name: 'dots', size: 12 }) : shape === 'running' ? h(Icon, { name: 'check', size: 12 }) : h(Shape, { state: shape }), sub || (using ? '当前使用' : text))), children);
  }
  const Fresh = ({ x }) => h('span', { class: `fresh ${x.offline ? 'late' : ''}` }, x.offline && h(Icon, { name: 'broken', size: 14 }), x.offline ? `数据停在 ${Data.clock(x.stale)}` : x.loading ? '正在连接' : '刚刚更新');
  function Head({ x }) {
    const many = S.machines.length > 1, late = x.offline;
    return h('header', { class: `mh ${many ? 'many' : ''}` },
      h('div', { class: 'mh-top' }, h('button', { class: 'mh-name', disabled: !many, 'aria-haspopup': many ? 'menu' : undefined, onClick: e => openMenu('machines', e) }, h('span', null, x.name), many && h(Icon, { name: 'down' })),
        h(Fresh, { x })),
      h('div', null, h('button', { class: 'mh-route', 'aria-expanded': Boolean(S.open.addrs), onClick: () => commit({ open: { ...S.open, addrs: !S.open.addrs } }) }, late ? ({ key: '管理密钥无效', domain: '域名没登记', old: '版本太旧', lan: '没有局域网权限' }[x.trouble] || (x.away ? '当前网络到不了' : '所有地址都连不上')) : x.loading ? '正在试 3 个地址' : ROUTES[x.addrs[x.route].kind]),
        h(Fold, { open: Boolean(S.open.addrs) }, h('ul', { class: 'addrs' }, x.addrs.map((a, i) => h(Addr, { key: a.url, a, using: !late && i === x.route }))))));
  }
  /** 小号按钮：看上去 34 高，能点的范围是 48，和 clauderc 一样。所有零散的操作都用它，不用带下划线的字。 */
  const Pill = ({ main, children, ...rest }) => h('button', { ...rest, class: `pill ${main ? 'main' : ''}` }, h('span', null, children));
  const Note = ({ tone = '', children, row }) => h('div', { class: `note ${tone}` }, children, row && h('div', { class: 'row' }, row));
  const retry = () => { snack('正在重新连接'); later(1400, () => snack(m().away ? '还是到不了，请检查网络' : '还是连不上')); };
  const trouble = (x, at) => ({
    key: ['bad', '管理密钥不对或已吊销。请在网页新建一把。', [['更换管理密钥', e => startBind('scan', 'key', e)]]],
    domain: ['', '这把管理密钥不能通过 llm.example.com 使用。请在网页给它添加这个域名。', [['重试', retry]]],
    wrong: ['bad', `这个地址连到的不是绑定的 ${x.name}，已停止使用这个地址。`, S.sub ? [] : [at !== 'detail' && ['检查地址', () => commit({ open: { ...S.open, addrs: true } })], ['绑定另一台', e => startBind('home', 'new', e)]].filter(Boolean)],
    old: ['', `请升级 ${x.name} 上的 local-llm-monitor。手机需要更新的版本。`, []],
    lan: ['', `当前网络到不了 ${x.name}。请允许访问局域网。`, [['去设置', () => snack('会打开系统的权限设置')]]],
  })[x.trouble];
  /** 连不上时的说明。显卡和详情也用它，at 写明在哪一页：详情里没有地址可看，很久没检查只在看板提。 */
  function Lost({ x, at }) {
    const late = !at && Data.now() - x.checked > 45 * 60_000;
    const T = trouble(x, at);
    return h(Fragment, null,
      h(Fold, { open: Boolean(T), snapIn: true }, T && h(Note, { tone: T[0], row: T[2].length > 0 && T[2].map(([name, fn]) => h(Pill, { key: name, onClick: fn }, name)) }, T[1])),
      h(Fold, { open: Boolean(x.offline && !T), snapIn: true }, x.offline && !T && h(Note, { tone: x.away ? '' : 'bad', row: [h(Pill, { onClick: retry }, '重试'), !x.away && at !== 'detail' && h(Pill, { onClick: () => commit({ open: { ...S.open, addrs: true } }) }, '查看地址')] }, x.away ? `当前网络到不了 ${x.name}。请连接局域网或开启 Tailscale。` : `所有地址都连不上 ${x.name}。上次连接成功是 ${Data.clock(x.stale)}。`)),
      h(Fold, { open: Boolean(late), snapIn: true }, late && h(Note, { row: [h(Pill, { onClick: () => { x.checked = Data.now(); snack(x.offline ? '检查过了，还是连不上' : '检查过了，没有新问题'); } }, '立即检查'), h(Pill, { onClick: () => snack('会打开系统的电池设置') }, '查看系统设置')] }, `上次检查是 ${ago(x.checked)}前，提醒可能不及时。`)));
  }

  /* ---------- 看板 ---------- */
  /** 告警区：故障第一帧到位；不急的告警含外层留白和分隔线 260ms 让位；任意告警恢复 260ms 收起。 */
  class TodoBox extends Component {
    constructor(props) { super(props); this.runs = new Map(); this.drops = new Map(); this.wrapRun = null; this.wrapGhost = null; }
    getSnapshotBeforeUpdate(prev) {
      if (prev.scope !== this.props.scope || still() || S.calm || !this.wrap) return null;
      const items = new Map(), order = [];
      if (this.ul) for (const li of this.ul.querySelectorAll(':scope > li[data-aid]')) { order.push(li.dataset.aid); items.set(li.dataset.aid, { h: li.getBoundingClientRect().height, el: li }); }
      return { order, items, wrapH: this.wrap.getBoundingClientRect().height, ulGhost: this.ul && !this.props.entries.length ? shadow(this.ul) : null, wasEmpty: !prev.entries.length };
    }
    componentDidUpdate(prev, _, snap) {
      if (prev.scope !== this.props.scope) { this.end(); return; }
      if (!snap || !this.wrap) return;
      const nextEntries = this.props.entries, nextKeys = nextEntries.map(e => e.key), prevSet = new Set(snap.order), nextSet = new Set(nextKeys);
      if (!nextKeys.length && snap.ulGhost) { // 最后一条消失，连同外层留白和分隔线一起收
        this.end();
        const wrap = this.wrap, ghost = snap.ulGhost, h0 = snap.wrapH;
        ghost.style.pointerEvents = 'none'; wrap.append(ghost); wrap.style.overflow = 'hidden';
        const step = p => { wrap.style.height = `${h0 * (1 - p)}px`; ghost.style.opacity = clamp((1 - p - .25) / .75, 0, 1); };
        step(0); this.wrapGhost = ghost; this.wrapRun = tween(TURN, step, () => this.clearWrap()); return;
      }
      if (snap.wasEmpty && nextKeys.length && this.ul) {
        const startH = this.wrapGhost ? this.wrap.getBoundingClientRect().height : 0;
        this.clearWrap();
        if (nextEntries.every(e => e.tone === 'warn')) { // 首条不急告警把外层 14 留白和分隔线一起算进让位高度
          const ul = this.ul, mb = parseFloat(getComputedStyle(ul).marginBottom) || 0, fromMb = startH - ul.getBoundingClientRect().height;
          ul.style.position = 'relative'; ul.style.zIndex = 1; ul.style.background = 'var(--page)';
          const step = p => { ul.style.marginBottom = `${mix(fromMb, mb, p)}px`; };
          step(0); this.wrapRun = tween(TURN, step, () => { ul.style.cssText = ''; this.wrapRun = null; });
        }
        return;
      }
      if (!this.ul) return;
      const map = new Map();
      for (const li of this.ul.querySelectorAll(':scope > li[data-aid]')) map.set(li.dataset.aid, li);
      for (const e of nextEntries) {
        if (prevSet.has(e.key) || e.tone !== 'warn') continue;
        const li = map.get(e.key); if (!li) continue;
        const d = this.drops.get(e.key), startH = d ? d.el.getBoundingClientRect().height : 0; d?.stop();
        const tall = li.getBoundingClientRect().height;
        li.style.position = 'relative'; li.style.zIndex = 1; li.style.background = 'var(--page)';
        const step = p => { li.style.marginBottom = `${-(tall - startH) * (1 - p)}px`; };
        step(0);
        const run = tween(TURN, step, () => { li.style.cssText = ''; this.runs.delete(e.key); });
        this.runs.set(e.key, { cancel: () => { run.cancel(); li.style.cssText = ''; } });
      }
      for (let i = 0; i < snap.order.length; i++) {
        const k = snap.order[i]; if (nextSet.has(k)) continue;
        const info = snap.items.get(k); if (!info) continue;
        const ghost = shadow(info.el);
        ghost.removeAttribute('data-aid'); ghost.style.overflow = 'hidden'; ghost.style.pointerEvents = 'none';
        let ref = null;
        for (let j = i + 1; j < snap.order.length; j++) { const after = map.get(snap.order[j]); if (after) { ref = after; break; } }
        this.ul.insertBefore(ghost, ref);
        const step = p => { ghost.style.height = `${info.h * (1 - p)}px`; ghost.style.opacity = clamp((1 - p - .25) / .75, 0, 1); };
        step(0);
        const clean = () => { ghost.remove(); this.drops.delete(k); };
        const run = tween(TURN, step, clean);
        this.drops.set(k, { el: ghost, stop: () => { run.cancel(); clean(); } });
      }
    }
    clearWrap() { this.wrapRun?.cancel(); this.wrapRun = null; this.wrapGhost?.remove(); this.wrapGhost = null; if (this.wrap) this.wrap.style.cssText = ''; if (this.ul) this.ul.style.cssText = ''; }
    end() { this.clearWrap(); this.runs.forEach(r => r.cancel()); this.runs.clear(); this.drops.forEach(d => d.stop()); this.drops.clear(); }
    componentWillUnmount() { this.end(); }
    render({ entries }) { return h('div', { class: 'todo-wrap', ref: el => { this.wrap = el; } }, entries.length > 0 && h('ul', { class: 'todo', 'aria-label': '要处理的事', ref: el => { this.ul = el; } }, entries.map(e => e.node))); }
  }
  function Todo({ x }) {
    const list = alerts(), rest = S.machines.filter((_, i) => i !== S.cur), more = rest.reduce((n, y) => n + y.alerts.length, 0), other = rest.filter(y => y.alerts.length).length;
    const entries = list.map(a => {
      const tone = a.kind === 'queue' || a.kind === 'gpu' || a.kind === 'slow' ? 'warn' : 'bad';
      return { key: a.id, tone, node: h('li', { key: a.id, 'data-aid': a.id }, h('button', { class: tone, onClick: () => (a.kind === 'gpu' ? switchTab('gpu') : openDetail(a.inst)) }, h(Icon, { name: tone === 'bad' ? 'cross' : 'alert' }), h('span', null, h('b', null, a.title), h('small', null, a.text)), h(Icon, { name: 'right' }))) };
    });
    if (more > 0) entries.push({ key: 'more', tone: 'bad', node: h('li', { class: 'quiet', key: 'more', 'data-aid': 'more' }, h('button', { class: 'soft', onClick: e => openMenu('machines', e) }, h('span', null, `另外 ${other} 台推理机器有 ${more} 项异常`), h(Icon, { name: 'right' }))) });
    return h(TodoBox, { entries, scope: `${S.scene}:${S.cur}:${S.v0}` });
  }
  /** 已恢复的异常：划过门槛后同向滑出并淡完，同时 260ms 收高度；两条变一条、一条变没有不瞬切结构。 */
  class PastBox extends Component {
    constructor(props) { super(props); this.fly = null; this.run = null; this.ghost = null; this.drops = new Set(); }
    drop(e, id) {
      const row = e.currentTarget, x0 = e.clientX; let dx = 0;
      const move = ev => { dx = ev.clientX - x0; if (Math.abs(dx) > 6) { row.style.transform = `translateX(${dx}px)`; row.style.opacity = 1 - Math.min(.8, Math.abs(dx) / 260); } };
      const up = () => {
        removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up);
        if (Math.abs(dx) > 110) {
          this.fly = { id, dx, o: 1 - Math.min(.8, Math.abs(dx) / 260), h: row.getBoundingClientRect().height };
          commit({ gone: { ...S.gone, [id]: true } });
        } else if (dx) {
          const from = dx, o0 = +row.style.opacity || 1;
          tween(TURN, p => { row.style.transform = `translateX(${from * (1 - p)}px)`; row.style.opacity = mix(o0, 1, p); }, () => { row.style.transform = row.style.opacity = ''; });
        }
      };
      addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up);
    }
    getSnapshotBeforeUpdate(prev) {
      if (prev.scope !== this.props.scope || still() || S.calm || !this.box) { this.fly = null; return null; }
      const fly = this.fly; this.fly = null;
      if (!fly) return null;
      const fromH = this.box.getBoundingClientRect().height, prevList = prev.list, nextList = this.props.list;
      const idx = prevList.findIndex(r => r.id === fly.id);
      if (prevList.length > 2 && nextList.length > 1) {
        const li = this.box.querySelector(`li[data-rid="${fly.id}"]`);
        return { kind: 'row', fly, idx, html: li ? li.innerHTML : '' };
      }
      return { kind: nextList.length ? 'swap' : 'last', fly, fromH, ghost: shadow(this.inner) };
    }
    componentDidUpdate(prev, _, snap) {
      if (prev.scope !== this.props.scope) { this.end(); return; }
      if (!snap || !this.box) return;
      const W = phone.clientWidth, { id, dx, o } = snap.fly, dir = dx >= 0 ? 1 : -1;
      if (snap.kind === 'row') {
        const ul = this.box.querySelector('ul'); if (!ul) return;
        const drop = document.createElement('div');
        drop.className = 'past-drop'; drop.setAttribute('aria-hidden', 'true');
        const item = document.createElement('div');
        item.className = 'past-item'; item.innerHTML = snap.html;
        drop.append(item);
        ul.insertBefore(drop, ul.children[snap.idx] || null);
        const step = p => { drop.style.height = `${snap.fly.h * (1 - p)}px`; item.style.transform = `translateX(${mix(dx, dir * W, p)}px)`; item.style.opacity = o * (1 - clamp(p / .6, 0, 1)); };
        step(0);
        const clean = () => { drop.remove(); this.drops.delete(stop); };
        const run = tween(TURN, step, clean);
        const stop = () => { run.cancel(); clean(); };
        this.drops.add(stop);
        return;
      }
      this.clearMain();
      const box = this.box, inner = this.inner, toH = snap.kind === 'last' ? 0 : box.getBoundingClientRect().height;
      const ghost = snap.ghost; ghost.classList.add('swap-ghost');
      const flew = ghost.querySelector(`[data-rid="${id}"]`);
      const others = snap.kind === 'swap' ? [...ghost.querySelectorAll('.past-line, li')].filter(el => el !== flew) : [];
      box.append(ghost);
      box.style.overflow = 'hidden';
      this.ghost = ghost;
      const step = t => {
        const q = ease.flow(t);
        box.style.height = `${mix(snap.fromH, toH, q)}px`;
        if (flew) { flew.style.transform = `translateX(${mix(dx, dir * W, q)}px)`; flew.style.opacity = o * (1 - clamp(t / .6, 0, 1)); }
        if (snap.kind === 'swap') {
          const fo = 1 - clamp(t / .4, 0, 1);
          others.forEach(el => { el.style.opacity = fo; });
          inner.style.opacity = clamp((t - .4) / .6, 0, 1);
        }
      };
      step(0);
      this.run = tween(TURN, step, () => this.clearMain(), ease.linear);
    }
    clearMain() { this.run?.cancel(); this.run = null; this.ghost?.remove(); this.ghost = null; if (this.box) this.box.style.cssText = ''; if (this.inner) this.inner.style.opacity = ''; }
    end() { this.clearMain(); this.drops.forEach(fn => fn()); this.drops.clear(); }
    componentWillUnmount() { this.end(); }
    render({ list }) {
      const many = list.length > 1;
      return h('div', { class: 'past-wrap', ref: el => { this.box = el; } }, h('div', { ref: el => { this.inner = el; } },
        !list.length ? null
          : !many ? h('div', { class: 'past' }, h('div', { class: 'past-line', 'data-rid': list[0].id, onPointerDown: e => this.drop(e, list[0].id) }, h(Icon, { name: 'check' }), h('span', null, `${list[0].inst} ${list[0].from} ${list[0].what}，${list[0].to} 已恢复`)))
            : h('div', { class: 'past' }, h('button', { class: 'past-line', 'aria-expanded': Boolean(S.open.past), onClick: () => commit({ open: { ...S.open, past: !S.open.past } }) }, h(Icon, { name: 'check' }), h('span', null, `24 小时内有 ${list.length} 次异常，都已恢复`), h('span', { class: 'turn', style: { flex: 'none' } }, h(Icon, { name: 'down' }))),
                h(Fold, { open: Boolean(S.open.past) }, h('ul', null, list.map(r => h('li', { key: r.id, 'data-rid': r.id, onPointerDown: e => this.drop(e, r.id) }, `${r.inst} ${r.what}`, h('small', null, `${r.from} 开始，${r.to} 恢复`))))))));
    }
  }
  const Past = ({ x }) => h(PastBox, { list: x.recent.filter(r => !S.gone[r.id]), scope: `${S.scene}:${S.cur}:${S.v0}` });
  const total = (x, key) => x.insts.reduce((n, i) => n + (i.state === 'running' ? i[key] || 0 : 0), 0);
  function Figures({ x }) {
    const queue = total(x, 'queue'), bad = x.insts.some(i => i.queueAlert);
    return h('div', { class: 'figs' }, h('div', null, h('span', { class: 'label' }, '总生成吞吐'), h('span', { class: 'num big' }, tok(total(x, 'gen')), h('small', null, 'tok/s'))),
      h('div', null, h('span', { class: 'label' }, '处理中'), h('span', { class: 'num' }, total(x, 'proc'))),
      h('div', { class: queue ? `hot ${bad ? 'warn' : ''}` : '' }, h('span', { class: 'label' }, '排队'), h('span', { class: 'num' }, queue)));
  }
  function Flow({ x }) {
    const shown = x.insts.filter(i => i.series.some(v => v !== null)), sum = shown.length > 8;
    const add = key => shown[0]?.[key]?.map((_, k) => shown.reduce((n, i) => n + (i[key]?.[k] || 0), 0));
    const lanes = sum ? [{ color: 'var(--ink)', series: add('series'), past: add('past') }] : shown;
    // 收起时继续画最后一份：复制最后一组非空序列，防止原地清空冲掉画面
    const keep = useRef(null), scope = `${S.scene}:${S.cur}:${S.v0}`;
    if (shown.length) keep.current = { scope, sum, count: shown.length, lanes: lanes.map(l => ({ color: l.color, series: [...l.series], past: l.past ? [...l.past] : undefined })), shift: S.shift };
    const cur = keep.current?.scope === scope ? keep.current : null;
    return h(Fold, { key: scope, open: shown.length > 0, cls: 'flow-fold' },
      cur && h('div', { style: { position: 'relative' } }, cur.sum && h('span', { class: 'sum small', style: { position: 'absolute', zIndex: 1, top: '10px' } }, `${cur.count} 个实例合计`), h(Stream, { lanes: cur.lanes, height: S.tall, version: scope, shift: cur.shift, theme: S.dark, label: '最近 15 分钟的生成吞吐' })));
  }
  function Glance({ x }) {
    if (!x.gpus.length) return h('p', { class: 'glance soft' }, '没有读到显卡');
    const top = x.gpus.reduce((a, b) => ((b.temp ?? -1) > (a.temp ?? -1) ? b : a)), hot = top.temp >= S.prefs.temp;
    return h('button', { class: 'glance', onClick: () => switchTab('gpu') }, h('span', { class: hot ? 'warn' : '' }, hot && [h(Icon, { name: 'alert', size: 14 }), ' '], x.gpus.length > 1 ? `最热的是显卡 ${top.index}，` : `显卡 ${top.index}　`, h('b', null, top.temp === null ? '温度不可用' : `${Math.round(top.temp)}°C`)), h('span', null, '剩 ', h('b', null, gib(top.total - usedOf(top)))), h(Icon, { name: 'right' }));
  }
  const askText = (x, a) => { if (x.proc === null && a.what !== 'abort') return `暂时读不到请求数。${OPS[a.what]}会中断正在处理和排队的请求。`; const n = x.proc + x.queue, cut = n ? ` 会中断 ${n} 个请求` : '现在没有请求在处理'; return a.what === 'abort' ? '停止加载后，这次启动会中止。' : a.what === 'stop' ? `停止 ${x.name}${n ? '' : '，'}${cut}。停止后不再接收新请求。` : `重启 ${x.name}${n ? '' : '，'}${cut}。模型重新加载期间不能使用。`; };
  function Row({ x }) {
    const a = S.ask?.id === x.id && !S.detail ? S.ask : null, act = S.doing[x.id], why = S.why[x.id], on = x.state === 'running', can = (on || x.state === 'starting') && m().key !== 'read';
    const read = act ? h('div', { class: 'inst-read' }, DOING[act]) : why ? h('div', { class: 'inst-read warn' }, why) : on ? h('div', { class: 'inst-read' }, idle(x) ? h('span', null, '空闲') : h('span', null, h('b', null, tok(x.gen)), ' tok/s'), h('span', { class: x.queue ? `hot ${x.queueAlert ? 'warn' : ''}` : '' }, x.queueAlert && h(Icon, { name: 'alert', size: 13 }), `排队 ${x.queue ?? '不可用'}`), h('span', null, `显存 ${gib(x.vram)}`))
      : x.state === 'starting' ? h('div', { class: 'inst-read' }, `已用 ${secs(x.startAt)}，可以离开`) : h('div', { class: `inst-read ${x.state === 'failed' ? 'bad' : ''}` }, x.state === 'failed' ? x.short : x.reason || `停了 ${ago(x.since)}`);
    return h('li', { key: x.id, 'data-inst': x.id, class: `inst ${can ? '' : 'still'} ${m().key === 'read' ? 'ro' : ''} ${on ? '' : 'off'} ${x.state === 'starting' ? 'one' : ''} ${a ? 'asking' : ''}`, style: { '--c': x.color } }, h('i'),
      h('button', { class: 'inst-open', 'aria-label': `${x.name}，${NAMES[x.state]}，查看详情`, onClick: () => openDetail(x.id), disabled: Boolean(a) }),
      h('div', { class: 'inst-body' }, h('div', { class: 'inst-top' }, h('b', null, x.name), h(State, { x })),
        h(Swap, { k: a ? 'ask' : 'read' }, a ? h('div', { class: 'inst-ask' }, h('p', null, askText(x, a)), h('div', { class: 'row' }, h('button', { class: 'btn sm', onClick: () => commit({ ask: null }) }, '取消'), h('button', { class: 'btn main sm', onClick: () => run(x.id, a.what) }, `确认${OPS[a.what]}`))) : read)),
      can && h('div', { class: 'inst-ops' }, on && h('button', { class: 'icon', 'aria-label': `重启 ${x.name}`, disabled: Boolean(act || x.blocked), onClick: () => ask(x.id, 'restart') }, h(Icon, { name: 'restart', size: 18 })), h('button', { class: 'icon', 'aria-label': `${on ? '停止' : '停止加载'} ${x.name}`, disabled: Boolean(act), onClick: () => ask(x.id, on ? 'stop' : 'abort') }, h(Icon, { name: 'stop', size: 18 }))));
  }
  function Dash({ x }) {
    if (x.loading) return layer('dash', '', h(Head, { x }), h('p', { class: 'empty', role: 'status' }, `正在连接 ${x.name}`));
    const find = x.insts.length > 8, list = x.insts.filter(i => (!S.q || i.name.toLowerCase().includes(S.q.toLowerCase())) && (!S.only || ['failed', 'disconnected', 'unavailable'].includes(i.state) || i.queueAlert));
    return layer('dash', x.offline ? 'late' : '', h(Head, { x }), h(Lost, { key: `${x.id}:${S.v0}`, x }), h(Todo, { x }), h(Past, { x }), h(Figures, { x }), h(Flow, { x }), h(Glance, { x }),
      find && h('div', { class: 'search' }, h('label', null, h(Icon, { name: 'find' }), h('input', { placeholder: '查找实例', value: S.q, 'aria-label': '查找实例', onInput: e => commit({ q: e.currentTarget.value }) })), h('button', { class: `btn sm ${S.only ? 'main' : ''}`, 'aria-pressed': S.only, onClick: () => commit({ only: !S.only }) }, '只看异常')),
      x.insts.length ? h('ul', { class: 'insts' }, list.map(i => h(Row, { x: i, key: i.id }))) : h('p', { class: 'empty' }, '还没有生产实例，请在网页开启生产。'), find && !list.length && h('p', { class: 'empty' }, '没有符合的实例'));
  }

  /* ---------- 显卡 ---------- */
  const Num = ({ label, v, unit, why }) => h('div', null, h('span', { class: 'label' }, label), v === null || v === undefined ? h('span', { class: 'num', style: { fontSize: 'calc(17 * var(--u))' } }, '不可用') : h('span', { class: 'num' }, v, h('small', null, ` ${unit}`)), why && h('span', { class: 'why' }, why));
  function Card({ g, x, one }) {
    const used = usedOf(g), hot = g.temp >= S.prefs.temp, open = one || S.open[g.id], name = id => x.insts.find(i => i.id === id);
    const body = h('div', { class: 'card-body' },
      h('div', { 'data-block': '', class: 'pair', style: one ? null : { marginTop: 0 } }, h(Num, { label: '功耗', v: Math.round(g.power), unit: 'W' }), h(Num, { label: '利用率', v: Math.round(g.util * 100), unit: '%' })),
      h('div', { 'data-block': '', class: 'vram' }, h('div', { class: 'vram-head' }, h('b', null, '显存'), h('span', null, `${gib(used)} / ${g.total} GiB`)),
        h('div', { class: 'track' }, g.legacy ? h('span', { class: 'used', style: { flexGrow: used } }) : [g.parts.map(p => h('span', { key: p.id, style: { flexGrow: p.gib, background: name(p.id)?.color } })), h('span', { key: 'o', class: 'other', style: { flexGrow: g.other } })], h('span', { class: 'free', style: { flexGrow: Math.max(.001, g.total - used) } })),
        g.legacy ? h('p', { class: 'small soft' }, '每个实例在这张卡上占多少，现在读不到。')
          : h(Rows, { cls: 'vram-parts', scope: `${S.scene}:${S.cur}:${S.v0}:${g.id}`, attr: 'inst', tail: ':scope > .part-other', ids: g.parts.map(p => p.id), calm: S.calm },
              g.parts.map(p => h('button', { class: 'part', key: p.id, 'data-inst': p.id, onClick: () => openDetail(p.id) }, h('i', { style: { '--c': name(p.id)?.color } }), h('span', null, name(p.id)?.name || p.id), h('span', { class: 'part-num' }, gib(p.gib)), h(Icon, { name: 'right', cls: 'soft' }))),
              h('div', { class: 'part part-other', key: 'o' }, h('i'), h('span', null, '其他程序'), h('span', { class: 'part-num' }, g.other ? gib(g.other) : '不可用')),
              h('div', { class: 'part', key: 'f' }, h('i', { style: { height: '1.5px', background: 'var(--ink)' } }), h('span', null, '剩余'), h('span', { class: 'part-num' }, gib(g.total - used))))),
      g.legacy ? h('div', { class: 'plot' }, h('div', { class: 'plot-head' }, h('span', null, '最近 15 分钟'), h('span', null, '不可用')))
        : [h('div', { 'data-block': '', class: 'plot', key: 'u' }, h('div', { class: 'plot-head' }, h('span', null, '利用率'), h('span', null, '100%')), h(Line, { values: g.utils, low: 0, high: 100 })), h('div', { 'data-block': '', class: 'plot', key: 't' }, h('div', { class: 'plot-head' }, h('span', null, '温度'), h('span', null, '100°C')), h(Line, { values: g.temps, low: 30, high: 100, limit: S.prefs.temp }), h('div', { class: 'axis' }, h('span', null, Data.clock(Data.now() - 900_000)), h('span', null, '现在')))]);
    if (one) return h('section', { class: 'card' }, h('div', { class: 'card-main', 'data-block': '' }, h('h2', null, `显卡 ${g.index}`, h('span', null, g.name)), h('div', { class: 'temp' }, h('span', null, g.temp === null ? '不可用' : Math.round(g.temp), h('i', null, ' °C')), hot && h('small', null, h(Icon, { name: 'alert', size: 13 }), `超过 ${S.prefs.temp}°C`))), body);
    return h('section', { class: 'card' }, h('button', { class: 'card-head', 'aria-expanded': Boolean(open), onClick: () => commit({ open: { ...S.open, [g.id]: !open } }) }, h('span', null, h('b', null, `显卡 ${g.index}　`, h('span', { class: 'soft', style: { fontWeight: 450 } }, g.name)), h('small', null, h('span', { class: hot ? 'warn' : '' }, hot && h(Icon, { name: 'alert', size: 12 }), g.temp === null ? '温度不可用' : `${Math.round(g.temp)}°C${hot ? `，超过 ${S.prefs.temp}°C` : ''}`), h('span', null, `${Math.round(g.power)} W`), h('span', null, pct(g.util)), h('span', null, `${Math.round(used)} / ${g.total} GiB`))), h('span', { class: 'turn', style: { flex: 'none' } }, h(Icon, { name: 'down' }))), h(Fold, { open: Boolean(open) }, body));
  }
  const Gpus = ({ x }) => layer('gpu', x.offline ? 'late' : '', h(Head, { x }), h(Lost, { key: `${x.id}:${S.v0}`, x, at: 'gpu' }), x.loading ? h('p', { class: 'empty' }, `正在连接 ${x.name}`) : x.gpus.length ? x.gpus.map(g => h(Card, { key: g.id, g, x, one: x.gpus.length === 1 })) : h('p', { class: 'empty' }, '没有读到显卡'));

  /** 日志展开和收起：高度 260ms 走，中途和两端都贴着最后一行。 */
  function LogBox({ lines, open }) {
    const pre = useRef(null), run = useRef(null), shortH = useRef(0), openRef = useRef(open);
    const [full, setFull] = useState(open);
    openRef.current = open;
    const showFull = open || full;
    useLayoutEffect(() => {
      const el = pre.current; if (!el) return;
      if (!showFull) { shortH.current = el.offsetHeight; return; }
      if (open && !full) setFull(true);
      const paint = p => {
        if (!pre.current) return;
        const box = pre.current;
        box.style.height = p >= 1 && openRef.current ? '' : `${mix(shortH.current || 120, 260, p)}px`;
        box.style.overflow = p >= 1 && openRef.current ? '' : 'hidden';
        box.scrollTop = box.scrollHeight;
      };
      run.current ??= value(open ? 0 : 1, paint);
      paint(run.current.now);
      if (run.current.goal !== (open ? 1 : 0)) {
        run.current.go(open ? 1 : 0, TURN, () => {
          if (!pre.current) return;
          pre.current.style.height = pre.current.style.overflow = '';
          if (openRef.current) pre.current.scrollTop = pre.current.scrollHeight;
          else setFull(false);
        });
      }
    }, [open, showFull]);
    useEffect(() => () => run.current?.stop(), []);
    return h('pre', { class: `log ${open ? 'long' : ''}`, ref: pre }, (showFull ? lines : lines.slice(-5)).join('\n'));
  }

  /* ---------- 实例详情 ---------- */
  function Detail() {
    const x = it(S.shown);
    const keepHist = useRef(null);
    if (!x) return layer('detail', '');
    const on = x.state === 'running', bad = x.state === 'failed', why = S.why[x.id], hist = x.series.some(v => v !== null), log = S.open.log;
    const scope = `${S.scene}:${S.cur}:${S.v0}:${x.id}`;
    if (hist) keepHist.current = { scope, series: [...x.series], color: x.color, live: on, ver: S.v0 + S.shift, ttft: x.ttft, kv: x.kv, noQueue: x.noQueue, kvNote: x.kvNote };
    const hData = keepHist.current?.scope === scope ? keepHist.current : null;
    return layer('detail', m().offline ? 'late' : '', h('div', { class: 'bar-top' }, h('button', { class: 'icon', 'aria-label': '返回看板', onClick: () => back() }, h(Icon, { name: 'left', size: 20 })), m().offline && h(Fresh, { x: m() })), h(Lost, { key: scope, x: m(), at: 'detail' }),
      h('div', { class: 'd-head' }, h('h1', null, x.name), h('div', null, h(State, { x }), on && h('span', { class: 'small soft' }, `　${ago(x.since)}`), x.state === 'starting' && h('span', { class: 'small soft' }, `　已用 ${secs(x.startAt)}，可以离开`))),
      why && h('p', { class: 'warn', style: { marginTop: '10px' }, role: 'status' }, why),
      h(Fold, { key: `fail-${scope}`, open: bad, snapIn: true, cls: 'fail-fold' }, bad && h(Fragment, null, h('div', { class: 'fail', role: 'alert' }, x.reason), h(LogBox, { lines: x.log, open: Boolean(log) }), h(Pill, { 'aria-expanded': Boolean(log), onClick: () => commit({ open: { ...S.open, log: !log } }) }, log ? '只看最后 5 行' : '查看最近 200 行'))),
      x.blocked && h(Note, null, `${x.state === 'running' ? '现在能继续用，停下后不能再启动' : '暂时不能启动'}。${x.blocked}。请在网页处理后重试。`),
      h(Fold, { key: `hist-${scope}`, open: hist, cls: 'hist-fold' }, hData && h(Fragment, null,
        h(Ribbon, { series: hData.series, color: hData.color, live: hData.live, version: hData.ver }),
        h('p', { class: 'd-cap' }, '最近 15 分钟的生成吞吐'),
        h('div', { class: 'pair' }, h(Num, { label: '首 token 延迟', v: hData.live ? ms(hData.ttft).split(' ')[0] : null, unit: ms(hData.ttft).split(' ')[1], why: hData.noQueue ? '不含排队时间' : '含排队时间' }), h(Num, { label: 'KV 缓存占用', v: hData.live ? Math.round(hData.kv * 100) : null, unit: '%', why: hData.kvNote })))),
      h('dl', { class: 'facts' }, h('h2', null, '基本信息'), [['框架版本', x.fw], ['模型', x.model], ['直连地址', x.addr], ['模型标识', x.ids.join('、')], ['修订', `#${x.rev}`], ['重启次数', `${x.restarts} 次`]].map(([k, v]) => h('div', { key: k }, h('dt', null, k), h('dd', null, v)))));
  }

  /* ---------- 设置：首屏只有摘要，要改的东西在下一层 ---------- */
  const KINDS = [['failed', '启动失败'], ['crash', '反复崩溃'], ['exited', '意外退出'], ['queue', '排队'], ['slow', '首 token 延迟变慢'], ['hot', '显卡过热'], ['lost', '连不上推理机器']];
  /** 正在看的那一台。编辑、排序、删除都认这一台，不会写到看板当前那台上。 */
  const box = () => S.machines.find(y => y.id === S.subShown?.id);
  const late = y => Data.now() - y.checked > 45 * 60_000;
  /** 这一台有什么问题，最要紧的在前。单个地址不通、别的还能用，不算。 */
  const woes = y => [y.trouble === 'wrong' && '地址连错机器', y.trouble === 'key' && '管理密钥失效', y.trouble === 'old' && '版本太旧', y.offline && !['key', 'old'].includes(y.trouble) && '连不上'].filter(Boolean);
  const nextTheme = now => { const same = sys.matches ? 'dark' : 'light', other = sys.matches ? 'light' : 'dark'; return now === 'auto' ? other : now === other ? same : 'auto'; };
  const LOOKS = { auto: '跟随系统', light: '浅色', dark: '深色' };
  /** 和网页顶栏同一个图标、同一种轮换。手机没有悬停提示，所以旁边写出现在是哪种。 */
  function Look() {
    return h('button', { class: 'look', 'data-look': S.theme, 'aria-label': `外观：${LOOKS[S.theme]}，点一下换成${LOOKS[nextTheme(S.theme)]}`, onClick: e => setTheme(nextTheme(S.theme), e) }, h('span', null, LOOKS[S.theme]),
      h('svg', { class: 'theme-ico', width: 20, height: 20, viewBox: '0 0 20 20', 'aria-hidden': 'true' }, h('mask', { id: 'look-mask', maskUnits: 'userSpaceOnUse', x: 0, y: 0, width: 20, height: 20 }, h('rect', { width: 20, height: 20, fill: '#fff' }), h('circle', { class: 'bite', cx: 10, cy: 10, r: 6.4, fill: '#000' }), h('path', { class: 'half', d: 'M10 4.6A5.4 5.4 0 0 0 10 15.4Z', fill: '#000' })),
        h('g', { mask: 'url(#look-mask)' }, h('circle', { class: 'core', cx: 10, cy: 10, r: 7, fill: 'currentColor' })), h('g', { class: 'rays', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round' }, Array.from({ length: 8 }, (_, i) => h('path', { key: i, d: 'M10 1.9V3.6', transform: `rotate(${i * 45} 10 10)` })))));
  }
  const Go = ({ id, name, tag, right, tone = '', onClick }) => h('button', { class: 'li go', 'data-row': id, onClick }, h('span', null, h('b', null, name), tag && h('small', null, tag)), right && h('span', { class: `right ${tone}` }, tone && h(Icon, { name: 'alert', size: 14 }), right), h(Icon, { name: 'right' }));
  function Settings() {
    const off = KINDS.filter(([k]) => !S.prefs[k]).length, slow = S.machines.filter(late).length;
    const notes = S.noPerm ? ['通知权限没开', 'warn'] : slow ? [S.machines.length > 1 ? `${slow} 台超过 45 分钟没检查` : '超过 45 分钟没检查', 'warn'] : [off === KINDS.length ? '全部关闭' : off ? `关了 ${off} 种` : ''];
    return layer('set', '', h('div', { class: 'page-top' }, h('h1', null, '设置'), h(Look)),
      h('section', { class: 'section', 'data-step': 1 }, h('div', { class: 'sec-head' }, h('h2', { class: 'cap' }, '推理机器'), h(Pill, { onClick: e => startBind('home', 'new', e) }, '绑定另一台')),
        h('div', { class: 'list' }, S.machines.map((y, i) => { const bad = woes(y); return h(Go, { key: y.id, id: y.id, name: y.name, tag: S.machines.length > 1 && i === S.cur && '看板正在看', right: bad.length ? bad[0] + (bad[1] ? `，另有 ${bad.length - 1} 项` : '') : `${y.addrs.length} 个地址`, tone: bad.length ? 'bad' : '', onClick: e => openSub('box', e, y.id) }); }))),
      h('section', { class: 'section', 'data-step': 2 }, h('h2', { class: 'cap' }, '通用'), h('div', { class: 'list' }, h(Go, { id: 'notes', name: '通知', right: notes[0], tone: notes[1], onClick: e => openSub('notes', e) }))),
      h('section', { class: 'section', 'data-step': 3 }, h('h2', { class: 'cap' }, '关于'), h('div', { class: 'list' }, h('div', { class: 'li about' }, h('b', null, 'local-llm-monitor'), h('span', { class: 'right' }, S.ver)), h(Update))));
  }

  /* ---------- 要打字的东西：在原位改，框下面保存。点一下的东西马上生效，能撤销 ---------- */
  // 地址对象用 WeakMap 记稳定键，不污染对象字段，保存改 URL 时 Swap 和换序动画不断链
  const addrKeys = new WeakMap(); let addrSeq = 0;
  const addrKey = a => { let k = addrKeys.get(a); if (!k) addrKeys.set(a, k = ++addrSeq); return k; };
  const setAddrs = list => { const x = box(), using = x.addrs[x.route]?.url; x.addrs = list; x.route = Math.max(0, list.findIndex(a => a.url === using)); };
  const beginEdit = edit => { if (S.edit && dirty()) { snack('先保存或取消正在改的这一项'); return; } commit({ edit: { ...edit, was: edit.text, err: '' } }); const el = $('.editing input'); el?.focus({ preventScroll: true }); el?.setSelectionRange?.(el.value.length, el.value.length); };
  function dirty() { return Boolean(S.edit) && S.edit.text !== S.edit.was; }
  function saveEdit(e) {
    e?.preventDefault();
    const { what, i, text } = S.edit, url = text.trim().replace(/\/$/, ''), list = box()?.addrs;
    if (!dirty() && what !== 'new') { commit({ edit: null }); return; }
    if (what === 'temp') { const n = Math.round(+text); if (!(n >= 50 && n <= 110)) { commit({ edit: { ...S.edit, err: '填 50 到 110 之间的数' } }); return; } undoable(`提醒温度改成 ${n}°C`, () => { S.prefs = { ...S.prefs, temp: n }; S.edit = null; }); return; }
    if (!/^https?:\/\/[^/\s.:]+[^/\s]*$/.test(url)) { commit({ edit: { ...S.edit, err: '要写成 http://地址:端口 或 https://域名' } }); return; }
    if (list.some((a, k) => a.url === url && !(what === 'addr' && k === i))) { commit({ edit: { ...S.edit, err: '已经有这个地址了' } }); return; }
    const one = { url, kind: url.startsWith('https') ? 'domain' : /\/\/100\./.test(url) ? 'ts' : 'lan', state: 'trying' };
    if (what === 'addr') addrKeys.set(one, addrKey(list[i]));
    undoable(what === 'new' ? '已添加地址' : '已改地址', () => { setAddrs(what === 'new' ? [...list, one] : list.map((a, k) => (k === i ? one : a))); S.edit = null; });
    later(1400, () => { if (one.state === 'trying') { one.state = 'never'; paint(); } });
  }
  function EditBox({ label, mode }) {
    const kept = useRef(S.edit);
    if (S.edit) kept.current = S.edit;
    const ed = S.edit || kept.current || { text: '', err: '' };
    return h('form', { class: 'editing', onSubmit: saveEdit }, h('input', { class: 'text', value: ed.text, 'aria-label': label, 'aria-invalid': Boolean(ed.err), inputMode: mode, enterKeyHint: 'done', autoCapitalize: 'off', spellcheck: false, onInput: e => commit({ edit: { ...S.edit, text: e.currentTarget.value, err: '' } }) }), ed.err && h('span', { class: 'err', role: 'alert' }, h(Icon, { name: 'cross', size: 12 }), ed.err), h('div', { class: 'row' }, h(Pill, { type: 'button', onClick: () => commit({ edit: null }) }, '取消'), h(Pill, { main: true }, '保存')));
  }
  const BackBar = () => h('div', { class: 'bar-top' }, h('button', { class: 'icon', 'aria-label': '返回设置', onClick: () => back() }, h(Icon, { name: 'left', size: 20 })));

  function BoxPage() {
    const x = box(), t = x && trouble(x), ed = S.edit;
    if (!x) return layer('sub', 'sub');
    return layer('sub', 'sub', h(BackBar), h('h1', null, x.name), h('p', { class: 'small soft', style: { marginTop: '4px' } }, `${{ read: '只读', full: '完全' }[x.key] || '看和启停'} · ${x.version}`, late(x) && h('span', { class: 'warn' }, `，${ago(x.checked)}没检查`)),
      h(Fold, { key: `${x.id}:${S.v0}`, open: Boolean(t || x.offline), snapIn: true, cls: 'sub-lost' }, t ? h(Note, { tone: t[0] }, t[1]) : x.offline && h(Note, { tone: 'bad' }, `所有地址都连不上 ${x.name}。上次连接成功是 ${Data.clock(x.stale)}。`)),
      h('section', { class: 'section' }, h('h2', { class: 'cap' }, '地址'),
        h(Rows, { tag: 'ul', cls: 'addrs', scope: x.id, attr: 'ak', tail: ':scope > .addr-new', dropCls: 'addr-drop', ids: x.addrs.map(a => String(addrKey(a))), flip: true, calm: S.calm }, x.addrs.map((a, i) => {
          const [shape, text, tone] = addrState(a), using = !x.offline && i === x.route, editing = ed?.what === 'addr' && ed.i === i, k = addrKey(a);
          return h('li', { key: k, 'data-ak': k }, h(Swap, { k: editing ? 'edit' : 'view' }, editing ? h(EditBox, { label: '地址' })
            : h('div', { class: 'addr' }, h('button', { class: 'addr-open', 'aria-label': `编辑 ${a.url}`, onClick: () => beginEdit({ what: 'addr', i, text: a.url }) }, h('b', null, a.url), h('small', { class: tone }, shape === 'dots' ? h(Icon, { name: 'dots', size: 12 }) : shape === 'running' ? h(Icon, { name: 'check', size: 12 }) : h(Shape, { state: shape }), using ? '当前使用' : text)), x.addrs.length > 1 && h('button', { class: 'icon', 'aria-label': `${a.url} 的更多操作`, onClick: e => openMenu('addr', e, i) }, h(Icon, { name: 'more' })))));
        }), h(Fold, { key: 'new', open: ed?.what === 'new', cls: 'addr-new', tag: 'li' }, h(EditBox, { label: '新地址' }))),
        h(Fold, { open: ed?.what !== 'new' && x.addrs.length < 5, cls: 'add-fold' }, h(Pill, { onClick: () => beginEdit({ what: 'new', text: 'https://' }) }, '添加地址'))),
      h('section', { class: 'section' }, h('div', { class: 'list' }, h('button', { class: 'li go', onClick: e => startBind('scan', 'key', e) }, h('span', null, '更换管理密钥'), h(Icon, { name: 'right' })), h('button', { class: 'li go bad', onClick: () => commit({ ask: { id: 'unbind' } }) }, h('span', null, '解除绑定')))));
  }
  function NotesPage() {
    const toggle = (k, name) => undoable(`${name}：${S.prefs[k] ? '不再通知' : '会通知'}`, () => { S.prefs = { ...S.prefs, [k]: !S.prefs[k] }; if (k === 'hot') S.edit = null; });
    return layer('sub', 'sub', h(BackBar), h('h1', null, '通知'), h('p', { class: 'small soft', style: { marginTop: '4px' } }, '所有推理机器共用'),
      S.noPerm && h(Note, { row: h(Pill, { onClick: () => { commit({ noPerm: false }); snack('会打开系统的通知设置'); } }, '去设置') }, '系统没有允许这个软件发通知，下面的开关暂时不起作用。'),
      h('div', { class: 'list', style: { marginTop: '20px' } }, KINDS.map(([k, name]) => h(Fragment, { key: k }, h('button', { class: 'li', role: 'switch', 'aria-checked': S.prefs[k], onClick: () => toggle(k, name) }, h('span', null, name), h('span', { class: 'switch' })),
        k === 'hot' && h(Swap, { k: S.edit?.what === 'temp' ? 'edit' : 'view' }, S.edit?.what === 'temp' ? h('div', { class: 'li temp-edit' }, h(EditBox, { label: '提醒温度，°C', mode: 'numeric' })) : h('button', { class: 'li sub-li', disabled: !S.prefs.hot, onClick: () => beginEdit({ what: 'temp', text: String(S.prefs.temp) }) }, h('span', null, '提醒温度', h(Fold, { open: !S.prefs.hot, cls: 'hot-hint' }, h('small', null, '打开「显卡过热」后才能改'))), h('span', { class: 'right' }, `${S.prefs.temp}°C`)))))));
  }

  /* ---------- 更新手机软件：都在版本那一行里走完 ---------- */
  const setUp = patch => commit({ up: { ...S.up, ...patch } });
  let upRun = 0;
  const upLater = (ms, fn) => { const mine = upRun; later(ms, () => { if (mine === upRun) fn(); }); };
  const goUp = patch => { upRun++; setUp(patch); };
  function checkUp() {
    const keep = !['idle', 'latest', 'checking'].includes(S.up.st) ? { st: S.up.st, why: S.up.why } : S.up.keep || null;
    goUp({ st: 'checking', keep });
    upLater(900, () => { if (S.net === 'off') goUp({ st: 'error', why: 'offline', keep: null }); else if (S.ver === NEW.v) { goUp({ st: 'latest', keep: null }); upLater(3500, () => goUp({ st: 'idle', keep: null })); } else goUp({ st: 'new', keep: null }); });
  }
  /** 点一次「更新」就一路走到装好。只有第一次要去系统里允许安装。 */
  function startUp() {
    S.up = { ...S.up, auto: true, cellOk: S.net === 'cell' };
    if (S.canInstall) download(); else goUp({ st: 'allow' });
  }
  function download() { if (S.net === 'off') { goUp({ st: 'error', why: 'offline' }); return; } goUp({ st: 'load', got: S.up.got || 0 }); tickLoad(); }
  function tickLoad() {
    upLater(120, () => {
      if (S.net === 'off') { goUp({ st: 'error', why: 'cut', auto: false }); return; }
      if (S.net === 'cell' && !S.up.cellOk) { goUp({ st: 'paused' }); return; }
      const got = Math.min(NEW.size, S.up.got + .24 * (1 + .75 * Math.sin(Data.now() / 620)));
      if (got < NEW.size) { setUp({ got }); tickLoad(); return; }
      goUp({ st: 'verify', got: 0 });
      upLater(700, () => { if (S.up.auto && !busyOps()) install(); else ready(); });
    });
  }
  const busyOps = () => Object.values(S.doing).some(Boolean);
  function ready() { goUp({ st: 'ready', auto: false }); tellReady(); }
  /** 正在确认、在等启停结果、或者提示条里还有撤销时，先不说，免得误点把软件关掉。 */
  function tellReady() { if (atHome()) return; if (S.ask || busyOps() || undos.length) { upLater(500, tellReady); return; } snack(`${NEW.v} 已下载`, ['安装', install]); }
  function install() { if (busyOps() || dirty()) { goUp({ st: 'ready' }); snack(dirty() ? '先保存或取消正在改的这一项' : '等启停有了结果再安装'); return; } if (S.askSystem) { commit({ shade: 'confirm' }); return; } installing(); }
  function installing() { goUp({ st: 'installing' }); upLater(900, () => commit({ shade: 'closed' })); }
  function reopen() { settle(); sink(0); undos = []; S.askSystem = false; commit({ shade: null, ver: NEW.v, up: { st: 'idle' }, sub: null, subShown: null, edit: null, detail: null, shown: null, under: null, tab: 'dash', topk: 'dash' }); snack(`已更新到 ${NEW.v}`); }
  /** 照 clauderc 的「检查更新」：整行点了就查，有话要说时在这一行下面展开，左边是版本，右边是下一步。 */
  function Update() {
    const u = S.up, lock = u.st === 'checking', view = lock && u.keep ? u.keep : u;
    const act = (name, onClick, main) => h(Pill, { key: name, main, disabled: lock, onClick }, name), ver = h('b', { class: 'up-ver' }, NEW.v);
    const say = (tone, text) => h('p', { class: `up-say ${tone}`, role: 'alert' }, tone && h(Icon, { name: tone === 'bad' ? 'cross' : 'alert', size: 14 }), text), again = got => () => { S.up.auto = true; if (got !== undefined) S.up.got = got; download(); };
    const pct = Math.floor((u.got || 0) / NEW.size * 100), drop = h('button', { class: 'icon', key: 'x', 'aria-label': '取消下载', onClick: () => goUp({ st: 'new', got: 0, auto: false }) }, h(Icon, { name: 'cross', size: 16 }));
    // 核对和安装时占住取消按钮的空位，流线宽度保持不动
    const slot = h('span', { class: 'up-slot', key: 'slot', 'aria-hidden': 'true' });
    const bar = (text, calm) => h('span', { class: 'up-load', key: 'bar' }, h(Pour, { p: calm ? 1 : (u.got || 0) / NEW.size, calm, label: calm ? text : '下载进度' }), h('span', { role: calm ? 'status' : undefined }, text));
    const [left, right] = ({
      new: () => [ver, act(S.net === 'cell' ? `用 ${NEW.size} MiB 流量下载` : '下载安装', startUp, true)],
      allow: () => [say('', '要先允许安装应用'), act('去授权', () => commit({ shade: 'allow' }), true)],
      load: () => [ver, [bar(`${pct}%`), drop]],
      paused: () => [say('', '换成流量了，已暂停'), [act('继续', () => { S.up.cellOk = true; download(); }, true), drop]],
      verify: () => [ver, [bar('正在核对', true), slot]],
      installing: () => [ver, [bar('正在安装', true), slot]],
      ready: () => [ver, act('安装', install, true)],
      error: () => ({ offline: [say('warn', '手机没有联网'), act('重试', checkUp)], source: [say('warn', '连不上 GitHub'), act('重试', checkUp)], cut: [say('warn', '下载中断'), act('继续下载', again())], space: [say('warn', '手机空间不够'), act('重试', again())] })[view.why],
      badsum: () => [say('bad', '安装包核对不过，已删除'), act('重新下载', again(0))],
      badsign: () => [say('bad', '签名不一致'), act('去下载页', () => snack('会用浏览器打开 GitHub 的发布页'))],
    }[view.st] || (() => []))();
    const busy = ['checking', 'load', 'verify', 'installing'].includes(u.st);
    return h('div', { class: 'up', 'data-row': 'up' }, h('button', { class: 'li go', disabled: busy, onClick: checkUp }, h('span', null, h('b', null, '检查更新')), u.st === 'checking' ? h('span', { class: 'right', role: 'status' }, '正在检查') : u.st === 'latest' ? h('span', { class: 'right good', role: 'status' }, h(Icon, { name: 'check', size: 14 }), '已是最新') : left && !busy && h('span', { class: 'right' }, h(Icon, { name: 'restart', size: 16 }))),
      h(Fold, { open: Boolean(left) }, h('div', { class: 'up-more' }, left, h('span', { class: `up-act ${['load', 'verify', 'installing'].includes(view.st) ? 'wide' : ''}` }, right))));
  }

  /* ---------- 绑定 ---------- */
  const startBind = (step, why, e) => { // why：key 换这一台的密钥，new 绑另一台
    const from = !S.sub && $('.dock'), box = phone.getBoundingClientRect(), r = e?.currentTarget.getBoundingClientRect();
    if (from) leave(from, [{ opacity: 1 }, { opacity: 0 }], 120);
    S.bindFrom = why; S.bindAt = r && [r.top + r.height / 2 - box.top, r.left + r.width / 2 - box.left];
    S.opening = Boolean(S.bindAt); commit({ bind: { step }, menu: null, snack: null }); S.opening = false;
    if (S.bindAt) { settle(); wipe = createWipe(phone, layers.bind, 'bind', { at: S.bindAt }); wipe.go(1, settle); }
    if (step === 'scan') look();
  };
  const stepBack = () => { const at = S.bind.step; timers.forEach(clearTimeout); if (at === 'home' || at === 'update' || (S.bindFrom && at !== 'manual')) { if (S.machines.length) leaveBind(); return; } commit({ bind: { step: 'home' } }); };
  const leaveBind = () => {
    const from = wipe?.top === layers.bind ? wipe.p : 1;
    settle(); S.leaving = true; paint();
    wipe = createWipe(phone, layers.bind, 'bind', { at: S.bindAt || [phone.clientHeight / 2], from });
    wipe.go(0, () => { settle(); commit({ bind: null, leaving: false }); });
  };
  /** 取景几秒后认出二维码：四角收到码的四周，停住画面，再换到核对。 */
  function look() {
    later(2600, () => {
      if (S.bind?.step !== 'scan' || S.bind.err) return;
      navigator.vibrate?.(12);
      commit({ bind: { ...S.bind, got: true } });
      const el = $('.corners');
      const done = () => { if (!S.bind?.got) return; commit({ bind: { step: S.bindFrom === 'key' ? 'update' : 'verify', trying: 0 } }); verify(); };
      if (!el || still()) { done(); return; }
      const run = el.animate([{ transform: 'none' }, { transform: 'translate(3px, 4px) scale(.66)' }], { duration: 180 * Motion.rate(), easing: FLOW, fill: 'forwards' });
      run.finished.then(() => later(160, done), () => {});
    });
  }
  function verify() { [700, 1500, 2400].forEach((wait, i) => later(wait, () => { if (S.bind?.step === 'verify') commit({ bind: { ...S.bind, trying: i + 1 } }); })); }
  function bound() { // 解释通知，再揭开看板
    if (S.bind.step === 'update') { leaveBind(); snack('已更新绑定'); return; }
    if (S.machines.length) { enter(); return; }
    commit({ bind: { step: 'notify', key: S.bind.key } });
  }
  function enter() {
    const x = S.machines.length ? Data.home() : Data.daily(); if (S.bind.key === 'read') x.key = 'read';
    S.machines = [...S.machines, x]; S.cur = S.machines.length - 1; S.tall = tallOf(x); S.v0++; sink(0);
    commit({ sub: null, subShown: null, tab: 'dash', topk: 'dash', under: 'bind', leaving: true });
    layers.dash.style.zIndex = 9; layers.bind.style.zIndex = 8;
    wipe = createWipe(phone, layers.dash, 'dash', { dir: 1, ...profile('dash') });
    wipe.go(1, () => { settle(); clearZ(); commit({ bind: null, under: null, leaving: false }); });
  }
  const seedQR = (() => { let a = 7; const rnd = () => (a = (a * 16807) % 2147483647) / 2147483647, n = 29, on = [], eye = (x, y) => [[0, 0], [n - 7, 0], [0, n - 7]].some(([ex, ey]) => x >= ex - 1 && x < ex + 8 && y >= ey - 1 && y < ey + 8); for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (!eye(x, y) && rnd() < .47) on.push(`M${x} ${y}h1v1h-1z`); for (const [x, y] of [[0, 0], [n - 7, 0], [0, n - 7]]) on.push(`M${x} ${y}h7v7h-7zM${x + 1} ${y + 1}v5h5v-5z`, `M${x + 2} ${y + 2}h3v3h-3z`); return on.join(''); })();
  function Finder({ err }) {
    const corner = ['M0 24V8a8 8 0 0 1 8-8h16', 'M256 0h16a8 8 0 0 1 8 8v16', 'M280 256v16a8 8 0 0 1-8 8h-16', 'M24 280H8a8 8 0 0 1-8-8v-16'];
    const el = useRef(null);
    useLayoutEffect(() => { if (S.opening) return; animate(el.current, [{ clipPath: 'inset(50% round 8px)' }, { clipPath: 'inset(0 round 8px)' }], { duration: TURN, easing: FLOW }); }, []);
    return h('div', { class: 'finder', role: 'img', 'aria-label': '相机取景', ref: el }, h('svg', { class: 'scene', viewBox: '0 0 350 350', width: '100%', height: '100%', preserveAspectRatio: 'xMidYMid slice' }, h('rect', { width: 350, height: 350, fill: '#39404f' }), h('rect', { x: 26, y: 44, width: 306, height: 262, rx: 8, fill: '#cfd6e2' }), err ? [h('rect', { x: 92, y: 92, width: 172, height: 172, fill: '#fff' }), h('text', { x: 178, y: 184, 'text-anchor': 'middle', 'font-size': 15, fill: '#555' }, '别的二维码')] : [h('rect', { x: 93, y: 94, width: 170, height: 170, fill: '#fff' }), h('path', { d: seedQR, transform: 'translate(103 104) scale(5.17)', fill: '#151B2B', 'fill-rule': 'evenodd' })]),
      h('div', { class: 'hole' }), h('div', { class: 'corners' }, h('svg', { viewBox: '0 0 280 280' }, corner.map(d => h('path', { class: 'out', d, key: `o${d}` })), corner.map(d => h('path', { class: 'in', d, key: d })))));
  }
  function Bind() {
    const b = S.bind, name = S.machines.length ? 'nas-lab' : 'home-linux', ok = b.done ? 3 : b.trying || 0, addrs = [{ url: 'http://192.168.1.20:8766', kind: 'lan', state: ok > 0 ? 'ok' : 'trying' }, { url: 'http://100.64.0.10:8766', kind: 'ts', state: ok > 1 ? 'ok' : 'trying' }, { url: 'https://llm.example.com', kind: 'domain', state: ok > 2 ? 'never' : 'trying' }];
    if (b.fail) addrs.forEach(a => { a.state = 'fail'; });
    const top = title => h(Fragment, null, h('div', { class: 'bar-top' }, (b.step !== 'home' || S.machines.length > 0) && b.step !== 'notify' && h('button', { class: 'icon', 'aria-label': '返回', onClick: stepBack }, h(Icon, { name: 'left', size: 20 }))), h('h1', { style: { marginTop: '4px' } }, title));
    const scan = () => { commit({ bind: { step: 'scan' } }); look(); };
    const view = {
      home: () => [top('绑定推理机器'), h('p', { class: 'soft', style: { marginTop: '12px' } }, S.machines.length ? '请在那台推理机器的网页新建管理密钥，再用手机扫描二维码。' : '还没有绑定推理机器。请在网页新建管理密钥，再用手机扫描二维码。'), h('div', { class: 'stack' }, h('button', { class: 'btn main wide', onClick: () => commit({ bind: { step: 'perm' } }) }, '扫码绑定'), h('button', { class: 'btn wide', onClick: () => commit({ bind: { step: 'manual' } }) }, '手动填写'))],
      perm: () => [top('使用相机'), h('p', { class: 'soft', style: { marginTop: '12px' } }, '需要使用相机扫描绑定二维码。也可以手动填写地址和管理密钥。'), h('div', { class: 'stack' }, h('button', { class: 'btn main wide', onClick: scan }, '允许使用相机'), h('button', { class: 'btn wide', onClick: () => commit({ bind: { step: 'manual' } }) }, '手动填写'))],
      scan: () => [top('扫描二维码'), h(Finder, { err: b.err }), b.err ? h('p', { class: 'err', role: 'alert' }, b.err) : h('p', { class: 'soft' }, '对准网页新建管理密钥时显示的二维码。'), b.err && h(Pill, { onClick: scan }, '重新扫描'), h('div', { class: 'stack' }, h('button', { class: 'btn wide', onClick: () => commit({ bind: { step: 'manual' } }) }, '手动填写'))],
      manual: () => { const send = e => { e.preventDefault(); const f = new FormData(e.currentTarget), url = f.get('url').trim(), key = f.get('key').trim(), err = {}; if (!/^https?:\/\/[^/\s]+$/.test(url)) err.url = '要写成 http://地址:端口 或 https://域名'; if (!key) err.key = '请填写管理密钥'; else if (!key.startsWith('llmon_')) err.key = '管理密钥不对或已吊销。请在网页新建一把。'; if (Object.keys(err).length) { commit({ bind: { ...b, err } }); return; } commit({ bind: { ...b, err: null, fail: '', wait: true } }); later(900, () => { if (!S.bind?.wait) return; commit({ bind: { step: 'verify', trying: 0 } }); verify(); }); };
        return [top('手动填写'), h('form', { onSubmit: send, style: { marginTop: '12px' } }, h('label', { class: 'field' }, h('span', null, '管理 API 地址'), h('input', { class: 'text', name: 'url', placeholder: 'https://llm.example.com', autoCapitalize: 'off', spellcheck: false }), b.err?.url && h('span', { class: 'err' }, h(Icon, { name: 'cross', size: 12 }), b.err.url)), h('label', { class: 'field' }, h('span', null, '管理密钥'), h('input', { class: 'text', name: 'key', type: 'password', placeholder: 'llmon_ 开头' }), b.err?.key && h('span', { class: 'err' }, h(Icon, { name: 'cross', size: 12 }), b.err.key)), b.fail && h('p', { class: 'err', role: 'alert' }, b.fail), h('div', { class: 'stack' }, h('button', { class: 'btn main wide', disabled: Boolean(b.wait) }, b.wait ? '正在连接' : '连接')))]; },
      verify: () => [top('核对'), h('div', { style: { marginTop: '20px' } }, h('div', { class: 'kv' }, h('span', null, '推理机器'), h('b', null, ok ? name : b.fail ? '没有连上' : '正在连接')), h('div', { class: 'kv' }, h('span', null, '密钥权限'), h('span', null, ok ? ({ read: '只读', full: '完全' }[b.key] || '看和启停') : ' '))), b.key === 'full' && h(Note, null, '这把密钥的权限比手机需要的大，还能改参数、删除生产实例。建议在网页新建一把「看和启停」的。'), b.key === 'read' && h(Note, null, '这把管理密钥只能查看状态和日志，不能启动、停止或重启生产实例。'), h('ul', { style: { marginTop: '16px' } }, addrs.map((a, i) => h(Addr, { key: a.url, a, sub: a.state === 'ok' && i === 0 ? '已连接' : '' }))), b.fail ? h(Fragment, null, h('p', { class: 'err', role: 'alert' }, b.fail), h(Pill, { onClick: () => { commit({ bind: { ...b, fail: '', trying: 0 } }); verify(); } }, '重试')) : h('p', { class: 'small soft', style: { marginTop: '10px' } }, '有一个地址连通就能绑定，其余的以后会接着试。'), h('div', { class: 'stack' }, h('button', { class: 'btn main wide', disabled: !ok, onClick: bound }, b.key === 'read' ? '仅查看' : '绑定'), b.key === 'read' && h('button', { class: 'btn wide', onClick: scan }, '换一把管理密钥'))],
      update: () => [top('更新绑定'), h('p', { class: 'soft', style: { marginTop: '12px' } }, '这台 home-linux 已经绑定过。下面几项和手机上的不一样。'), h('div', { style: { marginTop: '16px' } }, [['管理密钥', '手机（k3f9a2bc）', '手机-新（p7d1x0qe）'], ['域名地址', '没有', 'https://llm.example.com'], ['地址顺序', 'Tailscale、局域网', '局域网、Tailscale、域名']].map(([k, was, now]) => h('div', { class: 'diff', key: k }, h('b', null, k), h('p', { class: 'was' }, h('span', null, '原来'), h('span', null, was)), h('p', null, h('span', null, '更新后'), h('span', null, now))))), h('div', { class: 'stack' }, h('button', { class: 'btn main wide', onClick: bound }, '更新绑定'), h('button', { class: 'btn wide', onClick: leaveBind }, '取消'))],
      notify: () => [top('已绑定 home-linux'), h('p', { class: 'soft', style: { marginTop: '12px' } }, '软件没打开时，每 15 分钟左右检查一次。生产实例出问题、推理机器连不上或显卡过热时通知你。主动停掉的不通知。'), h('div', { class: 'stack' }, h('button', { class: 'btn main wide', onClick: enter }, '开启通知'), h('button', { class: 'btn wide', onClick: enter }, '以后再说'))],
    };
    return h('div', { key: 'bind', class: 'layer bind', style: { zIndex: 8 }, ref: el => { layers.bind = el; } }, h(Swap, { k: b.step }, h(Fragment, { key: b.step }, view[b.step]())));
  }

  /* ---------- 悬浮栏 ---------- */
  function Tabs() {
    const list = [['dash', '看板', h(Brand, { size: 20 })], ['gpu', '显卡', h(Icon, { name: 'gpu', size: 20 })], ['set', '设置', h(Icon, { name: 'settings', size: 20 })]], a = m() ? alerts() : [], hot = a.some(y => y.kind === 'gpu'), todo = a.filter(y => y.kind !== 'gpu'), fresh = !a.length && UP_NEW.has(S.up.st) && S.seen !== NEW.v;
    return h('nav', { class: 'tabs', 'aria-label': '画面' }, list.map(([k, name, icon]) => { const spot = k === 'dash' ? todo.length : k === 'gpu' ? hot : fresh; return h('button', { key: k, 'aria-current': S.tab === k ? 'page' : undefined, 'aria-label': spot ? `${name}，${k === 'gpu' ? '显卡过热' : k === 'set' ? '手机软件有新版本' : `${todo.length} 件事要处理`}` : name, onClick: () => switchTab(k) }, icon, name, spot ? h('i', { class: `spot ${k === 'gpu' || todo.every(y => y.kind === 'queue') ? 'warn' : ''}` }) : null); }), h(Glider, { index: ORDER.indexOf(S.tab), count: 3, inset: 7, ms: S.pace }));
  }
  function Bar() {
    const x = S.detail && it(S.detail);
    let k = 'tabs', mode = 'tabs', body = h(Tabs);
    if (x) {
      const act = S.doing[x.id], a = S.ask?.id === x.id ? S.ask : null, btn = (what, main) => h('button', { class: `btn ${main ? 'main' : ''}`, disabled: Boolean(act || (what === 'restart' && x.blocked)), onClick: () => (what === 'start' ? run(x.id, 'start') : ask(x.id, what)) }, OPS[what]);
      if (m().key === 'read') { k = 'read'; body = h('div', { class: 'acts' }, h('p', { style: { textAlign: 'center', paddingLeft: '4px' } }, '这把密钥只能查看')); }
      else if (a) { k = 'sure'; mode = 'sure'; body = h('div', { class: 'sure', role: 'alertdialog', 'aria-label': `确认${OPS[a.what]}` }, h('p', null, askText(x, a)), h('div', { class: 'row' }, h('button', { class: 'btn', onClick: () => commit({ ask: null }) }, '取消'), h('button', { class: 'btn main', onClick: () => run(x.id, a.what) }, `确认${OPS[a.what]}`))); }
      else if (act) { k = 'doing'; body = h('div', { class: 'acts' }, h('p', { role: 'status', style: { textAlign: 'center', paddingLeft: '4px' } }, DOING[act])); }
      else if (x.state === 'running') { k = 'running'; body = h('div', { class: 'acts' }, btn('restart'), btn('stop')); }
      else if (x.state === 'starting') { k = 'starting'; body = h('div', { class: 'acts' }, btn('abort')); }
      else if (x.blocked) { k = 'blocked'; body = h('div', { class: 'acts' }, h('button', { class: 'btn', disabled: true }, '启动'), h('p', { class: 'soft' }, '要先在网页处理')); }
      else if (x.state === 'stopped' || x.state === 'failed') { k = 'off'; body = h('div', { class: 'acts' }, btn('start', true)); }
      else { k = x.state; body = h('div', { class: 'acts' }, h('p', null, x.reason || NAMES[x.state]), h('button', { class: 'btn', style: { flex: 'none' }, onClick: () => check(x.id) }, '重新读取')); }
    }
    return h(Dock, { k, mode, fs: S.fs, hidden: Boolean(S.bind && !S.leaving) || S.typing, away: Boolean(S.sub), pace: S.pace, now: S.instant, label: x ? `${x.name} 的操作` : '切换画面', ref: el => { dock = el; } }, body);
  }
  function Floats() {
    return h('div', { class: 'floats' }, h(Fold, { open: Boolean(S.snack), rise: true, cls: 'over-dock' }, S.snack && h('div', { class: 'snack', role: 'status', key: S.snack.key }, h('span', null, S.snack.text), S.snack.act && [h('button', { onClick: S.snack.act[1] }, S.snack.act[0]), h('i')])), h(Bar));
  }
  function Menu() {
    const n = S.menu, el = useRef(null);
    useLayoutEffect(() => { animate(el.current, [{ opacity: 0, transform: 'translateY(-5px)' }, { opacity: 1, transform: 'none' }], { duration: 170, easing: FLOW }); }, [n.kind]);
    const pick = (label, fn, cls = '') => h('button', { key: label, class: cls, role: 'menuitem', onClick: () => { closeMenu(); fn(); } }, label);
    let body;
    if (n.kind === 'machines') body = S.machines.map((y, i) => h('button', { key: y.id, role: 'menuitem', 'aria-current': i === S.cur, onClick: () => { closeMenu(); if (i !== S.cur) turnOver(() => { S.tall = tallOf(y); commit({ cur: i, open: {}, q: '', only: false, v0: S.v0 + 1 }); }); } }, h('span', null, h('b', null, y.name), h('small', null, i === S.cur ? (y.offline ? `数据停在 ${Data.clock(y.stale)}` : '刚刚更新') : `${ago(y.checked)}前检查`)), woes(y).length ? h('span', { class: 'bad', style: { flex: 'none' } }, woes(y)[0]) : y.alerts.length ? h('span', { class: 'bad', style: { flex: 'none' } }, `${y.alerts.length} 项异常`) : i !== S.cur && h('span', { class: 'soft', style: { flex: 'none' } }, '正常'), i === S.cur && h(Icon, { name: 'check' })));
    else { const i = n.data, list = box().addrs, move = to => () => undoable(to ? '已上移' : '已移到最前', () => { const a = [...list], [one] = a.splice(i, 1); a.splice(to, 0, one); setAddrs(a); });
      body = [i > 0 && pick('移到最前', move(0)), i > 1 && pick('上移', move(i - 1)), list.length > 1 && pick('删除', () => undoable('已删除地址', () => setAddrs(list.filter((_, k) => k !== i))), 'bad')]; }
    const low = n.top > phone.clientHeight - 230;
    return h(Fragment, null, h('div', { class: 'menu-shade', onClick: closeMenu }), h('div', { ref: el, class: `menu ${n.kind === 'machines' ? 'machines' : 'acts-menu'}`, role: 'menu', style: { [low ? 'bottom' : 'top']: `${(low ? n.bottom : n.top) + 6}px`, ...(n.kind === 'machines' ? { left: '20px' } : { right: `${Math.max(12, n.right)}px` }) } }, body));
  }
  function closeSure() { const el = $('.sure-wrap'); if (el) leave(el, [{ opacity: 1 }, { opacity: 0 }], 120); }
  /** 盖住整屏的确认：解除绑定，和没保存就返回。 */
  function Sure({ label, title, text, yes, go }) {
    const bg = useRef(null), box = useRef(null);
    useLayoutEffect(() => {
      const step = p => {
        if (!bg.current || !box.current) return;
        bg.current.style.opacity = p >= 1 ? '' : p;
        box.current.style.opacity = p >= 1 ? '' : p;
        box.current.style.transform = p >= 1 ? '' : `translateY(${(1 - p) * 14}px)`;
      };
      step(0);
      const run = tween(170, step);
      return () => run.cancel();
    }, []);
    useEffect(() => { box.current?.querySelector('button')?.focus({ preventScroll: true }); }, []);
    const cancel = () => { closeSure(); commit({ ask: null }); };
    return h('div', { class: 'sure-wrap' },
      h('div', { class: 'sure-bg', ref: bg, onClick: cancel }),
      h('div', { class: 'save', ref: box, role: 'alertdialog', 'aria-label': label }, h('b', null, title), text && h('p', { style: { marginTop: '6px' } }, text), h('div', { class: 'row', style: { marginTop: '14px' } }, h('button', { class: 'btn', onClick: cancel }, '取消'), h('button', { class: 'btn danger', onClick: () => { closeSure(); go(); } }, yes))));
  }
  function unbind() {
    const x = box(), cur = m(), left = S.machines.filter(y => y !== x);
    undos = []; settle(); sink(0);
    commit({ machines: left, cur: Math.max(0, left.indexOf(cur)), v0: S.v0 + 1, sub: null, subShown: null, under: null, ask: null, edit: null, tab: left.length ? 'set' : 'dash', topk: left.length ? 'set' : 'dash', bind: left.length ? null : { step: 'home' } });
    if (left.length) snack(`已解除与 ${x.name} 的绑定`);
  }

  /* ---------- 系统通知、桌面图标，只作示意 ---------- */
  function Push({ title, text, long, time, each, quiet, go }) {
    const [open, setOpen] = useState(false);
    return h('div', { class: 'push', onClick: go }, h('span', { class: 'ico' }, h(Brand, { size: 15, mono: true })), h('span', { class: 'meta' }, `local-llm-monitor · ${time}${quiet ? ' · 静音' : ''}`), h('button', { class: 'toggle', 'aria-label': open ? '收起' : '展开', onClick: e => { e.stopPropagation(); setOpen(!open); } }, h(Icon, { name: 'down', size: 14 })), h('div', { class: 'body' }, h('b', null, title), h('p', null, open && long ? long : text), open && each?.map(([a, b]) => h('div', { class: 'each', key: a }, h('b', null, a), h('p', null, b)))));
  }
  /** 系统的画面，不归我们画，只示意走到哪一步。 */
  function System() {
    const done = () => { S.shade = null; if (S.canInstall) download(); else setUp({ st: 'allow' }); };
    if (S.shade === 'allow') return h('div', { class: 'shade sys' }, h('p', { class: 'tag' }, '这是系统的设置页，示意'), h('h3', null, '安装未知应用'), h('button', { class: 'li', role: 'switch', 'aria-checked': S.canInstall, onClick: () => commit({ canInstall: !S.canInstall }) }, h('span', null, '允许来自此来源的应用', h('small', null, 'local-llm-monitor')), h('span', { class: 'switch' })), h('button', { class: 'btn', onClick: done }, '返回'));
    if (S.shade === 'confirm') return h('div', { class: 'shade sys' }, h('p', { class: 'tag' }, '这是系统的安装窗口，示意'), h('div', { class: 'ask' }, h('b', null, 'local-llm-monitor'), h('p', null, '要更新此应用吗？'), h('div', null, h('button', { onClick: () => { S.shade = null; setUp({ st: 'ready' }); } }, '取消'), h('button', { onClick: () => { S.shade = null; installing(); } }, '更新'))));
    return h('div', { class: 'shade sys' }, h('p', { class: 'tag' }, '软件被系统关掉并换成了新版本，示意'), h('button', { class: 'app', onClick: reopen }, h('span', null, h(Brand, { size: 36 })), '重新打开'));
  }
  function Shade() {
    const go = id => () => { commit({ shade: null }); openDetail(id, true); };
    if (['allow', 'confirm', 'closed'].includes(S.shade)) return h(System);
    if (S.shade === 'icons') return h('div', { class: 'shade' }, h('h3', null, '桌面图标，不同手机会裁成不同形状'), h('div', { class: 'icons' }, [['round', '圆形'], ['squircle', '圆角方形'], ['square', '方形'], ['mono', '跟随壁纸']].map(([k, name]) => h('div', { class: k, key: k }, h('span', null, h(Brand, { size: 36, mono: k === 'mono' })), name))), h('h3', null, '通知栏的小图标'), h('div', { class: 'icons' }, h('div', { class: 'tiny' }, h('span', null, h(Brand, { size: 20, mono: true })), '单色')), h('p', { style: { padding: '24px 10px', opacity: .75 } }, '点左侧其他场景回到软件。'));
    return h('div', { class: 'shade' }, h('div', { class: 'clock' }, Data.clock()), h('div', { class: 'date' }, '12 月 24 日 星期四'), h('h3', null, '单条，点了直接看原因'), h(Push, { title: 'chatbot 启动失败', text: 'home-linux · 显存不足，还差 2.6 GiB', long: `home-linux · ${Data.FAIL}`, time: '刚刚', go: go('chatbot') }),
      h('h3', null, '同一台机器有好几条'), h(Push, { title: 'home-linux 有 3 项异常', text: 'chatbot、coder、显卡 0', time: '2 分钟前', each: [['chatbot 启动失败', '显存不足，还差 2.6 GiB'], ['coder 在排队', '3 个请求正在排队，已持续 40 秒'], ['home-linux 显卡温度过高', '显卡 0 已达 87°C，提醒温度为 85°C']], go: () => commit({ shade: null }) }),
      h('h3', null, '恢复后，原来那条静静改掉'), h(Push, { title: 'chatbot 已恢复', text: 'home-linux · 14:32 已恢复运行', time: '14:32', quiet: true, go: go('chatbot') }));
  }

  /* ---------- 整屏 ---------- */
  function App() {
    const x = m(), over = Boolean(S.shade);
    return h(Fragment, null,
      h('div', { class: `status ${over ? 'over' : ''}`, 'aria-hidden': 'true' }, h('span', null, Data.clock()), h('svg', { width: 52, height: 14, viewBox: '0 0 52 14', fill: 'currentColor' }, h('path', { d: 'M1 12V9h2.4v3zM5 12V7h2.4v5zM9 12V4.6h2.4V12zM13 12V2h2.4v10z' }), h('path', { d: 'M26 2.6c2.6 0 4.9 1 6.6 2.7L26 12.4l-6.6-7.1A9.300 9.300 0 0 1 26 2.600z' }), h('rect', { x: 37.7, y: 2.7, width: 11.600, height: 8.600, rx: 2.200, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.4 }), h('path', { d: 'M39.500 4.500h6.600v5h-6.600zM50.300 5.600h1v2.800h-1z' }))),
      x && [h(Dash, { x, key: 'dash' }), h(Gpus, { x, key: 'gpu' }), h(Settings, { key: 'set' })], x && S.shown && h(Detail, { key: 'detail' }), x && S.subShown && h(S.subShown.kind === 'box' ? BoxPage : NotesPage, { key: 'sub' }), S.bind && h(Bind, { key: 'bind' }),
      x && h(Floats, { key: 'floats' }), S.menu && h(Menu, { key: 'menu' }), S.ask?.id === 'unbind' && h(Sure, { label: '解除绑定', title: `解除与 ${box().name} 的绑定？`, text: '手机会删除保存的地址和管理密钥，不再检查这台推理机器。生产实例继续运行，管理密钥不会被吊销。', yes: '解除绑定', go: unbind }),
      S.ask?.id === 'drop' && h(Sure, { label: '放弃改动', title: '放弃没保存的改动？', yes: '放弃', go: () => { S.edit = null; closeTop(); } }), S.shade && h(Shade, { key: 'shade' }), h('div', { class: `gesture ${over ? 'over' : ''}` }));
  }

  /* ---------- 明暗 ---------- */
  const sys = matchMedia('(prefers-color-scheme: dark)'), isDark = () => (S.theme === 'auto' ? sys.matches : S.theme === 'dark');
  function applyTheme() { S.dark = isDark(); phone.dataset.theme = document.getElementById('stage').dataset.theme = S.dark ? 'dark' : 'light'; }
  function setTheme(next, e) {
    const was = S.dark; S.theme = next;
    const change = () => { applyTheme(); commit({}); renderDemo(); };
    if (isDark() === was) { change(); return; }
    const box = phone.getBoundingClientRect(), r = e.currentTarget.getBoundingClientRect(), inside = phone.contains(e.currentTarget);
    sweepTheme(phone, inside ? (e.detail ? e.clientX : r.left + r.width / 2) - box.left : box.width / 2, inside ? (e.detail ? e.clientY : r.top + r.height / 2) - box.top : 40, !was, change);
  }
  sys.addEventListener('change', () => { if (S.theme === 'auto') { applyTheme(); commit({}); } });

  /* ---------- 场景和演示条 ---------- */
  function load(id) {
    timers.forEach(clearTimeout); timers = []; clearTimeout(snackTimer);
    Object.keys(turns).forEach(bump); Motion.finishAll(); settle(); clearZ();
    const scene = Data.SCENES.find(s => s.id === id) || Data.SCENES[0], { machines, ui = {} } = scene.make();
    const { menu, detail, sub, tab = 'dash', ...rest } = ui;
    render(null, phone); S.calm = true; upRun++; undos = []; sink(0); S.canInstall = false; S.ver = 'v0.3.0'; S.seen = '';
    Object.keys(layers).forEach(k => delete layers[k]);
    Object.assign(S, FRESH, { machines, open: {}, doing: {}, why: {}, gone: {}, prefs: { ...PREFS }, scene: scene.id, v0: (S.v0 || 0) + 1, tall: machines.length ? tallOf(machines[0]) : 160, tab, topk: detail ? 'detail' : tab, detail: detail || null, shown: detail || null, ...rest });
    phone.classList.toggle('big-font', S.fs > 1.15);
    paint();
    S.calm = false;
    if (menu) $('.mh-name')?.click();
    if (sub) openSub(sub.kind, null, sub.id);
    if (S.up.st === 'load') tickLoad();
    renderDemo();
  }
  const DEMOS = [
    ['出一次故障', () => { const x = it('chatbot') || m().insts[0]; if (!x) return; bump(x.id); const bad = { state: 'failed', gen: null, prompt: 0, proc: 0, queue: 0, vram: 0, reason: Data.FAIL, short: '显存不足，还差 2.6 GiB', log: x.log.length ? x.log : ['srv  load_model: loading model', 'llama_model_load: offloaded 42/42 layers to GPU', 'ggml_cuda_device_malloc: failed to allocate CUDA0 buffer of size 6710886400', 'llama_init_from_model: failed to allocate buffer for kv cache', 'main: exiting due to model loading error'] }; Object.assign(x, bad); m().alerts = [{ id: 'f', kind: 'failed', inst: x.id, title: `${x.name} 启动失败`, text: bad.short }, ...m().alerts.filter(a => a.inst !== x.id)]; commit({ ask: null, doing: {} }); }],
    ['开始排队', () => { const x = m().insts.find(i => i.state === 'running'); if (!x || m().alerts.some(a => a.kind === 'queue')) return; Object.assign(x, { queue: 3, proc: 4, queueAlert: true, gen: x.gen || 38 }); m().alerts = [...m().alerts, { id: 'q', kind: 'queue', inst: x.id, title: `${x.name} 在排队`, text: '3 个请求，已持续 40 秒' }]; commit({}); }],
    ['确认时请求变多', () => { const x = it(S.ask?.id) || it('chatbot'); if (x) { x.proc += 3; commit({}); } }],
    ['确认时网页上先停了', () => { const x = it(S.ask?.id) || it('chatbot'); if (!x) return; bump(x.id); const asked = Boolean(S.ask); Object.assign(x, { state: 'stopped', gen: null, prompt: 0, proc: 0, queue: 0, since: Data.now() }); commit({ ask: null, why: asked ? { ...S.why, [x.id]: `${x.name} 的状态变了，刚才的确认已取消。请重新查看。` } : S.why }); }],
    ['断开连接', () => { m().offline = true; m().stale = Data.now(); commit({}); }], ['恢复连接', () => { m().offline = m().away = false; m().addrs.forEach(a => { a.state = 'ok'; }); commit({ why: {} }); }],
    ['断网', () => commit({ net: 'off' })], ['换成流量', () => commit({ net: 'cell' })], ['连上 Wi-Fi', () => commit({ net: 'wifi' })], ['让系统弹安装窗口', () => { S.askSystem = true; }],
    ['接上新的一段', () => next()], ['扫到无关的二维码', () => { if (S.bind?.step === 'scan') commit({ bind: { step: 'scan', err: '这不是绑定推理机器的二维码。请扫描网页新建管理密钥时显示的二维码。' } }); }], ['返回', () => back()],
  ];
  const demoBox = document.getElementById('demo');
  function renderDemo() {
    const groups = [...new Set(Data.SCENES.map(s => s.group))], seg = (list, now, fn) => h('div', { class: 'set' }, list.map(([v, name]) => h('button', { key: name, 'aria-pressed': now === v, onClick: e => fn(v, e) }, name)));
    render(h(Fragment, null, h('h1', null, '手机软件样式稿'), h('p', null, '数据是虚构的。右边可以直接点、拖和滚动，从左边缘往里拖是返回手势。'),
      groups.map(g => h(Fragment, { key: g }, h('h2', null, g), seg(Data.SCENES.filter(s => s.group === g).map(s => [s.id, s.name]), S.scene, load))),
      h('h2', null, '外观'), seg([['auto', '跟随系统'], ['light', '浅色'], ['dark', '深色']], S.theme, setTheme), h('h2', null, '屏幕宽'), seg([[360, '360'], [390, '390'], [430, '430']], S.w, w => { S.w = w; size(); }), h('h2', null, '系统字号'), seg([[1, '默认'], [1.3, '1.3 倍']], S.fs, fs => { S.fs = fs; size(); load(S.scene); }),
      h('h2', null, '动效'), seg([['normal', '正常'], ['slow', '慢放'], ['off', '关闭']], Motion.mode, v => { Motion.setMode(v); renderDemo(); }), h('h2', null, '让它发生'), h('div', { class: 'set' }, DEMOS.map(([name, fn]) => h('button', { key: name, onClick: () => m() || S.bind ? fn() : null }, name)))), demoBox);
  }
  function size() { phone.style.setProperty('--w', S.w); phone.style.setProperty('--fs', S.fs); phone.classList.toggle('big-font', S.fs > 1.15); commit({}); renderDemo(); }

  /* ---------- 定时读数、手势 ---------- */
  let held = 0;
  phone.addEventListener('pointerdown', e => { held++; gesture(e); pull(e); }, true);
  addEventListener('pointerup', () => { held = 0; }); addEventListener('pointercancel', () => { held = 0; });
  phone.addEventListener('focusin', e => { if (e.target.matches('input') && matchMedia('(pointer: coarse)').matches) commit({ typing: true }); });
  phone.addEventListener('focusout', () => { if (S.typing) commit({ typing: false }); });
  addEventListener('keydown', e => { if (e.key === 'Escape') back(); });
  function next() { const x = m(); if (!x || x.offline) return; x.insts.forEach(i => { i.past = i.series.slice(0, 3); }); Data.append(x); commit({ shift: S.shift + 1 }); }
  if (!params.has('frozen')) { setInterval(() => { if (!m() || held || document.hidden) return; Data.tick(m()); paint(); }, 2000); setInterval(() => { if (!held && !document.hidden) next(); }, 30_000); }
  /** 下拉刷新：线随手指变长，过了门槛轻振一次，松手只请求一次。 */
  function pull(e) {
    const el = e.target.closest?.('.layer'), y0 = e.clientY;
    if (!el || el.scrollTop > 0 || S.bind || S.menu || S.busy || e.target.closest('input, .log')) return;
    let bar = null, d = 0, over = false;
    const move = ev => {
      d = clamp((ev.clientY - y0) * .5, 0, 90);
      if (d < 6 && !bar) return;
      if (S.busy) { up(); return; }
      if (!bar) { bar = document.createElement('div'); bar.className = 'pull'; bar.innerHTML = '<svg width="60" height="14" viewBox="0 0 60 14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path/></svg><span></span>'; phone.append(bar); }
      if (d > 56 && !over) { over = true; navigator.vibrate?.(8); } else if (d < 50) over = false;
      const w = clamp(d / 56, 0, 1) * 26; bar.querySelector('path').setAttribute('d', `M${30 - w} 7H${30 + w}`); bar.lastChild.textContent = over ? '松手刷新' : '下拉刷新'; bar.style.opacity = clamp(d / 40, 0, 1);
      el.style.transform = `translateY(${d}px)`;
    };
    const up = () => {
      removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up);
      if (!bar) return;
      const from = d; if (over) { if (m().offline) retry(); else Data.tick(m()); paint(); }
      tween(TURN, p => { el.style.transform = `translateY(${from * (1 - p)}px)`; bar.style.opacity = (1 - p) * clamp(from / 40, 0, 1); }, () => { el.style.transform = ''; bar.remove(); });
    };
    addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up);
  }

  S.v0 = 0; applyTheme(); phone.style.setProperty('--w', S.w); phone.style.setProperty('--fs', S.fs);
  load(S.scene);
  window.App = { S, commit, load, back, switchTab, openDetail, closeDetail: closeTop, openSub, checkUp, layers, get wipe() { return wipe; }, DEMOS };
})();

/*
 * 手机软件样式稿 v2 主程序。
 * 涵盖：四格悬浮栏（看板/管理/显卡/设置）、流线右侧运行中模型色块与聚焦联动、
 * 13 项可自选实时指标与展开详图、可改端口与配置的实例详情、以及全套管理操作台。
 */
(function () {
  'use strict';
  const { h, render, Fragment, Component } = preact, { useRef, useState, useEffect, useLayoutEffect } = preactHooks;
  const { TURN, PAGE, clamp, mix, tween, value, animate, still, ease, FLOW, EXIT } = Motion;
  const { Icon, Brand, Shape, Stream, Spark, MetricPlot, Ribbon, Line, Pour } = Strands;
  const { createWipe, shadow, keepScroll, leave, Swap, Dock, Glider, Fold, Rows, sweepTheme } = Moves;
  const params = new URLSearchParams(location.search), phone = document.getElementById('phone'), $ = (q, root = phone) => root.querySelector(q);

  /* ---------- 状态 ---------- */
  const DEF_LAUNCH = { fwId: 'fw-llama', modelPath: '/srv/models/gguf/Qwen3-30B-A3B-Q4_K_M.gguf', tierId: 'speed', name: 'qwen3-30b', displayName: '', portMode: 'auto', host: '100.64.0.10', port: '18020', modelIds: 'qwen3-30b', autostart: false, ctx: '16384', parallel: '1', more: false, ignoreWarn: false };
  const FRESH = {
    machines: [], cur: 0, tab: 'dash', topk: 'dash', under: null, detail: null, shown: null, detailTab: 'over',
    instant: false, pace: PAGE, bind: null, menu: null, ask: null, doing: {}, why: {}, snack: null, edit: null,
    sub: null, subShown: null, subSeg: null, up: { st: 'idle' }, net: 'wifi', noPerm: false, typing: false,
    open: {}, q: '', only: false, gone: {}, shade: null, tall: 160, busy: false,
    focusModel: null, metrics: [...Data.DEFAULT_METRICS], pickMetrics: false, expMetric: null, range: '15m',
    launch: { ...DEF_LAUNCH }, cfgDraft: null, entryDraft: null, autoDraft: null, editIds: false,
  };
  const PREFS = { failed: true, crash: true, exited: true, queue: true, slow: true, hot: true, lost: true, temp: 85 };
  const S = { ...FRESH, prefs: { ...PREFS }, theme: params.get('theme') || 'auto', ver: 'v0.3.0', seen: '', w: +params.get('w') || 390, fs: +params.get('fs') || 1, scene: params.get('scene') || 'daily', v: 0, shift: 0 };
  const paint = () => render(h(App), phone);
  const atHome = () => S.tab === 'set' && !S.sub && !S.bind && !S.menu && !S.ask && (!S.shade || S.shade === 'allow');
  const commit = patch => { Object.assign(S, patch); if (S.up.auto && !atHome()) S.up.auto = false; paint(); sawUp(); };
  function sawUp() {
    if (!atHome() || !UP_NEW.has(S.up.st) || S.seen === NEW.v) return;
    const row = $('[data-row="up"]')?.getBoundingClientRect(), end = phone.getBoundingClientRect().bottom - 100;
    if (row && row.top + 40 < end) { S.seen = NEW.v; paint(); }
  }
  const m = () => S.machines[S.cur], it = id => m()?.insts.find(x => x.id === id);
  let timers = [];
  const later = (ms, fn) => { const id = setTimeout(fn, ms); timers.push(id); return id; };
  const NEW = { v: 'v0.4.0', size: 9 }, UP_NEW = new Set(['new', 'allow', 'ready']);
  const RANGES = [['15m', '15 分钟', 900_000], ['1h', '1 小时', 3_600_000], ['24h', '24 小时', 86_400_000]];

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
  const labelOf = x => x.displayName || x.name;

  /* ---------- 换页（四标签） ---------- */
  const layers = {}, ORDER = ['dash', 'ops', 'gpu', 'set'];
  let wipe = null, dock = null, tabSnap = null;
  const midOf = el => { const box = phone.getBoundingClientRect(), r = el.getBoundingClientRect(); return [r.top - box.top, r.bottom - box.top]; };
  function profile(key) {
    const layerEl = layers[key], H = phone.clientHeight, seen = list => list.map(midOf).filter(([a, b]) => b > 40 && a < H - 40).map(([a, b]) => [Math.max(0, a), Math.min(H, b)]);
    if (key === 'dash') { const rows = seen([...layerEl.querySelectorAll('.inst')]), at = seen([...layerEl.querySelectorAll('.stream-canvas canvas')])[0] || (rows.length ? [rows[0][0], rows.at(-1)[1]] : [0, H]); return { at: [(at[0] + at[1]) / 2] }; }
    if (key === 'ops') { const blocks = seen([...layerEl.querySelectorAll('[data-ops-block]')]); return { at: blocks.map(([a, b]) => (a + b) / 2) }; }
    if (key === 'gpu') { const blocks = layerEl.querySelectorAll('.card').length === 1 ? layerEl.querySelectorAll('[data-block]') : layerEl.querySelectorAll('.card'); return { at: seen([...blocks]) }; }
    return { at: [0, ...[...layerEl.querySelectorAll('[data-step]')].map(el => midOf(el)[0]).filter(y => y > 0 && y < H)] };
  }
  function settle() { wipe?.clear(); wipe = null; tabSnap?.remove(); tabSnap = null; }
  const pace = left => { S.pace = left > .98 ? PAGE : Math.max(120, PAGE * left); };
  function switchTab(to) {
    if (S.busy) return;
    if (to === S.tab && !wipe) { const el = layers[to], from = el.scrollTop; if (from) { const run = tween(TURN, p => { el.scrollTop = from * (1 - p); }); for (const type of ['pointerdown', 'wheel']) el.addEventListener(type, () => run.cancel(), { once: true, passive: true }); } return; }
    if (wipe && !tabSnap && to === S.under) {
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
      settle(); clearZ(); tabSnap = snap; phone.append(snap);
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
  function openDetail(id, direct, initialTab = 'over') {
    if (S.busy || !it(id)) return;
    if (wipe) { settle(); clearZ(); }
    const axis = direct ? null : rowOf(id);
    pace(1);
    if (S.sub) { sink(0); }
    commit({ detail: id, shown: id, detailTab: initialTab, cfgDraft: null, editIds: false, sub: null, subShown: null, instant: Boolean(direct), topk: 'detail', under: S.tab, menu: null, ask: null });
    S.instant = false;
    layers.detail.scrollTop = 0;
    const done = () => { settle(); commit({ under: null }); };
    if (axis === null) { if (!direct) animate(layers.detail, [{ opacity: 0 }, { opacity: 1 }], { duration: 150 }); done(); return; }
    wipe = createWipe(phone, layers.detail, 'detail', { at: [axis], color: it(id).color });
    wipe.go(1, done);
  }
  const mid = el => midOf(el).reduce((a, b) => a + b) / 2;
  const sourceOf = sub => { const row = layers[S.tab]?.querySelector(`[data-row="${sub.id || sub.kind}"]`); return row ? mid(row) : sub.at; };
  const isLaunchSub = () => S.sub?.kind === 'launch';
  const over = () => (S.detail
    ? { key: 'detail', kind: 'detail', opts: () => ({ at: [rowOf(S.detail) ?? phone.clientHeight * .5], color: it(S.detail)?.color || 'var(--accent)' }) }
    : S.sub ? { key: 'sub', kind: S.sub.kind === 'notes' ? 'notes' : 'box', opts: () => ({ at: [sourceOf(S.sub)] }), step: isLaunchSub() ? null : sink } : null);
  function sink(p) { phone.style.setProperty('--sink', p); }
  function openSub(kind, e, extra) {
    if (S.busy) return;
    if (wipe) { settle(); clearZ(); }
    const at = e?.currentTarget ? mid(e.currentTarget) : phone.clientHeight / 2;
    const sub = { kind, id: kind === 'box' ? extra : undefined, at };
    const subSeg = (kind === 'models' || kind === 'frameworks') && extra ? extra : (kind === 'models' ? 'weights' : kind === 'frameworks' ? 'reg' : null);
    pace(1);
    if (kind === 'launch') sink(0);
    commit({ sub, subShown: sub, subSeg, topk: 'sub', under: S.tab, menu: null, ask: null, edit: null, entryDraft: null, autoDraft: null });
    layers.sub.scrollTop = 0;
    const done = () => { settle(); commit({ under: null }); };
    if (!e?.currentTarget) { sink(kind === 'launch' ? 0 : 1); done(); return; }
    wipe = createWipe(phone, layers.sub, kind === 'notes' ? 'notes' : 'box', { at: [at] }, kind === 'launch' ? null : sink);
    wipe.go(1, done);
  }
  function closeTop() {
    const t = over();
    if (!t) return;
    const mine = wipe?.top === layers[t.key];
    if (!wipe) commit({ under: S.tab });
    if (!mine) { settle(); wipe = createWipe(phone, layers[t.key], t.kind, { ...t.opts(), from: 1 }, t.step); }
    pace(wipe.p);
    commit({ detail: null, sub: null, ask: null, edit: null, cfgDraft: null, entryDraft: null, autoDraft: null, editIds: false });
    wipe.go(0, () => { settle(); commit({ shown: null, subShown: null, topk: S.tab, under: null }); });
  }
  function hasDirty() { return dirty() || Boolean(S.cfgDraft) || Boolean(S.entryDraft) || Boolean(S.autoDraft); }
  function back() {
    if (S.menu) { closeMenu(); return true; }
    if (S.ask) { closeSure(); commit({ ask: null }); return true; }
    if (S.shade) { commit({ shade: null }); return true; }
    if (S.bind) { stepBack(); return true; }
    if (S.detail && S.open.log) { commit({ open: { ...S.open, log: false } }); return true; }
    if (S.tab === 'dash' && !S.detail && !S.sub && (S.expMetric || S.pickMetrics)) { commit({ expMetric: null, pickMetrics: false }); return true; }
    if (hasDirty()) { commit({ ask: { id: 'drop' } }); return true; }
    if (S.detail || S.sub) { closeTop(); return true; }
    if (S.tab !== 'dash') { switchTab('dash'); return true; }
    return false;
  }
  function gesture(e) {
    const boxEl = phone.getBoundingClientRect(), x0 = e.clientX - boxEl.left;
    const t = over();
    if (x0 > 24 || !t || S.bind || S.ask || S.menu || S.busy || S.shade || e.button) return;
    if (hasDirty()) { commit({ ask: { id: 'drop' } }); return; }
    const W = phone.clientWidth;
    let live = false, last = [0, performance.now()], speed = 0;
    const move = ev => {
      const dx = ev.clientX - boxEl.left - x0;
      if (!live) {
        if (dx < 8) return;
        live = true; settle(); commit({ under: S.tab, busy: true });
        wipe = createWipe(phone, layers[t.key], t.kind, { ...t.opts(), from: 1 }, t.step);
      }
      const at = clamp(dx / (W * .82), 0, 1), now = performance.now();
      speed = (at - last[0]) / Math.max(1, now - last[1]); last = [at, now];
      wipe.set(1 - at); if (t.key === 'detail' || isLaunchSub()) dock?.peek(1 - at, h(Tabs), 'tabs');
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
  function turnOver(change) {
    const el = layers[S.tab], old = shadow(el);
    if (!still()) { old.style.zIndex = 3; el.parentElement.append(old); keepScroll(el, old); }
    change(); layers[S.tab].scrollTop = 0;
    if (still()) return;
    const fresh = layers[S.tab]; fresh.style.opacity = 0;
    tween(PAGE, t => { old.style.opacity = 1 - clamp(t / .4, 0, 1); fresh.style.opacity = clamp((t - .4) / .6, 0, 1); }, () => { old.remove(); fresh.style.opacity = ''; }, ease.linear);
  }
  const tallOf = x => {
    const runCount = x.insts.filter(i => i.state === 'running').length;
    if (runCount >= 4 || x.alerts.length) return 108;
    return S.fs > 1.15 ? 176 : 160;
  };

  /* ---------- 启停与操作 ---------- */
  const turns = {}, bump = id => (turns[id] = (turns[id] || 0) + 1);
  function showAsk() {
    const boxEl = $('.inst-ask, .sure');
    boxEl?.querySelector('button')?.focus({ preventScroll: true });
    const row = boxEl?.closest('.inst'), el = layers[S.tab];
    if (!row) return;
    const overPx = midOf(row)[0] + 190 * S.fs - (phone.clientHeight - 112), from = el.scrollTop;
    if (overPx > 0) tween(TURN, p => { el.scrollTop = from + overPx * p; });
  }
  function ask(id, what) {
    const x = it(id);
    if (m().offline) { check(id); return; }
    commit({ ask: { id, what, state: x.state, busy: x.proc + x.queue }, why: { ...S.why, [id]: '' } });
    showAsk();
  }
  function check(id) {
    commit({ doing: { ...S.doing, [id]: 'check' }, why: { ...S.why, [id]: '' } });
    later(1100, () => commit({ doing: { ...S.doing, [id]: null }, why: { ...S.why, [id]: '暂时连不上，没有执行' } }));
  }
  const put = (id, patch) => { const x = it(id); if (x) Object.assign(x, patch); };
  function run(id, what) {
    if (m().offline) { check(id); return; }
    const mine = bump(id), boxObj = m(), live = () => turns[id] === mine && S.machines.includes(boxObj);
    commit({ ask: null, doing: { ...S.doing, [id]: 'check' }, why: { ...S.why, [id]: '' } });
    later(380, () => { if (live() && S.doing[id]) commit({ doing: { ...S.doing, [id]: what } }); });
    later(950, () => {
      if (!live()) return;
      if (what === 'stop' || what === 'abort') {
        put(id, { state: 'stopped', gen: null, speed: null, prompt: 0, proc: 0, queue: 0, vram: 0, ram: 0, cpu: 0, since: Data.now() });
        boxObj.gpus.forEach(g => { g.parts = g.parts.filter(p => p.id !== id); });
        if (S.focusModel === id) S.focusModel = null;
      } else {
        put(id, { state: 'starting', gen: null, speed: null, prompt: 0, proc: 0, queue: 0, startAt: Data.now(), reason: '', portInUse: false, revisionPending: false });
        boxObj.alerts = boxObj.alerts.filter(a => a.inst !== id);
      }
      S.tall = tallOf(boxObj);
      commit({ doing: { ...S.doing, [id]: null }, v: S.v + 1 });
      if (what === 'start' || what === 'restart') later(4500, () => {
        const x = it(id);
        if (live() && x?.state === 'starting') {
          put(id, { state: 'running', gen: 36, speed: 36, prompt: 180, proc: 1, vram: 8.0, ram: 3.6, cpu: 1.1, since: Data.now(), kv: .12 });
          boxObj.gpus[0]?.parts.some(p => p.id === id) || boxObj.gpus[0]?.parts.push({ id, gib: 8.0 });
          S.tall = tallOf(boxObj);
          commit({ v: S.v + 1 });
        }
      });
    });
  }
  function submitLaunch() {
    const x = m(), lf = S.launch;
    const fw = x.frameworks.find(f => f.id === lf.fwId) || x.frameworks[0];
    const pickedModel = x.models.find(md => md.path === lf.modelPath) || x.models[0];
    const tiers = pickedModel ? Data.recommendFor(fw?.id, pickedModel.path) : [];
    const tier = tiers.find(t => t.id === lf.tierId) || tiers[0];
    if (!lf.name.trim()) { snack('请填写服务名'); return; }
    if (tier?.fit === 'bad' && !lf.ignoreWarn) { snack('当前档位显存放不下，请换档位、停掉其他实例或勾选忽略警告'); return; }
    const port = lf.portMode === 'custom' ? (parseInt(lf.port, 10) || 18020) : 18010 + x.insts.length;
    const host = lf.portMode === 'custom' ? (lf.host.trim() || '127.0.0.1') : '127.0.0.1';
    const ids = lf.modelIds.split(/[,，]/).map(s => s.trim()).filter(Boolean);
    const id = lf.name.trim();
    const created = {
      id, name: id, displayName: lf.displayName.trim(), state: 'starting', fw: `${fw.framework} ${fw.version}`, fwId: fw.id,
      model: pickedModel.name, modelPath: pickedModel.path, companionPaths: [], host, port, addr: `${host}:${port}`,
      ids, rev: 1, lastHealthyRev: 0, autostart: lf.autostart, startOrder: (x.insts.length + 1) * 10,
      gen: null, speed: null, prompt: 0, proc: 0, queue: 0, vram: 0, ram: 0, cpu: 0, ttft: 720, itl: 24, noQueue: fw.framework === 'llama.cpp',
      kv: .05, kvNote: fw.framework === 'llama.cpp' ? '含留着复用的提示缓存' : '只算正在处理的请求', restarts: 0,
      startAt: Data.now(), since: Data.now(), reason: '', short: '', log: ['srv  main: starting new instance ...'],
      blocked: '', portInUse: false, args: [{ flag: '--ctx-size', value: lf.ctx || '16384' }, { flag: '--parallel', value: lf.parallel || '1' }],
      env: [{ key: 'CUDA_VISIBLE_DEVICES', value: '0' }], restartSec: 15, healthTimeoutSec: 180, apiKeyFile: '',
      revisions: [{ rev: 1, current: true, healthy: false, at: '刚刚', summary: '首次开启生产' }],
      color: `var(--c${(x.insts.length) % 12 + 1})`,
      series: new Array(Data.POINTS).fill(null),
      metrics: Object.fromEntries(['generation_speed', 'prompt_throughput', 'requests_processing', 'requests_queued', 'kv_ratio', 'ttft', 'itl', 'vram', 'memory', 'cpu'].map(k => [k, new Array(Data.POINTS).fill(null)])),
    };
    x.insts = [...x.insts, created];
    ids.forEach(mid => { if (!x.forward.models.some(z => z.id === mid)) x.forward.models.push({ id: mid, inst: id }); });
    S.sub = S.subShown = null; sink(0);
    snack(`已开启生产 ${created.displayName || created.name}`);
    openDetail(id, true, 'over');
    later(3800, () => {
      const target = it(id);
      if (target && target.state === 'starting') {
        Object.assign(target, { state: 'running', gen: 34, speed: 34, prompt: 160, proc: 1, vram: tier?.vram || 6.4, ram: tier?.ram || 2.0, cpu: 0.9, since: Data.now() });
        target.series = Data.bursts(211, 34, .65, 34);
        target.revisions[0].healthy = true;
        x.gpus[0]?.parts.push({ id, gib: target.vram });
        S.tall = tallOf(x);
        commit({ v: S.v + 1 });
      }
    });
  }
  function startAdopt(instObj) {
    const x = m();
    const task = { id: `adopt-${Date.now()}`, kind: 'adopt', title: `统一端口接过 ${instObj.addr}`, state: 'running', step: '正在重启实例并接管监听', doneMib: 50, totalMib: 100, created: Data.now() };
    x.tasks = [task, ...x.tasks];
    x.forward.listen = instObj.addr;
    x.forward.enabled = true;
    commit({ entryDraft: null });
    snack(`已发起接过地址 ${instObj.addr}`);
    later(2800, () => {
      task.state = 'done'; task.step = '接过地址已完成';
      instObj.host = '127.0.0.1'; instObj.port = 18090; instObj.addr = '127.0.0.1:18090';
      commit({});
      snack(`统一端口已接过 ${x.forward.listen}，${labelOf(instObj)} 已切至回环直连`);
    });
  }

  /* ---------- 菜单与提示条 ---------- */
  function openMenu(kind, e, data) { const boxEl = phone.getBoundingClientRect(), r = e.currentTarget.getBoundingClientRect(); commit({ menu: { kind, data, top: r.bottom - boxEl.top, bottom: boxEl.bottom - r.top, right: boxEl.right - r.right, back: e.currentTarget } }); }
  function closeMenu() { const el = $('.menu'); leave(el, [{ opacity: 1 }, { opacity: 0 }], 120); S.menu?.back?.focus?.({ preventScroll: true }); commit({ menu: null }); }
  let snackTimer = 0, undos = [];
  function snack(text, act) { clearTimeout(snackTimer); commit({ snack: { text, act, key: Math.random() } }); snackTimer = setTimeout(() => { undos = []; commit({ snack: null }); }, act ? 6500 : 3500); }
  function undoable(text, change) {
    const x = box(), was = x && { x, addrs: x.addrs, route: x.route }, prefs = S.prefs;
    change();
    undos.push({ text, revert: () => { if (was) Object.assign(was.x, { addrs: was.addrs, route: was.route }); S.prefs = prefs; } });
    snack(text, ['撤销', undo]);
  }
  function undo() { undos.pop()?.revert(); const last = undos.at(-1); if (last) snack(last.text, ['撤销', undo]); else { clearTimeout(snackTimer); commit({ snack: null }); } }

  /* ---------- 共用部件 ---------- */
  const State = ({ x }) => h('span', { class: `state ${x.state}` }, h(Shape, { state: x.state }), NAMES[x.state]);
  const layer = (key, cls, ...children) => h('div', { key, class: `layer ${cls} ${S.topk !== key && S.under !== key ? 'rest' : ''} ${S.under === key || S.busy ? 'lock' : ''}`, ref: el => { layers[key] = el; }, onScroll: e => { e.currentTarget.classList.toggle('scrolled', e.currentTarget.scrollTop > 4); sawUp(); }, tabIndex: -1, inert: S.topk !== key }, children);
  const addrState = a => ({ ok: ['running', '已连通', 'good'], never: ['stopped', '还没连上过', ''], trying: ['dots', '正在试', ''], fail: ['failed', a.reason || '连接超时', 'bad'], other: ['unavailable', '不是同一台，已停止使用', 'bad'] })[a.state];
  function Addr({ a, using, children, sub }) {
    const [shape, text, tone] = addrState(a);
    return h('li', { class: 'addr' }, h('div', null, h('b', null, a.url), h('small', { class: tone }, shape === 'dots' ? h(Icon, { name: 'dots', size: 12 }) : shape === 'running' ? h(Icon, { name: 'check', size: 12 }) : h(Shape, { state: shape }), sub || (using ? '当前使用' : text))), children);
  }
  const Fresh = ({ x }) => h('span', { class: `fresh ${x.offline ? 'late' : ''}` }, x.offline && h(Icon, { name: 'broken', size: 14 }), x.offline ? `数据停在 ${Data.clock(x.stale)}` : x.loading ? '正在连接' : '刚刚更新');
  function Head({ x }) {
    const many = S.machines.length > 1, lateFlag = x.offline;
    return h('header', { class: `mh ${many ? 'many' : ''}` },
      h('div', { class: 'mh-top' },
        h('button', { class: 'mh-name', disabled: !many, 'aria-haspopup': many ? 'menu' : undefined, onClick: e => openMenu('machines', e) }, h('span', null, x.name), many && h(Icon, { name: 'down' })),
        h(Fresh, { x })),
      h('div', null,
        h('button', { class: 'mh-route', 'aria-expanded': Boolean(S.open.addrs), onClick: () => commit({ open: { ...S.open, addrs: !S.open.addrs } }) },
          lateFlag ? ({ key: '管理密钥无效', domain: '域名没登记', old: '版本太旧', lan: '没有局域网权限' }[x.trouble] || (x.away ? '当前网络到不了' : '所有地址都连不上')) : x.loading ? '正在试 3 个地址' : ROUTES[x.addrs[x.route].kind]),
        h(Fold, { open: Boolean(S.open.addrs) }, h('ul', { class: 'addrs' }, x.addrs.map((a, i) => h(Addr, { key: a.url, a, using: !lateFlag && i === x.route }))))));
  }
  const Pill = ({ main, children, ...rest }) => h('button', { ...rest, class: `pill ${main ? 'main' : ''}` }, h('span', null, children));
  const Note = ({ tone = '', children, row }) => h('div', { class: `note ${tone}` }, children, row && h('div', { class: 'row' }, row));
  const retry = () => { snack('正在重新连接'); later(1200, () => snack(m().away ? '还是到不了，请检查网络' : '还是连不上')); };
  const trouble = (x, at) => ({
    key: ['bad', '管理密钥不对或已吊销。请在网页新建一把。', [['更换管理密钥', e => startBind('scan', 'key', e)]]],
    domain: ['', '这把管理密钥不能通过 llm.example.com 使用。请在网页给它添加这个域名。', [['重试', retry]]],
    wrong: ['bad', `这个地址连到的不是绑定的 ${x.name}，已停止使用这个地址。`, S.sub ? [] : [at !== 'detail' && ['检查地址', () => commit({ open: { ...S.open, addrs: true } })], ['绑定另一台', e => startBind('home', 'new', e)]].filter(Boolean)],
    old: ['', `请升级 ${x.name} 上的 local-llm-monitor。手机需要更新的版本。`, []],
    lan: ['', `当前网络到不了 ${x.name}。请允许访问局域网。`, [['去设置', () => snack('会打开系统的权限设置')]]],
  })[x.trouble];
  function Lost({ x, at }) {
    const lateFlag = !at && Data.now() - x.checked > 45 * 60_000;
    const T = trouble(x, at);
    return h(Fragment, null,
      h(Fold, { open: Boolean(T), snapIn: true }, T && h(Note, { tone: T[0], row: T[2].length > 0 && T[2].map(([name, fn]) => h(Pill, { key: name, onClick: fn }, name)) }, T[1])),
      h(Fold, { open: Boolean(x.offline && !T), snapIn: true }, x.offline && !T && h(Note, { tone: x.away ? '' : 'bad', row: [h(Pill, { onClick: retry }, '重试'), !x.away && at !== 'detail' && h(Pill, { onClick: () => commit({ open: { ...S.open, addrs: true } }) }, '查看地址')] }, x.away ? `当前网络到不了 ${x.name}。请连接局域网或开启 Tailscale。` : `所有地址都连不上 ${x.name}。上次连接成功是 ${Data.clock(x.stale)}。`)),
      h(Fold, { open: Boolean(lateFlag), snapIn: true }, lateFlag && h(Note, { row: [h(Pill, { onClick: () => { x.checked = Data.now(); snack(x.offline ? '检查过了，还是连不上' : '检查过了，没有新问题'); } }, '立即检查'), h(Pill, { onClick: () => snack('会打开系统的电池设置') }, '查看系统设置')] }, `上次检查是 ${ago(x.checked)}前，提醒可能不及时。`)));
  }
  const BackBar = ({ label = '返回' }) => h('div', { class: 'bar-top' }, h('button', { class: 'icon', 'aria-label': label, onClick: () => back() }, h(Icon, { name: 'left', size: 20 })));
  const Go = ({ id, name, tag, right, tone = '', onClick }) => h('button', { class: 'li go', 'data-row': id, onClick }, h('span', null, h('b', null, name), tag && h('small', null, tag)), right && h('span', { class: `right ${tone}` }, tone && h(Icon, { name: 'alert', size: 14 }), right), h(Icon, { name: 'right' }));

  /* ---------- 看板 ---------- */
  function Todo({ x }) {
    const list = alerts(), rest = S.machines.filter((_, i) => i !== S.cur), more = rest.reduce((n, y) => n + y.alerts.length, 0), other = rest.filter(y => y.alerts.length).length;
    if (!list.length && !more) return null;
    return h('div', { class: 'todo-wrap' }, h('ul', { class: 'todo', 'aria-label': '要处理的事' },
      list.map(a => {
        const tone = a.kind === 'queue' || a.kind === 'gpu' || a.kind === 'slow' ? 'warn' : 'bad';
        return h('li', { key: a.id }, h('button', { class: tone, onClick: () => (a.kind === 'gpu' ? switchTab('gpu') : openDetail(a.inst)) }, h(Icon, { name: tone === 'bad' ? 'cross' : 'alert' }), h('span', null, h('b', null, a.title), h('small', null, a.text)), h(Icon, { name: 'right' })));
      }),
      more > 0 && h('li', { class: 'quiet', key: 'more' }, h('button', { class: 'soft', onClick: e => openMenu('machines', e) }, h('span', null, `另外 ${other} 台推理机器有 ${more} 项异常`), h(Icon, { name: 'right' })))));
  }
  const total = (x, key) => x.insts.reduce((n, i) => n + (i.state === 'running' ? i[key] || 0 : 0), 0);
  function Figures({ x }) {
    const queue = total(x, 'queue'), bad = x.insts.some(i => i.queueAlert);
    return h('div', { class: 'figs' },
      h('div', null, h('span', { class: 'label' }, '总生成吞吐'), h('span', { class: 'num big' }, tok(total(x, 'gen')), h('small', null, 'tok/s'))),
      h('div', null, h('span', { class: 'label' }, '处理中'), h('span', { class: 'num' }, total(x, 'proc'))),
      h('div', { class: queue ? `hot ${bad ? 'warn' : ''}` : '' }, h('span', { class: 'label' }, '排队'), h('span', { class: 'num' }, queue)));
  }

  /** 需求一核心：流线图 + 右侧运行中模型色块栏（彻底替代 [ 32.5 刻度支架） */
  function Flow({ x }) {
    const shown = x.insts.filter(i => i.series.some(v => v !== null));
    const running = x.insts.filter(i => i.state === 'running');
    if (S.focusModel && !running.some(i => i.id === S.focusModel)) S.focusModel = null;
    const sum = shown.length > 8;
    const add = key => shown[0]?.[key]?.map((_, k) => shown.reduce((n, i) => n + (i[key]?.[k] || 0), 0));
    const lanes = sum ? [{ id: '', color: 'var(--ink)', series: add('series'), past: add('past') }] : shown;
    const scope = `${S.scene}:${S.cur}:${S.v0}:${S.range}`;
    const rangeMs = (RANGES.find(r => r[0] === S.range) || RANGES[0])[2];
    const compact = running.length >= 4 || S.tall <= 115;
    const streamH = compact ? 108 : (S.fs > 1.15 ? 176 : 160);
    const focusLane = sum && S.focusModel ? x.insts.find(i => i.id === S.focusModel) : null;
    const toggleFocus = id => commit({ focusModel: S.focusModel === id ? null : id });

    return h(Fold, { key: scope, open: shown.length > 0, cls: 'flow-fold' },
      shown.length > 0 && h('figure', { class: `stream-wrap ${running.length ? 'has-rail' : ''}` },
        h('div', { class: 'stream-main' },
          sum && h('span', { class: 'sum small' }, `${shown.length} 个实例合计`),
          h(Stream, { lanes, focusLane, height: streamH, version: scope, shift: S.shift, theme: S.dark, focusId: S.focusModel, rangeMs, label: '生成吞吐流线图' })),
        running.length > 0 && h('div', { class: 'model-rail', style: { height: `${streamH}px` } },
          !compact
            ? running.map(r => {
                const active = S.focusModel === r.id, dim = Boolean(S.focusModel) && !active;
                return h('button', {
                  key: r.id, class: `mblock ${active ? 'on' : ''} ${dim ? 'dim' : ''}`, style: { '--c': r.color },
                  'aria-pressed': active, 'aria-label': `${labelOf(r)}，${idle(r) ? '空闲' : `${tok(r.gen)} tok/s`}，点按聚焦`,
                  onClick: () => toggleFocus(r.id),
                }, h('b', null, labelOf(r)), h('span', null, idle(r) ? '空闲' : `${tok(r.gen)}/s`));
              })
            : h('button', {
                class: 'mblock-pack', 'aria-haspopup': 'menu', 'aria-label': `正在运行的 ${running.length} 个模型，点按筛选`,
                onClick: e => openMenu('running_models', e, running),
              },
                h('span', { class: `pack-grid ${running.length <= 3 ? 'one-col' : ''}` },
                  running.slice(0, running.length > 6 ? 5 : 6).map(r => h('i', {
                    key: r.id, class: `pack-tile ${S.focusModel === r.id ? 'on' : S.focusModel ? 'dim' : ''}`, style: { '--c': r.color },
                  }, labelOf(r).slice(0, running.length <= 3 ? 4 : 2))),
                  running.length > 6 && h('i', { class: 'pack-tile more' }, `+${running.length - 5}`)),
                h('small', null, `${running.length} 个运行中`)))));
  }

  /** 需求二核心：看板可自选实时指标（双列迷你折线 + 原地选择面板 + 点击展开详图） */
  function MetricsBoard({ x }) {
    const picked = Data.METRIC_ORDER.filter(id => S.metrics.includes(id));
    const focused = S.focusModel ? it(S.focusModel) : null;
    const rangeMs = (RANGES.find(r => r[0] === S.range) || RANGES[0])[2];
    const toggleMetric = id => {
      const next = S.metrics.includes(id) ? S.metrics.filter(k => k !== id) : [...S.metrics, id];
      commit({ metrics: next, expMetric: next.includes(S.expMetric) ? S.expMetric : null });
    };
    // 分成两列一行，方便在点选的这一行正下方原地展开详图
    const rows = [];
    for (let i = 0; i < picked.length; i += 2) rows.push(picked.slice(i, i + 2));

    return h('section', { class: 'mboard', 'aria-label': '实时指标' },
      h('div', { class: 'mhead-1' },
        h('h2', null, '实时指标'),
        h(Pill, { main: S.pickMetrics, 'aria-expanded': S.pickMetrics, onClick: () => commit({ pickMetrics: !S.pickMetrics }) }, S.pickMetrics ? '完成' : '选择指标')),
      h('div', { class: 'mhead-2' },
        h('div', { class: 'range-seg', role: 'group', 'aria-label': '时间范围' },
          RANGES.map(([k, name]) => h('button', { key: k, 'aria-pressed': S.range === k, onClick: () => commit({ range: k }) }, k)),
          h(Glider, { index: RANGES.findIndex(r => r[0] === S.range), count: RANGES.length, inset: 2, ms: 260, full: true })),
        focused && h('button', { class: 'focus-pill', style: { '--c': focused.color }, onClick: () => commit({ focusModel: null }) },
          h('i'), h('span', null, `只看 ${labelOf(focused)}`), h(Icon, { name: 'cross', size: 12 }))),
      h(Fold, { open: S.pickMetrics },
        h('div', { class: 'mpicker' },
          h('div', { class: 'mpicker-presets' }, Data.METRIC_PRESETS.map(p => {
            const on = p.list.length === picked.length && p.list.every(id => picked.includes(id));
            return h('button', { key: p.id, class: `chip ${on ? 'on' : ''}`, 'aria-pressed': on, onClick: () => commit({ metrics: [...p.list], expMetric: p.list.includes(S.expMetric) ? S.expMetric : null }) }, h('span', null, p.label));
          })),
          Data.METRIC_GROUPS.map(g => h('div', { key: g.id, class: 'mpicker-group' },
            h('span', { class: 'cap' }, g.label),
            h('div', { class: 'chips' }, g.items.map(id => {
              const on = S.metrics.includes(id);
              return h('button', { key: id, class: `chip ${on ? 'on' : ''}`, 'aria-pressed': on, onClick: () => toggleMetric(id) },
                h('span', null, on && h(Icon, { name: 'check', size: 12 }), Data.METRICS[id].label));
            })))))),
      picked.length > 0 && h('div', { class: 'mrows' }, rows.map((pair, rIdx) => {
        const expId = pair.find(id => id === S.expMetric);
        const expData = expId ? Data.metricSummary(x, expId, S.focusModel) : null;
        return h('div', { key: rIdx, class: 'mrow' },
          h('div', { class: 'mgrid' }, pair.map(id => {
            const d = Data.metricSummary(x, id, S.focusModel);
            const isGpuScope = ['gpu', 'power', 'temp'].includes(id);
            const active = S.expMetric === id;
            return h('button', {
              key: id, class: `mcell ${active ? 'on' : ''}`, 'aria-expanded': active,
              onClick: () => commit({ expMetric: active ? null : id }),
            },
              h('div', { class: 'mcell-k' }, h('span', null, d.def.label),
                focused && isGpuScope ? h('em', null, '整卡') : d.highest ? h('em', null, '最高') : null),
              h('div', { class: 'mcell-v' }, d.text, d.unit && h('small', null, ` ${d.unit}`)),
              h(Spark, { series: d.aggSeries, focusSeries: d.focusSeries, focusColor: focused?.color, active }));
          })),
          h(Fold, { open: Boolean(expData), cls: 'mexp-fold' }, expData && h('div', { class: 'mexp' },
            h('div', { class: 'mexp-head' },
              h('div', null, h('b', null, expData.def.label), h('small', { class: 'soft' }, expData.def.note)),
              h('button', { class: 'icon', 'aria-label': '收起指标详图', onClick: () => commit({ expMetric: null }) }, h(Icon, { name: 'cross', size: 16 }))),
            h(MetricPlot, { breakdown: expData.breakdown, unit: expData.def.unit, rangeMs }),
            h('div', { class: 'mexp-list' }, expData.breakdown.map(b => b.inst
              ? h('button', { key: b.id, class: 'mexp-row', onClick: () => openDetail(b.id) },
                  h('i', { style: { background: b.color } }),
                  h('span', null, b.name, b.tag && h('small', { class: 'soft' }, ` · ${b.tag}`)),
                  h('b', null, b.text), h(Icon, { name: 'right', size: 14, cls: 'soft' }))
              : h('div', { key: b.id, class: 'mexp-row' },
                  h('i', { style: { background: b.color } }),
                  h('span', null, b.name), h('b', null, b.text)))))));
      })));
  }

  function Glance({ x }) {
    if (!x.gpus.length) return h('p', { class: 'glance soft' }, '没有读到显卡');
    const top = x.gpus.reduce((a, b) => ((b.temp ?? -1) > (a.temp ?? -1) ? b : a)), hot = top.temp >= S.prefs.temp;
    return h('button', { class: 'glance', onClick: () => switchTab('gpu') },
      h('span', { class: hot ? 'warn' : '' }, hot && [h(Icon, { name: 'alert', size: 14 }), ' '], x.gpus.length > 1 ? `最热的是显卡 ${top.index}，` : `显卡 ${top.index}　`, h('b', null, top.temp === null ? '温度不可用' : `${Math.round(top.temp)}°C`)),
      h('span', null, '剩 ', h('b', null, gib(top.total - usedOf(top)))), h(Icon, { name: 'right' }));
  }

  const askText = (x, a) => {
    if (x.proc === null && a.what !== 'abort') return `暂时读不到请求数。${OPS[a.what]}会中断正在处理和排队的请求。`;
    const n = x.proc + x.queue, cut = n ? ` 会中断 ${n} 个请求` : '现在没有请求在处理';
    return a.what === 'abort' ? '停止加载后，这次启动会中止。' : a.what === 'stop' ? `停止 ${labelOf(x)}${n ? '' : '，'}${cut}。停止后不再接收新请求。` : `重启 ${labelOf(x)}${n ? '' : '，'}${cut}。模型重新加载期间不能使用。`;
  };
  function Row({ x }) {
    const a = S.ask?.id === x.id && !S.detail ? S.ask : null, act = S.doing[x.id], why = S.why[x.id], on = x.state === 'running', can = (on || x.state === 'starting') && m().key !== 'read';
    const read = act ? h('div', { class: 'inst-read' }, DOING[act]) : why ? h('div', { class: 'inst-read warn' }, why)
      : on ? h('div', { class: 'inst-read' },
          idle(x) ? h('span', null, '空闲') : h('span', null, h('b', null, tok(x.gen)), ' tok/s'),
          h('span', { class: x.queue ? `hot ${x.queueAlert ? 'warn' : ''}` : '' }, x.queueAlert && h(Icon, { name: 'alert', size: 13 }), `排队 ${x.queue ?? '不可用'}`),
          h('span', null, `显存 ${gib(x.vram)}`),
          x.revisionPending && h('span', { class: 'warn' }, '配置已改，重启生效'))
      : x.state === 'starting' ? h('div', { class: 'inst-read' }, `已用 ${secs(x.startAt)}，可以离开`)
      : h('div', { class: `inst-read ${x.state === 'failed' ? 'bad' : ''}` }, x.state === 'failed' ? x.short : x.reason || `停了 ${ago(x.since)}`);
    return h('li', { key: x.id, 'data-inst': x.id, class: `inst ${can ? '' : 'still'} ${m().key === 'read' ? 'ro' : ''} ${on ? '' : 'off'} ${x.state === 'starting' ? 'one' : ''} ${a ? 'asking' : ''}`, style: { '--c': x.color } },
      h('i'),
      h('button', { class: 'inst-open', 'aria-label': `${labelOf(x)}，${NAMES[x.state]}，查看详情`, onClick: () => openDetail(x.id), disabled: Boolean(a) }),
      h('div', { class: 'inst-body' },
        h('div', { class: 'inst-top' }, h('b', null, labelOf(x)), h(State, { x })),
        h(Swap, { k: a ? 'ask' : 'read' }, a
          ? h('div', { class: 'inst-ask' }, h('p', null, askText(x, a)), h('div', { class: 'row' }, h('button', { class: 'btn sm', onClick: () => commit({ ask: null }) }, '取消'), h('button', { class: 'btn main sm', onClick: () => run(x.id, a.what) }, `确认${OPS[a.what]}`)))
          : read)),
      can && h('div', { class: 'inst-ops' },
        on && h('button', { class: 'icon', 'aria-label': `重启 ${labelOf(x)}`, disabled: Boolean(act || x.blocked), onClick: () => ask(x.id, 'restart') }, h(Icon, { name: 'restart', size: 18 })),
        h('button', { class: 'icon', 'aria-label': `${on ? '停止' : '停止加载'} ${labelOf(x)}`, disabled: Boolean(act), onClick: () => ask(x.id, on ? 'stop' : 'abort') }, h(Icon, { name: 'stop', size: 18 }))));
  }
  function Dash({ x }) {
    if (x.loading) return layer('dash', '', h(Head, { x }), h('p', { class: 'empty', role: 'status' }, `正在连接 ${x.name}`));
    const find = x.insts.length > 8;
    const list = x.insts.filter(i => (!S.q || labelOf(i).toLowerCase().includes(S.q.toLowerCase())) && (!S.only || ['failed', 'disconnected', 'unavailable'].includes(i.state) || i.queueAlert));
    const runningTask = x.tasks.find(t => t.state === 'running');
    return layer('dash', x.offline ? 'late' : '',
      h(Head, { x }),
      h(Lost, { key: `${x.id}:${S.v0}`, x }),
      h(Todo, { x }),
      runningTask && h('button', { class: 'task-strip', style: { marginBottom: '14px' }, onClick: e => openSub('tasks', e) },
        h('div', { class: 'task-strip-top' }, h('b', null, runningTask.title), h('span', { class: 'small soft' }, runningTask.step)),
        h('div', { class: 'task-strip-bar' }, h(Pour, { p: runningTask.doneMib / Math.max(1, runningTask.totalMib), calm: false, tall: 20, label: runningTask.title }),
          h('span', { class: 'small soft' }, `${Math.round(runningTask.doneMib / Math.max(1, runningTask.totalMib) * 100)}%`))),
      h(Figures, { x }),
      h(Flow, { x }),
      h(MetricsBoard, { x }),
      h(Glance, { x }),
      h('div', { class: 'inst-sec-head' },
        h('h2', null, `生产实例`, x.insts.length > 0 && h('span', { class: 'soft', style: { fontWeight: 450, marginLeft: '6px' } }, `${x.insts.length}`)),
        h(Pill, { main: x.insts.length === 0 && x.key === 'full', onClick: e => openSub('launch', e) }, h(Icon, { name: 'plus', size: 13 }), '开启生产')),
      find && h('div', { class: 'search' },
        h('label', null, h(Icon, { name: 'find' }), h('input', { placeholder: '查找实例', value: S.q, 'aria-label': '查找实例', onInput: e => commit({ q: e.currentTarget.value }) })),
        h('button', { class: `btn sm ${S.only ? 'main' : ''}`, 'aria-pressed': S.only, onClick: () => commit({ only: !S.only }) }, '只看异常')),
      x.insts.length
        ? h('ul', { class: 'insts' }, list.map(i => h(Row, { x: i, key: i.id })))
        : h('div', { class: 'empty-box' },
            h('p', { class: 'soft' }, '这台推理机器还没有生产实例，可以直接在手机上安排新实例或接管已有服务。'),
            h('div', { class: 'stack' },
              h('button', { class: 'btn main wide', disabled: x.key !== 'full', onClick: e => openSub('launch', e) }, '开启生产'),
              h('button', { class: 'btn wide', disabled: x.key !== 'full', onClick: e => openSub('takeover', e) }, '接管已有服务'))),
      find && !list.length && h('p', { class: 'empty' }, '没有符合的实例'));
  }

  /* ---------- 显卡 ---------- */
  const Num = ({ label, v, unit, why }) => h('div', null, h('span', { class: 'label' }, label), v === null || v === undefined ? h('span', { class: 'num', style: { fontSize: 'calc(17 * var(--u))' } }, '不可用') : h('span', { class: 'num' }, v, h('small', null, ` ${unit}`)), why && h('span', { class: 'why' }, why));
  function Card({ g, x, one }) {
    const used = usedOf(g), hot = g.temp >= S.prefs.temp, open = one || S.open[g.id], name = id => x.insts.find(i => i.id === id);
    const full = x.key === 'full';
    const editingNote = S.edit?.what === 'gpunote' && S.edit.id === g.id;
    const body = h('div', { class: 'card-body' },
      h('div', { 'data-block': '', class: 'pair', style: one ? null : { marginTop: 0 } }, h(Num, { label: '功耗', v: Math.round(g.power), unit: 'W' }), h(Num, { label: '利用率', v: Math.round(g.util * 100), unit: '%' })),
      h('div', { 'data-block': '', class: 'vram' },
        h('div', { class: 'vram-head' }, h('b', null, '显存'), h('span', null, `${gib(used)} / ${g.total} GiB`)),
        h('div', { class: 'track' }, g.legacy ? h('span', { class: 'used', style: { flexGrow: used } }) : [g.parts.map(p => h('span', { key: p.id, style: { flexGrow: p.gib, background: name(p.id)?.color } })), h('span', { key: 'o', class: 'other', style: { flexGrow: g.other } })], h('span', { class: 'free', style: { flexGrow: Math.max(.001, g.total - used) } })),
        g.legacy ? h('p', { class: 'small soft' }, '每个实例在这张卡上占多少，现在读不到。')
          : h('div', { class: 'vram-parts' },
              g.parts.map(p => h('button', { class: 'part', key: p.id, onClick: () => openDetail(p.id) }, h('i', { style: { '--c': name(p.id)?.color } }), h('span', null, labelOf(name(p.id) || { name: p.id })), h('span', { class: 'part-num' }, gib(p.gib)), h(Icon, { name: 'right', cls: 'soft' }))),
              h('div', { class: 'part part-other', key: 'o' }, h('i'), h('span', null, '其他程序'), h('span', { class: 'part-num' }, g.other ? gib(g.other) : '不可用')),
              h('div', { class: 'part', key: 'f' }, h('i', { style: { height: '1.5px', background: 'var(--ink)' } }), h('span', null, '剩余'), h('span', { class: 'part-num' }, gib(g.total - used))))),
      g.legacy ? h('div', { class: 'plot' }, h('div', { class: 'plot-head' }, h('span', null, '最近 15 分钟'), h('span', null, '不可用')))
        : [h('div', { 'data-block': '', class: 'plot', key: 'u' }, h('div', { class: 'plot-head' }, h('span', null, '利用率'), h('span', null, '100%')), h(Line, { values: g.utils, low: 0, high: 100 })),
           h('div', { 'data-block': '', class: 'plot', key: 't' }, h('div', { class: 'plot-head' }, h('span', null, '温度'), h('span', null, '100°C')), h(Line, { values: g.temps, low: 30, high: 100, limit: S.prefs.temp }), h('div', { class: 'axis' }, h('span', null, Data.clock(Data.now() - 900_000)), h('span', null, '现在')))],
      full && h('div', { class: 'gpu-ctrl' },
        h('button', { class: 'li', role: 'switch', 'aria-checked': g.monitored !== false, onClick: () => { g.monitored = g.monitored === false; commit({}); snack(g.monitored ? `已开启显卡 ${g.index} 监控` : `已关闭显卡 ${g.index} 监控，不影响推理`); } },
          h('span', null, '监控这张显卡', h('small', null, '关闭后不计入看板显卡汇总，不影响模型使用')), h('span', { class: 'switch' })),
        h(Swap, { k: editingNote ? 'edit' : 'view' }, editingNote
          ? h(EditBox, { label: '显卡备注' })
          : h('button', { class: 'li go', onClick: () => beginEdit({ what: 'gpunote', id: g.id, text: g.note || '' }) },
              h('span', null, '备注'), h('span', { class: 'right' }, g.note || '未填写'), h(Icon, { name: 'right' })))));
    if (one) return h('section', { class: 'card' }, h('div', { class: 'card-main', 'data-block': '' }, h('h2', null, `显卡 ${g.index}`, h('span', null, g.name + (g.note ? ` · ${g.note}` : ''))), h('div', { class: 'temp' }, h('span', null, g.temp === null ? '不可用' : Math.round(g.temp), h('i', null, ' °C')), hot && h('small', null, h(Icon, { name: 'alert', size: 13 }), `超过 ${S.prefs.temp}°C`))), body);
    return h('section', { class: 'card' }, h('button', { class: 'card-head', 'aria-expanded': Boolean(open), onClick: () => commit({ open: { ...S.open, [g.id]: !open } }) }, h('span', null, h('b', null, `显卡 ${g.index}　`, h('span', { class: 'soft', style: { fontWeight: 450 } }, g.name)), h('small', null, h('span', { class: hot ? 'warn' : '' }, hot && h(Icon, { name: 'alert', size: 12 }), g.temp === null ? '温度不可用' : `${Math.round(g.temp)}°C`), h('span', null, `${Math.round(g.power)} W`), h('span', null, pct(g.util)), h('span', null, `${Math.round(used)} / ${g.total} GiB`))), h('span', { class: 'turn', style: { flex: 'none' } }, h(Icon, { name: 'down' }))), h(Fold, { open: Boolean(open) }, body));
  }
  const Gpus = ({ x }) => layer('gpu', x.offline ? 'late' : '', h(Head, { x }), h(Lost, { key: `g-${x.id}:${S.v0}`, x, at: 'gpu' }),
    x.loading ? h('p', { class: 'empty' }, `正在连接 ${x.name}`) : x.gpus.length ? x.gpus.map(g => h(Card, { key: g.id, g, x, one: x.gpus.length === 1 })) : h('p', { class: 'empty' }, '没有读到显卡'),
    x.hostSpec && h('section', { class: 'section host-spec' },
      h('div', { class: 'sec-head' }, h('h2', { class: 'cap' }, '推理机器硬件'), x.key === 'full' && h(Pill, { onClick: () => { x.hostSpec.probedAt = '刚刚'; commit({}); snack('已重新探测推理机器硬件'); } }, '重新探测')),
      h('dl', { class: 'facts', style: { marginTop: '8px' } },
        [['处理器', `${x.hostSpec.cpu}（${x.hostSpec.cores} 核 / ${x.hostSpec.threads} 线程）`], ['物理内存', `${x.hostSpec.memUsed.toFixed(1)} / ${x.hostSpec.memTotal} GiB`], ['上次探测', x.hostSpec.probedAt]].map(([k, v]) => h('div', { key: k }, h('dt', null, k), h('dd', null, v))))));

  /* ---------- 日志箱与升级版实例详情（概览 / 配置） ---------- */
  function LogBox({ lines, open }) {
    const pre = useRef(null), runAnim = useRef(null), shortH = useRef(0), openRef = useRef(open);
    const [full, setFull] = useState(open);
    openRef.current = open;
    const showFull = open || full;
    useLayoutEffect(() => {
      const el = pre.current; if (!el) return;
      if (!showFull) { shortH.current = el.offsetHeight; return; }
      if (open && !full) setFull(true);
      const paintBox = p => {
        if (!pre.current) return;
        pre.current.style.height = p >= 1 && openRef.current ? '' : `${mix(shortH.current || 120, 260, p)}px`;
        pre.current.style.overflow = p >= 1 && openRef.current ? '' : 'hidden';
        pre.current.scrollTop = pre.current.scrollHeight;
      };
      runAnim.current ??= value(open ? 0 : 1, paintBox);
      paintBox(runAnim.current.now);
      if (runAnim.current.goal !== (open ? 1 : 0)) runAnim.current.go(open ? 1 : 0, TURN, () => {
        if (!pre.current) return;
        pre.current.style.height = pre.current.style.overflow = '';
        if (openRef.current) pre.current.scrollTop = pre.current.scrollHeight; else setFull(false);
      });
    }, [open, showFull]);
    useEffect(() => () => runAnim.current?.stop(), []);
    return h('pre', { class: `log ${open ? 'long' : ''}`, ref: pre }, (showFull ? lines : lines.slice(-5)).join('\n'));
  }

  function Detail() {
    const x = it(S.shown), mach = m();
    if (!x) return layer('detail', '');
    const on = x.state === 'running', bad = x.state === 'failed', full = mach.key === 'full', why = S.why[x.id];
    const hist = x.series.some(v => v !== null), logOpen = Boolean(S.open.log);
    const scope = `${S.scene}:${S.cur}:${S.v0}:${x.id}`;
    const editingName = S.edit?.what === 'rename' && S.edit.id === x.id;
    const cfg = S.cfgDraft || { host: x.host, port: String(x.port), fwId: x.fwId, modelPath: x.modelPath, autostart: x.autostart, args: x.args.map(a => ({ ...a })), env: x.env.map(e => ({ ...e })), restartSec: String(x.restartSec), showMore: false, addingArg: false };
    const patchCfg = p => commit({ cfgDraft: { ...cfg, ...p } });
    const [idsText, setIdsText] = useState((x.ids || []).join(', '));
    const [newFlag, setNewFlag] = useState('--cache-type-k');
    const [newFlagVal, setNewFlagVal] = useState('q8_0');

    const goEditPort = () => {
      commit({ detailTab: 'cfg' });
      later(280, () => {
        const el = $('[data-port-input]');
        el?.scrollIntoView?.({ block: 'center' });
        el?.focus({ preventScroll: true });
      });
    };
    const saveIds = e => {
      e.preventDefault();
      const next = idsText.split(/[,，]/).map(s => s.trim()).filter(Boolean);
      x.ids = next;
      mach.forward.models = [...mach.forward.models.filter(md => md.inst !== x.id), ...next.map(id => ({ id, inst: x.id }))];
      commit({ editIds: false });
      snack(next.length ? '模型标识已保存，立即生效' : '已清空模型标识，现在只能直连访问');
    };

    const estVram = Math.max(4, (x.vram || 8.5) + ((parseInt(cfg.args.find(a => a.flag === '--ctx-size')?.value, 10) || 32768) - 32768) / 16384 * 2.1);
    const estFit = estVram <= 22;
    const cmdText = `${x.fw.split(' ')[0].toLowerCase()} --model ${cfg.modelPath} --host ${cfg.host} --port ${cfg.port} ${cfg.args.map(a => (a.value ? `${a.flag} ${a.value}` : a.flag)).join(' ')}`;

    return layer('detail', mach.offline ? 'late' : '',
      h('div', { class: 'bar-top' },
        h('button', { class: 'icon', 'aria-label': '返回', onClick: () => back() }, h(Icon, { name: 'left', size: 20 })),
        mach.offline && h(Fresh, { x: mach })),
      h(Lost, { key: scope, x: mach, at: 'detail' }),
      h('div', { class: 'd-head' },
        h(Swap, { k: editingName ? 'edit' : 'view' }, editingName
          ? h(EditBox, { label: '显示名称' })
          : h('div', { class: 'd-title-row' },
              h('h1', null, labelOf(x)),
              full && h('button', { class: 'icon', 'aria-label': '修改显示名称', onClick: () => beginEdit({ what: 'rename', id: x.id, text: x.displayName || x.name }) }, h(Icon, { name: 'edit', size: 17 })))),
        h('div', { class: 'd-sub' },
          h(State, { x }),
          on && h('span', { class: 'small soft' }, `　${ago(x.since)}`),
          x.state === 'starting' && h('span', { class: 'small soft' }, `　已用 ${secs(x.startAt)}，可以离开`),
          x.revisionPending && h('span', { class: 'badge warn' }, '配置已改，重启生效'))),
      h('div', { class: 'seg-bar' },
        h('button', { 'aria-selected': S.detailTab === 'over', onClick: () => commit({ detailTab: 'over' }) }, '概览'),
        h('button', { 'aria-selected': S.detailTab === 'cfg', onClick: () => commit({ detailTab: 'cfg' }) }, '配置与修订'),
        h(Glider, { index: S.detailTab === 'over' ? 0 : 1, count: 2, ms: 260, full: true })),
      why && h('p', { class: 'warn', style: { marginTop: '10px' }, role: 'status' }, why),
      h(Swap, { k: S.detailTab }, S.detailTab === 'over'
        ? h('div', null,
            h(Fold, { key: `fail-${scope}`, open: bad, snapIn: true, cls: 'fail-fold' }, bad && h(Fragment, null,
              h('div', { class: 'fail', role: 'alert' }, x.reason),
              x.portInUse && full && h('div', { class: 'row-pills', style: { marginTop: '6px' } },
                h(Pill, { main: true, onClick: () => commit({ ask: { id: 'changeport', instId: x.id, start: true } }) }, '换回环空闲端口并启动'),
                h(Pill, { onClick: goEditPort }, '手动改端口')),
              x.log.length > 0 && h(LogBox, { lines: x.log, open: logOpen }),
              x.log.length > 0 && h(Pill, { 'aria-expanded': logOpen, onClick: () => commit({ open: { ...S.open, log: !logOpen } }) }, logOpen ? '只看最后 5 行' : '查看最近 200 行'))),
            x.blocked && h(Note, null, `${on ? '现在能继续用，停下后不能再启动' : '暂时不能启动'}。${x.blocked}。`),
            h(Fold, { key: `hist-${scope}`, open: hist, cls: 'hist-fold' }, hist && h(Fragment, null,
              h(Ribbon, { series: x.series, color: x.color, live: on, version: S.v0 + S.shift }),
              h('p', { class: 'd-cap' }, '最近 15 分钟的生成吞吐'),
              h('div', { class: 'pair' },
                h(Num, { label: '首 token 延迟', v: on ? ms(x.ttft).split(' ')[0] : null, unit: ms(x.ttft).split(' ')[1], why: x.noQueue ? '不含排队时间' : '含排队时间' }),
                h(Num, { label: 'KV 缓存占用', v: on ? Math.round(x.kv * 100) : null, unit: '%', why: x.kvNote }),
                h(Num, { label: '生成速度', v: on && x.speed ? x.speed.toFixed(1) : null, unit: 'tok/s' }),
                h(Num, { label: 'token 间隔', v: on ? x.itl : null, unit: 'ms', why: x.itlNote || undefined })))),
            h('section', { class: 'section' },
              h('h2', { class: 'cap' }, '访问与端口'),
              h('div', { class: 'kv-block' },
                h('div', { class: 'kv-head' }, h('span', { class: 'soft' }, '模型标识（统一端口转发用）'), full && h(Pill, { onClick: () => { setIdsText((x.ids || []).join(', ')); commit({ editIds: !S.editIds }); } }, S.editIds ? '取消' : '编辑')),
                h(Swap, { k: S.editIds ? 'edit' : 'view' }, S.editIds
                  ? h('form', { class: 'inline-form', onSubmit: saveIds },
                      h('input', { class: 'text mono', value: idsText, placeholder: '多个标识用逗号隔开', onInput: e => setIdsText(e.currentTarget.value) }),
                      h('div', { class: 'row-end' }, h(Pill, { main: true, type: 'submit' }, '保存并立即生效')))
                  : h('div', { class: 'id-chips' }, x.ids?.length ? x.ids.map(id => h('span', { key: id, class: 'badge neutral mono' }, id)) : h('span', { class: 'small soft' }, '未挂到统一端口')))),
              h('div', { class: 'kv-block' },
                h('div', { class: 'kv-head' }, h('span', { class: 'soft' }, '直连地址'), h('code', { class: 'mono' }, x.addr)),
                full && h('div', { class: 'row-pills' },
                  h(Pill, { onClick: goEditPort }, '改端口'),
                  h(Pill, { onClick: () => commit({ ask: { id: 'changeport', instId: x.id, start: on } }) }, '换回环空闲端口'),
                  x.host !== '127.0.0.1' && on && h(Pill, { onClick: () => commit({ ask: { id: 'adopt', instId: x.id } }) }, '由统一端口接过')))),
            !bad && x.log.length > 0 && h('section', { class: 'section' },
              h('div', { class: 'sec-head' }, h('h2', { class: 'cap' }, '运行日志'), h(Pill, { 'aria-expanded': logOpen, onClick: () => commit({ open: { ...S.open, log: !logOpen } }) }, logOpen ? '收起日志' : '查看最近 200 行')),
              h(Fold, { open: logOpen }, h(LogBox, { lines: x.log, open: true }))),
            h('dl', { class: 'facts' }, h('h2', null, '基本信息'),
              [['服务名', x.name], ['框架版本', x.fw], ['模型权重', x.model], ['修订', `#${x.rev}`], ['重启次数', `${x.restarts} 次`], ['开机自启', x.autostart ? `已开启（顺位 #${Math.max(1, mach.insts.filter(z => z.autostart).indexOf(x) + 1)}）` : '手动启动']].map(([k, v]) => h('div', { key: k }, h('dt', null, k), h('dd', null, v)))))
        : !full
          ? h('div', { class: 'gate' }, h(Note, { row: h(Pill, { main: true, onClick: e => startBind('scan', 'key', e) }, '更换管理密钥') }, '修改配置、端口、参数与回退修订需要「完全」权限的管理密钥。'))
          : h('div', { class: 'cfg-page' },
              h('section', { class: 'section' },
                h('h2', { class: 'cap' }, '直连地址与端口'),
                h('div', { class: 'port-pair', style: { marginTop: '10px' } },
                  h('label', { class: 'field-sm' }, h('span', null, '监听地址'),
                    h('input', { class: 'text mono', value: cfg.host, onInput: e => patchCfg({ host: e.currentTarget.value }) })),
                  h('label', { class: 'field-sm' }, h('span', null, '监听端口'),
                    h('input', { class: 'text mono', 'data-port-input': '1', inputMode: 'numeric', value: cfg.port, onInput: e => patchCfg({ port: e.currentTarget.value }) }))),
                h('p', { class: 'small soft', style: { marginTop: '6px' } }, '改完后点底部「保存并重启」生效；想自动分配回环空闲端口请到概览点「换回环空闲端口」。')),
              h('section', { class: 'section' },
                h('h2', { class: 'cap' }, '框架与模型权重'),
                h('label', { class: 'field' }, h('span', null, '框架版本'),
                  h('select', { class: 'text', value: cfg.fwId, onChange: e => patchCfg({ fwId: e.currentTarget.value }) },
                    mach.frameworks.map(f => h('option', { key: f.id, value: f.id }, `${f.framework} ${f.version}`)))),
                h('label', { class: 'field' }, h('span', null, '模型权重'),
                  h('select', { class: 'text mono', value: cfg.modelPath, onChange: e => patchCfg({ modelPath: e.currentTarget.value }) },
                    mach.models.filter(md => md.role !== '配套权重').map(md => h('option', { key: md.path, value: md.path }, md.name)))),
                h('button', { class: 'li', style: { marginTop: '6px' }, role: 'switch', 'aria-checked': cfg.autostart, onClick: () => patchCfg({ autostart: !cfg.autostart }) },
                  h('span', null, '开机自启'), h('span', { class: 'switch' }))),
              h('section', { class: 'section' },
                h('div', { class: 'sec-head' }, h('h2', { class: 'cap' }, '启动参数'), h(Pill, { onClick: () => patchCfg({ addingArg: !cfg.addingArg }) }, cfg.addingArg ? '取消' : '添加参数')),
                h('div', { class: 'est-bar' },
                  h('span', null, `预计显存 ${estVram.toFixed(1)} GiB`),
                  h('span', { class: `badge ${estFit ? 'good' : 'bad'}` }, estFit ? '放得下' : '显存不足')),
                h(Fold, { open: Boolean(cfg.addingArg) },
                  h('div', { class: 'inline-form' },
                    h('label', { class: 'field-sm' }, h('span', null, '从参数目录选择'),
                      h('select', { class: 'text mono', value: newFlag, onChange: e => setNewFlag(e.currentTarget.value) },
                        Data.PARAM_CATALOG.map(p => h('option', { key: p.flag, value: p.flag }, `${p.flag} · ${p.desc}`)))),
                    h('label', { class: 'field-sm' }, h('span', null, '参数值（开关可留空）'),
                      h('input', { class: 'text mono', value: newFlagVal, onInput: e => setNewFlagVal(e.currentTarget.value) })),
                    h('div', { class: 'row-end' }, h(Pill, { main: true, onClick: () => { patchCfg({ args: [...cfg.args, { flag: newFlag, value: newFlagVal.trim() }], addingArg: false }); snack(`已添加 ${newFlag}`); } }, '加入列表')))),
                h('div', { class: 'arg-list' }, cfg.args.map((a, idx) => h('div', { key: `${a.flag}-${idx}`, class: 'arg-row' },
                  h('code', { class: 'mono' }, a.flag),
                  h('input', { class: 'text mono', value: a.value, placeholder: '开关', 'aria-label': `${a.flag} 的值`, onInput: e => patchCfg({ args: cfg.args.map((z, k) => (k === idx ? { ...z, value: e.currentTarget.value } : z)) }) }),
                  h('button', { class: 'icon', 'aria-label': `删除 ${a.flag}`, onClick: () => patchCfg({ args: cfg.args.filter((_, k) => k !== idx) }) }, h(Icon, { name: 'cross', size: 15 })))))),
              h('section', { class: 'section' },
                h('button', { class: 'li go', 'aria-expanded': Boolean(cfg.showMore), onClick: () => patchCfg({ showMore: !cfg.showMore }) },
                  h('span', null, h('b', null, '环境变量与启动命令预览')), h(Icon, { name: 'down' })),
                h(Fold, { open: Boolean(cfg.showMore) },
                  h('div', { class: 'fold-pad' },
                    h('p', { class: 'small soft' }, S.cfgDraft ? '修改后的预览命令（未保存）' : '当前已保存的启动命令'),
                    h('pre', { class: 'cmd-box' }, cmdText)))),
              h('section', { class: 'section' },
                h('div', { class: 'sec-head' }, h('h2', { class: 'cap' }, '修订历史'),
                  x.lastHealthyRev && x.lastHealthyRev !== x.rev && h(Pill, { onClick: () => commit({ ask: { id: 'rollback_healthy', instId: x.id } }) }, '回退到最近成功并启动')),
                h('div', { class: 'list' }, x.revisions.map(rv => h('div', { key: rv.rev, class: 'li' },
                  h('span', null,
                    h('b', null, `#${rv.rev} `, rv.current && h('span', { class: 'badge accent' }, '当前'), ' ', rv.healthy && h('span', { class: 'badge good' }, '曾启动成功')),
                    h('small', null, `${rv.at} · ${rv.summary}`)),
                  !rv.current && h(Pill, { onClick: () => { x.rev = rv.rev; x.revisionPending = on; commit({ cfgDraft: null }); snack(`已回退到修订 #${rv.rev}（仅保存）`); } }, '回退'))))),
              h('section', { class: 'section' },
                h('button', { class: 'btn danger wide', onClick: () => commit({ ask: { id: 'delete_inst', instId: x.id } }) }, '删除生产实例')))));
  }

  /* ---------- 设置（延续清爽三组 + 看板指标默认组合入口） ---------- */
  const KINDS = [['failed', '启动失败'], ['crash', '反复崩溃'], ['exited', '意外退出'], ['queue', '排队'], ['slow', '首 token 延迟变慢'], ['hot', '显卡过热'], ['lost', '连不上推理机器']];
  const box = () => S.machines.find(y => y.id === S.subShown?.id);
  const late = y => Data.now() - y.checked > 45 * 60_000;
  const woes = y => [y.trouble === 'wrong' && '地址连错机器', y.trouble === 'key' && '管理密钥失效', y.trouble === 'old' && '版本太旧', y.offline && !['key', 'old'].includes(y.trouble) && '连不上'].filter(Boolean);
  const nextTheme = now => { const same = sys.matches ? 'dark' : 'light', other = sys.matches ? 'light' : 'dark'; return now === 'auto' ? other : now === other ? same : 'auto'; };
  const LOOKS = { auto: '跟随系统', light: '浅色', dark: '深色' };
  function Look() {
    return h('button', { class: 'look', 'data-look': S.theme, 'aria-label': `外观：${LOOKS[S.theme]}，点一下换成${LOOKS[nextTheme(S.theme)]}`, onClick: e => setTheme(nextTheme(S.theme), e) }, h('span', null, LOOKS[S.theme]),
      h('svg', { class: 'theme-ico', width: 20, height: 20, viewBox: '0 0 20 20', 'aria-hidden': 'true' }, h('mask', { id: 'look-mask', maskUnits: 'userSpaceOnUse', x: 0, y: 0, width: 20, height: 20 }, h('rect', { width: 20, height: 20, fill: '#fff' }), h('circle', { class: 'bite', cx: 10, cy: 10, r: 6.4, fill: '#000' }), h('path', { class: 'half', d: 'M10 4.6A5.4 5.4 0 0 0 10 15.4Z', fill: '#000' })),
        h('g', { mask: 'url(#look-mask)' }, h('circle', { class: 'core', cx: 10, cy: 10, r: 7, fill: 'currentColor' })), h('g', { class: 'rays', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round' }, Array.from({ length: 8 }, (_, i) => h('path', { key: i, d: 'M10 1.9V3.6', transform: `rotate(${i * 45} 10 10)` })))));
  }
  function Settings() {
    const off = KINDS.filter(([k]) => !S.prefs[k]).length, slow = S.machines.filter(late).length;
    const notes = S.noPerm ? ['通知权限没开', 'warn'] : slow ? [S.machines.length > 1 ? `${slow} 台超过 45 分钟没检查` : '超过 45 分钟没检查', 'warn'] : [off === KINDS.length ? '全部关闭' : off ? `关了 ${off} 种` : ''];
    return layer('set', '', h('div', { class: 'page-top' }, h('h1', null, '设置'), h(Look)),
      h('section', { class: 'section', 'data-step': 1 }, h('div', { class: 'sec-head' }, h('h2', { class: 'cap' }, '推理机器'), h(Pill, { onClick: e => startBind('home', 'new', e) }, '绑定另一台')),
        h('div', { class: 'list' }, S.machines.map((y, i) => { const bad = woes(y); return h(Go, { key: y.id, id: y.id, name: y.name, tag: S.machines.length > 1 && i === S.cur && '看板正在看', right: bad.length ? bad[0] : `${y.addrs.length} 个地址`, tone: bad.length ? 'bad' : '', onClick: e => openSub('box', e, y.id) }); }))),
      h('section', { class: 'section', 'data-step': 2 }, h('h2', { class: 'cap' }, '通用'),
        h('div', { class: 'list' },
          h(Go, { id: 'notes', name: '通知', right: notes[0], tone: notes[1], onClick: e => openSub('notes', e) }),
          h(Go, { id: 'dash-metrics', name: '看板指标默认组合', right: `已选 ${S.metrics.length} / 13 项`, onClick: () => { commit({ pickMetrics: true }); switchTab('dash'); } }))),
      h('section', { class: 'section', 'data-step': 3 }, h('h2', { class: 'cap' }, '关于'),
        h('div', { class: 'list' }, h('div', { class: 'li about' }, h('b', null, 'local-llm-monitor'), h('span', { class: 'right' }, S.ver)), h(Update))));
  }

  /* ---------- 原位编辑框（地址、温度、显卡备注、实例改名） ---------- */
  const addrKeys = new WeakMap(); let addrSeq = 0;
  const addrKey = a => { let k = addrKeys.get(a); if (!k) addrKeys.set(a, k = ++addrSeq); return k; };
  const setAddrs = list => { const x = box(), using = x.addrs[x.route]?.url; x.addrs = list; x.route = Math.max(0, list.findIndex(a => a.url === using)); };
  const beginEdit = edit => { if (S.edit && dirty()) { snack('先保存或取消正在改的这一项'); return; } commit({ edit: { ...edit, was: edit.text, err: '' } }); const el = $('.editing input'); el?.focus({ preventScroll: true }); el?.setSelectionRange?.(el.value.length, el.value.length); };
  function dirty() { return Boolean(S.edit) && S.edit.text !== S.edit.was; }
  function saveEdit(e) {
    e?.preventDefault();
    const { what, i, id, text } = S.edit, trimmed = text.trim();
    if (!dirty() && what !== 'new') { commit({ edit: null }); return; }
    if (what === 'rename') { const target = it(id); if (target) { target.displayName = trimmed === target.name ? '' : trimmed; commit({ edit: null }); snack(trimmed ? `已改名为「${trimmed}」` : `已恢复成 ${target.name}`); } return; }
    if (what === 'gpunote') { const g = m().gpus.find(z => z.id === id); if (g) { g.note = trimmed; commit({ edit: null }); snack('显卡备注已保存'); } return; }
    if (what === 'temp') { const n = Math.round(+text); if (!(n >= 50 && n <= 110)) { commit({ edit: { ...S.edit, err: '填 50 到 110 之间的数' } }); return; } undoable(`提醒温度改成 ${n}°C`, () => { S.prefs = { ...S.prefs, temp: n }; S.edit = null; }); return; }
    const url = trimmed.replace(/\/$/, ''), list = box()?.addrs;
    if (!/^https?:\/\/[^/\s.:]+[^/\s]*$/.test(url)) { commit({ edit: { ...S.edit, err: '要写成 https://地址:端口 或 https://域名' } }); return; }
    if (list.some((a, k) => a.url === url && !(what === 'addr' && k === i))) { commit({ edit: { ...S.edit, err: '已经有这个地址了' } }); return; }
    const one = { url, kind: /\/\/100\./.test(url) ? 'ts' : /\/\/192\.168\.|\/\/10\./.test(url) ? 'lan' : 'domain', state: 'trying' };
    if (what === 'addr') addrKeys.set(one, addrKey(list[i]));
    undoable(what === 'new' ? '已添加地址' : '已改地址', () => { setAddrs(what === 'new' ? [...list, one] : list.map((a, k) => (k === i ? one : a))); S.edit = null; });
    later(1200, () => { if (one.state === 'trying') { one.state = 'never'; paint(); } });
  }
  function EditBox({ label, mode }) {
    const kept = useRef(S.edit);
    if (S.edit) kept.current = S.edit;
    const ed = S.edit || kept.current || { text: '', err: '' };
    return h('form', { class: 'editing', onSubmit: saveEdit },
      h('input', { class: 'text', value: ed.text, 'aria-label': label, 'aria-invalid': Boolean(ed.err), inputMode: mode, enterKeyHint: 'done', autoCapitalize: 'off', spellcheck: false, onInput: e => commit({ edit: { ...S.edit, text: e.currentTarget.value, err: '' } }) }),
      ed.err && h('span', { class: 'err', role: 'alert' }, h(Icon, { name: 'cross', size: 12 }), ed.err),
      h('div', { class: 'row' }, h(Pill, { type: 'button', onClick: () => commit({ edit: null }) }, '取消'), h(Pill, { main: true }, '保存')));
  }
  function BoxPage() {
    const x = box(), t = x && trouble(x), ed = S.edit;
    if (!x) return layer('sub', 'sub');
    return layer('sub', 'sub', h(BackBar, { label: '返回设置' }), h('h1', null, x.name),
      h('p', { class: 'small soft', style: { marginTop: '4px' } }, `${{ read: '只读', full: '完全' }[x.key] || '看和启停'} · ${x.version}`, late(x) && h('span', { class: 'warn' }, `，${ago(x.checked)}没检查`)),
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
    return layer('sub', 'sub', h(BackBar, { label: '返回设置' }), h('h1', null, '通知'), h('p', { class: 'small soft', style: { marginTop: '4px' } }, '所有推理机器共用'),
      S.noPerm && h(Note, { row: h(Pill, { onClick: () => { commit({ noPerm: false }); snack('会打开系统的通知设置'); } }, '去设置') }, '系统没有允许这个软件发通知，下面的开关暂时不起作用。'),
      h('div', { class: 'list', style: { marginTop: '20px' } }, KINDS.map(([k, name]) => h(Fragment, { key: k }, h('button', { class: 'li', role: 'switch', 'aria-checked': S.prefs[k], onClick: () => toggle(k, name) }, h('span', null, name), h('span', { class: 'switch' })),
        k === 'hot' && h(Swap, { k: S.edit?.what === 'temp' ? 'edit' : 'view' }, S.edit?.what === 'temp' ? h('div', { class: 'li temp-edit' }, h(EditBox, { label: '提醒温度，°C', mode: 'numeric' })) : h('button', { class: 'li sub-li', disabled: !S.prefs.hot, onClick: () => beginEdit({ what: 'temp', text: String(S.prefs.temp) }) }, h('span', null, '提醒温度', h(Fold, { open: !S.prefs.hot, cls: 'hot-hint' }, h('small', null, '打开「显卡过热」后才能改'))), h('span', { class: 'right' }, `${S.prefs.temp}°C`)))))));
  }

  /* ---------- 检查更新 ---------- */
  const setUp = patch => commit({ up: { ...S.up, ...patch } });
  let upRun = 0;
  const upLater = (ms, fn) => { const mine = upRun; later(ms, () => { if (mine === upRun) fn(); }); };
  const goUp = patch => { upRun++; setUp(patch); };
  function checkUp() {
    goUp({ st: 'checking' });
    upLater(700, () => { if (S.net === 'off') goUp({ st: 'error', why: 'offline' }); else if (S.ver === NEW.v) { goUp({ st: 'latest' }); upLater(3000, () => goUp({ st: 'idle' })); } else goUp({ st: 'new' }); });
  }
  function download() { goUp({ st: 'load', got: S.up.got || 0 }); tickLoad(); }
  function tickLoad() {
    upLater(120, () => {
      const got = Math.min(NEW.size, S.up.got + .32);
      if (got < NEW.size) { setUp({ got }); tickLoad(); return; }
      goUp({ st: 'ready', got: 0 });
    });
  }
  function Update() {
    const u = S.up, busy = ['checking', 'load'].includes(u.st), p = Math.floor((u.got || 0) / NEW.size * 100);
    const [left, right] = u.st === 'new' ? [h('b', { class: 'up-ver' }, NEW.v), h(Pill, { main: true, onClick: download }, '下载安装')]
      : u.st === 'load' ? [h('b', { class: 'up-ver' }, NEW.v), h('span', { class: 'up-load' }, h(Pour, { p: (u.got || 0) / NEW.size, calm: false, label: '下载进度' }), h('span', null, `${p}%`))]
      : u.st === 'ready' ? [h('b', { class: 'up-ver' }, NEW.v), h(Pill, { main: true, onClick: () => { S.ver = NEW.v; goUp({ st: 'idle' }); snack(`已更新到 ${NEW.v}`); } }, '安装')] : [];
    return h('div', { class: 'up', 'data-row': 'up' }, h('button', { class: 'li go', disabled: busy, onClick: checkUp }, h('span', null, h('b', null, '检查更新')), u.st === 'checking' ? h('span', { class: 'right' }, '正在检查') : u.st === 'latest' ? h('span', { class: 'right good' }, h(Icon, { name: 'check', size: 14 }), '已是最新') : null),
      h(Fold, { open: Boolean(left) }, h('div', { class: 'up-more' }, left, h('span', { class: `up-act ${u.st === 'load' ? 'wide' : ''}` }, right))));
  }

  /* ---------- 绑定（推荐完全权限） ---------- */
  const startBind = (step, why, e) => {
    const from = !S.sub && $('.dock'), boxEl = phone.getBoundingClientRect(), r = e?.currentTarget?.getBoundingClientRect?.();
    if (from) leave(from, [{ opacity: 1 }, { opacity: 0 }], 120);
    S.bindFrom = why; S.bindAt = r && [r.top + r.height / 2 - boxEl.top, r.left + r.width / 2 - boxEl.left];
    commit({ bind: { step, trying: 3, done: step === 'verify', key: 'full' }, menu: null, snack: null });
    if (step === 'scan') later(1800, () => { if (S.bind?.step === 'scan') commit({ bind: { step: why === 'key' ? 'update' : 'verify', done: true, key: 'full' } }); });
  };
  const stepBack = () => { if (S.machines.length) commit({ bind: null }); else commit({ bind: { step: 'home' } }); };
  function Bind() {
    const b = S.bind, name = S.machines.length ? 'nas-lab' : 'home-linux';
    const addrs = [{ url: 'https://192.168.1.20:8766', kind: 'lan', state: 'ok' }, { url: 'https://100.64.0.10:8766', kind: 'ts', state: 'ok' }, { url: 'https://llm.example.com', kind: 'domain', state: 'never' }];
    const top = title => h(Fragment, null, h('div', { class: 'bar-top' }, (b.step !== 'home' || S.machines.length > 0) && h('button', { class: 'icon', 'aria-label': '返回', onClick: stepBack }, h(Icon, { name: 'left', size: 20 }))), h('h1', { style: { marginTop: '4px' } }, title));
    const finish = () => {
      if (b.step === 'update') { if (m()) m().key = 'full'; commit({ bind: null }); snack('已更换为「完全」权限管理密钥'); return; }
      const fresh = S.machines.length ? Data.home() : Data.dailyThree();
      fresh.key = b.key || 'full';
      S.machines = [...S.machines, fresh]; S.cur = S.machines.length - 1; S.tall = tallOf(fresh);
      commit({ bind: null, tab: 'dash', topk: 'dash', sub: null, subShown: null });
    };
    const keyDesc = { full: '完全（推荐 · 可看状态、启停并管理实例、端口与模型）', operate: '看和启停', read: '只读' }[b.key || 'full'];
    const sendManual = e => {
      e.preventDefault();
      const f = new FormData(e.currentTarget), url = f.get('url').trim(), key = f.get('key').trim(), err = {};
      if (!/^https?:\/\/[^/\s]+$/.test(url)) err.url = '要写成 http://地址:端口 或 https://域名';
      if (!key) err.key = '请填写管理密钥';
      else if (!key.startsWith('llmon_')) err.key = '管理密钥不对或已吊销。请在网页新建一把。';
      if (Object.keys(err).length) { commit({ bind: { ...b, err } }); return; }
      commit({ bind: { ...b, err: null, fail: '', wait: true } });
      later(900, () => { if (S.bind?.wait) commit({ bind: { step: 'verify', done: true, key: 'full' } }); });
    };
    return h('div', { key: 'bind', class: 'layer bind', style: { zIndex: 8 }, ref: el => { layers.bind = el; } },
      b.step === 'home' ? [top('绑定推理机器'), h('p', { class: 'soft', style: { marginTop: '12px' } }, '请在推理机器的网页新建管理密钥（推荐选择「完全」权限），再用手机扫描二维码。'), h('div', { class: 'stack' }, h('button', { class: 'btn main wide', onClick: () => startBind('scan', S.bindFrom) }, '扫码绑定'), h('button', { class: 'btn wide', onClick: () => commit({ bind: { step: 'manual' } }) }, '手动填写'))]
      : b.step === 'scan' ? [top('扫描二维码'), h('div', { class: 'finder' }, h('div', { class: 'hole' })), h('p', { class: 'soft' }, '正在识别网页上的绑定二维码…')]
      : b.step === 'manual' ? [top('手动填写'),
          h('form', { onSubmit: sendManual, style: { marginTop: '12px' } },
            h('label', { class: 'field' }, h('span', null, '管理 API 地址'), h('input', { class: 'text', name: 'url', placeholder: 'https://llm.example.com', autoCapitalize: 'off', spellcheck: false }), b.err?.url && h('span', { class: 'err' }, h(Icon, { name: 'cross', size: 12 }), b.err.url)),
            h('label', { class: 'field' }, h('span', null, '管理密钥'), h('input', { class: 'text', name: 'key', type: 'password', placeholder: 'llmon_ 开头' }), b.err?.key && h('span', { class: 'err' }, h(Icon, { name: 'cross', size: 12 }), b.err.key)),
            b.fail && h('p', { class: 'err', role: 'alert' }, b.fail),
            h('div', { class: 'stack' }, h('button', { class: 'btn main wide', disabled: Boolean(b.wait) }, b.wait ? '正在连接' : '连接')))]
      : b.step === 'update' ? [top('更新绑定'), h('p', { class: 'soft', style: { marginTop: '12px' } }, '这台推理机器已经绑定过，下面几项和手机上保存的不同。'),
          h('div', { class: 'diff', style: { marginTop: '16px' } }, h('b', null, '密钥权限'), h('p', { class: 'was' }, h('span', null, '原来'), h('span', null, '看和启停')), h('p', null, h('span', null, '更新后'), h('span', null, '完全（推荐）'))),
          h('div', { class: 'stack' }, h('button', { class: 'btn main wide', onClick: finish }, '更新绑定'), h('button', { class: 'btn wide', onClick: stepBack }, '取消'))]
      : [top('核对'),
          h('div', { style: { marginTop: '20px' } },
            h('div', { class: 'kv' }, h('span', null, '推理机器'), h('b', null, name)),
            h('div', { class: 'kv' }, h('span', null, '密钥权限'), h('span', { class: b.key === 'full' ? 'good' : '' }, keyDesc))),
          b.key === 'operate' && h(Note, null, '这把管理密钥可以看状态和启停；改端口、开启生产和模型管理需要「完全」权限。'),
          b.key === 'read' && h(Note, null, '这把管理密钥只能查看状态和日志，不能启停或修改配置。'),
          h('ul', { style: { marginTop: '16px' } }, addrs.map((a, i) => h(Addr, { key: a.url, a, sub: i === 0 ? '已连接' : '' }))),
          h('div', { class: 'stack' }, h('button', { class: 'btn main wide', onClick: finish }, b.key === 'read' ? '仅查看' : '绑定'))]);
  }

  /* ---------- 管理操作台模块 ---------- */
  const opsViews = Ops.createOps({ S, m, commit, snack, openSub, closeTop, openDetail, startBind, Head, Lost, Pill, Note, BackBar, Go, layer, openMenu, startAdopt });

  /* ---------- 四格悬浮栏（含保存条与开启生产提交条） ---------- */
  function Tabs() {
    const x = m(), a = x ? alerts() : [], hot = a.some(y => y.kind === 'gpu'), todo = a.filter(y => y.kind !== 'gpu');
    const taskBusy = x?.tasks?.some(t => t.state === 'running'), taskBad = x?.tasks?.some(t => t.state === 'failed');
    const fresh = !a.length && UP_NEW.has(S.up.st) && S.seen !== NEW.v;
    const list = [['dash', '看板', h(Brand, { size: 20 })], ['ops', '管理', h(Icon, { name: 'ops', size: 20 })], ['gpu', '显卡', h(Icon, { name: 'gpu', size: 20 })], ['set', '设置', h(Icon, { name: 'settings', size: 20 })]];
    return h('nav', { class: 'tabs', 'aria-label': '画面' },
      list.map(([k, name, icon]) => {
        const spot = k === 'dash' ? todo.length : k === 'ops' ? (taskBusy || taskBad) : k === 'gpu' ? hot : fresh;
        const spotCls = k === 'ops' ? (taskBad ? '' : 'accent') : (k === 'gpu' || (k === 'dash' && todo.every(y => y.kind === 'queue'))) ? 'warn' : '';
        return h('button', { key: k, 'aria-current': S.tab === k ? 'page' : undefined, 'aria-label': spot ? `${name}，有新动态` : name, onClick: () => switchTab(k) },
          h('span', { class: 'tab-ico' }, icon, spot ? h('i', { class: `spot ${spotCls}` }) : null), name);
      }),
      h(Glider, { index: ORDER.indexOf(S.tab), count: 4, inset: 7, ms: S.pace }));
  }
  function saveCfg(andRestart) {
    const x = it(S.detail), c = S.cfgDraft;
    if (!x || !c) return;
    x.host = c.host.trim() || x.host;
    x.port = parseInt(c.port, 10) || x.port;
    x.addr = `${x.host}:${x.port}`;
    x.fwId = c.fwId;
    const fw = m().frameworks.find(f => f.id === c.fwId);
    if (fw) x.fw = `${fw.framework} ${fw.version}`;
    x.modelPath = c.modelPath; x.model = c.modelPath.split('/').pop();
    x.autostart = c.autostart; x.args = c.args; x.rev += 1;
    x.revisions = [{ rev: x.rev, current: true, healthy: false, at: '刚刚', summary: `监听 ${x.addr} 与参数调整` }, ...x.revisions.map(r => ({ ...r, current: false }))];
    x.revisionPending = x.state === 'running' && !andRestart;
    commit({ cfgDraft: null });
    if (andRestart) run(x.id, x.state === 'running' ? 'restart' : 'start');
    else snack('配置已保存，重启后生效');
  }
  function Bar() {
    const x = S.detail && it(S.detail);
    let k = 'tabs', mode = 'tabs', body = h(Tabs);
    if (isLaunchSub() && m()?.key === 'full') {
      const lf = S.launch, fw = m().frameworks.find(f => f.id === lf.fwId) || m().frameworks[0];
      const md = m().models.find(z => z.path === lf.modelPath) || m().models[0];
      const tiers = md ? Data.recommendFor(fw?.id, md.path) : [];
      const tier = tiers.find(t => t.id === lf.tierId) || tiers[0];
      k = 'launch'; mode = 'bar';
      body = h('div', { class: 'launch-bar' },
        h('div', { class: 'launch-fit' },
          h('b', { class: tier?.fit === 'bad' ? 'bad' : tier?.fit === 'warn' ? 'warn' : 'good' }, tier ? `${tier.vram} GiB · ${tier.fitText}` : '待选模型'),
          h('small', { class: 'soft' }, lf.portMode === 'custom' ? `${lf.host}:${lf.port}` : '自动分配 127.0.0.1')),
        h('button', { class: 'btn main', disabled: !md || (tier?.fit === 'bad' && !lf.ignoreWarn), onClick: submitLaunch }, '开启生产'));
    } else if (x) {
      const act = S.doing[x.id], a = S.ask?.id === x.id ? S.ask : null, btn = (what, main) => h('button', { class: `btn ${main ? 'main' : ''}`, disabled: Boolean(act || (what === 'restart' && x.blocked)), onClick: () => (what === 'start' ? run(x.id, 'start') : ask(x.id, what)) }, OPS[what]);
      if (S.cfgDraft && S.detailTab === 'cfg') {
        k = 'savecfg'; mode = 'bar';
        body = h('div', { class: 'save-dock' },
          h('div', { class: 'save-dock-top' }, h('span', { class: 'small soft' }, '配置有未保存的改动'), h(Pill, { onClick: () => commit({ cfgDraft: null }) }, '放弃')),
          h('div', { class: 'save-dock-btns' },
            h('button', { class: 'btn sm', onClick: () => saveCfg(false) }, '仅保存'),
            h('button', { class: 'btn main sm', onClick: () => saveCfg(true) }, x.state === 'running' ? '保存并重启' : '保存并启动')));
      } else if (m().key === 'read') { k = 'read'; body = h('div', { class: 'acts' }, h('p', { style: { textAlign: 'center', paddingLeft: '4px' } }, '这把密钥只能查看')); }
      else if (a) { k = 'sure'; mode = 'sure'; body = h('div', { class: 'sure', role: 'alertdialog', 'aria-label': `确认${OPS[a.what]}` }, h('p', null, askText(x, a)), h('div', { class: 'row' }, h('button', { class: 'btn', onClick: () => commit({ ask: null }) }, '取消'), h('button', { class: 'btn main', onClick: () => run(x.id, a.what) }, `确认${OPS[a.what]}`))); }
      else if (act) { k = 'doing'; body = h('div', { class: 'acts' }, h('p', { role: 'status', style: { textAlign: 'center', paddingLeft: '4px' } }, DOING[act])); }
      else if (x.state === 'running') { k = 'running'; body = h('div', { class: 'acts' }, btn('restart'), btn('stop')); }
      else if (x.state === 'starting') { k = 'starting'; body = h('div', { class: 'acts' }, btn('abort')); }
      else if (x.blocked) { k = 'blocked'; body = h('div', { class: 'acts' }, h('button', { class: 'btn', disabled: true }, '启动'), h('p', { class: 'soft' }, '请先处理配置')); }
      else if (x.state === 'stopped' || x.state === 'failed') { k = 'off'; body = h('div', { class: 'acts' }, btn('start', true)); }
      else { k = x.state; body = h('div', { class: 'acts' }, h('p', null, x.reason || NAMES[x.state]), h('button', { class: 'btn', style: { flex: 'none' }, onClick: () => check(x.id) }, '重新读取')); }
    }
    const hideNavOnly = mode === 'tabs' && S.typing;
    return h(Dock, { k, mode, fs: S.fs, hidden: Boolean(S.bind) || hideNavOnly, away: Boolean(S.sub && !isLaunchSub()), pace: S.pace, now: S.instant, label: x ? `${labelOf(x)} 的操作` : isLaunchSub() ? '开启生产提交' : '切换画面', ref: el => { dock = el; } }, body);
  }
  function Floats() {
    return h('div', { class: 'floats' },
      h(Fold, { open: Boolean(S.snack), rise: true, cls: 'over-dock' }, S.snack && h('div', { class: 'snack', role: 'status', key: S.snack.key }, h('span', null, S.snack.text), S.snack.act && [h('button', { onClick: S.snack.act[1] }, S.snack.act[0]), h('i')])),
      h(Bar));
  }

  /* ---------- 弹出菜单（含运行中模型列表、统一端口标识操作、换机器、地址菜单） ---------- */
  function Menu() {
    const n = S.menu, el = useRef(null);
    useLayoutEffect(() => { animate(el.current, [{ opacity: 0, transform: 'translateY(-5px)' }, { opacity: 1, transform: 'none' }], { duration: 170, easing: FLOW }); }, [n.kind]);
    const pick = (label, fn, cls = '') => h('button', { key: label, class: cls, role: 'menuitem', onClick: () => { closeMenu(); fn(); } }, label);
    let body, wideCls = 'acts-menu';
    if (n.kind === 'machines') {
      wideCls = 'machines';
      body = S.machines.map((y, i) => h('button', { key: y.id, role: 'menuitem', 'aria-current': i === S.cur, onClick: () => { closeMenu(); if (i !== S.cur) turnOver(() => { S.tall = tallOf(y); commit({ cur: i, focusModel: null, expMetric: null, open: {}, q: '', only: false, v0: S.v0 + 1 }); }); } },
        h('span', null, h('b', null, y.name), h('small', null, i === S.cur ? (y.offline ? `数据停在 ${Data.clock(y.stale)}` : '刚刚更新') : `${ago(y.checked)}前检查`)),
        woes(y).length ? h('span', { class: 'bad', style: { flex: 'none' } }, woes(y)[0]) : y.alerts.length ? h('span', { class: 'bad', style: { flex: 'none' } }, `${y.alerts.length} 项异常`) : i !== S.cur && h('span', { class: 'soft', style: { flex: 'none' } }, '正常'),
        i === S.cur && h(Icon, { name: 'check' })));
    } else if (n.kind === 'running_models') {
      wideCls = 'machines';
      body = [
        S.focusModel && h('button', { key: 'all', role: 'menuitem', onClick: () => { closeMenu(); commit({ focusModel: null }); } }, h('span', null, h('b', null, '显示全部模型'), h('small', null, '取消单模型聚焦'))),
        ...n.data.map(r => h('div', { key: r.id, class: 'rm-row' },
          h('button', { class: 'rm-pick', role: 'menuitem', 'aria-current': S.focusModel === r.id, onClick: () => { closeMenu(); commit({ focusModel: S.focusModel === r.id ? null : r.id }); } },
            h('i', { class: 'rm-swatch', style: { background: r.color } }),
            h('span', null, h('b', null, labelOf(r)), h('small', null, idle(r) ? '空闲' : `${tok(r.gen)} tok/s · 显存 ${gib(r.vram)}`)),
            S.focusModel === r.id && h(Icon, { name: 'check' })),
          h('button', { class: 'icon', 'aria-label': `打开 ${labelOf(r)} 详情`, onClick: () => { closeMenu(); openDetail(r.id); } }, h(Icon, { name: 'right', size: 16 }))))];
    } else if (n.kind === 'modelid') {
      const md = n.data, other = m().insts.find(i => i.id !== md.inst);
      body = [
        pick('复制标识', () => snack(`已复制 ${md.id}`)),
        other && pick(`移给 ${labelOf(other)}`, () => {
          const from = it(md.inst); if (from) from.ids = from.ids.filter(z => z !== md.id);
          other.ids = [...other.ids, md.id]; md.inst = other.id; commit({});
          snack(`已将 ${md.id} 移给 ${labelOf(other)}`);
        }),
        pick('移除标识', () => {
          const from = it(md.inst); if (from) from.ids = from.ids.filter(z => z !== md.id);
          m().forward.models = m().forward.models.filter(z => z.id !== md.id); commit({});
          snack(`已移除模型标识 ${md.id}`);
        }, 'bad'),
      ];
    } else {
      const i = n.data, list = box().addrs, move = to => () => undoable(to ? '已上移' : '已移到最前', () => { const a = [...list], [one] = a.splice(i, 1); a.splice(to, 0, one); setAddrs(a); });
      body = [i > 0 && pick('移到最前', move(0)), i > 1 && pick('上移', move(i - 1)), list.length > 1 && pick('删除', () => undoable('已删除地址', () => setAddrs(list.filter((_, k) => k !== i))), 'bad')];
    }
    const low = n.top > phone.clientHeight - 250;
    return h(Fragment, null, h('div', { class: 'menu-shade', onClick: closeMenu }),
      h('div', { ref: el, class: `menu ${wideCls}`, role: 'menu', style: { [low ? 'bottom' : 'top']: `${(low ? n.bottom : n.top) + 6}px`, ...(wideCls === 'machines' ? { left: '20px' } : { right: `${Math.max(12, n.right)}px` }) } }, body));
  }

  /* ---------- 整屏确认弹窗 ---------- */
  function closeSure() { const el = $('.sure-wrap'); if (el) leave(el, [{ opacity: 1 }, { opacity: 0 }], 120); }
  function Sure({ label, title, text, yes, danger, go }) {
    const bg = useRef(null), boxRef = useRef(null);
    useLayoutEffect(() => {
      const step = p => { if (!bg.current || !boxRef.current) return; bg.current.style.opacity = p >= 1 ? '' : p; boxRef.current.style.opacity = p >= 1 ? '' : p; boxRef.current.style.transform = p >= 1 ? '' : `translateY(${(1 - p) * 14}px)`; };
      step(0); const r = tween(170, step); return () => r.cancel();
    }, []);
    useEffect(() => { boxRef.current?.querySelector('button')?.focus({ preventScroll: true }); }, []);
    const cancel = () => { closeSure(); commit({ ask: null }); };
    return h('div', { class: 'sure-wrap' }, h('div', { class: 'sure-bg', ref: bg, onClick: cancel }),
      h('div', { class: 'save', ref: boxRef, role: 'alertdialog', 'aria-label': label },
        h('b', null, title), text && h('p', { style: { marginTop: '6px' } }, text),
        h('div', { class: 'row', style: { marginTop: '14px' } }, h('button', { class: 'btn', onClick: cancel }, '取消'), h('button', { class: `btn ${danger ? 'danger' : 'main'}`, onClick: () => { closeSure(); go(); } }, yes))));
  }
  function unbind() {
    const x = box(), cur = m(), left = S.machines.filter(y => y !== x);
    undos = []; settle(); sink(0);
    commit({ machines: left, cur: Math.max(0, left.indexOf(cur)), v0: S.v0 + 1, sub: null, subShown: null, under: null, ask: null, edit: null, tab: left.length ? 'set' : 'dash', topk: left.length ? 'set' : 'dash', bind: left.length ? null : { step: 'home' } });
    if (left.length) snack(`已解除与 ${x.name} 的绑定`);
  }

  /* ---------- 子页路由分发 ---------- */
  function SubView() {
    const k = S.subShown?.kind;
    if (k === 'box') return h(BoxPage, { key: 'sub' });
    if (k === 'notes') return h(NotesPage, { key: 'sub' });
    if (k === 'launch') return h(opsViews.LaunchPage, { key: 'sub' });
    if (k === 'entry') return h(opsViews.EntryPage, { key: 'sub' });
    if (k === 'models') return h(opsViews.ModelsPage, { key: 'sub' });
    if (k === 'frameworks') return h(opsViews.FrameworksPage, { key: 'sub' });
    if (k === 'takeover') return h(opsViews.TakeoverPage, { key: 'sub' });
    if (k === 'autostart') return h(opsViews.AutostartPage, { key: 'sub' });
    if (k === 'tasks') return h(opsViews.TasksPage, { key: 'sub' });
    return null;
  }

  /* ---------- 整屏 ---------- */
  function App() {
    const x = m(), askObj = S.ask;
    const changeTarget = askObj?.id === 'changeport' ? it(askObj.instId) : null;
    const adoptTarget = askObj?.id === 'adopt' ? it(askObj.instId) : null;
    const delTarget = askObj?.id === 'delete_inst' ? it(askObj.instId) : null;
    const rbTarget = askObj?.id === 'rollback_healthy' ? it(askObj.instId) : null;
    const evictTarget = askObj?.id === 'evict' ? it(askObj.target) : null;
    return h(Fragment, null,
      h('div', { class: 'status', 'aria-hidden': 'true' }, h('span', null, Data.clock()),
        h('svg', { width: 52, height: 14, viewBox: '0 0 52 14', fill: 'currentColor' },
          h('path', { d: 'M1 12V9h2.4v3zM5 12V7h2.4v5zM9 12V4.6h2.4V12zM13 12V2h2.4v10z' }),
          h('path', { d: 'M26 2.6c2.6 0 4.9 1 6.6 2.7L26 12.4l-6.6-7.1A9.3 9.3 0 0 1 26 2.6z' }),
          h('rect', { x: 37.7, y: 2.7, width: 11.6, height: 8.6, rx: 2.2, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.4 }),
          h('path', { d: 'M39.5 4.5h6.6v5h-6.6zM50.3 5.6h1v2.8h-1z' }))),
      x && [h(Dash, { x, key: 'dash' }), h(opsViews.OpsHome, { key: 'ops' }), h(Gpus, { x, key: 'gpu' }), h(Settings, { key: 'set' })],
      x && S.shown && h(Detail, { key: 'detail' }),
      x && S.subShown && h(SubView),
      S.bind && h(Bind, { key: 'bind' }),
      x && h(Floats, { key: 'floats' }),
      S.menu && h(Menu, { key: 'menu' }),
      askObj?.id === 'unbind' && h(Sure, { label: '解除绑定', title: `解除与 ${box()?.name} 的绑定？`, text: '手机会删除保存的地址和管理密钥，不再检查这台推理机器。生产实例继续运行，管理密钥不会被吊销。', yes: '解除绑定', danger: true, go: unbind }),
      askObj?.id === 'drop' && h(Sure, { label: '放弃改动', title: '放弃没保存的改动？', yes: '放弃', danger: true, go: () => { S.edit = null; S.cfgDraft = null; S.entryDraft = null; S.autoDraft = null; closeTop(); } }),
      changeTarget && h(Sure, {
        label: '换回环空闲端口', title: `为 ${labelOf(changeTarget)} 换一个回环空闲端口？`,
        text: `监听地址会改为 127.0.0.1 下的新空闲端口${askObj.start ? `，并立即${changeTarget.state === 'running' ? '重启（可能中断正在处理的请求）' : '启动'}` : ''}。`,
        yes: askObj.start ? '更换并启动' : '确认更换',
        go: () => {
          changeTarget.host = '127.0.0.1'; changeTarget.port = 18080 + Math.floor(Math.random() * 19); changeTarget.addr = `127.0.0.1:${changeTarget.port}`; changeTarget.portInUse = false;
          commit({ ask: null });
          if (askObj.start) run(changeTarget.id, 'start');
          snack(`已换到空闲端口 ${changeTarget.addr}`);
        },
      }),
      adoptTarget && h(Sure, {
        label: '由统一端口接过地址', title: `让统一端口接过 ${adoptTarget.addr}？`,
        text: `${labelOf(adoptTarget)} 会换到回环空闲地址并短暂重启一次，调用方地址与模型标识不变。`,
        yes: '确认接过',
        go: () => { commit({ ask: null }); startAdopt(adoptTarget); },
      }),
      delTarget && h(Sure, {
        label: '删除生产实例', title: `删除生产实例 ${labelOf(delTarget)}？`,
        text: '会停止服务、关闭开机自启并移除服务定义。模型权重和历史监控数据保留。',
        yes: '确认删除', danger: true,
        go: () => {
          const mach = m(); mach.insts = mach.insts.filter(z => z.id !== delTarget.id);
          mach.forward.models = mach.forward.models.filter(z => z.inst !== delTarget.id);
          commit({ ask: null, cfgDraft: null }); closeTop(); snack(`已删除生产实例 ${labelOf(delTarget)}`);
        },
      }),
      rbTarget && h(Sure, {
        label: '回退并启动', title: `回退到修订 #${rbTarget.lastHealthyRev} 并启动？`,
        text: rbTarget.state === 'running' ? `会恢复上次正常运行的配置并重启，当前 ${rbTarget.proc + rbTarget.queue} 个请求会被中断。` : '会恢复上次正常运行的配置并立即启动。',
        yes: '确认回退并启动',
        go: () => { rbTarget.rev = rbTarget.lastHealthyRev; commit({ ask: null, cfgDraft: null }); run(rbTarget.id, 'restart'); snack(`已回退到修订 #${rbTarget.rev} 并重新启动`); },
      }),
      evictTarget && h(Sure, {
        label: '停止实例腾出显存', title: `停止 ${labelOf(evictTarget)} 以腾出 ${gib(evictTarget.vram)} 显存？`,
        text: `会中断 ${evictTarget.proc + evictTarget.queue} 个正在处理的请求。停掉后自动重算推荐配置。`,
        yes: '确认停止',
        go: () => { run(evictTarget.id, 'stop'); commit({ ask: null }); snack(`正在停止 ${labelOf(evictTarget)}，稍后重算显存`); },
      }),
      askObj?.id === 'close_entry' && h(Sure, {
        label: '关闭统一端口', title: '关闭统一端口？',
        text: `当前有 ${m().forward.active} 个活跃请求正在转发，关闭后会立即中断这些请求。`,
        yes: '确认关闭', danger: true,
        go: () => { m().forward.enabled = false; m().forward.state = 'disabled'; commit({ ask: null, entryDraft: null }); snack('已关闭统一端口'); },
      }),
      h('div', { class: 'gesture' }));
  }

  /* ---------- 明暗切换 ---------- */
  const sys = matchMedia('(prefers-color-scheme: dark)'), isDark = () => (S.theme === 'auto' ? sys.matches : S.theme === 'dark');
  function applyTheme() { S.dark = isDark(); phone.dataset.theme = document.getElementById('stage').dataset.theme = S.dark ? 'dark' : 'light'; }
  function setTheme(next, e) {
    const was = S.dark; S.theme = next;
    const change = () => { applyTheme(); commit({}); renderDemo(); };
    if (isDark() === was) { change(); return; }
    const boxEl = phone.getBoundingClientRect(), r = e.currentTarget.getBoundingClientRect(), inside = phone.contains(e.currentTarget);
    sweepTheme(phone, inside ? (e.detail ? e.clientX : r.left + r.width / 2) - boxEl.left : boxEl.width / 2, inside ? (e.detail ? e.clientY : r.top + r.height / 2) - boxEl.top : 40, !was, change);
  }
  sys.addEventListener('change', () => { if (S.theme === 'auto') { applyTheme(); commit({}); } });

  /* ---------- 场景与演示条 ---------- */
  function load(id) {
    timers.forEach(clearTimeout); timers = []; clearTimeout(snackTimer);
    Object.keys(turns).forEach(bump); Motion.finishAll(); settle(); clearZ();
    const scene = Data.SCENES.find(s => s.id === id) || Data.SCENES[0], { machines, ui = {} } = scene.make();
    const { detail, sub, tab = 'dash', detailTab = 'over', ...rest } = ui;
    render(null, phone); S.calm = true; upRun++; undos = []; sink(0); S.ver = 'v0.3.0'; S.seen = '';
    Object.keys(layers).forEach(k => delete layers[k]);
    Object.assign(S, FRESH, {
      machines, open: {}, doing: {}, why: {}, gone: {}, prefs: { ...PREFS }, launch: { ...DEF_LAUNCH },
      metrics: [...Data.DEFAULT_METRICS], scene: scene.id, v0: (S.v0 || 0) + 1,
      tall: machines.length ? tallOf(machines[0]) : 160, tab, topk: detail ? 'detail' : tab,
      detail: detail || null, shown: detail || null, detailTab, ...rest,
    });
    phone.classList.toggle('big-font', S.fs > 1.15);
    paint(); S.calm = false;
    if (sub) openSub(sub.kind, null, sub.seg || sub.id);
    renderDemo();
  }
  const DEMOS = [
    ['聚焦 chatbot 色块', () => commit({ focusModel: S.focusModel === 'chatbot' ? null : 'chatbot' })],
    ['全选 13 项指标', () => commit({ metrics: [...Data.METRIC_ORDER], pickMetrics: false })],
    ['恢复常用 6 项指标', () => commit({ metrics: [...Data.DEFAULT_METRICS], expMetric: null, pickMetrics: false })],
    ['出一次端口冲突故障', () => { const x = it('chatbot') || m().insts[0]; if (!x) return; bump(x.id); Object.assign(x, { state: 'failed', portInUse: true, gen: null, proc: 0, vram: 0, reason: '端口 8081 已被其他程序占用，生产实例无法监听该地址。', short: '端口 8081 被占用' }); m().alerts = [{ id: 'pf', kind: 'failed', inst: x.id, title: `${labelOf(x)} 启动失败`, text: '端口 8081 被占用' }, ...m().alerts.filter(a => a.inst !== x.id)]; if (S.focusModel === x.id) S.focusModel = null; S.tall = tallOf(m()); commit({ ask: null, doing: {} }); }],
    ['切为看和启停密钥', () => { if (!m()) return; m().key = m().key === 'full' ? 'operate' : 'full'; commit({}); snack(`当前密钥切换为「${m().key === 'full' ? '完全' : '看和启停'}」`); }],
    ['接上新的一段流线', () => next()],
    ['返回上一层', () => back()],
  ];
  const demoBox = document.getElementById('demo');
  function renderDemo() {
    const groups = [...new Set(Data.SCENES.map(s => s.group))], seg = (list, nowVal, fn) => h('div', { class: 'set' }, list.map(([v, name]) => h('button', { key: name, 'aria-pressed': nowVal === v, onClick: e => fn(v, e) }, name)));
    render(h(Fragment, null,
      h('h1', null, '手机软件样式稿 v2'),
      h('p', null, '右侧手机可直接点、改端口、开启生产、自选指标、从左边缘向右拖返回。'),
      groups.map(g => h(Fragment, { key: g }, h('h2', null, g), seg(Data.SCENES.filter(s => s.group === g).map(s => [s.id, s.name]), S.scene, load))),
      h('h2', null, '外观'), seg([['auto', '跟随系统'], ['light', '浅色'], ['dark', '深色']], S.theme, setTheme),
      h('h2', null, '屏幕宽'), seg([[360, '360'], [390, '390'], [430, '430']], S.w, w => { S.w = w; size(); }),
      h('h2', null, '系统字号'), seg([[1, '默认'], [1.3, '1.3 倍']], S.fs, fs => { S.fs = fs; size(); load(S.scene); }),
      h('h2', null, '动效'), seg([['normal', '正常'], ['slow', '慢放'], ['off', '关闭']], Motion.mode, v => { Motion.setMode(v); renderDemo(); }),
      h('h2', null, '让它发生'), h('div', { class: 'set' }, DEMOS.map(([name, fn]) => h('button', { key: name, onClick: () => (m() || S.bind ? fn() : null) }, name)))), demoBox);
  }
  function size() { phone.style.setProperty('--w', S.w); phone.style.setProperty('--fs', S.fs); phone.classList.toggle('big-font', S.fs > 1.15); commit({}); renderDemo(); }

  /* ---------- 定时读数与手势 ---------- */
  let held = 0;
  phone.addEventListener('pointerdown', e => { held++; gesture(e); }, true);
  addEventListener('pointerup', () => { held = 0; }); addEventListener('pointercancel', () => { held = 0; });
  phone.addEventListener('focusin', e => { if (e.target.matches('input') && matchMedia('(pointer: coarse)').matches) commit({ typing: true }); });
  phone.addEventListener('focusout', () => { if (S.typing) commit({ typing: false }); });
  addEventListener('keydown', e => { if (e.key === 'Escape') back(); });
  function next() { const x = m(); if (!x || x.offline) return; x.insts.forEach(i => { i.past = i.series.slice(0, 3); }); Data.append(x); commit({ shift: S.shift + 1 }); }
  if (!params.has('frozen')) { setInterval(() => { if (!m() || held || document.hidden) return; Data.tick(m()); paint(); }, 2000); setInterval(() => { if (!held && !document.hidden) next(); }, 30_000); }

  S.v0 = 0; applyTheme(); phone.style.setProperty('--w', S.w); phone.style.setProperty('--fs', S.fs);
  load(S.scene);
  window.App = { S, commit, load, back, switchTab, openDetail, closeDetail: closeTop, openSub, layers, get wipe() { return wipe; }, DEMOS };
})();

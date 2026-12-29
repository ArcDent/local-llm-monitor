/*
 * 手机软件样式稿主程序。
 * 涵盖：四格悬浮栏（看板/管理/显卡/设置）、流线右侧运行中模型色块与聚焦联动、
 * 13 项可自选实时指标与展开详图、可改端口与配置的实例详情、以及全套管理操作台。
 */
(function () {
  'use strict';
  const { h, render, Fragment } = preact, { useRef, useState, useLayoutEffect } = preactHooks;
  const { TURN, PAGE, clamp, mix, tween, value, animate, still, ease, FLOW } = Motion;
  const { Icon, Brand, Shape, Stream, Spark, MetricPlot, Ribbon, Line, Pour } = Strands;
  const { createWipe, shadow, keepScroll, Popup, Swap, Dock, Glider, Fold, Rows, sweepTheme } = Moves;
  const params = new URLSearchParams(location.search), phone = document.getElementById('phone'), $ = (q, root = phone) => root.querySelector(q);

  /* ---------- 状态 ---------- */
  const DEF_LAUNCH = { fwId: 'fw-llama', modelPath: '/srv/models/gguf/Qwen3-30B-A3B-Q4_K_M.gguf', tierId: 'speed', name: 'qwen3-30b', portMode: 'auto', host: '100.64.0.10', port: '18020', modelIds: 'qwen3-30b', autostart: false, ctx: '16384', parallel: '1', more: false, ignoreWarn: false };
  const FRESH = {
    machines: [], cur: 0, tab: 'dash', topk: 'dash', under: null, detail: null, shown: null, detailTab: 'over',
    pace: PAGE, bind: null, menu: null, ask: null, doing: {}, why: {}, snack: null, edit: null,
    sub: null, subShown: null, subSeg: null, up: { st: 'IDLE' }, generation: 0, request: 0, pending: null, rangeError: '', history: null, panels: [], source: null, keyboard: 0, barLevel: 0, draftLaunch: false, submitting: false, formError: '', idsDraft: null, cfgLoading: false, saveCount: 0, conflict: false, refreshing: false, covered: false, bindFrom: null, net: 'wifi', noPerm: false, typing: false,
    open: {}, q: '', only: false, busy: false,
    focusModel: null, metrics: [...Data.DEFAULT_METRICS], pickMetrics: false, expMetric: null, range: '15m',
    launch: { ...DEF_LAUNCH }, cfgDraft: null, entryDraft: null, autoDraft: null, editIds: false,
  };
  const PREFS = { failed: true, crash: true, exited: true, queue: true, slow: true, hot: true, lost: true, temp: 85 };
  const S = { ...FRESH, prefs: { ...PREFS }, theme: params.get('theme') || 'auto', ver: 'v0.3.0', seen: '', w: +params.get('w') || 390, fs: +params.get('fs') || 1, scene: params.get('scene') || 'daily', v: 0, shift: 0 };
  const big = () => S.fs > 1.15, W = () => phone.clientWidth || S.w, C = () => W() - 40;
  const railWidth = () => (big() ? [78, 80, 82] : [72, 76, 80])[W() < 375 ? 0 : W() < 410 ? 1 : 2];
  const L = n => Math.ceil(n * S.fs);
  const atHome = () => S.tab === 'set' && !S.sub && !S.bind && !S.covered;
  const popupKind = () => S.menu?.kind || (S.ask && !S.ask.what ? S.ask.id : null);
  const pageKey = () => [m()?.id, S.generation, S.topk, S.detail, S.sub?.kind, S.bind?.step].join(':');
  let held, trigger, locating, restoreTimer, viewportOverride, press, seq = 0, configSeq = 0;
  const paint = () => {
    render(h(App), phone); layout(); if (held) anchor(); press?.validate();
  };
  function commit(patch) {
    const before = pageKey(), panels = S.panels, x = m(), editing = S.edit, hadForm = hasForm();
    for (const [key, on] of [['log', patch.open?.log], ['pickMetrics', patch.pickMetrics], ['expMetric', patch.expMetric]]) {
      if (on !== undefined && !(on === true && key === 'log' && S.open.log)) { const i = panels.indexOf(key); if (i >= 0) panels.splice(i, 1); if (on) panels.push(key); }
    }
    if (patch.ask && !patch.ask.what && !S.ask) trigger = document.activeElement;
    Object.assign(S, patch);
    if (before !== pageKey()) {
      S.generation++; S.pending = null; cancelLocate(); Moves.cancelTheme();
      if (!S.detail) { S.addingArg = false; S.preview = false; S.estimated = false; S.cfgLoading = false; }
      if (S.ask?.what) S.ask = null;
    }
    if (!hasForm()) { clearTimeout(restoreTimer); S.barLevel = 0; phone.dataset.level = 0; }
    else if (!hadForm) phone.dataset.level = S.barLevel = levelFor(visibleHeight());
    if (x && m() === x) {
      if (x.offline) S.pending = null;
      if (S.ask?.what) {
        const target = it(S.ask.id), changed = patch.detailTab || patch.q !== undefined || patch.only !== undefined;
        if (changed || S.edit || S.editIds || S.cfgDraft || x.offline || x.key === 'read' || target?.state !== S.ask.state ||
          S.ask.what === 'restart' && target.blocked || x.tasks.some(t => t.instId === S.ask.id && t.state === 'running')) S.ask = null;
      }
      if (S.ask?.id === 'close_entry' && (x.offline || x.key !== 'full')) S.ask = null;
      if (S.menu?.kind === 'running_models' && x.insts.filter(i => i.state === 'running').length < 4) S.menu = null;
      if (!x.offline && S.focusModel && it(S.focusModel)?.state !== 'running') {
        S.focusModel = null; snack('该生产实例已停止，已显示全部模型'); return;
      }
    }
    if (S.ask?.instId && (!it(S.ask.instId) || m().key !== 'full' || m().offline)) S.ask = null;
    if (popupKind()) S.covered = true; else if (still()) S.covered = false;
    paint(); sawUp();
    if (editing && !S.edit && before === pageKey() && !S.covered) {
      editBack?.querySelector('button:not([disabled])')?.focus({ preventScroll: true }); editBack = null;
    }
  }
  function sawUp() {
    if (!atHome() || !UP_NEW.has(S.up.st) || S.seen === NEW.v) return;
    const row = $('[data-row="up"]')?.getBoundingClientRect(), end = phone.getBoundingClientRect().bottom - 100;
    if (row && row.top + 40 < end) { S.seen = NEW.v; paint(); }
  }
  const m = () => S.machines[S.cur], it = id => m()?.insts.find(x => x.id === id);
  let timers = [];
  const later = (ms, fn) => { const id = setTimeout(fn, ms); timers.push(id); return id; };
  const NEW = { v: 'v0.4.0', size: 9 }, UP_NEW = new Set(['AVAILABLE', 'NOT_ALLOWED', 'READY']);
  const RANGES = [['15m', '15 分钟', 900_000], ['1h', '1 小时', 3_600_000], ['24h', '24 小时', 86_400_000]];

  /* ---------- 文字和数字 ---------- */
  const NAMES = { running: '运行中', starting: '启动中', stopped: '已停止', failed: '失败', disconnected: '连接断开', unavailable: '不可用' };
  const OPS = { start: '启动', stop: '停止', restart: '重启', abort: '停止加载' }, DOING = { check: '正在核对状态', stop: '正在停止', restart: '正在重启', start: '正在启动', abort: '正在停止加载' };
  const tok = v => (v >= 10_000 ? `${(v / 1000).toFixed(1)}K` : v >= 1000 ? Math.round(v).toLocaleString('en-US') : String(Math.round(v)));
  const ms = v => (v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`), gib = v => `${+v.toFixed(1)} GiB`, pct = v => `${Math.round(v * 100)}%`;
  const ago = ts => { const min = Math.max(1, Math.round((Data.now() - ts) / 60_000)); return min < 60 ? `${min} 分钟` : min < 1440 ? `${Math.floor(min / 60)} 小时` : `${Math.floor(min / 1440)} 天`; };
  const secs = ts => { const s = Math.max(1, Math.round((Data.now() - ts) / 1000)); return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${s % 60} 秒`; };
  const ROUTES = { lan: '经局域网', ts: '经 Tailscale', domain: '经域名' };
  const idle = x => x.state === 'running' && [x.gen, x.prompt, x.proc, x.queue].every(v => v === 0);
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
    if (to !== S.tab && hasDirty()) return protect(() => switchTab(to));
    if (to === S.tab && !wipe) return;
    if (wipe && !tabSnap && to === S.under) {
      pace(wipe.p);
      commit({ tab: to, topk: to, under: S.topk, ask: null, edit: null });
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
    commit({ tab: to, topk: to, under: snap ? null : from, menu: null, ask: null, edit: null });
    if (!snap) layers[from].style.zIndex = 1;
    layers[to].style.zIndex = 2;
    wipe = createWipe(phone, layers[to], to, { dir, ...profile(to) });
    wipe.go(1, () => { settle(); clearZ(); commit({ under: null }); });
  }
  const clearZ = () => Object.values(layers).forEach(el => { if (el) el.style.zIndex = ''; });
  const rowOf = id => { const row = [...(layers[S.tab]?.querySelectorAll('[data-inst]') ?? [])].find(el => el.dataset.inst === id); if (!row) return null; const [a, b] = midOf(row), H = phone.clientHeight; return b < 40 || a > H - 40 ? null : (Math.max(a, 40) + Math.min(b, H)) / 2; };
  function openDetail(id, direct, initialTab = 'over') {
    if (S.busy || !it(id)) return;
    if (hasDirty()) return protect(() => openDetail(id, direct, initialTab));
    S.source = S.sub ? { sub: S.sub, seg: S.subSeg, scroll: layers.sub.scrollTop } : null;
    if (wipe) { settle(); clearZ(); }
    const axis = direct ? null : rowOf(id);
    pace(1);
    if (S.sub) { sink(0); }
    commit({ detail: id, shown: id, detailTab: initialTab, cfgDraft: null, edit: null, editIds: false, sub: null, subShown: null, topk: 'detail', under: S.tab, menu: null, ask: null });
    layers.detail.scrollTop = 0;
    const done = () => { settle(); commit({ under: null }); };
    if (axis === null && !direct) { wipe = createWipe(phone, layers.detail, 'box', { at: [] }); wipe.go(1, done); return; }
    wipe = createWipe(phone, layers.detail, 'detail', { at: [axis ?? phone.clientHeight / 2], color: it(id).color });
    wipe.go(1, done);
  }
  const mid = el => midOf(el).reduce((a, b) => a + b) / 2;
  const sourceOf = sub => { const row = layers[S.tab]?.querySelector(`[data-row="${sub.id || sub.kind}"]`); return row ? mid(row) : sub.at; };
  const isLaunchSub = () => S.sub?.kind === 'launch';
  const dockSub = kind => ['launch', 'entry', 'autostart'].includes(kind);
  const over = () => (S.detail
    ? { key: 'detail', kind: 'detail', opts: () => ({ at: [rowOf(S.detail) ?? phone.clientHeight * .5], color: it(S.detail)?.color || 'var(--accent)' }) }
    : S.sub ? { key: 'sub', kind: S.sub.kind === 'notes' ? 'notes' : 'box', opts: () => ({ at: [sourceOf(S.sub)] }), step: dockSub(S.sub.kind) ? null : sink } : null);
  function sink(p) { phone.style.setProperty('--sink', p); }
  function openSub(kind, e, extra) {
    if (S.busy) return;
    if (wipe) { settle(); clearZ(); }
    if (hasDirty()) return protect(() => openSub(kind, null, extra));
    if (kind === 'launch') { S.launch = { ...DEF_LAUNCH }; S.draftLaunch = false; }
    if (S.sub) S.source = { sub: S.sub, seg: S.subSeg, scroll: layers.sub.scrollTop };
    S.formError = '';
    const at = e?.currentTarget ? mid(e.currentTarget) : phone.clientHeight / 2;
    const sub = { kind, id: kind === 'box' ? extra : undefined, at };
    const subSeg = (kind === 'models' || kind === 'frameworks') && extra ? extra : (kind === 'models' ? 'weights' : kind === 'frameworks' ? 'reg' : null);
    pace(1);
    if (dockSub(kind)) sink(0);
    commit({ sub, subShown: sub, subSeg, topk: 'sub', under: S.tab, menu: null, ask: null, edit: null, entryDraft: null, autoDraft: null });
    layers.sub.scrollTop = 0;
    const done = () => { settle(); commit({ under: null }); };

    wipe = createWipe(phone, layers.sub, kind === 'notes' ? 'notes' : 'box', { at: [at] }, dockSub(kind) ? null : sink);
    wipe.go(1, done);
  }
  function closeTop() {
    if (S.source) {
      const { sub, seg, scroll } = S.source; S.source = null; settle(); sink(dockSub(sub.kind) ? 0 : 1);
      commit({ detail: null, shown: null, sub, subShown: sub, subSeg: seg, topk: 'sub', under: null, ask: null, edit: null, cfgDraft: null });
      layers.sub.scrollTop = scroll; return;
    }
    const t = over();
    if (!t) return;
    const mine = wipe?.top === layers[t.key];
    if (!wipe) commit({ under: S.tab });
    if (!mine) { settle(); wipe = createWipe(phone, layers[t.key], t.kind, { ...t.opts(), from: 1 }, t.step); }
    pace(wipe.p);
    commit({ detail: null, sub: null, ask: null, edit: null, cfgDraft: null, entryDraft: null, autoDraft: null, editIds: false });
    wipe.go(0, () => { settle(); commit({ shown: null, subShown: null, topk: S.tab, under: null }); });
  }
  function hasDirty() { return dirty() || !!(S.idsDraft?.dirty || S.cfgDraft || S.entryDraft || S.autoDraft || S.draftLaunch || S.dirDirty); }
  function discard() {
    if (S.autoDraft) S.conflict = false;
    Object.assign(S, { edit: null, editIds: false, idsDraft: null, cfgDraft: null, entryDraft: null, autoDraft: null, draftLaunch: false, dirDirty: false, formError: '', ask: null });
  }
  function protect(next) { if (hasDirty()) commit({ ask: { id: 'drop', next } }); else next(); }
  function back() {
    if (S.typing || document.activeElement?.matches('input')) { document.activeElement.blur(); cancelLocate(); if (S.typing) { S.typing = false; viewport(); } return true; }
    if (S.menu) { closeMenu(); return true; }
    if (S.ask) { const saved = S.ask.saved; commit({ ask: null }); if (saved) snack('配置已保存，尚未重启'); return true; }
    if (S.covered || S.busy || S.submitting) return true;
    if (S.bind) { stepBack(); return true; }
    if (S.edit || S.editIds) { protect(() => { discard(); paint(); }); return true; }
    if (hasDirty()) { protect(closeTop); return true; }
    const key = S.panels.filter(k => S.detail ? k === 'log' : !S.sub && S.tab === 'dash' && k !== 'log').at(-1);
    if (key) { commit(key === 'log' ? { open: { ...S.open, log: false } } : { [key]: key === 'pickMetrics' ? false : null }); return true; }
    if (S.detail || S.sub) { closeTop(); return true; }
    if (S.tab !== 'dash') { switchTab('dash'); return true; }
    return false;
  }
  function gesture(e) {
    const boxEl = phone.getBoundingClientRect(), x0 = e.clientX - boxEl.left;
    const t = over(), asking = S.ask?.what && S.ask;
    if (e.target.closest('.log') || x0 > 24 || (!t && !asking) || S.bind || S.menu || S.busy || S.covered || e.button) return;
    const token = pageKey(), top = JSON.stringify(S.panels);
    const W = phone.clientWidth;
    let live = false, last = [0, performance.now()], speed = 0;
    const move = ev => {
      const dx = ev.clientX - boxEl.left - x0;
      if (!live) {
        if (dx < 8) return;
        live = true;
        if (!asking) {
          settle(); commit({ under: S.tab, busy: true });
          wipe = createWipe(phone, layers[t.key], t.kind, { ...t.opts(), from: 1 }, t.step);
        }
      }
      const at = clamp(dx / (W * .82), 0, 1), now = performance.now();
      speed = (at - last[0]) / Math.max(1, now - last[1]); last = [at, now];
      if (asking) return;
      wipe.set(1 - at); if ((t.key === 'detail' || hasForm()) && !S.edit && !S.editIds && S.barLevel !== 2) dock?.peek(1 - at, h(Tabs), 'tabs');
    };
    const abort = ev => { if (ev !== e) up({ type: 'cancel' }); };
    const up = ev => {
      removeEventListener('blur', abort); removeEventListener('pointerdown', abort);
      removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up);
      if (!live) return;
      if (token !== pageKey()) return;
      const accept = ev.type === 'pointerup' && top === JSON.stringify(S.panels) && !S.covered && (last[0] > .34 || speed > .0012);
      if (asking) { if (accept && asking === S.ask) back(); return; }
      if (!wipe) return;
      if (accept && !hasDirty() && !S.edit && !S.editIds && !S.typing && !S.open.log && !S.source) { S.busy = false; closeTop(); }
      else { dock?.unpeek(1 - wipe.p); wipe.go(1, () => { settle(); commit({ busy: false, under: null }); if (accept) back(); }); }
    };
    addEventListener('blur', abort); addEventListener('pointerdown', abort);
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
  /* ---------- 启停与操作 ---------- */
  const turns = {}, bump = id => (turns[id] = (turns[id] || 0) + 1);
  function ask(id, what) {
    const x = it(id);
    if (!x || m().key === 'read' || (what === 'abort' ? x.state !== 'starting' : what !== 'start' && x.state !== 'running')) return;
    if (m().offline) return;
    commit({ ask: { id, what, state: x.state } });
  }
  function check(id) {
    commit({ doing: { ...S.doing, [id]: 'check' }, why: { ...S.why, [id]: '' } });
    later(1100, () => commit({ doing: { ...S.doing, [id]: null }, why: { ...S.why, [id]: '暂时连不上，没有执行' } }));
  }
  const put = (id, patch) => { const x = it(id); if (x) Object.assign(x, patch); };
  function run(id, what) {
    if (!it(id) || S.doing[id] || m().key === 'read' || S.ask?.what && S.ask.state !== it(id).state) return;
    if (m().offline) return;
    const mine = bump(id), boxObj = m(), live = () => turns[id] === mine && boxObj === m() && !!it(id) && boxObj.key !== 'read' && !boxObj.offline;
    commit({ ask: null, doing: { ...S.doing, [id]: 'check' }, why: { ...S.why, [id]: '' } });
    later(380, () => { if (live() && S.doing[id]) commit({ doing: { ...S.doing, [id]: what } }); });
    later(950, () => {
      if (!live()) return;
      if (what === 'stop' || what === 'abort') {
        put(id, { state: 'stopped', gen: null, speed: null, prompt: 0, proc: 0, queue: 0, vram: 0, ram: 0, cpu: 0, since: Data.now() });
        boxObj.gpus.forEach(g => { g.parts = g.parts.filter(p => p.id !== id); });

      } else {
        put(id, { state: 'starting', gen: null, speed: null, prompt: 0, proc: 0, queue: 0, startAt: Data.now(), reason: '', portInUse: false, revisionPending: false });
        boxObj.alerts = boxObj.alerts.filter(a => a.inst !== id);
      }

      commit({ doing: { ...S.doing, [id]: null }, v: S.v + 1 });
      if (what === 'start' || what === 'restart') later(4500, () => {
        const x = it(id);
        if (live() && x?.state === 'starting') {
          put(id, { state: 'running', gen: 36, speed: 36, prompt: 180, proc: 1, vram: 8.0, ram: 3.6, cpu: 1.1, since: Data.now(), kv: .12 });
          boxObj.gpus[0]?.parts.some(p => p.id === id) || boxObj.gpus[0]?.parts.push({ id, gib: 8.0 });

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
    const tier = tiers.find(t => t.id === lf.tierId && !t.unavailable) || tiers.find(t => !t.unavailable);
    if (!tier || !fw || !pickedModel) return;
    if (!lf.name.trim() || it(lf.name.trim())) { commit({ formError: '请填写未使用的服务名' }); return; }
    if (tier.fit === 'bad' && !lf.ignoreWarn) return;
    const port = lf.portMode === 'custom' ? (parseInt(lf.port, 10) || 18020) : 18010 + x.insts.length;
    const host = lf.portMode === 'custom' ? (lf.host.trim() || '127.0.0.1') : '127.0.0.1';
    const ids = lf.modelIds.split(/[,，]/).map(s => s.trim()).filter(Boolean);
    if (lf.portMode === 'custom' && (!/^\d+$/.test(lf.port) || +lf.port < 1 || +lf.port > 65535 || x.insts.some(i => i.addr === `${host}:${port}`))) { commit({ formError: '监听端口无效或地址已被占用' }); return; }
    const id = lf.name.trim();
    const created = {
      id, name: id, displayName: '', state: 'starting', fw: `${fw.framework} ${fw.version}`, fwId: fw.id,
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
    S.sub = S.subShown = S.source = null; S.draftLaunch = false; sink(0);
    snack(`已开启生产 ${created.displayName || created.name}`);
    openDetail(id, true, 'over');
    later(3800, () => {
      const target = it(id);
      if (m() === x && target && target.state === 'starting') {
        Object.assign(target, { state: 'running', gen: 34, speed: 34, prompt: 160, proc: 1, vram: tier?.vram || 6.4, ram: tier?.ram || 2.0, cpu: 0.9, since: Data.now() });
        target.series = Data.bursts(211, 34, .65, 34);
        target.revisions[0].healthy = true;
        x.gpus[0]?.parts.push({ id, gib: target.vram });

        commit({ v: S.v + 1 });
      }
    });
  }
  function startAdopt(instObj) {
    const x = m();
    const task = { id: `adopt-${++seq}`, instId: instObj.id, kind: 'adopt', title: `统一端口接过 ${instObj.addr}`, state: 'running', step: '正在重启实例并接管监听', doneMib: 0, totalMib: null, created: Data.now() };
    x.tasks = [task, ...x.tasks];
    x.forward.listen = instObj.addr;
    x.forward.enabled = true;
    commit({ entryDraft: null });
    snack(`已发起接过地址 ${instObj.addr}`);
    later(2800, () => {
      if (m() !== x || it(instObj.id) !== instObj || x.key !== 'full' || x.offline) return;
      task.state = 'done'; task.step = '接过地址已完成';
      instObj.host = '127.0.0.1'; instObj.port = 18090; instObj.addr = '127.0.0.1:18090';
      commit({});
      snack(`统一端口已接过 ${x.forward.listen}，${labelOf(instObj)} 已切至回环直连`);
    });
  }

  /* ---------- 菜单与提示条 ---------- */
  function openMenu(kind, e, data) { const boxEl = phone.getBoundingClientRect(), r = e.currentTarget.getBoundingClientRect(); commit({ menu: { kind, data, top: r.bottom - boxEl.top, bottom: boxEl.bottom - r.top, right: boxEl.right - r.right, back: e.currentTarget } }); }
  function closeMenu() { commit({ menu: null }); }
  let snackTimer, countdown, undos = [];
  function clearSnacks() { clearTimeout(snackTimer); cancelAnimationFrame(countdown); S.snack = null; undos = []; }
  function dismiss(id) {
    if (S.snack?.id !== id) return;
    clearTimeout(snackTimer); cancelAnimationFrame(countdown);
    const next = undos.pop(); S.snack = next || null; paint();
  }
  function snack(text, change) {
    const old = S.snack;
    if (old) { pauseSnack(old); if (old.change && old.change.key !== change?.key) undos.push(old); }
    if (change) undos = undos.filter(n => n.change.key !== change.key);
    commit({ snack: { id: ++seq, text, change, machine: m(), left: change ? 6500 : 3500 } });
  }
  function pauseSnack(n) {
    if (n.start != null) n.left -= performance.now() - n.start;
    n.start = null; clearTimeout(snackTimer); cancelAnimationFrame(countdown);
  }
  function timeSnack() {
    const n = S.snack; if (!n) return;
    if (m() !== n.machine || n.change && !n.change.valid()) { dismiss(n.id); return; }
    const el = $('.snack'); if (!el) return;
    const paused = S.covered || S.typing || document.hidden || el.getBoundingClientRect().top < phone.getBoundingClientRect().top + 40;
    el.hidden = false; el.style.visibility = paused ? 'hidden' : ''; el.inert = paused;
    if (paused) { pauseSnack(n); return; }
    if (n.start != null) return;
    n.start = performance.now(); snackTimer = setTimeout(() => dismiss(n.id), n.left);
    if (n.change && !still()) {
      const step = () => { if (n !== S.snack || still()) return; el.lastElementChild.style.transform = `scaleX(${Math.max(0, (n.left - performance.now() + n.start) / 6500)})`; countdown = requestAnimationFrame(step); }; step();
    }
  }
  function undoable(text, change) {
    const x = box(), was = x?.addrs, route = x?.route, prefs = S.prefs;
    change();
    const k = Object.keys(prefs).find(k => S.prefs[k] !== prefs[k]);
    const next = k ? S.prefs[k] : x?.addrs;
    if (k || x) snack(text, {
      key: k || x.id, valid: () => k ? S.prefs[k] === next : S.machines.includes(x) && x.addrs === next,
      revert: () => { if (k) S.prefs = { ...S.prefs, [k]: prefs[k] }; else Object.assign(x, { addrs: was, route }); }
    });
  }
  function undo(id) {
    const n = S.snack; if (n?.id !== id || n.busy || n.start == null) return;
    n.busy = true; if (m() === n.machine && n.change.valid()) n.change.revert(); dismiss(id);
  }

  /* ---------- 共用部件 ---------- */
  const State = ({ x }) => h('span', { class: `state ${x.state}` }, h(Shape, { state: x.state }), NAMES[x.state]);
  const layer = (key, cls, ...children) => h('div', { key, class: `layer ${cls} ${S.topk !== key && S.under !== key ? 'rest' : ''} ${S.under === key || S.busy ? 'lock' : ''}`, ref: el => { layers[key] = el; }, onScroll: e => { e.currentTarget.classList.toggle('scrolled', e.currentTarget.scrollTop > 4); sawUp(); }, tabIndex: -1, inert: S.covered || !!S.bind || S.topk !== key }, children, key === S.topk && S.barLevel === 2 && hasForm() && h(Bar, { inline: true }));
  const addrState = a => ({ ok: ['running', '已连通', 'good'], never: ['stopped', '还没连上过', ''], trying: ['trying', '正在试', ''], fail: ['failed', a.reason || '连接超时', 'bad'], other: ['unavailable', '不是同一台，已停止使用', 'bad'] })[a.state];
  function Addr({ a, using, children, sub }) {
    const [shape, text, tone] = addrState(a);
    return h('li', { class: 'addr' }, h('div', null, h('b', null, a.url), h('small', { class: tone }, shape === 'trying' ? h(Icon, { name: 'trying', size: 12 }) : shape === 'running' ? h(Icon, { name: 'check', size: 12 }) : h(Shape, { state: shape }), sub || (using ? '当前使用' : text))), children);
  }
  const Fresh = ({ x }) => h('span', { class: `fresh ${x.offline ? 'late' : ''}` }, x.offline && h(Icon, { name: 'broken', size: 14 }), x.offline ? freezeLabel(x) : x.loading ? '正在连接' : S.refreshing ? '正在更新' : '刚刚更新');
  function Head({ x }) {
    const many = S.machines.length > 1;
    return h('header', { class: `mh ${many ? 'many' : ''}` },
      h('div', { class: 'mh-top' },
        h(many ? 'button' : 'div', { class: 'mh-name', 'aria-haspopup': many ? 'menu' : undefined, onClick: many ? e => openMenu('machines', e) : undefined }, h('span', null, x.name), many && h(Icon, { name: 'menu' })),
        h(Fresh, { x })));
  }
  const Pill = ({ main, children, ...rest }) => h('button', { type: 'button', ...rest, class: `pill ${main ? 'main' : ''}` }, h('span', null, children));
  const Note = ({ tone = '', children, row }) => h('div', { class: `note ${tone}` }, children, row && h('div', { class: 'row' }, row));
  const retry = () => { snack('正在重新连接'); later(1200, () => snack(m().away ? '还是到不了，请检查网络' : '还是连不上')); };
  const trouble = (x, at) => ({
    key: ['bad', '管理密钥不对或已吊销。请在网页新建一把。', [['更换管理密钥', e => startBind('scan', 'key', e)]]],
    domain: ['', '这把管理密钥不能通过 llm.example.com 使用。请在网页给它添加这个域名。', [['重试', retry]]],
    wrong: ['bad', `这个地址连到的不是绑定的 ${x.name}，已停止使用这个地址。`, [at !== 'detail' && ['检查地址', e => openSub('box', e, x.id)], ['绑定另一台', e => startBind('home', 'new', e)]].filter(Boolean)],
    old: ['', `请升级 ${x.name} 上的 local-llm-monitor。手机需要更新的版本。`, []],
    lan: ['', `当前网络到不了 ${x.name}。请允许访问局域网。`, [['去系统设置', () => snack('会打开系统的权限设置')]]],
  })[x.trouble];
  function Lost({ x, at }) {
    const lateFlag = !at && Data.now() - x.checked > 45 * 60_000;
    const T = trouble(x, at);
    return h(Fragment, null,
      h(Fold, { open: Boolean(T), snapIn: true }, T && h(Note, { tone: T[0], row: T[2].length > 0 && T[2].map(([name, fn]) => h(Pill, { key: name, onClick: fn }, name)) }, T[1])),
      h(Fold, { open: Boolean(x.offline && !T), snapIn: true }, x.offline && !T && h(Note, { tone: x.away ? '' : 'bad', row: [h(Pill, { onClick: retry }, '重试'), !x.away && at !== 'detail' && h(Pill, { onClick: e => openSub('box', e, x.id) }, '查看地址')] }, x.away ? `当前网络到不了 ${x.name}。请连接局域网或开启 Tailscale。` : `所有地址都连不上 ${x.name}。上次连接成功是 ${Data.clock(x.stale)}。`)),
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
        if (a.kind === 'gpu' ? !x.gpus.length : !it(a.inst)) return h('li', { key: a.id }, h('p', { class: tone }, a.title, ' · ', a.text));
        return h('li', { key: a.id }, h('button', { class: tone, onClick: () => (a.kind === 'gpu' ? switchTab('gpu') : openDetail(a.inst)) }, h(Icon, { name: tone === 'bad' ? 'cross' : 'alert' }), h('span', null, h('b', null, a.title), h('small', null, a.text)), h(Icon, { name: 'right' })));
      }),
      more > 0 && h('li', { class: 'quiet', key: 'more' }, h('button', { class: 'soft', 'aria-haspopup': 'menu', onClick: e => openMenu('machines', e) }, h('span', null, `另外 ${other} 台推理机器有 ${more} 项异常`), h(Icon, { name: 'menu' })))));
  }
  const total = (x, key) => x.insts.reduce((n, i) => n + (i.state === 'running' ? i[key] || 0 : 0), 0);
  function Figures({ x }) {
    const queue = total(x, 'queue'), bad = x.insts.some(i => i.queueAlert);
    return h('div', { class: 'figs' },
      h('div', null, h('span', { class: 'label' }, '总生成吞吐'), h('span', { class: 'num big' }, tok(total(x, 'gen')), h('small', null, 'tok/s'))),
      h('div', null, h('span', { class: 'label' }, '处理中'), h('span', { class: 'num' }, total(x, 'proc'))),
      h('div', { class: queue ? `hot ${bad ? 'warn' : ''}` : '' }, h('span', { class: 'label' }, '排队'), h('span', { class: 'num' }, queue)));
  }

  function axis() {
    const h = S.history;
    return { rangeMs: RANGES.find(r => r[0] === (h?.range || '15m'))[2], end: h?.ts || h?.grid, offline: m()?.offline };
  }
  function freezeLabel(x) {
    const { end, rangeMs } = axis(); if (!end) return '离线 · 没有缓存';
    const d = new Date(end), cross = new Date(end - rangeMs).toDateString() !== d.toDateString();
    return `离线 · ${S.history.ts ? '数据截至' : '历史数据至'} ${cross ? `${d.getMonth() + 1}月${d.getDate()}日 ` : ''}${Data.clock(end)}`;
  }
  function readRange(range) {
    if (m().offline || range === (S.pending?.range || S.history?.range)) return;
    const request = ++S.request, mach = m(), page = S.generation;
    commit({ range, pending: { request, range, mach, page }, rangeError: '' });
    later(500, () => response(request));
  }
  function response(request, fail, ts) {
    const r = S.pending;
    if (!r || r.request !== request || m() !== r.mach || r.page !== S.generation || m().offline) return;
    if (fail) { commit({ pending: null, rangeError: '读取失败，已恢复上次时间范围', range: S.history?.range }); return; }
    if (ts) m().ts = ts;
    commit({ pending: null, history: Data.history(m(), r.range, request) });
  }
  function Range({ x }) {
    const selected = x.offline ? S.history?.range : S.pending?.range || S.history?.range;
    const index = RANGES.findIndex(r => r[0] === selected), ref = useRef(null), pos = useRef(index), run = useRef(null);
    useLayoutEffect(() => {
      const box = ref.current, w = big() ? 52 : 48, from = pos.current;
      run.current?.cancel();
      const clear = () => { box.querySelector('.range-mask')?.remove(); box.classList.remove('sliding'); };
      clear();
      if (x.offline || still() || from < 0 || from === index) {
        pos.current = index;
        if (x.offline && box.contains(document.activeElement)) (box.querySelector('button:enabled') || box.parentElement.querySelector('p'))?.focus({ preventScroll: true });
        return;
      }
      const mask = Moves.silent(document.createElement('div')); mask.className = 'range-mask';
      for (const [name] of RANGES) { const span = document.createElement('span'); span.textContent = name; mask.append(span); }
      box.append(mask); box.classList.add('sliding');
      const X = box.getBoundingClientRect().left, d = devicePixelRatio;
      const step = q => {
        pos.current = mix(from, index, q); const x = Math.round((X + w * pos.current + 3) * d) / d - X;
        mask.style.clipPath = `inset(3px ${w * 2 + 6 - x}px 3px ${x}px round 6px)`;
      };
      step(0); run.current = tween(TURN, step, clear);
      return () => { run.current?.cancel(); clear(); };
    }, [index, x.offline, S.fs]);
    const focus = it(S.focusModel), name = focus && labelOf(focus), width = big() ? 156 : 144;
    const below = focus && measure(name, 13, 600) > C() - width - 68 - 26 * S.fs;
    const chip = focus && h('button', { class: 'focus-pill', style: { '--c': focus.color }, 'aria-label': `只看 ${name}，清除筛选`, onClick: () => commit({ focusModel: null }) }, h('i'), '只看 ', h('span', null, short(name, C() - 60 - 26 * S.fs, 13)), h(Icon, { name: 'cross' }));
    return h('div', { class: 'mhead-2' },
      h('div', { ref, class: 'range-seg', role: 'group', 'aria-label': '时间范围' }, RANGES.map(([k]) => h('button', { key: k, 'aria-pressed': selected === k, disabled: x.offline && k !== selected, onClick: () => readRange(k) }, h('span', null, k)))),
      h(Swap, { k: below ? 'below' : 'beside', cls: 'clear-slot' }, h(Fold, { key: !!below, open: !!focus, cls: below ? 'below' : 'beside', ms: below ? 260 : 180 }, chip)),
      x.offline ? h('p', { class: 'small soft', tabIndex: -1 }, index < 0 ? '离线，没有可用的历史曲线' : `离线，仅可查看已缓存的 ${RANGES[index][1]}`) : S.pending ? h('p', { class: 'small soft' }, '正在读取 ', S.pending.range) : S.rangeError && h('p', { class: 'err', role: 'alert' }, S.rangeError));
  }
  const ctx = document.createElement('canvas').getContext('2d');
  function measure(text, size, weight) {
    ctx.font = `${weight} ${size * S.fs}px Hanken, "PingFang SC", sans-serif`;
    return ctx.measureText(text).width;
  }
  function short(name, limit, size = 12, suffix = '') {
    const letters = Array.from(name);
    if (measure(name + suffix, size, 600) <= limit) return name + suffix;
    for (let n = letters.length - 1; n > 0; n--) {
      const a = Math.floor(n / 2), text = letters.slice(0, a).join('') + '…' + letters.slice(a - n).join('') + suffix;
      if (measure(text, size, 600) <= limit) return text;
    }
    return '…' + suffix;
  }
  function rateText(r, full = false) {
    if (!Number.isFinite(r.gen)) return '不可用';
    if (idle(r)) return '空闲';
    const text = `${tok(r.gen)}/s`;
    if (full) return `${tok(r.gen)} tok/s`;
    if (measure(text, 11.5, 450) <= railWidth() - 15) return text;
    const n = r.gen >= 1e6 ? 1e6 : 1e3;
    return `${+(r.gen / n).toPrecision(3)}${n === 1e6 ? 'M' : 'K'}/s`;
  }
  const palette = new Map();
  function color(key) {
    const k = S.dark + key;
    if (!palette.has(k)) {
      const el = document.createElement('i'); el.style.color = key; phone.append(el);
      palette.set(k, getComputedStyle(el).color.match(/[\d.]+/g).map(Number)); el.remove();
    }
    return palette.get(k);
  }
  function RailButton({ r, name, offline }) {
    const el = useRef(null), s = useRef({ p: 0 }).current, on = S.focusModel === r.id, dim = !!S.focusModel && !on, R = railWidth();
    useLayoutEffect(() => {
      const b = el.current, c = color(r.color), n = color(offline ? 'var(--well)' : dim ? 'var(--page)' : 'var(--surface)'), wash = color('var(--wash)'), lerp = Motion.srgbLerp;
      const fill = on ? lerp(n, c, S.dark ? .10 : .08) : n, next = [!offline && !S.focusModel ? lerp(n, c, .1) : fill, fill, n];
      const skip = !s.b || s.dark !== S.dark, start = skip ? next : s.b, from = skip ? +on : s.q, angle = skip ? +on : s.angle;
      const change = s.focus && S.focusModel && s.focus !== S.focusModel;
      s.focus = S.focusModel; s.dark = S.dark;
      b.rail = p => {
        s.p = p; const [B0, B20, N] = s.b, P = lerp(N, wash, wash[3]);
        b.style.setProperty('--rail-a', `rgb(${lerp(B0, P, p).join(' ')})`);
        b.style.setProperty('--rail-b', `rgb(${lerp(B20, P, p).join(' ')})`);
      };
      const draw = t => {
        const q = ease.flow(t); s.b = start.map((a, i) => lerp(a, next[i], q)); s.q = mix(from, +on, q);
        s.angle = mix(angle, +on, change ? ease.flow(on ? (t - .4) / .6 : t / .4) : q);
        b.style.setProperty('--q', s.q);
        const corner = b.querySelector('path'); corner.style.strokeDashoffset = 1 - s.angle; corner.style.visibility = s.angle ? 'visible' : 'hidden';
        b.rail(s.p);
      };
      draw(0); const run = tween(skip ? 0 : 180, draw, null, ease.linear); return () => run.cancel();
    }, [S.focusModel, offline, S.dark, r.color]);
    return h('button', { ref: el, class: `mblock ${on ? 'on' : dim ? 'dim' : ''}`, style: { '--c': r.color }, 'data-model': r.id, 'aria-pressed': on, 'aria-label': `${labelOf(r)}，${rateText(r, true)}，点按聚焦`, onClick: () => commit({ focusModel: on ? null : r.id }) },
      h('b', null, name), h('span', null, rateText(r)), h('svg', { width: R, height: 16, 'aria-hidden': 'true' }, h('path', { d: `M${R - 13} 2 H${R - 8} A6 6 0 0 1 ${R - 2} 8 V12`, pathLength: 1 })));
  }
  function Flow({ x }) {
    const shown = x.insts.filter(i => i.series.some(Number.isFinite)), running = x.insts.filter(i => i.state === 'running'), n = running.length;
    const sum = shown.length > 8, compact = n >= 4, R = railWidth(), B = Math.max(48, L(16) * 2 + 14), rowH = big() ? 24 : 20;
    const H = compact ? Math.max(108, L(16) * 2 + 24 + (n === 4 ? rowH * 2 + 4 : rowH * 3 + 8)) : Math.max(big() ? 176 : 160, L(16) + 6 + n * B + (n - 1) * 6);
    const ref = useRef(null), prev = useRef({ h: H, w: n ? R + 8 : 0 });
    useLayoutEffect(() => {
      const wrap = ref.current; if (!wrap) return;
      const from = prev.current, w = n ? R + 8 : 0;
      const step = q => { const h = mix(from.h, H, q), width = mix(from.w, w, q); prev.current = { h, w: width }; wrap.style.setProperty('--H', `${h}px`); wrap.style.setProperty('--rail', `${width}px`); };
      step(0); const run = tween(from.h === H && from.w === w ? 0 : TURN, step); return () => run.cancel();
    }, [H, R, !!n]);
    const add = key => shown[0]?.[key]?.map((_, i) => { const vals = shown.map(l => l[key]?.[i]).filter(Number.isFinite); return vals.length ? vals.reduce((a, b) => a + b, 0) : null; });
    const lanes = sum ? [{ id: '', color: 'var(--ink)', series: add('series'), past: add('past') }] : shown;
    const focus = running.find(i => i.id === S.focusModel), preview = running.slice(0, n > 6 ? 5 : 6);
    if (n > 6 && focus && !preview.includes(focus)) preview[4] = focus;
    const names = running.map(r => short(labelOf(r), R - 15));
    return h(Fold, { open: !!(n || shown.length), cls: 'flow-fold' }, h('figure', { ref, class: 'stream-wrap', style: { '--R': R + 'px', '--B': B + 'px' } },
      h('div', { class: 'stream-main' }, h(Swap, { k: `${S.history?.range}:${sum}:${!!shown.length}`, cls: 'plot-swap' }, shown.length ? h(Fragment, null,
        sum && h('span', { class: 'sum small' }, `${shown.length} 个实例合计`),
        h(Stream, { key: `${S.history?.range}:${sum}`, lanes, focusLane: sum ? focus : null, height: H, version: S.v0 + ':' + S.v, shift: S.shift, theme: S.dark, focusId: S.focusModel, label: '生成吞吐流线图', ...axis() })) : h('div', { class: 'waiting' }, '等待采样'))),
      h('div', { class: 'rail-clip' }, h(Fold, { open: n > 0 }, h('div', { class: 'model-rail' }, h('div', { class: 'rail-title' }, '模型筛选'),
        h(Swap, { k: compact, cls: 'rail-items' }, compact ? h('button', { class: 'mblock-pack', 'aria-haspopup': 'menu', 'aria-label': `正在运行的 ${n} 个模型，点按筛选`, onClick: e => openMenu('running_models', e), style: { '--c': focus?.color || 'var(--control-line)' }, 'data-focused': !!focus },
          h(Swap, { k: S.focusModel, ms: 180, cls: 'pack-change' }, h('span', { class: 'pack-grid' }, preview.map((r, i) => h('i', { class: 'pack-tile', key: i, 'data-id': r.id, style: { '--c': r.color } }, r === focus && h(Icon, { name: 'check' }))), n > 6 && h('i', { class: 'pack-tile more' }, `+${n - 5}`))),
          h('small', null, `${n} 个`, h(Icon, { name: 'menu' }))) :
          h(Rows, { attr: 'model', ids: running.map(r => r.id), flip: true, cls: 'rail-list' }, running.map((r, i) => h(RailButton, { key: r.id, r, offline: x.offline, name: names.indexOf(names[i]) !== names.lastIndexOf(names[i]) ? short(labelOf(r), R - 15, 12, `·${r.startOrder / 10}`) : names[i] })))))))));
  }
  function Check({ on, children, onClick, disabled, cls = 'check-row' }) {
    return h('button', { class: cls, role: 'checkbox', 'aria-checked': on, disabled, onClick }, h('span', null, h('i', { class: 'checkbox' }, h(Icon, { name: 'check' })), children));
  }
  function MetricRow({ pair, x }) {
    const expId = pair.find(id => S.expMetric === id), left = expId === pair[0];
    const list = pair.map(id => Data.metricSummary(x, id, S.focusModel));
    const ref = useRef(null), record = useRef({}).current;
    useLayoutEffect(() => {
      const grid = ref.current, cells = [...grid.children], avail = (C() - 8) / 2 - 20;
      const grades = list.map(d => {
        const sizes = d.text.split('–').map(s => measure(s, 18, 480)), num = measure(d.text, 18, 480), total = num + (d.unit ? 4 + measure(d.unit, 12, 450) : 0);
        const choose = w => Math.max(...sizes) > w ? 3 : num > w ? 2 : total > w ? 1 : 0;
        return [choose(avail), choose(avail - 4)];
      });
      const key = [S.focusModel, S.metrics, W(), S.fs].join();
      const grade = Math.max(...grades.map(g => g[0])), safe = Math.max(...grades.map(g => g[1]));
      if (key !== record.key || grade >= record.grade) { record.grade = grade; record.count = 0; record.lines = grades.map(g => g[0]); }
      else if (S.v !== record.v && list.every(d => d.text !== '—')) {
        if (safe >= record.grade) record.count = 0;
        else if (++record.count >= 2) { record.grade = safe; record.count = 0; record.lines = grades.map(g => g[1]); }
      }
      record.v = S.v; record.key = key;
      const level = record.grade; grid.dataset.grade = level;
      cells.forEach((c, i) => { c.classList.toggle('wrap-unit', level > 0 && level < 3 && record.lines[i] > 0); });
      const before = record.height; grid.style.height = ''; const after = grid.offsetHeight;
      if (before && after !== record.goal) {
        record.anim?.cancel(); const step = p => { record.height = mix(before, after, p); grid.style.height = record.height + 'px'; }; step(0);
        record.anim = tween(TURN, step, () => { grid.style.height = ''; });
      } else if (!before) record.height = after; else if (before !== after) grid.style.height = before + 'px';
      record.goal = after;
    }, [S.v, S.focusModel, S.metrics, S.fs, W()]);
    useLayoutEffect(() => () => record.anim?.cancel(), []);
    return h('div', { class: 'mrow', 'data-mid': pair[0] }, h('div', { class: 'mgrid', ref }, list.map(d => {
      const id = d.def.id, active = expId === id, scope = d.def.scope, focus = scope === 'inst' ? it(S.focusModel) : null;
      const label = [scope === 'gpu' ? '整卡' : scope === 'host' ? '整机' : '', d.highest ? '最高' : ''].filter(Boolean).join(' · ');
      const [lo, hi] = d.text.split('–');
      return h('button', { class: `mcell ${active ? 'on' : ''}`, key: id, 'data-metric': id, 'aria-expanded': active, onClick: () => { commit({ expMetric: active ? null : id }); if (!active) reveal(ref.current.nextElementSibling?.querySelector('.mexp'), layers.dash); } },
        h('span', { class: 'mcell-k' }, h('span', null, d.def.label), h(Icon, { name: 'down' })),
        h('span', { class: 'mcell-v' }, h('span', null, lo), hi && h('span', null, '–', hi), d.unit && h('small', null, d.unit)),
        h('span', { class: 'scope' }, label), h(Swap, { k: S.history?.range, cls: 'spark-slot' }, h(Spark, { series: d.aggSeries, focusSeries: d.focusSeries, focusColor: focus?.color, focusId: focus?.id })));
    })), h(Fold, { open: !!expId, cls: 'mexp-fold' }, expId && h(Swap, { k: expId + S.history?.range }, h('div', { class: `connector ${left ? 'left' : 'right-side'}` }), h(Expanded, { expData: list[pair.indexOf(expId)] }))));
  }
  function MetricsBoard({ x }) {
    const picked = S.metrics, rows = [];
    for (let i = 0; i < picked.length; i += 2) rows.push(picked.slice(i, i + 2));
    const choose = metrics => commit({ metrics, expMetric: metrics.includes(S.expMetric) ? S.expMetric : null });
    const preset = Data.METRIC_PRESETS.find(p => p.list.length === picked.length && p.list.every(id => picked.includes(id)));
    return h('section', { class: 'mboard', 'aria-label': '实时指标' },
      h('div', { class: 'mhead-1' }, h('h2', null, '实时指标'), h(Pill, { main: S.pickMetrics, 'data-op': S.pickMetrics ? 'done' : 'pick', onClick: () => commit({ pickMetrics: !S.pickMetrics }) }, S.pickMetrics ? '完成' : '选择指标')),
      h(Range, { x }), h(Fold, { open: S.pickMetrics }, h('div', { class: 'mpicker' }, h('p', { class: 'small soft' }, preset ? `当前组合 · ${preset.label}` : `已选 ${picked.length} 项`),
        h('div', { class: 'mpicker-presets' }, Data.METRIC_PRESETS.map(p => h(Pill, { key: p.id, onClick: () => choose([...p.list]) }, p.label))),
        Data.METRIC_GROUPS.map(g => h('div', { key: g.id, class: 'mpicker-group' }, h('span', { class: 'cap' }, g.label), h('div', { class: 'chips' }, g.items.map(id => h(Check, { key: id, cls: 'chip', on: picked.includes(id), onClick: () => choose(picked.includes(id) ? picked.filter(k => k !== id) : Data.METRIC_ORDER.filter(k => k === id || picked.includes(k))) }, Data.METRICS[id].label))))))),
      h(Rows, { cls: 'mrows', attr: 'mid', ids: rows.map(r => r[0]), flip: true }, rows.map(pair => h(MetricRow, { key: pair[0], pair, x }))));
  }


  function Expanded({ expData }) {
    return h('div', { class: 'mexp' },
            h('div', { class: 'mexp-head' },
              h('div', null, h('b', null, expData.def.label), h('small', { class: 'soft' }, expData.def.note)),
              h('button', { class: 'icon', 'aria-label': '收起指标详图', onClick: () => commit({ expMetric: null }) }, h(Icon, { name: 'cross', size: 16 }))),
      h(MetricPlot, { breakdown: expData.breakdown, unit: expData.def.unit, ...axis() }),
            h('div', { class: 'mexp-list' }, expData.breakdown.map(b => b.inst
              ? h('button', { key: b.id, class: 'mexp-row', onClick: () => openDetail(b.id) },
                  h('i', { style: { background: b.color } }),
                  h('span', null, b.name, b.tag && h('small', { class: 'soft' }, ` · ${b.tag}`)),
                  h('b', null, b.text), h(Icon, { name: 'right', size: 14, cls: 'soft' }))
              : h('div', { key: b.id, class: 'mexp-row' },
                  h('i', { style: { background: b.color } }),
          h('span', null, b.name), h('b', null, b.text)))));
  }
  function Glance({ x }) {
    if (!x.gpus.length) return h('p', { class: 'glance soft' }, '没有读到显卡');
    const top = x.gpus.reduce((a, b) => ((b.temp ?? -1) > (a.temp ?? -1) ? b : a)), hot = top.temp >= S.prefs.temp;
    return h('button', { class: 'glance', onClick: () => switchTab('gpu') },
      h('span', { class: hot ? 'warn' : '' }, hot && [h(Icon, { name: 'alert', size: 14 }), ' '], x.gpus.length > 1 ? `最热的是显卡 ${top.index}，` : `显卡 ${top.index}　`, h('b', null, top.temp === null ? '温度不可用' : `${Math.round(top.temp)}°C`)),
      h('span', null, '剩 ', h('b', null, gib(top.total - usedOf(top)))), h(Icon, { name: 'right' }));
  }

  const askImpact = (x, a) => {
    if (a.what === 'start') return '模型加载需要一些时间，期间可以离开页面';
    if (a.what === 'abort') return '本次启动会立即中止，模型不会完成加载';
    const n = x.proc + x.queue, cut = x.proc === null || x.queue === null ? '暂时读不到请求数，正在处理和排队的请求会中断' : n ? `会中断 ${n} 个请求` : '当前没有请求';
    return a.what === 'stop' ? `${cut}，停止后不再接收新请求` : `${cut}，重新加载期间暂不可用`;
  };
  function Row({ x }) {
    const asking = !S.detail && S.ask?.what && S.ask.id === x.id, act = S.doing[x.id], on = x.state === 'running', can = (on || x.state === 'starting') && (held?.key || m().key) !== 'read';
    const split = held?.split ?? (big() || C() < 320), locked = m().key === 'read' || !!act || m().offline || m().tasks.some(t => t.instId === x.id && t.state === 'running');
    const action = (op, icon) => h('button', { class: split ? `btn ${icon === 'stop' ? 'danger' : ''}` : 'icon', 'data-op': op, 'aria-label': `${OPS[op]} ${labelOf(x)}`, disabled: locked || !!(op === 'restart' && x.blocked), onClick: () => ask(x.id, op) }, split ? OPS[op] : h(Icon, { name: icon }));
    const nameWidth = C() - 37 - (!split && can ? (on ? 107 : 57) : 0);
    const body = h('div', { class: 'inst-parts' }, h('button', { class: 'inst-open', 'aria-label': `${labelOf(x)}，${NAMES[x.state]}，查看详情`, onClick: () => openDetail(x.id) },
      h('i'), h('div', { class: 'inst-body' }, h('div', { class: 'inst-top' }, h('b', null, short(labelOf(x), nameWidth * 1.88, 15))),
        h('div', { class: 'inst-state' }, h(State, { x }), x.revisionPending && h('span', { class: 'badge warn' }, '待重启生效')),
        h('div', { class: 'inst-read' }, act ? DOING[act] : S.why[x.id] || x.blocked || (on ? [
          h('span', null, h('b', null, rateText(x, true))), h('span', { class: x.queueAlert ? 'warn' : '' }, `排队 ${x.queue ?? '不可用'}`), h('span', null, `显存 ${gib(x.vram)}`)
        ] : x.state === 'starting' ? `已用 ${secs(x.startAt)}，可以离开` : x.short || x.reason || `停了 ${ago(x.since)}`))), h(Icon, { name: 'right' })),
      can && h('div', { class: 'inst-ops' }, on && action('restart', 'restart'), action(on ? 'stop' : 'abort', 'stop')));
    return h('li', { 'data-inst': x.id, class: `inst ${split ? 'stacked' : ''} ${on ? '' : 'off'} ${asking ? 'is-asking' : ''}`, style: { '--c': x.color } }, body);
  }
  function TaskStrip({ x }) {
    const tasks = x.tasks.filter(t => ['running', 'queued'].includes(t.state)), t = tasks[0];
    return h(Fold, { open: !!t }, t && h(Swap, { k: t.id }, h('button', { class: 'task-strip', onClick: e => openSub('tasks', e) },
      h('div', { class: 'task-strip-top' }, h('b', null, '后台任务', tasks.length > 1 ? ` · ${tasks.length} 项` : ''), h(Icon, { name: 'right' })),
      h('div', null, t.title), h('div', { class: 'small soft' }, t.step), t.totalMib > 0 && h('div', { class: 'task-strip-bar' }, h(Pour, { p: t.doneMib / t.totalMib, tall: 16, label: t.title }), h('span', { class: 'small soft' }, pct(t.doneMib / t.totalMib))))));
  }
  function dismissPast(id, dx = 0) {
    const x = m(), item = x.recent.find(a => a.id === id); if (!item || item.removing) return;
    const row = [...layers.dash.querySelectorAll('[data-past]')].find(el => el.dataset.past === id);
    const w = row.offsetWidth, height = row.offsetHeight, single = x.recent.length <= 2;
    item.removing = true; row.inert = true;
    const done = () => { x.recent = x.recent.filter(a => a !== item); if (m() === x) paint(); };
    if (single) done();
    const target = single ? layers.dash.querySelector(`[data-past="${id}"]`) : row;
    if (!target) return;
    const opacity = 1 - Math.min(Math.abs(dx) / 260, .8);
    tween(TURN, t => {
      if (!single) target.style.height = height * (1 - ease.flow(t)) + 'px';
      target.style.transform = `translateX(${mix(dx, dx > 0 ? w : -w, ease.flow(t))}px)`;
      target.style.opacity = opacity * Math.max(0, 1 - t / .6);
    }, single ? null : done, ease.linear);
  }
  function swipe(e, id) {
    const el = e.currentTarget; if (e.clientX - phone.getBoundingClientRect().left <= 24 || e.target.closest('button')) return;
    let dx = 0;
    const move = ev => {
      const x = ev.clientX - e.clientX, y = ev.clientY - e.clientY;
      if (Math.abs(y) > Math.abs(x) && Math.abs(y) > 8) { up(); return; }
      dx = x; el.style.transform = `translateX(${dx}px)`; el.style.opacity = 1 - Math.min(Math.abs(dx) / 260, .8);
    };
    const up = ev => {
      removeEventListener('pointermove', move); removeEventListener('pointerup', up); removeEventListener('pointercancel', up);
      if (ev?.type === 'pointerup' && Math.abs(dx) > 110 && el.isConnected) dismissPast(id, dx);
      else tween(TURN, p => { el.style.transform = `translateX(${dx * (1 - p)}px)`; el.style.opacity = 1 - Math.min(Math.abs(dx) / 260, .8) * (1 - p); });
    };
    addEventListener('pointermove', move); addEventListener('pointerup', up); addEventListener('pointercancel', up);
  }
  function Past({ x }) {
    const all = x.recent, many = all.length > 1;
    return h(Fold, { open: !!all.length }, h(Swap, { k: many }, h('div', { class: 'past' },
      many && h('button', { class: 'li past-line', 'aria-expanded': !!S.open.past, onClick: () => commit({ open: { ...S.open, past: !S.open.past } }) }, h('span', null, `已恢复异常 ${all.length} 条`), h(Icon, { name: 'down' })),
      h(Fold, { open: !many || !!S.open.past }, h('ul', null, all.map(a => h('li', { key: a.id, 'data-past': a.id, onPointerDown: e => swipe(e, a.id) }, h('div', null, h(Icon, { name: 'check', cls: 'good', size: 14 }), h('span', null, a.text), h(Pill, { onClick: () => dismissPast(a.id) }, h(Icon, { name: 'cross' }), '划掉')))))),
      h('small', { class: 'soft' }, '划掉仅隐藏手机上的记录'))));
  }
  function Dash({ x }) {
    const find = x.insts.length > 8, full = x.key === 'full';
    const list = held?.rows || x.insts.filter(i => (!find || !S.q || labelOf(i).toLowerCase().includes(S.q.toLowerCase())) && (!find || !S.only || ['failed', 'disconnected', 'unavailable'].includes(i.state) || i.queueAlert));
    const hist = S.history, data = hist ? { ...x, insts: x.insts.map(i => ({ ...i, ...hist.insts[i.id] })), gpus: x.gpus.map((g, i) => ({ ...g, ...hist.gpus[i] })), hostMemSeries: hist.hostMemSeries } : x;
    return layer('dash', x.offline ? 'late' : '', h(Head, { x }), h(Lost, { key: `${x.id}:${S.v0}`, x }),
      h(Swap, { k: x.loading ? 'loading' : x.error ? 'error' : 'data', now: !!x.error }, x.loading ? h('p', { class: 'empty', role: 'status' }, `正在连接 ${x.name}`) : x.error ? h(Note, { tone: 'bad', row: h(Pill, { onClick: retry }, '重试') }, x.error) : h(Fragment, null,
        h(Todo, { x }), h(Past, { x }), h(TaskStrip, { x }), h(Figures, { x }), h(Flow, { x: data }), h(MetricsBoard, { x: data }), h(Glance, { x }),
        h('div', { class: 'inst-sec-head' }, h('h2', null, '生产实例', x.insts.length > 0 && ` ${x.insts.length}`), full && x.insts.length > 0 && h(Pill, { disabled: x.offline, onClick: e => openSub('launch', e) }, h(Icon, { name: 'plus' }), '开启生产')),
        h(Fold, { open: find }, h('div', { class: 'search' }, h('label', null, h(Icon, { name: 'find' }), h('input', { placeholder: '查找实例', value: S.q, 'aria-label': '查找实例', onInput: e => commit({ q: e.currentTarget.value }) })), h(Check, { cls: 'chip', on: S.only, onClick: () => commit({ only: !S.only }) }, '只看异常'))),
        x.insts.length || held ? h(Rows, { tag: 'ul', cls: 'insts', attr: 'inst', ids: list.map(i => i.id), flip: true, scope: x.id }, list.map(i => h(Row, { x: i, key: i.id }))) : h('div', { class: 'empty-box' }, h('p', { class: 'soft' }, '这台推理机器还没有生产实例。'), full && h('div', { class: 'stack' }, ['开启生产', '接管已有服务'].map((text, i) => h('button', { class: `btn wide ${i ? '' : 'main'}`, disabled: x.offline, onClick: e => openSub(i ? 'takeover' : 'launch', e) }, text)))),
        find && !list.length && h('p', { class: 'empty' }, '没有符合的实例', h(Pill, { onClick: () => commit({ only: false, q: '' }) }, '清除筛选')))));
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
        h(Strands.Capacity, { g, name }),
        g.legacy ? h('p', { class: 'small soft' }, '每个实例在这张卡上占多少，现在读不到。')
          : h('div', { class: 'vram-parts' },
            g.parts.map(p => h(name(p.id) ? 'button' : 'div', { class: 'part', key: p.id, onClick: name(p.id) ? () => openDetail(p.id) : undefined }, h('i', { style: { '--c': name(p.id)?.color } }), h('span', null, labelOf(name(p.id) || { name: p.id })), h('span', { class: 'part-num' }, gib(p.gib)), name(p.id) && h(Icon, { name: 'right', cls: 'soft' }))),
              h('div', { class: 'part part-other', key: 'o' }, h('i'), h('span', null, '其他程序'), h('span', { class: 'part-num' }, g.other ? gib(g.other) : '不可用')),
              h('div', { class: 'part', key: 'f' }, h('i', { style: { height: '1.5px', background: 'var(--ink)' } }), h('span', null, '剩余'), h('span', { class: 'part-num' }, gib(g.total - used))))),
      g.legacy ? h('div', { class: 'plot' }, h('div', { class: 'plot-head' }, h('span', null, '最近 15 分钟'), h('span', null, '不可用')))
        : [h('div', { 'data-block': '', class: 'plot', key: 'u' }, h('div', { class: 'plot-head' }, h('span', null, '利用率'), h('span', null, '100%')), h(Line, { values: g.utils, low: 0, high: 100 })),
        h('div', { 'data-block': '', class: 'plot', key: 't' }, h('div', { class: 'plot-head' }, h('span', null, '温度'), h('span', null, '100°C')), h(Line, { values: g.temps, low: 30, high: 100, limit: S.prefs.temp }), h(Strands.Axis, axis()))],
      full && h('div', { class: 'gpu-ctrl' },
        h('button', { class: 'li', role: 'switch', 'aria-checked': g.monitored !== false, onClick: () => { g.monitored = g.monitored === false; commit({}); snack(g.monitored ? `已开启显卡 ${g.index} 监控` : `已关闭显卡 ${g.index} 监控，不影响推理`); } },
          h('span', null, '参与监控', h('small', null, '关闭后不计入看板显卡汇总，不影响模型使用')), h('span', { class: 'switch' })),
        h(Swap, { k: editingNote ? 'edit' : 'view' }, editingNote
          ? h(EditBox, { label: '显卡备注' })
          : h('button', { class: 'li go', onClick: () => beginEdit({ what: 'gpunote', id: g.id, text: g.note || '' }) },
            h('span', null, '备注'), h('span', { class: 'right' }, g.note || '未填写'), h(Icon, { name: 'edit' })))));
    if (one) return h('section', { class: 'card' }, h('div', { class: 'card-main', 'data-block': '' }, h('h2', null, `显卡 ${g.index}`, h('span', null, g.name + (g.note ? ` · ${g.note}` : ''))), h('div', { class: 'temp' }, h('span', null, g.temp === null ? '不可用' : Math.round(g.temp), h('i', null, ' °C')), hot && h('small', null, h(Icon, { name: 'alert', size: 13 }), `超过 ${S.prefs.temp}°C`))), body);
    return h('section', { class: 'card' }, h('button', { class: 'card-head', 'aria-expanded': Boolean(open), onClick: () => commit({ open: { ...S.open, [g.id]: !open } }) }, h('span', null, h('b', null, `显卡 ${g.index}　`, h('span', { class: 'soft', style: { fontWeight: 450 } }, g.name)), h('small', null, h('span', { class: hot ? 'warn' : '' }, hot && h(Icon, { name: 'alert', size: 12 }), g.temp === null ? '温度不可用' : `${Math.round(g.temp)}°C`), h('span', null, `${Math.round(g.power)} W`), h('span', null, pct(g.util)), h('span', null, `${Math.round(used)} / ${g.total} GiB`))), h('span', { class: 'turn', style: { flex: 'none' } }, h(Icon, { name: 'down' }))), h(Fold, { open: Boolean(open) }, body));
  }
  const Gpus = ({ x }) => layer('gpu', x.offline ? 'late' : '', h(Head, { x }), h(Lost, { key: `g-${x.id}:${S.v0}`, x, at: 'gpu' }),
    x.loading ? h('p', { class: 'empty' }, `正在连接 ${x.name}`) : x.gpus.length ? x.gpus.map(g => h(Card, { key: g.id, g, x, one: x.gpus.length === 1 })) : h('p', { class: 'empty' }, '没有读到显卡'),
    x.hostSpec && h('section', { class: 'section host-spec' },
      h('div', { class: 'sec-head' }, h('h2', { class: 'cap' }, '推理机器硬件'), x.key === 'full' && h(Pill, { onClick: () => { x.hostSpec.probedAt = '刚刚'; commit({}); snack('已重新探测推理机器硬件'); } }, '重新探测硬件')),
      h('dl', { class: 'facts', style: { marginTop: '8px' } },
        [['处理器', `${x.hostSpec.cpu}（${x.hostSpec.cores} 核 / ${x.hostSpec.threads} 线程）`], ['物理内存', `${x.hostSpec.memUsed.toFixed(1)} / ${x.hostSpec.memTotal} GiB`], ['上次探测', x.hostSpec.probedAt]].map(([k, v]) => h('div', { key: k }, h('dt', null, k), h('dd', null, v))))));

  /* ---------- 日志箱与升级版实例详情（概览 / 配置） ---------- */
  function LogBox({ lines, open }) {
    const pre = useRef(null), runAnim = useRef(null), shortH = useRef(0), openRef = useRef(open);
    const [full, setFull] = useState(open);
    const manual = useRef(false);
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
        if (!manual.current) pre.current.scrollTop = pre.current.scrollHeight;
      };
      runAnim.current ??= value(open ? 0 : 1, paintBox);
      paintBox(runAnim.current.now);
      if (runAnim.current.goal !== (open ? 1 : 0)) runAnim.current.go(open ? 1 : 0, TURN, () => {
        if (!pre.current) return;
        pre.current.style.height = pre.current.style.overflow = '';
        if (!openRef.current) { manual.current = false; setFull(false); } else if (!manual.current) pre.current.scrollTop = pre.current.scrollHeight;
      });
    }, [open, showFull]);
    useLayoutEffect(() => () => runAnim.current?.stop(), []);
    return h('pre', { class: `log ${open ? 'long' : ''}`, ref: pre, onWheel: () => { manual.current = true; }, onTouchMove: () => { manual.current = true; } }, (showFull ? lines : lines.slice(-5)).join('\n'));
  }

  function Detail() {
    const x = it(S.shown), mach = m();
    if (!x) return layer('detail', '', h(BackBar), h(Note, { tone: 'bad' }, '该生产实例已删除或不存在。'));
    const on = x.state === 'running', bad = x.state === 'failed', full = mach.key === 'full', why = S.why[x.id];
    const hist = x.series.some(v => v !== null), logOpen = Boolean(S.open.log);
    const scope = `${S.scene}:${S.cur}:${S.v0}:${x.id}`;
    const editingName = S.edit?.what === 'rename' && S.edit.id === x.id;
    const cfg = S.cfgDraft || { host: x.host, port: String(x.port), fwId: x.fwId, modelPath: x.modelPath, autostart: x.autostart, args: x.args.map(a => ({ ...a })), env: x.env.map(e => ({ ...e })), restartSec: String(x.restartSec) };
    const patchCfg = p => commit({ estimated: false, cfgDraft: { ...cfg, ...p } });
    const [newFlag, setNewFlag] = useState('--cache-type-k');
    const [newFlagVal, setNewFlagVal] = useState('q8_0');

    const goEditPort = () => {
      if (hasDirty()) return protect(goEditPort);
      const ticket = ++configSeq, owner = pageKey();
      commit({ detailTab: 'cfg', cfgLoading: true, edit: null, editIds: false, idsDraft: null });
      requestFocus('port');
      const ready = () => { if (ticket === configSeq && pageKey() === owner && S.detailTab === 'cfg' && mach.key === 'full') commit({ cfgLoading: false }); };
      if (S.configDelay) later(S.configDelay, ready); else ready();
    };
    const changeTab = detailTab => { if (S.detailTab === detailTab) return; protect(() => { cancelLocate(); configSeq++; commit({ detailTab, cfgLoading: false, edit: null, editIds: false, idsDraft: null }); }); };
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
              full && h('button', { class: 'icon', disabled: S.editIds, 'aria-label': '修改显示名称', onClick: () => beginEdit({ what: 'rename', id: x.id, text: x.displayName || x.name }) }, h(Icon, { name: 'edit', size: 17 })))),
        h('div', { class: 'd-sub' },
          h(State, { x }),
          on && h('span', { class: 'small soft' }, `　${ago(x.since)}`),
          x.state === 'starting' && h('span', { class: 'small soft' }, `　已用 ${secs(x.startAt)}，可以离开`),
          x.revisionPending && h('span', { class: 'badge warn' }, '配置已改，重启生效'))),
      h('div', { class: 'seg-bar' },
        h('button', { 'aria-selected': S.detailTab === 'over', onClick: () => changeTab('over') }, '概览'),
        h('button', { 'aria-selected': S.detailTab === 'cfg', onClick: () => changeTab('cfg') }, '配置与修订'),
        h(Glider, { index: S.detailTab === 'over' ? 0 : 1, count: 2, ms: 260, full: true })),
      why && h('p', { class: 'warn', style: { marginTop: '10px' }, role: 'status' }, why),
      h(Swap, { k: S.detailTab, now: bad && S.detailTab === 'over' || !full }, S.detailTab === 'over'
        ? h('div', null,
            h(Fold, { key: `fail-${scope}`, open: bad, snapIn: true, cls: 'fail-fold' }, bad && h(Fragment, null,
              h('div', { class: 'fail', role: 'alert' }, x.reason),
              x.portInUse && full && h('div', { class: 'row-pills', style: { marginTop: '6px' } },
                h(Pill, { main: true, onClick: () => commit({ ask: { id: 'changeport', instId: x.id, start: true } }) }, '换回环空闲端口并启动'),
                h(Pill, { onClick: goEditPort }, '手动改端口')),
              x.log.length > 0 && h(LogBox, { lines: x.log, open: logOpen }),
            x.log.length > 0 && h(Pill, { 'aria-expanded': logOpen, onClick: () => commit({ open: { ...S.open, log: !logOpen } }) }, logOpen ? '只看最后 5 行' : '查看最近 200 行', h(Icon, { name: 'down' })))),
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
              h('div', { class: 'kv-head' }, h('span', { class: 'soft' }, '模型标识（统一端口转发用）'), full && !S.editIds && h(Pill, { disabled: editingName, onClick: () => { commit({ editIds: true, idsDraft: { ids: [...x.ids], text: '' } }); requestFocus('ids'); } }, h(Icon, { name: 'edit' }), '编辑')),
              h(Swap, { k: S.editIds ? 'edit' : 'view' }, S.editIds ? h(IdEditor, { x })
                  : h('div', { class: 'id-chips' }, x.ids?.length ? x.ids.map(id => h('span', { key: id, class: 'badge neutral mono' }, id)) : h('span', { class: 'small soft' }, '未挂到统一端口')))),
              h('div', { class: 'kv-block' },
                h('div', { class: 'kv-head' }, h('span', { class: 'soft' }, '直连地址'), h('code', { class: 'mono' }, x.addr)),
                full && h('div', { class: 'row-pills' },
                h(Pill, { onClick: goEditPort }, '修改端口'),
                  h(Pill, { onClick: () => commit({ ask: { id: 'changeport', instId: x.id, start: on } }) }, '换回环空闲端口'),
                x.host !== '127.0.0.1' && on && h(Pill, { onClick: () => commit({ ask: { id: 'adopt', instId: x.id } }) }, '让统一端口接过')))),
          !bad && h('section', { class: 'section' },
            h('button', { class: 'li go', 'aria-expanded': logOpen, onClick: () => commit({ open: { ...S.open, log: !logOpen } }) }, h('span', null, '运行日志'), h(Icon, { name: 'down' })),
            h(Fold, { open: logOpen }, x.log.length ? h(LogBox, { lines: x.log, open: true }) : h('p', null, '暂无日志'))),
            h('dl', { class: 'facts' }, h('h2', null, '基本信息'),
              [['服务名', x.name], ['框架版本', x.fw], ['模型权重', x.model], ['修订', `#${x.rev}`], ['重启次数', `${x.restarts} 次`], ['开机自启', x.autostart ? `已开启（顺位 #${Math.max(1, mach.insts.filter(z => z.autostart).indexOf(x) + 1)}）` : '手动启动']].map(([k, v]) => h('div', { key: k }, h('dt', null, k), h('dd', null, v)))))
        : !full
          ? h('div', { class: 'gate' }, h(Note, { row: h(Pill, { main: true, onClick: e => startBind('scan', 'key', e) }, '更换管理密钥') }, '修改配置、端口、参数与回退修订需要「完全」权限的管理密钥。'))
          : S.cfgLoading ? h('p', { role: 'status' }, '正在读取配置') : h('div', { class: 'cfg-page' }, S.formError && h('p', { class: 'err', role: 'alert' }, S.formError),
              h('section', { class: 'section' },
                h('h2', { class: 'cap' }, '直连地址与端口'),
                h('div', { class: 'port-pair', style: { marginTop: '10px' } },
                  h('label', { class: 'field-sm' }, h('span', null, '监听地址'),
                    h('input', { class: 'text mono', value: cfg.host, onInput: e => patchCfg({ host: e.currentTarget.value }) })),
                  h('label', { class: 'field-sm' }, h('span', null, '监听端口'),
                  h('input', { class: 'text mono', 'data-port-input': '1', ref: el => fieldRef('port', el), inputMode: 'numeric', value: cfg.port, onInput: e => patchCfg({ port: e.currentTarget.value }) }))),
                h('p', { class: 'small soft', style: { marginTop: '6px' } }, '改完后点底部「保存并重启」生效；想自动分配回环空闲端口请到概览点「换回环空闲端口」。')),
              h('section', { class: 'section' },
                h('h2', { class: 'cap' }, '框架与模型权重'),
              radios(mach.frameworks.map(f => [f.id, `${f.framework} ${f.version}`]), cfg.fwId, fwId => patchCfg({ fwId })),
              radios(mach.models.filter(md => md.role !== '配套权重').map(md => [md.path, md.name]), cfg.modelPath, modelPath => patchCfg({ modelPath })),
                h('button', { class: 'li', style: { marginTop: '6px' }, role: 'switch', 'aria-checked': cfg.autostart, onClick: () => patchCfg({ autostart: !cfg.autostart }) },
                  h('span', null, '开机自启'), h('span', { class: 'switch' }))),
              h('section', { class: 'section' },
              h('div', { class: 'sec-head' }, h('h2', { class: 'cap' }, '启动参数'), h(Pill, { 'aria-expanded': !!S.addingArg, onClick: () => commit({ addingArg: !S.addingArg }) }, '添加参数', h(Icon, { name: 'down' }))),
              h(Pill, { onClick: () => commit({ estimated: true }) }, '估算占用'), S.estimated && h('div', { class: 'est-bar' },
                  h('span', null, `预计显存 ${estVram.toFixed(1)} GiB`),
                  h('span', { class: `badge ${estFit ? 'good' : 'bad'}` }, estFit ? '放得下' : '显存不足')),
              h(Fold, { open: !!S.addingArg },
                  h('div', { class: 'inline-form' },
                    h('label', { class: 'field-sm' }, h('span', null, '从参数目录选择'),
                      h('select', { class: 'text mono', value: newFlag, onChange: e => setNewFlag(e.currentTarget.value) },
                        Data.PARAM_CATALOG.map(p => h('option', { key: p.flag, value: p.flag }, `${p.flag} · ${p.desc}`)))),
                    h('label', { class: 'field-sm' }, h('span', null, '参数值（开关可留空）'),
                      h('input', { class: 'text mono', value: newFlagVal, onInput: e => setNewFlagVal(e.currentTarget.value) })),
                  h('div', { class: 'row-end' }, h(Pill, { main: true, onClick: () => { S.addingArg = false; patchCfg({ args: [...cfg.args, { flag: newFlag, value: newFlagVal.trim() }] }); snack(`已添加 ${newFlag}`); } }, '加入列表')))),
                h('div', { class: 'arg-list' }, cfg.args.map((a, idx) => h('div', { key: `${a.flag}-${idx}`, class: 'arg-row' },
                  h('code', { class: 'mono' }, a.flag),
                a.hidden ? h('span', { class: 'badge neutral' }, '值已隐藏') : h('input', { class: 'text mono', value: a.value, placeholder: '开关', 'aria-label': `${a.flag} 的值`, onInput: e => patchCfg({ args: cfg.args.map((z, k) => (k === idx ? { ...z, value: e.currentTarget.value } : z)) }) }),
                  h('button', { class: 'icon', 'aria-label': `删除 ${a.flag}`, onClick: () => patchCfg({ args: cfg.args.filter((_, k) => k !== idx) }) }, h(Icon, { name: 'cross', size: 15 })))))),
              h('section', { class: 'section' },
              h('button', { class: 'li go', 'aria-expanded': !!S.preview, onClick: () => commit({ preview: !S.preview }) },
                  h('span', null, h('b', null, '环境变量与启动命令预览')), h(Icon, { name: 'down' })),
              h(Fold, { open: !!S.preview },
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
                !rv.current && h(Pill, { onClick: () => confirmAction(`回滚到修订 #${rv.rev}？`, '确认回滚', () => { x.rev = rv.rev; x.revisionPending = on; commit({ cfgDraft: null }); snack(`已回滚到修订 #${rv.rev}`); }) }, '回退'))))),
              h('section', { class: 'section' },
                h('button', { class: 'btn danger wide', onClick: () => commit({ ask: { id: 'delete_inst', instId: x.id } }) }, '删除生产实例')))));
  }

  /* ---------- 设置（延续清爽三组 + 看板指标默认组合入口） ---------- */
  const KINDS = [['failed', '启动失败'], ['crash', '反复崩溃'], ['exited', '意外退出'], ['queue', '排队'], ['slow', '首 token 延迟变慢'], ['hot', '显卡过热'], ['lost', '连不上推理机器']];
  const box = () => S.machines.find(y => y.id === S.subShown?.id);
  const late = y => Data.now() - y.checked > 45 * 60_000;
  const woe = y => ({ wrong: '地址连错机器', key: '管理密钥失效', old: '版本太旧', domain: '域名没登记', lan: '没有局域网权限' }[y.trouble] || y.error || (y.offline && (y.away ? '当前网络到不了' : '连不上')));
  const routeText = y => y.loading ? '正在连接' : ROUTES[y.addrs[y.route].kind];
  const nextTheme = now => { const same = sys.matches ? 'dark' : 'light', other = sys.matches ? 'light' : 'dark'; return now === 'auto' ? other : now === other ? same : 'auto'; };
  const LOOKS = { auto: '跟随系统', light: '浅色', dark: '深色' };
  function Look() {
    return h('button', { class: 'look icon', 'data-look': S.theme, 'aria-label': `外观：${LOOKS[S.theme]}，点一下换成${LOOKS[nextTheme(S.theme)]}`, onClick: e => setTheme(nextTheme(S.theme), e) },
      h('svg', { class: 'theme-ico', width: 20, height: 20, viewBox: '0 0 20 20', 'aria-hidden': 'true' }, h('mask', { id: 'look-mask', maskUnits: 'userSpaceOnUse', x: 0, y: 0, width: 20, height: 20 }, h('rect', { width: 20, height: 20, fill: '#fff' }), h('circle', { class: 'bite', cx: 10, cy: 10, r: 6.4, fill: '#000' }), h('path', { class: 'half', d: 'M10 4.6A5.4 5.4 0 0 0 10 15.4Z', fill: '#000' })),
        h('g', { mask: 'url(#look-mask)' }, h('circle', { class: 'core', cx: 10, cy: 10, r: 7, fill: 'currentColor' })), h('g', { class: 'rays', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round' }, Array.from({ length: 8 }, (_, i) => h('path', { key: i, d: 'M10 1.9V3.6', transform: `rotate(${i * 45} 10 10)` })))));
  }
  function Settings() {
    const off = KINDS.filter(([k]) => !S.prefs[k]).length, slow = S.machines.filter(late).length;
    const notes = S.noPerm ? ['通知权限没开', 'warn'] : slow ? [S.machines.length > 1 ? `${slow} 台超过 45 分钟没检查` : '超过 45 分钟没检查', 'warn'] : [off === KINDS.length ? '全部关闭' : off ? `关了 ${off} 种` : ''];
    return layer('set', '', h('div', { class: 'page-top' }, h('h1', null, '设置'), h(Look)),
      h('section', { class: 'section', 'data-step': 1 }, h('div', { class: 'sec-head' }, h('h2', { class: 'cap' }, '推理机器'), h(Pill, { onClick: e => startBind('home', 'new', e) }, '绑定另一台')),
        h('div', { class: 'list' }, S.machines.map((y, i) => { const bad = woe(y); return h(Go, { key: y.id, id: y.id, name: y.name, tag: S.machines.length > 1 && i === S.cur && '看板正在看', right: bad || routeText(y), tone: bad ? 'bad' : '', onClick: e => openSub('box', e, y.id) }); }))),
      h('section', { class: 'section', 'data-step': 2 }, h('h2', { class: 'cap' }, '通用'),
        h('div', { class: 'list' },
          h(Go, { id: 'notes', name: '通知', right: notes[0], tone: notes[1], onClick: e => openSub('notes', e) }),
          h(Go, { id: 'dash-metrics', name: '选择看板指标', right: `已选 ${S.metrics.length} / 13 项`, onClick: () => { commit({ pickMetrics: true }); switchTab('dash'); reveal($('.mpicker', layers.dash), layers.dash); } }))),
      h('section', { class: 'section', 'data-step': 3 }, h('h2', { class: 'cap' }, '关于'),
        h(Update)));
  }

  /* ---------- 原位编辑框（地址、温度、显卡备注、实例改名） ---------- */
  const addrKeys = new WeakMap(); let addrSeq = 0;
  const addrKey = a => { let k = addrKeys.get(a); if (!k) addrKeys.set(a, k = ++addrSeq); return k; };
  const setAddrs = list => { const x = box(), using = x.addrs[x.route]?.url; x.addrs = list; x.route = Math.max(0, list.findIndex(a => a.url === using)); };
  const fields = new Map();
  function fieldRef(key, el) { if (el) fields.set(key, el); else fields.delete(key); }
  function cancelLocate() { if (!locating) return; cancelAnimationFrame(locating.frame); locating.run?.cancel(); locating = null; }
  function reveal(el, layer, done) {
    if (!el || !layer) return;
    const rect = el.getBoundingClientRect(), box = phone.getBoundingClientRect(), from = layer.scrollTop;
    const host = el.closest('.inst'), tr = host ? getComputedStyle(host).transform : 'none';
    const ty = (tr && tr !== 'none' ? new DOMMatrixReadOnly(tr).m42 : 0) + (host?.style.translate ? parseFloat(host.style.translate.split(' ')[1]) || 0 : 0);
    const bottom = Math.min(box.bottom - S.keyboard - 8, dock?.box && !dock.box.hidden ? dock.box.getBoundingClientRect().top - 8 : Infinity);
    const closing = layer.querySelector('.mexp-fold[inert]');
    const shift = closing && closing.getBoundingClientRect().bottom <= rect.top - ty ? closing.offsetHeight : 0;
    const topPos = rect.top - ty - shift, bottomPos = rect.bottom - ty - shift;
    let delta = topPos < box.top + 44 ? topPos - box.top - 44 : Math.max(0, bottomPos - bottom);
    if (rect.height > bottom - box.top - 44) delta = topPos - box.top - 44;
    const run = tween(Math.abs(delta) < .5 ? 0 : TURN, p => { layer.scrollTop = from + Math.ceil(delta * p); }, done);
    for (const type of ['wheel', 'pointerdown']) layer.addEventListener(type, () => run.cancel(), { once: true }); return run;
  }
  function requestFocus(key) {
    cancelLocate(); const owner = pageKey(), job = locating = { key };
    const wait = () => {
      if (job !== locating || owner !== pageKey() || S.covered) return;
      const el = fields.get(key);
      if (!el && S.cfgLoading || el?.closest('.swap')?.querySelector(':scope > .swap-ghost')?.style.opacity > 0) { job.frame = requestAnimationFrame(wait); return; }
      if (!el?.isConnected || el.closest('[inert]')) return;
      job.run = reveal(el, el.closest('.layer'), () => {
        if (locating !== job || !el.isConnected || el.disabled) return;
        locating = null; el.focus({ preventScroll: true });
      });
    };
    job.wait = wait; wait();
  }
  let editBack;
  const beginEdit = edit => {
    if (S.edit && dirty()) { snack('先保存或取消正在改的这一项'); return; }
    const origin = document.activeElement;
    editBack = origin?.closest('.swap') || origin?.closest('.section');
    commit({ edit: { ...edit, was: edit.text, err: '' } }); requestFocus('edit');
  };
  function radios(items, current, onChange) {
    return h('div', { class: 'chips', role: 'radiogroup' }, items.map(([id, label]) => h('button', { key: id, class: 'chip', role: 'radio', 'aria-checked': current === id, onClick: () => { if (id !== current) onChange(id); } }, h('span', null, h('i', { class: 'radio-dot' }), label))));
  }
  function IdEditor({ x }) {
    const d = S.idsDraft, patch = p => commit({ idsDraft: { ...d, ...p, dirty: true } });
    const finish = () => commit({ editIds: false, idsDraft: null });
    const save = () => {
      const ids = [...new Set([...d.ids, ...d.text.split(/[,，]/).map(s => s.trim()).filter(Boolean)])];
      const f = m().forward;
      if (f.models.some(md => md.inst !== x.id && ids.includes(md.id))) { patch({ err: '模型标识已被其他生产实例使用' }); return; }
      x.ids = ids; f.models = [...f.models.filter(md => md.inst !== x.id), ...ids.map(id => ({ id, inst: x.id }))]; finish(); snack('模型标识已保存，立即生效');
    };
    return h('div', { class: 'editing' }, h(Rows, { attr: 'mid', ids: d.ids }, d.ids.map(id => h('div', { class: 'li', key: id, 'data-mid': id }, h('span', null, id), h('button', { class: 'icon', 'aria-label': `移除 ${id}`, onClick: () => patch({ ids: d.ids.filter(i => i !== id) }) }, h(Icon, { name: 'cross' }))))),
      h('input', { class: 'text mono', ref: el => fieldRef('ids', el), placeholder: '多个标识用逗号隔开', value: d.text, onInput: e => patch({ text: e.target.value, err: '' }) }), d.err && h('p', { role: 'alert', class: 'err' }, d.err),
      h('div', { class: 'row' }, h('button', { class: 'btn', onClick: finish }, '取消'), h('button', { class: 'btn main', onClick: save }, '保存')));
  }
  function dirty() { return Boolean(S.edit) && S.edit.text !== S.edit.was; }
  function editError(text) {
    commit({ edit: { ...S.edit, err: text } });
    fields.get('edit')?.focus({ preventScroll: true });
  }
  function saveEdit(e) {
    e?.preventDefault();
    const { what, i, id, text } = S.edit, trimmed = text.trim();
    if (!dirty() && what !== 'new') { commit({ edit: null }); return; }
    if (what === 'fwDir') { m().fwDir = trimmed; commit({ edit: null }); snack('框架目录已保存'); return; }
    if (what === 'rename') { const target = it(id); if (target) { target.displayName = trimmed === target.name ? '' : trimmed; commit({ edit: null }); snack(trimmed ? `已改名为「${trimmed}」` : `已恢复成 ${target.name}`); } return; }
    if (what === 'gpunote') { const g = m().gpus.find(z => z.id === id); if (g) { g.note = trimmed; commit({ edit: null }); snack('显卡备注已保存'); } return; }
    if (what === 'temp') { const n = Math.round(+text); if (!(n >= 50 && n <= 110)) { editError('填 50 到 110 之间的数'); return; } undoable(`提醒温度改成 ${n}°C`, () => { S.prefs = { ...S.prefs, temp: n }; S.edit = null; }); return; }
    const url = trimmed.replace(/\/$/, ''), list = box()?.addrs;
    if (!/^https?:\/\/[^/\s.:]+[^/\s]*$/.test(url)) { editError('要写成 https://地址:端口 或 https://域名'); return; }
    if (list.some((a, k) => a.url === url && !(what === 'addr' && k === i))) { editError('已经有这个地址了'); return; }
    const one = { url, kind: /\/\/100\./.test(url) ? 'ts' : /\/\/192\.168\.|\/\/10\./.test(url) ? 'lan' : 'domain', state: 'trying' };
    if (what === 'addr') addrKeys.set(one, addrKey(list[i]));
    undoable(what === 'new' ? '已添加地址' : '已改地址', () => { setAddrs(what === 'new' ? [...list, one] : list.map((a, k) => (k === i ? one : a))); S.edit = null; });
    later(1200, () => { if (one.state === 'trying') { one.state = 'never'; paint(); } });
  }
  function EditBox({ label, mode }) {
    const kept = useRef(S.edit);
    if (S.edit) kept.current = S.edit;
    const ed = S.edit || kept.current || { text: '', err: '' };
    return h('div', { class: 'editing' },
      h('input', { class: 'text', ref: el => fieldRef('edit', el), value: ed.text, 'aria-label': label, 'aria-invalid': Boolean(ed.err), inputMode: mode, enterKeyHint: 'done', autoCapitalize: 'off', spellcheck: false, onInput: e => commit({ edit: { ...S.edit, text: e.currentTarget.value, err: '' } }) }),
      ed.err && h('span', { class: 'err', role: 'alert' }, h(Icon, { name: 'cross', size: 12 }), ed.err),
      h('div', { class: 'row' }, h('button', { class: 'btn', onClick: () => commit({ edit: null }) }, '取消'), h('button', { class: 'btn main', onClick: saveEdit }, '保存')));
  }
  function BoxPage() {
    const x = box(), ed = S.edit;
    if (!x) return layer('sub', 'sub');
    const bad = woe(x), reason = trouble(x)?.[1] || (x.offline && !x.away ? `所有地址都连不上。上次连接成功是 ${Data.clock(x.stale)}。` : bad);
    return layer('sub', 'sub', h(BackBar, { label: S.tab === 'set' ? '返回设置' : '返回' }), h('h1', null, x.name),
      h('p', { class: 'small soft', style: { marginTop: '4px' } }, `${{ read: '只读', full: '完全' }[x.key] || '看和启停'} · ${x.version}`, late(x) && h('span', { class: 'warn' }, `，${ago(x.checked)}没检查`)),
      h('section', { class: 'section', 'aria-label': '地址' }, h('h2', { class: 'cap box-route' }, '连接方式 · ', h('span', { class: bad ? 'bad' : '' }, reason || routeText(x))), dirty() && h('p', { class: 'small soft' }, '先保存或取消当前编辑，再改其他地址。'), x.addrs.length === 5 && h('p', { class: 'small soft' }, '最多保存 5 个地址。'),
        h(Rows, { tag: 'ul', cls: 'addrs', scope: x.id, attr: 'ak', tail: ':scope > .addr-new', dropCls: 'addr-drop', ids: x.addrs.map(a => String(addrKey(a))), flip: true, calm: S.calm }, x.addrs.map((a, i) => {
          const [shape, text, tone] = addrState(a), using = !bad && !x.loading && i === x.route, editing = ed?.what === 'addr' && ed.i === i, k = addrKey(a);
          return h('li', { key: k, 'data-ak': k }, h(Swap, { k: editing ? 'edit' : 'view', now: !!ed?.err }, editing ? h(EditBox, { label: '地址' })
            : h('div', { class: 'addr' }, h('button', { class: 'addr-open', disabled: dirty(), 'aria-label': `编辑 ${a.url}`, onClick: () => beginEdit({ what: 'addr', i, text: a.url }) }, h('b', null, a.url), h('small', { class: tone }, shape === 'trying' ? h(Icon, { name: 'trying', size: 12 }) : shape === 'running' ? h(Icon, { name: 'check', size: 12 }) : h(Shape, { state: shape }), using ? '当前使用' : text), h(Icon, { name: 'edit' })), x.addrs.length > 1 && h('button', { class: 'icon', disabled: dirty(), 'aria-haspopup': 'menu', 'aria-label': `${a.url} 的更多操作`, onClick: e => openMenu('addr', e, i) }, h(Icon, { name: 'more' })))));
        }), h(Fold, { key: 'new', open: ed?.what === 'new', cls: 'addr-new', tag: 'li' }, h(EditBox, { label: '新地址' }))),
        h(Fold, { open: ed?.what !== 'new' && x.addrs.length < 5, cls: 'add-fold' }, h(Pill, { disabled: dirty(), onClick: () => beginEdit({ what: 'new', text: 'https://' }) }, '添加地址'))),
      h('section', { class: 'section' }, h('div', { class: 'list' }, h('button', { class: 'li go', onClick: e => startBind('scan', 'key', e) }, h('span', null, '更换管理密钥'), h(Icon, { name: 'right' })), h('button', { class: 'btn wide danger unbind', onClick: () => commit({ ask: { id: 'unbind' } }) }, h('span', null, '解除绑定')))));
  }
  function NotesPage() {
    const toggle = (k, name) => undoable(`${name}：${S.prefs[k] ? '不再通知' : '会通知'}`, () => { S.prefs = { ...S.prefs, [k]: !S.prefs[k] }; if (k === 'hot') S.edit = null; });
    return layer('sub', 'sub', h(BackBar, { label: '返回设置' }), h('h1', null, '通知'), h('p', { class: 'small soft', style: { marginTop: '4px' } }, '所有推理机器共用'),
      S.noPerm && h(Note, { row: h(Pill, { onClick: () => { commit({ noPerm: false }); snack('会打开系统的通知设置'); } }, '去系统设置') }, '系统没有允许这个软件发通知，下面的开关暂时不起作用。'),
      h('div', { class: 'list', style: { marginTop: '20px' } }, KINDS.map(([k, name]) => h(Fragment, { key: k }, h('button', { class: 'li', role: 'switch', 'aria-checked': S.prefs[k], onClick: () => toggle(k, name) }, h('span', null, name), h('span', { class: 'switch' })),
        k === 'hot' && h(Swap, { k: S.edit?.what === 'temp' ? 'edit' : 'view', now: !!S.edit?.err }, S.edit?.what === 'temp' ? h('div', { class: 'li temp-edit' }, h(EditBox, { label: '提醒温度，°C', mode: 'numeric' })) : h('button', { class: 'li sub-li', disabled: !S.prefs.hot, onClick: () => beginEdit({ what: 'temp', text: String(S.prefs.temp) }) }, h('span', null, '提醒温度', h(Fold, { open: !S.prefs.hot, cls: 'hot-hint' }, h('small', null, '打开「显卡过热」后才能改'))), h('span', { class: 'right' }, `${S.prefs.temp}°C`), S.prefs.hot && h(Icon, { name: 'edit' })))))));
  }

  /* ---------- 检查更新 ---------- */
  const setUp = patch => commit({ up: { ...S.up, ...patch } });
  let upRun = 0;
  const upLater = (ms, fn) => { const mine = upRun; later(ms, () => { if (mine === upRun) fn(); }); };
  const goUp = patch => { upRun++; setUp(patch); };
  function checkUp() {
    goUp({ st: 'CHECKING', previous: S.up.st });
    upLater(700, () => goUp({ st: S.net === 'off' ? 'OFFLINE' : S.ver === NEW.v ? 'LATEST' : 'AVAILABLE' }));
  }
  function download() {
    goUp({ st: 'LOADING', got: S.up.got || 0 });
    function tick() {
      const got = Math.min(NEW.size, S.up.got + .32);
      if (got < NEW.size) { setUp({ got }); upLater(120, tick); return; }
      goUp({ st: 'VERIFYING', got }); upLater(850, () => goUp({ st: 'READY' }));
    }
    upLater(120, tick);
  }
  function Update() {
    const u = S.up, checking = u.st === 'CHECKING', st = checking ? u.previous : u.st;
    const progress = ['LOADING', 'VERIFYING', 'INSTALLING'].includes(st), busy = checking || progress;
    const error = { OFFLINE: '没有网络，请联网后重试', SOURCE_DOWN: '暂时连不上更新源', CUT: '下载中断', NO_SPACE: '剩余空间不足', BAD_SUM: '安装包校验失败，请检查网络后再重新下载', BAD_SIGNATURE: '安装包签名不符，已停止安装' }[st];
    const act = (name, onClick) => h(Pill, { main: true, disabled: checking, onClick }, name);
    const action = error ? act('重试', checkUp) : st === 'NOT_ALLOWED' ? act('去授权', () => goUp({ st: 'READY' })) : st === 'READY' ? act('安装', () => { goUp({ st: 'INSTALLING' }); upLater(1200, () => { S.ver = NEW.v; goUp({ st: 'LATEST' }); }); }) : act(st === 'PAUSED' ? '继续' : '下载', download);
    const latest = st === 'LATEST';
    return h('div', { class: 'up', 'data-row': 'up', 'data-step': u.st }, h('div', { class: 'about' },
      h('div', null, h('b', null, 'local-llm-monitor'), h('div', { class: 'small soft' }, S.ver)),
      h(Pill, { disabled: busy, onClick: checkUp }, h(Icon, { name: 'restart' }), checking ? '正在检查' : '检查更新')),
      latest && h('p', { class: 'good' }, '已是最新版本'),
      h(Fold, { open: !!st && !['IDLE', 'LATEST'].includes(st), snapIn: !!error }, h(Swap, { k: progress ? 'progress' : st, now: !!error }, h('div', { class: 'up-more' },
        error ? h('span', { class: 'bad', role: 'alert' }, error) : h('b', { class: 'up-ver' }, u.version || NEW.v, st === 'PAUSED' ? ' · 已暂停' : st === 'NOT_ALLOWED' ? ' · 需允许安装' : ''),
        progress ? h('div', { class: 'up-load' }, h(Pour, { p: st === 'LOADING' ? u.got / NEW.size : 1, calm: st !== 'LOADING', label: '下载进度' }),
          h('span', { class: 'up-state' }, st === 'LOADING' ? `${Math.floor(u.got / NEW.size * 100)}%` : st === 'VERIFYING' ? '核对中' : '安装中'),
          h('span', { class: 'cancel-slot' }, st === 'LOADING' && h('button', { class: 'icon', 'aria-label': '取消下载', onClick: () => goUp({ st: 'PAUSED' }) }, h(Icon, { name: 'cross' })))) : h('div', { class: 'up-act' }, action)))));
  }

  /* ---------- 绑定（推荐完全权限） ---------- */
  const startBind = (step, why, e) => {
    const enter = !S.bind, target = why === 'key' ? (box() || m()) : null;
    S.bindFrom = why; S.bindAt = enter; clearSnacks();
    const bind = { step, key: 'full', target }; commit({ bind, menu: null });
    if (enter) {
      const r = e?.currentTarget?.getBoundingClientRect(), b = phone.getBoundingClientRect();
      const w = createWipe(phone, layers.bind, 'bind', { at: r ? [r.top + r.height / 2 - b.top, r.left + r.width / 2 - b.left] : [b.height / 2] }); w.go(1, () => w.clear());
    }
    if (step === 'scan') later(1800, () => {
      if (S.bind !== bind) return; bind.locked = true; paint();
      const verify = () => { if (S.bind === bind) commit({ bind: { ...bind, step: target ? 'update' : 'verify', done: true } }); };
      if (still()) verify(); else tween(340, () => { }, verify);
    });
  };
  function stepBack() {
    if (S.bind.step === 'notice') commit({ bind: null, noPerm: true }); else if (S.machines.length) commit({ bind: null }); else commit({ bind: { step: 'home' } });
  }
  function Finder({ locked }) {
    const hole = useRef(null);
    useLayoutEffect(() => {
      if (!locked && (S.calm || S.bindAt)) return;
      const draw = p => { hole.current.style.transform = `scale(${locked ? 1 - .04 * p : .75 + .25 * p})`; };
      draw(0); const motion = tween(locked ? 180 : TURN, draw); return () => motion.cancel();
    }, [locked]);
    return h('div', { class: 'finder' }, h('div', { ref: hole, class: `hole ${locked ? 'locked' : ''}` }, [0, 1, 2, 3].map(i => h('i', { style: { rotate: `${90 * i}deg` } }))));
  }
  function Bind() {
    const b = S.bind, name = S.machines.length ? 'nas-lab' : 'home-linux';
    const addrs = [{ url: 'https://192.168.1.20:8766', kind: 'lan', state: 'ok' }, { url: 'https://100.64.0.10:8766', kind: 'ts', state: 'ok' }, { url: 'https://llm.example.com', kind: 'domain', state: 'never' }];
    const top = title => h(Fragment, null, h('div', { class: 'bar-top' }, (b.step !== 'home' || S.machines.length > 0) && h('button', { class: 'icon', 'aria-label': '返回', onClick: stepBack }, h(Icon, { name: 'left', size: 20 }))), h('h1', { style: { marginTop: '4px' } }, title));
    const finish = () => {
      if (b.step === 'update') { if (b.target || m()) (b.target || m()).key = 'full'; clearSnacks(); commit({ bind: null }); snack('已更换为「完全」权限管理密钥'); return; }
      const fresh = S.machines.length ? Data.home() : Data.dailyThree();
      fresh.key = b.key || 'full';
      S.machines = [...S.machines, fresh]; S.cur = S.machines.length - 1;
      sink(0); commit({ history: Data.history(fresh, '15m', 0), focusModel: null, bind: { step: 'notice' }, tab: 'dash', topk: 'dash', sub: null, subShown: null });
    };
    const keyDesc = { full: '完全（推荐 · 可看状态、启停并管理实例、端口与模型）', operate: '看和启停', read: '只读' }[b.key || 'full'];
    const sendManual = e => {
      e.preventDefault();
      const f = new FormData(e.currentTarget.form), url = f.get('url').trim(), key = f.get('key').trim(), err = {};
      if (!/^https?:\/\/[^/\s]+$/.test(url)) err.url = '要写成 http://地址:端口 或 https://域名';
      if (!key) err.key = '请填写管理密钥';
      else if (!key.startsWith('llmon_')) err.key = '管理密钥不对或已吊销。请在网页新建一把。';
      if (Object.keys(err).length) { commit({ bind: { ...b, err } }); return; }
      const checking = { ...b, err: null, fail: '', wait: true }; commit({ bind: checking });
      later(900, () => { if (S.bind === checking) commit({ bind: { step: b.target ? 'update' : 'verify', target: b.target, done: true, key: 'full' } }); });
    };
    return h('div', { key: 'bind', class: 'layer bind', style: { zIndex: 8 }, ref: el => { layers.bind = el; } },
      h(Swap, { k: b.step, now: !!b.err }, b.step === 'home' ? [top('绑定推理机器'), h('p', { class: 'soft', style: { marginTop: '12px' } }, '请在推理机器的网页新建管理密钥（推荐选择「完全」权限），再用手机扫描二维码。'), h('div', { class: 'stack' }, h('button', { class: 'btn main wide', onClick: () => startBind('scan', S.bindFrom) }, '扫码绑定'), h('button', { class: 'btn wide', onClick: () => startBind('manual', S.bindFrom) }, '手动填写'))]
        : b.step === 'permission' ? [top('相机权限'), h('p', { class: 'soft' }, '扫码需要允许使用相机。'), h('div', { class: 'stack' }, ['允许', '去系统设置', '手动填写'].map((text, i) => h('button', { class: 'btn wide', onClick: () => startBind(i === 2 ? 'manual' : 'scan', S.bindFrom) }, text)))]
          : b.step === 'notice' ? [top('接收通知'), h('p', { class: 'soft' }, '生产实例异常时接收提醒。'), h('div', { class: 'stack' }, ['开启通知', '以后再说'].map((text, i) => h('button', { class: 'btn wide', onClick: () => commit({ bind: null, noPerm: !!i }) }, text)))]
            : b.step === 'scan' ? [top('扫描二维码'), h(Finder, { locked: b.locked }), h('p', { class: 'soft' }, b.locked ? '已识别' : '正在识别网页上的绑定二维码…'), h('div', { class: 'stack' }, h('button', { class: 'btn wide', onClick: () => startBind('scan', S.bindFrom) }, '重新扫码'), h('button', { class: 'btn wide', onClick: () => startBind('manual', S.bindFrom) }, '手动填写'))]
      : b.step === 'manual' ? [top('手动填写'),
              h('form', { onSubmit: e => e.preventDefault(), style: { marginTop: '12px' } },
                h('label', { class: 'field' }, h('span', null, '管理 API 地址'), h('input', { class: 'text', name: 'url', 'aria-invalid': !!b.err?.url, placeholder: 'https://llm.example.com', autoCapitalize: 'off', spellcheck: false }), b.err?.url && h('span', { class: 'err' }, h(Icon, { name: 'cross', size: 12 }), b.err.url)),
                h('label', { class: 'field' }, h('span', null, '管理密钥'), h('input', { class: 'text', name: 'key', 'aria-invalid': !!b.err?.key, type: 'password', autocomplete: 'off', placeholder: 'llmon_ 开头' }), b.err?.key && h('span', { class: 'err' }, h(Icon, { name: 'cross', size: 12 }), b.err.key)),
            b.fail && h('p', { class: 'err', role: 'alert' }, b.fail),
                h('div', { class: 'stack' }, h('button', { class: 'btn main wide', type: 'button', onClick: sendManual, disabled: Boolean(b.wait) }, b.wait ? '正在连接' : '连接')))]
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
                  h('div', { class: 'stack' }, h('button', { class: 'btn main wide', onClick: finish, disabled: !addrs.some(a => a.state === 'ok') }, b.key === 'read' ? '以只读权限绑定' : '绑定'))]));
  }

  /* ---------- 管理操作台模块 ---------- */
  const opsViews = Ops.createOps({ S, m, commit, snack, openSub, closeTop, openDetail, startBind, Head, Lost, Pill, Note, BackBar, Go, layer, openMenu, startAdopt, TaskStrip, Check, radios, confirmAction, EditBox, beginEdit, protect, controlStates });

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
    if (S.conflict) {
      commit({ ask: { id: 'action', fault: true, title: '配置冲突', text: '配置已被手工修改。继续保存会覆盖这些改动。', yes: '确认覆盖', danger: true, go: () => { commit({ ask: null, conflict: false }); saveCfg(andRestart); } } }); return;
    }
    if (!/^\d+$/.test(c.port) || +c.port < 1 || +c.port > 65535 || m().insts.some(i => i !== x && i.addr === `${c.host}:${c.port}`)) { commit({ formError: '监听端口无效或地址已被占用' }); return; }
    S.formError = '';
    x.host = c.host.trim() || x.host;
    x.port = parseInt(c.port, 10) || x.port;
    x.addr = `${x.host}:${x.port}`;
    x.fwId = c.fwId;
    const fw = m().frameworks.find(f => f.id === c.fwId);
    if (fw) x.fw = `${fw.framework} ${fw.version}`;
    x.modelPath = c.modelPath; x.model = c.modelPath.split('/').pop();
    x.autostart = c.autostart; x.args = c.args; x.rev += 1;
    x.revisions = [{ rev: x.rev, current: true, healthy: false, at: '刚刚', summary: `监听 ${x.addr} 与参数调整` }, ...x.revisions.map(r => ({ ...r, current: false }))];
    x.revisionPending = x.state === 'running';
    commit({ cfgDraft: null });
    if (andRestart) { ask(x.id, x.state === 'running' ? 'restart' : 'start'); if (S.ask) S.ask.saved = true; }
    else snack('配置已保存，重启后生效');
  }
  const hasForm = () => m()?.key === 'full' && !S.edit && !S.editIds && (isLaunchSub() ||
    S.sub?.kind === 'entry' && !!S.entryDraft || S.sub?.kind === 'autostart' && !!S.autoDraft ||
    !!S.detail && S.detailTab === 'cfg' && !!S.cfgDraft);
  function submit(el, save) {
    if (!el.isConnected || !hasForm() || S.submitting || m().offline) return;
    const token = pageKey(); commit({ submitting: true, saveCount: S.saveCount + 1 });
    later(100, () => {
      S.submitting = false;
      if (token !== pageKey() || !hasForm() || m().offline) { paint(); return; }
      if (isLaunchSub()) submitLaunch();
      else if (S.sub?.kind === 'entry') opsViews.saveForward();
      else if (S.sub?.kind === 'autostart') opsViews.saveOrder();
      else saveCfg(save);
    });
  }
  function Bar({ inline }) {
    const a = S.ask?.what && S.ask, x = it(a ? a.id : S.detail);
    let k = 'tabs', mode = 'tabs', body = h(Tabs);
    if (isLaunchSub() && m()?.key === 'full') {
      const lf = S.launch, fw = m().frameworks.find(f => f.id === lf.fwId) || m().frameworks[0];
      const md = m().models.find(z => z.path === lf.modelPath) || m().models[0];
      const tiers = md ? Data.recommendFor(fw?.id, md.path) : [];
      const tier = tiers.find(t => t.id === lf.tierId && !t.unavailable) || tiers.find(t => !t.unavailable);
      k = 'launch'; mode = 'bar';
      body = h('div', { class: 'launch-bar', 'data-submit': 'launch' },
        h('div', { class: 'launch-fit' },
          h('b', { class: tier?.fit === 'bad' ? 'bad' : tier?.fit === 'warn' ? 'warn' : 'good' }, tier ? `${tier.vram} GiB · ${tier.fitText}` : '待选模型'),
          h('small', { class: 'soft' }, lf.portMode === 'custom' ? `${lf.host}:${lf.port}` : '自动分配 127.0.0.1')),
        h('button', { class: 'btn main', disabled: m().offline || S.submitting || !md || !tier || tier.unavailable || (tier.fit === 'bad' && !lf.ignoreWarn), onClick: e => submit(e.currentTarget) }, S.submitting ? '正在提交' : '开启生产'));
    } else if (hasForm()) {
      const entry = S.sub?.kind === 'entry', port = entry ? opsViews.entryState() : null;
      const name = entry ? '统一端口' : S.sub ? '开机自启顺序' : '配置';
      const save = entry ? '保存端口设置' : S.sub ? '保存顺序' : x.state === 'running' ? '保存并重启' : '保存并启动';
      const disabled = Boolean(m().offline || S.submitting || port?.locked || port?.owner || S.autoDraft && S.formError);
      k = S.sub?.kind || 'savecfg'; mode = 'bar';
      body = h('div', { class: 'save-dock', 'data-submit': S.sub?.kind || 'save' },
        h('div', { class: 'save-dock-top' }, h('span', { class: 'small soft' }, `${name}有未保存的改动`), h(Pill, { disabled: S.submitting, onClick: () => commit(S.sub ? { entryDraft: null, autoDraft: null, formError: '', conflict: false } : { cfgDraft: null }) }, '放弃')),
        h('div', { class: 'save-dock-btns' },
          !S.sub && h('button', { class: 'btn sm', disabled, onClick: e => submit(e.currentTarget, false) }, '仅保存'),
          h('button', { class: 'btn main sm', disabled, onClick: e => submit(e.currentTarget, true) }, S.submitting ? '正在保存' : save)));
    } else if (a && x) {
      const ico = a.what === 'restart' ? 'restart' : a.what === 'start' ? 'play' : 'stop';
      const tone = a.what === 'restart' ? 'warm' : a.what === 'start' ? 'neutral' : '';
      k = `sure:${x.id}:${a.what}`; mode = 'sure';
      body = h('div', { key: k, class: 'sure', role: 'alertdialog', 'aria-label': `确认${OPS[a.what]} ${labelOf(x)}`, 'aria-describedby': 'ask-impact' },
        h('div', { class: 'sure-head' },
          h('span', { class: `sure-ico ${tone}` }, h(Icon, { name: ico, size: 16 })),
          h('div', { class: 'sure-copy' },
            h('b', null, `${OPS[a.what]} ${labelOf(x)}`),
            h('p', { id: 'ask-impact' }, askImpact(x, a)))),
        h('div', { class: 'row' },
          h('button', { class: 'btn', onClick: back }, '取消'),
          h('button', { class: `btn ${a.what === 'start' ? 'main' : a.what === 'restart' ? 'final warm' : 'final'}`, onClick: () => { if (S.ask === a) run(x.id, a.what); } }, `确认${OPS[a.what]}`)));
    } else if (x) {
      const act = S.doing[x.id], btn = (what, main) => h('button', { class: `btn ${main ? 'main' : ''}`, disabled: Boolean(m().offline || m().tasks.some(t => t.instId === x.id && t.state === 'running') || act || (what === 'restart' && x.blocked)), onClick: () => (what === 'start' ? run(x.id, 'start') : ask(x.id, what)) }, OPS[what]);
      if (m().key === 'read') { k = 'read'; body = h('div', { class: 'acts' }, h('p', { style: { textAlign: 'center', paddingLeft: '4px' } }, '这把密钥只能查看')); }
      else if (act) { k = 'doing'; body = h('div', { class: 'acts' }, h('p', { role: 'status', style: { textAlign: 'center', paddingLeft: '4px' } }, DOING[act])); }
      else if (x.state === 'running') { k = 'running'; body = h('div', { class: 'acts' }, btn('restart'), btn('stop')); }
      else if (x.state === 'starting') { k = 'starting'; body = h('div', { class: 'acts' }, btn('abort')); }
      else if (x.blocked) { k = 'blocked'; body = h('div', { class: 'acts' }, h('button', { class: 'btn', disabled: true }, '启动'), h('p', { class: 'soft' }, '请先处理配置')); }
      else if (x.state === 'stopped' || x.state === 'failed') { k = 'off'; body = h('div', { class: 'acts' }, btn('start', true)); }
      else { k = x.state; body = h('div', { class: 'acts' }, h('p', null, x.reason || NAMES[x.state]), h('button', { class: 'btn', style: { flex: 'none' }, onClick: () => check(x.id) }, '重新读取')); }
    }
    if (inline) return h('div', { class: 'inline-bar' }, body);
    const hidden = !!S.bind || S.barLevel === 2;
    const tucked = mode !== 'bar' && !!(S.typing || S.edit || S.editIds || S.detail && S.covered || dockSub(S.sub?.kind));
    const away = !!(S.covered || S.busy || S.sub && mode !== 'bar');
    const label = x ? `${labelOf(x)} 的操作` : isLaunchSub() ? '开启生产提交' : mode === 'bar' ? '保存改动' : '切换画面';
    return h(Dock, { k, mode, fs: S.fs, hidden, tucked, away, pace: S.pace, now: S.calm, measure: reserve, label, ref: el => { dock = el; } }, hidden && mode === 'bar' ? h('div') : body);
  }
  function Floats() {
    const n = S.snack;
    return h('div', { class: 'floats' }, n && h('div', { class: 'snack', role: 'status', key: n.id }, h('span', null, n.text), n.change && [h('button', { onClick: () => undo(n.id) }, '撤销'), h('i')]), h(Bar));
  }
  function changeMachine(i) {
    const x = S.machines[i]; if (i === S.cur) return;
    protect(() => { clearSnacks(); press.clear(); turnOver(() => commit({ cur: i, ask: null, edit: null, history: Data.history(x, '15m', 0), range: '15m', pending: null, focusModel: null, doing: {}, expMetric: null, open: {}, q: '', only: false, v0: S.v0 + 1 })); });
  }
  function Menu() {
    const n = S.menu;
    const pick = (label, fn, cls = '') => h('button', { key: label, class: cls, role: 'menuitem', onClick: () => { closeMenu(); fn(); } }, label);
    let body, wideCls = 'acts-menu';
    if (n.kind === 'machines') {
      wideCls = 'machines';
      body = S.machines.map((y, i) => h('button', { key: y.id, role: 'menuitem', 'aria-current': i === S.cur, onClick: () => { closeMenu(); changeMachine(i); } },
        h('span', null, h('b', null, y.name), h('small', null, i === S.cur ? (y.offline ? `数据停在 ${Data.clock(y.stale)}` : '刚刚更新') : `${ago(y.checked)}前检查`)),
        woe(y) ? h('span', { class: 'bad', style: { flex: 'none' } }, woe(y)) : y.alerts.length ? h('span', { class: 'bad', style: { flex: 'none' } }, `${y.alerts.length} 项异常`) : i !== S.cur && h('span', { class: 'soft', style: { flex: 'none' } }, '正常'),
        i === S.cur && h(Icon, { name: 'check' })));
    } else if (n.kind === 'running_models') {
      wideCls = 'machines';
      body = [h('h2', null, '运行中模型'), S.focusModel && pick('显示全部模型', () => commit({ focusModel: null })),
      ...m().insts.filter(r => r.state === 'running').map(r => h('div', { key: r.id, class: 'rm-row' },
        h('button', { class: 'rm-pick', role: 'menuitemcheckbox', 'aria-checked': S.focusModel === r.id, style: { '--c': r.color }, onClick: () => { closeMenu(); commit({ focusModel: S.focusModel === r.id ? null : r.id }); } },
          h('i', { class: 'rm-swatch' }), h('span', null, h('b', null, labelOf(r)), h('small', null, `${rateText(r, true)} · 显存占用 ${gib(r.vram)}`)), h('i', { class: 'rm-check' }, S.focusModel === r.id && h(Icon, { name: 'check' }))),
        h('i', { class: 'divider' }), h('button', { class: 'rm-detail', 'aria-label': `打开 ${labelOf(r)} 详情`, onClick: () => { closeMenu(); openDetail(r.id); } }, '详情', h(Icon, { name: 'right' }))))];
    } else {
      const i = n.data, list = box().addrs, move = to => () => undoable(to ? '已上移' : '已移到最前', () => { const a = [...list], [one] = a.splice(i, 1); a.splice(to, 0, one); setAddrs(a); });
      body = [i > 0 && pick('移到最前', move(0)), i > 1 && pick('上移', move(i - 1)), list.length > 1 && pick('删除', () => undoable('已删除地址', () => setAddrs(list.filter((_, k) => k !== i))), 'bad')];
    }
    const H = phone.clientHeight - S.keyboard, low = n.top > H - 378 && H - n.bottom > H - n.top;
    const max = Math.min(366, H - 24, (low ? H - n.bottom : H - n.top) - 18);
    return h('div', { class: 'menu-wrap' }, h('div', { class: 'menu-shade', onClick: closeMenu }),
      h('div', { class: `menu ${wideCls}`, role: 'menu', style: { maxHeight: max + 'px', [low ? 'bottom' : 'top']: `${(low ? n.bottom : n.top) + 6}px`, ...(wideCls === 'machines' ? { left: '20px' } : { right: `${Math.max(12, n.right)}px` }) } }, body));
  }

  /* ---------- 整屏确认弹窗 ---------- */
  function confirmAction(title, yes, go, text, danger = true) {
    commit({ ask: { id: 'action', title, yes, text, danger, go: () => { commit({ ask: null }); go(); } } });
  }
  function Sure({ label, title, text, yes, danger, go }) {
    const ask = S.ask, drop = ask.id === 'drop';
    return h('div', { class: 'sure-wrap' }, h('div', { class: 'sure-bg', onClick: back }),
      h('div', { class: 'save', role: 'alertdialog', 'aria-label': label || title },
        h('div', { class: 'dialog-body' }, h('b', null, title), text && h('p', null, text),
          ask.id === 'changeport' && h(Check, { on: ask.start, onClick: () => commit({ ask: { ...ask, start: !ask.start } }) }, '更换后立即启动')),
        h('div', { class: 'row' }, h('button', { class: 'btn', onClick: back }, drop ? '继续编辑' : '取消'), h('button', { class: `btn ${danger ? 'final' : 'main'}`, onClick: () => { if (ask === S.ask) go(); } }, yes))));
  }
  function unbind() {
    const x = box(), cur = m(), left = S.machines.filter(y => y !== x);
    clearSnacks(); settle(); sink(0);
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

    return h(Fragment, null,
      h('div', { class: 'status', 'aria-hidden': 'true' }, h('span', null, Data.clock()),
        h('svg', { width: 52, height: 14, viewBox: '0 0 52 14', fill: 'currentColor' },
          h('path', { d: 'M1 12V9h2.4v3zM5 12V7h2.4v5zM9 12V4.6h2.4V12zM13 12V2h2.4v10z' }),
          h('path', { d: 'M26 2.6c2.6 0 4.9 1 6.6 2.7L26 12.4l-6.6-7.1A9.3 9.3 0 0 1 26 2.6z' }),
          h('rect', { x: 37.7, y: 2.7, width: 11.6, height: 8.6, rx: 2.2, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.4 }),
          h('path', { d: 'M39.5 4.5h6.6v5h-6.6zM50.3 5.6h1v2.8h-1z' }))),
      x && [h(Dash, { x, key: 'dash' }), h(opsViews.OpsHome, { key: 'ops' }), h(Gpus, { x, key: 'gpu' }), h(Settings, { key: 'set' })],
      x && S.shown && h(Detail, { key: S.shown }),
      x && S.subShown && h(SubView),
      S.bind && h(Bind, { key: 'bind' }),
      x && h(Floats, { key: 'floats' }),
      h(Popup, { kind: popupKind(), trigger: S.menu?.back || trigger, fault: askObj?.fault, closed: () => { if (S.covered) commit({ covered: false }); } },
        S.menu && h(Menu, { key: 'menu' }), askObj?.id === 'action' && h(Sure, askObj),
      askObj?.id === 'unbind' && h(Sure, { label: '解除绑定', title: `解除与 ${box()?.name} 的绑定？`, text: '手机会删除保存的地址和管理密钥，不再检查这台推理机器。生产实例继续运行，管理密钥不会被吊销。', yes: '解除绑定', danger: true, go: unbind }),
        askObj?.id === 'drop' && h(Sure, { label: '放弃改动', title: '放弃没保存的改动？', yes: '放弃改动', danger: true, go: () => { discard(); paint(); askObj.next(); } }),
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
          go: () => { if (askObj.ids) { adoptTarget.ids = askObj.ids.split(/[,，]/).map(s => s.trim()).filter(Boolean); const f = m().forward; f.models = [...f.models.filter(md => md.inst !== adoptTarget.id), ...adoptTarget.ids.map(id => ({ id, inst: adoptTarget.id }))]; } commit({ ask: null }); startAdopt(adoptTarget); },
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
      askObj?.id === 'close_entry' && h(Sure, {
        label: '关闭统一端口', title: '关闭统一端口？',
        text: `当前有 ${m().forward.active} 个活跃请求正在转发，关闭后会立即中断这些请求。`,
        yes: '确认关闭', danger: true,
        go: () => opsViews.saveForward(true),
      }),
      ), h('div', { class: 'gesture' }));
  }

  /* ---------- 明暗切换 ---------- */
  const sys = matchMedia('(prefers-color-scheme: dark)'), isDark = () => (S.theme === 'auto' ? sys.matches : S.theme === 'dark');
  function applyTheme() { S.dark = isDark(); phone.dataset.theme = document.getElementById('stage').dataset.theme = S.dark ? 'dark' : 'light'; }
  function setTheme(next, e) {
    const was = S.dark; S.theme = next;
    const change = () => {
      const icon = $('.theme-ico');
      const parts = icon ? [...icon.querySelectorAll('.core,.bite,.half,.rays')] : [];
      const styles = parts.map(el => { const s = getComputedStyle(el); return { opacity: s.opacity, transform: s.transform }; });
      applyTheme(); commit({}); renderDemo();
      parts.forEach((el, i) => animate(el, [styles[i], { opacity: getComputedStyle(el).opacity, transform: getComputedStyle(el).transform }], { duration: PAGE, easing: FLOW }));
    };
    if (isDark() === was) { change(); return; }
    const boxEl = phone.getBoundingClientRect(), r = e.currentTarget.getBoundingClientRect(), inside = phone.contains(e.currentTarget);
    sweepTheme(phone, inside ? (e.detail ? e.clientX : r.left + r.width / 2) - boxEl.left : boxEl.width / 2, inside ? (e.detail ? e.clientY : r.top + r.height / 2) - boxEl.top : 40, !was, change);
  }
  sys.addEventListener('change', () => { if (S.theme === 'auto') { applyTheme(); commit({}); } });

  /* ---------- 场景与演示条 ---------- */
  function clear() {
    timers.forEach(clearTimeout); timers = []; clearTimeout(restoreTimer); clearSnacks(); press?.clear(); cancelLocate();
    held = null; viewportOverride = null; configSeq++; Moves.cancelTheme(); Motion.cancelAll(); settle(); clearZ(); render(null, phone); phone.replaceChildren();
    Object.keys(turns).forEach(bump);
  }
  function load(id) {
    clear();
    const scene = Data.SCENES.find(s => s.id === id) || Data.SCENES[0], { machines, ui = {} } = scene.make();
    const { detail, sub, tab = 'dash', detailTab = 'over', ...rest } = ui;
    render(null, phone); S.calm = true; upRun++; undos = []; sink(0); S.ver = 'v0.3.0'; S.seen = '';
    Object.keys(layers).forEach(k => delete layers[k]);
    Object.assign(S, FRESH, {
      machines, history: machines[0] && (machines[0].ts || machines[0].grid) ? Data.history(machines[0], '15m', 0) : null, panels: ['pickMetrics', 'expMetric'].filter(k => rest[k]), v: 0, shift: 0, configDelay: 0, preview: false, addingArg: false, estimated: false, dirDirty: false, open: {}, doing: {}, why: {}, prefs: { ...PREFS }, launch: { ...DEF_LAUNCH },
      metrics: [...Data.DEFAULT_METRICS], scene: scene.id, v0: (S.v0 || 0) + 1,
      tab, topk: detail ? 'detail' : tab,
      detail: detail || null, shown: detail || null, detailTab, ...rest,
    });
    phone.classList.toggle('big-font', S.fs > 1.15);
    if (sub) { S.sub = S.subShown = { ...sub, at: phone.clientHeight / 2 }; S.subSeg = sub.seg; S.topk = 'sub'; sink(dockSub(sub.kind) ? 0 : 1); }
    paint(); S.calm = false;
    renderDemo();
  }
  const DEMOS = [
    ['聚焦 chatbot', () => commit({ focusModel: S.focusModel === 'chatbot' ? null : 'chatbot' })],
    ['全选 13 项指标', () => commit({ metrics: [...Data.METRIC_ORDER], pickMetrics: false })],
    ['恢复常用 6 项指标', () => commit({ metrics: [...Data.DEFAULT_METRICS], expMetric: null, pickMetrics: false })],
    ['出一次端口冲突故障', () => { if (!m()) return; const x = it('chatbot') || m().insts[0]; if (!x) return; bump(x.id); Object.assign(x, { state: 'failed', portInUse: true, gen: null, proc: 0, vram: 0, reason: '端口 8081 已被其他程序占用，生产实例无法监听该地址。', short: '端口 8081 被占用' }); m().alerts = [{ id: 'pf', kind: 'failed', inst: x.id, title: `${labelOf(x)} 启动失败`, text: '端口 8081 被占用' }, ...m().alerts.filter(a => a.inst !== x.id)]; commit({ ask: null, doing: {} }); }],
    ['切换断线与连接', () => { if (m()) { m().offline = !m().offline; commit({ pending: null }); } }],
    ['切为看和启停密钥', () => { if (!m()) return; m().key = m().key === 'full' ? 'operate' : 'full'; discard(); cancelLocate(); clearSnacks(); commit({ menu: null, doing: {} }); snack(`当前密钥切换为「${m().key === 'full' ? '完全' : '看和启停'}」`); }],
    ['接上新的一段流线', () => next()],
    ['返回上一层', () => back()],
  ];
  const demoBox = document.getElementById('demo');
  function renderDemo() {
    const groups = [...new Set(Data.SCENES.map(s => s.group))], seg = (list, nowVal, fn) => h('div', { class: 'set' }, list.map(([v, name]) => h('button', { key: name, 'aria-pressed': nowVal === v, onClick: e => fn(v, e) }, name)));
    render(h(Fragment, null,
      h('h1', null, '手机软件样式稿'),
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

  const motions = new WeakMap();
  function track(el, key, target, ms, curve = ease.flow) {
    let props = motions.get(el); if (!props) motions.set(el, props = {});
    if (!props[key]) {
      props[key] = value(target, v => el.style.setProperty(key, v)); props[key].set(target);
    } else if (props[key].goal !== target) props[key].go(target, ms, null, curve);
  }
  function reserve(h) {
    const bottom = S.typing ? 0 : W() === innerWidth ? 12 : 36;
    const used = S.bind || S.sub && !dockSub(S.sub.kind) || S.barLevel === 2 ? 0 : h;
    phone.style.setProperty('--reserved', `${used + bottom + 12}px`);
  }
  function controlStates() {
    for (const el of phone.querySelectorAll('button[aria-expanded],button[aria-checked],.mblock-pack')) {
      const checked = el.getAttribute('aria-checked'), short = el.matches('[role=checkbox],[role=radio]');
      track(el, '--q', +((checked ?? el.getAttribute('aria-expanded') ?? el.dataset.focused) === 'true'), short ? 120 : el.matches('.mblock-pack,.rm-pick') ? 180 : TURN, short ? ease.touch : ease.flow);
    }
  }
  function layout() {
    controlStates();
    const sum = $('.figs .big');
    if (sum) {
      const w = measure(sum.firstChild.textContent, 54, 240) + measure('tok/s', 13, 500) + 6;
      const a = sum.parentElement.parentElement, room = C() - 158 - w;
      if (room < 0 || a.fs !== S.fs || a.w !== W()) { a.classList.toggle('two', room < 0); a.samples = 0; }
      else if (a.sample !== S.v && room >= 4 && ++a.samples >= 2) a.classList.remove('two');
      a.sample = S.v; a.fs = S.fs; a.w = W();
    }
    if (dock) dock.measure();
    if (held) anchor(); timeSnack();
    const area = layers[S.topk];
    if (m()?.offline && area) {
      const writes = '.inst-ops button,.gpu-ctrl button,.cfg-page .btn,.kv-block button,.d-title-row button,.host-spec button,.fail-fold .pill';
      const edit = ['box', 'notes'].includes(S.sub?.kind) ? '' : ',.editing .main';
      const ops = S.sub && !['box', 'notes', 'launch'].includes(S.sub.kind);
      for (const el of area.querySelectorAll(writes + edit + (ops ? ',.section .btn,.section .pill,.fw-item .pill,.sub>.sec-head .pill' : ''))) {
        if (!el.disabled && !el.hasAttribute('aria-expanded')) { el.disabled = true; el.dataset.locked = ''; }
      }
    } else for (const el of phone.querySelectorAll('[data-locked]')) { el.disabled = false; delete el.dataset.locked; }

  }
  function visibleHeight() {
    const b = phone.getBoundingClientRect(), vv = visualViewport;
    return viewportOverride ?? Math.max(0, Math.min(b.bottom, vv.offsetTop + vv.height) - Math.max(b.top, vv.offsetTop));
  }
  function levelFor(V) {
    const min = big() ? 124 : 112, full = isLaunchSub() ? 72 : 114, compact = isLaunchSub() ? 48 : 60;
    return V - compact < min ? 2 : V - full < min ? 1 : 0;
  }
  function viewport() {
    const V = visibleHeight(), keyboard = S.typing ? Math.max(0, phone.clientHeight - V) : 0;
    const level = hasForm() ? levelFor(V) : 0;
    phone.style.setProperty('--keyboard', `${keyboard}px`); phone.style.setProperty('--V', `${V}px`);
    phone.toggleAttribute('data-ime', !!S.typing);
    const apply = n => { phone.dataset.level = n; commit({ keyboard, barLevel: n }); };
    clearTimeout(restoreTimer);
    if (level < S.barLevel) { apply(S.barLevel); restoreTimer = setTimeout(() => apply(level), 80); }
    else apply(level);
  }
  function anchor() {
    const { el, target, top, rowTop, id } = held;
    el.style.translate = '';
    const dy = target.isConnected ? top - target.getBoundingClientRect().top : rowTop - el.getBoundingClientRect().top;
    el.style.translate = `0 ${dy}px`;
    if (!it(id)) el.inert = true;
  }
  function hold(el) {
    const row = el.closest('.inst'); if (!row) return;
    held = { el: row, target: el, key: m().key, split: row.classList.contains('stacked'), id: row.dataset.inst, top: el.getBoundingClientRect().top, rowTop: row.getBoundingClientRect().top, rows: [...row.parentElement.querySelectorAll('[data-inst]')].map(r => ({ ...it(r.dataset.inst) })) };
    row.style.zIndex = 4;
    held.offTick = Motion.onTick(() => { if (held?.el === row) anchor(); });
    const tick = () => { if (held?.el === row) { anchor(); held.frame = requestAnimationFrame(tick); } }; tick();
  }
  function unhold() {
    if (!held) return;
    const { el, frame, offTick } = held; cancelAnimationFrame(frame); offTick?.(); held = null;
    const top = el.getBoundingClientRect().top; el.style.zIndex = el.style.translate = ''; paint();
    const dy = top - el.getBoundingClientRect().top;
    if (el.isConnected && dy) tween(TURN, p => { if (held?.el !== el) el.style.translate = `0 ${dy * (1 - p)}px`; }, () => { el.style.translate = ''; });
  }
  function actionKey(el) {
    const id = el.closest('[data-inst]')?.dataset.inst;
    return [pageKey(), m()?.key, el.dataset.op, el.dataset.model, el.dataset.metric, id, it(id)?.state, el.closest('[data-aid]')?.dataset.aid, el.closest('.look') ? S.dark : '', el.closest('.popup') ? popupKind() : '', el.closest('[data-submit]') ? S.barLevel : ''].join('/');
  }
  press = Moves.installPress(phone, { hold, unhold, key: actionKey });
  function pull(e) {
    const layer = e.target.closest('.layer'); if (!layer || layer.scrollTop || S.covered || S.bind || S.refreshing || e.target.closest('.log,input') || e.clientX - phone.getBoundingClientRect().left < 24) return;
    const token = pageKey(); let p = 0, ready = false;
    const move = ev => {
      if (token !== pageKey() || S.covered || layer.scrollTop || Math.abs(ev.clientX - e.clientX) > Math.abs(ev.clientY - e.clientY)) return end();
      p = clamp((ev.clientY - e.clientY) / 2, 0, 90); if (p >= 56) ready = true; if (p < 50) ready = false;
      layer.style.translate = `0 ${p}px`;
    };
    const end = ev => {
      removeEventListener('pointermove', move); removeEventListener('pointerup', end); removeEventListener('pointercancel', end);
      if (!p) return;
      tween(TURN, q => { layer.style.translate = `0 ${p * (1 - q)}px`; }, () => { layer.style.translate = ''; });
      if (ready && ev?.type === 'pointerup' && token === pageKey() && !S.covered) {
        commit({ refreshing: true }); later(400, () => { if (token === pageKey()) next(); commit({ refreshing: false }); });
      }
    };
    addEventListener('pointermove', move); addEventListener('pointerup', end); addEventListener('pointercancel', end);
  }
  phone.addEventListener('pointerdown', e => { cancelLocate(); gesture(e); pull(e); }, true);
  phone.addEventListener('wheel', cancelLocate, true);
  phone.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.matches('input')) { e.preventDefault(); e.target.blur(); cancelLocate(); } }, true);
  phone.addEventListener('submit', e => e.preventDefault());
  Motion.onChange(() => {
    if (still()) {
      cancelAnimationFrame(countdown);
      if (locating?.wait && !S.cfgLoading) { cancelAnimationFrame(locating.frame); locating.wait(); }
    } else if (S.snack) { pauseSnack(S.snack); timeSnack(); }
  });
  document.addEventListener('visibilitychange', timeSnack);
  visualViewport.addEventListener('resize', viewport); visualViewport.addEventListener('scroll', viewport);

  phone.addEventListener('focusin', e => { if (e.target.matches('input') && matchMedia('(pointer: coarse)').matches) { S.typing = true; viewport(); } });
  phone.addEventListener('focusout', () => { if (S.typing) { S.typing = false; viewport(); } });
  addEventListener('keydown', e => { if (e.key === 'Escape') back(); });
  function next() { const x = m(); if (!x || x.offline) return; x.insts.forEach(i => { i.past = i.series.slice(0, 3); }); Data.append(x); commit({ history: Data.history(x, S.history?.range || '15m', S.request), shift: S.shift + 1 }); }
  if (!params.has('frozen') && !window.Clock) { setInterval(() => { if (!m() || document.hidden) return; Data.tick(m()); commit({ v: S.v + 1 }); }, 2000); setInterval(() => { if (!document.hidden) next(); }, 30_000); }

  S.v0 = 0; applyTheme(); phone.style.setProperty('--w', S.w); phone.style.setProperty('--fs', S.fs);
  load(S.scene);
  document.fonts.ready.then(() => paint());
  function reset(id, { w = 390, fs = 1, theme = 'light', motion = 'normal', configDelay = 0 } = {}) {
    Object.assign(S, { w, fs, theme }); seq = 0; Motion.setMode(motion); applyTheme();
    phone.style.setProperty('--w', w); phone.style.setProperty('--fs', fs); phone.removeAttribute('data-ime'); phone.dataset.level = 0;
    phone.style.removeProperty('--keyboard'); phone.style.removeProperty('--V'); load(id); S.configDelay = configDelay;
  }
  function inject(e) {
    const x = m();
    switch (e.type) {
      case 'motion': Motion.setMode(e.mode); break;
      case 'models': Object.assign(x, { insts: Data.sample(e.running, e.recorded).insts }); commit({ v: S.v + 1, history: Data.history(x, '15m', S.request) }); break;
      case 'range': response(e.request, e.fail, e.ts); break;
      case 'offline': x.offline = e.value ?? true; commit({ pending: null }); break;
      case 'update': goUp({ st: e.step, got: e.got ?? 4, version: e.version }); break;
      case 'machine': changeMachine(e.index); break;
      case 'permission': x.key = e.key; discard(); clearSnacks(); cancelLocate(); commit({ menu: null, doing: {}, cfgLoading: false }); break;
      case 'sample': Object.assign(it(e.id), e.patch); commit({ v: S.v + 1 }); break;
      case 'delete': x.insts = x.insts.filter(i => i.id !== e.id); commit({ v: S.v + 1 }); break;
      case 'reorder': x.insts.reverse(); paint(); break;
      case 'alert': x.alerts = Data.SCENES.find(s => s.id === 'alerts').make().machines[0].alerts; paint(); break;
      case 'viewport': viewportOverride = e.height; S.typing = e.height != null; viewport(); break;
      case 'snack': snack(e.text); break;
      case 'back': back(); break;
      case 'scroll': cancelLocate(); break;
      case 'conflict': commit({ conflict: true }); break;
      case 'menu': openMenu('running_models', { currentTarget: $('.mblock-pack') }); break;
    }
  }
  const snapshot = () => ({ scene: S.scene, w: S.w, fs: S.fs, theme: S.theme, page: S.topk, focus: S.focusModel, request: S.request, range: S.history?.range, ts: S.history?.ts, phase: $('.popup')?.dataset.phase || 'unmounted', step: S.up.st, submits: S.saveCount, level: S.barLevel, press: [...phone.querySelectorAll('button')].map(b => +b.style.getPropertyValue('--p')).filter(Boolean) });
  window.App = { ...(window.Clock ? { clear, reset, inject, snapshot } : {}), S, commit, load, back, switchTab, openDetail, closeDetail: closeTop, openSub, layers, get wipe() { return wipe; }, DEMOS };
})();

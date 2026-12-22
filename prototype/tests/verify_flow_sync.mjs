/* 各页联动检查：同一次操作带动的变化要同时开始、同时停下、方向一致，中途不叠字、不闪掉。 */
import assert from 'node:assert/strict';
import { startTest, openPage, outputDir, sleep } from './browser.mjs';

const out = outputDir('sync');
const test = await startTest();
const only = process.argv[2];
let done = 0;
const failed = [];
const pass = (name, info) => { done++; console.log('PASS', name, info ? JSON.stringify(info) : ''); };
// 页面里共用的取样工具
const tools = `
  window.T = {
    move: el => { const m = new DOMMatrixReadOnly(getComputedStyle(el).transform); return { x: m.m41, y: m.m42 }; },
    box: el => el.getBoundingClientRect(),
    frame: () => new Promise(requestAnimationFrame),
    // 每一帧读一次，直到连续 6 帧没有变化。返回各项的进度曲线和停下的时刻。
    async watch(read, max = 2600) {
      const t0 = performance.now(), rows = [];
      let same = 0;
      while (performance.now() - t0 < max) {
        await T.frame();
        const v = read();
        const last = rows.at(-1);
        same = last && Object.keys(v).every(k => Math.abs(v[k] - last.v[k]) < .02) ? same + 1 : 0;
        rows.push({ t: performance.now() - t0, v });
        if (same > 8 && rows.length > 14) break;
      }
      const keys = Object.keys(rows[0].v), first = this.start || rows[0].v, end = rows.at(-1).v, stop = {}, part = {};
      for (const k of keys) {
        const span = end[k] - first[k];
        part[k] = rows.map(r => Math.abs(span) < .5 ? null : (r.v[k] - first[k]) / span);
        stop[k] = rows.find((r, i) => rows.slice(i).every(q => Math.abs(q.v[k] - end[k]) <= Math.max(.02, Math.abs(span) * .004)))?.t;
      }
      this.start = null;
      return { keys, part, stop, frames: rows.length };
    },
    gap: (r, a, b) => Math.max(...r.part[a].map((v, i) => Math.abs(v - r.part[b][i]))),
    spread: r => Math.max(...Object.values(r.stop)) - Math.min(...Object.values(r.stop)),
    last: r => Math.min(...Object.values(r.stop)),
  };`;
try {
  const { nav, evalJS, setVP, shot, pageErrors } = await openPage(test.browser, test.baseUrl, out);
  const open = async path => { await nav(`flow/${path}${path.includes('?') ? '&' : '?'}theme=light&motion=slow&nodemo=1`); await sleep(120); await evalJS(tools); };
  const run = async (name, path, script, check) => {
    if (only && only !== 'inner' && !name.includes(only)) return;
    await open(path);
    const info = await evalJS(`(async () => { const $ = s => document.querySelector(s), all = s => [...document.querySelectorAll(s)]; ${script} })()`).catch(error => ({ error: error.message }));
    if (!info.error && check(info)) pass(name, info);
    else { failed.push(name); console.log('FAIL', name, JSON.stringify(info)); }
  };
  await setVP(1440, 900);

  // ---- 切页 ----
  const shapes = new Set();
  const trips = [['settings', 'launch'], ['launch', 'takeover'], ['launch', 'frameworks'], ['launch', 'settings'], ['launch', 'detail'], ['settings', 'frameworks'], ['frameworks', 'takeover']];
  for (const [width, from, to] of [...trips.map(t => [1440, ...t]), [390, 'launch', 'takeover'], [390, 'settings', 'frameworks']]) {
    if (only && !'page'.includes(only)) break;
    await setVP(width, 844, width < 400);
    await open(`site.html?route=${from}`);
    const info = await evalJS(`(async () => {
      const mark = document.querySelector('.app-links .flow-glider'), spot = () => T.move(mark).x + mark.offsetWidth / 2, a = spot();
      window.__FLOW_SITE__.navigateTo('${to}');
      const ghost = document.querySelector('.route-exit'), edges = [...ghost.querySelectorAll('.route-edge')];
      const shape = edges.map(e => e.dataset.axis + Math.round(e.offsetWidth / innerWidth * 10) + 'x' + Math.round(e.offsetHeight / innerHeight * 10)).join();
      const firstMask = ghost.querySelector('.route-ghost').style.mask.length > 0, oldShown = +getComputedStyle(ghost.querySelector('.outgoing-page')).opacity;
      const lead = edges[0], e0 = T.move(lead), rows = [];
      const spots = new Map();
      const kids = [...document.querySelector('.route-content').querySelectorAll('*')].filter(el => el.getAnimations().length);
      const ways = [...new Set(kids.map(el => T.move(el)).filter(m => m.x || m.y).map(m => Math.sign(m.x) + ',' + Math.sign(m.y)))];
      const t0 = performance.now();
      let gone = null, wide = 0;
      while (performance.now() - t0 < 2400) {
        await T.frame();
        const live = ghost.isConnected;
        if (live) rows.push({ m: spot(), e: T.move(lead) }); else gone ??= performance.now() - t0;
        wide = Math.max(wide, document.documentElement.scrollWidth - innerWidth);
        if (!live && !kids.some(el => el.getAnimations().length)) break;
      }
      const b = spot(), axis = Math.abs(rows.at(-1).e.x - e0.x) > Math.abs(rows.at(-1).e.y - e0.y) ? 'x' : 'y', far = lead.dataset.axis === 'y' ? 'x' : 'y';
      const cells = edges.length, travel = rows.at(-1).e[far] - e0[far];
      const gap = cells <= 2 && '${to}' !== 'detail' ? Math.max(...rows.map(r => Math.abs((r.m - a) / (b - a) - (r.e[far] - e0[far]) / travel))) : 0;
      return { shape, firstMask, oldShown, ways, gap: +gap.toFixed(3), markerEnd: gone, contentEnd: performance.now() - t0, wide, cells, along: Math.sign(b - a) === Math.sign(travel) };
    })()`);
    const slow = 1 / .35;
    assert.ok(info.firstMask && info.oldShown > .95 && info.gap < .05 && info.wide <= 0, `${from}->${to} ${JSON.stringify(info)}`);
    assert.ok(info.contentEnd - info.markerEnd < 130 * slow, `${to} content lags ${JSON.stringify(info)}`);
    if (['settings', 'frameworks'].includes(to)) assert.ok(info.along, `${to} runs against the marker`);
    if (width === 1440 && from === 'launch' || to === 'launch') shapes.add(info.shape);
    pass(`page ${width} ${from} to ${to}`, info);
  }
  if (!only || 'page'.includes(only)) { assert.equal(shapes.size, 5, [...shapes].join(' | ')); pass('page five different shapes'); }
  await setVP(1440, 900);

  // ---- 开启生产 ----
  await run('tier marker, link and bar move together', 'site.html?route=launch', `
    const mark = $('.tier-list .flow-glider-y'), bar = $('#launch-rail .bar-fill'), wire = $('.launch-link path'), home = $('.link-box');
    const read = () => ({ mark: T.box(mark).top + mark.offsetHeight / 2, link: T.box(home).top + Number(wire.getAttribute('d').match(/M0 (-?[0-9.]+)/)[1]) + (T.lift || 0), bar: T.box(bar).width });
    T.start = read(); all('.tier-row')[0].click();
    const ink = all('body > svg[data-ink]').length, r = await T.watch(read);
    return { gap: T.gap(r, 'mark', 'bar'), link: T.gap(r, 'mark', 'link'), spread: T.spread(r), last: T.last(r), ink };`,
  r => r.gap < .06 && r.link < .12 && r.spread < 60 && r.ink === 0 && r.last > 500);
  await run('framework switch keeps the link attached', 'site.html?route=launch', `
    const wire = $('.launch-link path'), home = $('.link-box'), row = () => T.box($('.tier-row[aria-pressed=true]'));
    let off = 0, slide = []; const top0 = row().top;
    all('.fw-card')[1].click();
    for (let i = 0; i < 70; i++) { await T.frame(); const n = wire.getAttribute('d').match(/M0 (-?[0-9.]+)/)[1], a = row(); slide.push(a.top); off = Math.max(off, Math.abs(T.box(home).top + Number(n) - (a.top + a.height / 2))); }
    const jump = Math.max(...slide.map((v, i) => Math.abs(v - (slide[i - 1] ?? top0))));
    return { off, jump, moved: top0 - slide.at(-1), companion: $('.fold-list .reveal-shell[hidden]') !== null };`,
  r => r.off < 16 && r.moved > 20 && r.jump < r.moved * .3);

  // ---- 展开收起 ----
  await run('disclosure height, arrow and summary', 'site.html?route=launch', `
    const btn = all('.fold-btn')[0], shell = btn.nextElementSibling, chev = btn.querySelector('.fold-chev'), sum = btn.querySelector('.fold-summary');
    const turn = el => { const m = new DOMMatrixReadOnly(getComputedStyle(el).transform); return Math.atan2(m.b, m.a) * 57.3; };
    const read = () => ({ height: shell.hidden ? 0 : T.box(shell).height, arrow: turn(chev), sum: +getComputedStyle(sum).opacity * 100 });
    T.start = read(); btn.click();
    const inner = shell.firstChild, from = T.move(inner).y, r = await T.watch(read);
    T.start = read(); btn.click(); const c = await T.watch(read);
    return { from, gap: T.gap(r, 'height', 'arrow'), spread: T.spread(r), last: Math.min(T.last(r), T.last(c)), close: T.gap(c, 'height', 'arrow'), closeSpread: T.spread(c) };`,
  r => r.from < 0 && r.gap < .09 && r.spread < 70 && r.close < .09 && r.closeSpread < 70 && r.last > 500);

  // ---- 接管 ----
  await run('takeover confirm turns the plan into the job', 'site.html?route=takeover', `
    const group = label => $('.list-group[aria-label="' + label + '"]'), at = T.box(group('已接管')).top;
    all('.btn.primary').find(b => b.textContent === '确认切换').click();
    const card = $('.job-surface'), jump = Math.abs(T.box(group('已接管')).top - at), hidden = +getComputedStyle(card).opacity, left = all('[data-fading]').length;
    let both = 0;
    for (let i = 0; i < 80; i++) { await T.frame(); const old = $('[data-fading]'); both = Math.max(both, Math.min(+getComputedStyle(card).opacity, old ? +getComputedStyle(old).opacity : 0)); }
    return { jump, hidden, left, both, clean: !$('[data-fading]') && !card.getAnimations().length };`,
  r => r.jump < 1 && r.hidden === 0 && r.left === 1 && r.both < .12 && r.clean);
  await run('takeover next stage lights up when the line arrives', 'site.html?route=takeover&scene=switching', `
    const nodes = all('.step-node'), fill = nodes[1].querySelector('.step-line-fill'), next = nodes[2].querySelector('.step-glyph');
    const off = getComputedStyle(next).backgroundColor; $('.demo-row button').click();
    let early = 0, reach = 0;
    for (let i = 0; i < 80; i++) { await T.frame(); const p = new DOMMatrixReadOnly(getComputedStyle(fill).transform).a; if (p < .97 && getComputedStyle(next).backgroundColor !== off) early++; reach = Math.max(reach, p); }
    return { early, reach, lit: getComputedStyle(next).backgroundColor !== off };`,
  r => r.early === 0 && r.reach === 1 && r.lit);

  // ---- 框架版本 ----
  await run('new task waits for the old rows to move', 'site.html?route=frameworks', `
    Kit.motion.setMode('off'); $('.page-actions .btn').click(); Kit.motion.setMode('slow');
    const old = $('.task-item'), y = T.box(old).top;
    all('.acquire-box .btn.primary').find(b => b.getClientRects().length).click();
    const row = $('.task-item'); let clash = 0, met = 0; const jump = Math.abs(T.box(old).top - y);
    for (let i = 0; i < 80; i++) { await T.frame(); const a = T.box(row), b = T.box(old); if (b.top - a.top < a.height * .4) met++, clash = Math.max(clash, +getComputedStyle(row).opacity); }
    return { jump, clash, met, moved: row !== old };`,
  r => r.moved && r.met > 3 && r.clash < .35);
  await run('deleting a version fades it while the rest move up', 'site.html?route=frameworks', `
    Kit.motion.setMode('off'); $('[data-fw-id=fw-5] .fw-ops .icon-btn').click(); all('.menu-item').at(-1).click(); Kit.motion.setMode('slow');
    const rest = $('[data-fw-id=fw-2]'), y = T.box(rest).top;
    $('[data-fw-id=fw-5] .pill-btn.danger').click();
    const jump = Math.abs(T.box(rest).top - y), left = all('[data-fading]').length;
    const r = await T.watch(() => ({ a: T.box(rest).top, b: T.box($('[data-fw-id=fw-4]')).top }));
    return { jump, left, spread: T.spread(r), last: T.last(r), up: y - T.box(rest).top, clean: !$('[data-fading]') };`,
  r => r.jump < 1 && r.left === 1 && r.spread < 40 && r.last > 500 && r.up > 20 && r.clean);

  // ---- 生产实例详情 ----
  await run('stopping gathers the ribbon as the buttons change', 'site.html?route=detail', `
    Kit.motion.setMode('off'); $('.page-actions [data-verb=danger]').click(); Kit.motion.setMode('slow');
    const line = $('.ribbon path'), tail = () => Number(line.getAttribute('d').split(' ').at(-1));
    const read = () => ({ tail: tail() * 10, ops: T.move($('.op-slot').firstElementChild).x });
    const t0 = tail(); $('.page-actions .pill-btn.solid').click(); T.start = { tail: t0 * 10, ops: read().ops };
    const r = await T.watch(read);
    return { spread: T.spread(r), last: T.last(r), change: Math.abs(tail() - t0) };`,
  r => r.spread < 90 && r.last > 500 && r.change > 1);

  // ---- 看板 ----
  for (const [label, way] of [['7 天', 1], ['1 小时', -1]]) {
    await run(`dashboard range ${label} moves with the marker`, 'index.html', `
      const pick = name => all('.seg-set.has-glider button').find(b => b.textContent.trim() === name);
      Kit.motion.setMode('off'); pick('24 小时').click(); await new Promise(r => setTimeout(r, 160)); Kit.motion.setMode('slow');
      const mark = $('.seg-set .flow-glider'), a = T.move(mark).x; pick('${label}').click();
      let seen = 0, left = 0, wayOld = 0, wayNew = 0, buttons = 0, both = 0, end = {}, t0 = null;
      const live = $('.mains .plot svg');
      for (let i = 0; i < 90; i++) {
        await T.frame(); const ghosts = all('.chart-ghost'), svg = ghosts.find(g => g.matches('.mains'))?.querySelector('.plot svg');
        const now = performance.now(); if (ghosts.length) { t0 ??= now; seen = Math.max(seen, ghosts.length); buttons += ghosts.reduce((n, g) => n + g.querySelectorAll('figcaption button').length, 0); both = Math.max(both, Math.min(+getComputedStyle(ghosts[0]).opacity, +getComputedStyle(live).opacity)); }
        if (svg) wayOld ||= Math.sign(1 - new DOMMatrixReadOnly(getComputedStyle(svg).transform).a);
        const m = new DOMMatrixReadOnly(getComputedStyle(live).transform).a; if (m !== 1) { wayNew ||= Math.sign(m - 1); end.chart = now; }
        const x = T.move(mark).x; if (x !== end.x) { end.x = x; end.mark = now; }
      }
      return { seen, buttons, wayOld, wayNew, marker: Math.sign(T.move(mark).x - a), both, apart: Math.abs(end.chart - end.mark), clean: !$('.chart-ghost') };`,
    r => r.seen >= 3 && r.buttons === 0 && r.marker === way && r.wayOld === way && r.wayNew === way && r.both < .3 && r.apart < 90 && r.clean);
  }

  await run('dashboard hiding one line never dims the chart', 'index.html', `
    const live = $('.stream canvas'); $('.key-eye').click();
    let low = 1, frames = 0;
    for (let i = 0; i < 70; i++) { await T.frame(); const g = $('.chart-ghost.stream'); if (g) frames++; low = Math.min(low, 1 - (1 - getComputedStyle(live).opacity) * (1 - (g ? getComputedStyle(g).opacity : 0))); }
    return { low, frames, clean: !$('.chart-ghost') };`,
  r => r.low > .7 && r.frames > 30 && r.clean);
  for (const width of [1440, 390]) for (const [name, act] of [['a preset', `$('.presets [data-k]').click()`], ['a small chart', `all('.small')[3].click()`], ['collapsing a chart', `$('.main .x').click()`]]) {
    await setVP(width, width < 400 ? 844 : 900, width < 400);
    await run(`dashboard ${width} ${name} swaps charts without crossing text`, 'index.html', `
      const shown = el => { let o = 1; for (let n = el; n && n !== document.body; n = n.parentElement) o *= +getComputedStyle(n).opacity; return o; };
      const labels = () => all('.small .k, .small .v, .main figcaption > b').map(el => ({ r: T.box(el), o: shown(el), el })).filter(x => x.o > .02 && x.r.width);
      const count = all('.main').length; ${act};
      let worst = 0, pair = '', ghosts = 0;
      for (let i = 0; i < 70; i++) {
        await T.frame(); ghosts = Math.max(ghosts, all('.chart-ghost').length); const list = labels();
        for (let a = 0; a < list.length; a++) for (let b = a + 1; b < list.length; b++) {
          const x = list[a], y = list[b], w = Math.min(x.r.right, y.r.right) - Math.max(x.r.left, y.r.left), h = Math.min(x.r.bottom, y.r.bottom) - Math.max(x.r.top, y.r.top);
          if (w > 4 && h > 4 && Math.min(x.o, y.o) > worst) { worst = Math.min(x.o, y.o); pair = i + ' ' + x.el.textContent + '|' + y.el.textContent; }
        }
      }
      return { worst: +worst.toFixed(2), pair, ghosts, mains: [count, all('.main').length], wide: document.documentElement.scrollWidth - innerWidth, clean: !$('.chart-ghost') };`,
    r => r.worst < .35 && r.ghosts > 0 && r.wide <= 0 && r.clean);
  }
  await setVP(1440, 900);

  // ---- 两个「远程」菜单 ----
  if (!only || 'menu'.includes(only)) {
    const looks = [];
    for (const [path, btn] of [['index.html', '.session-btn'], ['site.html?route=settings', '.identity-btn']]) {
      await open(path);
      await evalJS(`Kit.motion.setMode('normal'); document.querySelector('${btn}').click()`); await sleep(260);
      looks.push(await evalJS(`(() => { const m = document.querySelector('.session-menu'), r = m.getBoundingClientRect(), b = document.querySelector('${btn}').getBoundingClientRect();
        return { text: m.innerText.split('\\n').filter(Boolean), size: [Math.round(r.width), Math.round(r.height)], drop: Math.floor(r.top - b.bottom + .01), right: Math.round(b.right - r.right), focus: m.contains(document.activeElement), open: document.querySelector('${btn}').getAttribute('aria-expanded') }; })()`));
      await shot(`menu-${looks.length}`);
      await evalJS(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`); await sleep(220);
      assert.ok(await evalJS(`document.activeElement === document.querySelector('${btn}') && !([...document.querySelectorAll('.session-menu')].some(m => m.getClientRects().length))`), `${path} Escape`);
    }
    assert.deepEqual(looks[0], looks[1]);
    assert.deepEqual(looks[0].text, ['已通过 Tailscale 加密', '远程访问设置', '退出登录']);
    pass('menu looks the same on both pages', looks[0]);
  }
  assert.deepEqual(failed, []);
  assert.deepEqual(pageErrors, []);
  console.log(`${done} checks passed. Screenshots:`, out);
} finally { await test.close(); }

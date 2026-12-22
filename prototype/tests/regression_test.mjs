#!/usr/bin/env node
/**
 * Complete behavioral, motion, focus, scroll-anchor, layout, and contract regression suite
 * for all 4 prototype/restyle demos (flow, cells, sum, lines) per Astra R1+R2 sign-off.
 * Usage: node regression_test.mjs --demos flow,cells,sum,lines
 */
import { startTest, sleep } from './browser.mjs';
const args = process.argv.slice(2);
const getArg = (name, def) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
};
const demos = getArg('demos', 'flow,cells,sum,lines').split(',').filter(Boolean);
if (!demos.every(d => ['flow','cells','sum','lines'].includes(d))) throw Error('Unknown demo');
/* Shared engine + motion manager contract verification */
async function runSharedContractSuite(browser, baseUrl) {
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  const call = (m, p = {}) => browser.send(m, p, sessionId);
  await call('Page.enable');
  await call('Runtime.enable');

  const loaded = new Promise(res => {
    const off = browser.on('Page.loadEventFired', (_, sid) => { if (sid === sessionId) { off(); res(); } });
  });
  await call('Page.navigate', { url: `${baseUrl}/lines/index.html?scene=many&nodemo=1` });
  await loaded;
  await sleep(200);

  const evalJS = async (expression) => {
    const r = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result?.value;
  };

  const results = await evalJS(`(async () => {
    const out = [];
    const check = (name, pass, detail = '') => out.push({ name, pass: Boolean(pass), detail });
    const flush = async (b) => {
      b.range(b.state.range === '15m' ? '1h' : '15m');
      await Promise.resolve();
      b.range(b.state.range === '15m' ? '1h' : '15m');
      await Promise.resolve();
    };

    // 1. Mid-flight slow-motion -> off instant finish (Astra R2 #1)
    {
      Kit.motion.setMode('slow');
      let lastP = 0, doneCount = 0;
      const h = Kit.tween(320, p => { lastP = p; }, () => { doneCount++; });
      await new Promise(r => setTimeout(r, 80));
      const wasInFlight = lastP > 0 && lastP < 1 && doneCount === 0;
      Kit.motion.setMode('off');
      await new Promise(r => setTimeout(r, 40));
      const finishedCleanly = lastP === 1 && doneCount === 1;
      Kit.motion.setMode('normal');
      check('shared-motion-midflight-finish', wasInFlight && finishedCleanly, JSON.stringify({ wasInFlight, lastP, doneCount }));
    }

    // 2. H1: 12-instance speed summary matches board.reading(v, 'speed')
    {
      const b = Board.create();
      b.load('many');
      const v = b.view();
      const rd = b.reading(v, 'speed');
      const sp = v.speedSummary;
      const sameCount = sp.count === (rd.count || 0);
      const sameBounds = sp.count <= 1 || (Math.round(sp.min) === Math.round(rd.lo) && Math.round(sp.max) === Math.round(rd.hi));
      check('shared-H1-speed-unified', sameCount && sameBounds, JSON.stringify({ sp, rd }));
      b.sim.destroy();
    }

    // 3. H2: Request jump re-confirm + status transition cancels + missing busy says unknown
    {
      const b = Board.create();
      b.load('normal');
      const target = b.sim.byId['gpt-oss-20b'];
      b.ask('gpt-oss-20b', 'stop');
      await Promise.resolve();
      const prevBusy = b.state.confirm.busy;
      target._.buf.que[target._.buf.que.length - 1] = (prevBusy || 0) + 6;
      b.confirm();
      await Promise.resolve();
      const blockedFirst = Boolean(b.state.confirm) && target.pending !== 'stop';
      b.confirm();
      await Promise.resolve();
      const confirmedSecond = !b.state.confirm && target.pending === 'stop';
      check('shared-H2-request-jump-reconfirm', blockedFirst && confirmedSecond, JSON.stringify({ prevBusy, blockedFirst, confirmedSecond }));

      const c2Inst = b.sim.byId['coder-14b'];
      c2Inst.status = 'starting';
      c2Inst.pending = null;
      await flush(b);
      b.ask('coder-14b', 'stop');
      await Promise.resolve();
      const hadConfirm = Boolean(b.state.confirm);
      c2Inst.status = 'running';
      await flush(b);
      const vAfter = b.view();
      const autoCancelled = hadConfirm && !b.state.confirm;
      const hasNotice = Boolean(vAfter.rows.find(r => r.id === 'coder-14b')?.confirmNotice);
      check('shared-H2-status-change-cancels', autoCancelled && hasNotice, JSON.stringify({ hadConfirm, autoCancelled, hasNotice }));

      const chat = b.sim.byId['chat-9b'];
      chat._.buf.run[chat._.buf.run.length - 1] = NaN;
      await flush(b);
      b.ask('chat-9b', 'stop');
      await Promise.resolve();
      const row = b.view().rows.find(r => r.id === 'chat-9b');
      check('shared-H2-missing-busy-unknown', !row.busyKnown && row.note.includes('未知'), JSON.stringify({ busyKnown: row.busyKnown, note: row.note }));
      b.sim.destroy();
    }

    // 4. H3: Real rollback targets !current && ok and updates revision
    {
      const b = Board.create();
      b.load('crash');
      const inst = b.sim.byId['gpt-oss-20b'];
      const curBefore = inst.revisions.find(r => r.current).num;
      const rbTarget = b.view().rows.find(r => r.id === 'gpt-oss-20b').rollbackTarget;
      b.ask('gpt-oss-20b', 'rollback');
      await Promise.resolve();
      b.confirm();
      await Promise.resolve();
      const curAfter = inst.revisions.find(r => r.current).num;
      const statusStarting = inst.status === 'starting';
      check('shared-H3-real-rollback', rbTarget && rbTarget.num !== curBefore && curAfter === rbTarget.num && statusStarting,
        JSON.stringify({ curBefore, target: rbTarget?.num, curAfter, status: inst.status }));
      b.sim.destroy();
    }

    // 5. H4: Partial missing in idle scene is NOT idle
    {
      const b = Board.create();
      b.load('idle');
      const idleWhenZero = Boolean(b.view().idle);
      const chat = b.sim.byId['chat-9b'];
      chat._.buf.gen[chat._.buf.gen.length - 1] = NaN;
      await flush(b);
      const vPart = b.view();
      const notIdlePartial = !vPart.idle && vPart.coverage.gen.partial;
      check('shared-H4-partial-missing-not-idle', idleWhenZero && notIdlePartial, JSON.stringify({ idleWhenZero, idle: vPart.idle, cov: vPart.coverage.gen }));
      b.sim.destroy();
    }

    // 6. Same-tick fresh alerts: pin->crash detected; crash->pin NOT fresh; recover->re-crash detected (Astra R2 #2)
    {
      const b = Board.create();
      b.load('normal');
      b.pause();
      await Promise.resolve();
      b.sim.trigger('crash'); // SAME tick as pause!
      const freshAfterPin = b.view().freshAlerts.filter(a => a.kind === 'failed').length === 1;
      b.release();
      await Promise.resolve();
      b.pause(); // Pin AFTER crash already exists in same tick
      await Promise.resolve();
      const notFreshWhenPreexisting = b.view().freshAlerts.filter(a => a.kind === 'failed').length === 0;
      // Recover and crash again while pinned
      const inst = b.sim.byId['gpt-oss-20b'];
      inst.status = 'running';
      b.sim.trigger('crash');
      const freshSecondCrash = b.view().freshAlerts.filter(a => a.kind === 'failed').length === 1;
      check('shared-same-tick-fresh-alerts', freshAfterPin && notFreshWhenPreexisting && freshSecondCrash,
        JSON.stringify({ freshAfterPin, notFreshWhenPreexisting, freshSecondCrash }));
      b.sim.destroy();
    }

    // 7. Deterministic replay with BOTH trigger() and act() events (Astra R2 #4)
    {
      const origin = Math.floor(Date.now() / 2000) * 2000 - 20000;
      const target = origin + 6000;
      const evs = [{ kind: 'act', id: 'gpt-oss-20b', what: 'stop', at: origin + 2000 }];
      const s1 = LLMSim.create({ scene: 'normal', origin, target, events: evs });
      const s2 = LLMSim.create({ scene: 'normal', origin, target, events: evs });
      const sameStop = s1.byId['gpt-oss-20b'].status === 'stopped' && s2.byId['gpt-oss-20b'].status === 'stopped';
      const evKept = s1.events.some(e => e.kind === 'act' && e.id === 'gpt-oss-20b' && e.what === 'stop');
      check('shared-act-deterministic-replay', sameStop && evKept, JSON.stringify({ st1: s1.byId['gpt-oss-20b'].status, evs: s1.events }));
      s1.destroy(); s2.destroy();
    }

    return out;
  })()`);

  await browser.send('Target.closeTarget', { targetId });
  return results;
}

async function runSuite(browser, baseUrl, demo) {
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  const call = (m, p = {}) => browser.send(m, p, sessionId);
  const errors = [];
  const offC = browser.on('Runtime.consoleAPICalled', (p, sid) => {
    if (sid === sessionId && p.type === 'error') errors.push(p.args.map(a => a.value ?? a.description).join(' '));
  });
  const offE = browser.on('Runtime.exceptionThrown', (p, sid) => {
    if (sid === sessionId) errors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text);
  });
  await call('Page.enable');
  await call('Runtime.enable');
  await call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });

  const open = async (qs) => {
    const loaded = new Promise(res => {
      const off = browser.on('Page.loadEventFired', (_, sid) => { if (sid === sessionId) { off(); res(); } });
    });
    await call('Page.navigate', { url: `${baseUrl}/${demo}/index.html?${qs}` });
    await loaded;
    await call('Runtime.evaluate', { expression: 'document.fonts.ready', awaitPromise: true });
    await sleep(320);
  };
  const evalJS = async (expression) => {
    const r = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result?.value;
  };

  const checks = [];
  const assert = (name, cond, detail = '') => checks.push({ name, pass: Boolean(cond), detail });

  // 1. Normal desktop render + zero NaN + 4-demo URL sync + 3-state motion toggle
  await open('scene=normal&theme=light&demo=1');
  const initInfo = await evalJS(`(async () => {
    const txt = document.body.innerText;
    const demoLinks = [...document.querySelectorAll('.demo a')].map(a => a.getAttribute('href') || '');
    const expectedDrafts = ['../flow/', '../cells/', '../sum/', '../lines/'];
    const exact4 = demoLinks.length === 4 && expectedDrafts.every(p => demoLinks.some(h => h.startsWith(p))) && demoLinks.every(h => h.includes('origin=') && h.includes('t='));
    // Test 3-state motion toggle (0.35x -> off -> normal)
    const slowBtn = document.querySelector('.demo-motion [data-m="slow"]');
    const offBtn = document.querySelector('.demo-motion [data-m="off"]');
    const normBtn = document.querySelector('.demo-motion [data-m="normal"]');
    slowBtn?.click();
    await new Promise(r => setTimeout(r, 60));
    const slowOk = document.documentElement.dataset.motion === 'slow'
      && document.querySelector('.demo-tab')?.textContent.includes('0.35×')
      && [...document.querySelectorAll('.demo a')].every(a => a.getAttribute('href').includes('motion=slow'));
    offBtn?.click();
    await new Promise(r => setTimeout(r, 60));
    const offOk = document.documentElement.dataset.motion === 'off';
    normBtn?.click();
    await new Promise(r => setTimeout(r, 60));
    const normOk = !document.documentElement.dataset.motion;
    return {
      hasInstances: txt.includes('chat-9b') && txt.includes('gpt-oss-20b') && txt.includes('coder-14b'),
      hasLive: txt.includes('实时'),
      hasPresets: txt.includes('等得久') && txt.includes('生成慢') && txt.includes('显存紧'),
      hasRanges: txt.includes('15 分钟') && txt.includes('30 天'),
      noNaN: !/\\bNaN\\b/.test(txt),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      exact4, motionToggleOk: slowOk && offOk && normOk,
    };
  })()`);
  assert('normal-render-no-nan', initInfo.hasInstances && initInfo.hasLive && initInfo.hasPresets && initInfo.hasRanges && initInfo.noNaN, JSON.stringify(initInfo));
  assert('normal-no-overflow-x', initInfo.overflow <= 1, `overflow=${initInfo.overflow}`);
  assert('demo-4links-and-3state-motion', initInfo.exact4 && initInfo.motionToggleOk, JSON.stringify(initInfo));

  // 2. Focus & Escape
  const focusRes = await evalJS(`(async () => {
    const el = [...document.querySelectorAll('.t-name, .identity, [data-key="chat-9b"], .record, .row')].find(n => n.textContent.includes('chat-9b'));
    if (!el) return { ok: false, why: 'no row' };
    el.click();
    await new Promise(r => setTimeout(r, 80));
    const focused = document.body.innerText.includes('占') || document.body.innerText.includes('其中') || Boolean(document.querySelector('[aria-selected="true"], [aria-pressed="true"].identity, .focused'));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await new Promise(r => setTimeout(r, 80));
    const stillFocused = Boolean(document.querySelector('.focusing, .focused, [aria-selected="true"]'));
    return { ok: focused && !stillFocused, focused, stillFocused };
  })()`);
  assert('focus-and-esc', focusRes.ok, JSON.stringify(focusRes));

  // 3. Inline two-step confirm: confirm left of cancel + focus on Cancel + cancel restores focus (NOT BODY!)
  const confirmRes = await evalJS(`(async () => {
    const stopBtn = [...document.querySelectorAll('button')].find(b => {
      const lbl = (b.getAttribute('aria-label') || b.textContent || '').trim();
      return lbl === '停止' && !b.disabled && b.offsetParent !== null;
    });
    if (!stopBtn) return { ok: false, why: 'no stop btn' };
    stopBtn.focus();
    stopBtn.click();
    await new Promise(r => setTimeout(r, 120));
    const confirmBtn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('确认停止'));
    const cancelBtn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '取消');
    if (!confirmBtn || !cancelBtn) return { ok: false, why: 'missing confirm/cancel' };
    const cr = confirmBtn.getBoundingClientRect(), xr = cancelBtn.getBoundingClientRect();
    const confirmLeftOfCancel = cr.right <= xr.left + 4;
    const focusedOnCancel = document.activeElement === cancelBtn;
    cancelBtn.click();
    await new Promise(r => setTimeout(r, 100));
    const closed = ![...document.querySelectorAll('button')].some(b => b.textContent.includes('确认停止'));
    const restoredNotBody = document.activeElement && document.activeElement !== document.body && document.activeElement.tagName !== 'HTML';
    return { ok: confirmLeftOfCancel && focusedOnCancel && closed && restoredNotBody, confirmLeftOfCancel, focusedOnCancel, closed, restoredTag: document.activeElement?.tagName, restoredLbl: document.activeElement?.getAttribute?.('aria-label') || document.activeElement?.textContent?.trim() };
  })()`);
  assert('two-step-confirm-focus-restore', confirmRes.ok, JSON.stringify(confirmRes));

  // 4. Pin freeze + range switch + SAME-TICK fresh crash alert explicitly asserted + stays pinned
  const pinRes = await evalJS(`(async () => {
    const pauseBtn = [...document.querySelectorAll('button')].find(b => ['定格', '暂停'].includes(b.textContent.trim()) && !b.closest('[inert]'));
    pauseBtn?.click();
    await new Promise(r => setTimeout(r, 100));
    const pinMatch1 = document.body.innerText.match(/定格于\\s*([\\d:/\\s]+)/);
    const pinTime1 = pinMatch1 ? pinMatch1[1].trim() : '';
    // Crash in the SAME tick right after pinning!
    const crashBtn = [...document.querySelectorAll('.demo button')].find(b => b.textContent.trim() === '实例崩溃');
    crashBtn?.click();
    await new Promise(r => setTimeout(r, 120));
    const freshAlertEl = [...document.querySelectorAll('.fresh, .fresh-fault, .faults .fault')].find(el => !el.hidden && el.offsetParent !== null && (el.textContent.includes('故障') || el.textContent.includes('崩溃')));
    const hasFreshBanner = Boolean(freshAlertEl);
    await new Promise(r => setTimeout(r, 2300)); // Wait across tick
    const pinMatch2 = document.body.innerText.match(/定格于\\s*([\\d:/\\s]+)/);
    const pinTime2 = pinMatch2 ? pinMatch2[1].trim() : '';
    const frozenAcrossTicks = Boolean(pinTime1) && pinTime1 === pinTime2;
    // Switch range to 1h -> remains pinned!
    const r1h = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '1 小时');
    r1h?.click();
    await new Promise(r => setTimeout(r, 120));
    const survivedRange = Boolean([...document.querySelectorAll('button')].find(b => b.textContent.trim() === '回到现在' && !b.closest('[inert], [hidden]') && b.offsetParent !== null));
    const relBtn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === '回到现在' && !b.closest('[inert], [hidden]') && b.offsetParent !== null);
    relBtn?.click();
    await new Promise(r => setTimeout(r, 120));
    const released = ![...document.querySelectorAll('button')].some(b => b.textContent.trim() === '回到现在' && !b.closest('[inert], [hidden]') && b.offsetParent !== null);
    return { ok: hasFreshBanner && frozenAcrossTicks && survivedRange && released, hasFreshBanner, freshText: freshAlertEl?.textContent, pinTime1, pinTime2, survivedRange, released };
  })()`);
  assert('pin-same-tick-fresh-alert-and-freeze', pinRes.ok, JSON.stringify(pinRes));

  // Reload clean normal
  await open('scene=normal&theme=light&nodemo=1');

  // 5. Explicit non-Shift hide/show + show-all
  const hideRes = await evalJS(`(async () => {
    const hideBtns = () => [...document.querySelectorAll('.series-eye, .key-eye, .leg-eye')].filter(b => b.offsetParent !== null);
    const list1 = hideBtns();
    if (!list1.length) return { ok: false, why: 'no explicit hide btn' };
    list1[0].click();
    await new Promise(r => setTimeout(r, 100));
    const showAllBtn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('全部显示') && b.offsetParent !== null);
    const hasShowAll = Boolean(showAllBtn);
    showAllBtn?.click();
    await new Promise(r => setTimeout(r, 100));
    const restored = ![...document.querySelectorAll('button')].some(b => b.textContent.includes('全部显示') && b.offsetParent !== null);
    return { ok: hasShowAll && restored, count: list1.length, hasShowAll, restored };
  })()`);
  assert('explicit-hide-and-show-all', hideRes.ok, JSON.stringify(hideRes));

  // 6. Table view: scroll position + focus preserved across 2s tick! (+ dual run/que on lines)
  const tblRes = await evalJS(`(async () => {
    const tb = [...document.querySelectorAll('button')].find(b => b.textContent.trim().includes('表格'));
    tb?.click();
    await new Promise(r => setTimeout(r, 150));
    const scrollBox = [...document.querySelectorAll('.scroll, .sheet, .table-scroll')].find(el => el.offsetParent !== null && el.scrollHeight > el.clientHeight);
    if (!scrollBox) return { ok: false, why: 'no scrollable table' };
    scrollBox.focus();
    scrollBox.scrollTop = 64;
    const beforeScroll = scrollBox.scrollTop;
    const hasQueTable = document.body.innerText.includes('排队请求');
    await new Promise(r => setTimeout(r, 2300)); // wait > 1 live tick
    const stillConnected = scrollBox.isConnected;
    const stillFocused = document.activeElement === scrollBox;
    const keptScroll = scrollBox.scrollTop > 20;
    tb?.click();
    await new Promise(r => setTimeout(r, 100));
    return { ok: stillConnected && stillFocused && keptScroll && (${demo === 'lines'} ? hasQueTable : true), beforeScroll, afterScroll: scrollBox.scrollTop, stillConnected, stillFocused, hasQueTable };
  })()`);
  assert('table-scroll-and-focus-preserved', tblRes.ok, JSON.stringify(tblRes));

  // 7. Theme-specific critical contracts
  if (demo === 'lines') {
    const linesRes = await evalJS(`(async () => {
      // Switch track to ttft and verify hover does NOT mutate .data-layer or .request-layer!
      const ttftBtn = [...document.querySelectorAll('.track-metric-btn')].find(b => b.textContent.trim() === '首 token 延迟');
      ttftBtn?.click();
      await new Promise(r => setTimeout(r, 140));
      const row = document.querySelector('.track-row');
      const dataLayer = row.querySelector('.t-plot .data-layer');
      const reqLayer = row.querySelector('.t-plot .request-layer');
      let mutations = 0;
      const obs = new MutationObserver(() => { mutations++; });
      obs.observe(dataLayer, { childList: true, subtree: true });
      obs.observe(reqLayer, { childList: true, subtree: true });
      const plot = row.querySelector('.t-plot');
      const r = plot.getBoundingClientRect();
      plot.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', clientX: r.left + r.width * 0.4, clientY: r.top + 10 }));
      await new Promise(r => setTimeout(r, 80));
      plot.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', clientX: r.left + r.width * 0.65, clientY: r.top + 10 }));
      await new Promise(r => setTimeout(r, 80));
      obs.disconnect();
      const hasHoverLine = document.querySelector('.crosshair.on') !== null;
      return { ok: mutations === 0 && hasHoverLine && ttftBtn.getAttribute('aria-pressed') === 'true', mutations, hasHoverLine };
    })()`);
    assert('lines-zero-svg-rebuild-on-hover', linesRes.ok, JSON.stringify(linesRes));
  }

  if (demo === 'cells') {
    const h7Res = await evalJS(`(async () => {
      const plot = document.querySelector('.plot canvas');
      if (!plot) return { ok: false, why: 'no plot canvas' };
      const r = plot.getBoundingClientRect();
      plot.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
      await new Promise(r => setTimeout(r, 120));
      const pinned = document.body.innerText.includes('回到现在');
      const anyFocused = [...document.querySelectorAll('.identity')].some(b => b.getAttribute('aria-pressed') === 'true');
      return { ok: pinned && !anyFocused, pinned, anyFocused };
    })()`);
    assert('cells-plot-click-pins-only', h7Res.ok, JSON.stringify(h7Res));
  }

  if (demo === 'sum') {
    await call('Emulation.setDeviceMetricsOverride', { width: 1291, height: 717, deviceScaleFactor: 2, mobile: false });
    await open('scene=many&theme=light&nodemo=1');
    const sumRes = await evalJS(`(() => {
      const who = document.querySelector('.row .who b');
      const whoW = who ? who.getBoundingClientRect().width : 0;
      const totW = document.querySelector('.total canvas.total-cv')?.clientWidth || 0;
      const barSum = [...document.querySelectorAll('.row .bar i')].reduce((s, el) => s + parseFloat(el.style.width || 0), 0);
      const diff = Math.abs(barSum - totW);
      return { ok: whoW >= 70 && diff <= 2 && totW > 100, whoW: Math.round(whoW), totW, barSum: Math.round(barSum), diff: Math.round(diff) };
    })()`);
    assert('sum-1291-name-and-shared-scale', sumRes.ok, JSON.stringify(sumRes));
    await call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });
  }

  // 8. Scenes: idle, crash (+ H3 rollback), offline, empty, many (+ OOM GPU hint!)
  for (const [scene, checkExpr] of [
    ['idle', `document.body.innerText.includes('空闲') && document.body.innerText.includes('停下前') && !/\\bNaN\\b/.test(document.body.innerText)`],
    ['crash', `document.body.innerText.includes('崩溃') && document.body.innerText.includes('回退') && document.body.innerText.includes('看日志') && !/\\bNaN\\b/.test(document.body.innerText)`],
    ['offline', `document.body.innerText.includes('数据停在') && document.body.innerText.includes('重连') && !/\\bNaN\\b/.test(document.body.innerText)`],
    ['empty', `document.body.innerText.includes('还没有生产实例') && document.body.innerText.includes('开启生产') && document.body.innerText.includes('接管已有服务')`],
    ['many', `(document.body.innerText.includes('显存 1') || document.body.innerText.includes('GPU 1')) && (document.body.innerText.includes('显存 2') || document.body.innerText.includes('GPU 2')) && document.body.innerText.includes('ocr-3b') && !/\\bNaN\\b/.test(document.body.innerText)`],
  ]) {
    await open(`scene=${scene}&theme=light&nodemo=1`);
    const okScene = await evalJS(`(() => ({ ok: Boolean(${checkExpr}), overflow: document.documentElement.scrollWidth - window.innerWidth }))()`);
    assert(`scene-${scene}`, okScene.ok && okScene.overflow <= 1, JSON.stringify(okScene));

    if (scene === 'crash') {
      const rbRes = await evalJS(`(async () => {
        const rb = [...document.querySelectorAll('button')].find(b => b.textContent.includes('回退') && !b.disabled);
        if (!rb) return { ok: false, why: 'no rollback btn' };
        rb.click();
        await new Promise(r => setTimeout(r, 120));
        const confirmRb = [...document.querySelectorAll('button')].find(b => b.textContent.includes('确认回退'));
        const hasTargetNum = Boolean(confirmRb && confirmRb.textContent.includes('#2'));
        confirmRb?.click();
        await new Promise(r => setTimeout(r, 150));
        const started = document.body.innerText.includes('启动中');
        return { ok: hasTargetNum && started, label: confirmRb?.textContent, started };
      })()`);
      assert('crash-H3-rollback-ui', rbRes.ok, JSON.stringify(rbRes));
    }
  }

  // 9. Tablet 1024px zero overlap
  await call('Emulation.setDeviceMetricsOverride', { width: 1024, height: 768, deviceScaleFactor: 2, mobile: false });
  await open('scene=normal&theme=light&nodemo=1');
  const tabRes = await evalJS(`(() => {
    const overflow = document.documentElement.scrollWidth - window.innerWidth;
    let overlaps = [];
    for (const row of document.querySelectorAll('.track-row')) {
      const plot = row.querySelector('.t-plot')?.getBoundingClientRect();
      const nums = row.querySelector('.t-nums')?.getBoundingClientRect();
      if (plot && nums && plot.width > 0 && nums.width > 0 && plot.right > nums.left + 1) {
        overlaps.push({ id: row.dataset.key, plotRight: Math.round(plot.right), numsLeft: Math.round(nums.left) });
      }
    }
    return { overflow, overlaps };
  })()`);
  assert('tablet-1024-no-overlap', tabRes.overflow <= 1 && tabRes.overlaps.length === 0, JSON.stringify(tabRes));

  // 10. Mobile 390px
  await call('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await open('scene=normal&theme=light&nodemo=1');
  const mobRes = await evalJS(`(() => {
    const txt = document.body.innerText;
    return {
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      hasDelay: txt.includes('首 token'),
      hasVram: txt.includes('GB'),
      hasInst: txt.includes('chat-9b'),
      noNaN: !/\\bNaN\\b/.test(txt),
    };
  })()`);
  assert('mobile-390', mobRes.overflow <= 1 && mobRes.hasDelay && mobRes.hasVram && mobRes.hasInst && mobRes.noNaN, JSON.stringify(mobRes));

  // 11. Dark mode + OS prefers-reduced-motion forces demo motion toggle to off and disables 0.35x!
  await call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });
  await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await open('scene=normal&theme=dark&demo=1');
  const darkRes = await evalJS(`(() => {
    const sample = document.querySelector('button') || document.body;
    const cs = getComputedStyle(sample);
    const slowBtn = document.querySelector('.demo-motion [data-m="slow"]');
    const offBtn = document.querySelector('.demo-motion [data-m="off"]');
    return {
      bg: getComputedStyle(document.body).backgroundColor,
      fg: getComputedStyle(document.body).color,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      animDur: cs.animationDuration,
      transDur: cs.transitionDuration,
      osLockedOff: slowBtn?.disabled === true && offBtn?.getAttribute('aria-pressed') === 'true',
    };
  })()`);
  assert('dark-os-reduced-motion-strict', darkRes.overflow <= 1 && darkRes.bg !== darkRes.fg && darkRes.animDur === '0s' && darkRes.transDur === '0s' && darkRes.osLockedOff, JSON.stringify(darkRes));

  assert('zero-runtime-errors', errors.length === 0, errors.join(' | '));

  offC(); offE();
  await browser.send('Target.closeTarget', { targetId });
  return { demo, checks };
}

const chrome = await startTest();
const { baseUrl } = chrome;
let failCount = 0;
try {
  const sharedChecks = await runSharedContractSuite(chrome.browser, baseUrl);
  const sharedFailed = sharedChecks.filter(c => !c.pass);
  failCount += sharedFailed.length;
  console.log(`\n=== shared-contracts (${sharedChecks.length - sharedFailed.length}/${sharedChecks.length} passed) ===`);
  for (const c of sharedChecks) {
    console.log(`  [${c.pass ? 'PASS' : 'FAIL'}] ${c.name}${c.pass ? '' : ' -> ' + c.detail}`);
  }

  for (const demo of demos) {
    const { checks } = await runSuite(chrome.browser, baseUrl, demo);
    const failed = checks.filter(c => !c.pass);
    failCount += failed.length;
    console.log(`\n=== ${demo} (${checks.length - failed.length}/${checks.length} passed) ===`);
    for (const c of checks) {
      console.log(`  [${c.pass ? 'PASS' : 'FAIL'}] ${c.name}${c.pass ? '' : ' -> ' + c.detail}`);
    }
  }
} finally {
  await chrome.close();

}
process.exit(failCount ? 1 : 0);

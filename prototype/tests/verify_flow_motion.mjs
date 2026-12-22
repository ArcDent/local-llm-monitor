#!/usr/bin/env node
/**
 * Process-level dynamic motion verification suite (14 cases) for prototype/restyle/flow/
 * Strictly verifies Astra Motion R1+R2 sign-off criteria & 4 engineering addenda across
 * 1440x900, 1280x720, 390x844 and normal / 0.35x slow / off (+ OS prefers-reduced-motion).
 */
import {startTest, openPage, outputDir, sleep} from './browser.mjs';
const outDir = outputDir('motion');
const test = await startTest();
const results = [];
const assert = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

try {
  const { nav, evalJS, setVP, shot, setOsReduced, pageErrors, call } = await openPage(test.browser, test.baseUrl, outDir, 160);
  await setVP(1440, 900, false);

  // =========================================================================
  // Case 1: Continuous typing without focus loss + manual draft survives tab/filter switch
  // =========================================================================
  await nav('flow/site.html?route=launch&scene=default&theme=light&nodemo=1');
  const c1a = await evalJS(`(async () => {
    const stageContent = document.querySelector('.route-content');
    const inp = document.getElementById('l-add-flag');
    inp.closest('.fold-item').querySelector('.fold-btn').click();
    inp.focus();
    const txt = '--batch-size';
    let focusLost = 0, caretBad = 0;
    for (let i = 0; i < txt.length; i++) {
      inp.value += txt[i];
      inp.setSelectionRange(inp.value.length, inp.value.length);
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      if (document.activeElement !== inp) focusLost++;
      if (inp.selectionStart !== i + 1) caretBad++;
    }
    const sameRouteNode = document.querySelector('.route-content') === stageContent;
    const anims = stageContent.getAnimations().length;
    const ktHidden = getComputedStyle(document.getElementById('l-kt').closest('.field')).display === 'none';
    const ktWarnHidden = ![...document.querySelectorAll('.banner')].some(b => b.textContent.includes('KTransformers') && getComputedStyle(b).display !== 'none');
    return { ok: focusLost === 0 && caretBad === 0 && sameRouteNode && anims === 0 && inp.value === txt && ktHidden && ktWarnHidden, focusLost, caretBad, sameRouteNode, anims, val: inp.value, ktHidden, ktWarnHidden };
  })()`);

  await nav('flow/site.html?route=frameworks&scene=normal&theme=light&nodemo=1');
  const c1b = await evalJS(`(async () => {
    const entry = document.querySelector('.page-actions button');
    entry.click();
    const idx = document.getElementById('fw-dl-idx');
    idx.value = 'custom'; idx.dispatchEvent(new Event('change'));
    const urlIn = document.getElementById('fw-cust-url');
    urlIn.focus();
    urlIn.value = '';
    const txt = 'https://mirror.test/simple';
    let focusLost = 0;
    for (const ch of txt) {
      urlIn.value += ch;
      urlIn.dispatchEvent(new Event('input', { bubbles: true }));
      if (document.activeElement !== urlIn) focusLost++;
    }
    /* Switch to manual tab, type draft, collapse and reopen the panel, switch tabs back and verify draft intact */
    const tabs = [...document.querySelectorAll('.tabs-bar .tab-btn')];
    tabs[2].click();
    const binIn = document.getElementById('fw-man-bin');
    binIn.focus();
    binIn.value = '/opt/custom/llama-server';
    binIn.dispatchEvent(new Event('input', { bubbles: true }));
    entry.click();
    const focusBackOnEntry = document.activeElement === entry;
    entry.click();
    tabs[0].click();
    tabs[2].click();
    const manualPreserved = document.getElementById('fw-man-bin').value === '/opt/custom/llama-server';
    tabs[0].click();
    const urlPreserved = document.getElementById('fw-cust-url').value === txt;
    /* 旧标签的内容会先滑走再隐藏：点击后立刻不可操作，动作结束后确实隐藏 */
    const manualPane = document.getElementById('fw-man-bin').closest('.stack');
    const blockedAtOnce = !!manualPane.closest('[inert]') || getComputedStyle(manualPane).display === 'none';
    for (let i = 0; i < 120 && manualPane.getClientRects().length; i++) await new Promise(requestAnimationFrame);
    const manualHiddenOnDl = blockedAtOnce && !manualPane.getClientRects().length;
    return { ok: focusLost === 0 && focusBackOnEntry && manualPreserved && urlPreserved && manualHiddenOnDl, focusLost, focusBackOnEntry, manualPreserved, urlPreserved, manualHiddenOnDl };
  })()`);
  assert('01-continuous-typing-and-draft-preservation', c1a.ok && c1b.ok, JSON.stringify({ launch: c1a, fw: c1b }));

  // =========================================================================
  // Case 2: Rapid 3-click nav glider monotonicity, stretch cap, and mid-flight continuity
  //         + 5-frame filmstrip capture of launch -> settings in 0.35x slow mode
  // =========================================================================
  await nav('flow/site.html?route=launch&scene=default&theme=light&motion=slow&nodemo=1');
  await shot('film-glider-00');
  await evalJS(`(() => { window.__FLOW_SITE__.navGlider().clearTrace(); window.__FLOW_SITE__.navigateTo('settings'); })()`);
  await sleep(170); await shot('film-glider-25');
  await sleep(170); await shot('film-glider-50');
  await sleep(170); await shot('film-glider-75');
  await sleep(240); await shot('film-glider-100');

  /* Rapid 3-click interruption test: launch -> settings -> (80ms) -> takeover */
  await evalJS(`window.__FLOW_SITE__.setMotionMode('normal')`);
  await evalJS(`window.__FLOW_SITE__.navigateTo('launch', { immediate: true })`);
  await sleep(40);
  const c2 = await evalJS(`(async () => {
    const g = window.__FLOW_SITE__.navGlider();
    g.clearTrace();
    window.__FLOW_SITE__.navigateTo('settings');
    await new Promise(r => setTimeout(r, 85));
    window.__FLOW_SITE__.navigateTo('takeover');
    await new Promise(r => setTimeout(r, 340));
    const tr = g.trace();
    const legs = new Map();
    for (const f of tr) {
      if (!legs.has(f.leg)) legs.set(f.leg, []);
      legs.get(f.leg).push(f);
    }
    const legIds = [...legs.keys()].sort((a, b) => a - b);
    let maxRev = 0, maxExtra = 0, maxExtraPct = 0, midJump = 0;
    for (const id of legIds) {
      const frames = legs.get(id);
      for (let i = 1; i < frames.length; i++) {
        const prev = frames[i - 1], cur = frames[i];
        const ds = cur.s - prev.s, de = cur.e - prev.e;
        if (cur.dS > 0 && ds < -0.02) maxRev = Math.max(maxRev, -ds);
        if (cur.dS < 0 && ds > 0.02) maxRev = Math.max(maxRev, ds);
        if (cur.dE > 0 && de < -0.02) maxRev = Math.max(maxRev, -de);
        if (cur.dE < 0 && de > 0.02) maxRev = Math.max(maxRev, de);
      }
      for (const f of frames) {
        const q = Kit.ease.flow(f.p);
        const linW = (f.e0 - f.s0) + (f.dE - f.dS) * q;
        const extra = f.w - linW;
        if (extra > maxExtra) maxExtra = extra;
        if (f.targetSize > 0 && extra / f.targetSize > maxExtraPct) maxExtraPct = extra / f.targetSize;
      }
    }
    if (legIds.length >= 2) {
      const l1 = legs.get(legIds[0]);
      const l2 = legs.get(legIds[1]);
      const last1 = l1[l1.length - 1];
      const first2 = l2[0];
      midJump = Math.max(Math.abs(first2.s0 - last1.s), Math.abs(first2.e0 - last1.e));
    }
    const finalCur = g.current();
    const targetRect = document.querySelector('.app-links a[aria-current="page"]').getBoundingClientRect();
    const navRect = document.querySelector('.app-links').getBoundingClientRect();
    const endErr = Math.max(Math.abs(finalCur.s - (targetRect.left - navRect.left)), Math.abs(finalCur.e - (targetRect.right - navRect.left)));
    return {
      ok: legIds.length === 2 && maxRev <= 0.02 && maxExtra <= 8.05 && maxExtraPct <= 0.125 && midJump <= 0.1 && endErr <= 1.0,
      legCount: legIds.length,
      framesPerLeg: legIds.map(id => legs.get(id).length),
      maxRev: +maxRev.toFixed(3),
      maxExtra: +maxExtra.toFixed(3),
      maxExtraPct: +maxExtraPct.toFixed(4),
      midJump: +midJump.toFixed(3),
      endErr: +endErr.toFixed(3),
    };
  })()`);
  await setVP(390, 844, true);
  await nav('flow/site.html?route=settings&scene=normal&theme=dark&nodemo=1');
  const c2Wrap = await evalJS(`(async () => {
    const bar = document.querySelector('.settings-nav .flow-glider');
    const aligned = el => { const r = el.getBoundingClientRect(), b = bar.getBoundingClientRect(); return { ok: Math.abs(b.bottom - r.bottom) <= 4 && Math.abs(b.left - r.left) <= 1 && Math.abs(b.right - r.right) <= 1, dy: +(b.bottom - r.bottom).toFixed(1), dx: +(b.left - r.left).toFixed(1) }; };
    const first = aligned(document.querySelector('.settings-nav a[aria-current]'));
    const last = [...document.querySelectorAll('.settings-nav a')].at(-1);
    last.click();
    await new Promise(r => setTimeout(r, 420));
    const end = aligned(last), inView = last.getBoundingClientRect().right <= innerWidth;
    return { ok: first.ok && end.ok && inView, first, end, inView };
  })()`);
  await setVP(1440, 900, false);
  assert('02-rapid-nav-glider-monotonic-and-continuous', c2.ok && c2Wrap.ok, JSON.stringify({ ...c2, wrap390: c2Wrap }));

  // =========================================================================
  // Case 3: Mid-flight disclosure reversal + ALL disclosure chevrons rotate
  // =========================================================================
  await nav('flow/site.html?route=launch&scene=default&theme=light&motion=slow&nodemo=1');
  const c3 = await evalJS(`(async () => {
    const foldBtn = document.querySelector('.fold-item .fold-btn');
    const foldShell = foldBtn.nextElementSibling;
    foldBtn.click();
    await new Promise(r => setTimeout(r, 150));
    const midH = foldShell.getBoundingClientRect().height;
    foldBtn.click(); /* mid-flight reversal! */
    await new Promise(r => setTimeout(r, 50));
    const afterRevH = foldShell.getBoundingClientRect().height;
    await new Promise(r => setTimeout(r, 650));
    const closedHidden = foldShell.hidden;
    const closedH = foldShell.getBoundingClientRect().height;
    /* Verify non-.fold-btn disclosure chevron (detailsBtn) rotates when expanded */
    const detailsBtn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('每张卡的分配'));
    const chev = detailsBtn.querySelector('.fold-chev');
    window.__FLOW_SITE__.setMotionMode('off');
    detailsBtn.click();
    const tf = getComputedStyle(chev).transform;
    const rotated = tf && tf !== 'none';
    return { ok: midH > 8 && afterRevH < midH + 2 && closedHidden && closedH === 0 && rotated, midH: +midH.toFixed(1), afterRevH: +afterRevH.toFixed(1), closedHidden, closedH, tf };
  })()`);
  assert('03-midflight-disclosure-reversal-and-chevrons', c3.ok, JSON.stringify(c3));

  // =========================================================================
  // Case 4: Each GPU card opens on its own; no title ever moves away from the pointer
  //         + 5-frame filmstrip of opening GPU 1 while GPU 0 stays open at 1280x720
  // =========================================================================
  await setVP(1280, 720, false);
  await nav('flow/site.html?route=settings&scene=normal&theme=light&motion=slow&nodemo=1');
  await evalJS(`(() => {
    const top = id => document.querySelector('[data-gpu-id="' + id + '"] strong').getBoundingClientRect().top;
    window.__gpu = {
      btn: id => document.querySelector('[data-gpu-id="' + id + '"] .gpu-ops button.btn'),
      shell: id => document.querySelector('[data-gpu-id="' + id + '"] .reveal-shell'),
      /* 点开一张卡，逐帧记录它自己的标题位移 */
      async press(id, ms) {
        const y0 = top(id), start = performance.now(); let drift = 0, frames = 0;
        this.btn(id).click();
        while (performance.now() - start < ms) {
          await new Promise(requestAnimationFrame);
          drift = Math.max(drift, Math.abs(top(id) - y0)); frames++;
        }
        return { drift: +drift.toFixed(2), frames };
      },
    };
  })()`);
  await evalJS(`window.__gpu.press('gpu-0', 850)`);
  await shot('film-gpu-00');
  await evalJS(`(() => { window.__gpu.btn('gpu-1').click(); })()`);
  await sleep(150); await shot('film-gpu-25');
  await sleep(150); await shot('film-gpu-50');
  await sleep(150); await shot('film-gpu-75');
  await sleep(400); await shot('film-gpu-100');
  const c4a = await evalJS(`(async () => {
    const bothOpen = !window.__gpu.shell('gpu-0').hidden && !window.__gpu.shell('gpu-1').hidden;
    const close = await window.__gpu.press('gpu-1', 750);
    const open = await window.__gpu.press('gpu-1', 850);
    return { ok: bothOpen && close.drift <= 1 && open.drift <= 1 && close.frames > 5 && open.frames > 5, bothOpen, close, open };
  })()`);
  /* Third card opened while the second one is still closing */
  const c4b = await evalJS(`(async () => {
    window.__gpu.btn('gpu-1').click();
    await new Promise(r => setTimeout(r, 120));
    const mid = window.__gpu.shell('gpu-1').getBoundingClientRect().height;
    window.__gpu.btn('gpu-1').click();
    const jump = Math.abs(window.__gpu.shell('gpu-1').getBoundingClientRect().height - mid);
    window.__gpu.btn('gpu-2').click();
    await new Promise(r => setTimeout(r, 900));
    const openIds = [...document.querySelectorAll('.gpu-row-wrap')].filter(w => !w.querySelector('.reveal-shell').hidden).map(w => w.dataset.gpuId);
    return { ok: mid > 5 && jump < 1 && openIds.join() === 'gpu-0,gpu-1,gpu-2', mid: +mid.toFixed(1), jump, openIds };
  })()`);
  assert('04-gpu-independent-open-drift-le-1px-and-midflight-reverse', c4a.ok && c4b.ok, JSON.stringify({ seq: c4a, retarget: c4b }));

  // =========================================================================
  // Case 5: Opening a card never writes the scroll position, so the user's wheel always wins
  // =========================================================================
  const c5 = await evalJS(`(async () => {
    window.scrollTo(0, 200);
    window.__gpu.btn('gpu-3').click();
    await new Promise(r => setTimeout(r, 70));
    const kept = scrollY;
    window.scrollBy(0, 60);
    const moved = scrollY; let fought = 0;
    for (let i = 0; i < 24; i++) { await new Promise(requestAnimationFrame); fought = Math.max(fought, Math.abs(scrollY - moved)); }
    return { ok: kept === 200 && moved > kept && fought === 0, kept, moved, fought };
  })()`);
  assert('05-gpu-open-never-fights-user-scroll', c5.ok, JSON.stringify(c5));

  // =========================================================================
  // Case 6: Consecutive FLIP autostart reorder + focus tracking incl. boundary fallback
  // =========================================================================
  await setVP(1440, 900, false);
  await nav('flow/site.html?route=settings&scene=autostart_target&theme=light&nodemo=1');
  const c6 = await evalJS(`(async () => {
    const getOrder = () => [...document.querySelectorAll('#sec-autostart [data-inst-id]')].map(r => r.dataset.instId);
    const clickMove = (id, label) => {
      const btn = document.querySelector('#sec-autostart [data-inst-id="' + id + '"] button[aria-label="' + label + ' ' + id + '"]');
      btn.click();
    };
    clickMove('chatbot', '下移');
    await new Promise(r => setTimeout(r, 40));
    clickMove('chatbot', '下移');
    await new Promise(r => setTimeout(r, 40));
    clickMove('chatbot', '上移');
    const order1 = getOrder();
    const focusAfterMid = document.activeElement?.closest('[data-inst-id]')?.dataset.instId;
    /* Move back to index 0 where 上移 becomes disabled -> focus must stay on chatbot's 下移 button! */
    clickMove('chatbot', '上移');
    const order2 = getOrder();
    const focusAtTopRow = document.activeElement?.closest('[data-inst-id]')?.dataset.instId;
    const focusAtTopText = document.activeElement?.getAttribute('aria-label');
    const okOrder1 = order1.join(',') === 'coder-32b,chatbot,embed-bge,vision-7b';
    const okOrder2 = order2.join(',') === 'chatbot,coder-32b,embed-bge,vision-7b';
    return {
      ok: okOrder1 && okOrder2 && focusAfterMid === 'chatbot' && focusAtTopRow === 'chatbot' && focusAtTopText === '下移 chatbot',
      order1, order2, focusAfterMid, focusAtTopRow, focusAtTopText,
    };
  })()`);
  assert('06-autostart-flip-reorder-and-boundary-focus', c6.ok, JSON.stringify(c6));

  // =========================================================================
  // Case 7: Launch tier adoption causal linkage + live edit cancels stale highlight
  //         + 5-frame filmstrip of adopting 速度优先
  // =========================================================================
  await nav('flow/site.html?route=launch&scene=default&theme=light&motion=slow&nodemo=1');
  await evalJS(`document.querySelector('.tier-list').scrollIntoView({ behavior: 'auto', block: 'start' })`);
  await sleep(60);
  await shot('film-tier-00');
  await evalJS(`(() => { document.querySelector('[data-tier-id="speed"]').click(); })()`);
  await sleep(160); await shot('film-tier-25');
  await sleep(160); await shot('film-tier-50');
  await sleep(160); await shot('film-tier-75');
  await sleep(260); await shot('film-tier-100');

  const c7 = await evalJS(`(async () => {
    const railText = document.getElementById('launch-rail').innerText;
    const mobText = document.getElementById('launch-mobile-bar').innerText;
    const speedMatched = railText.includes('16.69') && railText.includes('3.35') && railText.includes('7.31 / 24.0') && mobText.includes('16.69 GiB');
    /* Now adopt 多并发 (manualEdited is false -> applies immediately) and immediately edit --ctx-size */
    document.querySelector('[data-tier-id="multi"]').click();
    const ctxIn = document.querySelector('.arg-row[data-flag="--ctx-size"] input');
    ctxIn.closest('.fold-item').querySelector('.fold-btn').click();
    ctxIn.focus();
    ctxIn.value = '65536';
    ctxIn.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(r => setTimeout(r, 120));
    /* Expected for ctx=65536, np=8, ctk=q4_0: base 14.8 + (65536/16384)*(8/2)*1.4*0.65 = 14.8 + 14.56 = 29.36 GiB -> 放不下 */
    const afterRail = document.getElementById('launch-rail').innerText;
    const liveUpdated = afterRail.includes('29.36') && afterRail.includes('放不下');
    const rowAnims = [...document.querySelectorAll('.arg-row')].reduce((n, el) => n + el.getAnimations().length, 0);
    return { ok: speedMatched && liveUpdated && rowAnims === 0, speedMatched, liveUpdated, rowAnims };
  })()`);
  assert('07-launch-tier-causal-linkage-and-stale-cancel', c7.ok, JSON.stringify(c7));

  // =========================================================================
  // Case 8: Theme switch zero replay + dashboard 2s tick zero spurious rangeGlider rAF
  // =========================================================================
  const c8a = await evalJS(`(() => {
    const content = document.querySelector('.route-content');
    const nameIn = document.getElementById('l-name');
    nameIn.focus();
    window.__FLOW_SITE__.setMotionMode('normal');
    window.__FLOW_SITE__.setTheme('dark');
    const anims = content.getAnimations().length;
    const stillFocused = document.activeElement === nameIn;
    return { ok: anims === 0 && stillFocused && document.documentElement.dataset.theme === 'dark', anims, stillFocused };
  })()`);
  await nav('flow/index.html?theme=light&nodemo=1');
  const c8b = await evalJS(`(async () => {
    const totalEl = document.querySelector('.big .num');
    const before = totalEl.textContent;
    const gliderEl = document.querySelector('.seg-set .flow-glider');
    const tf0 = gliderEl ? gliderEl.style.transform : '';
    await new Promise(r => setTimeout(r, 2300));
    const tf1 = gliderEl ? gliderEl.style.transform : '';
    const hasSpuriousAnim = gliderEl ? gliderEl.getAnimations().length > 0 : false;
    return { ok: Boolean(gliderEl) && tf0 === tf1 && !hasSpuriousAnim && Boolean(before), tf0, tf1, hasSpuriousAnim };
  })()`);
  assert('08-theme-and-sampling-zero-replay', c8a.ok && c8b.ok, JSON.stringify({ theme: c8a, dash: c8b }));

  // =========================================================================
  // Case 9: Takeover step-line growth + mid-flight sudden failure 0ms cut (1440 & 390)
  // =========================================================================
  await nav('flow/site.html?route=takeover&scene=switching&theme=light&motion=slow&nodemo=1');
  const c9Desk = await evalJS(`(async () => {
    const nextBtn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('推进下一阶段'));
    const failBtn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('模拟推进中突发失败'));
    nextBtn.click();
    await new Promise(r => setTimeout(r, 150));
    const midFill = document.querySelectorAll('.step-line-fill')[1].style.transform;
    /* Trigger sudden failure mid-flight! */
    failBtn.click();
    await new Promise(r => setTimeout(r, 16));
    const failedNode = document.querySelector('.step-node.failed');
    const rbStrip = document.querySelector('.rollback-strip');
    const opFailed = failedNode ? parseFloat(getComputedStyle(failedNode).opacity) : 0;
    const opRb = rbStrip ? parseFloat(getComputedStyle(rbStrip).opacity) : 0;
    const rbH = rbStrip ? rbStrip.getBoundingClientRect().height : 0;
    const hasReason = failedNode?.innerText.includes('健康检查失败');
    return {
      ok: midFill.includes('scaleX(') && Boolean(failedNode) && Boolean(rbStrip) && opFailed === 1 && opRb === 1 && rbH > 20 && hasReason,
      midFill, opFailed, opRb, rbH: Math.round(rbH), hasReason,
    };
  })()`);
  await setVP(390, 844, true);
  await nav('flow/site.html?route=takeover&scene=switching&theme=light&motion=slow&nodemo=1');
  const c9Mob = await evalJS(`(async () => {
    const nextBtn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('推进下一阶段'));
    nextBtn.click();
    await new Promise(r => setTimeout(r, 150));
    const midFill = document.querySelectorAll('.step-line-fill')[1].style.transform;
    return { ok: midFill.includes('scaleY('), midFill };
  })()`);
  assert('09-takeover-stepline-growth-and-0ms-failure-cut', c9Desk.ok && c9Mob.ok, JSON.stringify({ desk: c9Desk, mob: c9Mob }));

  // =========================================================================
  // Case 10: Modal mid-flight Escape during entrance smoothly reverses + restores focus
  // =========================================================================
  await setVP(1440, 900, false);
  await nav('flow/site.html?route=detail&scene=running&theme=light&motion=slow&nodemo=1');
  const c10 = await evalJS(`(async () => {
    const trigger = [...document.querySelectorAll('.op-slot button')].find(b => b.textContent.startsWith('更多'));
    trigger.focus();
    trigger.click();
    [...document.querySelectorAll('.menu-item')].find(b => b.textContent.includes('删除生产实例')).click();
    await new Promise(r => setTimeout(r, 110));
    const opBeforeEsc = parseFloat(getComputedStyle(document.querySelector('.modal-card')).opacity);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 35));
    const cardDuringExit = document.querySelector('.modal-card');
    const opAfterEsc = cardDuringExit ? parseFloat(getComputedStyle(cardDuringExit).opacity) : 0;
    await new Promise(r => setTimeout(r, 520));
    const closed = !window.__FLOW_SITE__.isModalOpen() && !document.querySelector('.modal-backdrop');
    const focusRestored = document.activeElement === trigger;
    return { ok: opBeforeEsc > 0 && opBeforeEsc < 0.99 && opAfterEsc <= opBeforeEsc + 0.05 && closed && focusRestored, opBeforeEsc: +opBeforeEsc.toFixed(3), opAfterEsc: +opAfterEsc.toFixed(3), closed, focusRestored };
  })()`);
  assert('10-modal-midflight-esc-no-flash-and-focus-restore', c10.ok, JSON.stringify(c10));

  // =========================================================================
  // Case 11: Modal closing backdrop blocks real pointer clicks to underlying page
  // =========================================================================
  const c11 = await evalJS(`(async () => {
    const saveBtn = [...document.querySelectorAll('button')].find(b => b.textContent === '重启');
    let leakClicks = 0;
    const onLeak = () => { leakClicks++; };
    saveBtn.addEventListener('click', onLeak);
    [...document.querySelectorAll('.op-slot button')].find(b => b.textContent.startsWith('更多')).click();
    [...document.querySelectorAll('.menu-item')].find(b => b.textContent.includes('删除生产实例')).click();
    await new Promise(r => setTimeout(r, 60));
    window.__FLOW_SITE__.closeModal(false);
    const bd = document.querySelector('.modal-backdrop');
    const pe = bd ? getComputedStyle(bd).pointerEvents : 'none';
    const r = saveBtn.getBoundingClientRect();
    const hitEl = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const blockedByBackdrop = hitEl === bd || bd?.contains(hitEl);
    saveBtn.removeEventListener('click', onLeak);
    await new Promise(r => setTimeout(r, 520));
    return { ok: pe === 'auto' && blockedByBackdrop && leakClicks === 0, pe, blockedByBackdrop, leakClicks };
  })()`);
  assert('11-modal-closing-backdrop-blocks-clickthrough', c11.ok, JSON.stringify(c11));

  // =========================================================================
  // Case 12: Mid-flight switch to reduced motion (user 'off' + OS prefers-reduced-motion)
  //          cleans up closing modal, closing popover, AND active GPU switch instantly
  // =========================================================================
  /* 12a: Closing popover + OS reduced motion */
  await nav('flow/site.html?route=settings&scene=normal&theme=light&motion=slow&nodemo=1');
  const c12a = await evalJS(`(async () => {
    const idBtn = document.querySelector('.identity-btn');
    idBtn.focus();
    idBtn.click();
    await new Promise(r => setTimeout(r, 60));
    const popWasOpen = window.__FLOW_SITE__.isPopoverOpen();
    window.__FLOW_SITE__.closePopover(false, true);
    /* gpu-0 正在收起，gpu-1 正在展开，两边都停在半途 */
    const btn = id => document.querySelector('[data-gpu-id="' + id + '"] .gpu-ops button.btn');
    btn('gpu-0').click();
    await new Promise(r => setTimeout(r, 150));
    btn('gpu-0').click();
    btn('gpu-1').click();
    return { popWasOpen };
  })()`);
  await setOsReduced(true);
  const c12b = await evalJS(`(() => {
    const popGone = !window.__FLOW_SITE__.isPopoverOpen() && !document.querySelector('.pop-surface');
    const gpu1Open = !document.querySelector('[data-gpu-id="gpu-1"] .reveal-shell').hidden;
    const gpu0Closed = document.querySelector('[data-gpu-id="gpu-0"] .reveal-shell').hidden;
    const heightClean = document.querySelector('[data-gpu-id="gpu-1"] .reveal-shell').style.height === '';
    const focusOnTrigger = document.activeElement === document.querySelector('.identity-btn') || document.activeElement === document.querySelector('[data-gpu-id="gpu-1"] .gpu-ops button.btn');
    return { ok: popGone && gpu1Open && gpu0Closed && heightClean, popGone, gpu1Open, gpu0Closed, heightClean, focusOnTrigger };
  })()`);
  /* 12c: Closing modal + OS reduced motion */
  await setOsReduced(false);
  await evalJS(`(() => { window.__FLOW_SITE__.setMotionMode('slow'); window.__FLOW_SITE__.openManualDiffModal(false); })()`);
  await sleep(60);
  await evalJS(`window.__FLOW_SITE__.closeModal(false)`);
  await setOsReduced(true);
  const c12c = await evalJS(`(() => ({ ok: !window.__FLOW_SITE__.isModalOpen() && !document.querySelector('.modal-backdrop') }))()`);
  assert('12-midflight-os-reduced-motion-instant-cleanup', c12a.popWasOpen && c12b.ok && c12c.ok, JSON.stringify({ pop: c12a, state: c12b, modal: c12c }));

  // =========================================================================
  // Case 13: Restoring normal motion after off does NOT replay historical animations
  // =========================================================================
  const c13 = await evalJS(`(() => {
    window.__FLOW_SITE__.navigateTo('launch');
    document.querySelector('.fold-item .fold-btn').click();
    return true;
  })()`);
  await setOsReduced(false);
  await sleep(30);
  const c13After = await evalJS(`(() => {
    window.__FLOW_SITE__.setMotionMode('normal');
    const running = document.getAnimations().filter(a => a.playState === 'running').length;
    return { ok: running === 0, running };
  })()`);
  assert('13-restore-normal-motion-zero-historical-replay', c13 && c13After.ok, JSON.stringify(c13After));

  // =========================================================================
  // Case 14: Exact topbar alignment (brand + ALL 5 nav links) between flow/index.html & flow/site.html
  //          across 1920x1080, 1440x900, 1280x720, and 1024x768
  // =========================================================================
  const alignReport = [];
  let maxDelta = 0;
  for (const [w, h] of [[1920, 1080], [1440, 900], [1280, 720], [1024, 768], [861, 844], [860, 844], [390, 844], [320, 844]]) {
    await setVP(w, h, false);
    await nav('flow/index.html?theme=light&nodemo=1');
    const dash = await evalJS(`(() => ({
      brandLeft: document.querySelector('.brand').getBoundingClientRect().left,
      links: [...document.querySelectorAll('.top nav a')].map(a => { const r = a.getBoundingClientRect(); return { text: a.textContent, left: r.left, top: r.top, w: r.width }; }),
    }))()`);
    await nav('flow/site.html?route=launch&scene=default&theme=light&nodemo=1');
    const site = await evalJS(`(() => ({
      brandLeft: document.querySelector('.brand').getBoundingClientRect().left,
      links: [...document.querySelectorAll('.app-links a')].map(a => { const r = a.getBoundingClientRect(); return { text: a.textContent, left: r.left, top: r.top, w: r.width }; }),
    }))()`);
    let vpMax = Math.abs(dash.brandLeft - site.brandLeft);
    if (dash.links.length !== 5 || site.links.length !== 5) throw Error('Missing nav link');
    const diffs = dash.links.map((dl, i) => {
      const sl = site.links[i];
      if (dl.text !== sl.text || Math.max(dl.left + dl.w, sl.left + sl.w) > w) throw Error(`Clipped link at ${w}px`);
      const dx = Math.abs(dl.left - sl.left);
      const dy = Math.abs(dl.top - sl.top);
      vpMax = Math.max(vpMax, dx, dy);
      return { text: dl.text, dx: +dx.toFixed(2), dy: +dy.toFixed(2) };
    });
    maxDelta = Math.max(maxDelta, vpMax);
    alignReport.push({ vp: `${w}x${h}`, brandDelta: +(Math.abs(dash.brandLeft - site.brandLeft)).toFixed(2), vpMax: +vpMax.toFixed(2), diffs });
  }
  assert('14-cross-page-topbar-brand-and-5-links-alignment', maxDelta <= 0.1, JSON.stringify({ maxDelta: +maxDelta.toFixed(2), alignReport }));

  assert('zero-runtime-js-errors', pageErrors.length === 0, JSON.stringify(pageErrors));

  const failed = results.filter(r => !r.ok);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} passed, filmstrip shots saved to ${outDir}`);
  if (failed.length) process.exitCode = 1;
} finally {
  await test.close();
}

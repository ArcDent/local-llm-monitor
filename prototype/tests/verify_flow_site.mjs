#!/usr/bin/env node
/**
 * Full-site verification & multi-viewport screenshot suite for prototype/restyle/flow/site.html
 * Covers Astra UI R1+R2 sign-off viewport matrix, topbar zero-jump, 1180->1181 card monotonic width,
 * dynamic rail sticky fallback, modal closing backdrop anti-click-through, mid-flight reduced motion,
 * zero-rebuild theme switch preserving draft+focus, and 390px/320px responsive layout.
 */
import {startTest, openPage, outputDir, sleep} from './browser.mjs';
const outDir = outputDir('site');
const test = await startTest();
const results = [];
const assert = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
};

try {
  const { nav, evalJS, setVP, shot, setOsReduced, pageErrors, call } = await openPage(test.browser, test.baseUrl, outDir, 140);
  await setVP(1920, 1080, false);
  await nav('flow/index.html?theme=light&nodemo=1');
  const dashBrandLeft = await evalJS(`document.querySelector('.brand').getBoundingClientRect().left`);
  await nav('flow/site.html?route=launch&scene=default&theme=light&nodemo=1');
  const siteBrandLeft = await evalJS(`document.querySelector('.brand').getBoundingClientRect().left`);
  assert('1920-topbar-zero-jump', Math.abs(dashBrandLeft - siteBrandLeft) <= 1, JSON.stringify({ dashBrandLeft, siteBrandLeft }));

  // 2. 1179 / 1180 / 1181 / 1280 / 1360 monotonic tier card width (no shrinking at 1181!)
  const widths = {};
  for (const w of [1179, 1180, 1181, 1280, 1360]) {
    await setVP(w, 900, false);
    await sleep(60);
    widths[w] = await evalJS(`(() => ({
      cardW: Math.round(document.querySelector('.tier-row').getBoundingClientRect().width * 10) / 10,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      railSticky: document.getElementById('launch-rail').classList.contains('is-sticky'),
    }))()`);
  }
  assert('adjacent-1180-1181-monotonic', widths[1181].cardW >= widths[1180].cardW && widths[1179].overflow <= 1 && widths[1180].overflow <= 1 && widths[1181].overflow <= 1, JSON.stringify(widths));

  // 3. 1280x720 low height dynamic sticky fallback on resource_changed
  await setVP(1280, 720, false);
  await nav('flow/site.html?route=launch&scene=resource_changed&theme=light&nodemo=1');
  await sleep(80);
  const lowHRes = await evalJS(`(() => {
    const rail = document.getElementById('launch-rail');
    const visH = window.innerHeight;
    const hNow = rail.offsetHeight;
    const isSticky = rail.classList.contains('is-sticky');
    const okRule = hNow > (visH - 64 - 36) ? !isSticky : isSticky;
    return { ok: okRule, visH, hNow, isSticky };
  })()`);
  assert('1280x720-rail-dynamic-sticky', lowHRes.ok, JSON.stringify(lowHRes));

  // 4. Zero-rebuild theme switch preserves draft value & input focus
  await setVP(1440, 900, false);
  await nav('flow/site.html?route=launch&scene=default&theme=light&nodemo=1');
  const themeRes = await evalJS(`(() => {
    const inp = document.getElementById('l-name');
    inp.focus();
    inp.value = 'my-custom-draft';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    window.__FLOW_SITE__.setTheme('dark');
    const stillFocused = document.activeElement === inp;
    const sameValue = inp.value === 'my-custom-draft';
    const isDark = document.documentElement.dataset.theme === 'dark';
    return { ok: stillFocused && sameValue && isDark, stillFocused, sameValue, isDark };
  })()`);
  assert('theme-switch-zero-rebuild-preserves-draft-focus', themeRes.ok, JSON.stringify(themeRes));

  // 5. Modal closing backdrop pointer-events:auto anti-click-through + mid-flight reduced motion immediate unmount
  await nav('flow/site.html?route=detail&scene=manual_diff&theme=light&motion=slow&nodemo=1');
  await sleep(120);
  const modalRes = await evalJS(`(async () => {
    const openBefore = window.__FLOW_SITE__.isModalOpen();
    window.__FLOW_SITE__.closeModal(false);
    const bd = document.querySelector('.modal-backdrop');
    const peClosing = bd ? getComputedStyle(bd).pointerEvents : 'none';
    const btnDisabled = bd ? bd.querySelector('button')?.disabled : false;
    window.__FLOW_SITE__.setMotionMode('off');
    await new Promise(r => setTimeout(r, 20));
    const closedAfterOff = !window.__FLOW_SITE__.isModalOpen() && !document.querySelector('.modal-backdrop');
    return { ok: openBefore && peClosing === 'auto' && btnDisabled && closedAfterOff, openBefore, peClosing, btnDisabled, closedAfterOff };
  })()`);
  assert('modal-closing-anti-penetration-and-midflight-off', modalRes.ok, JSON.stringify(modalRes));

  // 6. Model dir one-shot memory transfer (no path leaked to URL)
  await nav('flow/site.html?route=settings&scene=normal&theme=light&nodemo=1#/settings#models');
  const transferRes = await evalJS(`(async () => {
    const btn = [...document.querySelectorAll('#sec-models button')].find(b => b.textContent.includes('开启生产') && b.getClientRects().length);
    if (!btn) return { ok: false, why: 'no transfer btn' };
    btn.click();
    await new Promise(r => setTimeout(r, 60));
    const route = window.__FLOW_SITE__.state.route;
    const pathVal = document.getElementById('l-model')?.value || '';
    const urlClean = !location.href.includes('Qwen3-30B');
    return { ok: route === 'launch' && pathVal.includes('Qwen3-30B') && document.getElementById('l-model-pick').value === pathVal && urlClean, route, pathVal, urlClean };
  })()`);
  assert('model-dir-oneshot-memory-transfer', transferRes.ok, JSON.stringify(transferRes));

  // 7. Capture desktop 1440x900 light & dark shots across all 6 views & key states + overflow check
  await setVP(1440, 900, false);
  const desktopShots = [
    ['launch-default-light', 'flow/site.html?route=launch&scene=default&theme=light&nodemo=1'],
    ['launch-oom-light', 'flow/site.html?route=launch&scene=oom&theme=light&nodemo=1'],
    ['launch-default-dark', 'flow/site.html?route=launch&scene=default&theme=dark&nodemo=1'],
    ['detail-crash-light', 'flow/site.html?route=detail&scene=crash_oom&theme=light&nodemo=1'],
    ['detail-diff-dark', 'flow/site.html?route=detail&scene=manual_diff&theme=dark&nodemo=1'],
    ['takeover-rollback-light', 'flow/site.html?route=takeover&scene=rollback&theme=light&nodemo=1'],
    ['takeover-preview-dark', 'flow/site.html?route=takeover&scene=preview&theme=dark&nodemo=1'],
    ['frameworks-normal-light', 'flow/site.html?route=frameworks&scene=normal&theme=light&nodemo=1'],
    ['frameworks-uv-dark', 'flow/site.html?route=frameworks&scene=uv_missing&theme=dark&nodemo=1'],
    ['settings-normal-light', 'flow/site.html?route=settings&scene=normal&theme=light&nodemo=1'],
    ['settings-stale-dark', 'flow/site.html?route=settings&scene=stale&theme=dark&nodemo=1'],
    ['login-error-light', 'flow/site.html?route=login&scene=error&theme=light&nodemo=1'],
    ['login-error-dark', 'flow/site.html?route=login&scene=error&theme=dark&nodemo=1'],
  ];
  let desktopOverflows = [];
  for (const [name, url] of desktopShots) {
    await nav(url);
    const st = await evalJS(`(() => ({ ov: document.documentElement.scrollWidth - window.innerWidth, nan: /\\bNaN\\b/.test(document.body.innerText) }))()`);
    if (st.ov > 1 || st.nan) desktopOverflows.push({ name, ...st });
    await shot(name, false);
  }
  await nav('flow/site.html?route=launch&scene=default&theme=light&nodemo=1');
  await evalJS(`document.querySelector('.tier-list').scrollIntoView({ behavior: 'auto', block: 'start' });`);
  await sleep(80);
  await shot('launch-lower-split-light', false);
  assert('desktop-1440-all-views-clean', desktopOverflows.length === 0, JSON.stringify(desktopOverflows));

  // 8. 859 / 860 / 861 + 1024 + 390 + 320 multi-viewport check + mobile shots
  const vpIssues = [];
  for (const [w, h, mob] of [[1024, 768, false], [861, 768, false], [860, 768, false], [859, 768, false], [390, 844, true], [320, 640, true]]) {
    await setVP(w, h, mob);
    for (const r of ['launch', 'detail', 'takeover', 'frameworks', 'settings', 'login']) {
      await nav(`flow/site.html?route=${r}&scene=${r === 'takeover' ? 'rollback' : r === 'login' ? 'error' : SCENES_FIRST(r)}&theme=light&nodemo=1`);
      const ov = await evalJS(`document.documentElement.scrollWidth - window.innerWidth`);
      if (ov > 1) vpIssues.push({ w, r, ov });
    }
  }
  function SCENES_FIRST(r) {
    return { launch: 'default', detail: 'running', takeover: 'rollback', frameworks: 'normal', settings: 'normal', login: 'error' }[r];
  }
  assert('all-breakpoints-zero-page-overflow', vpIssues.length === 0, JSON.stringify(vpIssues));

  // 9. 390px specific visual checks & mobile screenshots (KTransformers intact + three tiers fully visible without sideways scroll + vertical stepper)
  await setVP(390, 844, true);
  await nav('flow/site.html?route=launch&scene=default&theme=light&nodemo=1');
  const mobLaunch = await evalJS(`(() => {
    const kt = [...document.querySelectorAll('.fw-card-name')].find(el => el.textContent === 'KTransformers');
    const ktIntact = kt && kt.scrollWidth <= kt.clientWidth + 1;
    const rows = [...document.querySelectorAll('.tier-row')], list = document.querySelector('.tier-list');
    const inside = rows.every(el => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth; });
    const whole = rows.every(el => [...el.querySelectorAll('*')].every(n => n.scrollWidth <= n.clientWidth + 1 || getComputedStyle(n).display === 'inline'));
    const minH = Math.min(...rows.map(el => el.offsetHeight));
    return { ok: ktIntact && rows.length === 3 && inside && whole && list.scrollWidth <= list.clientWidth + 1 && minH >= 44, ktIntact, inside, whole, minH };
  })()`);
  assert('mobile-390-launch-kt-and-three-tiers-visible', mobLaunch.ok, JSON.stringify(mobLaunch));
  await shot('mobile-390-launch-light', false);

  await nav('flow/site.html?route=takeover&scene=rollback&theme=light&nodemo=1');
  await shot('mobile-390-takeover-rollback', false);
  await nav('flow/site.html?route=settings&scene=normal&theme=light&nodemo=1');
  await shot('mobile-390-settings-light', false);
  await nav('flow/site.html?route=frameworks&scene=normal&theme=dark&nodemo=1');
  await shot('mobile-390-frameworks-dark', false);

  // 10. 首屏能看到主按钮；每个场景 320–1440px 都不横向溢出，同一时刻只有一个实心主按钮，按钮不裁字、不出屏
  await setVP(1440, 900, false);
  await nav('flow/site.html?route=launch&theme=light&nodemo=1');
  const fold = await evalJS(`(() => { const r = document.querySelector('#launch-rail .btn.primary').getBoundingClientRect(); return { ok: r.top > 0 && r.bottom < innerHeight, bottom: Math.round(r.bottom), page: document.documentElement.scrollHeight }; })()`);
  assert('1440x900-launch-primary-in-first-screen', fold.ok, JSON.stringify(fold));
  const scenes = {
    launch: ['default', 'oom', 'needs_review', 'resource_changed', 'pending_verify'],
    detail: ['entry_adopt', 'running', 'stopped', 'saved_pending', 'crash_oom', 'needs_review', 'manual_diff', 'resave', 'resave_running', 'resave_failed'],
    takeover: ['preview', 'switching', 'rollback', 'done_warn', 'rollback_failed'],
    frameworks: ['normal', 'empty', 'uv_missing', 'refresh_diff'],
    settings: ['normal', 'stale', 'autostart_target', 'normal#models', 'normal#charts', 'normal#entry', 'normal#remote'],
    login: ['default', 'error'],
  };
  const wide = [], solid = [], cut = [];
  let sceneCount = 0;
  for (const [route, list] of Object.entries(scenes)) for (const item of list) {
    const [scene, part] = item.split('#');
    await setVP(1440, 900, false);
    await nav(`flow/site.html?route=${route}&scene=${scene}&theme=light&motion=off&nodemo=1${part ? `&part=${part}#/settings#${part}` : ''}`);
    sceneCount++;
    for (const w of [1440, 1280, 1180, 1179, 1024, 860, 640, 390, 360, 320]) {
      await setVP(w, 900, w < 400);
      await sleep(25);
      const st = await evalJS(`(() => {
        const scope = document.querySelector('.modal-card') || document.querySelector('main:not([hidden]) .route-content') || document.body;
        const seen = el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden' && !el.closest('[inert]');
        const text = el => el.textContent.trim();
        return { ov: document.documentElement.scrollWidth - innerWidth,
          solid: [...scope.querySelectorAll('.btn.primary:not(:disabled), .pill-btn.solid, .danger-solid')].filter(seen).map(text),
          cut: [...scope.querySelectorAll('button, .btn')].filter(seen).filter(el => { const r = el.getBoundingClientRect(); return (text(el) && el.scrollWidth > el.clientWidth + 1) || (r.right > innerWidth + 1 && !el.closest('.settings-nav')); }).map(text) };
      })()`);
      const at = `${route}/${item}@${w}`;
      if (st.ov > 1) wide.push(`${at} +${st.ov}`);
      if (st.solid.length > 1) solid.push(`${at} ${st.solid.join('、')}`);
      if (st.cut.length) cut.push(`${at} ${st.cut.join('、')}`);
    }
  }
  assert('every-scene-320-to-1440-zero-overflow', sceneCount === 33 && !wide.length, JSON.stringify({ sceneCount, wide }));
  assert('every-scene-single-solid-primary', !solid.length, JSON.stringify(solid));
  assert('every-scene-buttons-not-clipped', !cut.length, JSON.stringify(cut));

  assert('zero-runtime-js-errors', pageErrors.length === 0, JSON.stringify(pageErrors));

  const failed = results.filter(r => !r.ok);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} passed, ${desktopShots.length + 5} screenshots saved to ${outDir}`);
  if (failed.length) process.exitCode = 1;
} finally {
  await test.close();
}

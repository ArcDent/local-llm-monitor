/* 重新保存配置：提示条里的按钮在各种状态下怎么显示、点了以后怎么走。 */
import { startTest, openPage, outputDir, sleep } from './browser.mjs';

const out = outputDir('resave');
let done = 0;
const failed = [], errors = [], checks = [];
const helpers = `
  window.$ = s => document.querySelector(s); window.shown = el => !!el && el.getClientRects().length > 0;
  window.wait = ms => new Promise(r => setTimeout(r, ms)); window.frame = () => new Promise(requestAnimationFrame);
  window.btn = label => [...document.querySelectorAll('.detail button')].find(b => shown(b) && b.textContent.trim() === label);
  window.solid = () => [...document.querySelectorAll('.detail .btn.primary')].filter(b => shown(b) && !b.disabled).map(b => b.textContent.trim());
  window.now = () => ({ solid: solid(), start: btn('启动')?.disabled, restart: btn('重启')?.disabled, blocked: [...document.querySelectorAll('.detail .banner')].some(b => shown(b) && b.textContent.includes('重新保存配置后才能启动')), focus: document.activeElement === document.body ? '' : document.activeElement.textContent.trim(), notice: document.body.innerText.match(/修订 #\\d+ 已保存，[^。]*。/)?.[0], wide: document.documentElement.scrollWidth - innerWidth });`;
const run = (...args) => checks.push(args);
// 后台标签页不出动画帧，所以每项各开一个浏览器。
async function verify(name, { scene = 'resave', width = 1440, motion = 'normal' }, script, check) {
  const test = await startTest();
  try {
    const page = await openPage(test.browser, test.baseUrl, out);
    await page.setVP(width, 900, width < 500);
    await page.nav(`flow/site.html?route=detail&scene=${scene}&theme=light&motion=${motion}&nodemo=1`);
    await sleep(300);
    await page.evalJS(helpers);
    const info = await page.evalJS(`(async () => { ${script} })()`).catch(error => ({ error: error.message }));
    errors.push(...page.pageErrors);
    if (!info.error && check(info)) { done++; console.log('PASS', name, JSON.stringify(info)); }
    else { failed.push(name); console.log('FAIL', name, JSON.stringify(info)); }
  } finally { await test.close(); }
}

run('stopped: saving hands the main button and focus to start', {}, `
  const before = now(), b = btn('重新保存配置'), w = b.offsetWidth; b.focus(); b.click(); b.click();
  const during = { text: b.textContent, same: Math.abs(b.offsetWidth - w) < 1, off: b.getAttribute('aria-disabled') };
  await wait(1300); const revs = document.querySelectorAll('.line-item').length;
  return { before, during, after: now(), revs, first: document.querySelector('.line-item').innerText.includes('重新保存配置') };`,
r => r.before.solid.join() === '重新保存配置' && r.before.start === true && r.before.blocked && r.during.text === '保存中' && r.during.same && r.during.off === 'true'
  && r.after.solid.join() === '启动' && r.after.start === false && !r.after.blocked && r.after.focus === '启动' && r.after.notice.endsWith('下次启动时生效。') && r.revs === 4 && r.first);
run('banner folds in one 260ms move', {}, `
  btn('重新保存配置').click(); await wait(500);
  const shell = [...document.querySelectorAll('.reveal-shell')].find(s => s.textContent.includes('重新保存配置后才能启动')), full = shell.getBoundingClientRect().height, below = $('.detail-flow');
  let from = 0, to = 0, last = full, back = 0, gap = 0; const off = below.getBoundingClientRect().top - shell.getBoundingClientRect().bottom;
  for (const end = performance.now() + 900; performance.now() < end; await frame()) { const h = shell.hidden ? 0 : shell.getBoundingClientRect().height;
    if (!from && h < full - .5) from = performance.now(); if (from && !to && h < .5) to = performance.now(); if (h > last + .5) back++; last = h;
    if (h) gap = Math.max(gap, Math.abs(below.getBoundingClientRect().top - shell.getBoundingClientRect().bottom - off)); }
  return { full, ms: Math.round(to - from), back, gap };`,
r => r.full > 60 && r.ms > 190 && r.ms < 330 && !r.back && r.gap < 1.5);
run('running: outline button, restart waits for it', { scene: 'resave_running' }, `
  const before = now(); btn('重新保存配置').click(); await wait(1300); return { before, after: now() };`,
r => !r.before.solid.length && r.before.restart === true && !r.after.blocked && r.after.restart === false && r.after.notice.endsWith('重启后生效。'));
run('failed: rollback stays the main button', { scene: 'resave_failed' }, `
  const before = now(), row = btn('重新保存配置').closest('.row').contains(btn('回退到修订 #17 并启动')); btn('重新保存配置').click(); await wait(1300); return { before, row, after: now(), log: !!$('.well.err') };`,
r => r.before.solid.join() === '回退到修订 #17 并启动' && r.row && r.before.blocked && !r.after.blocked && r.after.solid.join() === '回退到修订 #17 并启动' && r.log);
run('a failed save keeps the button and focus', { scene: 'resave_error' }, `
  const b = btn('重新保存配置'); b.focus(); b.click(); await wait(1100); const bad = now(), why = $('.banner.bad')?.innerText; b.click(); await wait(1400); return { bad, why, good: now(), gone: !$('.banner.bad') };`,
r => r.bad.blocked && r.bad.focus === '重新保存配置' && r.why.includes('没存成') && !r.good.blocked && r.gone && r.good.solid.join() === '启动');
run('unsaved edits replace the button, saving them clears the block', {}, `
  const input = $('#d-ctx'), type = v => { input.focus(); input.value = v; input.dispatchEvent(new Event('input', { bubbles: true })); };
  type('16384'); await wait(400); const edit = { ...now(), btn: !!btn('重新保存配置'), note: document.body.innerText.includes('保存下面的改动时会一起更新。') };
  type('32768'); await wait(400); const back = { ...now(), btn: !!btn('重新保存配置') };
  type('16384'); await wait(400); [...document.querySelectorAll('.save-bar button')].find(b => b.textContent === '只保存').click(); await wait(700); return { edit, back, saved: now() };`,
r => !r.edit.btn && r.edit.note && r.edit.solid.join() === '保存并启动' && r.back.btn && r.back.solid.join() === '重新保存配置' && !r.saved.blocked && r.saved.start === false);
for (const width of [390, 320]) run(`${width}px puts the button under the text`, { width }, `
  const b = btn('重新保存配置').getBoundingClientRect(), t = $('.banner-text').getBoundingClientRect(); return { below: b.top >= t.bottom, left: Math.abs(b.left - t.left), w: b.width, wide: now().wide };`,
r => r.below && r.left < 1 && r.w < 200 && r.wide <= 0);
run('reduced motion goes straight to the end', { motion: 'off' }, `
  btn('重新保存配置').click(); await wait(760); const shell = [...document.querySelectorAll('.reveal-shell')].find(s => s.textContent.includes('重新保存配置后才能启动')); return { hidden: shell.hidden, solid: now().solid };`,
r => r.hidden && r.solid.join() === '启动');

const queue = [...checks];
await Promise.all(Array.from({ length: 4 }, async () => { while (queue.length) await verify(...queue.shift()); }));
if (errors.length) console.log('page errors', errors);
console.log(`${done}/${checks.length}`);
process.exit(failed.length || errors.length ? 1 : 0);

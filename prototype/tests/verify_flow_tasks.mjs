/* 安装任务检查：下载进度、提示、取消、失败和重装，逐条对照下载进度的三份终稿。 */
import { startTest, openPage, outputDir, sleep } from './browser.mjs';

const out = outputDir('tasks');
let done = 0;
const failed = [], errors = [];
const helpers = `
  window.$ = s => document.querySelector(s); window.all = s => [...document.querySelectorAll(s)];
  window.wait = ms => new Promise(r => setTimeout(r, ms)); window.frame = () => new Promise(requestAnimationFrame);
  window.row = name => all('.task-band > .task-item').find(el => el.getAttribute('aria-label') === name);
  window.press = label => all('.task-demo button').find(b => b.textContent === label).click();
  window.until = async (read, ms = 24000) => { for (const end = Date.now() + ms; Date.now() < end; await frame()) { const v = read(); if (v) return v; } return null; };
  window.opacity = el => el ? +getComputedStyle(el).opacity : 0;`;
const checks = [];
const run = (...args) => checks.push(args);
// 后台标签页不出动画帧，所以每项各开一个浏览器。
async function verify(name, { scene = 'install_play', width = 1440, motion = 'normal' }, script, check) {
  const test = await startTest();
  try {
    const page = await openPage(test.browser, test.baseUrl, out);
    await page.setVP(width, 900, width < 500);
    await page.nav(`flow/site.html?route=frameworks&scene=${scene}&theme=light&motion=${motion}&nodemo=1`);
    await sleep(300);
    await page.evalJS(helpers);
    const info = await page.evalJS(`(async () => { ${script} })()`).catch(error => ({ error: error.message }));
    errors.push(...page.pageErrors);
    if (!info.error && check(info)) { done++; console.log('PASS', name, JSON.stringify(info)); }
    else { failed.push(name); console.log('FAIL', name, JSON.stringify(info)); }
  } finally { await test.close(); }
}
const KT = 'KTransformers 0.7.3';
  run('every state says what the spec says', { scene: 'install_states' }, `
    const read = n => { const el = row(n); return { line: el.querySelector('.task-line').textContent, src: el.querySelector('.task-src').hidden ? '' : el.querySelector('.task-src').textContent, h: el.getBoundingClientRect().height, stop: !el.querySelector('.btn').hidden }; };
    const fail = row('vLLM 0.34.1'), long = row('KTransformers 0.7.3.post1'), color = s => getComputedStyle(fail.querySelector(s)).color;
    return { wait: read('SGLang 0.5.9'), venv: read('vLLM 0.35.1'), resolve: read('vLLM 0.35.0'), down: read('vLLM 0.8.5'), hint: read('KTransformers 0.7.4'), install: read('vLLM 0.34.3'), done: read('SGLang 0.5.7'), llama: read('llama.cpp b13350'),
      hints: [...long.querySelectorAll('.task-hints span')].map(n => n.textContent), bold: [...long.querySelectorAll('.task-line b')].map(n => n.textContent),
      fail: [...fail.querySelectorAll('.task-line b, .task-tip, .task-why')].map(n => n.className), red: color('.task-line b') !== color('.task-why'), wide: document.documentElement.scrollWidth - innerWidth,
      past: $('.task-band .fold-summary').textContent, raw: /official|tuna/.test($('.task-band').textContent) };`,
  r => r.wait.line === '等待安装' && !r.wait.src && !r.venv.src && r.resolve.src === '官方源' && !r.install.src && r.done.src && !r.done.stop && r.llama.src === 'GitHub'
    && r.down.line === '下载中，已下完 57 个包，还有 9 个没下完，共约 3.5 GiB' && r.hints.join() === '上一个包在 4 分钟前下完,已用 110 分钟，满 120 分钟会停止' && r.bold.join() === '3,2.0 GiB'
    && [r.wait, r.venv, r.resolve, r.down, r.hint, r.install, r.done, r.llama].every(x => Math.abs(x.h - 57) < .6) && r.fail.join() === 'bad-fg,task-tip warn-fg,task-why' && r.red && r.wide <= 0 && r.past === '2 个' && !r.raw);
  run('phone wraps without overflow', { scene: 'install_states', width: 390 }, `
    const edge = innerWidth; const over = all('.task-item *').filter(n => n.getClientRects().length && n.getBoundingClientRect().right > edge - 10).map(n => n.className);
    const el = row('KTransformers 0.7.4'), note = el.querySelector('.task-note').getBoundingClientRect(), name = el.querySelector('.task-name').getBoundingClientRect();
    return { over, wide: document.documentElement.scrollWidth - edge, below: note.top >= name.bottom, full: Math.round(note.width), h: el.getBoundingClientRect().height, plain: row('vLLM 0.8.5').getBoundingClientRect().height };`,
  r => !r.over.length && r.wide <= 0 && r.below && r.full >= 340 && r.h < 112 && r.plain < 92);
  run('a whole install keeps the row still and ends in the list', {}, `
    press('安装 KTransformers 0.7.3'); await wait(400);
    const el = row('${KT}'), line = el.querySelector('.task-line'), heights = new Set(), seen = [];
    let moved = 0, faded = 0, last = '';
    await until(() => { heights.add(Math.round(el.getBoundingClientRect().height)); const s = line.textContent.split('，').slice(0, 2).join('，'); const num = last.startsWith('下载中') && s.startsWith('下载中') && s !== last;
      if (num && opacity(line) < 1) faded++; if (s !== last) { seen.push(s); last = s; } return s === '已装好并登记'; });
    const added = await until(() => all('.fw-group').find(g => g.getAttribute('aria-label') === 'KTransformers').querySelector('.line-name').textContent === '0.7.3', 2000);
    return { heights: [...heights], stages: seen.filter(s => !s.startsWith('下载中')), counts: seen.filter(s => s.startsWith('下载中')).length, faded, added, first: row('${KT}') === all('.task-band > .task-item')[0] };`,
  r => r.heights.length === 1 && r.stages.join() === '等待安装,正在创建虚拟环境,正在解析依赖,正在安装到虚拟环境,正在探测并登记框架版本,已装好并登记' && r.counts > 6 && r.faded === 0 && r.added && r.first);
  run('installing again folds the old failure, cancelling brings it back', { motion: 'slow' }, `
    const before = all('.task-band > .task-item').map(n => n.getAttribute('aria-label')), old = row('${KT}');
    press('安装 KTransformers 0.7.3');
    const ghost = all('[data-fading]').length, fresh = row('${KT}'); let clash = 0;
    for (let i = 0; i < 70; i++) { await frame(); const g = $('[data-fading]'); clash = Math.max(clash, Math.min(opacity(fresh), opacity(g))); }
    const folded = $('.task-band .fold-summary').textContent, inside = !!old.closest('.task-past');
    await until(() => fresh.querySelector('.task-line').textContent.startsWith('下载中'));
    const stop = fresh.querySelector('.btn'); stop.focus(); stop.click();
    const now = fresh.querySelector('.task-line'), text = now.textContent, solid = opacity(now), kept = document.activeElement === stop, off = stop.getAttribute('aria-disabled');
    await until(() => now.textContent === '已取消'); const direct = opacity(now), focus = document.activeElement === now;
    await wait(1000);
    return { ghost, clash, folded, inside, text, solid, kept, off, direct, focus, back: old.parentElement === $('.task-band'), fold: !!$('.task-band > .fold-item'), order: all('.task-band > .task-item').map(n => n.getAttribute('aria-label')), before, clean: !$('[data-fading]') };`,
  r => r.ghost === 1 && r.clash < .12 && r.folded === '1 个' && r.inside && r.text === '正在取消' && r.solid === 1 && r.kept && r.off === 'true' && r.direct === 1 && r.focus && r.back && !r.fold && r.order.join() === [KT, ...r.before].join() && r.clean);
  run('a failure is readable on its first frame', { motion: 'slow' }, `
    press('安装 KTransformers 0.7.3'); await wait(120); press('让它失败');
    const el = row('${KT}'), why = el.querySelector('.task-why'), box = $('.task-band'), next = el.nextElementSibling;
    const at = { op: opacity(el), line: opacity(el.querySelector('.task-line')), clip: getComputedStyle(box).overflow + getComputedStyle(el).overflow, y: next.getBoundingClientRect().top, ghosts: all('[data-fading]').length, moving: box.getAnimations({ subtree: true }).length };
    const inside = why.getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom, said = $('.task-band > [role=alert]').textContent;
    await wait(500); return { ...at, inside, said, shift: Math.abs(next.getBoundingClientRect().top - at.y), count: all('.task-band [role=alert]').length };`,
  r => r.op === 1 && r.line === 1 && r.clip === 'visiblevisible' && r.ghosts === 0 && r.moving === 0 && r.inside && r.shift < .5 && r.said === `${KT} 安装失败` && r.count === 1);
  run('starting from the panel closes it and opens the row together', { scene: 'normal', motion: 'slow' }, `
    Kit.motion.setMode('off'); $('.page-actions .btn').click(); Kit.motion.setMode('slow'); await wait(80);
    all('.acquire-box .btn.primary').find(b => b.getClientRects().length).click();
    const el = $('.task-item'), panel = $('.acquire-box').closest('.reveal-shell'); let early = 0, tall = 0;
    for (let i = 0; i < 90; i++) { await frame(); const h = panel.hidden ? 0 : panel.getBoundingClientRect().height; tall = Math.max(tall, h); if (h > tall * .25) early = Math.max(early, opacity(el)); }
    return { early, tall, name: el.getAttribute('aria-label'), end: opacity(el), closed: panel.hidden };`,
  r => r.early < .05 && r.tall > 200 && r.name === 'vLLM 0.35.0' && r.end === 1 && r.closed);
  run('the first task ever has room to open', { scene: 'empty', motion: 'slow' }, `
    const box = $('.task-band'), from = box.getBoundingClientRect().height; all('.acquire-box .btn.primary').find(b => b.getClientRects().length).click();
    await frame(); await frame(); const mid = box.getBoundingClientRect().height; await wait(1000); return { from, mid, end: box.getBoundingClientRect().height };`,
  r => r.from === 0 && r.mid < r.end * .6 && r.end > 56);
  run('motion off lands at once', { motion: 'off' }, `
    press('安装 KTransformers 0.7.3'); const el = row('${KT}');
    return { op: opacity(el), ghosts: all('[data-fading]').length, moving: $('.task-band').getAnimations({ subtree: true }).length, fold: $('.task-band .fold-summary').textContent };`,
  r => r.op === 1 && !r.ghosts && !r.moving && r.fold === '1 个');
// 完整安装那一项最久，先开始。
checks.sort((a, b) => b[0].includes('whole install') - a[0].includes('whole install'));
await Promise.all(Array.from({ length: 4 }, async () => { while (checks.length) await verify(...checks.shift()); }));
if (errors.length) { failed.push('page errors'); console.log('FAIL page errors', errors); }
console.log(`${done} checks passed.`);
if (failed.length) { console.error(`${failed.length} failed: ${failed.join(', ')}`); process.exit(1); }

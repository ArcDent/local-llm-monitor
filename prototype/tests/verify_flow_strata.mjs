/* Strata：选已准备好的模型、准备新模型、任务的各种状态，以及在线安装。 */
import { startTest, openPage, outputDir, sleep } from './browser.mjs';

const out = outputDir('strata');
let done = 0;
const failed = [], errors = [], checks = [];
const helpers = `
  window.$ = s => document.querySelector(s); window.$$ = s => [...document.querySelectorAll(s)]; window.shown = el => !!el && el.getClientRects().length > 0;
  window.wait = ms => new Promise(r => setTimeout(r, ms));
  window.btn = label => $$('.launch button, .frameworks button').find(b => shown(b) && b.textContent.trim().startsWith(label));
  window.solid = () => $$('.btn.primary').filter(b => shown(b) && !b.disabled).map(b => b.textContent.trim());
  window.pick = (sel, v) => { sel.value = v; sel.dispatchEvent(new Event('change', { bubbles: true })); };
  window.wide = () => document.documentElement.scrollWidth - innerWidth;
  window.cut = () => $$('.launch button, .frameworks button').filter(b => shown(b) && !b.matches('.spec-row, .tier-row, .fold-btn') && b.scrollWidth > b.clientWidth + 1).map(b => b.textContent.trim());`;
const run = (...args) => checks.push(args);
// 后台标签页不出动画帧，所以每项各开一个浏览器。
async function verify(name, { route = 'launch', scene = 'strata', width = 1440, motion = 'normal' }, script, check) {
  const test = await startTest();
  try {
    const page = await openPage(test.browser, test.baseUrl, out);
    await page.setVP(width, 900, width < 500);
    await page.nav(`flow/site.html?route=${route}&scene=${scene}&theme=light&motion=${motion}&nodemo=1`);
    await sleep(300);
    await page.evalJS(helpers);
    const info = await page.evalJS(`(async () => { ${script} })()`).catch(error => ({ error: error.message }));
    errors.push(...page.pageErrors);
    if (!info.error && check(info)) { done++; console.log('PASS', name, JSON.stringify(info)); }
    else { failed.push(name); console.log('FAIL', name, JSON.stringify(info)); }
  } finally { await test.close(); }
}

run('picking Strata swaps to a prepared model', { scene: 'default' }, `
  $$('.fw-card').find(b => b.innerText.startsWith('Strata')).click(); await wait(500);
  const sel = $('#l-model-pick'), label = sel.selectedOptions[0].textContent;
  btn('预览启动命令').click(); await wait(400);
  return { label, on: $('.fw-card[aria-pressed="true"]').innerText, prepare: !!btn('准备新模型'), cmd: $('.estimate-rail pre').textContent, flags: $$('.arg-row').map(r => r.dataset.flag), solid: solid(), companion: $$('.fold-btn').filter(shown).some(b => b.textContent.includes('配套权重')) };`,
r => r.label.startsWith('Qwen3.6-35B-A3B UD-Q4_K_XL') && r.on.startsWith('Strata') && r.prepare && r.cmd.includes('serve/server.py --engine strata') && !r.cmd.includes('/etc/llm') && r.flags.join() === '--max-context,--parallel' && r.solid.join() === '开启生产' && !r.companion);
run('choosing a prepared model from llama.cpp switches the framework', { scene: 'default' }, `
  const sel = $('#l-model-pick'), opt = [...sel.querySelectorAll('optgroup')].find(g => g.label.startsWith('Strata')).children[1]; pick(sel, opt.value); await wait(500);
  const on = $('.fw-card[aria-pressed="true"]').innerText; $$('.fw-card').find(b => b.innerText.startsWith('vLLM')).click(); await wait(500);
  return { on, back: $('.fw-card[aria-pressed="true"]').innerText, prepare: !!btn('准备新模型') };`,
r => r.on.startsWith('Strata') && r.back.startsWith('vLLM') && !r.prepare);
run('prepare panel: family, size and engine package', { scene: 'strata_prepare' }, `
  const start = { solid: solid(), specs: $$('.spec-row').length, picked: $('.spec-row[aria-checked="true"]').dataset.spec };
  pick($('#st-fam'), 'qwen4'); await wait(400);
  const qwen4 = { specs: $$('.spec-row').length, picked: $('.spec-row[aria-checked="true"]').dataset.spec, more: btn('显示全部')?.textContent, hint: $('.acquire-box .row .field-hint').textContent };
  btn('显示全部').click(); await wait(400); const all = $$('.spec-row').length;
  const row = $('.spec-row[aria-checked="true"]'); row.focus(); row.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  const next = { picked: $('.spec-row[aria-checked="true"]').dataset.spec, focus: document.activeElement.dataset.spec, one: $$('.spec-row[aria-checked="true"]').length, go: btn('开始准备').textContent };
  return { start, qwen4, all, next };`,
r => r.start.solid.join() === '开始准备，下载 21.3 GiB' && r.start.specs === 3 && r.qwen4.specs === 5 && r.qwen4.picked === 'Balanced' && r.qwen4.more === '显示全部 11 个规格' && r.qwen4.hint.includes('会先下载 Qwen4 引擎')
  && r.all === 11 && r.next.picked === 'Ultra' && r.next.focus === 'Ultra' && r.next.one === 1 && r.next.go.includes('47.2 GiB'));
run('prepare runs to the end and selects the new model', { scene: 'strata_prepare' }, `
  pick($('#st-fam'), 'inkling'); await wait(300); btn('开始准备').click(); await wait(700);
  const during = { open: shown($('.acquire-box')), solid: solid(), line: $('.task-line')?.textContent, tasks: $$('.task-item').length };
  for (let i = 0; i < 40 && !$('.task-line').textContent.includes('已准备好'); i++) await wait(300);
  return { during, line: $('.task-line').textContent, label: $('#l-model-pick').selectedOptions[0].textContent };`,
r => !r.during.open && r.during.tasks === 1 && r.during.solid.join() === '开启生产' && r.line === '已准备好' && r.label.startsWith('Inkling-2-Mini SQ-20'));
run('local weights: unsupported files have no button', { scene: 'strata_prepare' }, `
  btn('用本机已有的权重').click(); await wait(400);
  const rows = $$('.acquire-box .line-item').map(r => ({ text: r.innerText, use: !!r.querySelector('button') })), prim = solid();
  btn('用它准备').click(); await wait(500); return { rows, prim, source: $('.task-item').innerText };`,
r => r.rows.length === 3 && r.rows[0].use && r.rows[1].use && !r.rows[2].use && r.rows[2].text.includes('请用 llama.cpp') && r.prim.length === 0);
run('cancel keeps what is downloaded and can go on', { scene: 'strata_prepare' }, `
  btn('开始准备').click(); for (let i = 0; i < 20 && !$('.task-line')?.textContent.includes('正在下载权重'); i++) await wait(200);
  await wait(900); btn('取消').click(); await wait(1500); const stopped = $('.task-line').textContent; btn('继续').click();
  await wait(200); const queued = $('.task-line').textContent; for (let i = 0; i < 40 && !$('.task-line').textContent.includes('已准备好'); i++) await wait(300);
  return { stopped, queued, end: $('.task-line').textContent };`,
r => r.stopped === '已取消，下载过的部分还在' && r.queued === '等待前一个任务' && r.end === '已准备好');
run('every task state reads right', { scene: 'strata_jobs' }, `
  return { lines: $$('.prepare-tasks .task-band > .task-item').map(t => t.querySelector('.task-line').textContent), again: $$('.prepare-tasks .task-item button').filter(shown).map(b => b.textContent), past: $('.prepare-tasks .fold-summary')?.textContent };`,
r => r.lines.length === 4 && r.lines[0] === '9.0 / 35.2 GiB，正在下载权重' && r.lines[1] === '等待前一个任务' && r.lines[2] === '服务重启时中断了，下载过的部分还在' && r.lines[3].startsWith('准备失败') && r.again.join() === '取消,取消,继续,继续' && r.past === '1 个');
run('installing Strata does not ask for uv', { route: 'frameworks', scene: 'normal' }, `
  btn('获取新版本').click(); await wait(400); pick($('#fw-dl-sel'), 'strata'); await wait(400);
  const form = { index: shown($('#fw-dl-idx')), hint: $('.acquire-box .row .field-hint').textContent, go: btn('安装 0.2.42')?.disabled }; btn('安装 0.2.42').click(); await wait(1500);
  return { form, task: $('.task-item').innerText, group: $$('.fw-group').map(g => g.getAttribute('aria-label')) };`,
r => !r.form.index && r.form.hint.includes('不用装 uv') && r.form.go === false && r.task.startsWith('Strata 0.2.42') && r.group.includes('Strata'));
run('the version menu opens the prepare panel', { route: 'frameworks', scene: 'normal' }, `
  $('.fw-group[aria-label="Strata"] .icon-btn').click(); await wait(300); $$('[role="menuitem"]').find(b => b.textContent.startsWith('准备新模型')).click(); await wait(900);
  return { on: $('.fw-card[aria-pressed="true"]').innerText, open: shown($('.acquire-box')) };`,
r => r.on.startsWith('Strata') && r.open);
for (const scene of ['strata', 'strata_prepare', 'strata_jobs']) for (const width of [320, 390, 768, 1024, 1180, 1440]) run(`${scene} fits ${width}px`, { scene, width, motion: 'off' }, `
  const a = { wide: wide(), cut: cut(), solid: solid().length }; if (btn('用本机已有的权重')) { btn('用本机已有的权重').click(); await wait(200); a.local = wide(); } return a;`,
r => r.wide <= 0 && !r.cut.length && r.solid === 1 && !(r.local > 0));

const queue = [...checks];
await Promise.all(Array.from({ length: 4 }, async () => { while (queue.length) await verify(...queue.shift()); }));
if (errors.length) console.log('page errors', errors);
console.log(`${done}/${checks.length}`);
process.exit(failed.length || errors.length ? 1 : 0);

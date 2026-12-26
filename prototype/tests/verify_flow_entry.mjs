/* 统一端口：首次开启、日常清单、标识编辑、接过地址、怎么调用、看板链接，以及开启生产页和多值参数。 */
import { startTest, openPage, outputDir, sleep } from './browser.mjs';

const out = outputDir('entry');
let done = 0;
const failed = [], errors = [], checks = [];
const only = process.argv[2];
const helpers = `
  window.$ = s => document.querySelector(s); window.$$ = s => [...document.querySelectorAll(s)]; window.shown = el => !!el && el.getClientRects().length > 0 && !el.closest('[inert]');
  window.wait = ms => new Promise(r => setTimeout(r, ms)); window.frame = () => new Promise(requestAnimationFrame);
  window.scope = () => $('.modal-card') || document;
  window.btn = label => [...scope().querySelectorAll('button')].find(b => shown(b) && b.textContent.trim().startsWith(label));
  window.click = async (label, ms = 450) => { const b = btn(label); if (!b) throw new Error('没有按钮：' + label); b.focus(); b.click(); await wait(ms); };
  window.type = (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
  window.pick = (el, v) => { el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); };
  window.solid = () => [...scope().querySelectorAll('.btn.primary')].filter(b => shown(b) && !b.disabled).map(b => b.textContent.trim());
  window.notice = () => $('.banner[role="status"] .banner-body, .banner[role="alert"] .banner-body')?.textContent || '';
  window.flash = () => document.body.innerText;
  window.rows = () => $$('.entry-list .line-item').map(r => r.innerText.replace(/\\n+/g, ' | '));
  window.menu = async (id, label) => { $('[data-id="' + id + '"] .icon-btn').click(); await wait(250); $$('[role="menuitem"]').find(b => b.textContent.startsWith(label)).click(); await wait(400); };
  window.over = () => document.documentElement.scrollWidth - innerWidth;
  window.cut = () => [...scope().querySelectorAll('button')].filter(shown).filter(b => { const r = b.getBoundingClientRect(); return !b.closest('.settings-nav, .demo-bar') && ((b.textContent.trim() && b.scrollWidth > b.clientWidth + 1) || r.right > innerWidth + 1); }).map(b => b.textContent.trim());`;
const run = (...args) => checks.push(args);
// 后台标签页不出动画帧，所以每项各开一个浏览器。
async function verify(name, { route = 'settings', scene = 'entry_list', width = 1280, motion = 'normal', page: file }, script, check) {
  const test = await startTest();
  try {
    const page = await openPage(test.browser, test.baseUrl, out);
    await page.setVP(width, 900, width < 500);
    await page.nav(file ? `flow/${file}` : `flow/site.html?route=${route}&scene=${scene}&theme=light&motion=${motion}&nodemo=1`);
    await sleep(350);
    await page.evalJS(helpers);
    const info = await page.evalJS(`(async () => { ${script} })()`).catch(error => ({ error: error.message }));
    errors.push(...page.pageErrors.map(e => `${name}: ${e}`));
    if (!info.error && check(info)) { done++; console.log('PASS', name, JSON.stringify(info)); }
    else { failed.push(name); console.log('FAIL', name, JSON.stringify(info)); }
  } finally { await test.close(); }
}

// ---- 首次开启 ----
run('first run: picks running instances and opens', { scene: 'entry_first' }, `
  const picks = $$('.entry-pick').map(r => r.innerText.replace(/\\n+/g, ' | ')), kept = $$('.entry-pick:has(.badge) input.mono').map(i => i.value), start = solid();
  $$('input[name="e-place"]')[1].click(); await wait(400); const hosts = $$('#e-host option').map(o => o.value);
  await click('开启并挂上', 1200);
  return { picks, kept, start, hosts, head: $('.entry-head').innerText, rows: rows(), focus: document.activeElement.textContent, bar: solid() };`,
r => r.kept.join() === 'vision-7b,vl,look/7b' && r.start.join() === '开启并挂上 3 个实例' && r.hosts.join() === '100.64.0.10:8000,192.168.1.20:8000' && r.head.includes('监听中') && r.head.includes('100.64.0.10:8000') && r.rows.length === 5 && r.focus === '监听中' && !r.bar.length);
run('first run: a failed second row keeps the form', { scene: 'entry_fail' }, `
  await click('开启并挂上', 1000);
  const a = { form: !!$('.entry-choices'), why: $$('.entry-pick .bad-fg').filter(shown).map(e => e.textContent), focus: document.activeElement.value };
  type(document.activeElement, 'coder'); await click('开启并挂上', 1200); return { ...a, rows: rows().length, head: $('.entry-head').innerText };`,
r => r.form && r.why.length === 1 && r.why[0].includes('统一端口还没开启') && r.focus === 'coder-32b' && r.rows === 3 && r.head.includes('监听中'));
run('first run: no candidate address, no instances', { scene: 'entry_nohost' }, `
  $$('input[name="e-place"]')[1].click(); await wait(400); return { tag: $('#e-host').tagName, value: $('#e-host').value };`, r => r.tag === 'INPUT' && r.value === '');
run('first run: opens with nothing attached', { scene: 'entry_empty' }, `
  const text = $('main').innerText.includes('还没有生产实例，可以先开启'), start = solid(); await click('先开启', 1200);
  return { text, start, empty: $('main').innerText.includes('还没有模型标识') };`, r => r.text && r.start.join() === '先开启，稍后再添加标识' && r.empty);

// ---- 日常清单 ----
run('daily list: states, long name, search', {}, `
  const all = rows(), long = all.find(r => r.includes('unsloth')), t = $('#e-find');
  type(t, 'QWEN'); await frame(); const hit = rows().length, focus = document.activeElement === t; type(t, 'nothing'); await frame();
  return { n: all.length, long: long.length > 100, states: ['可调用', '加载中', '已停止', '核对不上'].map(w => all.filter(r => r.includes(w)).length), hit, miss: $('main').innerText.includes('没有「nothing」'), title: $('.entry-tools h2').textContent };`,
r => r.n === 20 && r.long && r.states.every(n => n > 0) && r.hit === 3 && r.miss && r.title === '模型标识 20 个');
run('daily list: move, rename, remove, add', {}, `
  await menu('chat', '换给别的实例'); const says = $('.entry-inline .field-hint').textContent; await click('确认换给它', 700);
  const moved = rows().find(r => r.startsWith('chat '));
  await menu('chat', '改名'); type($('#rn-chat'), 'CHATBOT'); await click('确认改名', 200); const clash = $('.entry-inline .bad-fg:not([hidden])').textContent;
  type($('#rn-chat'), 'chat-v2'); await click('确认改名', 700); const renamed = rows().some(r => r.startsWith('chat-v2'));
  await menu('chat-v2', '去掉'); await click('确认去掉', 800); const gone = !rows().some(r => r.startsWith('chat-v2')), focus = document.activeElement.textContent;
  await click('添加标识'); type($('#e-add-id'), 'Chatbot'); $('.entry-add').requestSubmit(); await wait(200); const taken = $('.entry-add .bad-fg').textContent;
  type($('#e-add-id'), 'fresh'); $('.entry-add').requestSubmit(); await wait(700);
  return { says, moved, clash, renamed, gone, focus, taken, added: rows().some(r => r.startsWith('fresh')), n: rows().length };`,
r => r.says.includes('下一个用 chat 的请求') && !r.moved.includes('chatbot') && r.clash === '已经归 chatbot' && r.renamed && r.gone && r.focus === '添加标识' && r.taken === '已经归 chatbot' && r.added && r.n === 20);
run('daily list: every service state', { page: 'site.html?route=settings&scene=entry_list&theme=light' }, `
  const seen = {}; for (const c of $$('.entry-demo .demo-chip')) { c.click(); await frame(); seen[c.textContent] = [$('.entry-head').innerText, $$('.entry-head + div .banner, .banner').filter(shown).map(b => b.innerText).join(' ')].join(' ').replace(/\\s+/g, ' '); }
  $$('.entry-demo .demo-chip').at(-1).click(); $$('.banner button').find(b => b.textContent === '添加标识').click(); await wait(400); return { seen, id: $('#e-add-id').value };`,
r => r.seen['等待地址'].includes('等待地址，正在重试') && r.seen['出错'].includes('证书读不出来') && r.seen['已停止'].startsWith('已停止') && r.seen['读取失败'].includes('重试') && r.seen['设置没生效'].includes('仍在用旧设置') && r.seen['版本不同'].includes('重启统一端口') && r.seen['没添加的标识'].includes('Chat-v2') && r.id === 'Chat-v2');
run('settings: save bar, conflict and closing', {}, `
  type($('#e-listen'), '100.64.0.10:8200'); await wait(400); const clash = $('.entry-settings .row.field-hint').innerText; await click('应用设置', 300); const refused = flash().includes('直连地址冲突');
  type($('#e-listen'), '100.64.0.10:9100'); await wait(300); await click('应用设置', 700); const head = $('.entry-head').innerText;
  $('.entry-settings input[type=checkbox]').click(); await wait(400); await click('应用设置', 400); const ask = $('.modal-card').innerText; await click('确认关闭', 700);
  return { clash, refused, head, ask, off: $('.entry-head').innerText, states: rows().every(r => !r.includes('可调用')) };`,
r => r.clash.includes('8200 正由 chatbot 使用') && r.refused && r.head.includes(':9100') && r.ask.includes('会中断正在处理的 2 个请求') && r.off.startsWith('已停止') && r.states);

// ---- 怎么调用 ----
run('how to call: one id at a time, never the key', {}, `
  await menu('coder-32b', '怎么调用'); const a = $('.modal-card').innerText, first = $('#call-id').value; pick($('#call-id'), 'chatbot'); const b = $('.modal-card').innerText;
  return { first, a: a.includes('"model": "coder-32b"'), b: b.includes('"model": "chatbot"') && !b.includes('"model": "coder-32b"'), url: b.includes('http://100.64.0.10:8000/v1'), key: b.includes('forward.key') && b.includes('<密钥>') };`,
r => r.first === 'coder-32b' && r.a && r.b && r.url && r.key);

// ---- 详情页 ----
run('detail: ids, expand and edit', { route: 'detail', scene: 'entry_ids' }, `
  const two = $$('.model-id').length; await click('还有 3 个', 600); const five = $$('.model-id').length; await click('编辑', 600);
  const boxes = $$('.model-host input').length, tag = $('.model-tag').textContent, idle = btn('保存').disabled; await click('去掉', 600); const warn = $('.model-host .warn-fg').textContent;
  type($$('.model-host input').at(-1), 'coder-32b'); await frame(); const swap = !!btn('换过来'), own = $$('.model-host .bad-fg').filter(shown).map(e => e.textContent).join(); await click('换过来'); const ask = $('.modal-card').innerText; await click('确认换过来', 800);
  return { two, five, boxes, tag, idle, warn, swap, own, ask, now: $$('.model-line .model-id').map(e => e.textContent), focus: document.activeElement.textContent, clean: !$('.swap-ghost') };`,
r => r.two === 2 && r.five === 5 && r.boxes === 5 && r.tag === '模型标识' && r.idle && r.warn.includes('chat 将不能再用') && r.swap && r.own === '现在归 coder-32b' && r.ask.includes('把 coder-32b 换给 chatbot') && r.now.includes('coder-32b') && !r.now.includes('chat') && r.focus === '编辑' && r.clean);
run('detail: no id yet, add one, Esc leaves', { route: 'detail', scene: 'entry_none' }, `
  const line = $('.model-line').innerText; await click('添加', 500); const v = $('.model-host input').placeholder; $('.model-host input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await wait(500); const back = !$('.model-host input');
  await click('添加', 500); type($('.model-host input'), 'chatbot'); await click('保存', 700); return { line, v, back, now: $('.model-line .model-id').textContent };`,
r => r.line.includes('没有挂到统一端口') && r.v === 'chatbot' && r.back && r.now === 'chatbot');
const adoptOpen = `btn('更多').click(); await wait(300); $$('[role="menuitem"]').find(b => b.textContent.startsWith('让统一端口接过')).click(); await wait(400);`;
run('adopt: runs through and the address moves', { route: 'detail', scene: 'entry_adopt' }, `
  ${adoptOpen} const ask = $('.modal-card').innerText, prim = solid(); btn('重启并接过地址').click(); await wait(420);
  const focus = document.activeElement.textContent, open = !$('.modal-card'), seen = [];
  for (let i = 0; i < 80 && !$('.adopt-card .banner.good'); i++) { const t = $('.adopt-card .badge').textContent; if (seen.at(-1) !== t) seen.push(t); await wait(100); }
  const end = $('.adopt-card').innerText, steps = shown($('.adopt-card .stepper')), addr = $$('.copy-line').map(b => b.textContent).join(' '); await click('知道了', 600);
  return { ask: ask.includes('没有成功会自动退回') && ask.includes('这把密钥能调用统一端口上的全部模型'), prim, focus, open, seen, end, steps, addr, gone: !shown($('.adopt-card')), after: document.activeElement.textContent };`,
r => r.ask && r.prim.join() === '重启并接过地址' && r.focus.includes('8200 交给统一端口') && r.open && r.seen.length === 4 && r.end.includes('请让机器人发一条消息') && !r.steps && r.addr.includes('127.0.0.1:18004') && r.gone && r.after.includes('chatbot'));
run('adopt: failure shows the step, then the old address', { route: 'detail', scene: 'entry_adopt_back' }, `
  ${adoptOpen} btn('重启并接过地址').click(); for (let i = 0; i < 80 && !$('.adopt-card .rollback-strip'); i++) await wait(60);
  const back = $('.adopt-card').innerText, bad = $$('.adopt-card .step-node').findIndex(n => n.matches('.failed')), left = $$('.adopt-card .is-arriving').length + $$('.adopt-card .step-line-fill').filter(f => f.style.transform).length;
  for (let i = 0; i < 80 && !$('.adopt-card .banner.warn'); i++) await wait(100); return { back, bad, left, end: $('.adopt-card').innerText, addr: $$('.copy-line').map(b => b.textContent).join(' ') };`,
r => r.back.includes('正在退回') && r.back.includes('503') && r.bad === 1 && r.left === 0 && r.end.includes('没有成功，已恢复原地址') && r.addr.includes('100.64.0.10:8200'));
run('adopt: failed rollback says so', { route: 'detail', scene: 'entry_adopt_broken' }, `
  ${adoptOpen} btn('重启并接过地址').click(); for (let i = 0; i < 90 && !$('.adopt-card .banner.bad'); i++) await wait(100); return { end: $('.adopt-card').innerText };`, r => r.end.includes('恢复失败，请核对实例和统一端口的地址'));
run('adopt: refused keeps the dialog, no key is warned', { route: 'detail', scene: 'entry_adopt_refused' }, `
  ${adoptOpen} await click('重启并接过地址', 300); const why = $('.modal-card').innerText; type($('.modal-card input'), 'Coder-32b'); await click('重启并接过地址', 300);
  return { why: why.includes('没有开始'), taken: $('.modal-card .value-row .bad-fg').textContent, open: !!$('.modal-card') };`, r => r.why && r.open && r.taken === '现在归 coder-32b');
run('adopt: an instance without a key', { route: 'detail', scene: 'entry_adopt_nokey' }, `${adoptOpen} return { text: $('.modal-card').innerText };`, r => r.text.includes('现在不用密钥') && !r.text.includes('沿用'));
run('port taken: one click moves and starts', { route: 'detail', scene: 'entry_port' }, `
  const before = $('main').innerText.includes('直连端口被占用'), prim = solid(); await click('换个端口并启动', 200); const locked = btn('正在换端口')?.disabled, same = !$('main').innerText.includes('127.0.0.1:18007'); await wait(1500);
  return { before, prim, locked, same, addr: $('main').innerText.includes('127.0.0.1:18007') };`, r => r.before && r.prim.join() === '换个端口并启动' && r.locked && r.same && r.addr);
run('Strata arguments that did not apply', { route: 'detail', scene: 'strata_args' }, `return { text: $('main').innerText };`, r => r.text.includes('--spec-min-p') && r.text.includes('--vram-reserve-mib'));

// ---- 开启生产 ----
run('launch: id follows the name until edited', { route: 'launch', scene: 'default' }, `
  type($('#l-name'), 'my-model'); const a = $('#l-model-id').value; type($('#l-model-id'), 'mine'); type($('#l-name'), 'other'); const b = $('#l-model-id').value; type($('#l-model-id'), ''); type($('#l-name'), 'third');
  const fold = $$('.fold-btn').find(b => b.textContent.startsWith('直连地址')); const sum = fold.textContent; fold.click(); await wait(400); const hidden = !shown($('#l-port')); $('#l-auto-port').click(); await wait(400);
  return { a, b, c: $('#l-model-id').value, sum, hidden, own: shown($('#l-port')) };`, r => r.a === 'my-model' && r.b === 'mine' && r.c === '' && r.sum.includes('自动选一个端口') && r.hidden && r.own);
run('launch: a taken id can be left empty', { route: 'launch', scene: 'entry_taken' }, `
  const why = $('#l-model-id').closest('.field').innerText; await click('开启生产', 200); const stay = !!$('#l-model-id'); await click('留空', 200); return { why, stay, v: $('#l-model-id').value, hint: $('#l-model-id').closest('.field').innerText };`,
r => r.why.includes('现在归 chatbot') && r.stay && r.v === '' && r.hint.includes('只能用直连地址'));
run('launch: several values for one flag', { route: 'launch', scene: 'args_multi' }, `
  const row = $('[data-flag="--numa-bind-nodes"]'), vals = () => [...row.querySelectorAll('input')].map(i => i.value).join(' '); const a = vals(); [...row.querySelectorAll('button')].find(b => b.textContent === '添加值').click(); await wait(400);
  type(document.activeElement, '2'); const b = vals(); const drop = [...row.querySelectorAll('button')].filter(b => b.textContent === '删值'); drop[0].click(); await wait(400); drop[1].click(); await wait(400);
  return { a, b, c: vals(), last: [...row.querySelectorAll('button')].find(b => b.textContent === '删值').disabled, focus: row.contains(document.activeElement), k: $('[data-flag="--max-num-batched-tokens"] input').value };`,
r => r.a === '0 1' && r.b === '0 1 2' && r.c === '2' && r.last && r.focus && r.k === '32k');
run('Strata sizes that cannot be fetched online', { route: 'launch', scene: 'strata_offline' }, `
  const off = $$('.spec-row').map(r => [r.disabled, r.innerText.includes('不能在线准备')]), go = btn('开始准备'); const a = { off, go: go.disabled, checked: $$('.spec-row[aria-checked="true"]').length };
  pick($('#st-fam'), 'qwen36'); await wait(400); return { ...a, back: btn('开始准备').disabled, picked: $$('.spec-row[aria-checked="true"]').length };`,
r => r.off.length === 3 && r.off.every(x => x[0] && x[1]) && r.go && r.checked === 0 && !r.back && r.picked === 1);

// ---- 看板 ----
run('board: the link opens the section', { page: 'index.html?theme=light' }, `
  const a = $('.entry-caption a'), text = a.textContent, h = $('.entry-caption').getBoundingClientRect().height; $$('.demo button').find(b => b.textContent === '没开').click(); await wait(500); const off = $('.entry-caption').hidden;
  $$('.demo button').find(b => b.textContent === '出错').click(); await wait(500); return { text, h, off, now: $('.entry-caption a').textContent, href: $('.entry-caption a').getAttribute('href') };`,
r => r.text === '统一端口 · 3 个标识可调用' && r.h === 24 && r.off && r.now.includes('出错') && r.href.includes('entry=error') && r.href.endsWith('#/settings#entry'));

// ---- 动效 ----
run('motion: edit swap never overlaps text and reverses smoothly', { route: 'detail', scene: 'entry_ids', motion: 'slow' }, `
  const host = $('.model-host'), see = () => ({ h: host.getBoundingClientRect().height, g: $('.swap-ghost') ? +getComputedStyle($('.swap-ghost')).opacity : 0, n: +getComputedStyle(host.firstElementChild).opacity });
  btn('编辑').click(); let both = 0; for (let i = 0; i < 14; i++) { await frame(); const v = see(); if ($('.swap-ghost') && v.g > .02 && v.n > .02) both++; }
  const mid = see(); $$('.model-host button').find(b => b.textContent === '取消').click(); const first = see(); let last = first.n; await wait(1200); return { both, jump: Math.abs(first.h - mid.h), dim: Math.abs(first.n - mid.g), clean: !$('.swap-ghost') && !host.style.height };`,
r => r.both === 0 && r.jump <= 1 && r.dim < .1 && r.clean);
run('motion: reduced motion mid-way leaves nothing behind', { route: 'detail', scene: 'entry_adopt', motion: 'slow' }, `
  ${adoptOpen} btn('重启并接过地址').click(); await frame(); await frame(); Kit.motion.setMode('off'); await frame(); await frame();
  return { modal: !!$('.modal-backdrop'), h: $('.adopt-card').closest('.reveal-shell').style.height, focus: document.activeElement.textContent };`, r => !r.modal && !r.h && r.focus.includes('交给统一端口'));

for (const [route, scenes] of Object.entries({ settings: ['entry_first', 'entry_list', 'entry_empty'], detail: ['entry_ids', 'entry_none', 'entry_port', 'strata_args'], launch: ['entry_taken', 'args_multi', 'strata_offline'] })) for (const scene of scenes) for (const width of [320, 390, 768, 1024, 1440])
  run(`${scene} fits ${width}px`, { route, scene, width, motion: 'off' }, `return { over: over(), cut: cut(), solid: solid().length };`, r => r.over <= 0 && !r.cut.length && r.solid <= 1);
for (const width of [320, 390, 1024]) run(`adopt dialog fits ${width}px`, { route: 'detail', scene: 'entry_adopt_nokey', width, motion: 'off' }, `
  ${adoptOpen} const c = $('.modal-card').getBoundingClientRect(), a = $('.modal-actions').getBoundingClientRect(); return { over: over(), cut: cut(), inside: c.top >= 0 && c.bottom <= innerHeight && a.bottom <= c.bottom };`, r => r.over <= 0 && !r.cut.length && r.inside);

const queue = checks.filter(c => !only || c[0].includes(only)), total = queue.length;
await Promise.all(Array.from({ length: 4 }, async () => { while (queue.length) await verify(...queue.shift()); }));
if (errors.length) console.log('page errors', errors);
console.log(`${done}/${total}`);
process.exit(failed.length || errors.length ? 1 : 0);

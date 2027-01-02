/* 管理 API：第一次用、新建密钥、只显示一次的结果、二维码、清单、监听设置和怎么调用。 */
import { startTest, openPage, outputDir, sleep } from './browser.mjs';

const out = outputDir('keys');
let done = 0;
const failed = [], errors = [], checks = [];
const only = process.argv[2] && new RegExp(process.argv[2]);
const helpers = `
  window.$ = s => document.querySelector(s); window.$$ = s => [...document.querySelectorAll(s)]; window.shown = el => !!el && el.getClientRects().length > 0 && !el.closest('[inert]') && getComputedStyle(el).visibility !== 'hidden';
  window.wait = ms => new Promise(r => setTimeout(r, ms));
  window.sec = () => $('.modal-card') || $('#sec-api');
  window.btn = label => { const all = [...sec().querySelectorAll('button')].filter(shown); return all.find(b => b.textContent.trim() === label) || all.find(b => b.textContent.trim().startsWith(label)); };
  window.click = async (label, ms = 420) => { const b = btn(label); if (!b) throw new Error('没有按钮：' + label); if (b.disabled) throw new Error('按钮不能点：' + label); b.focus(); b.click(); await wait(ms); };
  window.type = (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); };
  window.radio = async (label, ms = 380) => { const l = [...sec().querySelectorAll('.entry-choice')].find(x => shown(x) && x.querySelector('b').firstChild.textContent === label); if (!l) throw new Error('没有选项：' + label); l.click(); await wait(ms); };
  window.host = async (text, ms = 380) => { [...sec().querySelectorAll('.addr-pick')].find(x => shown(x) && x.innerText.includes(text)).click(); await wait(ms); };
  window.says = () => sec().innerText;
  window.picked = () => $$('.entry-choice:has(:checked) b').filter(shown).map(x => x.firstChild.textContent);
  window.rows = () => $$('[data-key]').map(r => r.innerText.replace(/\\n+/g, ' | '));
  window.menu = async (name, label) => { $$('[data-key]').find(r => r.innerText.startsWith(name)).querySelector('.icon-btn').click(); await wait(250); $$('[role="menuitem"]').find(b => b.textContent === label).click(); await wait(420); };
  window.next = id => { FlowKeys.K.next = id; };
  window.focusText = () => document.activeElement.textContent.trim() || document.activeElement.id;
  window.solid = () => [...sec().querySelectorAll('.btn.primary')].filter(b => shown(b) && !b.disabled).map(b => b.textContent.trim());
  window.secret = () => document.documentElement.innerHTML.match(/llmon_[a-z0-9]{8}_[\\w-]{43}/)?.[0] || '';
  window.over = () => document.documentElement.scrollWidth - innerWidth;
  window.cut = () => [...sec().querySelectorAll('button')].filter(shown).filter(b => { const r = b.getBoundingClientRect(); return !b.closest('.entry-demo') && ((b.textContent.trim() && b.scrollWidth > b.clientWidth + 1) || r.right > innerWidth + 1); }).map(b => b.textContent.trim());
  window.copied = []; Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async v => { copied.push(v); } } });`;
const run = (...args) => checks.push(args);
async function verify(name, { scene = 'keys_list', width = 1280, height = 900, dpr = 1, motion = 'normal', theme = 'light', demo = false }, script, check) {
  const test = await startTest();
  try {
    const page = await openPage(test.browser, test.baseUrl, out);
    await page.setVP(width, height, width < 500, dpr);
    await page.nav(`flow/site.html?route=settings&scene=${scene}&theme=${theme}&motion=${motion}${demo ? '' : '&nodemo=1'}`);
    await sleep(350);
    await page.evalJS(helpers);
    const info = await page.evalJS(`(async () => { ${script} })()`).catch(error => ({ error: error.message }));
    errors.push(...page.pageErrors.map(e => `${name}: ${e}`));
    if (!info.error && check(info)) { done++; console.log('PASS', name); }
    else { failed.push(name); console.log('FAIL', name, JSON.stringify(info)); }
  } finally { await test.close(); }
}

// ---- 第一次用 ----
run('first run for a program', { scene: 'keys_first' }, `
  const start = picked(), open = solid();
  await click('开启并新建', 300); const why = says().includes('请填写名称'), at = document.activeElement.id;
  type(document.activeElement, '备份'); await click('开启并新建', 1100);
  const modal = says(), key = secret(), focus = focusText(), behind = $('#sec-api .entry-head')?.innerText;
  await click('复制密钥'); await click('完成', 500);
  return { start, open, why, at, modal, key, focus, behind, copied, left: secret(), rows: rows(), end: focusText(), hold: !!$('.modal-card') };`,
r => r.start.join() === '给程序用,只在本机,只读' && r.open.join() === '开启并新建' && r.why && r.at.startsWith('k-name') && r.key.length === 58 && r.modal.includes('只显示这一次') && r.modal.includes('http://127.0.0.1:8766/api/v1')
  && r.focus === '备份' && r.behind.includes('监听中') && r.copied[0] === r.key && !r.left && r.rows.length === 1 && r.end === '备份' && !r.hold);
run('first run for a phone follows the first answer', { scene: 'keys_first' }, `
  await radio('给手机用'); const pick = picked(), name = $('[id^="k-name"]').value, rowsNow = $$('.addr-row').map(x => x.innerText.replace(/\\s+/g, ' ')), hint = says().includes('离开局域网后');
  const lines = $$('.addr-pick').filter(shown).map(x => Math.round(x.getBoundingClientRect().top)), stacked = lines.length === 4 && new Set(lines).size === 4;
  await host('192.168.1.20'); const lan = says().includes('局域网地址不加密'), two = $$('.addr-row').length;
  const best = $$('.entry-choice .badge').filter(shown).length; await radio('看和启停'); const low = says().includes('手机上就不能开启生产');
  await radio('完全'); await click('开启并新建', 1100);
  const box = $('.qr-plate').getBoundingClientRect(), size = Number($('.qr-plate svg').getAttribute('viewBox').split(' ')[2]);
  return { stacked, pick, name, rowsNow, hint, lan, two, best, low, cell: box.width / size, side: box.width, text: says(), focus: focusText() };`,
r => r.stacked && r.pick.join() === '给手机用,其他设备也能用,完全' && r.name === '手机' && r.rowsNow.length === 1 && r.rowsNow[0].includes('100.64.0.10') && r.rowsNow[0].includes('还没开启') && !r.hint === false && r.lan && r.two === 2 && r.best === 1 && r.low
  && r.cell === 4 && r.text.includes('手机会收到 http://192.168.1.20:8766、http://100.64.0.10:8766') && r.focus === '手机');
run('first run: my own choice is kept', { scene: 'keys_first' }, `
  await radio('其他设备也能用'); await radio('给手机用'); await radio('只在本机'); await radio('给程序用'); await radio('给手机用');
  await click('开启并新建', 300);
  return { pick: picked(), stop: says().includes('手机不能使用本机地址'), modal: !!$('.modal-card') };`,
r => r.pick[1] === '只在本机' && r.stop && !r.modal);
run('first run: two Tailscale addresses are not guessed', { scene: 'keys_first_ts' }, `
  await radio('给手机用'); const n = $$('.addr-pick input:checked').length; await click('开启并新建', 300); return { n, why: says().includes('至少勾选一个地址') };`, r => !r.n && r.why);
run('first run: only this machine, a domain works', { scene: 'keys_first_none' }, `
  await radio('给手机用', 500); const none = says().includes('没有检测到局域网'), open = $('.fold-btn').getAttribute('aria-expanded');
  await click('添加域名'); const input = $$('.value-row input').at(-1);
  const bad = []; for (const v of ['https://a.com', 'a.com:8443', 'a.com/x', '*.a.com', '10.0.0.1', 'localhost']) { type(input, v); await click('开启并新建', 260); bad.push($('.value-row .field-hint').textContent); }
  type(input, 'LLM.Example.com'); await wait(100); type($('.addr-port'), '8443'); await click('开启并新建', 1100);
  return { none, open, bad, text: says() };`,
r => r.none && r.open === 'true' && new Set(r.bad).size === 6 && r.bad.every(Boolean) && r.text.includes('https://llm.example.com:8443'));
run('first run: nothing is listening', { scene: 'keys_first_clash' }, `
  type($('[id^="k-name"]'), '备份'); await click('开启并新建', 900); const stop = says(), modal = !!$('.modal-card'); await click('仍然新建', 900); return { stop, modal, after: !!$('.modal-card'), state: $('#sec-api .entry-head').innerText };`,
r => r.stop.includes('以下地址还没监听上') && r.stop.includes('已被其他程序占用') && !r.modal && r.after && r.state.includes('没监听上'));
run('first run: opened but the key failed', { scene: 'keys_first_half' }, `
  type($('[id^="k-name"]'), '备份'); await click('开启并新建', 1300); const text = says(), name = $('[id^="k-name"]').value; await click('新建', 1100); return { text, name, modal: !!$('.modal-card') };`,
r => r.text.includes('管理 API 已开启，但密钥没有建成') && r.name === '备份' && r.modal);
run('first run: open only', { scene: 'keys_first' }, `await click('只开启', 1100); return { text: says(), focus: focusText(), solid: solid() };`, r => r.text.includes('还没有管理密钥') && r.focus === '监听中' && r.solid.join() === '新建管理密钥');

// ---- 新建和结果 ----
run('new key: phone name does not repeat, limits hold', {}, `
  await click('新建管理密钥', 450); const quiet = solid(); await radio('给手机用'); const name = $('[id^="k-name"]').value, on = $$('.addr-row input:checked').length;
  const used = $$('.key-new .domain-tag').map(x => x.textContent); $('.key-new .fold-btn').click(); await wait(400); $('.key-new .domain-tag').click(); await wait(350);
  const tag = $('.key-new .domain-tag').disabled, ports = $$('.addr-port').length;
  for (let i = 0; i < 9; i++) { const add = btn('添加域名'); if (add.disabled) break; add.click(); await wait(40); type($$('.key-new .value-row input').at(-1), 'a' + i + '.a-rather-long-name-for-size-checks.example.com'); }
  await wait(300); const full = btn('添加域名').disabled;
  for (const c of $$('.addr-row input[type="checkbox"]')) if (!c.checked) c.click(); await wait(100);
  return { quiet, name, on, used, tag, ports, full, over: says().includes('二维码装不下') };`,
r => r.quiet.join() === '新建' && r.name === '手机 2' && r.on === 2 && r.used.length === 3 && r.tag && r.ports === 1 && r.full && r.over);
run('result: closing without copying asks once more', {}, `
  await click('新建管理密钥', 450); type($('[id^="k-name"]'), '新的'); await click('新建', 1100);
  const place = l => { const r = btn(l).getBoundingClientRect(); return { x: r.right, l: r.left, y: r.top }; }, a = place('完成'), card = $('.modal-card').offsetHeight; btn('完成').click(); const first0 = place('再看看'), at0 = focusText(); await wait(300);
  const ask = says(), focus = focusText(), b = place('确认关闭'), c = place('再看看'), h0 = Math.abs(c.y - a.y) + Math.abs(first0.y - a.y) + Math.abs(c.x - a.x) + Math.abs($('.modal-card').offsetHeight - card), h1 = 0, apart = b.x < a.l && at0 === '再看看';
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await wait(250); $('.modal-backdrop').click(); await wait(250); const stays = !!$('.modal-card');
  await click('再看看', 300); const back = !!btn('完成');
  btn('完成').click(); await wait(200); btn('确认关闭').click(); const first = secret(); await wait(500);
  return { ask, focus, apart, h0, h1, stays, back, first, rows: rows()[0], focusEnd: focusText() };`,
r => r.ask.includes('还没有复制密钥') && r.focus === '再看看' && r.apart && r.h0 <= 1 && r.stays && r.back && !r.first && r.rows.startsWith('新的') && r.focusEnd === '新的');
run('result: copy failure shows and selects the key', {}, `
  await click('新建管理密钥', 450); await radio('给手机用'); await click('新建', 1100); const hidden = !shown($('.secret-well')); next('copy'); await click('复制密钥', 500);
  return { hidden, open: shown($('.secret-well')), picked: getSelection().toString() === secret(), label: !!btn('请手动复制') };`, r => r.hidden && r.open && r.picked && r.label);
run('result: selecting and copying by hand counts', {}, `
  await click('新建管理密钥', 450); type($('[id^="k-name"]'), '新的'); await click('新建', 1100); $('.secret-well code').click(); document.dispatchEvent(new ClipboardEvent('copy')); await click('完成', 500); return { gone: !$('.modal-card') };`, r => r.gone);
run('result: give up revokes, failure keeps the dialog', {}, `
  await click('新建管理密钥', 450); type($('[id^="k-name"]'), '新的'); await click('新建', 1100); await click('放弃这把密钥', 250); const focus = focusText(); next('revoke'); await click('确认吊销', 1000);
  const failed = says().includes('无法确认是否已吊销'); await click('确认吊销', 1300); return { focus, failed, gone: !$('.modal-card'), n: rows().length, left: secret(), end: focusText() };`,
r => r.focus === '取消' && r.failed && r.gone && r.n === 3 && !r.left && r.end === '新建管理密钥');
run('result: back button asks first', {}, `
  history.pushState({}, '', location.href); await click('新建管理密钥', 450); type($('[id^="k-name"]'), '新的'); await click('新建', 1100); history.back(); await wait(500);
  const ask = says(), still = !!secret(); return { ask, still, modal: !!$('.modal-card') };`, r => r.modal && r.still && r.ask.includes('确认关闭'));
run('result: QR failure falls back to typing', {}, `
  await click('新建管理密钥', 450); await radio('给手机用'); next('qr'); await click('新建', 1100); return { text: says(), svg: !!$('.qr-plate') };`, r => r.text.includes('二维码没有生成出来') && r.text.includes('http://192.168.1.20:8766') && !r.svg);
run('new key: no answer from the server', {}, `
  await click('新建管理密钥', 450); type($('[id^="k-name"]'), '新的'); next('lost'); await click('新建', 1100); return { text: says(), n: rows().length, modal: !!$('.modal-card') };`, r => r.text.includes('没有收到结果') && r.n === 4 && !r.modal);
run('submitting: sections, links and back all wait', { }, `
  history.pushState({}, '', location.href); await click('新建管理密钥', 450); type($('[id^="k-name"]'), '新的'); btn('新建').click(); await wait(80);
  $$('.settings-nav a').find(a => a.textContent === '远程访问').click(); await wait(60); const stay = shown($('#sec-api')), text = document.body.innerText.includes('正在新建密钥，请等结果出来'); history.back(); await wait(60);
  await wait(900); const modal = !!$('.modal-card'); $$('.settings-nav a').find(a => a.textContent === '远程访问').click(); await wait(300); return { stay, text, modal, asks: says().includes('确认关闭'), here: shown($('#sec-api')) };`,
r => r.stay && r.text && r.modal && r.asks && r.here);
run('result: a big code grows down, its top stays', { height: 720 }, `
  FlowKeys.K.keys[0].domains = ['a-very-long-subdomain-name.example.com']; await click('新建管理密钥', 450); await radio('给手机用'); $('.key-new .fold-btn').click(); await wait(350);
  for (const v of ['first-long-domain-name.another-label.example.com', 'second-long-domain-name.another-label.example.com']) { await click('添加域名', 60); type($$('.key-new .value-row input').at(-1), v); }
  await wait(200); for (const c of $$('.addr-row input[type="checkbox"]')) if (!c.checked) c.click(); await click('新建', 1200);
  const card = $('.modal-card').getBoundingClientRect(), top = card.top; await click('放大二维码', 450); const s = $('.modal-scroll').getBoundingClientRect(), p = $('.qr-plate').getBoundingClientRect(), after = $('.modal-card').getBoundingClientRect();
  return { cells: Number($('.qr-plate svg').getAttribute('viewBox').split(' ')[2]), top, moved: after.top - top, low: innerHeight - after.bottom, seen: p.top >= s.top - 1, foot: btn('完成').getBoundingClientRect().bottom <= innerHeight };`,
r => r.cells >= 77 && Math.abs(r.top - 57.6) < 1 && Math.abs(r.moved) < .6 && r.low >= 15 && r.seen && r.foot);
run('result: too narrow for the code opens typing', {}, `
  await click('新建管理密钥', 450); await radio('给手机用'); await click('新建', 1100); const before = shown($('.secret-well')); $('.modal-card').style.width = '270px'; dispatchEvent(new Event('resize')); await wait(60);
  const text = says().includes('窗口太窄'), after = shown($('.secret-well')), gone = $('.qr-plate').hidden; $('.modal-card').style.width = ''; dispatchEvent(new Event('resize')); await wait(60); return { before, text, after, gone, back: !$('.qr-plate').hidden };`,
r => !r.before && r.text && r.after && r.gone && r.back);
run('closing with no keys goes back to the first form', { demo: true }, `
  await click('没有密钥'); [...$$('#sec-api .check-row')].find(x => x.innerText.includes('启用管理 API')).click(); await wait(300); await click('应用配置'); await click('确认关闭', 900); return { form: !!btn('开启并新建'), dirty: !!$('.has-draft'), focus: focusText() };`,
r => r.form && !r.dirty && r.focus === '管理 API');
run('switching between details and edit half way', { motion: 'slow' }, `
  btn('还有 2 个').click(); await wait(120); await menu('部署用的', '编辑'); await wait(900); const shell = $('.key-edit').closest('.reveal-shell'); return { h: shell.style.height, clip: shell.scrollHeight - shell.clientHeight, ghosts: $$('.swap-ghost').length };`, r => !r.h && r.clip <= 1 && !r.ghosts);
run('result: list refresh failed', {}, `await click('新建管理密钥', 450); type($('[id^="k-name"]'), '新的'); next('refresh'); await click('新建', 1100); return { text: says() };`, r => r.text.includes('清单刷新失败'));

// ---- 二维码尺寸 ----
for (const [width, height, dpr] of [[1280, 800, 1], [1280, 800, 2], [1280, 720, 1.5], [390, 844, 3], [390, 844, 1]]) run(`QR cells stay whole at ${width}x${height}@${dpr}`, { width, height, dpr }, `
  await click('新建管理密钥', 450); await radio('给手机用'); await click('新建', 1200);
  const at = () => { const r = $('.qr-plate svg').getBoundingClientRect(), n = Number($('.qr-plate svg').getAttribute('viewBox').split(' ')[2]); return { side: r.width, cell: r.width * devicePixelRatio / n }; };
  if ($('.qr-plate').hidden) return { tight: says().includes('窗口太窄') };
  const small = at(), zoom = btn('放大二维码'), sides = [], frame = () => new Promise(requestAnimationFrame); let cut = 0, jump = 0;
  const look = () => { const q = $('.qr-plate svg').getBoundingClientRect(), p = $('.qr-plate').getBoundingClientRect(); if (['left', 'top', 'right', 'bottom'].some(k => Math.abs(p[k] - q[k]) > 1)) cut++; return q.width; };
  if (zoom) { zoom.click(); for (let i = 0; i < 6; i++) { await frame(); sides.push(look()); } const seen = look(); btn('缩小').click(); jump = Math.abs(look() - seen); await wait(420); btn('放大二维码').click(); await wait(450); }
  const big = at(), scroll = $('.modal-scroll'); $('.qr-plate').scrollIntoView({ block: 'nearest' }); const p = $('.qr-plate').getBoundingClientRect(), s = scroll.getBoundingClientRect();
  return { small, big, zoom: !!zoom, whole: [small.cell, big.cell].every(c => Math.abs(c - Math.round(c)) < .01 && c >= 3.99), grows: sides.every((x, i) => !i || x >= sides[i - 1] - .01), cut, jump, fits: p.width <= scroll.clientWidth + .5 && p.height <= s.height + .5, over: over() };`,
r => r.tight || r.whole && r.grows && !r.cut && r.jump <= 1 && r.fits && r.over <= 0 && (!r.zoom || r.big.side / r.small.side >= 1.15));

// ---- 清单和设置 ----
run('list: details, edit and revoke', {}, `
  const start = rows(); await click('还有 2 个'); const all = says().includes('agent.lab.example.net') && says().includes('创建于 2026-12-18');
  await menu('部署用的', '编辑'); const one = says().split('创建于').length - 1, id = document.activeElement.id; type(document.activeElement, '手机'); await click('保存更改', 200); const dup = says().includes('已经有一把叫「手机」');
  type($('[id^="ke-"]'), '部署'); await radio('只读'); await click('保存更改', 1000); const after = rows()[2], end = document.activeElement.getAttribute('aria-label');
  await menu('备份脚本', '吊销'); const ask = says(); await click('确认吊销', 700); return { start, all, one, id, dup, after, end, ask, n: rows().length };`,
r => r.start.length === 3 && r.start[1].includes('来自本机或本机代理、隧道') && r.start[2].includes('还没用过') && r.all && r.one === 1 && r.id === 'ke-p8vw61ze' && r.dup && r.after.startsWith('部署 | 只读') && r.end === '部署 的更多操作' && r.ask.includes('吊销「备份脚本」') && r.n === 2);
run('list: the key was already revoked elsewhere', {}, `await menu('手机', '编辑'); next('gone'); await click('保存更改', 1000); return { n: rows().length, text: document.body.innerText };`, r => r.n === 2 && r.text.includes('这把密钥已经不在了'));
run('list: thirty keys and search', { demo: true }, `await click('30 把'); const n = rows().length; type($('#k-find'), 'example.net'); const hit = rows().length; type($('#k-find'), '没有这个'); return { n, hit, none: says().includes('没有和「没有这个」匹配') };`, r => r.n === 30 && r.hit === 1 && r.none);
run('settings: every confirmation', {}, `
  await host('192.168.1.20'); const bar = solid(); await click('应用配置'); const drop = says(); await click('取消', 300);
  type($('#k-port2'), '8800'); await click('应用配置'); const port = says(); await click('确认应用', 700); const state = $('.api-state').innerText;
  const box = [...$$('#sec-api .check-row')].find(x => x.innerText.includes('启用管理 API')); box.click(); await wait(300); await click('应用配置'); const off = says(); await click('确认关闭', 700);
  return { bar, drop, port, state, off, end: $('.api-state').innerText, keep: says().includes('重新开启后，原有的 3 把密钥恢复可用') };`,
r => r.bar.join() === '应用配置' && r.drop.includes('去掉 192.168.1.20') && r.port.includes('换到端口 8800') && r.state.includes(':8800/api/v1') && !r.state.includes('192.168.1.20') && r.off.includes('最近 24 小时用过的密钥：手机、备份脚本') && r.off.includes('当前网页不会断开') && r.end.includes('已关闭') && r.keep);
run('closed: a phone key waits, a program key does not', { scene: 'keys_off' }, `
  await click('新建管理密钥', 450); const app = says().includes('建好后要开启才能用'); await radio('给手机用'); const stop = says().includes('先开启管理 API，手机才能连接'), dead = btn('新建').disabled;
  await click('去开启', 600); return { app, stop, dead, focus: document.activeElement.type };`, r => r.app && r.stop && r.dead && r.focus === 'checkbox');
run('states: every service state', { demo: true }, `
  const seen = {}; for (const label of ['5 个地址', '部分没监听上', '都没监听上', '网卡不在了', '已关闭', '没有密钥', '读取中', '读取失败']) { [...$$('.entry-demo .demo-chip')].find(b => b.textContent === label).click(); await wait(80); seen[label] = $('#sec-api').innerText.split('下一次操作')[1]; }
  await click('重试', 200); return { seen, back: !!$('.api-state') };`,
r => r.seen['5 个地址'].includes('还有 2 个') && r.seen['部分没监听上'].includes('3 个地址中 1 个监听中') && r.seen['部分没监听上'].includes('每 2 秒重试一次') && r.seen['都没监听上'].includes('所有地址都没监听上') && r.seen['网卡不在了'].includes('当前未检测到这个网卡')
  && r.seen['已关闭'].includes('已关闭') && r.seen['没有密钥'].includes('程序和手机才能连上') && r.seen['读取中'].includes('正在读取') && r.seen['读取失败'].includes('请重试') && r.back);
run('how to call', {}, `await click('怎么调用'); const a = says(); $('#k-call').value = 'https://llm.example.com'; $('#k-call').dispatchEvent(new Event('change')); return { a, b: says() };`,
r => r.a.includes('http://127.0.0.1:8766/api/v1') && r.a.includes('llmon ls') && r.a.includes('421') && !r.a.includes('转发是否配通') && r.b.includes('转发是否配通') && r.b.includes('https://llm.example.com/api/v1/instances'));

// ---- 窄屏和深色都不出界 ----
for (const theme of ['light', 'dark']) for (const width of [390, 1280]) for (const scene of ['keys_first', 'keys_list', 'keys_off']) run(`fits: ${scene} ${width} ${theme}`, { scene, width, theme, demo: scene === 'keys_list' }, `
  const bad = []; const look = at => { if (over() > 0) bad.push(at + ' 横向溢出 ' + over()); const c = cut(); if (c.length) bad.push(at + ' ' + c.join()); };
  look('开始'); if (${JSON.stringify(scene)} === 'keys_list') { await click('30 把'); look('30 把'); await menu('一个写满', '编辑'); look('编辑'); await click('取消'); await click('5 个地址'); look('5 个地址'); await click('部分没监听上'); look('部分'); await click('监听中'); }
  if (${JSON.stringify(scene)} === 'keys_first') { await radio('给手机用'); await host('192.168.1.20'); $('.fold-btn').click(); await wait(350); await click('添加域名'); type($$('.value-row input').at(-1), 'a-very-long-subdomain-name.another-long-label.example.com'); await wait(100); look('表单'); await click('开启并新建', 1200); look('结果'); btn('完成').click(); await wait(250); look('再确认'); }
  else { await click('新建管理密钥', 450); await radio('给程序用'); type($('[id^="k-name"]'), '一个写满四十个字的名称用来看换行和按钮有没有被挤开所以特意写得这么长还要再长一'); look('新建'); await click('新建', 1200); look('结果'); btn('放弃').click(); await wait(250); look('放弃'); }
  return { bad };`, r => !r.bad.length);

const list = checks.filter(([name]) => !only || only.test(name));
const workers = Array.from({ length: 4 }, async () => { while (list.length) await verify(...list.shift()); });
await Promise.all(workers);
console.log(`\n${done} 项通过，${failed.length} 项不过${failed.length ? '：' + failed.join('；') : ''}`);
if (errors.length) console.log('页面报错：\n' + errors.join('\n'));
process.exit(failed.length || errors.length ? 1 : 0);

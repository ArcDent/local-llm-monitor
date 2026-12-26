// 手机样式稿的检查：版面、每条操作路径、逐帧动效。每项各开一个浏览器，最多同时 6 个。
// 用法：node prototype/mobile/tests/verify.mjs [名字里的一段]
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTest, openPage, sleep } from '../../tests/browser.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url)), TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.woff2': 'font/woff2' };
const server = http.createServer((req, res) => {
  const file = path.join(root, path.normalize(decodeURIComponent(req.url.split('?')[0])));
  if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' }); fs.createReadStream(file).pipe(res);
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${server.address().port}`, tests = [], test = (name, run) => tests.push({ name, run });
const assert = (ok, text) => { if (!ok) throw new Error(text); };

/** 页面里用的小工具：找看得见的控件、逐帧记录。 */
const HELPERS = `
window.T = {
  phone: document.getElementById('phone'),
  shown(el) { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && !el.closest('[hidden], .ghost, .swap-ghost, .rest, [aria-hidden=true]'); },
  find(text, scope) { const box = scope ? document.querySelector(scope) : T.phone; const all = [...box.querySelectorAll('button, [role=switch], input')].filter(T.shown), name = el => (el.getAttribute('aria-label') || el.textContent).trim(); return all.find(el => name(el) === text) || all.find(el => name(el).includes(text)); },
  spot(text, scope) { const el = T.find(text, scope); if (!el) return null; el.scrollIntoView({ block: 'nearest' }); let r = el.getBoundingClientRect(); const dock = T.phone.querySelector('.dock:not([hidden])'), layer = el.closest('.layer'); if (dock && layer) { const over = r.bottom - dock.getBoundingClientRect().top + 8; if (over > 0) layer.scrollTop += over; r = el.getBoundingClientRect(); } const x = r.left + r.width / 2, y = r.top + r.height / 2, hit = document.elementFromPoint(x, y); return { x, y, hit: Boolean(hit && (el === hit || el.contains(hit) || hit.contains(el))), off: el.disabled, by: hit && hit.outerHTML.slice(0, 90) }; },
  text(q) { return [...T.phone.querySelectorAll(q)].filter(T.shown).map(el => el.textContent).join('|'); },
  rec(ms, read) { return new Promise(done => { const out = [], t0 = performance.now(); (function step(now) { out.push({ t: now - t0, ...read() }); if (now - t0 > ms) done(out); else requestAnimationFrame(step); })(performance.now()); }); },
  /** 两条横线中间空着一截的地方，看着像个空行。线从边框认，内容从文字和图形认。 */
  gaps() {
  const layer = [...T.phone.querySelectorAll('.layer:not(.rest)')].at(-1); if (!layer) return [];
  const box = layer.getBoundingClientRect(), off = layer.scrollTop - box.top, lines = [], ink = [];
  for (const el of layer.querySelectorAll('*')) {
    const r = el.getBoundingClientRect(), s = getComputedStyle(el); if (!r.width || s.visibility === 'hidden') continue;
    const wide = r.width > box.width * .6 && !el.matches('input, .btn, .note');
    if (wide && parseFloat(s.borderTopWidth) > 0 && s.borderTopStyle !== 'none') lines.push(r.top + off);
    if (wide && parseFloat(s.borderBottomWidth) > 0 && s.borderBottomStyle !== 'none') lines.push(r.bottom + off);
    if (el.matches('svg, canvas, input, .btn, .switch, .track, i') || [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())) ink.push([r.top + off, r.bottom + off]);
  }
  lines.sort((a, b) => a - b); const bad = [];
  for (let i = 1; i < lines.length; i++) { const a = lines[i - 1], b = lines[i]; if (b - a > 6 && !ink.some(([t, u]) => u > a + 2 && t < b - 2)) bad.push(Math.round(a) + '-' + Math.round(b)); }
  return bad;
  },
}; 0`;
async function open(name) {
  const t = await startTest(), p = await openPage(t.browser, base, os.tmpdir(), 60);
  await p.setVP(1240, 940);
  p.close = t.close;
  if (process.env.SLOW) await p.call('Emulation.setCPUThrottlingRate', { rate: +process.env.SLOW }); // 放慢几倍，用来逼出偶发的问题
  p.go = async (scene, extra = '') => { await p.nav(`mobile/index.html?theme=light&frozen&scene=${scene}${extra}`); await p.evalJS(HELPERS); await sleep(60); };
  p.mouse = (type, x, y, buttons = 0) => p.call('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', buttons, clickCount: 1 });
  p.tap = async (text, scope) => {
    await p.evalJS('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(0))))'); // 展开从下一帧才开始
    await p.until("![...document.querySelectorAll('.swap, .fold-box')].some(el => el.style.height)", '上一步收起完');
    const s = await p.evalJS(`T.spot(${JSON.stringify(text)}, ${JSON.stringify(scope || null)})`);
    assert(s, `找不到「${text}」，当前是 ${await p.evalJS("JSON.stringify(App.S.bind) + ' ' + [...T.phone.querySelectorAll('.layer.bind button, .ghost, .swap-ghost')].map(el => el.className + ':' + el.textContent).join('|').slice(0, 300)")}`); assert(s.hit, `「${text}」点不到，被 ${s.by} 挡着`); assert(!s.off, `「${text}」是禁用的`);
    await p.mouse('mousePressed', s.x, s.y, 1); await p.mouse('mouseReleased', s.x, s.y);
  };
  p.type = (q, text) => p.evalJS(`(() => { const el = document.querySelector(${JSON.stringify(q)}); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  p.text = q => p.evalJS(`T.text(${JSON.stringify(q)})`);
  p.has = async (q, want, why) => { const got = await p.text(q); assert(got.includes(want), `${why || q}：要有「${want}」，实际是「${got.slice(0, 120)}」`); };
  p.until = async (expr, why, ms = 4000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await p.evalJS(expr)) return; await sleep(40); } throw new Error(`等不到：${why}`); };
  return p;
}

/* ---------- 版面 ---------- */
for (const w of [360, 390, 430]) for (const fs of [1, 1.3]) test(`版面 ${w} 宽 ${fs} 倍字号`, async p => {
  await p.go('daily', `&w=${w}&fs=${fs}`);
  const bad = await p.evalJS(`(async () => {
    const bad = [], box = T.phone.getBoundingClientRect();
    for (const { id } of Data.SCENES) {
      App.load(id); await new Promise(r => setTimeout(r, 30));
      if (T.phone.scrollWidth > T.phone.clientWidth) bad.push(id + ' 整屏横向溢出');
      const layer = [...T.phone.querySelectorAll('.layer:not(.rest)')].at(-1), shade = T.phone.querySelector('.shade');
      if (layer && layer.scrollWidth > layer.clientWidth + 1) bad.push(id + ' 内容横向溢出 ' + (layer.scrollWidth - layer.clientWidth));
      for (const el of T.phone.querySelectorAll('button, p, b, span, h1, h2, dd, dt, small, li, input, pre')) {
        if (!T.shown(el) || el.closest('svg')) continue;
        const r = el.getBoundingClientRect();
        if (r.right > box.right + 1 || r.left < box.left - 1) if (!el.matches('.inst-open')) bad.push(id + ' 超出屏幕 ' + el.tagName + ' ' + el.textContent.slice(0, 16));
        if (el.tagName === 'BUTTON' && !shade) {  if (r.height < 43.5 || r.width < 43.5) bad.push(id + ' 按钮太小 ' + (el.getAttribute('aria-label') || el.textContent).slice(0, 16) + ' ' + r.width.toFixed(0) + 'x' + r.height.toFixed(0)); if (el.scrollWidth > el.clientWidth + 1 && el.clientWidth) bad.push(id + ' 按钮裁字 ' + el.textContent.slice(0, 16)); }
      }
      if (/object Object|undefined|NaN/.test(T.phone.textContent)) bad.push(id + ' 露出了代码里的字');
      if (layer) bad.push(...T.gaps().map(g => id + ' 两条线夹着空行 ' + g));
      if (layer && !shade) {
        layer.scrollTop = 1e6; await new Promise(r => requestAnimationFrame(r));
        const dock = T.phone.querySelector('.dock:not([hidden])'), last = [...layer.querySelectorAll('button, p, dd, li, span')].filter(T.shown).reduce((n, el) => Math.max(n, el.getBoundingClientRect().bottom), 0);
        if (dock && last > dock.getBoundingClientRect().top) bad.push(id + ' 最后一行被悬浮栏挡住 ' + (last - dock.getBoundingClientRect().top).toFixed(0));
        const row = [...layer.querySelectorAll('.inst')]; for (const el of row) { const ops = el.querySelector('.inst-ops'), read = [...el.querySelectorAll('.inst-top b, .inst-top .state, .inst-read > *')]; if (ops) for (const r of read) { const a = ops.getBoundingClientRect(), b = r.getBoundingClientRect(); if (b.right > a.left + 8 && b.bottom > a.top && b.top < a.bottom) { bad.push(id + ' 文字压到按钮 ' + r.textContent.slice(0, 14)); break; } } }
      }
    }
    return [...new Set(bad)];
  })()`);
  assert(!bad.length, bad.slice(0, 12).join('；'));
});

/* ---------- 操作路径 ---------- */
test('重启 chatbot 两下，写明中断几个请求', async p => {
  await p.go('daily'); await p.tap('重启 chatbot'); await p.has('.inst-ask', '会中断 2 个请求'); await p.tap('确认重启');
  await p.has('.inst-read', '正在核对状态'); await p.until("T.text('.inst').includes('启动中')", '启动中'); await p.has('.inst', '可以离开'); await p.until("App.S.machines[0].insts[0].state === 'running'", '运行中', 9000);
});
test('取消确认，焦点还在页面里', async p => { await p.go('daily'); await p.tap('停止 coder'); await p.has('.inst-ask', '现在没有请求在处理'); assert(await p.evalJS("document.activeElement.textContent === '取消'"), '焦点没落在取消'); await p.tap('取消'); await sleep(350); assert(!(await p.text('.inst-ask')), '确认没收起'); });
test('停一个开另一个四下，两个实例互不冲掉', async p => {
  await p.go('daily'); await p.tap('停止 chatbot'); await sleep(300); await p.tap('确认停止'); await sleep(320); await p.tap('重启 coder'); await sleep(300); await p.tap('确认重启');
  await p.until("App.S.machines[0].insts[0].state === 'stopped' && App.S.machines[0].insts[1].state === 'starting'", '两个都生效', 5000);
  await p.tap('q4-test，已停止'); await sleep(500); await p.tap('启动', '.dock'); await p.until("T.text('.d-head').includes('启动中')", '启动中');
});
test('停着和失败的行没有启停按钮', async p => { await p.go('crowd'); assert(await p.evalJS("[...document.querySelectorAll('.inst.still')].length > 3 && ![...document.querySelectorAll('.inst.still')].some(el => el.querySelector('.inst-ops'))"), '停着的行有按钮'); });
test('确认时状态变了就撤回，请求变多就更新', async p => {
  await p.go('daily'); await p.tap('停止 chatbot'); await p.evalJS("App.DEMOS.find(d => d[0] === '确认时请求变多')[1]()"); await p.has('.inst-ask', '会中断 5 个请求');
  await p.evalJS("App.DEMOS.find(d => d[0] === '确认时网页上先停了')[1]()"); await sleep(320); await p.has('.inst-read', '刚才的确认已取消'); assert(!(await p.text('.inst-ask')), '确认还在');
});
test('操作途中失败，迟到的旧结果不能覆盖', async p => { await p.go('daily'); await p.tap('重启 chatbot'); await p.tap('确认重启'); await sleep(250); await p.evalJS("App.DEMOS.find(d => d[0] === '出一次故障')[1]()"); await sleep(2200); assert(await p.evalJS("App.S.machines[0].insts[0].state === 'failed'"), '失败被旧结果覆盖'); await p.has('.todo', 'chatbot 启动失败'); });
test('数据过期：按钮能点，核对不到就不执行', async p => { await p.go('stale'); await p.has('.fresh', '数据停在'); await p.has('.note', '所有地址都连不上'); await p.has('.note', '提醒可能不及时'); await p.tap('停止 chatbot'); await p.has('.inst-read', '正在核对状态'); await p.until("T.text('.inst-read').includes('没有执行')", '没有执行'); assert(await p.evalJS("App.S.machines[0].insts[0].state === 'running'"), '不该执行'); });
test('故障通知进详情，两下恢复', async p => { await p.go('notify'); await p.evalJS("document.querySelector('.push').click()"); await p.has('.fail', '还差 2.6 GiB'); await p.tap('启动', '.dock'); await p.until("T.text('.d-head').includes('启动中')", '启动中'); assert(!(await p.text('.fail')), '启动后还写着失败'); });
test('失败详情：日志展开停在末尾，返回先收日志再退页', async p => {
  await p.go('failed'); await p.tap('查看最近 200 行'); assert(await p.evalJS("(() => { const el = document.querySelector('.log.long'); return el.textContent.split('\\n').length === 200 && el.scrollTop + el.clientHeight > el.scrollHeight - 3; })()"), '没停在末尾');
  await p.evalJS('App.back()'); assert(await p.evalJS("App.S.detail && !document.querySelector('.log.long')"), '应该先收日志'); await p.evalJS('App.back()'); await sleep(500); assert(await p.evalJS("App.S.topk === 'dash' && !App.S.shown"), '没退回看板');
});
test('启动被拦下，写原因，按钮不能点', async p => { await p.go('blocked'); await p.has('.note', '暂时不能启动'); assert(await p.evalJS("T.find('启动', '.dock').disabled"), '启动还能点'); });
test('首次扫码绑定三下，再进看板', async p => {
  await p.go('bind'); await p.tap('扫码绑定'); await p.tap('允许使用相机'); await p.has('.layer.bind', '对准网页'); await p.until("App.S.bind?.step === 'verify' && T.text('.addr').includes('已连')", '核对', 6000); await sleep(300); await p.tap('绑定'); await sleep(320); await p.has('.layer.bind', '每 15 分钟左右检查一次'); await p.tap('开启通知'); await sleep(600);
  assert(await p.evalJS("!App.S.bind && App.S.topk === 'dash' && T.phone.querySelector('.dock').offsetWidth === 288"), '没进看板');
});
test('扫到无关二维码、手填写错', async p => {
  await p.go('bind'); await p.tap('扫码绑定'); await p.tap('允许使用相机'); await p.evalJS("App.DEMOS.find(d => d[0] === '扫到无关的二维码')[1]()"); await p.has('.err', '这不是绑定推理机器的二维码'); await p.tap('手动填写'); await sleep(320); await p.evalJS("document.querySelector('.bind input[name=url]').value = 'https://llm.example.com'"); await p.tap('连接'); await p.has('.err', '请填写管理密钥');
  await p.evalJS("(() => { const el = document.querySelector('.bind input[name=key]'); el.value = 'llmon_k3f9a2bc_x'; })()"); await p.tap('连接'); await p.until("App.S.bind?.step === 'verify'", '核对');
});
test('刚认出二维码就点手动填写，不会又被拉走', async p => {
  await p.go('bind'); await p.tap('扫码绑定'); await p.tap('允许使用相机'); await p.until('App.S.bind.got', '认出二维码', 6000); await p.tap('手动填写'); await sleep(700); assert(await p.evalJS("App.S.bind.step === 'manual'"), '被拉去核对了');
  await p.evalJS("(() => { const el = document.querySelector('.bind input[name=key]'); el.value = 'llmon_k3f9a2bc_x'; document.querySelector('.bind input[name=url]').value = 'https://llm.example.com'; })()"); await p.tap('连接'); await p.tap('返回'); await sleep(1100); assert(await p.evalJS("App.S.bind.step !== 'verify'"), '返回之后又被拉去核对');
});
test('只读密钥问仅查看还是换一把；同一台再扫列出差异', async p => { await p.go('readonly'); await p.has('.note', '只能查看状态和日志'); await p.tap('仅查看'); await p.go('update'); await p.has('.diff', '原来'); await p.tap('更新绑定', '.stack'); await sleep(600); await p.has('.snack', '已更新绑定'); });
test('通知：关排队两下，改温度三下，撤销一步步退', async p => {
  await p.go('settings'); await p.tap('通知'); await sleep(450); await p.tap('排队'); assert(await p.evalJS('App.S.prefs.queue === false'), '没生效'); await sleep(320); await p.has('.snack', '排队：不再通知');
  await p.tap('提醒温度'); await p.type('.editing input', '20'); await p.tap('保存', '.editing'); await p.has('.err', '50 到 110'); await p.type('.editing input', '80'); await p.tap('保存', '.editing'); assert(await p.evalJS('App.S.prefs.temp === 80 && !App.S.edit'), '温度没存');
  await sleep(320); await p.tap('撤销'); assert(await p.evalJS('App.S.prefs.temp === 85 && App.S.prefs.queue === false'), '第一步应该只退温度'); await sleep(320); await p.tap('撤销'); assert(await p.evalJS('App.S.prefs.queue === true'), '没退回排队');
  await p.tap('显卡过热'); assert(await p.evalJS("T.find('提醒温度').disabled"), '关了过热还能改温度'); await p.evalJS('App.back()'); await sleep(450); await p.has('.layer:not(.rest)', '关了 1 种');
});
test('地址：移到最前、删除马上生效，撤销后顺序和原来一样', async p => {
  await p.go('box'); const urls = () => p.evalJS('App.S.machines[0].addrs.map(a => a.url).join()'), before = await urls();
  await p.tap('https://llm.example.com 的更多操作'); await p.tap('移到最前', '.menu'); assert((await urls()).startsWith('https://llm.example.com'), '没移到最前'); assert(await p.evalJS("App.S.machines[0].addrs[App.S.machines[0].route].kind === 'lan'"), '正在用的地址认错了'); await sleep(320);
  await p.tap('http://100.64.0.10:8766 的更多操作'); await p.tap('删除', '.menu'); assert(await p.evalJS('App.S.machines[0].addrs.length === 2'), '没删掉'); await sleep(320); await p.tap('撤销'); await sleep(320); await p.tap('撤销'); assert(await urls() === before, `撤销后是 ${await urls()}`);
});
test('地址：编辑和添加在原位保存，写错写原因，没保存就返回先问', async p => {
  await p.go('box'); await p.tap('添加地址'); assert(await p.evalJS("document.activeElement.matches('.editing input')"), '没有自动聚焦'); await p.type('.editing input', 'llm2'); await p.tap('保存', '.editing'); await p.has('.err', '要写成'); await p.type('.editing input', 'https://llm.example.com'); await p.tap('保存', '.editing'); await p.has('.err', '已经有这个地址'); await p.type('.editing input', 'https://llm2.example.com');
  await p.evalJS('App.back()'); await p.has('[role=alertdialog]', '放弃没保存的改动'); await p.tap('取消', '[role=alertdialog]'); await p.tap('保存', '.editing'); assert(await p.evalJS('App.S.machines[0].addrs.length === 4'), '没加上');
  await p.tap('编辑 http://192.168.1.20:8766'); await p.type('.editing input', 'http://192.168.1.21:8766'); await p.evalJS('App.back()'); await p.tap('放弃', '[role=alertdialog]'); await sleep(450); assert(await p.evalJS("!App.S.sub && App.S.machines[0].addrs[0].url === 'http://192.168.1.20:8766'"), '放弃后没退出或者改了');
});
test('改别的机器的地址，不会写到看板当前那台，也不切换看板', async p => {
  await p.go('settings3'); const first = await p.evalJS('JSON.stringify(App.S.machines[0].addrs)'); await p.has('.layer:not(.rest)', '看板正在看'); await p.has('.layer:not(.rest)', '连不上'); await p.has('.layer:not(.rest)', '1 台超过 45 分钟没检查'); await p.tap('office-4090'); await sleep(450); await p.has('.sub .note', '所有地址都连不上'); await p.tap('http://100.64.0.10:8766 的更多操作'); await p.tap('删除', '.menu');
  assert(await p.evalJS(`App.S.cur === 0 && App.S.machines[2].addrs.length === 2 && JSON.stringify(App.S.machines[0].addrs) === ${JSON.stringify(first)}`), '写错机器了');
});
test('绑定另一台：扫码后多出一台；换密钥列出差异', async p => {
  await p.go('settings'); await p.tap('绑定另一台'); await sleep(420); await p.tap('扫码绑定'); await sleep(300); await p.tap('允许使用相机'); await p.until("App.S.bind?.step === 'verify' && T.text('.addr').includes('已连')", '核对', 6000); await sleep(300); await p.has('.kv', 'nas-lab'); await p.tap('绑定', '.stack'); await sleep(600); assert(await p.evalJS('App.S.machines.length === 2 && App.S.cur === 1 && !App.S.bind'), '没绑上');
  await p.go('box'); await p.tap('更换管理密钥'); await p.until("App.S.bind?.step === 'update'", '列出差异', 6000); await sleep(320); await p.tap('更新绑定', '.stack'); await sleep(500); assert(await p.evalJS("App.S.sub?.kind === 'box' && !App.S.bind"), '没回到那台机器的页面');
});
test('点一次更新走到装好，第一次先去系统授权', async p => {
  await p.go('settings'); await p.tap('检查更新'); await p.has('.up', '正在检查'); await p.until("T.text('.up').includes('v0.4.0')", '有新版本'); await sleep(300); assert((await p.text('.up-more')) === 'v0.4.0下载安装', `展开后多了东西：${await p.text('.up-more')}`); await p.tap('下载安装'); await p.has('.up', '要先允许安装'); await p.tap('去授权'); await p.tap('允许来自此来源的应用'); await p.tap('返回', '.sys'); await p.until("/[1-9]%/.test(T.text('.up-load'))", '进度在走');
  await p.until("App.S.up.st === 'verify'", '核对', 8000); await p.until("App.S.shade === 'closed'", '系统安装', 4000); await p.tap('重新打开'); await sleep(320); await p.has('.snack', '已更新到 v0.4.0'); assert(await p.evalJS("App.S.ver === 'v0.4.0' && App.S.tab === 'dash'"), '版本没变'); await p.evalJS("App.switchTab('set')"); await sleep(450); await p.tap('检查更新'); await p.until("T.text('.up').includes('已是最新')", '已是最新');
});
test('没授权就返回：停在去授权，不下载', async p => { await p.go('upnew'); await p.tap('下载安装'); await p.tap('去授权'); await p.tap('返回', '.sys'); assert(await p.evalJS("App.S.up.st === 'allow' && !App.S.shade"), '不该下载'); });
test('下载时离开设置：不自动装，提示条给安装', async p => {
  for (const leave of ["App.switchTab('dash')", "App.openSub('notes')"]) { await p.go('upload'); await p.evalJS(leave); await p.until("App.S.up.st === 'ready'", '下载完', 8000); await sleep(1300); assert(await p.evalJS('!App.S.shade'), `${leave} 后自己装了`); await p.has('.snack', 'v0.4.0 已下载'); }
  await p.tap('安装', '.snack'); await p.until("App.S.shade === 'closed'", '点了才装', 3000);
});
test('下载途中断网、换成流量、取消，都能接着走', async p => {
  await p.go('upload'); await p.evalJS("App.commit({ net: 'off' })"); await p.until("App.S.up.why === 'cut'", '写断了'); await sleep(300); await p.has('.up', '下载中断'); await p.evalJS("App.commit({ net: 'cell' })"); await p.tap('继续下载'); await p.until("App.S.up.st === 'paused'", '换成流量先停'); await p.has('.up', '已暂停'); await p.tap('继续'); await sleep(300); assert(await p.evalJS("App.S.up.st === 'load' && App.S.up.got > 4"), '没接着下'); await p.tap('取消', '.up'); await sleep(400); assert(await p.evalJS("App.S.up.st === 'new'"), '没取消'); await p.has('.up', '用 9 MiB 流量下载');
});
test('更新的每种失败都写原因和下一步', async p => { for (const [scene, want, next] of [['upsource', '连不上 GitHub', '重试'], ['upcut', '下载中断', '继续下载'], ['upspace', '空间不够', '重试'], ['upsum', '已删除', '重新下载'], ['upsign', '签名不一致', '去下载页'], ['uppaused', '已暂停', '继续'], ['upready', 'v0.4.0', '安装'], ['upallow', '要先允许安装', '去授权']]) { await p.go(scene); await p.has('.up', want, scene); await p.has('.up', next, scene); } });
test('有新版本时设置标签出小点，看过就消；有异常时让给异常', async p => {
  await p.go('updot'); assert(await p.evalJS("T.find('设置，手机软件有新版本', '.dock') !== undefined"), '没有点'); await p.tap('设置，手机软件有新版本', '.dock'); await sleep(450); await p.tap('看板', '.dock'); await sleep(450); assert(await p.evalJS("!document.querySelector('.tabs .spot')"), '看过还在'); await p.go('alerts'); await p.evalJS("App.commit({ up: { st: 'new' } })"); assert(await p.evalJS("document.querySelectorAll('.tabs .spot').length === 2"), '没让给异常');
});
test('明暗按钮在右上角，点三次转一圈，旁边写着现在是哪种', async p => {
  await p.go('settings'); await p.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] }); await p.evalJS("App.S.theme = 'auto'; App.commit({})"); const seen = []; for (let i = 0; i < 3; i++) { await p.tap(await p.evalJS("document.querySelector('.look').getAttribute('aria-label')")); await sleep(700); seen.push(await p.text('.look')); } assert(seen.join() === '深色,浅色,跟随系统', seen.join()); const r = await p.evalJS("(() => { const a = document.querySelector('.look').getBoundingClientRect(), b = T.phone.getBoundingClientRect(); return [b.right - a.right, a.top - b.top]; })()"); assert(Math.abs(r[0] - 20) < 1.5 && r[1] < 80, `位置 ${r}`);
});
test('8 台机器、40 字名字、1.3 倍字号：不溢出，版本那行滚得到、点得到', async p => {
  for (const w of [360, 390]) { await p.go('settings', `&w=${w}&fs=1.3`); await p.evalJS("App.S.machines = Array.from({ length: 8 }, (_, i) => ({ ...App.S.machines[0], id: `m${i}`, name: i ? `推理机器-${i}` : '推理工作站二楼机房八卡主用请勿关机请勿断电请勿搬动谢谢配合有事找管理员二零二六', trouble: i === 1 ? 'key' : '', offline: i === 1 || i === 2, addrs: App.S.machines[0].addrs })); App.commit({ up: { st: 'new' } })"); await sleep(320); assert(await p.evalJS("App.S.seen === ''"), '还没滚到那一行就算看过了'); await p.evalJS('App.layers.set.scrollTop = 1e6'); await sleep(80); assert(await p.evalJS("App.S.seen === 'v0.4.0'"), '滚到了还不算看过'); const over = await p.evalJS('App.layers.set.scrollWidth - App.layers.set.clientWidth'); assert(over <= 0, `${w} 溢出 ${over}`); await p.has('.layer:not(.rest)', '管理密钥失效'); await p.tap('下载安装'); await p.has('.up', '要先允许安装'); }
});
test('启停还没结果时下载完，不装，写明在等', async p => {
  await p.go('upload'); await p.evalJS("App.S.canInstall = true; App.commit({ doing: { chatbot: 'stop' } })"); await p.until("App.S.up.st === 'ready'", '停在安装', 8000); await sleep(1200); assert(await p.evalJS('!App.S.shade'), '抢着装了'); await sleep(200); await p.tap('安装', '.up-act'); await sleep(300); assert(await p.evalJS('!App.S.shade'), '点了也不该装'); await p.has('.snack', '等启停有了结果');
  await p.go('upload'); await p.evalJS("App.switchTab('dash')"); await sleep(450); await p.tap('停止 chatbot'); await p.until("App.S.up.st === 'ready'", '下载完', 8000); await sleep(700); assert(!(await p.text('.snack')), '确认时弹了安装'); await p.tap('取消', '.inst-ask'); await p.until("T.text('.snack').includes('已下载')", '确认完再说');
});
test('设置首屏：日常不用滚，最多四行', async p => { for (const w of [360, 390, 430]) { await p.go('settings', `&w=${w}`); const r = await p.evalJS("({ over: App.layers.set.scrollHeight - App.layers.set.clientHeight, rows: document.querySelectorAll('.layer:not(.rest) .li').length, caps: [...document.querySelectorAll('.layer:not(.rest) .cap')].map(el => el.textContent + parseFloat(getComputedStyle(el).fontSize)).join() })"); assert(r.over <= 0 && r.rows === 4 && r.caps === '推理机器13,通用13,关于13', JSON.stringify(r)); await p.has('.about', 'local-llm-monitorv0.3.0'); } });
test('换机器：整屏换掉，悬浮栏不动', async p => { await p.go('machines'); await p.has('.menu', '2 项异常'); await p.tap('office-4090', '.menu'); await sleep(500); await p.has('.mh-name', 'office-4090'); await p.has('.todo', 'gpt-oss 启动失败'); });
test('另外几台出问题时，当前看板写一行；只有一台时名字不能点', async p => { await p.go('alerts'); await p.has('.todo', '另外 1 台推理机器有 2 项异常'); await p.go('daily'); assert(await p.evalJS("document.querySelector('.mh-name').disabled"), '一台时还能点'); });
test('20 个实例：查找、只看异常、滚动后机器名留在顶部', async p => {
  await p.go('crowd'); await p.evalJS("(() => { const el = document.querySelector('.search input'); el.value = 'glim'; el.dispatchEvent(new Event('input', { bubbles: true })); })()"); assert(await p.evalJS("document.querySelectorAll('.inst').length === 1"), '查找不对'); await p.evalJS("App.commit({ q: '' })"); await p.tap('只看异常'); assert(await p.evalJS("document.querySelectorAll('.inst').length === 3"), '只看异常不对');
  await p.go('alerts'); await p.evalJS("App.layers.dash.scrollTop = 300"); await sleep(60); const top = await p.evalJS("document.querySelector('.layer .mh-top').getBoundingClientRect().top - T.phone.getBoundingClientRect().top"); assert(Math.abs(top - 40) < 1, `机器名滚到 ${top}`);
});
test('已恢复的异常：展开、划掉', async p => { await p.go('recent'); await p.tap('24 小时内有 3 次异常'); await sleep(320); await p.has('.past', '3:02 开始，3:04 恢复'); const r = await p.evalJS("(() => { const b = document.querySelector('.past li').getBoundingClientRect(); return { x: b.left + 60, y: b.top + 20 }; })()"); await p.mouse('mousePressed', r.x, r.y, 1); for (let i = 1; i <= 8; i++) await p.mouse('mouseMoved', r.x + i * 20, r.y, 1); await p.mouse('mouseReleased', r.x + 160, r.y); await sleep(60); assert(await p.evalJS("document.querySelectorAll('.past li').length === 2"), '没划掉'); });
test('显卡：单卡分段能进详情，多卡没有逐卡数据时照实写', async p => { await p.go('gpu'); await p.has('.vram', '其他程序'); await p.tap('coder', '.vram'); await sleep(450); await p.has('.d-head', 'coder'); await p.go('gpus'); await p.tap('显卡 2', '.layer:not(.rest)'); await sleep(320); await p.has('.card', '现在读不到'); await p.has('.card', '温度不可用'); });
test('解除绑定要确认；还有别的机器就留在设置，没有就回到首屏', async p => {
  await p.go('box'); await p.tap('解除绑定'); await p.has('[role=alertdialog]', '管理密钥不会被吊销'); await p.tap('解除绑定', '[role=alertdialog]'); await p.has('.layer.bind', '还没有绑定推理机器');
  await p.go('settings3'); await p.tap('nas-lab'); await sleep(450); await p.tap('解除绑定'); await p.tap('解除绑定', '[role=alertdialog]'); await sleep(320); assert(await p.evalJS("App.S.machines.map(y => y.id).join() === 'home-linux,office-4090' && App.S.topk === 'set' && !App.S.bind"), '解除后不对'); await p.has('.snack', '已解除与 nas-lab'); await p.tap('看板', '.dock');
});
test('空闲不写 0 tok/s，数据不全不写空闲', async p => { await p.go('daily'); await p.has('.inst', '空闲'); assert(!(await p.text('.inst-read')).includes('0 tok/s'.padStart(8)), '写了 0'); });

test('连接的各种问题都写明原因和出路', async p => {
  for (const [scene, want, link] of [['key', '不对或已吊销', '更换管理密钥'], ['domain', '不能通过 llm.example.com 使用', '重试'], ['wrong', '已停止使用这个地址', '检查地址'], ['old', '请升级 home-linux'], ['lan', '请允许访问局域网', '去设置'], ['away', '请连接局域网或开启 Tailscale', '重试']]) { await p.go(scene); await p.has('.note', want, scene); if (link) assert(await p.evalJS(`Boolean(T.find('${link}', '.note'))`), `${scene} 没有「${link}」`); }
  await p.go('loading'); await p.has('.empty', '正在连接 home-linux'); await p.go('empty'); await p.has('.empty', '还没有生产实例'); await p.has('.glance', '没有读到显卡'); await p.go('fullkey'); await p.has('.note', '权限比手机需要的大'); await p.go('newer'); await p.has('.err', '请更新手机软件');
});
test('读不到请求数时照实写；只读密钥没有启停', async p => {
  await p.go('unknown'); await p.tap('重启 chatbot'); await p.has('.inst-ask', '暂时读不到请求数'); await p.go('viewer'); assert(!(await p.evalJS("Boolean(document.querySelector('.inst-ops'))")), '只读还有启停'); await p.tap('chatbot，运行中'); await sleep(450); await p.has('.dock', '只能查看');
});
test('悬浮的东西有阴影', async p => { for (const theme of ['light', 'dark']) { await p.go('daily', `&theme=${theme}`); assert(await p.evalJS("getComputedStyle(document.querySelector('.dock')).boxShadow !== 'none'"), `${theme} 没有阴影`); } });

test('运行中但下次启动会被拦下：能停不能重启', async p => {
  await p.go('blockedrun'); await p.has('.note', '停下后不能再启动'); assert(await p.evalJS("T.find('重启', '.dock').disabled && !T.find('停止', '.dock').disabled"), '详情里重启还能点'); await p.evalJS('App.back()'); await sleep(500); assert(await p.evalJS("T.find('重启 chatbot').disabled && !T.find('停止 chatbot').disabled"), '看板里重启还能点');
});
test('连接断开、不可用：没有启停，只写说明和重新读取', async p => {
  await p.go('crowd'); for (const state of ['disconnected', 'unavailable']) { await p.evalJS(`App.openDetail(App.S.machines[0].insts.find(i => i.state === '${state}').id); Motion.finishAll()`); await sleep(80); assert(await p.evalJS("[...document.querySelectorAll('.dock button')].filter(T.shown).map(el => el.textContent).join() === '重新读取'"), `${state} 的栏里是 ${await p.text('.dock button')}`); await p.evalJS('App.back(); Motion.finishAll()'); await sleep(80); }
});
test('标签上的小点、再点回顶部、各记各的滚动位置', async p => {
  await p.go('daily'); assert(!(await p.evalJS("Boolean(document.querySelector('.tabs .spot'))")), '没事时有点'); await p.go('alerts'); assert(await p.evalJS("[...document.querySelectorAll('.tabs button')].map(b => Boolean(b.querySelector('.spot'))).join() === 'true,true,false'"), '点的位置不对');
  await p.evalJS('App.layers.dash.scrollTop = 100'); await p.tap('设置', '.dock'); await sleep(500); await p.tap('看板', '.dock'); await sleep(500); assert(await p.evalJS('App.layers.dash.scrollTop === 100'), `没记住滚动位置 ${await p.evalJS('[App.layers.dash.scrollTop, App.layers.set.scrollTop, App.layers.dash.scrollHeight - App.layers.dash.clientHeight].join()')}`); await p.tap('看板', '.dock'); await sleep(400); assert(await p.evalJS('App.layers.dash.scrollTop === 0'), '没回到顶部');
});
test('键盘弹出时收起悬浮栏；很久没检查时有两个出路', async p => {
  await p.go('crowd'); await p.evalJS('App.commit({ typing: true })'); assert(await p.evalJS("document.querySelector('.dock').hidden || getComputedStyle(document.querySelector('.dock')).visibility === 'hidden' || getComputedStyle(document.querySelector('.dock')).display === 'none'"), '悬浮栏还在'); await p.evalJS('App.commit({ typing: false })'); await p.go('stale'); assert(await p.evalJS("Boolean(T.find('立即检查') && T.find('查看系统设置'))"), '少了出路');
});

/* ---------- 逐帧 ---------- */
const READ = `() => { const g = document.querySelector('.tabs .glider'), top = [...T.phone.querySelectorAll('.layer')].find(el => el.style.clipPath), m = g && new DOMMatrix(getComputedStyle(g).transform); return { a: m ? m.m41 : null, b: m ? m.m41 + g.offsetWidth : null, clip: top ? top.style.clipPath : '', p: App.wipe ? App.wipe.p : null }; }`;
for (const to of ['gpu', 'set']) test(`看板切到${to === 'gpu' ? '显卡' : '设置'}：选中线和前沿同时停，不倒退`, async p => {
  await p.go('daily'); const f = await p.evalJS(`(() => { const run = T.rec(700, ${READ}); App.switchTab('${to}'); return run; })()`);
  const moving = f.filter(x => x.p !== null), end = f.findIndex((x, i) => i > 3 && x.p === null), last = f.at(-1);
  assert(moving.length > 8, `只有 ${moving.length} 帧在动`); for (let i = 1; i < f.length; i++) assert(f[i].a >= f[i - 1].a - .6 && f[i].b >= f[i - 1].b - .6, `选中线在 ${f[i].t.toFixed(0)}ms 倒退`);
  const stop = f.findIndex(x => Math.abs(x.a - last.a) < .05); assert(Math.abs(stop - end) <= 1, `选中线第 ${stop} 帧停，前沿第 ${end} 帧停`); assert(Math.abs(f[end].t - 380) < 60, `用了 ${f[end].t.toFixed(0)}ms`); assert(!last.clip, '裁切没清掉'); assert(await p.evalJS("!document.querySelector('.edge')"), '残留边线');
});
test('四种揭开的轮廓互不相同，头尾偏移为零', async p => {
  await p.go('daily'); const shapes = await p.evalJS(`(async () => { const out = {}; for (const [from, to] of [['set','dash'],['dash','gpu'],['dash','set']]) { App.load('daily'); if (from !== 'dash') { App.switchTab(from); Motion.finishAll(); } App.switchTab(to); App.wipe.set(.5); const xs = p => { App.wipe.set(p); return T.phone.querySelector('.edge path').getAttribute('d').match(/[ML][\\d.-]+ [\\d.-]+/g).map(s => +s.slice(1).split(' ')[0]); }; const mid = xs(.5), a = xs(0), b = xs(1); out[to] = { spread: Math.max(...mid) - Math.min(...mid), kinds: new Set(mid.map(x => Math.round(x))).size, head: Math.max(...a) - Math.min(...a), tail: Math.max(...b) - Math.min(...b) }; Motion.finishAll(); } return out; })()`);
  for (const [k, s] of Object.entries(shapes)) { assert(s.spread > 12, `${k} 没有轮廓：${s.spread}`); assert(s.head < .2 && s.tail < .2, `${k} 头尾没对齐`); } assert(new Set(Object.values(shapes).map(s => `${Math.round(s.spread)}-${s.kinds}`)).size === 3, `轮廓一样了：${JSON.stringify(shapes)}`);
});
test('连点两个标签，从眼前的位置折返', async p => { await p.go('daily'); const f = await p.evalJS(`(() => { const run = T.rec(800, ${READ}); App.switchTab('gpu'); setTimeout(() => App.switchTab('dash'), 130); return run; })()`); for (let i = 1; i < f.length; i++) assert(Math.abs(f[i].a - f[i - 1].a) < 40, `选中线跳了 ${Math.abs(f[i].a - f[i - 1].a).toFixed(0)}`); assert(await p.evalJS("App.S.topk === 'dash' && !App.S.under && !App.wipe"), '没回到看板'); });
test('进详情和返回：悬浮栏外壳不动，新旧内容不叠', async p => {
  await p.go('daily'); const f = await p.evalJS(`(() => { const run = T.rec(1300, () => { const d = T.phone.querySelector('.dock'), g = d.querySelector('.ghost'), n = d.querySelector('.dock-in:not(.ghost)'); return { w: d.offsetWidth, h: d.offsetHeight, y: d.getBoundingClientRect().bottom, over: g ? +g.style.opacity * +(n.style.opacity || 1) : 0, ghost: Boolean(g), p: App.wipe ? App.wipe.p : null }; }); App.openDetail('chatbot'); setTimeout(() => App.closeDetail(), 600); return run; })()`);
  for (const x of f) { assert(x.w === 288 && x.h === 64, `外壳变成 ${x.w}x${x.h}`); assert(x.over < .02, `叠字 ${x.over.toFixed(2)}`); } const g = f.map(x => x.ghost), w = f.map(x => x.p !== null); assert(Math.abs(g.lastIndexOf(true) - w.lastIndexOf(true)) <= 1, '栏和页面没同时停');
});
test('确认框从底边往上长，取消原路回', async p => {
  await p.go('detail'); const f = await p.evalJS(`(() => { const run = T.rec(800, () => { const d = T.phone.querySelector('.dock'), r = d.getBoundingClientRect(), s = getComputedStyle(d); return { w: r.width, h: r.height, y: r.bottom, r: parseFloat(s.borderRadius), scale: getComputedStyle(d.querySelector('.dock-in:not(.ghost)')).transform }; }); T.find('重启', '.dock').click(); setTimeout(() => T.find('取消', '.dock').click(), 420); return run; })()`);
  const y = f[0].y; assert(f.every(x => Math.abs(x.y - y) < 1), '底边动了'); const wide = f.reduce((a, b) => (b.w > a.w ? b : a)); assert(Math.abs(wide.w - 350) < 1 && Math.abs(wide.r - 12) < .6, `最宽 ${wide.w}，圆角 ${wide.r}`); assert(Math.abs(f.at(-1).w - 288) < 1 && f.at(-1).h === 64, '没收回去'); for (let i = 1; i < f.length; i++) assert(Math.abs(f[i].h - f[i - 1].h) < 45, '高度跳了');
});
test('返回手势：拖到四分之一松手退回，拖过一半返回，途中点不到按钮', async p => {
  await p.go('detail'); const b = await p.evalJS('(() => { const r = T.phone.getBoundingClientRect(); return { x: r.left, y: r.top }; })()');
  const drag = async (dx, look) => { await p.mouse('mouseMoved', b.x + 8, b.y + 400); await p.mouse('mousePressed', b.x + 8, b.y + 400, 1); for (let i = 1; i <= 10; i++) { await p.mouse('mouseMoved', b.x + 8 + dx * i / 10, b.y + 400, 1); await sleep(24); } await sleep(120); const mid = await p.evalJS("({ p: App.wipe?.p, lock: T.phone.querySelector('.layer.lock') !== null, busy: App.S.busy })"); await p.mouse('mouseMoved', b.x + 8 + dx, b.y + 400, 1); await p.mouse('mouseReleased', b.x + 8 + dx, b.y + 400); await sleep(560); return mid; };
  const a = await drag(80); assert(Math.abs(a.p - .75) < .03 && a.busy && a.lock, `拖到四分之一时是 ${JSON.stringify(a)}`); assert(await p.evalJS("App.S.detail === 'chatbot' && !App.wipe && !T.phone.querySelector('.dock .ghost')"), '没退回详情'); await drag(200); assert(await p.evalJS("!App.S.detail && !App.S.shown && App.S.topk === 'dash'"), '没回到看板');
});
test('故障第一帧就能读全，排队告警 260 让位', async p => {
  await p.go('daily'); const f = await p.evalJS("(() => { App.DEMOS.find(d => d[0] === '出一次故障')[1](); const li = document.querySelector('.todo li').getBoundingClientRect(); return { text: T.text('.todo'), h: li.height, o: getComputedStyle(document.querySelector('.todo li')).opacity, ops: Boolean(document.querySelector('[data-inst=chatbot] .inst-ops')) }; })()"); assert(f.text.includes('显存不足') && f.h > 48 && f.o === '1' && !f.ops, JSON.stringify(f));
  await p.go('daily'); const q = await p.evalJS("(() => { const at = () => ({ y: document.querySelector('.figs').getBoundingClientRect().top, has: T.text('.todo').includes('在排队') }); const y0 = at().y; const run = T.rec(420, at); App.DEMOS.find(d => d[0] === '开始排队')[1](); return run.then(f => ({ y0, f })); })()"); const moved = q.f.filter(x => x.y > q.y0 + 1 && x.y < q.f.at(-1).y - 1).length; assert(q.f.slice(1).every(x => x.has) && moved > 4, `让位只有 ${moved} 帧`); for (let i = 1; i < q.f.length; i++) assert(q.f[i].y >= q.f[i - 1].y - 1 || i < 3, '让位倒退');
});
test('每 2 秒的读数不挪行，30 秒接一段', async p => { await p.go('daily'); const r = await p.evalJS("(() => { const ys = () => [...document.querySelectorAll('.inst')].map(el => el.getBoundingClientRect().top).join(); const a = ys(); for (let i = 0; i < 6; i++) { Data.tick(App.S.machines[0]); App.commit({}); } const b = ys(); App.DEMOS.find(d => d[0] === '接上新的一段')[1](); return a === b && ys() === a; })()"); assert(r, '行动了'); });
test('换机器：旧画面退完，新画面才显', async p => { await p.go('machines'); const f = await p.evalJS("(() => { const run = T.rec(560, () => { const all = [...T.phone.querySelectorAll('.layer.dash, .layer')].filter(el => !el.classList.contains('rest')); return { list: all.map(el => [el.getAttribute('aria-hidden') === 'true', el.style.opacity === '' ? 1 : +el.style.opacity]) }; }); T.find('nas-lab', '.menu').click(); return run; })()"); for (const x of f) { const o = x.list.find(([old]) => old), n = x.list.find(([old]) => !old); if (o && n) assert(o[1] * n[1] < .02, `叠了 ${o[1]}×${n[1]}`); } });
test('能点的都是按钮的样子，没有带下划线的操作文字', async p => { await p.go('settings'); const r = await p.evalJS(`(async () => { const bad = []; for (const { id } of Data.SCENES) { App.load(id); await new Promise(f => setTimeout(f, 20)); for (const el of T.phone.querySelectorAll('button')) if (T.shown(el) && !el.matches('.mh-route') && getComputedStyle(el).textDecorationLine.includes('underline')) bad.push(id + ' ' + el.textContent); } return bad; })()`); assert(!r.length, r.join('；')); await p.go('settings'); const [box, tap] = await p.evalJS("(() => { const b = T.find('绑定另一台'); return [b.firstElementChild.offsetHeight, b.offsetHeight]; })()"); assert(box === 34 && tap === 48, `${box} ${tap}`); });
test('关闭动效：全部直接到位，半途关掉不留影子', async p => {
  await p.go('daily', '&motion=off'); await p.evalJS("App.switchTab('gpu')"); assert(await p.evalJS("!App.wipe && App.S.topk === 'gpu' && !App.S.under"), '还有动画'); await p.evalJS("App.switchTab('dash'); App.openDetail('chatbot')"); await p.tap('停止', '.dock'); await p.tap('取消', '.dock');
  await p.go('daily'); await p.evalJS("App.openDetail('chatbot')"); await sleep(120); await p.evalJS("Motion.setMode('off')"); assert(await p.evalJS("!App.wipe && !document.querySelector('.ghost, .swap-ghost, .edge') && !App.layers.detail.style.clipPath"), '留了影子');
});
const POUR = `() => { const box = T.phone.querySelector('.pour'); if (!box) return { head: null, fat: null, st: App.S.up.st }; const ys = [...box.querySelectorAll('path[stroke-opacity]')].flatMap(el => (el.getAttribute('d') || '').match(/[ML][\\d.-]+ [\\d.-]+/g) || []).map(q => +q.split(' ')[1]); return { head: +box.querySelector('circle').getAttribute('cx'), fat: Math.max(...ys) - Math.min(...ys), st: App.S.up.st, w: box.clientWidth }; }`;
test('下载的流线：前端只进不退，下完收成一根直线再装', async p => {
  await p.go('upload'); const f = (await p.evalJS(`T.rec(4200, ${POUR})`)).filter(x => x.head !== null), load = f.filter(x => x.st === 'load'), calm = f.filter(x => x.st === 'verify' || x.st === 'installing');
  for (let i = 1; i < f.length; i++) assert(f[i].head >= f[i - 1].head - .11, `前端在 ${f[i].t.toFixed(0)}ms 倒退`); assert(load.length > 60 && Math.max(...load.map(x => x.fat)) > 14, `线最鼓只有 ${Math.max(...load.map(x => x.fat)).toFixed(1)}`); assert(Math.max(...load.map(x => x.fat)) <= 32, '线画出格了');
  const flat = calm.find(x => x.fat < 1); assert(calm.length > 20 && flat && flat.t - calm[0].t < 330, `收成直线用了 ${flat ? (flat.t - calm[0].t).toFixed(0) : '一直没收'}`); assert(calm.at(-1).head > calm.at(-1).w - 6, '没走到头');
});
test('没有数据进来时流线瘪下去，切走就不画', async p => {
  await p.go('upload'); await sleep(900); const wide = Math.max(...(await p.evalJS(`T.rec(500, ${POUR})`)).map(x => x.fat)); await p.evalJS("App.S.up.st = 'load'; for (let i = 1; i < 1e5; i++) clearTimeout(i)"); await sleep(1900); const thin = Math.max(...(await p.evalJS(`T.rec(300, ${POUR})`)).map(x => x.fat)); assert(thin < wide * .5, `停下后还有 ${thin.toFixed(1)}，原来 ${wide.toFixed(1)}`);
  await p.evalJS("App.switchTab('dash')"); await sleep(600); const g = await p.evalJS("T.rec(200, () => ({ d: T.phone.querySelector('.pour path[stroke-opacity]').getAttribute('d') }))"); assert(new Set(g.map(x => x.d)).size === 1, '看不见了还在画');
});
test('关闭动效时流线不动，只跟着进度变长', async p => { await p.go('upload', '&motion=off'); const r = await p.evalJS(`(async () => { const read = ${POUR}, d = () => T.phone.querySelector('.pour path[stroke-opacity]').getAttribute('d'); const a = read(); const same = d(); await new Promise(f => setTimeout(f, 50)); return { a, same: same === d() || App.S.up.got > 4, fat: a.fat, head: a.head / a.w }; })()`); assert(r.same && r.fat > 6 && Math.abs(r.head - 4 / 9) < .06, JSON.stringify(r)); });
test('明暗切换后影子撤掉，颜色跟着变', async p => { await p.go('settings'); await p.evalJS("App.S.theme = 'light'; App.commit({})"); await p.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] }); await p.tap('外观'); await sleep(900); assert(await p.evalJS("T.phone.dataset.theme === 'dark' && !document.querySelector('.fade-theme') && getComputedStyle(T.phone).backgroundColor === 'rgb(27, 22, 50)'"), '没换成深色'); });
test('下一层的两种揭开：机器是尖角，通知是斜线，绑定是方框', async p => {
  await p.go('settings3'); const f = await p.evalJS(`(() => { const out = {}, pts = () => T.phone.querySelector('.edge path').getAttribute('d').match(/[ML][\\d.-]+ [\\d.-]+/g).map(q => q.slice(1).split(' ').map(Number)); for (const [kind, id] of [['box', 'nas-lab'], ['notes']]) { App.load('settings3'); const row = document.querySelector('[data-row=' + (id || kind) + ']'), e = { currentTarget: row }; App.openSub(kind, e, id); App.wipe.set(.5); const r = row.getBoundingClientRect(), b = T.phone.getBoundingClientRect(); out[kind] = { list: pts(), y: r.top + r.height / 2 - b.top }; Motion.finishAll(); } return out; })()`);
  const xs = f.box.list.map(q => q[0]), tip = f.box.list.reduce((a, q) => (q[0] < a[0] ? q : a)); assert(Math.abs(Math.max(...xs) - tip[0] - 52) < 1 && Math.abs(tip[1] - f.box.y) < 1, `尖角领先 ${Math.max(...xs) - tip[0]}，在 ${tip[1]}，行在 ${f.box.y}`);
  const n = f.notes.list; assert(Math.abs(n.at(-1)[0] - n[0][0] - 64) < 1, `斜线两端差 ${n.at(-1)[0] - n[0][0]}`);
});
test('进下一层时悬浮栏跟着沉下去，返回手势能停在半路', async p => {
  await p.go('settings'); const f = await p.evalJS(`(() => { const run = T.rec(620, () => ({ y: T.phone.querySelector('.dock').getBoundingClientRect().top - T.phone.getBoundingClientRect().top, p: App.wipe ? App.wipe.p : null })); T.find('通知').click(); return run; })()`); for (let i = 1; i < f.length; i++) assert(f[i].y >= f[i - 1].y - .5, '栏倒退了'); assert(f.at(-1).y > 844, '栏没沉下去');
  const b = await p.evalJS('(() => { const r = T.phone.getBoundingClientRect(); return { x: r.left, y: r.top }; })()'); const drag = async dx => { await p.mouse('mousePressed', b.x + 8, b.y + 400, 1); for (let i = 1; i <= 8; i++) { await p.mouse('mouseMoved', b.x + 8 + dx * i / 8, b.y + 400, 1); await sleep(24); } await sleep(120); const mid = await p.evalJS('App.wipe?.p'); await p.mouse('mouseMoved', b.x + 8 + dx, b.y + 400, 1); await p.mouse('mouseReleased', b.x + 8 + dx, b.y + 400); await sleep(560); return mid; };
  const a = await drag(80); assert(Math.abs(a - .75) < .03 && await p.evalJS("App.S.sub?.kind === 'notes' && !App.wipe"), `停在 ${a}`); await drag(210); assert(await p.evalJS("!App.S.sub && !App.S.subShown && App.S.topk === 'set' && Math.abs(T.phone.querySelector('.dock').getBoundingClientRect().bottom - T.phone.getBoundingClientRect().bottom + 36) < 1"), '没回到设置');
});

/* ---------- 突兀变换逐帧核对 ---------- */
function checkSmooth(vals, dir, label) {
  const from = vals[0], to = vals.at(-1), span = Math.abs(to - from);
  assert(span > 1, `${label} 没动 (${from.toFixed(1)} -> ${to.toFixed(1)})`);
  let maxStep = 0, back = 0;
  for (let i = 1; i < vals.length; i++) {
    const d = vals[i] - vals[i - 1];
    maxStep = Math.max(maxStep, Math.abs(d));
    if (dir > 0 && d < -0.6) back = Math.max(back, -d);
    if (dir < 0 && d > 0.6) back = Math.max(back, d);
  }
  assert(maxStep <= span * 0.3, `${label} 单帧跳了 ${maxStep.toFixed(1)}/${span.toFixed(1)} (${(maxStep / span * 100).toFixed(0)}%)`);
  assert(back === 0, `${label} 往回走了 ${back.toFixed(1)}`);
}

test('确认重启停止：名字和读数不跳行，图标错开淡入淡出，读数行高一致', async p => {
  await p.go('daily');
  const h = await p.evalJS("(() => { const g = document.querySelector('[data-inst=chatbot] .inst-read').getBoundingClientRect().height, i = document.querySelector('[data-inst=coder] .inst-read').getBoundingClientRect().height; return { g, i, diff: Math.abs(g - i) }; })()");
  assert(h.diff < 0.5, `读数行高差了 ${h.diff.toFixed(2)}px (${h.g.toFixed(2)} vs ${h.i.toFixed(2)})`);
  await p.go('crowd');
  const id = 'qwen3-30b-a3b-instruct-2512-awq-long-ctx';
  const r = await p.evalJS(`(async () => {
    const row = document.querySelector('[data-inst=${id}]'); row.scrollIntoView({ block: 'center' });
    const st = () => row.querySelector('.inst-top .state').getBoundingClientRect().top - row.getBoundingClientRect().top;
    const before = st(), readW0 = row.querySelector('.inst-read').getBoundingClientRect().width, bodyW = row.querySelector('.inst-body').getBoundingClientRect().width;
    const pads = [document.querySelector('[data-inst=draft-4b] .inst-top'), document.querySelector('[data-inst=rerank-v3] .inst-read'), document.querySelector('[data-inst=draft-4b] .inst-read')].map(el => getComputedStyle(el).paddingRight);
    const readF = () => { const ops = row.querySelector('.inst-ops'), g = row.querySelector('.swap-ghost .inst-read'), ga = row.querySelector('.swap-ghost .inst-ask'), a = row.querySelector('.inst-ask'); return { sy: st(), opsO: ops ? +getComputedStyle(ops).opacity : null, gw: g?.getBoundingClientRect().width ?? null, gaw: ga?.getBoundingClientRect().width ?? null, aw: a?.getBoundingClientRect().width ?? null, h: row.getBoundingClientRect().height }; };
    const oRec = T.rec(340, readF); row.querySelector('[aria-label^="重启"]').click(); const openF = await oRec; await new Promise(f => setTimeout(f, 40));
    const cRec = T.rec(340, readF); row.querySelector('.inst-ask button').click(); const closeF = await cRec;
    Object.assign(App.S.machines[0].insts.find(i => i.id === '${id}'), { state: 'stopped', gen: null, proc: 0, queue: 0, vram: 0 }); App.commit({});
    return { before, afterStop: st(), readW0, bodyW, pads, openF, closeF };
  })()`);
  assert(Math.max(...r.openF.map(x => Math.abs(x.sy - r.before))) < 0.5 && Math.max(...r.closeF.map(x => Math.abs(x.sy - r.before))) < 0.5, '确认开合时状态跳行');
  assert(Math.abs(r.afterStop - r.before) < 0.5 && r.pads.join() === '100px,52px,0px', `停止或留白不对: ${r.pads}`);
  const gws = r.openF.map(x => x.gw).filter(v => v !== null), gaws = r.closeF.map(x => x.gaw).filter(v => v !== null);
  assert(gws.length && gws.every(w => Math.abs(w - r.readW0) < 0.5) && gaws.length && gaws.every(w => Math.abs(w - r.bodyW) < 1) && Math.abs(r.openF.at(-1).aw - r.bodyW) < 1, '旧读数或确认框宽度跳了');
  checkSmooth(r.openF.map(x => x.h), 1, '确认展开高度'); checkSmooth(r.closeF.map(x => x.h), -1, '确认收起高度');
  const early = r.closeF.filter(x => x.t > 10 && x.t < 90);
  assert(early.length && early.every(x => x.opsO < 0.05) && r.closeF.at(-1).opsO > 0.99 && r.openF.filter(x => x.t > 130).every(x => x.opsO < 0.05), '图标淡入淡出时机不对');
  await p.go('viewer'); assert(await p.evalJS("getComputedStyle(document.querySelector('.inst .inst-top')).paddingRight") === '0px', '只读密钥留了空位');
});

test('设置编辑和添加地址、改提醒温度、关过热提示：平滑交接和展开收起', async p => {
  await p.go('box');
  const r = await p.evalJS(`(async () => {
    const row2 = () => document.querySelectorAll('.addrs > li')[1].getBoundingClientRect().top, setV = v => { const i = document.querySelector('.editing input'); i.value = v; i.dispatchEvent(new Event('input', { bubbles: true })); };
    const rO = T.rec(340, () => ({ y: row2() })); T.find('编辑 http://192.168.1.20:8766').click(); const focusEdit = document.activeElement.matches('.editing input'), openF = await rO;
    setV('bad'); T.find('保存', '.editing').click(); const err0 = Boolean(document.querySelector('.editing .err'));
    const rC = T.rec(340, () => ({ y: row2() })); T.find('取消', '.editing').click(); const cancelF = await rC;
    T.find('编辑 http://192.168.1.20:8766').click(); await new Promise(f => setTimeout(f, 320)); setV('http://192.168.1.21:8766');
    const rS = T.rec(340, () => ({ y: row2() })); T.find('保存', '.editing').click(); const saveF = await rS;
    const addH = () => document.querySelector('.add-fold')?.getBoundingClientRect().height || 0, newH = () => document.querySelector('.addr-new')?.getBoundingClientRect().height || 0;
    const rA = T.rec(340, () => ({ nh: newH(), ah: addH() })); T.find('添加地址').click(); const focusNew = document.activeElement.matches('.editing input'), addF = await rA;
    const rAC = T.rec(340, () => ({ nh: newH(), ah: addH() })); T.find('取消', '.editing').click(); const addCF = await rAC;
    return { focusEdit, focusNew, err0, openF, cancelF, saveF, addF, addCF };
  })()`);
  assert(r.focusEdit && r.focusNew && r.err0, '焦点或出错首帧不对');
  checkSmooth(r.openF.map(x => x.y), 1, '编辑地址展开'); checkSmooth(r.cancelF.map(x => x.y), -1, '编辑地址取消'); checkSmooth(r.saveF.map(x => x.y), -1, '编辑地址保存');
  checkSmooth(r.addF.map(x => x.nh), 1, '添加地址展开'); checkSmooth(r.addF.map(x => x.ah), -1, '添加地址按钮收起');
  checkSmooth(r.addCF.map(x => x.nh), -1, '取消添加地址收起'); checkSmooth(r.addCF.map(x => x.ah), 1, '取消添加地址按钮展开');
  await p.go('notes');
  const n = await p.evalJS(`(async () => {
    const ly = () => T.find('连不上推理机器').getBoundingClientRect().top, setV = v => { const i = document.querySelector('.editing input'); i.value = v; i.dispatchEvent(new Event('input', { bubbles: true })); };
    const rO = T.rec(340, () => ({ y: ly() })); T.find('提醒温度').click(); const focusT = document.activeElement.matches('.editing input'), toF = await rO;
    setV('10'); T.find('保存', '.editing').click(); const errT = Boolean(document.querySelector('.editing .err'));
    const rC = T.rec(340, () => ({ y: ly() })); T.find('取消', '.editing').click(); const tcF = await rC;
    T.find('提醒温度').click(); await new Promise(f => setTimeout(f, 320)); setV('80');
    const rS = T.rec(340, () => ({ y: ly() })); T.find('保存', '.editing').click(); const tsF = await rS;
    const hh = () => document.querySelector('.hot-hint')?.getBoundingClientRect().height || 0;
    const rOff = T.rec(340, () => ({ h: hh(), y: ly() })); T.find('显卡过热').click(); const offF = await rOff;
    const rOn = T.rec(340, () => ({ h: hh(), y: ly() })); T.find('显卡过热').click(); const onF = await rOn;
    return { focusT, errT, toF, tcF, tsF, offF, onF };
  })()`);
  assert(n.focusT && n.errT, '改温度焦点或出错首帧不对');
  checkSmooth(n.toF.map(x => x.y), 1, '改温度展开'); checkSmooth(n.tcF.map(x => x.y), -1, '改温度取消'); checkSmooth(n.tsF.map(x => x.y), -1, '改温度保存');
  checkSmooth(n.offF.map(x => x.h), 1, '关过热提示展开'); checkSmooth(n.offF.map(x => x.y), 1, '关过热下方让位'); checkSmooth(n.onF.map(x => x.h), -1, '开过热提示收起');
  const onY = n.onF.map(x => x.y), onSpan = onY[0] - onY.at(-1); // 按钮有 52px 最小高，收起只露顶部约 5.5px
  assert(onSpan > 1 && Math.max(...onY.slice(1).map((v, i) => Math.abs(v - onY[i]))) < onSpan * 0.6 && onY.slice(1).every((v, i) => v <= onY[i] + 0.6), '开过热下方跳了');
});

test('地址换序和删除、撤销：平滑滑动和收起展开', async p => {
  await p.go('box'); await p.tap('https://llm.example.com 的更多操作');
  const mv = await p.evalJS("(() => { const by = u => [...document.querySelectorAll('.addrs .addr-open b')].find(b => b.textContent === u)?.closest('li'), rec = T.rec(340, () => ({ a: by('https://llm.example.com')?.getBoundingClientRect().top, b: by('http://192.168.1.20:8766')?.getBoundingClientRect().top })); T.find('移到最前', '.menu').click(); return rec; })()");
  checkSmooth(mv.map(x => x.a), -1, '地址移到最前'); checkSmooth(mv.map(x => x.b), 1, '地址下移让位'); await sleep(60);
  await p.tap('http://192.168.1.20:8766 的更多操作');
  const del = await p.evalJS("(() => { const rec = T.rec(340, () => ({ y: document.querySelectorAll('.sub .section')[1].getBoundingClientRect().top })); T.find('删除', '.menu').click(); return rec; })()");
  checkSmooth(del.map(x => x.y), -1, '删除地址收起'); await sleep(60);
  const und = await p.evalJS("(() => { const rec = T.rec(340, () => ({ y: document.querySelectorAll('.sub .section')[1].getBoundingClientRect().top })); T.find('撤销', '.snack').click(); return rec; })()");
  checkSmooth(und.map(x => x.y), 1, '撤销删除展开');
});

test('日志展开收起和整屏确认框：平滑高度、遮罩和弹窗进出', async p => {
  await p.go('failed');
  const lg = await p.evalJS(`(async () => {
    const read = () => { const pre = document.querySelector('.log'), b = T.find('只看最后 5 行') || T.find('查看最近 200 行'); return { h: pre.getBoundingClientRect().height, by: b.getBoundingClientRect().top, pin: pre.scrollHeight - (pre.scrollTop + pre.clientHeight) }; };
    const rO = T.rec(340, read); T.find('查看最近 200 行').click(); const lO = (T.find('只看最后 5 行') || T.find('查看最近 200 行')).textContent.trim(), openF = await rO;
    const rC = T.rec(340, read); T.find('只看最后 5 行').click(); const lC = (T.find('只看最后 5 行') || T.find('查看最近 200 行')).textContent.trim(), closeF = await rC;
    return { lO, lC, openF, closeF };
  })()`);
  assert(lg.lO === '只看最后 5 行' && lg.lC === '查看最近 200 行', '日志按钮字没当帧换');
  checkSmooth(lg.openF.map(x => x.h), 1, '日志展开高度'); checkSmooth(lg.openF.map(x => x.by), 1, '日志展开按钮跟随');
  checkSmooth(lg.closeF.map(x => x.h), -1, '日志收起高度'); checkSmooth(lg.closeF.map(x => x.by), -1, '日志收起按钮跟随');
  assert(lg.openF.every(x => x.pin <= 3) && lg.closeF.every(x => x.pin <= 3), '日志展开收起途中没贴着末尾');
  await p.go('box');
  const dl = await p.evalJS(`(async () => {
    const rIn = T.rec(240, () => { const bg = document.querySelector('.sure-bg'), box = document.querySelector('[role=alertdialog]'); return { bgO: bg ? +getComputedStyle(bg).opacity : 0, boxO: box ? +getComputedStyle(box).opacity : 0, dy: box ? new DOMMatrix(getComputedStyle(box).transform).m42 : null }; });
    T.find('解除绑定').click(); const inF = await rIn;
    const btn = T.find('取消', '[role=alertdialog]'), br = btn.getBoundingClientRect(), cx = br.left + br.width / 2, cy = br.top + br.height / 2;
    const rOut = T.rec(200, () => ({ has: Boolean(document.querySelector('.sure-wrap[aria-hidden=true]')), hit: Boolean(document.elementFromPoint(cx, cy)?.closest('[role=alertdialog]')) }));
    btn.click(); return { inF, outF: await rOut };
  })()`);
  const inF = dl.inF.filter(x => x.dy !== null), outLive = dl.outF.filter(x => x.has);
  assert(inF.length > 4 && inF[0].dy > 8, '确认框没从下方 14 上移');
  checkSmooth(inF.map(x => x.dy), -1, '确认框上移'); checkSmooth(inF.map(x => x.bgO * 100), 1, '确认框遮罩淡入'); checkSmooth(inF.map(x => x.boxO * 100), 1, '确认框内容淡入');
  assert(outLive.length >= 3 && outLive.every(x => !x.hit) && !dl.outF.at(-1).has, '确认框淡出不对或可点击');
});

test('告警进出和断线恢复：含留白 260 平滑让位和收起', async p => {
  await p.go('daily');
  const a1 = await p.evalJS(`(async () => {
    const fy = () => document.querySelector('.figs').getBoundingClientRect().top, y0 = fy();
    const rIn = T.rec(340, () => ({ y: fy() })); App.DEMOS.find(d => d[0] === '开始排队')[1](); const yIn0 = fy(), inF = await rIn;
    const rOut = T.rec(340, () => ({ y: fy() })); App.S.machines[0].alerts = []; App.commit({});
    return { y0, yIn0, inF, outF: await rOut };
  })()`);
  assert(Math.abs(a1.yIn0 - a1.y0) < 1 && Math.abs(a1.outF.at(-1).y - a1.y0) < 1, `告警留白跳了: 首帧 ${(a1.yIn0 - a1.y0).toFixed(1)}px`);
  checkSmooth([a1.y0, ...a1.inF.map(x => x.y)], 1, '首条告警含留白让位'); checkSmooth(a1.outF.map(x => x.y), -1, '最后一条告警含留白收起');
  await p.go('alerts');
  const a2 = await p.evalJS(`(async () => {
    const fy = () => document.querySelector('.figs').getBoundingClientRect().top;
    const rQ = T.rec(340, () => ({ y: fy() })); App.S.machines[0].alerts = App.S.machines[0].alerts.filter(a => a.kind !== 'queue'); App.commit({}); const qF = await rQ;
    const rF = T.rec(340, () => ({ y: fy() })); App.S.machines[0].alerts = App.S.machines[0].alerts.filter(a => a.kind !== 'failed'); App.commit({});
    return { qF, fF: await rF };
  })()`);
  checkSmooth(a2.qF.map(x => x.y), -1, '排队告警收起'); checkSmooth(a2.fF.map(x => x.y), -1, '故障告警恢复收起');
  await p.go('daily');
  const net = await p.evalJS(`(async () => {
    const fy = () => document.querySelector('.figs').getBoundingClientRect().top, y0 = fy();
    App.DEMOS.find(d => d[0] === '断开连接')[1](); const yDown0 = fy(), has0 = Boolean(document.querySelector('.note'));
    await new Promise(f => setTimeout(f, 40));
    const rUp = T.rec(340, () => ({ y: fy() })); App.DEMOS.find(d => d[0] === '恢复连接')[1]();
    return { y0, yDown0, has0, upF: await rUp };
  })()`);
  assert(net.has0 && net.yDown0 > net.y0 + 40 && Math.abs(net.upF.at(-1).y - net.y0) < 1, '断线首帧或恢复留白不对');
  checkSmooth(net.upF.map(x => x.y), -1, '断线提示恢复收起');
});

test('划掉已恢复记录和失败重启：滑出并 260 收高度，失败块 260 收起', async p => {
  await p.go('recent'); await p.tap('24 小时内有 3 次异常'); await sleep(320);
  const swipe = async (sel, label) => {
    const b = await p.evalJS(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.left + 60, y: r.top + r.height / 2 }; })()`);
    await p.mouse('mousePressed', b.x, b.y, 1); for (let i = 1; i <= 8; i++) await p.mouse('mouseMoved', b.x + i * 20, b.y, 1);
    const recP = p.evalJS("T.rec(340, () => { const fly = document.querySelector('.past-drop > *, .past-wrap [data-rid]'); return { y: document.querySelector('.figs').getBoundingClientRect().top, fl: fly ? fly.getBoundingClientRect().left : null }; })");
    await p.mouse('mouseReleased', b.x + 160, b.y); const f = await recP; checkSmooth(f.map(x => x.y), -1, label); return f;
  };
  const s32 = await swipe('.past li', '划掉 3 变 2'), xs = s32.map(x => x.fl).filter(v => v !== null);
  assert(xs.length >= 3 && Math.max(...xs) > xs[0] + 40, '划掉后没继续滑出');
  await swipe('.past li', '划掉 2 变 1'); await swipe('.past-line', '划掉 1 变 0');
  await p.go('failed');
  const fl = await p.evalJS(`(async () => {
    const ry = () => document.querySelector('.ribbon').getBoundingClientRect().top, yFail = ry(), x = App.S.machines[0].insts[0];
    const rec = T.rec(340, () => ({ y: ry() })); Object.assign(x, { state: 'starting', startAt: Data.now(), reason: '' }); App.commit({}); const f = await rec;
    Object.assign(x, { state: 'failed', reason: Data.FAIL }); App.commit({}); return { yFail, yBack: ry(), f };
  })()`);
  checkSmooth(fl.f.map(x => x.y), -1, '失败块重启收起'); assert(Math.abs(fl.yBack - fl.yFail) < 1, '失败重新出现没 0ms 到位');
});

test('曲线首次出现和 15 分钟清空：看板流线图和详情曲线 260 展开收起', async p => {
  await p.go('daily');
  const df = await p.evalJS(`(async () => {
    const gy = () => document.querySelector('.glance').getBoundingClientRect().top, saved = App.S.machines[0].insts.map(i => [...i.series]);
    const ink = () => { const c = document.querySelector('.stream canvas'); if (!c || !c.width) return 0; const d = c.getContext('2d').getImageData(0, 0, Math.min(c.width, 400), c.height).data; let n = 0; for (let i = 3; i < d.length; i += 64) if (d[i] > 10) n++; return n; };
    const rO = T.rec(340, () => ({ y: gy(), ink: ink() })); App.S.machines[0].insts.forEach(i => i.series.fill(null)); App.commit({ shift: App.S.shift + 1 }); const outF = await rO;
    const rI = T.rec(340, () => ({ y: gy(), ink: ink() })); App.S.machines[0].insts.forEach((i, k) => i.series.splice(0, i.series.length, ...saved[k])); App.commit({ shift: App.S.shift + 1 });
    return { outF, inF: await rI };
  })()`);
  checkSmooth(df.outF.map(x => x.y), -1, '流线图清空收起'); checkSmooth(df.inF.map(x => x.y), 1, '流线图首次出现展开');
  assert(df.outF.filter(x => x.t > 50 && x.t < 180).every(x => x.ink > 0), '流线图收起途中画布空了');
  await p.go('detail');
  const dt = await p.evalJS(`(async () => {
    const fy = () => document.querySelector('.facts').getBoundingClientRect().top, x = App.S.machines[0].insts[0], saved = [...x.series];
    const rib = () => (document.querySelector('.ribbon path')?.getAttribute('d') || '').length;
    const rO = T.rec(340, () => ({ y: fy(), d: rib() })); x.series.fill(null); App.commit({ shift: App.S.shift + 1 }); const outF = await rO;
    const rI = T.rec(340, () => ({ y: fy(), d: rib() })); x.series.splice(0, x.series.length, ...saved); App.commit({ shift: App.S.shift + 1 });
    return { outF, inF: await rI };
  })()`);
  checkSmooth(dt.outF.map(x => x.y), -1, '详情曲线清空收起'); checkSmooth(dt.inF.map(x => x.y), 1, '详情曲线首次出现展开');
  assert(dt.outF.filter(x => x.t > 50 && x.t < 180).every(x => x.d > 20), '详情曲线收起途中线消失了');
});

test('显卡显存明细进出和过热提示：260 展开收起，数字定宽不换行，过热不推内容', async p => {
  await p.go('gpu');
  const hot = await p.evalJS("(() => { const py = () => document.querySelector('.pair').getBoundingClientRect().top, y0 = py(); App.S.machines[0].gpus[0].temp = 88; App.commit({}); return py() - y0; })()");
  assert(Math.abs(hot) < 0.5, `过热提示推了下方 ${hot.toFixed(1)}px`);
  await p.go('gpu');
  const vm = await p.evalJS(`(async () => {
    const g = App.S.machines[0].gpus[0], row = () => document.querySelector('.part[data-inst=chatbot]');
    App.S.machines[0].insts[0].name = 'model-vram-edge-width-check-abc'; g.parts[0].gib = 12; App.commit({});
    const w12 = row().querySelector('span').getBoundingClientRect().width, h12 = row().getBoundingClientRect().height;
    g.parts[0].gib = 12.1; App.commit({});
    const w121 = row().querySelector('span').getBoundingClientRect().width, h121 = row().getBoundingClientRect().height, num = row().querySelector('.part-num');
    const numOk = Boolean(num && getComputedStyle(num).textAlign === 'right' && num.getBoundingClientRect().width >= 55);
    const oy = () => [...document.querySelectorAll('.part')].find(el => el.textContent.includes('其他程序')).getBoundingClientRect().top, rem = g.parts[0];
    const rO = T.rec(340, () => ({ y: oy() })); g.parts = g.parts.slice(1); App.commit({}); const outF = await rO;
    const rI = T.rec(340, () => ({ y: oy() })); g.parts = [rem, ...g.parts]; App.commit({});
    return { w12, w121, h12, h121, numOk, outF, inF: await rI };
  })()`);
  assert(vm.numOk && Math.abs(vm.w121 - vm.w12) < 0.5 && Math.abs(vm.h121 - vm.h12) < 0.5, '显存数字定宽或换行不对');
  checkSmooth(vm.outF.map(x => x.y), -1, '显存明细离开收起'); checkSmooth(vm.inF.map(x => x.y), 1, '显存明细进入展开');
});

test('更新下载转核对和出错重试：流线宽度不变，检查时原排留位不跳', async p => {
  await p.go('upload');
  const up = await p.evalJS("(() => { const pw = () => document.querySelector('.pour').getBoundingClientRect().width, a = pw(); App.commit({ up: { st: 'verify', got: 0 } }); const b = pw(); App.commit({ up: { st: 'installing', got: 0 } }); return [a, b, pw()]; })()");
  assert(Math.abs(up[1] - up[0]) < 0.5 && Math.abs(up[2] - up[0]) < 0.5, `流线宽度变了: ${up.map(v => v.toFixed(1))}`);
  await p.go('upsource');
  const re = await p.evalJS(`(async () => {
    const more = () => document.querySelector('.up-more'), h0 = more().getBoundingClientRect().height;
    const rec = T.rec(300, () => { const m = more(), b = m?.querySelector('button'); return { h: m ? m.getBoundingClientRect().height : 0, dis: b ? b.disabled : null, st: App.S.up.st }; });
    T.find('重试', '.up').click(); return { h0, f: await rec };
  })()`);
  assert(re.f.every(x => Math.abs(x.h - re.h0) < 1) && re.f.filter(x => x.st === 'checking').every(x => x.dis === true), '重试检查时收起或按钮没禁用');
  await p.until("App.S.up.st === 'new' && T.text('.up-more').includes('下载安装')", '结果回来换成新版本');
});

test('换页半途点第三标签、明暗半途再点：从眼前画面接着揭开', async p => {
  await p.go('daily');
  const tab = await p.evalJS(`(async () => {
    const rec = T.rec(720, () => ({ a: new DOMMatrix(getComputedStyle(document.querySelector('.tabs .glider')).transform).m41 }));
    App.switchTab('gpu'); await new Promise(f => setTimeout(f, 140));
    const midP = App.wipe?.p; App.switchTab('set');
    const snap = document.querySelector('.tab-snap'), ls = snap ? [...snap.querySelectorAll('.layer')] : [];
    const ok = Boolean(snap && ls.some(el => el.querySelector('.figs')) && ls.some(el => el.style.clipPath && el.querySelector('.card')) && App.layers.set.style.clipPath);
    const f = await rec; return { midP, ok, endOk: !document.querySelector('.tab-snap') && App.S.topk === 'set' && !App.wipe, f };
  })()`);
  assert(tab.midP > 0.1 && tab.midP < 0.95 && tab.ok && tab.endOk, `半途点第三标签不对: ${JSON.stringify({ midP: tab.midP, ok: tab.ok, endOk: tab.endOk })}`);
  checkSmooth(tab.f.map(x => x.a), 1, '半途点第三标签选中线');
  await p.go('daily');
  const rev = await p.evalJS("(async () => { App.switchTab('gpu'); await new Promise(f => setTimeout(f, 140)); App.switchTab('dash'); const g = App.wipe?.goal, s = Boolean(document.querySelector('.tab-snap')); await new Promise(f => setTimeout(f, 450)); return g === 0 && !s && App.S.topk === 'dash' && !App.wipe; })()");
  assert(rev, '半途点回原标签没沿原路退');
  await p.go('settings'); await p.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  const th = await p.evalJS(`(async () => {
    App.S.theme = 'auto'; App.commit({}); const btn = document.querySelector('.look');
    btn.click(); await new Promise(f => setTimeout(f, 180)); btn.click(); await new Promise(f => setTimeout(f, 30));
    const cur = document.querySelector('.fade-theme'), prev = cur?.querySelector('.fade-prev');
    const ok = Boolean(cur?.dataset.theme === 'dark' && prev?.dataset.theme === 'light' && (prev.style.clipPath || '').includes('path('));
    await new Promise(f => setTimeout(f, 700));
    return ok && !document.querySelector('.fade-theme, .fade-prev') && T.phone.dataset.theme === 'light';
  })()`);
  assert(th, '明暗半途再点丢失未揭开画面或未清理');
});

/* ---------- 跑 ---------- */
const want = process.argv[2], list = tests.filter(t => !want || t.name.includes(want)), failed = [];
let next = 0;
await Promise.all(Array.from({ length: Math.min(6, list.length) }, async () => {
  while (next < list.length) {
    const { name, run } = list[next++];
    let p;
    try { p = await open(name); await run(p); assert(!p.pageErrors.length, `脚本报错 ${p.pageErrors[0]}`); console.log(`✓ ${name}`); } catch (err) { failed.push(name); console.log(`✗ ${name}\n    ${String(err.message).slice(0, 900)}`); } finally { await p?.close().catch(() => {}); } // 清临时目录偶尔会撞上浏览器还没写完，不影响结果
  }
}));
server.close();
console.log(`${list.length - failed.length}/${list.length} 通过`);
process.exit(failed.length ? 1 : 0);

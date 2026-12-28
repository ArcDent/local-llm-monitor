// 手机样式稿自动化检查与截图采集：版面（360/390/430 × 1/1.3）、术语、交互路径、四标签动效与控制台零报错。
// 用法：node prototype/mobile/tests/verify.mjs [过滤词]
// 截图：SHOTS_DIR=/path/to/dir node prototype/mobile/tests/verify.mjs
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTest, openPage, sleep } from '../../tests/browser.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.woff2': 'font/woff2' };
const server = http.createServer((req, res) => {
  const file = path.join(root, path.normalize(decodeURIComponent(req.url.split('?')[0])));
  if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${server.address().port}`;
const tests = [], test = (name, run) => tests.push({ name, run });
const assert = (ok, text) => { if (!ok) throw new Error(text); };

const HELPERS = `
window.T = {
  phone: document.getElementById('phone'),
  shown(el) { const r = el.getBoundingClientRect(), s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && !el.closest('[hidden], .ghost, .swap-ghost, .rest, [aria-hidden=true]'); },
  find(text, scope) { const box = scope ? document.querySelector(scope) : T.phone; const all = [...box.querySelectorAll('button, [role=switch], input')].filter(T.shown), name = el => (el.getAttribute('aria-label') || el.textContent).trim(); return all.find(el => name(el) === text) || all.find(el => name(el).includes(text)); },
  spot(text, scope) { const el = T.find(text, scope); if (!el) return null; el.scrollIntoView({ block: 'center' }); let r = el.getBoundingClientRect(); const dock = T.phone.querySelector('.dock:not([hidden])'), layer = el.closest('.layer'); if (dock && layer) { const over = r.bottom - dock.getBoundingClientRect().top + 10; if (over > 0) layer.scrollTop += over; r = el.getBoundingClientRect(); } const x = r.left + r.width / 2, y = r.top + r.height / 2, hit = document.elementFromPoint(x, y); return { x, y, hit: Boolean(hit && (el === hit || el.contains(hit) || hit.contains(el))), off: el.disabled, by: hit && hit.outerHTML.slice(0, 90) }; },
  text(q) { return [...T.phone.querySelectorAll(q)].filter(T.shown).map(el => el.textContent).join('|'); },
  gaps() {
    const layer = [...T.phone.querySelectorAll('.layer:not(.rest)')].at(-1); if (!layer) return [];
    const box = layer.getBoundingClientRect(), off = layer.scrollTop - box.top, lines = [], ink = [];
    for (const el of layer.querySelectorAll('*')) {
      const r = el.getBoundingClientRect(), s = getComputedStyle(el); if (!r.width || s.visibility === 'hidden') continue;
      const wide = r.width > box.width * .6 && !el.matches('input, select, .btn, .note, .mexp, .est-bar, .step-box, .param-drawer, .diff-panel, .task-strip');
      if (wide && parseFloat(s.borderTopWidth) > 0 && s.borderTopStyle !== 'none') lines.push(r.top + off);
      if (wide && parseFloat(s.borderBottomWidth) > 0 && s.borderBottomStyle !== 'none') lines.push(r.bottom + off);
      if (el.matches('svg, canvas, input, select, .btn, .switch, .track, i') || [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())) ink.push([r.top + off, r.bottom + off]);
    }
    lines.sort((a, b) => a - b); const bad = [];
    for (let i = 1; i < lines.length; i++) { const a = lines[i - 1], b = lines[i]; if (b - a > 6 && !ink.some(([t, u]) => u > a + 2 && t < b - 2)) bad.push(Math.round(a) + '-' + Math.round(b)); }
    return bad;
  },
}; 0`;

async function open() {
  const t = await startTest(), p = await openPage(t.browser, base, os.tmpdir(), 60);
  await p.setVP(1280, 940);
  p.close = t.close;
  p.go = async (scene, extra = '') => { const th = extra.includes('theme=') ? '' : '&theme=light'; await p.nav(`mobile/index.html?frozen&scene=${scene}${th}${extra}`); await p.evalJS(HELPERS); await sleep(80); };
  p.mouse = (type, x, y, buttons = 0) => p.call('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', buttons, clickCount: 1 });
  p.tap = async (text, scope) => {
    await p.evalJS('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(0))))');
    const s = await p.evalJS(`T.spot(${JSON.stringify(text)}, ${JSON.stringify(scope || null)})`);
    assert(s, `找不到「${text}」`); assert(s.hit, `「${text}」点不到，被 ${s.by} 挡着`); assert(!s.off, `「${text}」是禁用的`);
    await p.mouse('mousePressed', s.x, s.y, 1); await p.mouse('mouseReleased', s.x, s.y);
  };
  p.type = (q, text) => p.evalJS(`(() => { const el = document.querySelector(${JSON.stringify(q)}); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  p.text = q => p.evalJS(`T.text(${JSON.stringify(q)})`);
  p.has = async (q, want, why) => { const got = await p.text(q); assert(got.includes(want), `${why || q}：要有「${want}」，实际是「${got.slice(0, 140)}」`); };
  p.shotPhone = async outPath => {
    const r = await p.evalJS('(() => { const b = T.phone.getBoundingClientRect(); return { x: b.left, y: b.top, width: b.width, height: b.height }; })()');
    const { data } = await p.call('Page.captureScreenshot', { format: 'png', clip: { ...r, scale: 2 } });
    fs.writeFileSync(outPath, Buffer.from(data, 'base64'));
  };
  return p;
}

/* ---------- 1. 全场景版面与术语检查（360 / 390 / 430 × 1 / 1.3） ---------- */
for (const w of [360, 390, 430]) for (const fsScale of [1, 1.3]) test(`版面与术语 ${w} 宽 ${fsScale} 倍字号`, async p => {
  await p.go('daily', `&w=${w}&fs=${fsScale}`);
  const bad = await p.evalJS(`(async () => {
    const bad = [], box = T.phone.getBoundingClientRect();
    for (const { id } of Data.SCENES) {
      App.load(id); await new Promise(r => setTimeout(r, 35));
      if (T.phone.scrollWidth > T.phone.clientWidth) bad.push(id + ' 整屏横向溢出');
      const layer = [...T.phone.querySelectorAll('.layer:not(.rest)')].at(-1);
      if (layer && layer.scrollWidth > layer.clientWidth + 1) bad.push(id + ' 内容横向溢出 ' + (layer.scrollWidth - layer.clientWidth));
      for (const el of T.phone.querySelectorAll('button, p, b, span, h1, h2, dd, dt, small, li, input, select, pre')) {
        if (!T.shown(el) || el.closest('svg')) continue;
        const r = el.getBoundingClientRect();
        if (r.right > box.right + 1.5 || r.left < box.left - 1.5) if (!el.matches('.inst-open')) bad.push(id + ' 超出屏幕 ' + el.className + ':' + el.textContent.slice(0, 14));
        if (el.tagName === 'BUTTON') {
          if (r.height < 43.5 || r.width < 43.5) bad.push(id + ' 按钮太小 ' + (el.getAttribute('aria-label') || el.textContent).slice(0, 16) + ' ' + r.width.toFixed(0) + 'x' + r.height.toFixed(0));
        }
      }
      const txt = T.phone.textContent;
      if (/object Object|undefined|NaN/.test(txt)) bad.push(id + ' 露出了代码里的字');
      if (txt.includes('本机')) bad.push(id + ' 手机界面出现了禁词「本机」');
      if (layer) bad.push(...T.gaps().map(g => id + ' 两条线夹空行 ' + g));
      if (layer) {
        layer.scrollTop = 1e6; await new Promise(r => requestAnimationFrame(r));
        const dock = T.phone.querySelector('.dock:not([hidden])');
        const dockR = dock && getComputedStyle(dock).display !== 'none' ? dock.getBoundingClientRect() : null;
        const visibleDock = dockR && dockR.top < box.bottom - 5;
        const last = [...layer.querySelectorAll('button, p, dd, li, span')].filter(T.shown).reduce((n, el) => Math.max(n, el.getBoundingClientRect().bottom), 0);
        if (visibleDock && last > dockR.top + 1) bad.push(id + ' 最后一行被悬浮栏挡住 ' + (last - dockR.top).toFixed(0));
      }
    }
    return [...new Set(bad)];
  })()`);
  assert(!bad.length, bad.slice(0, 14).join('；'));
});

/* ---------- 2. 需求一：运行中模型色块与聚焦联动 ---------- */
test('需求一：流线右侧色块替代刻度支架，聚焦联动指标与拼块菜单', async p => {
  await p.go('daily');
  const blocks = await p.evalJS("[...document.querySelectorAll('.mblock')].map(el => el.textContent)");
  assert(blocks.length === 3 && blocks[0].includes('chatbot') && blocks[1].includes('coder'), `色块不对：${JSON.stringify(blocks)}`);
  await p.tap('chatbot，46 tok/s，点按聚焦');
  await sleep(260);
  await p.has('.focus-pill', '只看 chatbot');
  assert(await p.evalJS("document.querySelector('.mblock.on').textContent.includes('chatbot') && document.querySelectorAll('.mblock.dim').length === 2"), '聚焦态色块样式不对');
  await p.has('.mcell-k', '整卡');
  await p.tap('只看 chatbot');
  await sleep(220);
  assert(await p.evalJS("!document.querySelector('.focus-pill')"), '未取消聚焦');
  // 20 实例场景：紧凑色块拼块 + 弹出完整运行中模型菜单
  await p.go('crowd');
  assert(await p.evalJS("Boolean(document.querySelector('.mblock-pack')) && document.querySelector('.pack-tile.more').textContent.startsWith('+')"), '多实例未切换紧凑拼块');
  await p.tap('正在运行的');
  await sleep(240);
  await p.has('.menu', 'gpt-oss-20b');
});

/* ---------- 3. 需求二：可自选 13 项指标与展开详图 ---------- */
test('需求二：自选指标预设、单选、全隐藏无双线空行与展开详图', async p => {
  await p.go('daily');
  assert(await p.evalJS("document.querySelectorAll('.mcell').length === 6"), '默认不是 6 项指标');
  await p.tap('选择指标');
  await sleep(320);
  await p.tap('全选 13');
  await sleep(120);
  assert(await p.evalJS("document.querySelectorAll('.mcell').length === 13"), '全选后不是 13 项');
  await p.tap('全部隐藏');
  await sleep(120);
  assert(await p.evalJS("document.querySelectorAll('.mcell').length === 0 && T.gaps().length === 0"), '全隐藏后有双线空行或残留小图');
  await p.tap('常用 6');
  await p.tap('完成');
  await sleep(320);
  await p.tap('KV 缓存占用');
  await sleep(320);
  await p.has('.mexp', '含留着复用的提示缓存');
  await p.tap('1h');
  assert(await p.evalJS("App.S.range === '1h'"), '时间范围未切换');
});

/* ---------- 4. 需求三：四标签切换、开启生产、改端口与统一端口 ---------- */
test('需求三：四标签切换且四种揭开轮廓互不相同', async p => {
  await p.go('daily');
  const shapes = await p.evalJS(`(() => {
    const out = {};
    for (const [from, to] of [['set','dash'],['dash','ops'],['ops','gpu'],['gpu','set']]) {
      App.load('daily');
      if (from !== 'dash') { App.switchTab(from); Motion.finishAll(); }
      App.switchTab(to); App.wipe.set(.5);
      const xs = T.phone.querySelector('.edge path').getAttribute('d').match(/[ML][\\d.-]+ [\\d.-]+/g).map(s => +s.slice(1).split(' ')[0]);
      out[to] = Math.round(Math.max(...xs) - Math.min(...xs)) + '-' + new Set(xs.map(x => Math.round(x))).size;
      Motion.finishAll();
    }
    return out;
  })()`);
  assert(new Set(Object.values(shapes)).size === 4, `四个一级页揭开轮廓有重复：${JSON.stringify(shapes)}`);
});

test('需求三：开启生产自定义端口并创建新实例', async p => {
  await p.go('launch');
  await p.tap('指定地址与端口');
  await sleep(300);
  await p.type('.port-pair input[inputmode=numeric]', '18088');
  await p.tap('开启生产', '.dock');
  await sleep(300);
  assert(await p.evalJS("Boolean(App.S.detail) && App.S.machines[0].insts.some(i => i.port === 18088)"), '新实例未按指定端口创建');
});

test('需求三：实例详情改端口变身两行保存条、端口冲突一键换回环端口', async p => {
  await p.go('detail');
  await p.tap('改端口');
  await sleep(360);
  assert(await p.evalJS("App.S.detailTab === 'cfg'"), '未切到配置页');
  await p.type('[data-port-input]', '8099');
  await sleep(300);
  assert(await p.evalJS("Boolean(document.querySelector('.save-dock'))"), '未变形为两行保存条');
  await p.tap('保存并重启', '.dock');
  await sleep(300);
  assert(await p.evalJS("App.S.machines[0].insts[0].port === 8099"), '端口未保存');
  // 端口冲突一键换空闲端口
  await p.go('detail_portbad');
  await p.tap('换回环空闲端口并启动');
  await sleep(240);
  await p.tap('更换并启动', '[role=alertdialog]');
  await sleep(240);
  assert(await p.evalJS("App.S.machines[0].insts[0].host === '127.0.0.1' && App.S.machines[0].insts[0].port !== 8081"), '未换到回环空闲端口');
});

test('需求三：统一端口冲突识别接过地址、Strata 准备与权限降级', async p => {
  await p.go('entry');
  await p.type('input[placeholder="100.64.0.10:8200"]', '100.64.0.10:8081');
  await sleep(100);
  await p.has('.note', '由统一端口接过这个地址');
  await p.go('models');
  await p.tap('开始准备');
  await sleep(420);
  assert(await p.evalJS("App.S.sub?.kind === 'tasks' && App.S.machines[0].tasks[0].kind === 'prepare'"), 'Strata 准备未生成任务');
  await p.go('operate_key');
  await p.has('.note', '需要「完全」权限');
  assert(await p.evalJS("T.find('开启生产').disabled"), '看和启停密钥下开启生产未禁用');
});

test('动效与退路：关闭动效零残留，左缘返回手势同步缩放悬浮栏', async p => {
  await p.go('daily', '&motion=off');
  await p.evalJS("App.switchTab('ops')");
  assert(await p.evalJS("!App.wipe && App.S.topk === 'ops' && !App.S.under"), '关闭动效后仍残留动画');
  // 从开启生产左缘拖回：Dock 宽度应随进度在 350 和 312 之间连续过渡
  await p.go('launch');
  const b = await p.evalJS('(() => { const r = T.phone.getBoundingClientRect(); return { x: r.left, y: r.top, w0: T.phone.querySelector(".dock").offsetWidth }; })()');
  await p.mouse('mouseMoved', b.x + 8, b.y + 420);
  await p.mouse('mousePressed', b.x + 8, b.y + 420, 1);
  for (let i = 1; i <= 8; i++) { await p.mouse('mouseMoved', b.x + 8 + i * 16, b.y + 420, 1); await sleep(20); }
  const midW = await p.evalJS('T.phone.querySelector(".dock").offsetWidth');
  await p.mouse('mouseMoved', b.x + 220, b.y + 420, 1);
  await p.mouse('mouseReleased', b.x + 220, b.y + 420);
  await sleep(480);
  const endW = await p.evalJS('T.phone.querySelector(".dock").offsetWidth');
  assert(midW < b.w0 && midW > 312, `跟手返回途中悬浮栏未插值缩放：start=${b.w0}, mid=${midW}, end=${endW}`);
  assert(Math.abs(endW - 312) <= 2 && await p.evalJS("!App.S.sub"), `松手未回到 312 药丸：end=${endW}`);
});

/* ---------- 5. 可选截图输出 ---------- */
if (process.env.SHOTS_DIR) {
  test('导出核心画面截图供肉眼复核', async p => {
    const dir = process.env.SHOTS_DIR;
    fs.mkdirSync(dir, { recursive: true });
    const shots = [
      ['01_daily_dark_390.png', 'daily', '&theme=dark&w=390&fs=1'],
      ['02_daily_light_390.png', 'daily', '&theme=light&w=390&fs=1'],
      ['03_focus_dark_390.png', 'focus', '&theme=dark&w=390&fs=1'],
      ['04_allmetrics_dark_390.png', 'allmetrics', '&theme=dark&w=390&fs=1'],
      ['05_crowd_dark_360_big.png', 'crowd', '&theme=dark&w=360&fs=1.3'],
      ['06_ops_dark_390.png', 'ops', '&theme=dark&w=390&fs=1'],
      ['07_launch_dark_390.png', 'launch', '&theme=dark&w=390&fs=1'],
      ['08_detail_over_dark_390.png', 'detail', '&theme=dark&w=390&fs=1'],
      ['09_entry_dark_390.png', 'entry', '&theme=dark&w=390&fs=1'],
      ['10_models_strata_dark_390.png', 'models', '&theme=dark&w=390&fs=1'],
      ['11_detail_portbad_dark_390.png', 'detail_portbad', '&theme=dark&w=390&fs=1'],
      ['12_gpu_dark_390.png', 'gpu', '&theme=dark&w=390&fs=1'],
    ];
    for (const [file, scene, extra] of shots) {
      await p.go(scene, extra);
      await sleep(180);
      await p.shotPhone(path.join(dir, file));
    }
    // 额外截一张 360px × 1.3x 配置脏状态两行保存条
    await p.go('detail_cfg', '&theme=dark&w=360&fs=1.3');
    await p.type('[data-port-input]', '8099');
    await sleep(320);
    await p.shotPhone(path.join(dir, '13_detail_cfg_savebar_360_big.png'));
  });
}

/* ---------- 并发执行 ---------- */
const filter = process.argv[2] || '';
const runList = tests.filter(t => !filter || t.name.includes(filter));
let ok = 0, fail = 0;
const pool = 4;
let cursor = 0;
async function worker() {
  while (cursor < runList.length) {
    const item = runList[cursor++];
    const p = await open();
    try {
      await item.run(p);
      assert(!p.pageErrors.length, `控制台报错：${p.pageErrors.join(' | ')}`);
      ok++;
      console.log(`✓ ${item.name}`);
    } catch (err) {
      fail++;
      console.error(`✗ ${item.name}\n  ${err.message}`);
    } finally {
      await p.close();
    }
  }
}
await Promise.all(Array.from({ length: Math.min(pool, runList.length) }, worker));
server.close();
console.log(`\n共 ${runList.length} 项：${ok} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);

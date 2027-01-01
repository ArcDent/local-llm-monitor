// node prototype/mobile/tests/verify.mjs，设置 SHOTS_DIR 另存审阅图。
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { startTest, openPage } from '../../tests/browser.mjs';
import { kit, flows, jumps, layout } from './walk.mjs';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const css = fs.readFileSync(path.join(root, 'mobile/style.css'), 'utf8');
const problems = [];
const report = (name, bad, note = '') => { console.log(`${bad.length ? '✗' : '✓'} ${name}${note}`); for (const b of bad) console.log('  ' + b); problems.push(...bad); };

/** 文字对比度不低于 4.5，十二种模型颜色逐一算。 */
function contrast() {
  const lum = c => c.map(v => v / 255).map(v => (v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)).reduce((s, v, i) => s + v * [.2126, .7152, .0722][i], .05);
  const ratio = (a, b) => Math.max(lum(a), lum(b)) / Math.min(lum(a), lum(b)), mix = (a, b, p) => a.map((v, i) => v + (b[i] - v) * p);
  const bad = []; let min = 99;
  for (const dark of [false, true]) {
    const c = name => css.match(new RegExp(`--${name}: light-dark\\(#(\\w+), #(\\w+)\\)`))[dark ? 2 : 1].match(/../g).map(v => parseInt(v, 16)), card = c('surface-elevated');
    const pairs = [
      ['次按钮在页面上', c('accent'), mix(c('page'), c('accent'), .13)], ['次按钮在组底上', c('accent'), c('badge-accent-bg')], ['主按钮', c('on-primary'), c('ink')],
      ['危险按钮', c('on-danger'), c('bad')], ['停止', c('bad-fg'), c('badge-bad-bg')], ['重启', c('ink'), mix(card, c('ink'), .08)], ['提醒', c('warn-fg'), mix(card, c('warn'), .2)],
      ...['well', 'surface-elevated', 'page', 'banner-bad-bg', 'banner-warn-bg'].map(k => [`次要文字在 ${k}`, c('soft'), c(k)]), ['辅助文字', c('muted'), c('well')],
      ...Array.from({ length: 12 }, (_, i) => [`筛选格 c${i + 1}`, c('soft'), mix(card, c(`c${i + 1}`), .14)]),
    ];
    for (const [name, a, b] of pairs) { const r = ratio(a, b); min = Math.min(min, r); if (r < 4.5) bad.push(`${dark ? '深色' : '浅色'} ${name} 对比度 ${r.toFixed(2)}`); }
  }
  report('文字对比度', bad, `，最低 ${min.toFixed(2)}`);
}

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.woff2': 'font/woff2' };
const server = http.createServer((req, res) => {
  const file = path.join(root, path.normalize(decodeURIComponent(req.url.split('?')[0]))), type = TYPES[path.extname(file)];
  if (!file.startsWith(root + path.sep) || !type || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': type }); fs.createReadStream(file).pipe(res);
});

async function verify() {
  contrast();
  await new Promise((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done); });
  const base = `http://127.0.0.1:${server.address().port}`;
  // 走查单独用一个浏览器：页面在后台时样式稿会收起撤销提示，和别的页面挤在一起就测不到。
  const [t, solo] = await Promise.all([startTest(), startTest()]);
  for (const { browser } of [t, solo]) browser.on('Runtime.consoleAPICalled', e => { if (e.type === 'error') problems.push('控制台报错 ' + e.args.map(a => a.value || a.description).join(' ')); });
  const open = async (dpr = 1, { browser } = t) => {
    const p = await openPage(browser, base, null, 0);
    await p.setVP(1200, 950, false, dpr); await p.nav('mobile/index.html?test');
    if (!await p.evalJS(`document.fonts.load('600 16px Hanken').then(f => f.length > 0 && !!window.App && !!window.Clock)`)) throw Error(`页面没起来 ${p.pageErrors.join('\n')}`);
    return p;
  };
  const errors = p => p.pageErrors.map(e => `页面报错 ${e.split('\n').slice(0, 3).join(' ← ')}`);
  try {
    const sizes = [[360, 1], [390, 1], [430, 1], [360, 1.3], [390, 1.3], [430, 1.3]];
    await Promise.all([
      ...sizes.map(async ([w, fs]) => {
        const p = await open(), ids = await p.evalJS('Data.SCENES.map(s => s.id)'), bad = [];
        for (const theme of ['light', 'dark']) {
          const found = await p.evalJS(`(${layout})(${JSON.stringify(ids)}, ${w}, ${fs}, '${theme}')`);
          for (const [id, list] of Object.entries(found)) for (const s of list) bad.push(`${theme} ${id}：${s}`);
        }
        report(`版面 ${w} 宽 ${fs} 倍字号`, [...bad, ...errors(p)], `，${ids.length * 2} 个画面`);
      }),
      (async () => { const p = await open(2, solo), r = await p.evalJS(`(${kit})(), (${flows})()`); report('交互走查', [...r.failed, ...errors(p)], `，${r.passed} 条断言`); })(),
      (async () => { const p = await open(2), r = await p.evalJS(`(${kit})(), (${jumps})()`); report('逐帧跳动', [...r, ...errors(p)]); })(),
    ]);
    if (process.env.SHOTS_DIR) {
      fs.mkdirSync(process.env.SHOTS_DIR, { recursive: true });
      const p = await open(2), ids = await p.evalJS('Data.SCENES.map(s => s.id)');
      for (const theme of ['light', 'dark']) for (const id of ids) {
        const clip = await p.evalJS(`(() => { Clock.reset('${id}', { w: 390, fs: 1, theme: '${theme}' }); Clock.advanceTo(900); const r = document.querySelector('#phone').getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, scale: 1 }; })()`);
        const { data } = await p.call('Page.captureScreenshot', { format: 'png', clip }); fs.writeFileSync(path.join(process.env.SHOTS_DIR, `${id}_${theme}.png`), Buffer.from(data, 'base64'));
      }
      console.log(`审阅图 ${ids.length * 2} 张`);
    }
  } finally { await Promise.all([t.close(), solo.close()]); }
}
try { await verify(); console.log(problems.length ? `没通过，${problems.length} 处` : '全部通过'); process.exitCode = problems.length ? 1 : 0; } catch (e) { console.error(e.stack); process.exitCode = 1; } finally { server.close(); }

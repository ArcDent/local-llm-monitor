import fs from 'node:fs';
import path from 'node:path';
import { startTest, sleep, outputDir } from './browser.mjs';
const args = process.argv.slice(2);
const getArg = (name, def) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
};
const demos = getArg('demos', 'flow,cells,sum,lines').split(',').filter(Boolean);
if (!demos.every(d => ['flow','cells','sum','lines'].includes(d))) throw Error('Unknown demo');
const outDir = getArg('out', outputDir('boards'));
const fullMode = args.includes('--full');
fs.mkdirSync(outDir, { recursive: true });
async function captureCase(browser, baseUrl, demo, spec) {
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  const call = (method, params = {}) => browser.send(method, params, sessionId);

  const errors = [];
  const offConsole = browser.on('Runtime.consoleAPICalled', (p, sid) => {
    if (sid === sessionId && p.type === 'error') {
      errors.push('console.error: ' + p.args.map(a => a.value ?? a.description ?? '').join(' '));
    }
  });
  const offEx = browser.on('Runtime.exceptionThrown', (p, sid) => {
    if (sid === sessionId) {
      errors.push('exception: ' + (p.exceptionDetails?.exception?.description || p.exceptionDetails?.text));
    }
  });

  await call('Page.enable');
  await call('Runtime.enable');
  await call('DOM.enable');
  await call('Emulation.setDeviceMetricsOverride', {
    width: spec.w,
    height: spec.h,
    deviceScaleFactor: spec.dpr || 2,
    mobile: spec.w < 700,
  });
  if (spec.reducedMotion) {
    await call('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
  } else if (spec.theme === 'dark' || spec.theme === 'light') {
    await call('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: spec.theme }],
    });
  }

  const qs = new URLSearchParams();
  if (!spec.keepDemo) qs.set('nodemo', '1');
  if (spec.scene) qs.set('scene', spec.scene);
  if (spec.theme) qs.set('theme', spec.theme);
  if (spec.range) qs.set('range', spec.range);
  if (spec.focus) qs.set('focus', spec.focus);
  const url = `${baseUrl}/${demo}/index.html?${qs.toString()}`;

  const loaded = new Promise(res => {
    const off = browser.on('Page.loadEventFired', (_, sid) => {
      if (sid === sessionId) { off(); res(); }
    });
  });
  await call('Page.navigate', { url });
  await loaded;
  await call('Runtime.evaluate', { expression: 'document.fonts.ready', awaitPromise: true });
  await sleep(450);

  if (spec.action) {
    await call('Runtime.evaluate', { expression: spec.action, awaitPromise: true });
    await sleep(350);
  }

  // Run automated layout & sanity checks
  const evalRes = await call('Runtime.evaluate', {
    returnByValue: true,
    expression: `(() => {
      const doc = document.documentElement;
      const body = document.body;
      const horizOverflow = doc.scrollWidth - window.innerWidth;
      const pageHeight = doc.scrollHeight;
      const viewportHeight = window.innerHeight;
      const title = document.title;
      const textLen = (body.innerText || '').trim().length;
      const brokenImgs = [...document.querySelectorAll('img')].filter(i => !i.complete || i.naturalWidth === 0).length;
      const zeroSizeCanvas = [...document.querySelectorAll('canvas')].filter(c => {
        const s = getComputedStyle(c);
        return s.display !== 'none' && s.visibility !== 'hidden' && !c.closest('[hidden]') && (c.clientWidth === 0 || c.clientHeight === 0);
      }).length;
      const clippedTexts = [];
      for (const el of document.querySelectorAll('button, a, th, h1, h2, h3')) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && r.right > window.innerWidth + 2) {
          clippedTexts.push(el.textContent.trim().slice(0, 24));
        }
      }
      return { horizOverflow, pageHeight, viewportHeight, title, textLen, brokenImgs, zeroSizeCanvas, clippedTexts: clippedTexts.slice(0, 8) };
    })()`,
  });
  const metrics = evalRes.result?.value || {};

  const shotPath = path.join(outDir, `${demo}-${spec.name}.png`);
  const { data } = await call('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: Boolean(spec.fullPage),
  });
  fs.writeFileSync(shotPath, Buffer.from(data, 'base64'));

  offConsole();
  offEx();
  await browser.send('Target.closeTarget', { targetId });
  return { demo, case: spec.name, shotPath, errors, metrics };
}

const BASELINE_CASES = [
  { name: 'desktop-light', w: 1440, h: 900, theme: 'light', scene: 'normal', fullPage: true },
  { name: 'desktop-dark', w: 1440, h: 900, theme: 'dark', scene: 'normal', fullPage: false },
  { name: 'many-12', w: 1440, h: 900, theme: 'light', scene: 'many', fullPage: true },
  { name: 'mobile-light', w: 390, h: 844, theme: 'light', scene: 'normal', fullPage: true },
];

const FULL_CASES = [
  ...BASELINE_CASES,
  { name: 'idle', w: 1440, h: 900, theme: 'light', scene: 'idle', fullPage: false },
  { name: 'crash', w: 1440, h: 900, theme: 'light', scene: 'crash', fullPage: true },
  { name: 'offline', w: 1440, h: 900, theme: 'dark', scene: 'offline', fullPage: false },
  { name: 'empty', w: 1440, h: 900, theme: 'light', scene: 'empty', fullPage: false },
  { name: 'focus-24h', w: 1440, h: 900, theme: 'light', scene: 'normal', focus: 'chat-9b', range: '24h', fullPage: false },
  { name: 'tablet-1024', w: 1024, h: 768, theme: 'light', scene: 'normal', fullPage: true },
  { name: 'preset-3charts', w: 1440, h: 900, theme: 'light', scene: 'normal', fullPage: false,
    action: `(() => { const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === '等得久'); if (b) b.click(); })()` },
  { name: 'confirm-stop', w: 1440, h: 900, theme: 'light', scene: 'normal', fullPage: false,
    action: `(() => { const b = [...document.querySelectorAll('button')].find(x => (x.getAttribute('aria-label')||x.textContent||'').trim() === '停止' && !x.disabled); if (b) b.click(); })()` },
  { name: 'table-view', w: 1440, h: 900, theme: 'light', scene: 'normal', fullPage: true,
    action: `(() => { const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim().includes('表格')); if (b) b.click(); })()` },
  { name: 'mobile-dark-crash', w: 390, h: 844, theme: 'dark', scene: 'crash', fullPage: true },
  { name: 'mobile-demo', w: 390, h: 844, theme: 'light', scene: 'normal', fullPage: false, keepDemo: true },
];

const cases = fullMode ? FULL_CASES : BASELINE_CASES;

const chrome = await startTest();
const { baseUrl } = chrome;
const results = [];
try {
  for (const demo of demos) {
    for (const spec of cases) {
      const r = await captureCase(chrome.browser, baseUrl, demo, spec);
      results.push(r);
      const flags = [];
      if (r.errors.length) flags.push(`ERR(${r.errors.length})`);
      if (r.metrics.horizOverflow > 1) flags.push(`OVERFLOW_X=${r.metrics.horizOverflow}`);
      if (r.metrics.zeroSizeCanvas) flags.push(`ZERO_CANVAS=${r.metrics.zeroSizeCanvas}`);
      if (r.metrics.clippedTexts?.length) flags.push(`CLIP=${r.metrics.clippedTexts.join(',')}`);
      console.log(`${demo}/${spec.name}: ${r.metrics.pageHeight}px (vh ${r.metrics.viewportHeight}) ${flags.join(' ') || 'OK'}`);
      if (r.errors.length) console.error('  ', r.errors.join(' | '));
    }
  }
} finally {
  await chrome.close();

}

fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(results, null, 2));

if (results.some(r => r.errors.length || r.metrics.horizOverflow > 1 || r.metrics.zeroSizeCanvas || r.metrics.clippedTexts?.length)) process.exitCode = 1;
console.log('Screenshots:', outDir);

// 只启动回环静态站点和一次性浏览器，不连接已登录的浏览器或本机推理接口。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const restyleRoot = fileURLToPath(new URL('../restyle', import.meta.url));
const chromeBin = process.env.CHROME_BIN || (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');
export const outputDir = name => {
  const dir = process.env.FLOW_SHOTS ? path.join(process.env.FLOW_SHOTS, name)
    : fs.mkdtempSync(path.join(os.tmpdir(), `flow-${name}-`));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
};

export function startServer() {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      const safePath = path.normalize(urlPath).replace(/^(\.\.[/\\])+/, '');
      const filePath = path.join(restyleRoot, safePath);
      if (!filePath.startsWith(restyleRoot + path.sep) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404); res.end('Not Found'); return;
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` }));
  });
}

async function launchChrome() {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-test-'));
  const proc = spawn(chromeBin, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=0', `--user-data-dir=${userDataDir}`, 'about:blank',
    '--disable-breakpad', '--disable-crash-reporter',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  // 等 exit 不等 close：崩溃上报进程可能比 Chrome 晚走，一直占着错误输出。
  const stopped = new Promise(resolve => proc.once('exit', resolve));
  async function cleanup() {
    proc.kill('SIGTERM');
    await stopped;
    proc.stderr.destroy();
    fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 3 });
  }
  const wsUrl = await new Promise((resolve, reject) => {
    proc.once('error', reject);
    proc.once('exit', code => reject(new Error(`Chrome exited early (${code})`)));
    let buf = '';
    const t = setTimeout(() => reject(new Error('timeout')), 15000);
    proc.stderr.on('data', d => {
      buf += d.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(t); resolve(m[1]); }
    });
  }).catch(async err => { await cleanup(); throw err; });
  const ws = new WebSocket(wsUrl);
  await new Promise(res => ws.addEventListener('open', res, { once: true }));
  let seq = 0;
  const pending = new Map(), events = new Map();
  ws.addEventListener('message', ev => {
    const msg = JSON.parse(ev.data.toString());
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id); pending.delete(msg.id);
      if (msg.error) rej(new Error(msg.error.message)); else res(msg.result);
    } else if (msg.method && events.has(msg.method)) {
      for (const fn of events.get(msg.method)) fn(msg.params, msg.sessionId);
    }
  });
  return {
    send(method, params = {}, sessionId) {
      const id = ++seq;
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      return new Promise((res, rej) => { pending.set(id, { res, rej }); ws.send(JSON.stringify(payload)); });
    },
    on(event, fn) {
      if (!events.has(event)) events.set(event, new Set());
      events.get(event).add(fn);
      return () => events.get(event).delete(fn);
    },
    async close() {
      ws.close();
      await cleanup();
    },
  };
}

// 检查脚本按浅色系统写的，不跟着这台电脑的外观走。
const LIGHT = { name: 'prefers-color-scheme', value: 'light' };
export const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function startTest() {
  const browser = await launchChrome();
  const { server, baseUrl } = await startServer();
  return { browser, baseUrl, async close() { server.close(); await browser.close(); } };
}

export async function openPage(browser, baseUrl, outDir, settle = 160) {
  const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
  const call = (m, p = {}) => browser.send(m, p, sessionId);
  await call('Page.enable');
  await call('Runtime.enable');
  await call('Emulation.setEmulatedMedia', { features: [LIGHT] });
  const pageErrors = [];
  browser.on('Runtime.exceptionThrown', (params, sid) => {
    if (sid === sessionId) pageErrors.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || 'error');
  });

  const nav = async (relUrl) => {
    const loaded = new Promise(res => {
      const off = browser.on('Page.loadEventFired', (_, sid) => { if (sid === sessionId) { off(); res(); } });
    });
    await call('Page.navigate', { url: `${baseUrl}/${relUrl}` });
    await loaded;
    await sleep(settle);
  };
  const evalJS = async (expr) => {
    const r = await call('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result?.value;
  };
  const setVP = (width, height, mobile = false, deviceScaleFactor = 2) =>
    call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile });
  const shot = async (name, full = false) => {
    const { data } = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: full });
    fs.writeFileSync(path.join(outDir, `${name}.png`), Buffer.from(data, 'base64'));
  };
  // 等浏览器实际派发媒体查询变化，再检查同一帧清理。不能把调试协议应答当成页面事件。
  const setOsReduced = async on => {
    await evalJS(`(() => {
      const mq = matchMedia('(prefers-reduced-motion: reduce)');
      window.mediaFlip = new Promise(resolve => {
        if (mq.matches === ${on}) resolve(true);
        else mq.addEventListener('change', e => resolve(e.matches === ${on}), { once: true });
        setTimeout(() => resolve(false), 1000);
      });
    })()`);
    await call('Emulation.setEmulatedMedia', { features: [LIGHT, ...(on ? [{ name: 'prefers-reduced-motion', value: 'reduce' }] : [])] });
    if (!await evalJS('window.mediaFlip')) throw Error('Missing reduced motion change');
  };
  return { call, pageErrors, nav, evalJS, setVP, shot, setOsReduced };
}

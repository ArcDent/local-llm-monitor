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
  return new Promise((resolve, reject) => {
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
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

const SIGNAL_EXIT_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
const CLEANUP_BUDGET_MS = 6000;
const activeCleanups = new Set();
let signalHandlersInstalled = false;
let shuttingDownBySignal = false;

function handleSignal(sig) {
  if (shuttingDownBySignal) return;
  shuttingDownBySignal = true;
  const tasks = [...activeCleanups].map(fn => fn().catch(() => {}));
  const cap = setTimeout(() => process.exit(SIGNAL_EXIT_CODES[sig] || 1), CLEANUP_BUDGET_MS + 1500);
  cap.unref();
  Promise.allSettled(tasks).finally(() => {
    clearTimeout(cap);
    process.exit(SIGNAL_EXIT_CODES[sig] || 1);
  });
}

function registerCleanup(fn) {
  activeCleanups.add(fn);
  if (!signalHandlersInstalled) {
    signalHandlersInstalled = true;
    for (const sig of Object.keys(SIGNAL_EXIT_CODES)) process.on(sig, handleSignal);
  }
}

function unregisterCleanup(fn) {
  activeCleanups.delete(fn);
  if (signalHandlersInstalled && activeCleanups.size === 0) {
    signalHandlersInstalled = false;
    for (const sig of Object.keys(SIGNAL_EXIT_CODES)) process.off(sig, handleSignal);
  }
}

function waitWithTimeout(promise, ms) {
  return new Promise(resolve => {
    let settled = false;
    const done = val => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    const timer = setTimeout(() => done(false), ms);
    timer.unref();
    promise.then(() => done(true), () => done(true));
  });
}

async function launchChrome() {
  // 用原生调试管道而非本地监听端口：即使父 Node 被 SIGKILL 强杀，系统关闭管道也会触发 Chrome 自动退出；
  // 省略 --user-data-dir 交给 Chromium 无头模式自建并析构独立临时目录，避免异常中断遗留目录。
  const proc = spawn(chromeBin, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-pipe', '--disable-breakpad', '--disable-crash-reporter',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });

  const tx = proc.stdio[3];
  const rx = proc.stdio[4];
  let exited = false;
  let disconnectError = null;
  const disconnectListeners = new Set();
  let seq = 0;
  const pending = new Map();
  const events = new Map();
  let chunks = [];

  const rejectPending = reason => {
    for (const { rej } of pending.values()) rej(reason);
    pending.clear();
  };

  const markDisconnected = reason => {
    if (disconnectError) return;
    disconnectError = reason instanceof Error ? reason : new Error(String(reason || 'Chrome pipe disconnected'));
    rejectPending(disconnectError);
    for (const fn of disconnectListeners) fn(disconnectError);
    disconnectListeners.clear();
  };

  // 等 exit/error 不等 close：崩溃上报子进程可能持有 stderr 晚于主进程退出。
  const stopped = new Promise(resolve => {
    const finish = err => {
      if (exited) return;
      exited = true;
      markDisconnected(err instanceof Error ? err : new Error('Chrome exited'));
      resolve();
    };
    proc.once('exit', () => finish());
    proc.once('error', err => finish(err));
  });

  // 管道异步出错或提前结束时立即标记断开并拒绝所有在途请求，避免调用方永久挂起。
  tx.on('error', err => markDisconnected(err));
  tx.on('close', () => markDisconnected('Chrome write pipe closed'));
  rx.on('error', err => markDisconnected(err));
  rx.on('end', () => markDisconnected('Chrome read pipe ended'));
  rx.on('close', () => markDisconnected('Chrome read pipe closed'));
  proc.stderr.on('error', () => {});
  proc.stderr.resume();

  rx.on('data', chunk => {
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] === 0) {
        chunks.push(chunk.subarray(start, i));
        const raw = Buffer.concat(chunks).toString('utf8');
        chunks = [];
        start = i + 1;
        if (!raw) continue;
        let msg;
        try { msg = JSON.parse(raw); } catch { continue; }
        if (msg.id && pending.has(msg.id)) {
          const { res, rej } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) rej(new Error(msg.error.message)); else res(msg.result);
        } else if (msg.method && events.has(msg.method)) {
          for (const fn of events.get(msg.method)) fn(msg.params, msg.sessionId);
        }
      }
    }
    if (start < chunk.length) chunks.push(chunk.subarray(start));
  });

  function send(method, params = {}, sessionId) {
    if (exited || disconnectError || tx.destroyed || !tx.writable) {
      return Promise.reject(new Error('Chrome pipe is disconnected'));
    }
    const id = ++seq;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((res, rej) => {
      pending.set(id, { res, rej });
      try {
        tx.write(JSON.stringify(payload) + '\0', err => {
          if (err) markDisconnected(err);
        });
      } catch (err) {
        pending.delete(id);
        markDisconnected(err);
        rej(err);
      }
    });
  }

  let cleanupPromise = null;
  function cleanup() {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      const deadline = performance.now() + CLEANUP_BUDGET_MS;
      const remaining = limit => Math.max(0, Math.min(limit, deadline - performance.now()));
      try {
        if (!exited && tx.writable && !tx.destroyed) {
          await waitWithTimeout(send('Browser.close'), remaining(2000));
        }
        if (!tx.destroyed) tx.end();
        if (!rx.destroyed) rx.destroy();
        if (!proc.stderr.destroyed) proc.stderr.destroy();
        if (!exited) {
          const closedByPipe = await waitWithTimeout(stopped, remaining(2500));
          if (!closedByPipe && !exited && proc.exitCode === null && proc.signalCode === null) {
            try { proc.kill('SIGTERM'); } catch {}
            await waitWithTimeout(stopped, remaining(1500));
          }
        }
      } finally {
        if (!tx.destroyed) tx.destroy();
        if (!rx.destroyed) rx.destroy();
        if (!proc.stderr.destroyed) proc.stderr.destroy();
        rejectPending(new Error('Browser closed'));
        if (!exited) {
          console.error(`Chrome (pid ${proc.pid}) is still running after cleanup; will retry on next close or signal`);
          cleanupPromise = null;
        }
        stopped.then(() => unregisterCleanup(cleanup));
      }
    })();
    return cleanupPromise;
  }

  registerCleanup(cleanup);

  try {
    await new Promise((resolve, reject) => {
      const onError = err => { clearTimeout(t); reject(err); };
      const onExit = code => { clearTimeout(t); reject(new Error(`Chrome exited early (${code})`)); };
      const t = setTimeout(() => {
        proc.off('error', onError);
        proc.off('exit', onExit);
        reject(new Error('Chrome startup timeout'));
      }, 15000);
      t.unref();
      proc.once('error', onError);
      proc.once('exit', onExit);
      send('Browser.getVersion').then(() => {
        clearTimeout(t);
        proc.off('error', onError);
        proc.off('exit', onExit);
        resolve();
      }, err => {
        clearTimeout(t);
        proc.off('error', onError);
        proc.off('exit', onExit);
        reject(err);
      });
    });
  } catch (err) {
    await cleanup();
    throw err;
  }

  return {
    send,
    onDisconnect(fn) {
      if (disconnectError) fn(disconnectError);
      else disconnectListeners.add(fn);
      return () => disconnectListeners.delete(fn);
    },
    on(event, fn) {
      if (!events.has(event)) events.set(event, new Set());
      events.get(event).add(fn);
      return () => events.get(event).delete(fn);
    },
    async close() {
      await cleanup();
    },
  };
}

// 检查脚本按浅色系统写的，不跟着这台电脑的外观走。
const LIGHT = { name: 'prefers-color-scheme', value: 'light' };
export const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function startTest() {
  const browser = await launchChrome();
  try {
    const { server, baseUrl } = await startServer();
    return {
      browser,
      baseUrl,
      async close() {
        server.close();
        await browser.close();
      },
    };
  } catch (err) {
    await browser.close();
    throw err;
  }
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
    const loaded = Promise.withResolvers();
    const failed = Promise.withResolvers();
    const offLoad = browser.on('Page.loadEventFired', (_, sid) => {
      if (sid === sessionId) loaded.resolve();
    });
    const offDisconnect = browser.onDisconnect(failed.reject);
    const timer = setTimeout(() => failed.reject(new Error(`Page load timeout: ${relUrl}`)), 30000);
    timer.unref();
    try {
      const navigate = call('Page.navigate', { url: `${baseUrl}/${relUrl}` });
      const { errorText } = await Promise.race([navigate, failed.promise]);
      if (errorText) throw new Error(`Page.navigate failed: ${errorText}`);
      await Promise.race([loaded.promise, failed.promise]);
    } finally {
      offLoad();
      offDisconnect();
      clearTimeout(timer);
    }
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

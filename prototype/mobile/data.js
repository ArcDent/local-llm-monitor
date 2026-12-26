/* 手机样式稿的虚构数据。字段按 .local/对外接口/接口约定.md 里管理 API 能给的内容取，不连任何真实接口。 */
(function (root) {
  'use strict';
  const POINTS = 90, STEP = 10_000; // 最近 15 分钟，10 秒一个点
  const BASE = new Date(2026, 11, 24, 14, 32, 8).getTime(), T0 = performance.now();
  const now = () => BASE + (performance.now() - T0);
  const two = n => String(n).padStart(2, '0');
  const clock = (ts = now(), sec = false) => { const d = new Date(ts); return `${two(d.getHours())}:${two(d.getMinutes())}${sec ? `:${two(d.getSeconds())}` : ''}`; };

  function seeded(seed) {
    let a = seed >>> 0;
    return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  }
  /** 一阵一阵的生成吞吐。busy 是忙的时间占比，end 指定最后几个点，让曲线和眼前的读数对得上。 */
  function bursts(seed, peak, busy, end) {
    const rnd = seeded(seed), out = [];
    let left = 0, level = 0;
    for (let i = 0; i < POINTS; i++) {
      if (left-- <= 0) { const on = rnd() < busy; level = on ? peak * (.55 + rnd() * .45) : 0; left = on ? 2 + rnd() * 7 : 1 + rnd() * 6; }
      out.push(level ? Math.max(0, level * (.86 + rnd() * .28)) : 0);
    }
    if (end !== undefined) for (let i = 1; i <= 4; i++) out[POINTS - i] = end * (i === 1 ? 1 : .9 + rnd() * .2);
    return out;
  }
  function drift(seed, from, to, wobble) {
    const rnd = seeded(seed);
    return Array.from({ length: POINTS }, (_, i) => from + (to - from) * i / (POINTS - 1) + Math.sin(i / 7 + seed) * wobble + (rnd() - .5) * wobble);
  }

  const LOG = [
    'srv  load_model: loading model /srv/models/gguf/Qwen3-8B-Instruct-Q4_K_M.gguf',
    'llama_model_load: offloading 41 repeating layers to GPU',
    'llama_model_load: offloaded 42/42 layers to GPU',
    'ggml_cuda_device_malloc: failed to allocate CUDA0 buffer of size 6710886400',
    'llama_init_from_model: failed to initialize the context: failed to allocate buffer for kv cache',
    'srv  load_model: failed to load model, unable to create context',
    'main: exiting due to model loading error',
  ];
  const longLog = () => Array.from({ length: 200 }, (_, i) => i < 193 ? `slot ${i % 4} | task ${4100 + i} | n_past = ${512 + i * 37}, n_tokens = ${64 + i % 90}` : LOG[i - 193]);

  let serial = 0;
  function inst(name, extra) {
    serial++;
    const it = {
      id: name, name, state: 'running', fw: 'llama.cpp b13302', model: `${name}.gguf`, addr: '100.64.0.10:8200', ids: [name], rev: 18,
      gen: 0, prompt: 0, proc: 0, queue: 0, vram: 4, ttft: 640, noQueue: true, kv: .18, kvNote: '含留着复用的提示缓存', restarts: 0,
      since: now() - 86_400_000 * 1.4, reason: '', log: [], blocked: '', color: `var(--c${(serial - 1) % 12 + 1})`, ...extra,
    };
    it.series ??= it.state === 'running' ? bursts(serial * 97 + 5, Math.max(18, it.gen * 1.1), it.gen ? .72 : .3, it.gen) : new Array(POINTS).fill(null);
    return it;
  }
  const gpu = (index, extra) => ({
    id: `gpu-${index}`, index, name: 'RTX 4090', temp: 62, power: 218, util: .87, total: 24, other: 1, parts: [], ...extra,
    temps: drift(index + 3, (extra?.temp ?? 62) - 6, extra?.temp ?? 62, 1.6), utils: bursts(index * 31 + 7, 96, .7, (extra?.util ?? .87) * 100).map(v => Math.min(100, v)),
  });
  const ADDRS = () => [
    { url: 'http://192.168.1.20:8766', kind: 'lan', state: 'ok' },
    { url: 'http://100.64.0.10:8766', kind: 'ts', state: 'ok' },
    { url: 'https://llm.example.com', kind: 'domain', state: 'never' },
  ];
  function machine(name, extra) {
    return { id: name, name, key: 'operate', version: 'v0.3.0', addrs: ADDRS(), route: 0, stale: 0, checked: now() - 6 * 60_000, insts: [], gpus: [], alerts: [], recent: [], ...extra };
  }

  const chatbot = extra => inst('chatbot', { gen: 46, prompt: 347, proc: 2, vram: 8, ttft: 1500, kv: .31, ids: ['chat', 'chatbot'], model: 'Qwen3-8B-Instruct-Q4_K_M.gguf', ...extra });
  const coder = extra => inst('coder', { gen: 0, vram: 10, ttft: 820, kv: .06, fw: 'vLLM 0.35.0', noQueue: false, kvNote: '只算正在处理的请求', addr: '127.0.0.1:18001', model: 'Qwen3-Coder-14B-AWQ', ...extra });
  const q4 = extra => inst('q4-test', { state: 'stopped', vram: 0, gen: null, model: 'Qwen3-30B-A3B-Q4_K_M.gguf', addr: '100.64.0.10:8199', since: now() - 86_400_000 * 2, ...extra });
  const daily = () => { serial = 0; return machine('home-linux', { insts: [chatbot(), coder(), q4()], gpus: [gpu(0, { parts: [{ id: 'chatbot', gib: 8 }, { id: 'coder', gib: 10 }] })] }); };

  const FAIL = '显存不足，还差 2.6 GiB。上下文长度 32768 需要 6.3 GiB 的 KV 缓存，显卡 0 只剩 3.7 GiB。';
  const failed = extra => chatbot({ state: 'failed', gen: null, proc: 0, vram: 0, reason: FAIL, short: '显存不足，还差 2.6 GiB', log: longLog(), series: bursts(102, 46, .7).map((v, i) => (i > 74 ? null : v)), since: now() - 4 * 60_000, restarts: 5, ...extra });

  const NAMES = ['chatbot', 'coder', 'gpt-oss-20b', 'qwen3-30b-a3b-instruct-2512-awq-long-ctx', 'embed-zh', 'rerank-v3', 'vision-mini', 'draft-4b', 'voice-tts-main', 'translate', 'summary-night', 'glimmer-bf16', 'ling-flash', 'hy4-gguf', 'agent-main', 'agent-spare', 'eval-01', 'eval-02', 'notes', 'sandbox'];
  function crowd() {
    serial = 0;
    const states = { 5: 'starting', 7: 'stopped', 8: 'failed', 11: 'disconnected', 14: 'unavailable', 17: 'stopped', 18: 'stopped' };
    const insts = NAMES.map((name, i) => {
      const state = states[i] || 'running', on = state === 'running', gen = on ? [1200, 46, 830, 2100, 0, 0, 340, 0, 0, 760, 0, 0, 1900, 640, 0, 1100, 83, 0, 0, 1000][i] : null;
      return inst(name, { state, gen, proc: gen ? 1 + i % 3 : 0, queue: name === 'translate' ? 1 : 0, vram: on ? 3 + i % 5 : 0, addr: `127.0.0.1:${18001 + i}`, startAt: state === 'starting' ? now() - 42_000 : 0, reason: state === 'failed' ? '端口 18009 已被别的程序占用。' : state === 'disconnected' ? '推理机器连不上 systemd' : state === 'unavailable' ? '读不到服务状态' : '', short: '端口 18009 被占用', log: state === 'failed' ? longLog() : [] });
    });
    const gpus = Array.from({ length: 8 }, (_, i) => gpu(i, { name: i < 6 ? 'RTX 4090' : 'RTX 6000 Ada', total: i < 6 ? 24 : 48, temp: [62, 71, 87, 58, null, 66, 54, 49][i], power: [218, 301, 412, 160, 143, 220, 98, 71][i], util: [.87, .92, .99, .4, .35, .7, .1, 0][i], usedOnly: [17, 21, 23, 9, 8, 15, 6, 2][i], legacy: true }));
    return machine('推理工作站-二楼机房-八卡-主用-请勿关机-2026', { insts, gpus, alerts: [
      { id: 'a1', kind: 'failed', inst: 'voice-tts-main', title: 'voice-tts-main 启动失败', text: '端口 18009 被占用' },
      { id: 'a2', kind: 'gpu', gpu: 2, title: '显卡 2 温度 87°C', text: '提醒温度 85°C' },
    ] });
  }

  const home = () => machine('nas-lab', { route: 1, insts: [inst('embed-zh', { gen: 0, vram: 2 })], gpus: [gpu(0, { name: 'RTX 3060', total: 12, temp: 44, util: .05, power: 32, other: 0, parts: [{ id: 'embed-zh', gib: 2 }] })], checked: now() - 8 * 60_000 });
  const spare = () => machine('office-4090', { route: 2, insts: [failed({ id: 'gpt-oss', name: 'gpt-oss' }), inst('draft', { gen: 22, proc: 1, vram: 5, queue: 3 })], gpus: [gpu(0, { temp: 79, parts: [{ id: 'draft', gib: 5 }] })], alerts: [
    { id: 'o1', kind: 'failed', inst: 'gpt-oss', title: 'gpt-oss 启动失败', text: '显存不足，还差 2.6 GiB' },
    { id: 'o2', kind: 'queue', inst: 'draft', title: 'draft 在排队', text: '3 个请求，已持续 40 秒' }], checked: now() - 5 * 60_000 });

  const trouble = kind => { const m = daily(); Object.assign(m, { trouble: kind, offline: true, stale: now() - 180_000 }); if (kind === 'lan') m.addrs = m.addrs.slice(0, 1); m.addrs.forEach(a => { a.state = 'fail'; a.reason = { key: '管理密钥无效', domain: a.kind === 'domain' ? '这个域名没登记' : '当前网络到不了', old: '版本太旧', lan: '没有局域网权限' }[kind]; }); return { machines: [m] }; };

  /** 每个场景返回 { machines, ui }，ui 覆盖初始界面状态。group 只用来在演示条里分组。 */
  const SCENES = [
    ['daily', '日常', '画面', () => ({ machines: [daily()] })],
    ['crowd', '20 个实例、8 张卡', '画面', () => ({ machines: [crowd()] })],
    ['alerts', '有异常', '画面', () => {
      const m = daily();
      Object.assign(m.insts[0], failed());
      Object.assign(m.insts[1], { gen: 38, proc: 4, queue: 3, queueAlert: true });
      Object.assign(m.gpus[0], { temp: 87, parts: [{ id: 'coder', gib: 10 }], temps: drift(4, 66, 87, 1.4) });
      m.alerts = [{ id: 'f', kind: 'failed', inst: 'chatbot', title: 'chatbot 启动失败', text: '显存不足，还差 2.6 GiB' }, { id: 'q', kind: 'queue', inst: 'coder', title: 'coder 在排队', text: '3 个请求，已持续 40 秒' }, { id: 'g', kind: 'gpu', gpu: 0, title: '显卡 0 温度 87°C', text: '提醒温度 85°C' }];
      return { machines: [m, home(), spare()] };
    }],
    ['recent', '出过事，已恢复', '画面', () => {
      const m = daily();
      m.recent = [{ id: 'r1', inst: 'chatbot', what: '崩溃过', from: '3:02', to: '3:04' }, { id: 'r2', inst: 'coder', what: '排过队', from: '9:41', to: '9:43' }, { id: 'r3', inst: 'chatbot', what: '首 token 延迟变慢过', from: '11:20', to: '11:31' }];
      return { machines: [m] };
    }],
    ['flow', '实例中途开停', '画面', () => {
      const m = daily(), [a, b, c] = m.insts, only = (it, on) => { it.series = it.series.map((v, i) => (on(i) ? v ?? 0 : null)); };
      a.series = bursts(102, 46, 1, 46); only(a, i => i < 30 || i > 37);
      b.series = bursts(77, 38, 1); only(b, i => i > 56 && i < 64); Object.assign(b, { state: 'stopped', gen: null, vram: 0, since: now() - 26 * STEP });
      c.series = bursts(31, 24, 1); only(c, i => i < 79); c.since = now() - 11 * STEP;
      m.gpus[0].parts.pop();
      return { machines: [m] };
    }],
    ['stale', '连不上，数据过期', '画面', () => { const m = daily(); Object.assign(m, { stale: now() - 100_000, offline: true, checked: now() - 52 * 60_000 }); m.addrs.forEach(a => { a.state = 'fail'; a.reason = '连接超时'; }); return { machines: [m] }; }],
    ['away', '当前网络到不了', '画面', () => { const m = daily(); Object.assign(m, { stale: now() - 3_600_000 * 2, offline: true, away: true }); m.addrs = m.addrs.slice(0, 2).map(a => ({ ...a, state: 'fail', reason: '当前网络到不了' })); return { machines: [m] }; }],
    ['machines', '换机器', '画面', () => ({ machines: [daily(), home(), spare()], ui: { menu: 'machines' } })],
    ['latedetail', '断线时看详情', '画面', () => { const m = daily(); Object.assign(m, { stale: now() - 100_000, offline: true }); m.addrs.forEach(a => { a.state = 'fail'; a.reason = '连接超时'; }); return { machines: [m], ui: { detail: 'chatbot' } }; }],
    ['keygpu', '密钥失效时看显卡', '画面', () => ({ ...trouble('key'), ui: { tab: 'gpu' } })],
    ['gpu', '单张显卡', '画面', () => ({ machines: [daily()], ui: { tab: 'gpu' } })],
    ['gpus', '8 张显卡，接口没补时', '画面', () => ({ machines: [crowd()], ui: { tab: 'gpu' } })],
    ['detail', '实例详情', '画面', () => ({ machines: [daily()], ui: { detail: 'chatbot' } })],
    ['failed', '启动失败的详情', '画面', () => { const m = daily(); Object.assign(m.insts[0], failed()); m.alerts = [{ id: 'f', kind: 'failed', inst: 'chatbot', title: 'chatbot 启动失败', text: '显存不足，还差 2.6 GiB' }]; m.gpus[0].parts.shift(); return { machines: [m], ui: { detail: 'chatbot' } }; }],
    ['blocked', '启动被拦下', '画面', () => { const m = daily(); Object.assign(m.insts[2], { blocked: '框架版本的运行库路径变了，要重新保存配置' }); return { machines: [m], ui: { detail: 'q4-test' } }; }],
    ['blockedrun', '运行中，重启被拦下', '画面', () => { const m = daily(); Object.assign(m.insts[0], { blocked: '框架版本的运行库路径变了，要重新保存配置' }); return { machines: [m], ui: { detail: 'chatbot' } }; }],
    ['settings', '设置', '设置', () => ({ machines: [daily()], ui: { tab: 'set' } })],
    ['settings3', '设置，绑了三台', '设置', () => { const x = spare(); Object.assign(x, { offline: true, stale: now() - 100_000, checked: now() - 52 * 60_000 }); x.addrs.forEach(y => { y.state = 'fail'; y.reason = '连接超时'; }); return { machines: [daily(), home(), x], ui: { tab: 'set' } }; }],
    ['box', '一台推理机器', '设置', () => ({ machines: [daily()], ui: { tab: 'set', sub: { kind: 'box', id: 'home-linux' } } })],
    ['notes', '通知开关', '设置', () => ({ machines: [daily()], ui: { tab: 'set', sub: { kind: 'notes' } } })],
    ['upnew', '有新版本', '更新', () => ({ machines: [daily()], ui: { tab: 'set', up: { st: 'new' } } })],
    ['updot', '有新版本，还没看', '更新', () => ({ machines: [daily()], ui: { up: { st: 'new' } } })],
    ['upcell', '有新版本，正在用流量', '更新', () => ({ machines: [daily()], ui: { tab: 'set', net: 'cell', up: { st: 'new' } } })],
    ['upallow', '系统还没允许安装', '更新', () => ({ machines: [daily()], ui: { tab: 'set', up: { st: 'allow' } } })],
    ['upload', '正在下载', '更新', () => ({ machines: [daily()], ui: { tab: 'set', up: { st: 'load', got: 4, auto: true } } })],
    ['uppaused', '途中换成流量', '更新', () => ({ machines: [daily()], ui: { tab: 'set', net: 'cell', up: { st: 'paused', got: 4, auto: true } } })],
    ['upready', '已下载，等你安装', '更新', () => ({ machines: [daily()], ui: { tab: 'set', up: { st: 'ready' } } })],
    ['upsource', '连不上 GitHub', '更新', () => ({ machines: [daily()], ui: { tab: 'set', up: { st: 'error', why: 'source' } } })],
    ['upcut', '下载中断', '更新', () => ({ machines: [daily()], ui: { tab: 'set', up: { st: 'error', why: 'cut', got: 4 } } })],
    ['upspace', '空间不够', '更新', () => ({ machines: [daily()], ui: { tab: 'set', up: { st: 'error', why: 'space' } } })],
    ['upsum', '安装包核对不过', '更新', () => ({ machines: [daily()], ui: { tab: 'set', up: { st: 'badsum' } } })],
    ['upsign', '签名不一致', '更新', () => ({ machines: [daily()], ui: { tab: 'set', up: { st: 'badsign' } } })],
    ['loading', '正在连接', '连接和空状态', () => { const m = daily(); m.loading = true; return { machines: [m] }; }],
    ['empty', '没有实例、没有显卡', '连接和空状态', () => { const m = daily(); m.insts = []; m.gpus = []; return { machines: [m] }; }],
    ['key', '密钥失效', '连接和空状态', () => trouble('key')],
    ['domain', '域名没登记', '连接和空状态', () => trouble('domain')],
    ['wrong', '有个地址不是同一台', '连接和空状态', () => { const m = daily(); Object.assign(m, { trouble: 'wrong', route: 1 }); m.addrs[0].state = 'other'; return { machines: [m] }; }],
    ['old', '推理机器上的版本太旧', '连接和空状态', () => trouble('old')],
    ['lan', '不许访问局域网', '连接和空状态', () => trouble('lan')],
    ['unknown', '读不到请求数', '连接和空状态', () => { const m = daily(); Object.assign(m.insts[0], { proc: null, queue: null }); return { machines: [m] }; }],
    ['viewer', '用只读密钥', '连接和空状态', () => { const m = daily(); m.key = 'read'; return { machines: [m] }; }],
    ['bind', '第一次打开', '绑定', () => ({ machines: [], ui: { bind: { step: 'home' } } })],
    ['manual', '手动填写', '绑定', () => ({ machines: [], ui: { bind: { step: 'manual' } } })],
    ['verify', '核对', '绑定', () => ({ machines: [], ui: { bind: { step: 'verify', done: true } } })],
    ['unreach', '一个地址都连不上', '绑定', () => ({ machines: [], ui: { bind: { step: 'verify', fail: '所有地址都连不上。请确认手机和推理机器在同一个网络，或开启 Tailscale。' } } })],
    ['nolink', '手动填写，没连上', '绑定', () => ({ machines: [], ui: { bind: { step: 'manual', fail: '连不上这个地址。请确认手机和推理机器在同一个网络，或开启 Tailscale。' } } })],
    ['readonly', '扫到只读密钥', '绑定', () => ({ machines: [], ui: { bind: { step: 'verify', done: true, key: 'read' } } })],
    ['fullkey', '扫到完全权限的密钥', '绑定', () => ({ machines: [], ui: { bind: { step: 'verify', done: true, key: 'full' } } })],
    ['newer', '二维码比软件新', '绑定', () => ({ machines: [], ui: { bind: { step: 'scan', err: '请更新手机软件，这个二维码要新版本才能读。' } } })],
    ['update', '同一台再扫一次', '绑定', () => ({ machines: [daily()], ui: { tab: 'set', bind: { step: 'update' } } })],
    ['notify', '通知', '系统', () => { const m = daily(); Object.assign(m.insts[0], failed()); m.gpus[0].parts.shift(); m.alerts = [{ id: 'f', kind: 'failed', inst: 'chatbot', title: 'chatbot 启动失败', text: '显存不足，还差 2.6 GiB' }]; return { machines: [m], ui: { shade: 'single' } }; }],
    ['icons', '桌面图标', '系统', () => ({ machines: [daily()], ui: { shade: 'icons' } })],
  ].map(([id, name, group, make]) => ({ id, name, group, make }));

  /** 每 2 秒一次的新读数。只有还连得上的机器才变。 */
  function tick(m, rnd = Math.random) {
    if (m.offline) return;
    for (const it of m.insts) {
      if (it.state !== 'running') continue;
      if (it.gen) it.gen = Math.max(4, it.gen * (.95 + rnd() * .1));
      if (it.ttft) it.ttft = Math.max(120, it.ttft * (.97 + rnd() * .06));
    }
    for (const g of m.gpus) {
      if (g.power) g.power = Math.max(20, g.power + (rnd() - .5) * 8);
      g.util = Math.min(1, Math.max(0, g.util + (rnd() - .5) * .04));
    }
  }
  /** 每 30 秒接上新的一段。 */
  function append(m, n = 3) {
    if (m.offline) return;
    for (const it of m.insts) for (let i = 0; i < n; i++) { it.series.shift(); it.series.push(it.state === 'running' ? it.gen * (.85 + Math.random() * .3) : null); }
    for (const g of m.gpus) for (let i = 0; i < n; i++) {
      g.utils.shift(); g.utils.push(Math.min(100, g.util * 100 * (.9 + Math.random() * .15)));
      g.temps.shift(); g.temps.push(g.temp === null ? null : g.temp + (Math.random() - .5) * 1.5);
    }
  }

  root.Data = { POINTS, STEP, SCENES, now, clock, tick, append, daily, home, bursts, FAIL };
})(window);

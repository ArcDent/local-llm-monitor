/*
 * 三套样稿共用的模拟数据。全部虚构，不连后端，也不代表任何真实机器。
 *
 * 用法
 *   const sim = LLMSim.create({ scene: 'normal' });
 *   sim.on('tick', () => …);      每 2 秒一次新采样
 *   sim.on('state', e => …);      实例状态变化 { id, from, to }
 *   sim.on('request', r => …);    llama.cpp 实例完成一个请求
 *   sim.on('conn', s => …);       连接状态：live / reconnecting / paused
 *   sim.start();
 *
 *   sim.instances                 实例列表（状态、配置、原因、日志、修订）
 *   sim.host                      显卡、显存、内存、swap 的当前值
 *   sim.series('15m')             { t0, t1, step, n, times, inst: { id: 指标 → 数组 }, host: 指标 → 数组 }
 *   sim.act(id, 'start' | 'stop' | 'restart' | 'rollback')
 *   sim.trigger('burst' | 'crash' | 'heat' | 'swap' | 'offline' | 'online')
 *   场景：normal、idle（12 分钟没有请求）、many（12 个实例两张卡）、crash、offline、empty
 *
 * 口径和真实后端一致：拿不到的值是 NaN，不补零；只有 llama.cpp 有逐请求记录，
 * 其他框架只有每分钟的 P50 / P95；显存拆分里的权重和 KV 是估算值。
 */
(function (root) {
  'use strict';

  const TICK = 2000, SUB = 250, KEEP = 1800;
  const MIN = 60e3, HOUR = 3600e3, DAY = 86400e3;
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const sum = xs => xs.reduce((a, b) => a + b, 0);

  function rngOf(seed) {
    return () => {
      seed = (seed + 0x6D2B79F5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function hash(...xs) {
    let x = 2166136261 >>> 0;
    for (const ch of xs.join('|')) { x ^= ch.charCodeAt(0); x = Math.imul(x, 16777619); }
    return x >>> 0;
  }
  const r01 = (...xs) => rngOf(hash(...xs))();
  function noise(seed, x) {
    const i = Math.floor(x), f = x - i, u = (1 - Math.cos(Math.PI * f)) / 2;
    return r01(seed, i) * (1 - u) + r01(seed, i + 1) * u;
  }

  const RANGES = {
    '15m': { label: '15 分钟', span: 15 * MIN, step: 2000, live: true },
    '1h': { label: '1 小时', span: HOUR, step: 8000, live: true },
    '24h': { label: '24 小时', span: DAY, step: 3 * MIN, live: false },
    '7d': { label: '7 天', span: 7 * DAY, step: 20 * MIN, live: false },
    '30d': { label: '30 天', span: 30 * DAY, step: 90 * MIN, live: false },
  };

  const METRICS = [
    { key: 'gen', label: '生成吞吐', unit: 'tok/s', scope: 'inst', group: '吞吐', sum: true, agg: 'sum' },
    { key: 'speed', label: '生成速度', unit: 'tok/s', scope: 'inst', group: '吞吐', agg: 'range', direction: 'higher', idleText: '当前无生成请求' },
    { key: 'pre', label: '提示处理吞吐', unit: 'tok/s', scope: 'inst', group: '吞吐', sum: true, agg: 'sum' },
    { key: 'run', label: '处理中请求', unit: '个', scope: 'inst', group: '负载', sum: true, agg: 'sum' },
    { key: 'que', label: '排队请求', unit: '个', scope: 'inst', group: '负载', sum: true, agg: 'sum' },
    { key: 'kv', label: 'KV 缓存占用', unit: '%', scope: 'inst', group: '负载', max: 100, agg: 'max' },
    { key: 'ttft', label: '首 token 延迟', unit: 's', scope: 'inst', group: '延迟', points: true, log: true, agg: 'max' },
    { key: 'itl', label: 'token 间隔', unit: 'ms', scope: 'inst', group: '延迟', points: true, agg: 'max' },
    { key: 'vram', label: '显存', unit: 'GB', scope: 'inst', group: '资源', sum: true, stack: true, agg: 'sum' },
    { key: 'ram', label: '内存', unit: 'GB', scope: 'inst', group: '资源', sum: true, stack: true, agg: 'sum' },
    { key: 'cpu', label: 'CPU 占用', unit: '核', scope: 'inst', group: '资源', sum: true, agg: 'sum' },
    { key: 'gpu', label: 'GPU 利用率', unit: '%', scope: 'host', group: '资源', max: 100, agg: 'host' },
    { key: 'power', label: '功耗', unit: 'W', scope: 'host', group: '资源', agg: 'host' },
    { key: 'temp', label: '温度', unit: '°C', scope: 'host', group: '资源', agg: 'host' },
  ];

  /* vram 依次是模型权重、KV 缓存、其他开销，单位 GB；gap 是平均到达间隔秒；pf、sp 是提示处理和生成速度 */
  const CATALOG = [
    { id: 'chat-9b', fw: 'llama.cpp', ver: 'b13302', model: 'Qwen3-9B', quant: 'Q6_K', ctx: 16384, par: 2, ngl: '全部', port: 8200,
      vram: [5.2, .8, .4], ram: .9, load: 7, gap: 24, burst: .3, prompt: [700, 5200], out: [90, 420], pf: 2400, sp: 54, keep: true, gpu: [88, 58], cpu: [.2, .9], boot: true,
      revs: [{ num: 6, ago: 26 * HOUR, summary: '并发 1 → 2', ok: true, speed: .88 }, { num: 5, ago: 6.2 * DAY, summary: '上下文 8K → 16K', ok: true, speed: .97 }] },
    { id: 'gpt-oss-20b', fw: 'SGLang', ver: '0.5.6', model: 'gpt-oss-20b', quant: 'MXFP4', ctx: 32768, par: 4, ngl: '部分专家', port: 30000,
      vram: [1.7, .5, .3], ram: 12.6, load: 11, gap: 13, burst: .15, prompt: [300, 3800], out: [120, 520], pf: 1150, sp: 24, gpu: [62, 40], cpu: [1, .6], boot: true,
      revs: [{ num: 3, ago: 5.1 * HOUR, summary: '常驻专家 8 → 12', ok: true, speed: .9 }, { num: 2, ago: 3.6 * DAY, summary: '常驻专家 8 · 稳定基线', ok: true, speed: 1 }] },
    { id: 'qwen3-30b-a3b', fw: 'KTransformers', ver: '0.7.0', model: 'Qwen3-30B-A3B', quant: 'Q4_K_M', ctx: 65536, par: 1, ngl: '专家在 CPU', port: 30010,
      vram: [.6, .3, .1], ram: 18.7, load: 15, gap: 85, burst: .1, prompt: [1800, 14000], out: [180, 900], pf: 420, sp: 19, gpu: [22, 12], cpu: [.2, 13.4], boot: false,
      revs: [{ num: 2, ago: 2.4 * DAY, summary: 'CPU 线程 12 → 14', ok: true, speed: .93 }, { num: 1, ago: 8.2 * DAY, summary: '首次启动', ok: true, speed: 1 }] },
    { id: 'coder-14b', fw: 'llama.cpp', ver: 'b13302', model: 'Qwen3-Coder-14B', quant: 'Q4_K_M', ctx: 32768, par: 1, ngl: '14 / 40', port: 8210,
      vram: [2.3, .7, .3], ram: 6.4, load: 9, gap: 34, burst: .2, prompt: [1200, 9000], out: [160, 800], pf: 900, sp: 27, keep: true, gpu: [60, 34], cpu: [.2, 6.5], boot: false, status: 'stopped',
      revs: [{ num: 4, ago: 3.2 * DAY, summary: 'GPU 层数 10 → 14', ok: true, speed: .9 }, { num: 3, ago: 9.1 * DAY, summary: 'GPU 层数 10 · 稳定基线', ok: true, speed: 1 }] },
    { id: 'vision-7b', fw: 'llama.cpp', ver: 'b13302', model: 'Qwen3-VL-7B', quant: 'Q5_K_M', ctx: 8192, par: 1, ngl: '全部', port: 8220, vram: [5.1, .4, .6], ram: 1.1, load: 8, gap: 48, burst: .1, prompt: [900, 3200], out: [60, 260], pf: 1700, sp: 47, keep: true, gpu: [30, 20], cpu: [.2, .7], boot: true, revs: [] },
    { id: 'translate-8b', fw: 'vLLM', ver: '0.14.1', model: 'Hunyuan-MT-8B', quant: 'FP8', ctx: 8192, par: 6, ngl: '全部', port: 8300, vram: [4.4, 1, .6], ram: 2.2, load: 12, gap: 6, burst: .2, prompt: [120, 900], out: [80, 320], pf: 3800, sp: 31, gpu: [24, 15], cpu: [.4, .5], boot: true, revs: [] },
    { id: 'summarize-4b', fw: 'vLLM', ver: '0.14.1', model: 'Qwen3-4B', quant: 'FP8', ctx: 16384, par: 4, ngl: '全部', port: 8310, vram: [2.4, .8, .4], ram: 1.8, load: 9, gap: 20, burst: .3, prompt: [2400, 9000], out: [120, 300], pf: 5200, sp: 62, gpu: [26, 14], cpu: [.3, .4], boot: false, revs: [] },
    { id: 'rerank-0.6b', fw: 'SGLang', ver: '0.5.6', model: 'Qwen3-Reranker-0.6B', quant: 'FP16', ctx: 4096, par: 8, ngl: '全部', port: 30020, vram: [.9, .2, .3], ram: .8, load: 5, gap: 5, burst: .4, prompt: [300, 1800], out: [1, 2], pf: 9000, sp: 80, gpu: [10, 4], cpu: [.2, .2], boot: true, revs: [] },
    { id: 'long-doc-32b', fw: 'SGLang', ver: '0.5.6', model: 'Qwen3-32B', quant: 'AWQ', ctx: 131072, par: 1, ngl: '22 / 64', port: 30030, vram: [8.4, 2.1, .5], ram: 9.6, load: 18, gap: 140, burst: .05, prompt: [18000, 64000], out: [400, 1400], pf: 1400, sp: 28, gpu: [36, 24], cpu: [.3, .6], boot: false, revs: [] },
    { id: 'draft-1.7b', fw: 'llama.cpp', ver: 'b13302', model: 'Qwen3-1.7B', quant: 'Q8_0', ctx: 8192, par: 2, ngl: '全部', port: 8230, vram: [1.8, .3, .2], ram: .6, load: 4, gap: 18, burst: .2, prompt: [200, 1400], out: [40, 200], pf: 5200, sp: 118, keep: true, gpu: [14, 9], cpu: [.2, .4], boot: false, revs: [] },
    { id: 'judge-12b', fw: 'llama.cpp', ver: 'b13302', model: 'Gemma-3-12B', quant: 'Q4_K_M', ctx: 16384, par: 1, ngl: '全部', port: 8240, vram: [7.1, .9, .5], ram: 1.2, load: 9, gap: 60, burst: .1, prompt: [1600, 6000], out: [30, 160], pf: 1500, sp: 36, keep: true, gpu: [28, 18], cpu: [.2, .6], boot: false, status: 'stopped', revs: [] },
    { id: 'ocr-3b', fw: 'vLLM', ver: '0.14.1', model: 'PaddleOCR-VL-3B', quant: 'FP16', ctx: 8192, par: 4, ngl: '全部', port: 8320, vram: [3.4, .5, .5], ram: 1.5, load: 8, gap: 26, burst: .5, prompt: [600, 1800], out: [200, 900], pf: 3000, sp: 72, gpu: [20, 13], cpu: [.3, .4], boot: true, revs: [] },
  ];

  const HOSTS = {
    laptop: { gpus: [{ id: 'GPU-0', name: 'RTX 4080 Laptop', vram: 12, idleW: 6, maxW: 118 }], ram: 62, cores: 20, otherVram: .3, otherRam: 11.2,
      otherVramList: [['桌面', .12], ['浏览器', .11], ['终端', .05], ['其他', .02]], otherRamList: [['浏览器', 4.2], ['编辑器', 2.6], ['桌面', 1.4], ['其他', 3]] },
    station: { gpus: [{ id: 'GPU-0', name: 'RTX 4090', vram: 24, idleW: 18, maxW: 430 }, { id: 'GPU-1', name: 'RTX 4090', vram: 24, idleW: 16, maxW: 430 }], ram: 128, cores: 32, otherVram: .6, otherRam: 14.5,
      otherVramList: [['桌面', .3], ['浏览器', .2], ['其他', .1]], otherRamList: [['浏览器', 6.1], ['编辑器', 3.4], ['其他', 5]] },
  };

  const CARD_1 = ['gpt-oss-20b', 'translate-8b', 'long-doc-32b', 'draft-1.7b', 'judge-12b'];
  const LIVE_KEYS = ['gen', 'pre', 'run', 'que', 'kv', 'cpu', 'vram', 'ram', 'speed'];
  const HOST_KEYS = ['gpu', 'power', 'temp', 'other', 'otherRam', 'swap'];

  const MEMORY_LOG = need => [
    'load_tensors: offloading output layer to GPU',
    `alloc_buffer: allocating ${(need * 1024).toFixed(2)} MiB on device 0`,
    'alloc_buffer: failed to allocate CUDA0 buffer: out of memory',
    'main: exiting due to model loading error',
  ];

  function create(options = {}) {
    const scene = options.scene || 'normal';
    const many = scene === 'many';
    const spec = many ? HOSTS.station : HOSTS.laptop;
    const defs = scene === 'empty' ? [] : many ? CATALOG : CATALOG.slice(0, 4);
    const listeners = new Map();
    const emit = (name, arg) => { for (const fn of listeners.get(name) || []) fn(arg); };
    // 采样过程中发生的状态变化先攒着，等这一拍的读数齐了再通知，免得画面先按半截数据动一下
    let held = null;
    const changed = e => { if (held) held.push(e); else emit('state', e); };

    const origin = options.origin || Math.floor(Date.now() / TICK) * TICK;
    const end = origin;
    const targetEnd = options.target && options.target >= origin ? Math.floor(options.target / TICK) * TICK : origin;
    let clock = end - KEEP * TICK;
    let timer = 0;
    let conn = 'live';
    let lastLiveAt = end;
    let lastSampleWall = Date.now();
    let heatUntil = 0, swapFrom = 0, hotFactor = 1;
    let quietFrom = scene === 'idle' ? end - 12 * MIN : Infinity;
    let reqSeq = 0;
    let failCounter = 0;
    const requests = [];
    const triggeredEvents = [];

    const scopeNotesOf = fw => ({
      ttft: fw === 'llama.cpp' ? '逐请求 · 含排队' : '分钟 P50/P95 · 不含排队',
      itl: fw === 'vLLM' ? '按解码步统计' : fw === 'llama.cpp' ? '逐请求' : '分钟 P50/P95',
      kv: fw === 'llama.cpp' ? '含可复用提示缓存' : '仅活跃请求',
    });

    const instances = defs.map((def, i) => {
      const status = def.status || 'running';
      return {
        id: def.id, slot: i + 1, framework: def.fw, version: def.ver, model: def.model, quant: def.quant,
        ctx: def.ctx, parallel: def.par, gpuLayers: def.ngl, autostart: def.boot, address: `127.0.0.1:${def.port}`,
        status, pending: null, since: status === 'running' ? end - (7 + i * 9) * HOUR : end - 31 * HOUR,
        reason: '', logs: [], restarts: 0, crashLoop: false, failSeq: 0,
        perRequest: def.fw === 'llama.cpp',
        scopeNotes: scopeNotesOf(def.fw),
        gpuIndex: many && CARD_1.includes(def.id) ? 1 : 0,
        breakdown: { weights: def.vram[0], kv: def.vram[1], other: def.vram[2] },
        revisions: [{ num: (def.revs[0]?.num || 0) + 1, at: end - (def.revs[0]?.ago || 9 * DAY), summary: def.revs[0]?.summary || '首次启动', ok: true, current: true }]
          .concat(def.revs.slice(1).map(r => ({ num: r.num, at: end - r.ago, summary: r.summary, ok: r.ok, current: false }))),
        _: {
          def, rng: rngOf(hash('req', def.id)), next: 0, queue: [], slots: Array.from({ length: def.par }, () => ({ req: null, held: 0 })),
          vram: status === 'running' ? sum(def.vram) : 0, ram: status === 'running' ? def.ram : 0, speed: def.sp, loadFrom: 0, stopAt: 0, boost: 0,
          buf: Object.fromEntries(LIVE_KEYS.map(k => [k, []])),
        },
      };
    });
    const byId = Object.fromEntries(instances.map(x => [x.id, x]));
    const vramTotal = sum(spec.gpus.map(g => g.vram));
    const host = {
      name: '本机', cores: spec.cores, vramTotal, ramTotal: spec.ram, swapTotal: 16, swapUsed: 0,
      otherVram: spec.otherVram, otherRam: spec.otherRam, otherVramList: spec.otherVramList, otherRamList: spec.otherRamList,
      gpus: spec.gpus.map(g => ({ id: g.id, name: g.name, vramTotal: g.vram, vramUsed: 0, util: 0, power: g.idleW, temp: 44, _: g })),
      _: { buf: Object.fromEntries(HOST_KEYS.map(k => [k, []])), times: [] },
    };

    const otherOn = () => host.otherVram / host.gpus.length;
    const vramUsed = () => host.otherVram + sum(instances.map(x => x._.vram));
    const ramUsed = () => host.otherRam + sum(instances.map(x => x._.ram));
    function usage() {
      host.gpus.forEach((g, gi) => { g.vramUsed = otherOn() + sum(instances.filter(x => x.gpuIndex === gi).map(x => x._.vram)); });
      host.vramUsed = vramUsed();
      host.ramUsed = Math.min(host.ramTotal - .6, ramUsed() + (swapFrom ? 13.5 : 0));
    }
    usage();

    function drawGap(x) {
      const { def, rng } = x._;
      let gap = -Math.log(1 - rng()) * def.gap * 1000;
      if (rng() < def.burst) gap *= .08;
      return clock < x._.boost ? gap * .14 : gap;
    }
    function drawRequest(x, at) {
      const { def, rng } = x._;
      const pick = ([a, b]) => Math.round(Math.exp(lerp(Math.log(a), Math.log(b), rng())));
      return { id: x.id, arrive: at, prompt: pick(def.prompt), out: Math.max(1, pick(def.out)), done: 0, made: 0, start: 0, first: 0 };
    }
    function setStatus(x, to, extra = {}) {
      const from = x.status;
      if (to === 'failed' && from !== 'failed') x.failSeq = ++failCounter;
      Object.assign(x, extra, { status: to });
      if (to !== from || extra.pending !== undefined) changed({ id: x.id, from, to, pending: x.pending });
    }

    function advance(x, dt, acc, slow) {
      const s = x._, d = s.def;
      if (x.status === 'starting') {
        const p = clamp((clock - s.loadFrom) / (d.load * 1000), 0, 1), full = sum(d.vram);
        const want = full * (p < .82 ? p / .82 * .86 : lerp(.86, 1, (p - .82) / .18));
        const room = host.gpus[x.gpuIndex].vramTotal - otherOn() - sum(instances.filter(o => o !== x && o.gpuIndex === x.gpuIndex).map(o => o._.vram));
        if (want > room + .02) {
          const short = full - room;
          s.vram = 0; s.ram = 0;
          setStatus(x, 'failed', { since: clock, restarts: x.restarts + 1, reason: `显存不足，还差 ${short.toFixed(1)} GB`, logs: MEMORY_LOG(full - d.vram[2]) });
          return;
        }
        s.vram = want; s.ram = d.ram * Math.min(1, p * 1.25);
        if (p >= 1) { s.next = clock + 1500; setStatus(x, 'running', { since: clock, reason: '', logs: [] }); }
        return;
      }
      if (x.status !== 'running') return;
      if (!s.next) s.next = clock + drawGap(x) * .4;
      if (clock >= quietFrom) s.next = clock + SUB;
      while (s.next <= clock) { s.queue.push(drawRequest(x, s.next)); s.next += Math.max(60, drawGap(x)); }
      for (const slot of s.slots) if (!slot.req && s.queue.length) { slot.req = s.queue.shift(); slot.req.start = clock; slot.held = 0; }
      const busy = s.slots.filter(v => v.req), reading = busy.filter(v => !v.req.first), writing = busy.filter(v => v.req.first);
      for (const slot of reading) {
        const r = slot.req, step = Math.min(r.prompt - r.done, d.pf / reading.length * dt * slow);
        r.done += step; acc.pre += step;
        if (r.done >= r.prompt) r.first = clock;
      }
      const rate = d.sp / (1 + .13 * Math.max(0, writing.length - 1)) * slow * (.97 + .06 * s.rng());
      for (const slot of writing) {
        const r = slot.req, step = Math.min(r.out - r.made, rate * dt);
        r.made += step; acc.gen += step; acc.speed += rate; acc.speedN++;
        if (r.made >= r.out) {
          const evalMs = Math.max(1, clock - r.first);
          const rec = { seq: ++reqSeq, id: x.id, t: clock, ttft: (r.first - r.arrive) / 1000, eval: evalMs / 1000, itl: evalMs / r.out, prompt: r.prompt, out: r.out, speed: r.out / evalMs * 1000 };
          requests.push(rec);
          if (requests.length > 4000) requests.splice(0, 800);
          if (x.perRequest && timer) emit('request', rec);
          slot.held = d.keep ? r.prompt + r.out : 0; slot.req = null;
        }
      }
      acc.run += busy.length; acc.que += s.queue.length; acc.reading += reading.length / d.par; acc.writing += writing.length / d.par;
      acc.kv += sum(s.slots.map(v => v.req ? v.req.done + v.req.made : v.held)) / (d.ctx * d.par) * 100;
    }

    function tick() {
      const accs = instances.map(() => ({ gen: 0, pre: 0, run: 0, que: 0, kv: 0, reading: 0, writing: 0, speed: 0, speedN: 0 }));
      const steps = TICK / SUB;
      held = [];
      for (let k = 0; k < steps; k++) {
        clock += SUB;
        const load = host.gpus.map((_, gi) => sum(instances.filter(x => x.gpuIndex === gi && x.status === 'running').map(x => {
          const on = x._.slots.filter(v => v.req);
          return on.some(v => !v.req.first) ? x._.def.gpu[0] : on.length ? x._.def.gpu[1] : 0;
        })));
        instances.forEach((x, i) => {
          if (x._.stopAt && clock >= x._.stopAt) finishStop(x);
          const heat = clock < heatUntil ? .58 : 1;
          hotFactor = lerp(hotFactor, heat, .02);
          const slow = Math.min(1, 100 / Math.max(1, load[x.gpuIndex])) * hotFactor;
          advance(x, SUB / 1000, accs[i], slow);
        });
      }
      host._.times.push(clock);
      let cpu = .6;
      const gpuLoad = host.gpus.map(() => 0);
      instances.forEach((x, i) => {
        const a = accs[i], d = x._.def, b = x._.buf, alive = x.status === 'running';
        const loading = x.status === 'starting';
        if (a.speedN) x._.speed = lerp(x._.speed, a.speed / a.speedN, .35);
        const reading = a.reading / steps, writing = a.writing / steps;
        const cores = alive ? Math.min(host.cores, d.cpu[0] + Math.max(reading, writing) * d.cpu[1]) : loading ? 2.4 : 0;
        cpu += cores;
        gpuLoad[x.gpuIndex] += (reading > 0 ? Math.min(1, reading * d.par) * d.gpu[0] : Math.min(1, writing * d.par) * d.gpu[1]) + (loading ? 8 : 0);
        b.gen.push(alive ? a.gen / (TICK / 1000) : NaN);
        b.pre.push(alive ? a.pre / (TICK / 1000) : NaN);
        b.run.push(alive ? Math.round(a.run / steps) : NaN);
        b.que.push(alive ? Math.round(a.que / steps) : NaN);
        b.kv.push(alive ? a.kv / steps : NaN);
        b.cpu.push(alive || loading ? cores : NaN);
        b.vram.push(x._.vram > 0 ? x._.vram : NaN);
        b.ram.push(x._.ram > 0 ? x._.ram : NaN);
        b.speed.push(alive && a.speedN ? a.speed / a.speedN : NaN);
      });
      host.gpus.forEach((g, gi) => {
        const util = clamp(gpuLoad[gi] + 2 + r01('g', gi, clock) * 3, 0, 99);
        g.util = lerp(g.util, util, .55);
        const cap = clock < heatUntil ? .72 : 1;
        g.power = lerp(g.power, g._.idleW + (g._.maxW - g._.idleW) * Math.min(cap, g.util / 100), .5);
        const target = 41 + g.power / g._.maxW * 36 + (clock < heatUntil ? 22 : 0);
        g.temp = lerp(g.temp, target, .05);
      });
      if (swapFrom && clock >= swapFrom) host.swapUsed = Math.min(6.4, host.swapUsed + .09);
      usage();
      host.cpu = Math.min(host.cores, cpu);
      const hb = host._.buf;
      hb.gpu.push(sum(host.gpus.map(g => g.util)) / host.gpus.length);
      hb.power.push(sum(host.gpus.map(g => g.power)));
      hb.temp.push(Math.max(...host.gpus.map(g => g.temp)));
      hb.other.push(host.otherVram);
      hb.otherRam.push(host.ramUsed - sum(instances.map(x => x._.ram)));
      hb.swap.push(host.swapUsed);
      if (host._.times.length > KEEP) {
        host._.times.shift();
        for (const k of HOST_KEYS) hb[k].shift();
        for (const x of instances) for (const k of LIVE_KEYS) x._.buf[k].shift();
      }
      const late = held; held = null;
      late.forEach(e => emit('state', e));
    }

    function finishStop(x) {
      const again = x.pending === 'restart';
      Object.assign(x._, { stopAt: 0, vram: 0, ram: 0, queue: [], next: 0 });
      for (const slot of x._.slots) { slot.req = null; slot.held = 0; }
      if (again) beginStart(x); else setStatus(x, 'stopped', { since: clock, pending: null, reason: '', logs: [] });
    }
    function beginStart(x) {
      x._.loadFrom = clock; x._.next = 0;
      setStatus(x, 'starting', { since: clock, pending: null, reason: '', logs: [], crashLoop: false });
    }

    function act(id, what, record = true) {
      const x = byId[id];
      if (!x || x.pending) return false;
      if (what === 'rollback') {
        if (x.status !== 'failed') return false;
        const target = x.revisions.find(r => !r.current && r.ok);
        if (!target) return false;
        for (const r of x.revisions) r.current = false;
        target.current = true;
        x.revisions = [target, ...x.revisions.filter(r => r !== target)];
        if (record) triggeredEvents.push({ kind: 'act', id, what, at: clock });
        beginStart(x);
      } else if (what === 'start') {
        if (!['stopped', 'failed'].includes(x.status)) return false;
        if (record) triggeredEvents.push({ kind: 'act', id, what, at: clock });
        beginStart(x);
      } else if (what === 'stop' || what === 'restart') {
        if (!['running', 'starting', 'disconnected'].includes(x.status)) return false;
        if (record) triggeredEvents.push({ kind: 'act', id, what, at: clock });
        x._.stopAt = clock + 1500;
        x.pending = what;
        emit('state', { id, from: x.status, to: x.status, pending: what });
      } else return false;
      return true;
    }

    function trigger(what, record = true) {
      if (record) triggeredEvents.push({ kind: 'trig', what, at: clock });
      const running = instances.filter(x => x.status === 'running');
      if (what === 'burst') quietFrom = Infinity;
      if (what === 'burst' && running.length) {
        const x = byId['gpt-oss-20b']?.status === 'running' ? byId['gpt-oss-20b'] : running[0];
        x._.boost = clock + 30e3; x._.next = clock;
        for (let i = 0; i < x.parallel + 3; i++) x._.queue.push(drawRequest(x, clock));
      } else if (what === 'crash' && running.length) {
        const x = byId['gpt-oss-20b']?.status === 'running' ? byId['gpt-oss-20b'] : running[0];
        Object.assign(x._, { vram: 0, ram: 0, queue: [], next: 0 });
        for (const slot of x._.slots) { slot.req = null; slot.held = 0; }
        // 不等下一拍：最近一拍里它的读数抹掉，整机用量跟着重算
        for (const k of LIVE_KEYS) x._.buf[k][x._.buf[k].length - 1] = NaN;
        usage();
        setStatus(x, 'failed', {
          since: clock, restarts: 5, crashLoop: true, reason: '10 分钟内崩溃 5 次，已停止自动重启',
          logs: ['worker: CUDA error: device-side assert triggered', 'scheduler: worker 0 died unexpectedly', 'main: shutting down', 'systemd: start request repeated too quickly'],
        });
      } else if (what === 'heat') heatUntil = clock + 60e3;
      else if (what === 'swap') swapFrom = swapFrom ? 0 : clock;
      else if (what === 'offline') setConn('reconnecting');
      else if (what === 'online') setConn('live');
    }
    function setConn(next) {
      if (next === conn) return;
      const was = conn;
      conn = next;
      if (next === 'live' && was !== 'live') { catchUp(); lastLiveAt = clock; lastSampleWall = Date.now(); }
      emit('conn', conn);
    }
    function catchUp() {
      const target = Math.floor(Date.now() / TICK) * TICK;
      while (clock < target) tick();
    }

    /* 前两档从 2 秒采样聚合，后三档按作息曲线合成 */
    const coarse = {};
    function series(range) {
      const R = RANGES[range];
      return R.live ? liveSeries(range, R) : (coarse[range] ||= coarseSeries(range, R));
    }
    function smooth(src, w) {
      const out = new Array(src.length);
      for (let i = 0; i < src.length; i++) {
        if (!Number.isFinite(src[i])) { out[i] = NaN; continue; }
        let s = 0, c = 0;
        for (let j = Math.max(0, i - w + 1); j <= i; j++) if (Number.isFinite(src[j])) { s += src[j]; c++; }
        out[i] = s / c;
      }
      return out;
    }
    function bucket(src, k) {
      if (k === 1) return src.slice();
      const out = [];
      for (let i = src.length % k; i < src.length; i += k) {
        let s = 0, c = 0;
        for (let j = i; j < i + k; j++) if (Number.isFinite(src[j])) { s += src[j]; c++; }
        out.push(c ? s / c : NaN);
      }
      return out;
    }
    function latencyOf(x, t0, t1, key) {
      const mine = requests.filter(r => r.id === x.id && r.t > t0 - (x.perRequest ? 0 : MIN) && r.t <= t1); // 按分钟算的要取满第一分钟，不然窗口一挪它就变
      if (x.perRequest) return { points: mine.map(r => ({ t: r.t, v: r[key], req: r })) };
      const p50 = [], p95 = [];
      for (let m = Math.ceil(t0 / MIN) * MIN; m <= t1; m += MIN) {
        const vs = mine.filter(r => r.t > m - MIN && r.t <= m).map(r => r[key]).sort((a, b) => a - b);
        if (!vs.length) continue;
        p50.push({ t: m, v: vs[Math.floor((vs.length - 1) * .5)] });
        p95.push({ t: m, v: vs[Math.ceil((vs.length - 1) * .95)] });
      }
      return { p50, p95 };
    }
    function liveSeries(range, R) {
      const k = R.step / TICK, n = R.span / R.step, need = n * k;
      const times = bucketTimes(host._.times.slice(-need), k);
      const t1 = times[times.length - 1] || clock, t0 = t1 - R.span;
      const out = { range, step: R.step, n: times.length, t0, t1, times, live: true, inst: {}, host: {} };
      for (const x of instances) {
        const m = out.inst[x.id] = {};
        for (const key of LIVE_KEYS) {
          const raw = x._.buf[key].slice(-need);
          m[key] = bucket(raw, k);
        }
        m.ttft = latencyOf(x, t0, t1, 'ttft');
        m.itl = latencyOf(x, t0, t1, 'itl');
      }
      for (const key of HOST_KEYS) out.host[key] = bucket(host._.buf[key].slice(-need), k);
      return out;
    }
    const bucketTimes = (src, k) => {
      const out = [];
      for (let i = src.length % k; i < src.length; i += k) out.push(src[i + k - 1]);
      return out;
    };
    function coarseSeries(range, R) {
      const n = Math.round(R.span / R.step), t1 = Math.floor(end / R.step) * R.step, t0 = t1 - n * R.step;
      const times = Array.from({ length: n }, (_, i) => t0 + (i + 1) * R.step);
      const out = { range, step: R.step, n, t0, t1, times, live: false, inst: {}, host: {} };
      for (const k of HOST_KEYS) out.host[k] = new Array(n).fill(NaN);
      const gpu = new Array(n).fill(2);
      for (const x of instances) {
        const d = x._.def, m = out.inst[x.id] = Object.fromEntries(LIVE_KEYS.map(k => [k, new Array(n).fill(NaN)]));
        m.ttft = { p50: [], p95: [] }; m.itl = { p50: [], p95: [] };
        const born = end - (4 + x.slot * 5) * DAY, died = d.status === 'stopped' ? end - 31 * HOUR : Infinity;
        const prompt = Math.sqrt(d.prompt[0] * d.prompt[1]), outTok = Math.sqrt(d.out[0] * d.out[1]);
        for (let i = 0; i < n; i++) {
          const t = times[i];
          if (t < born || t > died) continue;
          const change = d.revs.find(r => t < end - r.ago && t > end - r.ago - 2 * R.step);
          if (change && R.step < 30 * MIN) continue;
          const hr = new Date(t).getHours() + new Date(t).getMinutes() / 60;
          const day = .1 + .9 * Math.pow(.5 - .5 * Math.cos(2 * Math.PI * (hr - 4) / 24), 1.5);
          const load = day * (.5 + .9 * noise(hash('d', d.id), t / (4 * HOUR))) * (.75 + .5 * r01('c', d.id, range, i));
          const older = d.revs.filter(r => t < end - r.ago).reduce((a, r) => a * r.speed, 1);
          const rps = load * .85 / d.gap, sp = d.sp * older * (.96 + .05 * r01('s', d.id, range, i));
          const ttft = prompt / d.pf * (1 + load * .8) * (.85 + .3 * r01('t', d.id, range, i)) + .05;
          const busy = rps * (ttft + outTok / sp);
          m.gen[i] = rps * outTok; m.pre[i] = rps * prompt; m.run[i] = busy; m.que[i] = Math.max(0, busy / d.par - .55) * 1.4;
          m.kv[i] = d.keep ? clamp(26 + 18 * noise(hash('k', d.id), t / HOUR), 0, 100) : clamp(busy * (prompt + outTok / 2) / (d.ctx * d.par) * 100, 0, 100);
          m.cpu[i] = d.cpu[0] + Math.min(1, busy / d.par) * d.cpu[1];
          m.vram[i] = sum(d.vram); m.ram[i] = d.ram; m.speed[i] = sp;
          gpu[i] += Math.min(1, busy) * (d.gpu[0] * .35 + d.gpu[1] * .65);
          if (rps > .002) {
            m.ttft.p50.push({ t, v: ttft }); m.ttft.p95.push({ t, v: ttft * (1.5 + .9 * r01('t9', d.id, range, i)) });
            m.itl.p50.push({ t, v: 1000 / sp }); m.itl.p95.push({ t, v: 1000 / sp * (1.08 + .12 * r01('i9', d.id, range, i)) });
          }
        }
      }
      const g = host.gpus[0]._, cards = host.gpus.length;
      for (let i = 0; i < n; i++) {
        const u = clamp(gpu[i] / cards, 0, 98);
        out.host.gpu[i] = u; out.host.power[i] = (g.idleW + (g.maxW - g.idleW) * u / 100) * cards;
        out.host.temp[i] = 41 + u / 100 * 36 + 3 * noise(9, i / 30); out.host.other[i] = host.otherVram;
        out.host.otherRam[i] = host.otherRam * (.94 + .12 * noise(5, i / 40)); out.host.swap[i] = 0;
      }
      return out;
    }

    /* 时间轴上的事件：改配置、失败、重启 */
    function marks(range) {
      const { span } = RANGES[range], list = [];
      for (const x of instances) {
        for (const r of x.revisions) if (clock - r.at < span) list.push({ t: r.at, id: x.id, kind: 'revision', text: r.summary });
        if (x.status === 'failed' && clock - x.since < span) list.push({ t: x.since, id: x.id, kind: 'failed', text: x.reason });
      }
      return list.sort((a, b) => a.t - b.t);
    }
    /* 某个实例在当前范围里的代表值：中位首 token 延迟、平均生成速度 */
    function summary(range, id) {
      const m = series(range).inst[id];
      const vs = (m.ttft.points || m.ttft.p50).map(p => p.v).sort((a, b) => a - b);
      const sp = m.speed.filter(Number.isFinite);
      return { ttft: vs.length ? vs[Math.floor((vs.length - 1) / 2)] : NaN, speed: sp.length ? sum(sp) / sp.length : NaN };
    }

    for (let i = 0; i < KEEP - 40; i++) tick();
    if (scene === 'crash') trigger('crash', false);
    for (let i = 0; i < 40; i++) tick();
    /* 从共享起点重放至切换时刻并还原手动触发事件，保证五套切稿看到同一份数据 */
    const applyReplay = ev => {
      if (ev.kind === 'act' && ev.id && ev.what) act(ev.id, ev.what, true);
      else if (ev.what) trigger(ev.what, true);
    };
    const replayEvents = Array.isArray(options.events) ? options.events.slice().sort((a, b) => a.at - b.at) : [];
    let evIdx = 0;
    while (clock < targetEnd && (targetEnd - clock) < 600e3) {
      while (evIdx < replayEvents.length && replayEvents[evIdx].at <= clock) {
        applyReplay(replayEvents[evIdx++]);
      }
      tick();
    }
    while (evIdx < replayEvents.length) applyReplay(replayEvents[evIdx++]);
    if (scene === 'offline') conn = 'reconnecting';
    lastLiveAt = clock;
    lastSampleWall = Date.now();

    return {
      RANGES, METRICS, instances, byId, host,
      get origin() { return origin; },
      get now() { return clock; },
      get lastLiveAt() { return lastLiveAt; },
      get lastSampleWall() { return lastSampleWall; },
      get events() { return triggeredEvents; },
      get conn() { return conn; },
      get requests() { return requests; },
      series, marks, summary, act, trigger,
      pause() { setConn('paused'); },
      resume() { setConn('live'); },
      on(name, fn) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(fn); return () => listeners.get(name).delete(fn); },
      start() {
        if (timer) return;
        timer = setInterval(() => { if (conn !== 'live') return; catchUp(); lastLiveAt = clock; lastSampleWall = Date.now(); emit('tick', clock); }, TICK);
      },
      destroy() { clearInterval(timer); timer = 0; listeners.clear(); },
    };
  }

  /* 数字格式：三套样稿读数一致 */
  const ok = Number.isFinite;
  const fmt = {
    tok: v => !ok(v) ? '—' : v === 0 ? '0' : v >= 10000 ? (v / 1000).toFixed(1) + 'K' : v >= 100 ? Math.round(v).toLocaleString('en-US') : v >= 10 ? v.toFixed(0) : v.toFixed(1),
    sec: v => !ok(v) ? '—' : v < 1 ? Math.round(v * 1000) + ' ms' : v < 10 ? v.toFixed(1) + ' s' : Math.round(v) + ' s',
    ms: v => !ok(v) ? '—' : (v < 10 ? v.toFixed(1) : Math.round(v)) + ' ms',
    count: v => !ok(v) ? '—' : v < 10 ? String(Math.round(v * 10) / 10) : String(Math.round(v)),
    pct: v => !ok(v) ? '—' : Math.round(v) + '%',
    gb: v => !ok(v) ? '—' : v.toFixed(1) + ' GB',
    watt: v => !ok(v) ? '—' : Math.round(v) + ' W',
    deg: v => !ok(v) ? '—' : Math.round(v) + ' °C',
    core: v => !ok(v) ? '—' : v.toFixed(1) + ' 核',
    clock: (t, s) => { const d = new Date(t), p = n => String(n).padStart(2, '0'); return `${p(d.getHours())}:${p(d.getMinutes())}${s ? ':' + p(d.getSeconds()) : ''}`; },
    day: t => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()}`; },
    span: ms => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s} 秒` : s < 3600 ? `${Math.floor(s / 60)} 分钟` : s < 86400 ? `${Math.floor(s / 3600)} 小时` : `${Math.floor(s / 86400)} 天`; },
    of(key, v) { return { gen: fmt.tok, pre: fmt.tok, run: fmt.count, que: fmt.count, kv: fmt.pct, ttft: fmt.sec, itl: fmt.ms, vram: fmt.gb, ram: fmt.gb, cpu: fmt.core, gpu: fmt.pct, power: fmt.watt, temp: fmt.deg, speed: fmt.tok }[key](v); },
  };

  // 详情页只读取样例身份，不启动第二套看板采样。
  function describe(id) {
    const item = CATALOG.find(x => x.id === id);
    if (!item) return null;
    const { fw, ver, port, model, ctx, par, boot } = item;
    return { name: id, catalogId: id, fw, ver, port, model, ctx, par, boot };
  }
  root.LLMSim = { create, RANGES, METRICS, fmt, describe };
})(typeof window === 'undefined' ? globalThis : window);

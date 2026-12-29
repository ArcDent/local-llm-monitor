/* 手机样式稿 v2 的虚构数据。全部字段对照 docs/api-reference.md，推理机器名、地址与实例名均为虚构示例。 */
(function (root) {
  'use strict';
  const POINTS = 90, STEP = 10_000;
  const BASE = new Date(2026, 11, 27, 14, 32, 8).getTime(), T0 = performance.now();
  const now = () => BASE + (performance.now() - T0);
  const two = n => String(n).padStart(2, '0');
  const clock = (ts = now(), sec = false) => { const d = new Date(ts); return `${two(d.getHours())}:${two(d.getMinutes())}${sec ? `:${two(d.getSeconds())}` : ''}`; };

  function seeded(seed) {
    let a = seed >>> 0;
    return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  }
  function bursts(seed, peak, busy, end, n = POINTS) {
    const rnd = seeded(seed), out = [];
    let left = 0, level = 0;
    for (let i = 0; i < n; i++) {
      if (left-- <= 0) { const on = rnd() < busy; level = on ? peak * (.55 + rnd() * .45) : 0; left = on ? 2 + rnd() * 7 : 1 + rnd() * 6; }
      out.push(level ? Math.max(0, level * (.86 + rnd() * .28)) : 0);
    }
    if (end !== undefined) for (let i = 1; i <= 4; i++) out[n - i] = end * (i === 1 ? 1 : .9 + rnd() * .2);
    return out;
  }
  function drift(seed, from, to, wobble, n = POINTS) {
    const rnd = seeded(seed);
    return Array.from({ length: n }, (_, i) => Math.max(0, from + (to - from) * i / (n - 1) + Math.sin(i / 7 + seed) * wobble + (rnd() - .5) * wobble));
  }

  /* ---------- 13 项看板可自选指标目录（与网页端 chartGroups 对齐） ---------- */
  const METRIC_GROUPS = [
    { id: 'throughput', label: '吞吐', items: ['generation_speed', 'prompt_throughput'] },
    { id: 'load', label: '负载', items: ['requests_processing', 'requests_queued', 'kv_ratio'] },
    { id: 'latency', label: '延迟', items: ['ttft', 'itl'] },
    { id: 'resources', label: '资源', items: ['vram', 'memory', 'cpu', 'gpu', 'power', 'temp'] },
  ];
  const METRICS = {
    generation_speed: { id: 'generation_speed', label: '生成速度', unit: 'tok/s', scope: 'inst', agg: 'range', note: '单请求平均生成速度，不含空闲时段' },
    prompt_throughput: { id: 'prompt_throughput', label: '提示处理吞吐', unit: 'tok/s', scope: 'inst', agg: 'sum', note: '每秒处理的输入提示词 token 总数' },
    requests_processing: { id: 'requests_processing', label: '处理中请求', unit: '', scope: 'inst', agg: 'sum', note: '当前正在推理的请求总数' },
    requests_queued: { id: 'requests_queued', label: '排队请求', unit: '', scope: 'inst', agg: 'sum', note: '等待推理槽位的排队请求数' },
    kv_ratio: { id: 'kv_ratio', label: 'KV 缓存占用', unit: '%', scope: 'inst', agg: 'max', note: '各实例最高占比；llama.cpp/Strata 含可复用缓存，vLLM 等只算活跃请求' },
    ttft: { id: 'ttft', label: '首 token 延迟', unit: 'ms', scope: 'inst', agg: 'max', note: '最近请求中位数；llama.cpp 与 Strata 不含排队时间' },
    itl: { id: 'itl', label: 'token 间隔', unit: 'ms', scope: 'inst', agg: 'max', note: '生成相邻 token 间隔；vLLM 按解码步统计' },
    vram: { id: 'vram', label: '显存', unit: 'GiB', scope: 'gpu', agg: 'sum', note: '监控显卡上已占用的显存总量' },
    memory: { id: 'memory', label: '内存', unit: 'GiB', scope: 'host', agg: 'sum', note: '推理机器当前已用物理内存' },
    cpu: { id: 'cpu', label: 'CPU 占用', unit: '核', scope: 'inst', agg: 'sum', note: '生产实例合计占用的逻辑核数' },
    gpu: { id: 'gpu', label: 'GPU 利用率', unit: '%', scope: 'gpu', agg: 'avg', note: '监控显卡平均算力利用率' },
    power: { id: 'power', label: '功耗', unit: 'W', scope: 'gpu', agg: 'sum', note: '监控显卡实时功耗合计' },
    temp: { id: 'temp', label: '温度', unit: '°C', scope: 'gpu', agg: 'max', note: '监控显卡最高核心温度' },
  };
  const METRIC_ORDER = METRIC_GROUPS.flatMap(g => g.items);
  const DEFAULT_METRICS = ['generation_speed', 'ttft', 'kv_ratio', 'vram', 'gpu', 'temp'];
  const METRIC_PRESETS = [
    { id: 'slim', label: '精简 4', list: ['ttft', 'kv_ratio', 'vram', 'gpu'] },
    { id: 'common', label: '常用 6', list: DEFAULT_METRICS },
    { id: 'all', label: '全选 13', list: METRIC_ORDER },
    { id: 'none', label: '全部隐藏', list: [] },
  ];

  const LOG = [
    'srv  load_model: loading model /srv/models/gguf/Qwen3-8B-Instruct-Q4_K_M.gguf',
    'llama_model_load: offloading 41 repeating layers to GPU',
    'llama_model_load: offloaded 42/42 layers to GPU',
    'ggml_cuda_device_malloc: failed to allocate CUDA0 buffer of size 6710886400',
    'llama_init_from_model: failed to initialize the context: failed to allocate buffer for kv cache',
    'srv  load_model: failed to load model, unable to create context',
    'main: exiting due to model loading error',
  ];
  const RUN_LOG = [
    'srv  http_server: listening on http://100.64.0.10:8081',
    'srv  load_model: loaded Qwen3-8B-Instruct-Q4_K_M.gguf in 4.2s (VRAM 8.0 GiB)',
    'slot 0 | task 4281 | prompt 1420 tok in 4.09s (347.2 tok/s) | gen 186 tok (46.1 tok/s)',
    'slot 1 | task 4282 | prompt 512 tok in 1.48s (345.9 tok/s) | gen 94 tok (45.8 tok/s)',
    'srv  metrics: kv_cache=31.2% active_slots=2/4 queue=0',
  ];
  const PORT_LOG = [
    'srv  main: starting llama-server b13302',
    'srv  load_model: loaded /srv/models/gguf/Qwen3-8B-Instruct-Q4_K_M.gguf',
    'srv  http_server: bind(100.64.0.10:8081) failed: Address already in use (errno 98)',
    'main: exiting due to listen error on port 8081',
  ];
  const longLog = (tail = LOG) => Array.from({ length: 200 }, (_, i) => i < 200 - tail.length ? `slot ${i % 4} | task ${4100 + i} | n_past = ${512 + i * 37}, n_tokens = ${64 + i % 90}` : tail[i - (200 - tail.length)]);

  /* ---------- 框架、模型、Strata、接管虚构目录 ---------- */
  const FRAMEWORKS = () => [
    { id: 'fw-llama', framework: 'llama.cpp', version: 'b13302', kind: 'downloaded', state: 'ready', params: 184, path: '/var/lib/llmon/frameworks/llama.cpp/b13302/llama-server', usedBy: ['chatbot', 'q4-test'] },
    { id: 'fw-vllm', framework: 'vLLM', version: '0.35.0', kind: 'uv', state: 'ready', params: 412, path: '/var/lib/llmon/frameworks/vllm-0.35.0', usedBy: ['coder'] },
    { id: 'fw-strata', framework: 'Strata', version: '0.2.41', kind: 'downloaded', state: 'ready', params: 96, path: '/var/lib/llmon/frameworks/strata-0.2.41', usedBy: [] },
    { id: 'fw-sglang', framework: 'SGLang', version: '1.0.1', kind: 'uv', state: 'ready', params: 328, path: '/var/lib/llmon/frameworks/sglang-1.0.1', usedBy: [] },
  ];
  const FW_RELEASES = {
    'llama.cpp': [{ tag: 'b13325', note: '推荐 · CUDA 12.8 预编译包', size: '68 MiB' }, { tag: 'b13310', note: 'CUDA 12.8 预编译包', size: '67 MiB' }],
    vLLM: [{ tag: '0.35.2', note: 'Python uv 虚拟环境安装', size: '约 1.8 GiB' }, { tag: '0.35.0', note: '已登记', size: '约 1.8 GiB' }],
    SGLang: [{ tag: '1.0.3', note: 'Python uv 虚拟环境安装', size: '约 1.6 GiB' }],
    KTransformers: [{ tag: '0.7.3', note: 'Python uv 虚拟环境安装', size: '约 2.1 GiB' }],
    Strata: [{ tag: '0.2.43', note: '控制包 + 主引擎包（CUDA）', size: '142 MiB' }],
  };
  const PARAM_CATALOG = [
    { flag: '--ctx-size', type: 'int', common: true, desc: '上下文窗口长度（token 数）' },
    { flag: '--parallel', type: 'int', common: true, desc: '同时处理的并发槽位数' },
    { flag: '--n-gpu-layers', type: 'int', common: true, desc: '卸载到 GPU 的层数，999 表示全部' },
    { flag: '--flash-attn', type: 'bool', common: true, desc: '开启 Flash Attention 降低显存占用' },
    { flag: '--cache-type-k', type: 'enum', values: ['f16', 'q8_0', 'q4_0'], common: true, desc: 'KV 缓存 K 量化类型' },
    { flag: '--cache-type-v', type: 'enum', values: ['f16', 'q8_0', 'q4_0'], common: false, desc: 'KV 缓存 V 量化类型' },
    { flag: '--batch-size', type: 'int', common: false, desc: '单次提示处理的批大小' },
    { flag: '--reasoning-format', type: 'enum', values: ['none', 'deepseek', 'auto'], common: false, desc: '思考内容解析格式' },
  ];
  const MODEL_DIRS = () => ['/srv/models/gguf', '/srv/models/hf'];
  const MODELS = () => [
    { path: '/srv/models/gguf/Qwen3-8B-Instruct-Q4_K_M.gguf', name: 'Qwen3-8B-Instruct-Q4_K_M.gguf', format: 'GGUF', role: '主权重', sizeGib: 5.0, fws: ['llama.cpp'] },
    { path: '/srv/models/gguf/Qwen3-30B-A3B-Q4_K_M.gguf', name: 'Qwen3-30B-A3B-Q4_K_M.gguf', format: 'GGUF', role: '主权重', sizeGib: 17.6, fws: ['llama.cpp'] },
    { path: '/srv/models/gguf/Qwen3-VL-8B-mmproj-F16.gguf', name: 'Qwen3-VL-8B-mmproj-F16.gguf', format: 'GGUF', role: '配套权重', sizeGib: 1.3, fws: ['llama.cpp'] },
    { path: '/srv/models/hf/Qwen3-Coder-14B-AWQ', name: 'Qwen3-Coder-14B-AWQ', format: 'HF', role: '主权重', sizeGib: 8.8, fws: ['vLLM', 'SGLang'] },
    { path: '/srv/models/hf/DeepSeek-R1-Distill-14B-FP8', name: 'DeepSeek-R1-Distill-14B-FP8', format: 'HF', role: '主权重', sizeGib: 14.2, fws: ['vLLM', 'SGLang'] },
    { path: '/srv/models/gguf/strata/qwen3-30b-a3b-q4.json', name: 'Qwen3-30B-A3B · Q4（32K）', format: 'Strata', role: '模型配置', sizeGib: 16.4, fws: ['Strata'] },
  ];
  const STRATA_FAMILIES = [
    { id: 'qwen3-moe', title: 'Qwen3 MoE', note: '适合 24 GiB 单卡与大内存混合推理', contexts: [32768, 65536, 131072], defaultCtx: 65536, specs: [
      { id: '30B-A3B-Q4', download: '16.4 GiB', vram: '10.2 GiB', ram: '8.4 GiB', verdict: 'fits', rec: true, note: '推荐 · 单卡 4090 可全速运行' },
      { id: '30B-A3B-Q8', download: '30.8 GiB', vram: '18.6 GiB', ram: '16.0 GiB', verdict: 'slower', note: '部分专家常驻内存，速度略慢' },
      { id: '235B-A22B-Q4', download: '124.0 GiB', vram: '22.4 GiB', ram: '112.0 GiB', verdict: 'no', note: '超出当前推理机器可用内存' },
    ] },
    { id: 'hy4', title: 'Hy4 MoE', note: '官方主引擎直接加载 GGUF 规格', contexts: [32768, 131072], defaultCtx: 32768, specs: [
      { id: 'Hy4-Mini-Q4', download: '11.8 GiB', vram: '9.4 GiB', ram: '4.2 GiB', verdict: 'fits', rec: true, note: '轻量快速，适合日常助手' },
      { id: 'Hy4-Pro-Q4', download: '38.2 GiB', vram: '21.0 GiB', ram: '22.5 GiB', verdict: 'slower', note: '需要腾出部分显存' },
    ] },
  ];
  const TAKEOVER_SERVICES = () => [
    { unit: 'llama-legacy-chat.service', eligible: true, binary: '/usr/local/bin/llama-server', listen: '100.64.0.10:8090', model: '/srv/models/gguf/Qwen3-8B-Instruct-Q4_K_M.gguf', diffs: [
      { field: '--metrics', actual: '未开启', expected: '自动开启（用于监控吞吐与排队）' },
      { field: 'RestartSec', actual: '5s', expected: '15s' },
    ], blockers: [] },
    { unit: 'llama-router-multi.service', eligible: false, problem: '这个服务同时带多个模型，暂不支持自动接管', binary: '/usr/local/bin/llama-server', listen: '127.0.0.1:8095', model: 'router mode', diffs: [], blockers: [] },
  ];
  const TASKS = () => [
    { id: 'dl-1', kind: 'download', title: '下载 llama.cpp b13325', state: 'running', step: '正在下载预编译包', doneMib: 42, totalMib: 68, created: now() - 48_000 },
    { id: 'prep-1', kind: 'prepare', title: '准备 Strata · Qwen3-30B-A3B-Q4', state: 'done', step: '已生成模型配置', doneMib: 16800, totalMib: 16800, created: now() - 7_200_000 },
    { id: 'prep-2', kind: 'prepare', title: '准备 Strata · Hy4-Mini-Q4', state: 'failed', step: '下载权重中断', error: '远端连接提前关闭，可点击重试续传', doneMib: 4200, totalMib: 12080, created: now() - 3_600_000 },
  ];

  /* ---------- 实例与机器构造 ---------- */
  let serial = 0;
  function inst(name, extra) {
    serial++;
    const on = (extra?.state || 'running') === 'running';
    const gen = extra?.gen !== undefined ? extra.gen : (on ? 0 : null);
    const it = {
      id: name, name, displayName: '', state: 'running', fw: 'llama.cpp b13302', fwId: 'fw-llama',
      model: `${name}.gguf`, modelPath: `/srv/models/gguf/${name}.gguf`, companionPaths: [],
      host: '100.64.0.10', port: 8080 + serial,
      ids: [name], rev: 18, lastHealthyRev: 17, autostart: serial <= 2, startOrder: serial * 10,
      gen, speed: on && gen ? +(gen / Math.max(1, extra?.proc || 1)).toFixed(1) : null,
      prompt: on ? 0 : 0, proc: 0, queue: 0, vram: on ? 4 : 0, ram: on ? 1.8 : 0, cpu: on ? 0.4 : 0,
      ttft: 640, itl: 22, noQueue: true, itlNote: '', kv: .18, kvNote: '含留着复用的提示缓存',
      restarts: 0, since: now() - 86_400_000 * 1.4, reason: '', short: '', log: on ? longLog(RUN_LOG) : [],
      blocked: '', portInUse: false, nextAction: '',
      args: [{ flag: '--ctx-size', value: '32768' }, { flag: '--parallel', value: '4' }, { flag: '--n-gpu-layers', value: '999' }, { flag: '--flash-attn', value: '' }],
      env: [{ key: 'CUDA_VISIBLE_DEVICES', value: '0' }],
      restartSec: 15, healthTimeoutSec: 180, apiKeyFile: '',
      revisions: [
        { rev: 18, current: true, healthy: on, at: '今天 10:14', summary: '上下文调整到 32768' },
        { rev: 17, current: false, healthy: true, at: '昨天 21:40', summary: '开启 Flash Attention' },
        { rev: 16, current: false, healthy: true, at: '12 月 24 日', summary: '首次创建生产实例' },
      ],
      color: `var(--c${(serial - 1) % 12 + 1})`,
      ...extra,
    };
    it.addr = `${it.host}:${it.port}`;
    it.series ??= it.state === 'running' ? bursts(serial * 97 + 5, Math.max(18, (it.gen || 0) * 1.15), it.gen ? .72 : .3, it.gen || 0) : new Array(POINTS).fill(null);
    it.metrics ??= {
      generation_speed: it.state === 'running' ? bursts(serial * 17 + 3, Math.max(24, (it.speed || 32) * 1.1), it.gen ? .7 : .2, it.speed || 0) : new Array(POINTS).fill(null),
      prompt_throughput: it.state === 'running' ? bursts(serial * 23 + 9, Math.max(120, (it.prompt || 180) * 1.1), it.prompt ? .65 : .2, it.prompt || 0) : new Array(POINTS).fill(null),
      requests_processing: it.state === 'running' ? bursts(serial * 29 + 1, Math.max(2, (it.proc || 1) + 1), it.proc ? .7 : .2, it.proc || 0).map(v => Math.round(v)) : new Array(POINTS).fill(null),
      requests_queued: it.state === 'running' ? bursts(serial * 31 + 2, Math.max(1, it.queue || 0), it.queue ? .45 : .05, it.queue || 0).map(v => Math.round(v)) : new Array(POINTS).fill(null),
      kv_ratio: it.state === 'running' ? drift(serial * 37, Math.max(4, it.kv * 100 - 8), it.kv * 100, 3) : new Array(POINTS).fill(null),
      ttft: it.state === 'running' ? drift(serial * 41, Math.max(180, it.ttft - 220), it.ttft, 90) : new Array(POINTS).fill(null),
      itl: it.state === 'running' ? drift(serial * 43, Math.max(12, it.itl - 5), it.itl, 3) : new Array(POINTS).fill(null),
      vram: it.state === 'running' ? drift(serial * 47, it.vram, it.vram, .08) : new Array(POINTS).fill(null),
      memory: it.state === 'running' ? drift(serial * 53, it.ram, it.ram, .15) : new Array(POINTS).fill(null),
      cpu: it.state === 'running' ? drift(serial * 59, Math.max(.1, it.cpu - .2), it.cpu, .3) : new Array(POINTS).fill(null),
    };
    return it;
  }

  const gpu = (index, extra) => ({
    id: `gpu-${index}`, index, name: 'RTX 4090', temp: 62, power: 218, util: .87, total: 24, other: 1.0,
    monitored: true, note: index === 0 ? '主推理卡' : '', procFilter: 'all', parts: [], ...extra,
    temps: drift(index + 3, (extra?.temp ?? 62) - 6, extra?.temp ?? 62, 1.6),
    utils: bursts(index * 31 + 7, 96, .7, (extra?.util ?? .87) * 100).map(v => Math.min(100, v)),
    powers: drift(index * 19 + 5, Math.max(25, (extra?.power ?? 218) - 42), extra?.power ?? 218, 12),
  });
  const ADDRS = () => [
    { url: 'https://192.168.1.20:8766', kind: 'lan', state: 'ok' },
    { url: 'https://100.64.0.10:8766', kind: 'ts', state: 'ok' },
    { url: 'https://llm.example.com', kind: 'domain', state: 'never' },
  ];
  function machine(name, extra) {
    const insts = extra?.insts || [];
    const forwardModels = insts.flatMap(i => (i.ids || []).map(mid => ({ id: mid, inst: i.id })));
    return {
      ts: BASE - 8000, id: name, name, key: 'full', version: 'v0.3.0', addrs: ADDRS(), route: 0, stale: 0, checked: now() - 6 * 60_000,
      hostSpec: { cpu: 'AMD Ryzen 9 7950X', cores: 16, threads: 32, memTotal: 64, memUsed: 24.3, probedAt: '今天 08:12' },
      hostMemSeries: drift(88, 22.8, 24.3, .4),
      insts: [], gpus: [], alerts: [], recent: [],
      frameworks: FRAMEWORKS(), fwDir: '/var/lib/llmon/frameworks',
      modelDirs: MODEL_DIRS(), models: MODELS(),
      takeover: TAKEOVER_SERVICES(),
      tasks: TASKS(),
      forward: { enabled: true, listen: '100.64.0.10:8200', state: 'listening', active: 2, outdated: false, keyFile: '/var/lib/llmon/entry.key', tlsCert: '', tlsKey: '', adopt: null, models: forwardModels },
      ...extra,
    };
  }

  const chatbot = extra => inst('chatbot', {
    gen: 46, speed: 38.4, prompt: 347, proc: 2, vram: 8.5, ram: 4.2, cpu: 1.4, ttft: 1500, itl: 26, kv: .31,
    ids: ['chat', 'chatbot'], host: '100.64.0.10', port: 8081,
    model: 'Qwen3-8B-Instruct-Q4_K_M.gguf', modelPath: '/srv/models/gguf/Qwen3-8B-Instruct-Q4_K_M.gguf', ...extra,
  });
  const coder = extra => inst('coder', {
    gen: 28, speed: 28.0, prompt: 118, proc: 1, vram: 10.0, ram: 5.1, cpu: 0.9, ttft: 820, itl: 35, kv: .14,
    fw: 'vLLM 0.35.0', fwId: 'fw-vllm', noQueue: false, itlNote: '按解码步统计', kvNote: '只算正在处理的请求',
    host: '127.0.0.1', port: 18001, ids: ['coder'],
    model: 'Qwen3-Coder-14B-AWQ', modelPath: '/srv/models/hf/Qwen3-Coder-14B-AWQ', ...extra,
  });
  const q4 = extra => inst('q4-test', {
    state: 'stopped', vram: 0, ram: 0, cpu: 0, gen: null, speed: null, autostart: false,
    host: '100.64.0.10', port: 8082, ids: ['q4-test'],
    model: 'Qwen3-30B-A3B-Q4_K_M.gguf', modelPath: '/srv/models/gguf/Qwen3-30B-A3B-Q4_K_M.gguf',
    since: now() - 86_400_000 * 2, ...extra,
  });

  const daily = () => {
    serial = 0;
    const list = [chatbot(), coder(), q4()];
    return machine('home-linux', {
      insts: list,
      gpus: [gpu(0, { parts: [{ id: 'chatbot', gib: 8.5 }, { id: 'coder', gib: 10.0 }] })],
      tasks: [TASKS()[1]], // 日常场景只留已完成历史，不亮红点
    });
  };
  const dailyThree = () => {
    serial = 0;
    const list = [
      chatbot(),
      coder(),
      inst('embed-zh', { gen: 0, speed: null, prompt: 84, proc: 0, vram: 1.8, ram: 1.1, cpu: 0.3, ttft: 110, itl: 8, kv: .04, host: '127.0.0.1', port: 18002, ids: ['embed'], model: 'bge-m3-q8.gguf' }),
      q4(),
    ];
    return machine('home-linux', {
      insts: list,
      gpus: [gpu(0, { parts: [{ id: 'chatbot', gib: 8.5 }, { id: 'coder', gib: 10.0 }, { id: 'embed-zh', gib: 1.8 }] })],
      tasks: [TASKS()[1]],
    });
  };

  const FAIL = '显存不足，还差 2.6 GiB。上下文长度 32768 需要 6.3 GiB 的 KV 缓存，显卡 0 只剩 3.7 GiB。';
  const failed = extra => chatbot({
    state: 'failed', gen: null, speed: null, proc: 0, vram: 0, ram: 0, cpu: 0,
    reason: FAIL, short: '显存不足，还差 2.6 GiB', log: longLog(LOG),
    series: bursts(102, 46, .7).map((v, i) => (i > 74 ? null : v)), since: now() - 4 * 60_000, restarts: 5, ...extra,
  });
  const portFailed = extra => chatbot({
    state: 'failed', portInUse: true, gen: null, speed: null, proc: 0, vram: 0, ram: 0, cpu: 0,
    reason: '端口 8081 已被其他程序占用，生产实例无法监听该地址。', short: '端口 8081 被占用',
    log: longLog(PORT_LOG), since: now() - 2 * 60_000, restarts: 1, ...extra,
  });

  const NAMES = ['chatbot', 'coder', 'gpt-oss-20b', 'qwen3-30b-a3b-instruct-2512-awq-long-ctx', 'embed-zh', 'rerank-v3', 'vision-mini', 'draft-4b', 'voice-tts-main', 'translate', 'summary-night', 'glimmer-bf16', 'ling-flash', 'hy4-gguf', 'agent-main', 'agent-spare', 'eval-01', 'eval-02', 'notes', 'sandbox'];
  function crowd() {
    serial = 0;
    const states = { 5: 'starting', 7: 'stopped', 8: 'failed', 11: 'disconnected', 14: 'unavailable', 17: 'stopped', 18: 'stopped' };
    const insts = NAMES.map((name, i) => {
      const state = states[i] || 'running', on = state === 'running';
      const gen = on ? [1200, 46, 830, 2100, 0, 0, 340, 0, 0, 760, 0, 0, 1900, 640, 0, 1100, 83, 0, 0, 1000][i] : null;
      return inst(name, {
        state, gen, speed: gen ? +(gen / (1 + i % 3)).toFixed(1) : null, prompt: gen ? Math.round(gen * 2.4) : 0,
        proc: gen ? 1 + i % 3 : 0, queue: name === 'translate' ? 1 : 0, vram: on ? 3 + i % 5 : 0, ram: on ? 2.1 : 0, cpu: on ? 0.6 : 0,
        host: '127.0.0.1', port: 18001 + i, startAt: state === 'starting' ? now() - 42_000 : 0, portInUse: state === 'failed',
        reason: state === 'failed' ? '端口 18009 已被别的程序占用。' : state === 'disconnected' ? '推理机器连不上 systemd' : state === 'unavailable' ? '读不到服务状态' : '',
        short: '端口 18009 被占用', log: state === 'failed' ? longLog(PORT_LOG) : longLog(RUN_LOG),
      });
    });
    const gpus = Array.from({ length: 8 }, (_, i) => gpu(i, { name: i < 6 ? 'RTX 4090' : 'RTX 6000 Ada', total: i < 6 ? 24 : 48, temp: [62, 71, 87, 58, null, 66, 54, 49][i], power: [218, 301, 412, 160, 143, 220, 98, 71][i], util: [.87, .92, .99, .4, .35, .7, .1, 0][i], usedOnly: [17, 21, 23, 9, 8, 15, 6, 2][i], legacy: true }));
    return machine('推理工作站-二楼机房-八卡-主用-请勿关机-2026', {
      insts, gpus, alerts: [
        { id: 'a1', kind: 'failed', inst: 'voice-tts-main', title: 'voice-tts-main 启动失败', text: '端口 18009 被占用' },
        { id: 'a2', kind: 'gpu', gpu: 2, title: '显卡 2 温度 87°C', text: '提醒温度 85°C' },
      ],
    });
  }

  const home = () => {
    serial = 0;
    return machine('nas-lab', { route: 1, insts: [inst('embed-zh', { gen: 0, vram: 2, ram: 1.2, cpu: 0.2 })], gpus: [gpu(0, { name: 'RTX 3060', total: 12, temp: 44, util: .05, power: 32, other: 0, parts: [{ id: 'embed-zh', gib: 2 }] })], checked: now() - 8 * 60_000, tasks: [] });
  };
  const spare = () => {
    serial = 0;
    return machine('office-4090', {
      route: 2, insts: [failed({ id: 'gpt-oss', name: 'gpt-oss' }), inst('draft', { gen: 22, speed: 22, proc: 1, vram: 5, queue: 3 })],
      gpus: [gpu(0, { temp: 79, parts: [{ id: 'draft', gib: 5 }] })],
      alerts: [{ id: 'o1', kind: 'failed', inst: 'gpt-oss', title: 'gpt-oss 启动失败', text: '显存不足，还差 2.6 GiB' }, { id: 'o2', kind: 'queue', inst: 'draft', title: 'draft 在排队', text: '3 个请求，已持续 40 秒' }],
      checked: now() - 5 * 60_000, tasks: [],
    });
  };

  /* ---------- 推荐档位（开启生产） ---------- */
  function recommendFor(fwId, modelPath) {
    const big = /30B|14B|DeepSeek/i.test(modelPath);
    return [
      { id: 'speed', label: '速度优先', ctx: 16384, parallel: 1, vram: big ? 13.8 : 6.4, ram: 1.9, fit: 'good', fitText: '放得下', basis: '张量实账，已校准 3 次', args: [{ flag: '--ctx-size', value: '16384' }, { flag: '--parallel', value: '1' }, { flag: '--n-gpu-layers', value: '999' }] },
      { id: 'long_context', label: '长上下文', ctx: 65536, parallel: 1, vram: big ? 18.4 : 9.8, ram: 2.6, fit: big ? 'warn' : 'good', fitText: big ? '显存较紧' : '放得下', basis: 'KV 缓存用 q8_0', args: [{ flag: '--ctx-size', value: '65536' }, { flag: '--parallel', value: '1' }, { flag: '--cache-type-k', value: 'q8_0' }] },
      { id: 'concurrent', label: '多并发', unavailable: fwId === 'fw-strata', ctx: 32768, parallel: 4, vram: big ? 21.8 : 11.4, ram: 3.4, fit: big ? 'bad' : 'good', fitText: fwId === 'fw-strata' ? '该模型配置不可用' : big ? '显存不足' : '放得下', basis: '4 槽并行', args: [{ flag: '--ctx-size', value: '32768' }, { flag: '--parallel', value: '4' }] },
    ];
  }

  /* ---------- 演示场景 ---------- */
  const UPDATES = 'IDLE CHECKING LATEST AVAILABLE NOT_ALLOWED LOADING PAUSED VERIFYING INSTALLING READY OFFLINE SOURCE_DOWN CUT NO_SPACE BAD_SUM BAD_SIGNATURE'.split(' ');
  function sample(count, recorded = count) {
    const x = dailyThree();
    serial = 3;
    x.insts = x.insts.slice(0, 3);
    while (x.insts.length < Math.max(count, recorded)) x.insts.push(inst(`model-${serial + 1}`, { gen: 12, proc: 1 }));
    x.insts.length = Math.max(count, recorded);
    x.insts.forEach((i, n) => {
      if (n >= count) i.state = 'stopped';
      if (n >= recorded) { i.series.fill(null); Object.values(i.metrics).forEach(a => a.fill(null)); i.gen = null; }
    });
    x.gpus[0].parts = x.gpus[0].parts.filter(p => x.insts.some(i => i.id === p.id && i.state === 'running'));
    x.forward.models = x.insts.flatMap(i => i.ids.map(id => ({ id, inst: i.id })));
    return x;
  }
  const SCENES = [
    ['daily', '日常（模型筛选 + 6 项指标）', '看板与指标', () => ({ machines: [dailyThree()] })],
    ...[['history', 0, 2, '仅历史'], ['waiting', 1, 0, '等待采样'], ['one', 1, 1, '一个模型'], ['two', 2, 2, '两个模型'], ['four', 4, 4, '四个模型'], ['six', 6, 6, '六个模型'], ['seven', 7, 7, '第七个聚焦'], ['eight', 3, 8, '八条采样'], ['nine', 3, 9, '九条采样']].map(([id, n, k, name]) => [id, name, '模型筛选', () => ({ machines: [sample(n, k)], ui: id === 'seven' ? { focusModel: 'model-7' } : {} })]),
    ...[1, 3].map(n => [n === 1 ? 'recovered' : 'recent', `已恢复异常 ${n} 条`, '看板与指标', () => {
      const x = daily(); x.recent = ['chatbot 排队已恢复', '显卡 0 温度已恢复', 'coder 已恢复运行'].slice(0, n).map((text, id) => ({ id: String(id), text })); return { machines: [x] };
    }]),
    ['connecting', '首次连接', '权限与异常', () => ({ machines: [{ ...daily(), loading: true }] })],
    ['read_error', '读取失败', '权限与异常', () => ({ machines: [{ ...daily(), error: '读取失败，请重试' }] })],
    ['overnight', '跨日离线', '权限与异常', () => ({ machines: [{ ...daily(), ts: new Date(2026, 11, 28, 0, 6).getTime(), offline: true, away: true, stale: BASE }] })],
    ['no_cache', '离线无缓存', '权限与异常', () => ({ machines: [{ ...sample(1, 0), ts: null, offline: true, stale: BASE }] })],
    ['trying', '正在连接地址', '显卡与设置', () => { const x = daily(); x.addrs[1].state = 'trying'; return { machines: [x], ui: { tab: 'set', sub: { kind: 'box', id: x.id } } }; }],
    ['many_weights', '查找权重', '管理操作', () => { const x = daily(); for (let n = 0; n < 12; n++) x.models.push({ ...x.models[0], name: `model-${n}.gguf`, path: `/srv/models/model-${n}.gguf` }); return { machines: [x], ui: { tab: 'ops', sub: { kind: 'launch' } } }; }],
    ['unknown', '后台任务总量未知', '管理操作', () => { const x = daily(); x.tasks = TASKS(); x.tasks[0].totalMib = null; return { machines: [x] }; }],
    ['weights', '模型权重', '管理操作', () => ({ machines: [daily()], ui: { tab: 'ops', sub: { kind: 'models' } } })],
    ['install', '发现与安装', '管理操作', () => ({ machines: [daily()], ui: { tab: 'ops', sub: { kind: 'frameworks', seg: 'install' } } })],
    ...['home', 'permission', 'scan', 'notice'].map((step, i) => ['bind_' + step, ['绑定首页', '相机权限', '扫码', '通知选择'][i], '绑定', () => ({ machines: step === 'notice' ? [daily()] : [], ui: { bind: { step } } })]),
    ...UPDATES.map((st, i) => [st === 'LOADING' ? 'upload' : st === 'AVAILABLE' ? 'upnew' : 'up_' + st.toLowerCase(), ['待检查', '正在检查', '已是最新', '有新版本', '需要授权', '正在下载', '已暂停', '核对中', '安装中', '准备安装', '没有网络', '更新源不可用', '下载中断', '空间不足', '校验失败', '签名异常'][i], '更新', () => ({ machines: [daily()], ui: { tab: 'set', up: { st, got: 4 } } })]),
    ['focus', '聚焦模型联动', '看板与指标', () => ({ machines: [dailyThree()], ui: { focusModel: 'chatbot' } })],
    ['allmetrics', '全选 13 项指标 + 展开详图', '看板与指标', () => ({ machines: [dailyThree()], ui: { metrics: [...METRIC_ORDER], expMetric: 'kv_ratio' } })],
    ['picker', '自选指标面板展开', '看板与指标', () => ({ machines: [dailyThree()], ui: { pickMetrics: true } })],
    ['crowd', '20 实例（紧凑色块拼块）', '看板与指标', () => ({ machines: [crowd()] })],
    ['alerts', '异常 + 进行中任务', '看板与指标', () => {
      const m = daily();
      Object.assign(m.insts[0], failed());
      Object.assign(m.insts[1], { gen: 38, proc: 4, queue: 3, queueAlert: true });
      Object.assign(m.gpus[0], { temp: 87, parts: [{ id: 'coder', gib: 10 }] });
      m.tasks = TASKS();
      m.alerts = [
        { id: 'f', kind: 'failed', inst: 'chatbot', title: 'chatbot 启动失败', text: '显存不足，还差 2.6 GiB' },
        { id: 'q', kind: 'queue', inst: 'coder', title: 'coder 在排队', text: '3 个请求，已持续 40 秒' },
        { id: 'g', kind: 'gpu', gpu: 0, title: '显卡 0 温度 87°C', text: '提醒温度 85°C' },
      ];
      return { machines: [m, home(), spare()] };
    }],
    ['empty', '空态（引导开启生产）', '看板与指标', () => { const m = daily(); m.insts = []; m.gpus = []; m.tasks = []; return { machines: [m] }; }],

    ['ops', '管理操作台', '管理操作', () => { const m = daily(); m.tasks = TASKS(); return { machines: [m], ui: { tab: 'ops' } }; }],
    ['launch', '开启生产（安排新实例）', '管理操作', () => ({ machines: [daily()], ui: { tab: 'ops', sub: { kind: 'launch' } } })],
    ['entry', '统一端口与模型标识', '管理操作', () => ({ machines: [daily()], ui: { tab: 'ops', sub: { kind: 'entry' } } })],
    ['models', '模型与 Strata 准备', '管理操作', () => ({ machines: [daily()], ui: { tab: 'ops', sub: { kind: 'models', seg: 'strata' } } })],
    ['frameworks', '框架版本与在线安装', '管理操作', () => { const m = daily(); m.tasks = TASKS(); return { machines: [m], ui: { tab: 'ops', sub: { kind: 'frameworks' } } }; }],
    ['takeover', '接管已有服务', '管理操作', () => ({ machines: [daily()], ui: { tab: 'ops', sub: { kind: 'takeover' } } })],
    ['autostart', '开机自启顺序', '管理操作', () => ({ machines: [daily()], ui: { tab: 'ops', sub: { kind: 'autostart' } } })],
    ['tasks', '后台任务中心', '管理操作', () => { const m = daily(); m.tasks = TASKS(); return { machines: [m], ui: { tab: 'ops', sub: { kind: 'tasks' } } }; }],

    ['detail', '实例详情（概览与改端口）', '实例操作', () => ({ machines: [daily()], ui: { detail: 'chatbot', detailTab: 'over' } })],
    ['detail_cfg', '实例详情（配置与保存条）', '实例操作', () => ({ machines: [daily()], ui: { detail: 'chatbot', detailTab: 'cfg' } })],
    ['detail_portbad', '端口冲突一键换端口', '实例操作', () => { const m = daily(); Object.assign(m.insts[0], portFailed()); return { machines: [m], ui: { detail: 'chatbot', detailTab: 'over' } }; }],
    ['failed', '显存不足失败与日志', '实例操作', () => { const m = daily(); Object.assign(m.insts[0], failed()); return { machines: [m], ui: { detail: 'chatbot', detailTab: 'over' } }; }],

    ['gpu', '显卡监控与备注开关', '显卡与设置', () => ({ machines: [dailyThree()], ui: { tab: 'gpu' } })],
    ['settings', '设置首页', '显卡与设置', () => ({ machines: [daily(), home(), spare()], ui: { tab: 'set' } })],
    ['operate_key', '看和启停密钥（权限提示）', '权限与异常', () => { const m = daily(); m.key = 'operate'; return { machines: [m], ui: { tab: 'ops' } }; }],
    ['viewer', '只读密钥', '权限与异常', () => { const m = daily(); m.key = 'read'; return { machines: [m] }; }],
    ['stale', '断线与数据过期', '权限与异常', () => { const m = daily(); Object.assign(m, { ts: BASE - 108_000, stale: now() - 100_000, offline: true, checked: now() - 52 * 60_000 }); m.addrs.forEach(a => { a.state = 'fail'; a.reason = '连接超时'; }); return { machines: [m] }; }],
    ['bind_full', '绑定核对（推荐完全权限）', '权限与异常', () => ({ machines: [], ui: { bind: { step: 'verify', done: true, key: 'full' } } })],

    ['box', '一台推理机器', '显卡与设置', () => ({ machines: [daily()], ui: { tab: 'set', sub: { kind: 'box', id: 'home-linux' } } })],
    ['notes', '通知开关', '显卡与设置', () => ({ machines: [daily()], ui: { tab: 'set', sub: { kind: 'notes' } } })],
    ['manual', '手动填写', '绑定', () => ({ machines: [], ui: { bind: { step: 'manual' } } })],
    ['verify', '核对', '绑定', () => ({ machines: [], ui: { bind: { step: 'verify', done: true, key: 'operate' } } })],
    ['readonly', '扫到只读密钥', '绑定', () => ({ machines: [], ui: { bind: { step: 'verify', done: true, key: 'read' } } })],
    ['update', '同一台再扫一次', '绑定', () => ({ machines: [daily()], ui: { tab: 'set', bind: { step: 'update' } } })],
  ].map(([id, name, group, make]) => ({ id, name, group, make }));

  // 各时间范围有独立样本，读取完成才替换整套曲线。
  function history(x, range, request) {
    const factor = { '15m': 1, '1h': 4, '24h': 96 }[range];
    const points = a => factor === 1 ? a.slice() : a.map((v, i) => v == null ? null : a[(i * factor + 1) % a.length]);
    return {
      machineId: x.id, range, request, ts: x.ts, grid: x.grid,
      insts: Object.fromEntries(x.insts.map(i => [i.id, { series: points(i.series), metrics: Object.fromEntries(Object.entries(i.metrics).map(([k, v]) => [k, points(v)])) }])),
      gpus: x.gpus.map(g => ({ utils: points(g.utils), temps: points(g.temps), powers: points(g.powers) })), hostMemSeries: points(x.hostMemSeries)
    };
  }
  function tick(m, rnd = Math.random) {
    if (m.offline) return;
    for (const it of m.insts) {
      if (it.state !== 'running') continue;
      if (it.gen) { it.gen = Math.max(4, it.gen * (.95 + rnd() * .1)); it.speed = +(it.gen / Math.max(1, it.proc || 1)).toFixed(1); }
      if (it.ttft) it.ttft = Math.max(120, it.ttft * (.97 + rnd() * .06));
      if (it.prompt) it.prompt = Math.max(20, it.prompt * (.94 + rnd() * .12));
    }
    for (const g of m.gpus) {
      if (g.power) g.power = Math.max(20, g.power + (rnd() - .5) * 8);
      g.util = Math.min(1, Math.max(0, g.util + (rnd() - .5) * .04));
    }
    for (const t of m.tasks) {
      if (t.state === 'running' && t.totalMib) {
        t.doneMib = Math.min(t.totalMib, t.doneMib + 1.2 + rnd() * 1.4);
        if (t.doneMib >= t.totalMib) { t.state = 'done'; t.step = '已安装并登记'; }
      }
    }
  }
  function append(m, n = 3) {
    if (m.offline) return;
    m.ts = (m.ts || BASE) + n * STEP;
    for (const it of m.insts) {
      for (let i = 0; i < n; i++) {
        it.series.shift();
        it.series.push(it.state === 'running' ? (it.gen || 0) * (.85 + Math.random() * .3) : null);
      }
    }
    for (const g of m.gpus) for (let i = 0; i < n; i++) {
      g.utils.shift(); g.utils.push(Math.min(100, g.util * 100 * (.9 + Math.random() * .15)));
      g.temps.shift(); g.temps.push(g.temp === null ? null : g.temp + (Math.random() - .5) * 1.5);
      g.powers.shift(); g.powers.push(g.power);
    }
  }

  /* ---------- 计算任意指标当前聚合值与折线 ---------- */
  function metricSummary(m, metricId, focusId) {
    const def = METRICS[metricId];
    const running = m.insts.filter(i => i.state === 'running');
    const focused = focusId ? m.insts.find(i => i.id === focusId) : null;
    const pool = focused && def.scope === 'inst' ? [focused] : running;
    const gpus = m.gpus.filter(g => g.monitored !== false);
    const fmtNum = v => {
      if (v === null || v === undefined || Number.isNaN(v)) return ['—', ''];
      if (metricId === 'generation_speed' || metricId === 'prompt_throughput') return [v >= 1000 ? `${(v / 1000).toFixed(1)}K` : String(Math.round(v)), 'tok/s'];
      if (metricId === 'requests_processing' || metricId === 'requests_queued') return [String(Math.round(v)), ''];
      if (metricId === 'kv_ratio' || metricId === 'gpu') return [String(Math.round(v)), '%'];
      if (metricId === 'ttft') return v >= 1000 ? [(v / 1000).toFixed(1), 's'] : [String(Math.round(v)), 'ms'];
      if (metricId === 'itl') return [String(Math.round(v)), 'ms'];
      if (metricId === 'vram' || metricId === 'memory') return [v.toFixed(1), 'GiB'];
      if (metricId === 'cpu') return [v < 0.05 ? '0' : v.toFixed(1), '核'];
      if (metricId === 'power') return [String(Math.round(v)), 'W'];
      if (metricId === 'temp') return [String(Math.round(v)), '°C'];
      return [String(v), def.unit];
    };
    const combineSeries = list => {
      const valid = list.filter(Boolean);
      if (!valid.length) return new Array(POINTS).fill(null);
      return Array.from({ length: POINTS }, (_, idx) => {
        const vals = valid.map(s => s[idx]).filter(Number.isFinite);
        if (!vals.length) return null;
        if (def.agg === 'max' || def.agg === 'range') return Math.max(...vals);
        const sum = vals.reduce((a, b) => a + b, 0);
        return def.agg === 'avg' ? sum / vals.length : sum;
      });
    };

    let val = null, aggSeries = null, focusSeries = null, breakdown = [];
    if (metricId === 'vram') {
      const used = g => g.legacy ? g.usedOnly : g.parts.reduce((a, p) => a + p.gib, 0) + g.other;
      val = gpus.length ? gpus.reduce((n, g) => n + used(g), 0) : null;
      breakdown = gpus.map(g => ({ id: g.id, name: `显卡 ${g.index} · ${g.name}`, color: 'var(--accent)', text: `${used(g).toFixed(1)} GiB`, series: drift(g.index + 13, used(g) * .8, used(g), .12) }));
      aggSeries = combineSeries(breakdown.map(b => b.series));
    } else if (metricId === 'memory') {
      val = m.hostSpec.memUsed; aggSeries = m.hostMemSeries;
      breakdown = [{ id: m.id, name: m.name, color: 'var(--accent)', text: `${val.toFixed(1)} GiB`, series: aggSeries }];
    } else if (metricId === 'gpu') {
      val = gpus.length ? gpus.reduce((a, g) => a + g.util * 100, 0) / gpus.length : null;
      aggSeries = combineSeries(gpus.map(g => g.utils));
      breakdown = gpus.map(g => ({ id: g.id, name: `显卡 ${g.index} · ${g.name}`, color: 'var(--accent)', text: `${Math.round(g.util * 100)}%`, series: g.utils }));
    } else if (metricId === 'power') {
      val = gpus.length ? gpus.reduce((a, g) => a + g.power, 0) : null;
      aggSeries = combineSeries(gpus.map(g => g.powers));
      breakdown = gpus.map(g => ({ id: g.id, name: `显卡 ${g.index} · ${g.name}`, color: 'var(--warn)', text: `${Math.round(g.power)} W`, series: g.powers }));
    } else if (metricId === 'temp') {
      const temps = gpus.map(g => g.temp).filter(v => v !== null);
      val = temps.length ? Math.max(...temps) : null;
      aggSeries = combineSeries(gpus.map(g => g.temps));
      breakdown = gpus.map(g => ({ id: g.id, name: `显卡 ${g.index} · ${g.name}`, color: g.temp >= 85 ? 'var(--bad)' : 'var(--warn)', text: g.temp === null ? '不可用' : `${Math.round(g.temp)} °C`, series: g.temps }));
    } else {
      const pickVal = i => ({
        generation_speed: i.speed, prompt_throughput: i.prompt, requests_processing: i.proc, requests_queued: i.queue,
        kv_ratio: i.kv * 100, ttft: i.gen || i.proc ? i.ttft : null, itl: i.gen ? i.itl : null, cpu: i.cpu,
      }[metricId]);
      const vals = pool.map(pickVal).filter(v => v !== null && v !== undefined);
      if (vals.length) {
        if (def.agg === 'range' && vals.length > 1) {
          const lo = Math.round(Math.min(...vals)), hi = Math.round(Math.max(...vals));
          val = lo === hi ? hi : `${lo}–${hi}`;
        } else if (def.agg === 'max' || def.agg === 'range') val = Math.max(...vals);
        else val = vals.reduce((a, b) => a + b, 0);
      }
      aggSeries = combineSeries(running.map(i => i.metrics[metricId]));
      focusSeries = focused ? focused.metrics[metricId] : null;
      breakdown = pool.map(i => {
        const v = pickVal(i), [t, u] = fmtNum(v);
        const tag = metricId === 'ttft' && i.noQueue ? '不含排队' : metricId === 'itl' && i.itlNote ? i.itlNote : metricId === 'kv_ratio' ? i.kvNote : '';
        return { id: i.id, name: i.displayName || i.name, color: i.color, text: u ? `${t} ${u}` : t, tag, inst: true, series: i.metrics[metricId] };
      });
    }
    const [text, unit] = typeof val === 'string' ? [val, def.unit] : fmtNum(val);
    return { def, text, unit, aggSeries, focusSeries, breakdown, highest: def.agg === 'max' && breakdown.length > 1 };
  }

  root.Data = {
    POINTS, STEP, SCENES, UPDATES, sample, history, METRICS, METRIC_GROUPS, METRIC_ORDER, DEFAULT_METRICS, METRIC_PRESETS,
    FW_RELEASES, PARAM_CATALOG, STRATA_FAMILIES,
    now, clock, tick, append, daily, dailyThree, home, bursts, FAIL, recommendFor, metricSummary,
  };
})(window);

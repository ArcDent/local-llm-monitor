/*
 * 四套样稿共用的交互逻辑：看谁、看哪一刻、大图位、两步确认、异常判断、标签页标题、快捷键。
 * 不含样式和布局。每套样稿拿 board.view() 的结果自己画。
 *
 * UX v2 铁律（含最终审查 H1–H7 / M9 / M11 全部修齐）：
 * - H1：当前生成速度严格读取当前采样，绝不向前借用空闲实例的上次速度，顶部与诊断卡共用同一口径。
 * - H2：危险操作记录完整上下文快照，提交前复核连接/状态/修订/请求数，请求数增加需再次确认，缺测标「未知」。
 * - H3：回退仅针对 !current && ok 的真实历史配置，无可用历史配置时不提供回退入口。
 * - H4：仅当全部运行中实例均有有效零采样才判定空闲；部分缺测显式标出覆盖率；绝不泄出 NaN。
 * - H5：独立墙钟定时监测数据停更（连续 3 个采样周期无新数据），与断线共用操作保护。
 * - M9：定格分开记录定格开始时间与查看指针时间；切时间范围保留定格点；逐请求绝不前瞻未来；仅回到现在/Esc 解除。
 * - M11：统一异常排序优先级（故障 > 排队 > swap > 延迟变慢）。
 */
(function (root) {
  'use strict';
  const { store, nearest, ok } = root.Kit;
  const { METRICS, RANGES, fmt } = root.LLMSim;
  const M = Object.fromEntries(METRICS.map(m => [m.key, m]));

  const PRESETS = {
    wait: { label: '等得久', keys: ['ttft', 'que', 'pre'], linesMains: ['que', 'pre'], track: 'ttft' },
    slow: { label: '生成慢', keys: ['speed', 'itl', 'gpu'], linesMains: ['itl', 'gpu'], track: 'speed' },
    vram: { label: '显存紧', keys: ['vram', 'kv', 'ram'], linesMains: ['vram', 'ram'], track: 'kv' },
  };
  const HOME = ['gen', 'ttft'];
  const STATUS = { starting: '启动中', running: '运行中', stopped: '已停止', failed: '失败', disconnected: '连接断开', unavailable: '不可用' };
  const NAV = ['看板', '开启生产', '接管', '框架版本', '本机与设置'];
  const DRAFTS = [
    { key: 'flow', href: '../flow/index.html', label: '流线' },
    { key: 'cells', href: '../cells/index.html', label: '格尺' },
    { key: 'sum', href: '../sum/index.html', label: '合计' },
    { key: 'lines', href: '../lines/index.html', label: '细线' },
  ];
  const NOTE = {
    gen: '每秒实际产出的 token，空闲时为 0',
    speed: '单个请求在生成阶段每秒产出的 token 数，不跨实例相加；空闲时无生成请求',
    pre: '每秒处理的提示 token',
    run: '正在读提示或正在生成的请求',
    que: '已经到达、还没开始处理的请求',
    kv: 'llama.cpp 含留着复用的提示缓存，SGLang / KTransformers / vLLM 仅统计活跃请求',
    ttft: '从请求到达到产出第一个 token，含排队。拿不到到达时间的框架不含排队；llama.cpp 为逐请求点，其他框架为每分钟 P50 / P95',
    itl: '生成时相邻两个 token 之间的时间；vLLM 按解码步统计（投机解码时一步可能产出多个 token）',
    vram: '模型权重和 KV 缓存拆分为估算，总占用为实测',
    ram: '各生产实例与本机其他进程占用的内存',
    cpu: '所有实例加起来占用的 CPU 核数',
    gpu: '多张监控显卡取平均；明细中按卡查看',
    power: '多张监控显卡功耗相加',
    temp: '多张监控显卡取最高温度',
  };
  const ALERT_RANK = { failed: 0, queue: 1, swap: 2, slow: 3 };
  const QUEUE_ON = 10e3, QUEUE_OFF = 4e3;
  const SWAP_ON = 0.25;
  const STALE_AFTER = 6e3;

  function parseEventsParam(raw) {
    if (!raw) return [];
    return raw.split(',').map(seg => {
      const parts = seg.split(':');
      if (parts[0] === 'a' && parts.length === 4 && Number(parts[3])) {
        return { kind: 'act', id: parts[1], what: parts[2], at: Number(parts[3]) };
      }
      if (parts.length === 2 && parts[0] && Number(parts[1])) {
        return { kind: 'trig', what: parts[0], at: Number(parts[1]) };
      }
      return null;
    }).filter(Boolean);
  }

  function encodeEventsParam(list) {
    return (list || []).slice(-8).map(e => (
      e.kind === 'act' ? `a:${e.id}:${e.what}:${e.at}` : `${e.what}:${e.at}`
    )).join(',');
  }

  function create() {
    const q = new URLSearchParams(location.search);
    let scene = q.get('scene') || 'normal';
    const origin = Number(q.get('origin')) || undefined;
    const target = Number(q.get('t')) || undefined;
    const initEvents = parseEventsParam(q.get('ev'));
    let sim = root.LLMSim.create({ scene, origin, target, events: initEvents });
    const st = store({
      focus: sim.byId[q.get('focus')] ? q.get('focus') : null,
      hidden: new Set(),
      range: RANGES[q.get('range')] ? q.get('range') : '15m',
      pin: null,
      hover: null,
      mains: HOME,
      confirm: null,
      table: false,
      theme: q.get('theme') || 'auto',
    });
    const subs = new Set();
    const queue = new Map();
    const slowState = new Map();
    let queueCounter = 0;
    let swapState = { on: false, since: 0, seq: 0 };
    let pinSnap = null;
    let pinStartedAt = 0;
    let pinBaseline = null;
    let confirmNotice = null;
    let freshnessTimer = 0;
    let lastStaleFlag = false;
    let baseCache = null;
    let cache = null;

    const latestOf = arr => arr && arr.length ? arr[arr.length - 1] : NaN;
    const isStaleNow = () => sim.conn === 'reconnecting' || (sim.conn === 'live' && Date.now() - sim.lastSampleWall >= STALE_AFTER);
    const currentRevOf = x => x.revisions.find(r => r.current) || x.revisions[0] || null;
    const rollbackTargetOf = x => x.revisions.find(r => !r.current && r.ok) || null;

    function cloneSeries(d) {
      const inst = {};
      for (const [id, m] of Object.entries(d.inst)) {
        inst[id] = {};
        for (const [k, v] of Object.entries(m)) {
          if (Array.isArray(v)) inst[id][k] = v.slice();
          else if (v && typeof v === 'object') {
            inst[id][k] = {
              ...(v.points ? { points: v.points.slice() } : {}),
              ...(v.p50 ? { p50: v.p50.slice() } : {}),
              ...(v.p95 ? { p95: v.p95.slice() } : {}),
            };
          }
        }
      }
      const host = {};
      for (const [k, v] of Object.entries(d.host)) host[k] = v.slice();
      return { ...d, times: d.times.slice(), inst, host };
    }

    function aggSum(key) {
      const running = sim.instances.filter(x => x.status === 'running');
      let sum = 0, valid = 0;
      for (const x of running) {
        const v = x.now?.[key];
        if (ok(v)) { sum += v; valid++; }
      }
      if (!running.length) return { value: 0, valid: 0, running: 0, partial: false, missing: false };
      if (!valid) return { value: NaN, valid: 0, running: running.length, partial: false, missing: true };
      return { value: sum, valid, running: running.length, partial: valid < running.length, missing: false };
    }

    function refreshNow() {
      const d = sim.series('15m');
      for (const x of sim.instances) {
        const m = d.inst[x.id];
        const latEntries = m.ttft.points || m.ttft.p50 || [];
        const lat = latEntries.map(p => p.v);
        const lastLatAt = latEntries.length ? latEntries[latEntries.length - 1].t : 0;
        const recent = [...lat.slice(-5)].sort((a, b) => a - b);
        const usual = [...lat.slice(0, -5)].sort((a, b) => a - b);
        /* H1：当前生成速度严格取当前采样，不向前借用空闲实例的上次速度 */
        const speedNow = latestOf(m.speed);
        const speedAll = m.speed.map((v, idx) => ({ v, t: d.times[idx] })).filter(p => ok(p.v));
        const lastSpeed = speedAll.length ? speedAll[speedAll.length - 1] : null;
        const rawGen = latestOf(m.gen);
        const rawPre = latestOf(m.pre);
        const rawRun = latestOf(m.run);
        const rawQue = latestOf(m.que);
        const rawKv = latestOf(m.kv);
        x.now = {
          gen: rawGen,
          pre: rawPre,
          run: ok(rawRun) ? Math.round(rawRun) : NaN,
          que: ok(rawQue) ? Math.round(rawQue) : NaN,
          kv: rawKv,
          speed: speedNow,
          lastSpeed: lastSpeed ? lastSpeed.v : NaN,
          lastSpeedAt: lastSpeed ? lastSpeed.t : 0,
          ttft: recent.length ? recent[recent.length >> 1] : NaN,
          ttftAt: lastLatAt,
          ttftAge: lastLatAt ? Math.max(0, sim.now - lastLatAt) : Infinity,
          vram: x._.vram > 0 ? x._.vram : NaN,
          ram: x._.ram > 0 ? x._.ram : NaN,
        };
        if (x.status !== 'running') {
          for (const k of ['gen', 'pre', 'run', 'que', 'kv', 'speed', 'ttft']) x.now[k] = NaN;
          x.now.ttftAge = Infinity;
        }
        const base = usual.length >= 6 ? usual[usual.length >> 1] : NaN;
        const curMed = x.now.ttft;
        const prevSlow = slowState.get(x.id) || { on: false, since: 0, ratio: 0 };
        const freshLat = x.now.ttftAge < 120e3;
        const enter = x.status === 'running' && freshLat && ok(base) && ok(curMed) && curMed > base * 2.5 && curMed - base > 1.5;
        const stay = prevSlow.on && x.status === 'running' && freshLat && ok(base) && ok(curMed) && curMed > base * 1.8 && curMed - base > 0.8;
        if (enter || stay) {
          prevSlow.on = true;
          prevSlow.since ||= sim.now;
          prevSlow.ratio = curMed / base;
        } else {
          prevSlow.on = false;
          prevSlow.since = 0;
          prevSlow.ratio = 0;
        }
        slowState.set(x.id, prevSlow);
        x.slow = prevSlow.on ? prevSlow.ratio : 0;
        x.slowSince = prevSlow.since;

        const w = queue.get(x.id) || { since: 0, clear: 0, on: false, seq: 0 };
        if (x.status === 'running' && ok(x.now.que) && x.now.que > 0) {
          w.since ||= sim.now;
          w.clear = 0;
          if (!w.on && sim.now - w.since >= QUEUE_ON) {
            w.on = true;
            w.seq = ++queueCounter;
          }
        } else if (x.status === 'running' && w.on) {
          w.clear ||= sim.now;
          if (sim.now - w.clear >= QUEUE_OFF) { w.on = false; w.since = 0; w.clear = 0; }
        } else {
          w.on = false; w.since = 0; w.clear = 0;
        }
        queue.set(x.id, w);
      }
      if (sim.host.swapUsed > SWAP_ON) {
        if (!swapState.on) {
          swapState.on = true;
          swapState.since = sim.now;
          swapState.seq += 1;
        }
      } else if (swapState.on) {
        swapState.on = false;
        swapState.since = 0;
      }
      return d;
    }

    /* H4：必须所有运行中实例均有有效采样且 gen/pre/run/que 全为零，才判空闲 */
    function idleOf(total, cov) {
      if (!sim.instances.some(x => x.status === 'running')) return null;
      for (const k of ['gen', 'pre', 'run', 'que']) {
        if (cov[k].missing || cov[k].partial) return null;
        if (total[k] > 0) return null;
      }
      const d = sim.series('1h');
      const at = i => {
        let s = 0, any = false;
        for (const x of sim.instances) {
          const v = d.inst[x.id].gen[i];
          if (ok(v)) { s += v; any = true; }
        }
        return any ? s : NaN;
      };
      let i = d.n - 1;
      while (i > 0 && !(at(i) > 0)) i--;
      let peak = 0;
      for (let j = i; j > Math.max(0, i - 8); j--) {
        const val = at(j);
        if (ok(val)) peak = Math.max(peak, val);
      }
      const ms = sim.now - d.times[i];
      return ms >= 30e3 ? { since: d.times[i], text: fmt.span(ms), last: peak } : null;
    }

    function makeRoom(x) {
      const need = /还差 ([\d.]+)/.exec(x.reason)?.[1];
      if (!need) return null;
      const list = sim.instances.filter(o => o !== x && o.status === 'running' && o.gpuIndex === x.gpuIndex && ok(o.now.vram)).sort((a, b) => a.now.vram - b.now.vram);
      const one = list.find(o => o.now.vram >= +need);
      if (one) return { ids: [one.id], gb: one.now.vram };
      const ids = []; let gb = 0;
      for (const o of list.reverse()) { if (gb >= +need) break; ids.push(o.id); gb += o.now.vram; }
      return gb >= +need ? { ids, gb } : null;
    }

    /* M11：共享层严格按 故障 > 排队 > swap > 延迟变慢 排序，并带单调代次 uid 供定格精确检出同周期新告警 */
    function alerts() {
      const out = [];
      for (const x of sim.instances) {
        if (x.status === 'failed') {
          const room = makeRoom(x);
          const seq = x.failSeq || 1;
          out.push({
            key: x.id + ':failed', uid: `failed:${x.id}:${seq}`, seq, id: x.id, level: 'bad', kind: 'failed',
            gpuIndex: x.gpuIndex, oom: Boolean(room || /显存不足/.test(x.reason)),
            title: `${x.id} ${x.crashLoop ? '反复崩溃' : '启动失败'}`,
            text: x.reason,
            hint: room ? `停掉 ${room.ids.join('、')} 能腾出 ${room.gb.toFixed(1)} GB` : '',
            room, logs: x.logs, since: x.since,
          });
        }
        const w = queue.get(x.id);
        if (w?.on && x.status === 'running') {
          out.push({
            key: x.id + ':queue', uid: `queue:${x.id}:${w.seq}`, seq: w.seq, id: x.id, level: 'warn', kind: 'queue',
            title: `${x.id} 在排队`,
            text: ok(x.now.que) && x.now.que > 0 ? `已持续 ${fmt.span(sim.now - w.since)}，现在 ${x.now.que} 个` : '排队已清空，确认稳定中',
            hint: '', logs: [], since: w.since,
          });
        }
        if (x.slow && x.status === 'running') {
          out.push({
            key: x.id + ':slow', uid: `slow:${x.id}:${x.slowSince || 0}`, seq: 1, id: x.id, level: 'warn', kind: 'slow',
            title: `${x.id} 延迟变慢`,
            text: `首 token 延迟为平时的 ${x.slow.toFixed(1)} 倍（${fmt.sec(x.now.ttft)}）`,
            hint: '', logs: [], since: x.slowSince || sim.now,
          });
        }
      }
      if (swapState.on) {
        out.push({
          key: 'swap', uid: `swap:host:${swapState.seq}`, seq: swapState.seq, id: null, level: 'warn', kind: 'swap',
          title: '开始使用 swap', text: `已用 ${fmt.gb(sim.host.swapUsed)}`, hint: '', logs: [], since: swapState.since,
        });
      }
      return out.sort((a, b) => (ALERT_RANK[a.kind] ?? 9) - (ALERT_RANK[b.kind] ?? 9) || b.since - a.since);
    }

    function segments(kind) {
      const total = kind === 'vram' ? sim.host.vramTotal : sim.host.ramTotal, list = [];
      for (const x of sim.instances) {
        const gb = x.now[kind];
        if (!ok(gb)) continue;
        const b = x.breakdown, full = b.weights + b.kv + b.other;
        list.push({
          id: x.id, slot: x.slot, gb, card: x.gpuIndex,
          kvUsed: ok(x.now.kv) ? x.now.kv / 100 : 0,
          parts: kind === 'vram'
            ? [['weights', '模型权重', Math.min(gb, b.weights)], ['kv', 'KV 缓存', Math.max(0, Math.min(gb - b.weights, b.kv))], ['other', '其他开销', Math.max(0, gb - b.weights - b.kv)]]
            : [['weights', '进程', gb]],
          loading: gb < full * .995 && kind === 'vram',
        });
      }
      const used = kind === 'vram' ? sim.host.vramUsed : sim.host.ramUsed;
      const mine = list.reduce((a, s) => a + s.gb, 0);
      return { total, used, free: Math.max(0, total - used), others: Math.max(0, used - mine), othersList: kind === 'vram' ? sim.host.otherVramList : sim.host.otherRamList, list };
    }

    function cardsOf(vram, alertList = []) {
      return sim.host.gpus.map((g, i) => {
        const list = vram.list.filter(s => s.card === i), mine = list.reduce((a, s) => a + s.gb, 0);
        const oomAlerts = alertList.filter(a => a.kind === 'failed' && a.oom && a.gpuIndex === i);
        const reclaimIds = [...new Set(oomAlerts.flatMap(a => a.room?.ids || []))];
        return {
          index: i, name: g.name, total: g.vramTotal, used: g.vramUsed, free: Math.max(0, g.vramTotal - g.vramUsed),
          others: Math.max(0, g.vramUsed - mine), list, util: g.util, power: g.power, temp: g.temp,
          oomAlerts, oomIds: oomAlerts.map(a => a.id), reclaimIds,
        };
      });
    }

    /* H3：只有存在非当前且曾可用的历史修订时才提供回退 */
    function allowedActions(x) {
      if (x.pending) return [];
      if (x.status === 'running' || x.status === 'disconnected') return ['restart', 'stop'];
      if (x.status === 'starting') return ['stop'];
      if (x.status === 'failed') return rollbackTargetOf(x) ? ['start', 'rollback'] : ['start'];
      return ['start'];
    }

    function busyOf(x) {
      if (x.status !== 'running') return { known: true, count: 0 };
      if (!ok(x.now?.run) || !ok(x.now?.que)) return { known: false, count: NaN };
      return { known: true, count: Math.max(0, x.now.run) + Math.max(0, x.now.que) };
    }

    /* H2：确认期间持续复核连接/状态/修订号/请求数变化 */
    function validateConfirm() {
      if (confirmNotice && sim.now - confirmNotice.at > 12e3) confirmNotice = null;
      const c = st.state.confirm;
      if (!c) return;
      const x = sim.byId[c.id];
      const stale = isStaleNow();
      if (stale) {
        st.state.confirm = null;
        confirmNotice = { id: c.id, text: '连接中断或数据停更，确认已取消', at: sim.now };
        return;
      }
      if (!x || x.status !== c.status || x.pending !== c.pending || !allowedActions(x).includes(c.what)) {
        st.state.confirm = null;
        confirmNotice = { id: c.id, text: '实例状态已变化，原确认已自动撤销', at: sim.now };
        return;
      }
      const curRev = currentRevOf(x)?.num ?? 0;
      if (curRev !== c.revision) {
        st.state.confirm = null;
        confirmNotice = { id: c.id, text: '实例配置修订已变化，原确认已撤销', at: sim.now };
        return;
      }
      if (c.what === 'stop' || c.what === 'restart') {
        const b = busyOf(x);
        if (b.known && c.busyKnown && b.count > c.busy) {
          c.busy = b.count;
          c.changed = true;
        } else if (!b.known && c.busyKnown) {
          c.busyKnown = false;
          c.busy = NaN;
          c.changed = true;
        }
      }
    }

    function rowOf(x, list) {
      const conf = st.state.confirm?.id === x.id ? st.state.confirm : null;
      const c = conf ? conf.what : null;
      const b = busyOf(x);
      const label = x.pending === 'stop' ? '停止中' : x.pending === 'restart' ? '重启中' : STATUS[x.status];
      const age = sim.now - x.since;
      const since = !x.pending && (x.status === 'starting' || age >= 60e3) ? fmt.span(age) : '';
      const alert = list.find(a => a.id === x.id) || null;
      const ask = { stop: '停止', restart: '重启', rollback: '回退配置' }[c] || '';
      const targetRev = rollbackTargetOf(x);
      const notice = confirmNotice?.id === x.id ? confirmNotice.text : '';
      const impactText = !b.known ? `${ask}影响未知（当前请求数缺失）`
        : b.count > 0 ? `${ask}会中断 ${b.count} 个请求${conf?.changed ? '（请求数已增加，请复核）' : notice ? `（${notice}）` : ''}`
        : `${ask} ${x.id}${notice ? `（${notice}）` : ''}`;
      const [note, level] = c === 'rollback'
        ? [`回退到 #${targetRev?.num}（${targetRev?.summary}）并启动`, 'warn']
        : ask ? [impactText, 'warn']
        : notice ? [notice, 'warn']
        : alert?.kind === 'failed' ? [x.crashLoop ? x.reason : `${since ? since + '前' : '刚刚'}启动失败，${x.reason}`, 'bad']
        : alert?.kind === 'queue' ? [ok(x.now.que) && x.now.que > 0 ? `排队 ${x.now.que} 个，${alert.text.split('，')[0]}` : alert.text, 'warn']
        : x.slow ? [`首 token 延迟是平时的 ${x.slow.toFixed(1)} 倍`, 'warn']
        : [`${label} ${since}`.trim(), ''];

      let activity = '';
      if (x.status === 'running') {
        if (!ok(x.now.gen) || !ok(x.now.run) || !ok(x.now.que)) activity = '部分采样缺失';
        else if (x.now.que > 0) activity = `处理中 ${x.now.run} · 排队 ${x.now.que}`;
        else if (x.now.run > 0) activity = `处理中 ${x.now.run}`;
        else activity = '当前空闲';
      }

      return {
        alert, ask, note, level, activity, confirmChanged: Boolean(conf?.changed), confirmNotice: notice,
        rollbackTarget: targetRev,
        fine: x.status === 'running' && !level && !ask && !x.pending,
        x, id: x.id, slot: x.slot, framework: x.framework, version: x.version, model: x.model, quant: x.quant,
        scopeNotes: x.scopeNotes,
        status: x.status, label, pending: x.pending, now: x.now, slow: x.slow, reason: x.reason, logs: x.logs,
        since: x.since, sinceText: since, confirm: c,
        busy: b.known ? b.count : NaN,
        busyKnown: b.known,
        hidden: st.state.hidden.has(x.id),
        focused: st.state.focus === x.id,
        dimmed: Boolean(st.state.focus) && st.state.focus !== x.id,
        can: allowedActions(x),
        config: [
          ['模型权重', `${x.model} ${x.quant}`],
          ['框架版本', `${x.framework} ${x.version}`],
          ['上下文', `${(x.ctx / 1024).toFixed(0)}K × ${x.parallel} 并发`],
          [x.framework === 'llama.cpp' ? 'GPU 层数' : '显存策略', x.gpuLayers],
          ['访问地址', x.address],
          ['开机自启', x.autostart ? '开' : '关'],
        ],
      };
    }

    function buildBase() {
      const recent = refreshNow();
      validateConfirm();
      const s = st.state;
      const pinned = s.pin != null;
      const data = pinned && pinSnap && pinSnap.range === s.range
        ? pinSnap.data
        : (s.range === '15m' ? recent : sim.series(s.range));
      const marks = pinned && pinSnap && pinSnap.range === s.range ? pinSnap.marks : sim.marks(s.range);
      const list = alerts();
      const freshAlerts = pinned && pinBaseline
        ? list.filter(a => !pinBaseline.has(a.uid) && (a.kind === 'failed' || a.kind === 'queue' || a.kind === 'swap'))
        : [];
      const bad = list.filter(a => a.level === 'bad');
      const queueOrSwap = list.filter(a => a.kind === 'queue' || a.kind === 'swap');
      const slowAlerts = list.filter(a => a.kind === 'slow');
      const cov = { gen: aggSum('gen'), pre: aggSum('pre'), run: aggSum('run'), que: aggSum('que') };
      const total = { gen: cov.gen.value, pre: cov.pre.value, run: cov.run.value, que: cov.que.value };
      const idle = idleOf(total, cov);
      const stale = isStaleNow();
      const f = s.focus && sim.byId[s.focus];
      const vram = segments('vram');
      const title = stale ? '已断线'
        : bad.length ? (bad.length > 1 ? `${bad.length} 个实例故障` : bad[0].title)
        : queueOrSwap.length ? queueOrSwap[0].title
        : slowAlerts.length ? slowAlerts[0].title
        : idle ? `空闲 ${idle.text}`
        : ok(total.gen) ? `${fmt.tok(total.gen)} tok/s` : '暂无数据';
      document.title = `${title} · local-llm-monitor`;

      const speeds = sim.instances.filter(x => x.status === 'running' && ok(x.now.speed)).map(x => ({ id: x.id, v: x.now.speed }));
      const speedSummary = speeds.length > 1
        ? { min: Math.min(...speeds.map(o => o.v)), max: Math.max(...speeds.map(o => o.v)), count: speeds.length, list: speeds }
        : speeds.length === 1 ? { min: speeds[0].v, max: speeds[0].v, count: 1, id: speeds[0].id, list: speeds }
        : { min: NaN, max: NaN, count: 0, list: [] };

      const allHidden = sim.instances.length > 0 && sim.instances.every(x => s.hidden.has(x.id));
      const stepLabel = data.step < 60e3 ? `${data.step / 1000} 秒${data.step === 2000 ? '原始采样' : '聚合'}` : `${Math.round(data.step / 60e3)} 分钟聚合`;

      return {
        sim, state: s, conn: sim.conn, now: sim.now, stale, allHidden, stepLabel, pinStartedAt,
        rows: sim.instances.map(x => rowOf(x, list)),
        alerts: list, freshAlerts, coverage: cov, total, idle, speedSummary,
        share: f ? { id: f.id, slot: f.slot, gen: f.now.gen, pre: f.now.pre, run: f.now.run, que: f.now.que, vram: f.now.vram, ram: f.now.ram, speed: f.now.speed } : null,
        vram, cards: cardsOf(vram, list), ram: segments('ram'), host: sim.host,
        running: sim.instances.filter(x => x.status === 'running').length,
        data, recent, pinned,
        live: RANGES[s.range].live,
        marks,
        smalls: METRICS.filter(m => !s.mains.includes(m.key)),
        mains: s.mains.map(k => M[k]),
        preset: Object.keys(PRESETS).find(k => PRESETS[k].keys.join() === s.mains.join()) || null,
        home: s.mains.join() === HOME.join(),
      };
    }

    function build(hoverOnly = false) {
      const base = (hoverOnly && baseCache) ? baseCache : (baseCache = buildBase());
      const s = st.state;
      const at = base.pinned ? s.pin : s.hover;
      const index = at == null ? base.data.n - 1 : nearest(base.data.times, at);
      const atText = at == null ? '' : base.live ? fmt.clock(base.data.times[index], true) : `${fmt.day(base.data.times[index])} ${fmt.clock(base.data.times[index])}`;
      return { ...base, state: s, at, index, atText };
    }

    /*
     * 读数查询：
     * - 隐藏曲线绝不改变总量（id 省略时始终统计全部实例）
     * - M9：逐请求延迟绝不前瞻未来（仅读取 <= t 的记录）
     */
    function valueAt(view, key, id) {
      const m = M[key];
      const now = view.at == null;
      const data = now ? view.recent : view.data;
      const index = now ? data.n - 1 : view.index;
      const t = data.times[index];
      if (m.scope === 'host') return data.host[key][index];
      const one = k => {
        const v = data.inst[k]?.[key];
        if (!v) return NaN;
        if (!m.points) return v[index];
        const pts = v.points || v.p50;
        if (now) {
          const five = sim.byId[k].status === 'running' ? pts.slice(-5).map(p => p.v).sort((a, b) => a - b) : [];
          return five.length ? five[five.length >> 1] : NaN;
        }
        if (v.p50) {
          const span = data.live ? 60e3 : data.step;
          return (pts.find(p => p.t >= t && p.t - span < t) || { v: NaN }).v;
        }
        let best = NaN;
        for (let i = pts.length - 1; i >= 0; i--) {
          if (pts[i].t <= t) {
            best = t - pts[i].t < Math.max(90e3, data.step * 3) ? pts[i].v : NaN;
            break;
          }
        }
        return best;
      };
      if (id) return one(id);
      const vs = sim.instances.map(x => one(x.id)).filter(ok);
      if (!vs.length) return NaN;
      const extra = key === 'vram' ? data.host.other[index] : key === 'ram' ? data.host.otherRam[index] : 0;
      if (m.agg === 'sum' || m.sum) return vs.reduce((a, b) => a + b, 0) + (ok(extra) ? extra : 0);
      if (m.agg === 'range') return Math.min(...vs);
      return Math.max(...vs);
    }

    function reading(view, key, id) {
      const m = M[key];
      const targetId = id ?? (m.agg === 'range' && view.state.focus ? view.state.focus : undefined);
      if (m.agg === 'range' && !targetId) {
        const pairs = sim.instances.map(x => ({ id: x.id, v: valueAt(view, key, x.id) })).filter(p => ok(p.v));
        if (!pairs.length) return { text: '无生成请求', short: '—', prefix: '', count: 0 };
        if (pairs.length === 1) return { text: `${fmt.tok(pairs[0].v)} tok/s`, short: `${fmt.tok(pairs[0].v)} tok/s`, prefix: '', count: 1, who: pairs[0].id };
        const lo = Math.min(...pairs.map(p => p.v)), hi = Math.max(...pairs.map(p => p.v));
        const txt = Math.round(lo) === Math.round(hi) ? `${fmt.tok(lo)} tok/s` : `${fmt.tok(lo)}–${fmt.tok(hi)} tok/s`;
        return { text: txt, short: txt, prefix: '范围', count: pairs.length, lo, hi };
      }
      const v = valueAt(view, key, targetId);
      if (!ok(v)) {
        const isIdleSpeed = key === 'speed' && targetId && sim.byId[targetId]?.status === 'running';
        return { text: isIdleSpeed ? '无生成请求' : '—', short: '—', prefix: '', empty: true };
      }
      const unitSuffix = (key === 'gen' || key === 'pre' || key === 'speed') ? ' tok/s' : '';
      const prefix = !targetId ? peak(key) : '';
      return { text: fmt.of(key, v) + unitSuffix, short: fmt.of(key, v) + unitSuffix, prefix, value: v };
    }

    const peak = key => {
      const m = M[key];
      if (!m || m.scope !== 'inst' || m.sum) return '';
      if (m.agg === 'range') return '';
      return sim.instances.filter(x => x.status === 'running').length > 1 ? '最高' : '';
    };

    function totals(view, key, id) {
      const m = M[key], { data } = view;
      if (m.scope === 'host') return data.host[key];
      const lists = (id ? [id] : sim.instances.map(x => x.id)).map(k => data.inst[k][key]);
      const extra = id ? null : key === 'vram' ? data.host.other : key === 'ram' ? data.host.otherRam : null;
      return data.times.map((_, i) => {
        let t = NaN;
        for (const vs of lists) if (ok(vs[i])) t = ok(t) ? (m.sum ? t + vs[i] : Math.max(t, vs[i])) : vs[i];
        return extra && ok(extra[i]) ? (ok(t) ? t : 0) + extra[i] : t;
      });
    }

    function axis(view, key, count = 4, perInstanceMax = false) {
      const m = M[key], { data } = view, K = root.Kit;
      const ids = sim.instances.map(x => x.id);
      if (m.max) return { lo: 0, hi: m.max, log: false, ticks: [0, m.max / 2, m.max] };
      if (m.points) {
        const vs = ids.flatMap(id => { const v = data.inst[id][key]; return (v.points || [...v.p50, ...v.p95]).map(p => p.v); }).filter(ok);
        if (m.log) { const t = vs.length ? K.logTicks(Math.min(...vs), Math.max(...vs)) : [.1, 1, 10]; return { lo: t[0], hi: t[t.length - 1], log: true, ticks: t }; }
        const t = K.ticks(vs.length ? Math.max(...vs) * 1.05 : 100, count); return { lo: 0, hi: t[t.length - 1], log: false, ticks: t };
      }
      if ((key === 'vram' || key === 'ram') && !perInstanceMax) {
        const hi = key === 'vram' ? sim.host.vramTotal : sim.host.ramTotal, t = K.ticks(hi, count).filter(v => v <= hi);
        return { lo: 0, hi, log: false, ticks: t, cap: hi };
      }
      if (key === 'temp') return { lo: 30, hi: 95, log: false, ticks: [30, 60, 90] };
      let hi = 0;
      if (m.scope === 'host') hi = K.maxOf(data.host[key]);
      else for (let i = 0; i < data.n; i++) {
        let t = 0;
        for (const id of ids) {
          const v = data.inst[id][key][i];
          if (ok(v)) t = (m.sum && !perInstanceMax) ? t + v : Math.max(t, v);
        }
        if (t > hi) hi = t;
      }
      const floor = perInstanceMax ? ({ gen: 10, speed: 20, pre: 100, run: 2, que: 2, vram: 2, ram: 2 }[key] || 1) : ({ gen: 20, speed: 40, pre: 200, run: 2, que: 2, cpu: 4, power: 40 }[key] || 1);
      const t = K.ticks(Math.max(hi, floor), count);
      return { lo: 0, hi: t[t.length - 1], log: false, ticks: t };
    }

    const tick = (key, v) => fmt.of(key, v).replace(/\.0(?!\d)/, '');

    function trail(view, key, id, most) {
      const { data } = view, size = (data.t1 - data.t0) / most, sum = new Float64Array(most), n = new Float64Array(most);
      for (const p of data.inst[id][key].p50 || []) { const i = Math.min(most - 1, Math.max(0, Math.floor((p.t - data.t0) / size))); sum[i] += p.v; n[i]++; }
      return { ts: [...n].map((_, i) => data.t0 + (i + .5) * size), vs: [...n].map((c, i) => c ? sum[i] / c : NaN) };
    }

    /* 固定时间边界抽样：历史行时间戳稳定不变，最新采样单独置顶刷新，避免 2 秒采样整表换行丢滚动位 */
    function tableIndices(data) {
      if (!data.n) return [];
      const bucketMs = Math.max(data.step, Math.ceil(Math.max(1, data.t1 - data.t0) / 38 / data.step) * data.step);
      const out = [{ idx: data.n - 1, key: 'latest' }];
      const lastT = data.times[data.n - 1];
      const seen = new Set([lastT]);
      for (let i = data.n - 2; i >= 0; i--) {
        const t = data.times[i];
        if (t % bucketMs === 0 && !seen.has(t)) {
          seen.add(t);
          out.push({ idx: i, key: String(t) });
        }
      }
      return out;
    }

    function tableOf(view, key) {
      const m = M[key], { data } = view, host = m.scope === 'host';
      const picks = tableIndices(data);
      const at = picks.map(p => p.idx);
      const all = host ? [] : sim.instances.map(x => [x.id, at.map(i => valueAt({ ...view, index: i, at: data.times[i] }, key, x.id))]);
      const some = all.filter(([, vs]) => vs.some(ok)), cols = some.length ? some : all;
      return {
        head: ['时间', ...(host ? [m.label] : cols.map(c => c[0]))],
        rowKeys: picks.map(p => p.key),
        rowTimes: picks.map(p => data.times[p.idx]),
        rows: at.map((i, k) => [data.live ? fmt.clock(data.times[i], true) : `${fmt.day(data.times[i])} ${fmt.clock(data.times[i])}`, ...(host ? [fmt.of(key, data.host[key][i])] : cols.map(([, vs]) => ok(vs[k]) ? fmt.of(key, vs[k]) : '不可用'))]),
      };
    }

    function detail(kind, arg) {
      const v = api.view(), live = v.rows.filter(r => r.status === 'running'), who = r => ({ id: r.id, slot: r.slot, label: `${r.id} · ${r.framework}` });
      if (kind === 'total') {
        const tot = v.total[arg];
        return {
          title: arg === 'gen' ? '总生成吞吐' : M[arg].label,
          value: fmt.of(arg, tot), unit: M[arg].unit,
          note: NOTE[arg] + (v.coverage[arg]?.partial ? `（当前 ${v.coverage[arg].valid}/${v.coverage[arg].running} 个实例有有效采样）` : ''),
          rows: live.map(r => ({ ...who(r), value: ok(r.now[arg]) ? fmt.of(arg, r.now[arg]) : '暂无数据', share: tot > 0 && ok(r.now[arg]) ? r.now[arg] / tot : 0 })),
        };
      }
      if (kind === 'vram' || kind === 'ram') {
        const u = kind === 'vram' && arg != null ? v.cards[arg] : v[kind];
        const other = kind === 'vram' ? v.vram.othersList : v.ram.othersList;
        const rows = u.list.map(s => ({ id: s.id, slot: s.slot, label: s.id, value: fmt.gb(s.gb), share: s.gb / u.total }));
        rows.push({ label: `其他占用：${other.map(o => o[0]).join('、').replace('、其他', '等')}`, value: fmt.gb(u.others), share: u.others / u.total }, { label: '空闲', value: fmt.gb(u.free), share: u.free / u.total });
        if (kind === 'ram') rows.push({ label: 'swap', value: fmt.gb(sim.host.swapUsed) });
        return { title: kind === 'vram' ? (arg != null ? `${u.name} 显存` : '显存') : '内存', value: `${u.used.toFixed(1)} / ${u.total}`, unit: 'GB', note: '模型权重和 KV 缓存拆分为估算，总占用为实测', rows };
      }
      if (kind === 'seg') {
        const s = v.vram.list.find(o => o.id === arg); if (!s) return null;
        return { title: arg, slot: s.slot, value: s.gb.toFixed(1), unit: 'GB', note: s.loading ? '正在加载' : '权重与 KV 缓存拆分为估算，总占用为实测', rows: s.parts.map(([k, label, gb]) => ({ label, value: fmt.gb(gb), share: gb / s.gb, est: k !== 'other', sub: k === 'kv' ? `缓存已用 ${fmt.pct(s.kvUsed * 100)}` : '' })) };
      }
      if (kind === 'inst') {
        const r = v.rows.find(o => o.id === arg); if (!r) return null;
        const rev = currentRevOf(r.x), rows = r.config.map(([label, value]) => ({ label, value }));
        if (r.status === 'running') {
          const sp = ok(r.now.speed) ? `${fmt.tok(r.now.speed)} tok/s`
            : ok(r.now.lastSpeed) ? `当前无生成请求（上次 ${fmt.tok(r.now.lastSpeed)} tok/s · ${fmt.span(sim.now - r.now.lastSpeedAt)}前）`
            : '当前无生成请求';
          rows.unshift(
            { label: '生成速度', value: sp },
            { label: `KV 缓存占用（${r.scopeNotes.kv}）`, value: fmt.pct(r.now.kv) },
            { label: r.x.perRequest ? '首 token 延迟（近 5 次逐请求中位数 · 含排队）' : '首 token 延迟（近 5 分钟 P50 中位数 · 不含排队）', value: ok(r.now.ttft) ? `${fmt.sec(r.now.ttft)}${r.now.ttftAge > 60e3 ? ` · ${fmt.span(r.now.ttftAge)}前` : ''}` : '—' },
            { label: `token 间隔（${r.scopeNotes.itl}）`, value: reading(v, 'itl', r.id).text },
          );
        }
        rows.push({ label: '当前配置修订', value: `#${rev.num} · ${fmt.day(rev.at)}，${rev.summary}` });
        return { title: r.id, slot: r.slot, value: r.label, unit: r.sinceText, note: r.reason || r.activity, logs: r.logs, rows };
      }
      if (kind === 'metric') {
        const m = M[arg], rd = reading(v, arg);
        const rows = m.scope === 'host'
          ? (arg === 'gpu' || arg === 'temp' || arg === 'power' ? sim.host.gpus.map((g, gi) => ({ label: `GPU ${gi + 1} · ${g.name}`, value: fmt.of(arg, arg === 'gpu' ? g.util : g[arg]) })) : [])
          : live.map(r => ({ ...who(r), value: reading(v, arg, r.id).text }));
        const rangeNote = v.live ? `当前图表粒度：${v.stepLabel}` : `当前图表为 ${RANGES[v.state.range].label} 历史聚合（${v.stepLabel}），顶部为实时值`;
        return { title: m.label, value: rd.text, unit: rd.prefix, note: `${NOTE[arg]}。${rangeNote}`, rows };
      }
      if (kind === 'req') return { title: arg.id, slot: sim.byId[arg.id]?.slot, value: fmt.sec(arg.ttft), unit: '首 token 延迟（逐请求·含排队）', note: '', rows: [['完成于', fmt.clock(arg.t, true)], ['提示', `${arg.prompt.toLocaleString('en-US')} token`], ['生成', `${arg.out.toLocaleString('en-US')} token`], ['生成速度', `${fmt.tok(arg.speed)} tok/s`], ['token 间隔', fmt.ms(arg.itl)]].map(([label, value]) => ({ label, value })) };
      if (kind === 'minute') return { title: arg.id, slot: sim.byId[arg.id]?.slot, value: fmt.of(arg.key, arg.p50), unit: '分钟中位数 P50', note: sim.byId[arg.id]?.framework === 'vLLM' && arg.key === 'itl' ? 'vLLM 按解码步统计' : '', rows: [['第 95 百分位 P95', fmt.of(arg.key, arg.p95)], ['时间', `${fmt.clock(arg.t)} 前的一分钟`]].map(([label, value]) => ({ label, value })) };
      if (kind === 'mark') return { title: arg.id, slot: sim.byId[arg.id]?.slot, value: arg.kind === 'failed' ? '失败' : '保存配置', unit: '', note: arg.text, rows: [{ label: '时间', value: `${fmt.day(arg.t)} ${fmt.clock(arg.t, true)}` }] };
      if (kind === 'host') return { title: '本机', value: `${v.running} / ${v.rows.length} 运行中`, unit: '', note: '每 2 秒采样一次，数据保留 30 天', rows: [...sim.host.gpus.map((g, gi) => ({ label: `GPU ${gi + 1} · ${g.name}`, value: `${fmt.pct(g.util)}，${fmt.watt(g.power)}，${fmt.deg(g.temp)}` })), { label: 'CPU', value: `${fmt.core(sim.host.cpu)} / ${sim.host.cores} 核` }] };
      return null;
    }

    function publish(why) {
      const hoverOnly = why.size === 1 && why.has('hover');
      if (!hoverOnly) baseCache = null;
      cache = build(hoverOnly);
      for (const fn of subs) fn(cache, why);
    }
    st.on((_, keys) => publish(keys));
    function wire() {
      sim.on('tick', () => publish(new Set(['tick'])));
      sim.on('state', () => publish(new Set(['status'])));
      sim.on('conn', () => publish(new Set(['conn'])));
    }
    wire();

    function startFreshnessWatch() {
      if (freshnessTimer) clearInterval(freshnessTimer);
      freshnessTimer = setInterval(() => {
        const nowStale = isStaleNow();
        if (nowStale !== lastStaleFlag) {
          lastStaleFlag = nowStale;
          publish(new Set(['conn']));
        }
      }, 1000);
    }

    const set = p => st.set(p);
    const api = {
      get sim() { return sim; },
      get scene() { return scene; },
      M, METRICS, RANGES, PRESETS, STATUS, fmt, valueAt, reading, peak, totals, axis, tick, trail, tableOf, detail,
      get state() { return st.state; },
      view: () => cache || (cache = build()),
      on(fn) { subs.add(fn); return () => subs.delete(fn); },
      focus(id) {
        if (st.state.focus === id) { set({ focus: null }); return; }
        const nextHidden = new Set(st.state.hidden);
        const unhid = nextHidden.delete(id);
        set(unhid ? { focus: id, hidden: nextHidden } : { focus: id });
      },
      toggleHidden(id) {
        const next = new Set(st.state.hidden);
        if (!next.delete(id)) next.add(id);
        set({ hidden: next, focus: next.has(st.state.focus) ? null : st.state.focus });
      },
      showAllHidden() {
        if (!st.state.hidden.size) return;
        set({ hidden: new Set() });
      },
      /* M9：切换时间范围时若正处于定格，保留定格并切换到新范围快照 */
      range(r) {
        if (st.state.pin != null) {
          const d = sim.series(r);
          pinSnap = { range: r, data: cloneSeries(d), marks: sim.marks(r).slice() };
          const clampedPin = Math.min(d.t1, Math.max(d.t0, st.state.pin));
          set({ range: r, pin: clampedPin, hover: null });
        } else {
          pinSnap = null;
          set({ range: r, hover: null });
        }
      },
      hoverAt(t) { if (st.state.pin == null) set({ hover: t }); },
      pinAt(t) {
        if (st.state.pin == null) {
          const cur = cache || build();
          pinSnap = { range: st.state.range, data: cloneSeries(cur.data), marks: cur.marks.slice() };
          pinStartedAt = sim.now;
          pinBaseline = new Set(cur.alerts.map(a => a.uid));
        }
        set({ pin: t, hover: null });
      },
      pause() {
        if (st.state.pin == null) {
          const cur = cache || build();
          pinSnap = { range: st.state.range, data: cloneSeries(cur.data), marks: cur.marks.slice() };
          pinStartedAt = sim.now;
          pinBaseline = new Set(cur.alerts.map(a => a.uid));
          set({ pin: cur.data.t1, hover: null });
        } else {
          pinSnap = null;
          pinStartedAt = 0;
          pinBaseline = null;
          set({ pin: null, hover: null });
        }
      },
      release() { pinSnap = null; pinStartedAt = 0; pinBaseline = null; set({ pin: null, hover: null }); },
      promote(key, add) {
        const mains = st.state.mains;
        if (mains.includes(key)) return;
        set({ mains: add && mains.length < 3 ? [...mains, key] : [...mains.slice(0, -1), key] });
      },
      demote(key) { const left = st.state.mains.filter(k => k !== key); if (left.length) set({ mains: left }); },
      setMains(keys) { if (keys?.length) set({ mains: keys.slice(0, 3) }); },
      preset(name) { set({ mains: PRESETS[name].keys.join() === st.state.mains.join() ? HOME : PRESETS[name].keys }); },
      homeMains() { set({ mains: HOME }); },
      ask(id, what) {
        if (isStaleNow()) return;
        const x = sim.byId[id];
        if (!x || !allowedActions(x).includes(what)) return;
        confirmNotice = null;
        if (what === 'start') { sim.act(id, what); set({ confirm: null }); return; }
        const b = busyOf(x);
        set({
          confirm: {
            id, what,
            status: x.status,
            pending: x.pending,
            busy: b.count,
            busyKnown: b.known,
            revision: currentRevOf(x)?.num ?? 0,
            askedAt: sim.now,
            changed: false,
          },
        });
      },
      confirm() {
        const c = st.state.confirm;
        if (!c) return;
        refreshNow();
        const x = sim.byId[c.id];
        if (isStaleNow()) {
          confirmNotice = { id: c.id, text: '连接中断或数据停更，确认已取消', at: sim.now };
          set({ confirm: null });
          return;
        }
        if (!x || x.status !== c.status || x.pending !== c.pending || (currentRevOf(x)?.num ?? 0) !== c.revision || !allowedActions(x).includes(c.what)) {
          confirmNotice = { id: c.id, text: '实例状态已变化，原确认已撤销', at: sim.now };
          set({ confirm: null });
          return;
        }
        if (c.what === 'stop' || c.what === 'restart') {
          const b = busyOf(x);
          if (c.changed || (b.known && c.busyKnown && b.count > c.busy) || (!b.known && c.busyKnown)) {
            set({
              confirm: { ...c, busy: b.count, busyKnown: b.known, changed: false },
            });
            confirmNotice = { id: c.id, text: '请求数已变化，请再次核对影响后确认', at: sim.now };
            publish(new Set(['confirm']));
            return;
          }
        }
        const { id, what } = c;
        confirmNotice = null;
        set({ confirm: null });
        sim.act(id, what);
      },
      cancel() { confirmNotice = null; set({ confirm: null }); },
      table(on) { set({ table: on ?? !st.state.table }); },
      theme(v) { set({ theme: v }); applyTheme(); },
      track(el, toTime, dots) {
        el.addEventListener('pointermove', e => { if (e.pointerType !== 'touch' && st.state.pin == null) api.hoverAt(toTime(e)); });
        el.addEventListener('pointerleave', () => { if (st.state.pin == null) api.hoverAt(null); });
        el.addEventListener('click', e => {
          if (root.Kit.wasDragged()) return;
          if (e.target.closest('button, a')) return;
          api.pinAt(toTime(e));
        });
        if (!el.hasAttribute('tabindex')) el.tabIndex = 0;
        el.addEventListener('focusout', e => { if (!el.contains(e.relatedTarget) && st.state.pin == null) api.hoverAt(null); });
        el.addEventListener('keydown', e => {
          const dot = dots && e.target.closest(dots);
          if (e.target !== el && !dot) return;
          if (e.key === 'Enter' || e.key === ' ') {
            /* M9：键盘在图上按回车/空格只定格或移动定格点，不意外解除定格（解除用 Esc 或回到现在） */
            if (dot) api.pinAt(+dot.dataset.time);
            else if (st.state.pin == null) api.pinAt(cache.data.t1);
          } else if (dots && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
            const list = [...el.querySelectorAll(dots)].sort((a, b) => a.dataset.time - b.dataset.time), i = list.indexOf(dot);
            if (!list.length) return;
            const next = list[e.key === 'ArrowUp' ? (i > 0 ? i : list.length) - 1 : (i + 1) % list.length];
            next.focus({ preventScroll: true });
            if (st.state.pin == null) api.hoverAt(+next.dataset.time);
          } else {
            if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && st.state.pin == null) api.pinAt(cache.data.t1);
            return;
          }
          e.preventDefault();
        });
      },
      load(next) {
        sim.destroy();
        pinSnap = null;
        pinStartedAt = 0;
        pinBaseline = null;
        confirmNotice = null;
        baseCache = null;
        swapState = { on: false, since: 0, seq: 0 };
        scene = next;
        sim = root.LLMSim.create({ scene });
        queue.clear();
        slowState.clear();
        wire();
        Object.assign(st.state, { focus: null, hidden: new Set(), pin: null, hover: null, confirm: null, mains: HOME });
        publish(new Set(['init']));
        sim.start();
      },
      start() {
        publish(new Set(['init']));
        sim.start();
        startFreshnessWatch();
      },
    };

    function applyTheme() {
      const v = st.state.theme;
      if (v === 'auto') delete document.documentElement.dataset.theme;
      else document.documentElement.dataset.theme = v;
    }
    applyTheme();
    addEventListener('keydown', e => {
      if (e.target.closest?.('input,select,textarea')) return;
      const s = st.state;
      if (e.key === 'Escape') {
        if (s.confirm) api.cancel();
        else if (s.pin != null) api.release();
        else if (s.focus) api.focus(s.focus);
        else return;
        e.preventDefault();
      } else if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && s.pin != null) {
        const d = cache.data, i = nearest(d.times, s.pin) + (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 10 : 1);
        api.pinAt(d.times[Math.min(d.n - 1, Math.max(0, i))]);
        e.preventDefault();
      } else if (e.key === ' ' && e.target === document.body) {
        api.pause();
        e.preventDefault();
      }
    });
    return api;
  }

  /* 演示条：四套切换时保留共同起点、当前时刻、手动触发/启停事件及三态动效设置 */
  function demo(board, current, onTheme) {
    const { h, motion } = root.Kit;
    const q = new URLSearchParams(location.search);
    const btn = (label, fn, title) => h('button', { type: 'button', onclick: fn, title }, label);
    const offline = btn('断线', () => board.sim.trigger(board.sim.conn === 'live' ? 'offline' : 'online'));
    const many = btn('12 个实例', () => board.load(board.scene === 'many' ? 'normal' : 'many'));
    const idle = btn('空闲', () => board.load(board.scene === 'idle' ? 'normal' : 'idle'));
    const none = btn('没有实例', () => board.load(board.scene === 'empty' ? 'normal' : 'empty'));
    const lifecycle = btn('启停演示', () => {
      const target = board.sim.byId['gpt-oss-20b'] || board.sim.instances[0];
      if (!target || target.pending) return;
      if (target.status === 'running') board.sim.act(target.id, 'stop');
      else if (target.status === 'stopped' || target.status === 'failed') board.sim.act(target.id, 'start');
    }, '反复启停 gpt-oss-20b（有足够显存完成一次完整停机/启动接通）');
    const oomBtn = btn('显存不足', () => {
      const target = board.sim.byId['coder-14b'] || board.sim.instances.find(x => x.status === 'stopped');
      if (target && !target.pending && ['stopped', 'failed'].includes(target.status)) board.sim.act(target.id, 'start');
    }, '启动 coder-14b 演示显存不足故障与单卡提示');
    const drafts = DRAFTS.map(d => h('a', { href: d.href, 'data-base': d.href, 'aria-current': d.key === current ? 'page' : null }, d.label));

    const motionBtns = [
      ['normal', '正常'],
      ['slow', '0.35×'],
      ['off', '关闭'],
    ].map(([m, lbl]) => h('button', { type: 'button', 'data-m': m, onclick: () => motion.setMode(m) }, lbl));
    const tabBtn = h('button', {
      type: 'button', class: 'demo-tab', 'aria-expanded': 'false',
      onclick: e => { const open = bar.classList.toggle('open'); e.currentTarget.setAttribute('aria-expanded', String(open)); },
    }, '演示');

    const syncMotionUI = () => {
      const eff = motion.mode(), osOff = motion.osReduced();
      motionBtns.forEach(b => {
        const m = b.dataset.m;
        b.setAttribute('aria-pressed', String(eff === m));
        b.disabled = osOff && m !== 'off';
      });
      tabBtn.textContent = eff === 'slow' ? '演示 · 0.35×' : eff === 'off' ? '演示 · 无动效' : '演示';
    };

    const syncLinks = v => {
      const params = new URLSearchParams();
      if (board.scene && board.scene !== 'normal') params.set('scene', board.scene);
      if (v.state.range && v.state.range !== '15m') params.set('range', v.state.range);
      if (v.state.focus) params.set('focus', v.state.focus);
      if (v.state.theme && v.state.theme !== 'auto') params.set('theme', v.state.theme);
      const um = motion.userMode();
      if (um !== 'normal') params.set('motion', um);
      params.set('origin', String(board.sim.origin));
      params.set('t', String(v.now));
      const evStr = encodeEventsParam(board.sim.events);
      if (evStr) params.set('ev', evStr);
      const qs = params.toString();
      drafts.forEach(a => { a.href = qs ? `${a.dataset.base}?${qs}` : a.dataset.base; });
    };

    motion.onChange(() => { syncMotionUI(); syncLinks(board.view()); });
    board.on(v => {
      offline.textContent = v.conn === 'live' ? '断线' : '恢复连接';
      many.textContent = board.scene === 'many' ? '4 个实例' : '12 个实例';
      none.textContent = board.scene === 'empty' ? '有实例' : '没有实例';
      idle.textContent = board.scene === 'idle' ? '有请求' : '空闲';
      const lc = board.sim.byId['gpt-oss-20b'];
      lifecycle.textContent = lc?.status === 'stopped' ? '启动实例' : '停止实例';
      syncLinks(v);
    });
    syncMotionUI();
    syncLinks(board.view());

    const body = h('div', { class: 'demo-body' },
      drafts.length ? h('span', { class: 'demo-set' }, drafts) : null,
      h('span', { class: 'demo-set' },
        lifecycle, oomBtn,
        btn('突发排队', () => board.sim.trigger('burst'), '样稿里排队 10 秒就提示，定稿是 30 秒'),
        btn('实例崩溃', () => board.sim.trigger('crash')),
        offline,
        btn('显卡过热', () => board.sim.trigger('heat')),
        btn('用上 swap', () => board.sim.trigger('swap'))),
      h('span', { class: 'demo-set' }, idle, many, none),
      h('span', { class: 'demo-set' },
        h('button', { type: 'button', 'data-verb': onTheme ? 'theme' : null, onclick: onTheme || (() => {
          const dark = document.documentElement.dataset.theme ? document.documentElement.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
          board.theme(dark ? 'light' : 'dark');
        }) }, '明暗')),
      h('span', { class: 'demo-set demo-motion', role: 'group', 'aria-label': '动效速度' }, h('span', { class: 'demo-lbl' }, '动效'), ...motionBtns));
    const bar = h('aside', { class: 'demo', 'aria-label': '样稿演示条，不属于设计' }, tabBtn, body);
    const css = h('style', null, `.demo{position:fixed;left:50%;bottom:var(--demo-bottom,12px);transform:translateX(-50%);z-index:99;display:flex;align-items:center;gap:8px;padding:5px;border-radius:9px;background:#20242b;color:#f2f4f7;font:12px/1 system-ui,"PingFang SC",sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.28);max-width:calc(100vw - 24px)}
.demo button,.demo a{font:inherit;line-height:1;color:inherit;background:none;border:0;border-radius:6px;padding:7px 8px;cursor:pointer;text-decoration:none;white-space:nowrap}.demo button:hover:enabled,.demo a:hover{background:#39404b}.demo button:disabled{opacity:.4;cursor:default}.demo a[aria-current],.demo [aria-pressed=true]{background:#f2f4f7;color:#20242b}
.demo :focus-visible{outline:2px solid #8ab4ff;outline-offset:1px}.demo-tab{font-weight:600!important}.demo-body{display:none;flex-wrap:wrap;gap:4px}.demo.open .demo-body{display:flex}.demo-set{display:flex;align-items:center;gap:1px;padding-left:6px;border-left:1px solid #474f5c}.demo-lbl{opacity:.7;padding:0 4px;font-size:11px}
@media(max-width:720px){.demo.open{flex-direction:column;align-items:stretch;width:calc(100vw - 24px)}.demo-set{flex-wrap:wrap;border-left:0;padding-left:0}}`);
    document.head.append(css);
    document.body.append(bar);
    if (q.has('demo')) tabBtn.click();
    if (q.has('nodemo')) bar.hidden = true, bar.style.display = 'none';
  }

  root.Board = { create, demo, PRESETS, STATUS, NAV, NOTE, DRAFTS };
})(window);

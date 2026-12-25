/*
 * 流线全站交互设计稿。
 * 1. 顶栏、指示线、紧急提示和演示条常驻，切页只换正文。
 * 2. 同页操作原位更新，不重建表单，不丢焦点和草稿。
 * 3. 开关拨动即生效并可撤销；文字和多字段改了才升起保存条；低频内容收成一行摘要。
 * 4. 动画全部交给 Kit 托管，可半途反向，关闭动效时直接落到终态，错误和故障不做入场。
 */
(function () {
  'use strict';
  const { s, set, text, clamp } = Kit;
  // select 要等选项挂载后才可选中，textarea 的初值也不是 value 属性。
  function h(tag, props, ...children) {
    const el = Kit.h(tag, props, ...children);
    if ((tag === 'select' || tag === 'textarea') && props?.value != null) el.value = props.value;
    return el;
  }
  const app = document.getElementById('app');
  const portalRoot = document.getElementById('portal-root');

  const FLOW_CSS = 'cubic-bezier(.32,.16,.24,1)';
  const TOUCH_CSS = 'cubic-bezier(.22,1,.36,1)';
  const EXIT_CSS = 'cubic-bezier(.4,0,1,1)';

  /* ========== 图标与流线品牌（100% currentColor） ========== */
  const ICON_PATHS = {
    chevDown: 'M4 6l4 4 4-4',
    chevRight: 'M6 4l4 4-4 4',
    ext: 'M10 3h3v3M6 10l7-7M12 9v3.5a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1H7',
    lock: 'M4.5 7.5V5.5a3.5 3.5 0 0 1 7 0v2M3.5 7.5h9v6.5h-9z',
    help: 'M6.2 6a1.8 1.8 0 1 1 2.7 1.5c-.6.4-.9.8-.9 1.5M8 11.8v.4',
    edit: 'M10.9 3l2.1 2.1-7.4 7.4-2.7.6.6-2.7zM9.4 4.5l2.1 2.1',
    copy: 'M6 5.5V3.5a1 1 0 0 1 1-1h5.5a1 1 0 0 1 1 1V9a1 1 0 0 1-1 1h-2M3.5 6H9a1 1 0 0 1 1 1v5.5a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1',
    more: 'M3.4 8h.01M8 8h.01M12.6 8h.01',
    up: 'M8 13V3.5M4 7.2l4-4 4 4',
    down: 'M8 3v9.5M4 8.8l4 4 4-4',
    alert: 'M8 2.8v6.4M8 12.8v.1',
    check: 'M3 8.6l3.2 3.2L13 4.6',
    plus: 'M8 3.2v9.6M3.2 8h9.6',
    refresh: 'M13 8a5 5 0 1 1-1.6-3.7M13.2 2.2v2.6h-2.6',
  };
  const ico = (name, size = 15, cls = '') => s('svg', {
    class: cls || null, width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
    stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  }, s('path', { d: ICON_PATHS[name] }));

  const brandMark = () => s('svg', {
    width: 34, height: 22, viewBox: '0 0 34 22', fill: 'none',
    stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round', 'aria-hidden': 'true',
  }, [1, 6, 11, 16, 21].map(y => s('path', { d: `M1 11C16 11 18 ${y} 33 ${y}` })));

  /* ========== 路由与场景目录 ========== */
  const nodemo = new URLSearchParams(location.search).has('nodemo');

  const ROUTE_ORDER = { dashboard: 0, launch: 1, takeover: 2, frameworks: 3, settings: 4 };
  const SCENES = {
    launch: [
      { id: 'default', label: '新建草稿' },
      { id: 'oom', label: '失败 OOM 回填' },
      { id: 'needs_review', label: '待人工核对' },
      { id: 'resource_changed', label: '资源变动确认' },
      { id: 'pending_verify', label: '创建待核对' },
      { id: 'strata', label: 'Strata 已准备好模型' },
      { id: 'strata_prepare', label: 'Strata 准备新模型' },
      { id: 'strata_jobs', label: 'Strata 准备任务的各种状态' },
      { id: 'strata_offline', label: 'Strata 全部不能在线准备' },
      { id: 'entry_taken', label: '模型标识被占' },
      { id: 'args_multi', label: '一个参数填多个值' },
    ],
    detail: [
      { id: 'running', label: '运行中' },
      { id: 'stopped', label: '已停止' },
      { id: 'saved_pending', label: '已保存待重启' },
      { id: 'crash_oom', label: '多异常 + OOM' },
      { id: 'needs_review', label: '待人工核对' },
      { id: 'manual_diff', label: '409 外部修改' },
      { id: 'resave', label: '要重存配置' },
      { id: 'resave_running', label: '要重存配置，运行中' },
      { id: 'resave_failed', label: '要重存配置，启动失败' },
      { id: 'resave_error', label: '要重存配置，第一次没存成' },
      { id: 'entry_ids', label: '标识：5 个' },
      { id: 'entry_none', label: '标识：没有' },
      { id: 'entry_adopt', label: '接过地址：成功' },
      { id: 'entry_adopt_back', label: '接过地址：失败后恢复' },
      { id: 'entry_adopt_broken', label: '接过地址：恢复失败' },
      { id: 'entry_adopt_refused', label: '接过地址：第一次被拒绝' },
      { id: 'entry_adopt_nokey', label: '接过地址：原来没有密钥' },
      { id: 'entry_port', label: '端口被占，启动不了' },
      { id: 'strata_args', label: 'Strata 有参数没生效' },
    ],
    takeover: [
      { id: 'preview', label: '发现与预览' },
      { id: 'switching', label: '切换逐步推进' },
      { id: 'rollback', label: '正向失败 + 回滚' },
      { id: 'done_warn', label: '完成 + 后补警告' },
      { id: 'rollback_failed', label: '回滚失败指引' },
    ],
    frameworks: [
      { id: 'normal', label: '多框架 + 任务带' },
      { id: 'install_play', label: '播放安装过程' },
      { id: 'install_states', label: '任务的各种状态' },
      { id: 'empty', label: '首次空态' },
      { id: 'uv_missing', label: '缺 uv / 自定义源' },
      { id: 'refresh_diff', label: '刷新探测差异' },
    ],
    settings: [
      { id: 'normal', label: '实时正常 4 卡' },
      { id: 'stale', label: '显卡实时过期' },
      { id: 'autostart_target', label: '自启定位高亮' },
      { id: 'entry_first', label: '统一端口：第一次开启' },
      { id: 'entry_fail', label: '统一端口：第二行没存成' },
      { id: 'entry_nohost', label: '统一端口：没有候选地址' },
      { id: 'entry_empty', label: '统一端口：没有实例' },
      { id: 'entry_list', label: '统一端口：日常清单' },
      { id: 'entry_adopt', label: '统一端口：接过 8200' },
      { id: 'keys_first', label: '管理 API：第一次用' },
      { id: 'keys_first_ts', label: '管理 API：两个 Tailscale 地址' },
      { id: 'keys_first_none', label: '管理 API：只有本机地址' },
      { id: 'keys_first_clash', label: '管理 API：地址都没监听上' },
      { id: 'keys_first_half', label: '管理 API：开了但密钥没建成' },
      { id: 'keys_list', label: '管理 API：日常，可切换各种状态' },
      { id: 'keys_off', label: '管理 API：已关闭，留着密钥' },
    ],
    login: [
      { id: 'default', label: '正常输入' },
      { id: 'error', label: '令牌失效 + 指引' },
    ],
  };

  const createdInstances = new Map();
  const knownInstances = {
    'coder-32b': { fw: 'vLLM', ver: '0.8.4', port: 8201, model: '/srv/models/hf/Qwen3-32B-AWQ', ctx: 32768, par: 4, boot: true },
    'embed-bge': { fw: 'llama.cpp', ver: 'b13302', port: 8190, model: '/srv/models/gguf/bge-m3-F16.gguf', ctx: 8192, par: 4, boot: false },
  };
  function lookupInstance(id) {
    if (Object.hasOwn(knownInstances, id)) return { name: id, catalogId: id, ...knownInstances[id] };
    return createdInstances.get(id) || LLMSim.describe(id);
  }
  function readRoute() {
    const params = new URLSearchParams(location.search);
    const [path, anchor] = location.hash.slice(1).split('#');
    const [, section, id, status] = path.split('/');
    const target = section === 'instances' ? 'detail' : section || params.get('route');
    const route = Object.hasOwn(SCENES, target) ? target : 'launch';
    if (route === 'detail' && id?.startsWith('sample-') && !createdInstances.has(id)) {
      return { route: 'launch', scene: 'default' };
    }
    const scene = status === 'failed' ? 'crash_oom' : status || params.get('scene');
    return {
      route, anchor: anchor || params.get('anchor'),
      scene: SCENES[route].some(sc => sc.id === scene) ? scene : SCENES[route][0].id,
      instance: route === 'detail' && id ? lookupInstance(id) : null,
    };
  }
  const init = readRoute();
  const initScene = init.scene;

  const state = {
    route: init.route,
    scene: (initScene && SCENES[init.route]?.some(x => x.id === initScene)) ? initScene : SCENES[init.route][0].id,
    settingsAnchor: init.anchor || (initScene === 'autostart_target' ? 'autostart' : initScene.startsWith('entry_') ? 'entry' : initScene.startsWith('keys_') ? 'api' : 'hardware'),
    theme: document.documentElement.dataset.theme || 'auto',
    scope: 'remote',
    logoutErr: '',
    dirty: false,
    pendingModelTransfer: null,
    pendingCopy: null,
    pendingPrepare: false,
    instance: init.instance || null,
    autostartHighlightId: initScene === 'autostart_target' ? 'chatbot' : null,
    launch: {
      framework: 'llama.cpp',
      version: 'fw-1',
      name: 'qwen3-30b-coder',
      modelPath: '/srv/models/gguf/Qwen3-30B-A3B-Q4_K_M.gguf',
      mmproj: '',
      ktDir: '/srv/models/kt-experts/DeepSeek-V3-GGUF',
      autoPort: true, // 直连地址默认由工具选
      host: '127.0.0.1',
      port: '18006',
      modelId: null, // null 表示跟着服务名走
      apiKeyFile: '',
      autostart: true,
      adoptedTier: 'balanced',
      manualEdited: false,
      tierConfirmPending: null,
      showPreview: false,
      health: '180',
      stopWait: '30',
      restartGap: '3',
      workdir: '/srv/llm-runtime',
      desc: '代码补全与长上下文生产实例',
      args: [
        { id: 'arg-ctx', flag: '--ctx-size', value: '32768', desc: '上下文窗口长度' },
        { id: 'arg-np', flag: '--parallel', value: '4', desc: '并发处理槽数' },
        { id: 'arg-ctk', flag: '--cache-type-k', value: 'q8_0', desc: 'KV 缓存 K 量化精度' },
        { id: 'arg-fa', flag: '--flash-attn', value: 'on', desc: 'Flash Attention 加速' },
      ],
      pendingFlag: '',
      pendingVal: '',
      oomApplied: false,
      verifyChecked: false,
    },
    detail: {
      confirmAction: null,
      template: null,
      oomApplied: false,
      rollbackTarget: null,
      savedRevision: 18,
      ctxVal: '32768',
      parallelVal: '4',
      summary: '',
    },
    takeover: {
      previewOpen: true,
      timeoutInput: '',
      stepIdx: 3, /* 0..4 (0=stage1 active, 3=stage4 active, 5=all done) */
      failedAt: -1,
      rollbackState: 'none', /* none | auto_ok | failed */
      postWarn: false,
    },
    frameworks: {
      acquireOpen: false,
      tab: 'download',
      dlFw: 'vllm',
      indexPreset: 'official',
      customUrl: 'https://mirrors.example.edu/pypi/simple',
      confirmCustom: false,
      manualBin: '',
      manualLib: '',
      confirmDelId: null,
      expandedParamId: null,
      dirOpen: false,
      fwDir: '/var/lib/local-llm-monitor/frameworks',
    },
    settings: {
      openGpus: new Set(),
      gpuMonitored: { 'gpu-0': true, 'gpu-1': true, 'gpu-2': true, 'gpu-3': false },
      gpuNotes: { 'gpu-0': '主推理卡 · chatbot', 'gpu-1': '长上下文卡', 'gpu-2': '', 'gpu-3': '留给本地桌面' },
      gpuDraftNotes: { 'gpu-0': '主推理卡 · chatbot', 'gpu-1': '长上下文卡', 'gpu-2': '', 'gpu-3': '留给本地桌面' },
      gpuFilter: {},
      modelDirs: ['/srv/models/gguf', '/srv/models/hf'],
      newModelDir: '',
      autostartList: [
        { id: 'chatbot', name: 'chatbot', status: '运行中', enabled: true },
        { id: 'coder-32b', name: 'coder-32b', status: '运行中', enabled: true },
        { id: 'embed-bge', name: 'embed-bge', status: '已停止', enabled: false },
        { id: 'vision-7b', name: 'vision-7b', status: '运行中', enabled: true },
      ],
      hiddenCharts: new Set(['cpu', 'power']),
      remoteEnabled: true,
      remoteListen: '100.64.0.10:8090',
      remoteHosts: '100.64.0.10\nhome-linux.tailnet.ts.net',
      tlsCert: '',
      tlsKey: '',
    },
    login: {
      error: '',
      helpOpen: false,
      copiedCmd: '',
    },
  };

  /* ========== 通用真实高度连续展合器（支持半途反向、展开归 auto、焦点先归还） ========== */
  function createDisclosure(contentNode, initialOpen = false) {
    const inner = h('div', { class: 'reveal-inner' }, contentNode);
    const shell = h('div', { class: 'reveal-shell' }, inner);
    let isOpen = Boolean(initialOpen);
    let handle = null;
    let innerAnim = null;
    const ms = FlowChanges.TURN_MS;
    const shiftY = -6; // 内容从上沿下来，和展开的方向一致

    if (!isOpen) {
      shell.hidden = true;
      shell.style.height = '0px';
    }

    function setOpen(nextOpen, triggerEl = null, immediate = false) {
      nextOpen = Boolean(nextOpen);
      if (nextOpen === isOpen && !handle) return;
      const curH = shell.hidden ? 0 : shell.getBoundingClientRect().height;
      const curOp = shell.hidden ? 0 : Number(getComputedStyle(inner).opacity);
      const offset = shell.hidden ? `translateY(${shiftY}px)` : getComputedStyle(inner).transform;
      if (handle) { handle.cancel(); handle = null; }
      if (innerAnim) { innerAnim.cancel(); innerAnim = null; }
      isOpen = nextOpen;
      inner.style.opacity = '';

      if (!nextOpen && triggerEl && shell.contains(document.activeElement)) {
        triggerEl.focus({ preventScroll: true });
      }

      shell.inert = !nextOpen;
      if (immediate || Kit.still()) {
        shell.hidden = !nextOpen;
        shell.style.height = nextOpen ? '' : '0px';
        inner.style.opacity = '';
        inner.style.transform = '';
        return;
      }

      if (nextOpen) {
        shell.hidden = false;
        shell.style.height = 'auto';
        const targetH = shell.scrollHeight;
        shell.style.height = `${curH}px`;
        if (targetH <= 0) { shell.style.height = ''; return; }
        const remainRatio = Math.max(0.25, Math.abs(targetH - curH) / Math.max(1, targetH));
        const dur = Math.max(90, Math.round(ms * remainRatio));
        innerAnim = Kit.animate(inner, [
          { opacity: curOp, transform: offset },
          { opacity: 1, transform: 'translateY(0)' },
        ], { duration: dur, easing: FLOW_CSS });
        handle = Kit.tween(dur, p => {
          const q = Kit.ease.flow(p);
          shell.style.height = `${(curH + (targetH - curH) * q).toFixed(2)}px`;
        }, () => {
          handle = null;
          shell.style.height = '';
        }, { ease: Kit.ease.linear });
      } else {
        if (curH <= 0.5) { shell.hidden = true; shell.style.height = '0px'; return; }
        innerAnim = Kit.animate(inner, [
          { opacity: curOp, transform: offset },
          { opacity: 0, transform: `translateY(${shiftY}px)` },
        ], { duration: 105, easing: EXIT_CSS });
        // 从半途收起时按剩余高度缩短，和箭头折返的时间一致。
        const back = Math.max(90, Math.round(ms * clamp(curH / Math.max(1, shell.scrollHeight), .25, 1)));
        handle = Kit.tween(back, p => {
          const q = Kit.ease.flow(p);
          shell.style.height = `${(curH * (1 - q)).toFixed(2)}px`;
          if (p > .5) inner.style.opacity = '0';
        }, () => {
          handle = null;
          if (innerAnim) { innerAnim.cancel(); innerAnim = null; }
          shell.hidden = true;
          inner.style.opacity = '';
          shell.style.height = '0px';
        }, { ease: Kit.ease.linear });
      }
    }

    return { shell, inner, setOpen, isOpen: () => isOpen, currentHeight: () => (shell.hidden ? 0 : shell.getBoundingClientRect().height) };
  }

  /* 一行摘要：收起时右侧写当前值，点开就地修改。 */
  function createFold({ title, content, open = false, onToggle }) {
    const sum = h('span', { class: 'fold-summary' });
    const disc = createDisclosure(content, open);
    const btn = h('button', { type: 'button', class: 'fold-btn', 'aria-expanded': String(open), onclick: () => setOpen(!disc.isOpen()) },
      h('span', { class: 'fold-left' }, ico('chevRight', 14, 'fold-chev'), title), sum);
    function setOpen(next, immediate = false) {
      btn.setAttribute('aria-expanded', String(next));
      disc.setOpen(next, btn, immediate);
      onToggle?.(next);
    }
    return { el: h('div', { class: 'fold-item' }, btn, disc.shell), btn, sum, setOpen, isOpen: disc.isOpen };
  }

  /* 从底部升起和收回。半途反向时从当前位置接着走。 */
  function createPresence(el, { y = 18, inMs = FlowChanges.TURN_MS, outMs = 160, onChange } = {}) {
    let open = !el.hidden, anim = null, wait = null;
    return next => {
      if (next === open) return;
      const cs = el.hidden ? null : getComputedStyle(el);
      const from = cs ? { opacity: cs.opacity, transform: cs.transform === 'none' ? 'translateY(0)' : cs.transform }
        : { opacity: 0, transform: `translateY(${y}px)` };
      anim?.cancel(); wait?.cancel(); anim = wait = null;
      open = next;
      el.inert = !next;
      if (next) el.hidden = false;
      const done = () => { anim?.cancel(); anim = wait = null; if (!open) el.hidden = true; onChange?.(open); };
      if (Kit.still() || !el.isConnected) { done(); return; }
      onChange?.(open);
      const ms = next ? inMs : outMs;
      anim = Kit.animate(el, [from, next ? { opacity: 1, transform: 'translateY(0)' } : { opacity: 0, transform: `translateY(${y}px)` }],
        { duration: ms, easing: next ? FLOW_CSS : EXIT_CSS, fill: 'forwards' });
      wait = Kit.motion.schedule(ms, done);
    };
  }

  /* 保存条：有改动才出现，写明改了什么。actions 每次出现前重新生成，保证按钮文字和当前状态一致。 */
  function createSaveBar(label, extra = null) {
    const note = h('div', { class: 'save-note', role: 'status' });
    const slot = h('div', { class: 'op-slot save-ops' });
    const el = h('div', { class: 'save-bar', role: 'region', 'aria-label': label, hidden: true }, note, extra, slot);
    const root = document.documentElement;
    // 所在分区没显示时高度是 0，提示条不用让位。
    const room = (open = !el.hidden && !el.inert) => root.style.setProperty('--save-bar-h', open && el.offsetHeight ? `${el.offsetHeight + 12}px` : '0px');
    const present = createPresence(el, { onChange: room });
    return {
      el, slot,
      show(items, actions) {
        const was = !el.hidden && !el.inert;
        note.replaceChildren(h('strong', null, '未保存'), ...items.map(item => h('span', null, item)));
        if (!was || actions) FlowChanges.replaceActions(slot, h('div', { class: 'row' }, actions()));
        present(true);
        const at = document.activeElement;
        if (was || !at?.matches('input, textarea, select') || el.contains(at)) return;
        const hidden = at.getBoundingClientRect().bottom + 14 - el.getBoundingClientRect().top;
        if (hidden > 0 && hidden < innerHeight / 2) scrollBy({ top: hidden, behavior: Kit.still() ? 'instant' : 'smooth' });
      },
      hide: () => present(false),
      room: () => room(),
      destroy: () => root.style.setProperty('--save-bar-h', '0px'),
    };
  }

  /* 状态变化时圆点向外扩散一次。 */
  function pulseDot(dot) {
    if (!dot || Kit.still()) return;
    const ring = h('i', { class: 'dot-ring', 'aria-hidden': 'true' });
    dot.append(ring);
    Kit.animate(ring, [{ transform: 'scale(1)', opacity: .7 }, { transform: 'scale(3.4)', opacity: 0 }], { duration: 380, easing: TOUCH_CSS, fill: 'forwards' });
    Kit.motion.schedule(520, () => ring.remove());
  }

  /* 样例历史只取一次快照，不启动第二套采样。 */
  const samples = {};
  function sampleHistory(id) {
    const key = { chatbot: 'chat-9b', 'coder-32b': 'gpt-oss-20b' }[id] || id;
    const pick = scene => (samples[scene] ||= LLMSim.create({ scene }));
    const known = LLMSim.describe(key);
    if (!known) return null;
    const sim = pick('normal').byId[key] ? pick('normal') : pick('many');
    const gen = sim.series('15m').inst[key].gen, k = Math.max(1, Math.floor(gen.length / 64)), values = [];
    for (let i = 0; i + k <= gen.length; i += k) {
      const part = gen.slice(i, i + k).filter(Number.isFinite);
      values.push(part.length ? part.reduce((a, b) => a + b, 0) / part.length : 0);
    }
    return { values, color: `var(--c${sim.byId[key].slot})`, ...sim.summary('15m', key), gen: values.reduce((a, b) => a + b, 0) / values.length };
  }

  /* ========== 统一主题与三层动效控制（换肤零重建，不丢草稿、不丢焦点） ========== */
  const example = structuredClone(state);
  let entryDraft;
  function stashDraft() {
    entryDraft = structuredClone(state[state.route]);
  }
  function syncAddress(push = false) {
    const url = new URL(location.href);
    const { route, scene, instance } = state;
    // 地址只带样例标识和显示偏好。用户输入的名称、目录、命令和表单不进历史记录。
    const id = instance?.catalogId || 'chatbot';
    const path = route === 'detail' ? `instances/${id}` : route;
    const section = route === 'settings' && state.settingsAnchor !== 'hardware' ? `#${state.settingsAnchor}` : '';
    url.hash = `/${path}${section}`;
    if (url.protocol !== 'file:') {
      url.search = '';
      if (scene !== SCENES[route][0].id) url.searchParams.set('scene', scene);
      if (state.theme !== 'auto') url.searchParams.set('theme', state.theme);
      if (Kit.motion.userMode() !== 'normal') url.searchParams.set('motion', Kit.motion.userMode());
      if (nodemo) url.searchParams.set('nodemo', '1');
    }
    if (url.href !== location.href) history[push ? 'pushState' : 'replaceState'](null, '', url);
  }

  function currentIsDark() {
    const dt = document.documentElement.dataset.theme;
    if (dt === 'dark') return true;
    if (dt === 'light') return false;
    return matchMedia('(prefers-color-scheme: dark)').matches;
  }
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (state.theme === 'auto') syncDemoBarActive();
  });
  function setTheme(next) {
    state.theme = next;
    if (next === 'light' || next === 'dark') document.documentElement.dataset.theme = next;
    else delete document.documentElement.dataset.theme;
    try { localStorage.setItem('llm-monitor-theme', next); } catch {}
    syncDemoBarActive();
    syncDashLinks();
    syncAddress();
  }
  function setMotionMode(mode) {
    Kit.motion.setMode(mode);
    syncDemoBarActive();
    syncDashLinks();
    syncAddress();
  }
  Kit.motion.onChange(() => {
    syncDemoBarActive();
    syncDashLinks();
    syncAddress();
  });

  function buildDashHref() {
    const p = new URLSearchParams();
    if (nodemo) p.set('nodemo', '1');
    if (state.theme === 'light' || state.theme === 'dark') p.set('theme', state.theme);
    const m = Kit.motion.userMode();
    if (m && m !== 'normal') p.set('motion', m);
    p.set('from', state.route === 'detail' ? 'dashboard' : state.route);
    return `index.html?${p}`;
  }
  function syncDashLinks() {
    const href = buildDashHref();
    document.querySelectorAll('a[data-dash-link]').forEach(a => a.setAttribute('href', href));
  }

  /* ========== 交互型浮层（统一 Kit.motion 托管，按触发方向动态 ±5px，减动效瞬清还焦） ========== */
  let popState = null;

  function finalizePopoverUnmount(restoreFocus) {
    if (!popState) return;
    const { el, trigger, onDocDown, onKey, anim, closeHandle } = popState;
    if (anim) anim.cancel();
    if (closeHandle) closeHandle.cancel();
    document.removeEventListener('pointerdown', onDocDown, true);
    document.removeEventListener('keydown', onKey, true);
    el.remove();
    popState = null;
    if (trigger?.isConnected) {
      trigger.setAttribute('aria-expanded', 'false');
      if (restoreFocus && !trigger.disabled) trigger.focus();
    }
  }

  function closePopover(immediate = false, restoreFocus = false) {
    if (!popState) return;
    if (popState.closing) {
      if (immediate) finalizePopoverUnmount(restoreFocus || popState.restoreFocus);
      return;
    }
    popState.closing = true;
    popState.restoreFocus = restoreFocus;
    const { el, dir } = popState;
    const cs = getComputedStyle(el);
    const fromOp = cs.opacity || '1';
    const fromTf = cs.transform === 'none' ? 'translateY(0)' : cs.transform;
    if (popState.anim) popState.anim.cancel();
    if (immediate || Kit.still()) {
      finalizePopoverUnmount(restoreFocus);
      return;
    }
    el.classList.add('is-closing');
    popState.anim = Kit.animate(el, [
      { opacity: fromOp, transform: fromTf },
      { opacity: 0, transform: `translateY(${dir === 'above' ? '5px' : '-5px'})` },
    ], { duration: 120, easing: EXIT_CSS, fill: 'forwards' });
    popState.closeHandle = Kit.motion.schedule(120, () => finalizePopoverUnmount(restoreFocus));
  }

  function openPopover(trigger, key, label, contentFn, menu = '') {
    if (popState && popState.key === key && !popState.closing) {
      closePopover(false, true);
      return;
    }
    closePopover(true, false);
    const el = h('div', { class: `pop-surface ${menu}`, role: menu ? 'menu' : 'dialog', 'aria-label': label, tabindex: -1 },
      contentFn(() => closePopover(false, true)));
    portalRoot.append(el);
    const rect = trigger.getBoundingClientRect();
    const w = el.offsetWidth, hh = el.offsetHeight;
    const vw = window.innerWidth, vh = window.innerHeight;
    let left = Math.min(rect.right - w, vw - w - 12);
    if (left < 12) left = Math.max(12, Math.min(rect.left, vw - w - 12));
    const fitsBelow = rect.bottom + 8 + hh <= vh - 12 || rect.top < hh + 12;
    const top = fitsBelow ? Math.min(rect.bottom + 8, vh - hh - 12) : Math.max(12, rect.top - hh - 8);
    const dir = fitsBelow ? 'below' : 'above';
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
    trigger.setAttribute('aria-expanded', 'true');

    const anim = Kit.still() ? null : Kit.animate(el, [
      { opacity: 0, transform: `translateY(${dir === 'below' ? '-5px' : '5px'})` },
      { opacity: 1, transform: 'translateY(0)' },
    ], { duration: 170, easing: FLOW_CSS });

    const onDocDown = e => { if (!el.contains(e.target) && !trigger.contains(e.target)) closePopover(false, false); };
    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); closePopover(false, true); return; }
      if (!menu || !el.contains(document.activeElement)) return;
      if (e.key === 'Tab') { closePopover(false, true); return; }
      const items = [...el.querySelectorAll('[role=menuitem]:not(:disabled)')], at = items.indexOf(document.activeElement);
      const next = { ArrowDown: (at + 1) % items.length, ArrowUp: (at - 1 + items.length) % items.length, Home: 0, End: items.length - 1 }[e.key];
      if (next !== undefined) { e.preventDefault(); items[next].focus(); }
    };
    document.addEventListener('pointerdown', onDocDown, true);
    document.addEventListener('keydown', onKey, true);
    popState = { key, el, trigger, dir, onDocDown, onKey, anim, closeHandle: null, closing: false, restoreFocus: false };
    (el.querySelector('button, a, input, select') || el).focus();
  }

  /* 「更多」菜单。选中后焦点先还给触发按钮，再执行操作，后续确认或弹窗可以接着移动焦点。 */
  function openMenu(trigger, key, label, items) {
    openPopover(trigger, key, label, () => items.filter(Boolean).map(it => h('button', {
      type: 'button', role: 'menuitem', class: `menu-item${it.danger ? ' is-danger' : ''}`,
      'data-verb': it.verb || (it.danger ? 'danger' : 'select'), disabled: it.disabled,
      onclick: () => { closePopover(false, false); trigger.focus({ preventScroll: true }); it.run(); },
    }, h('span', null, it.label), it.hint ? h('small', null, it.hint) : null)), 'is-menu');
  }
  function moreButton(label, key, items, withText = false) {
    return h('button', {
      type: 'button', class: withText ? 'btn' : 'icon-btn sm', 'data-verb': 'peek', 'aria-haspopup': 'menu', 'aria-expanded': 'false',
      'aria-label': label, onclick: e => openMenu(e.currentTarget, key, label, items()),
    }, withText ? '更多' : ico('more', 16, 'ico-more'), withText ? ico('chevDown', 12) : null);
  }

  /* ========== L2 模态框（统一 Kit.motion 托管，普通 220/150ms、宽版 Diff 零缩放，背幕防穿透） ========== */
  let modalState = null;

  function finalizeModalUnmount() {
    if (!modalState) return;
    const { backdrop, prevFocus, onKey, onFocus, bdAnim, cardAnim, closeHandle } = modalState;
    if (bdAnim) bdAnim.cancel();
    if (cardAnim) cardAnim.cancel();
    if (closeHandle) closeHandle.cancel();
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('focusin', onFocus, true);
    backdrop.remove();
    modalState = null;
    if (prevFocus && prevFocus.isConnected && !prevFocus.disabled) prevFocus.focus({ preventScroll: true });
  }

  /** focusTo 是关掉以后焦点去的地方，不写就还给原来的按钮。 */
  function closeModal(immediate = false, focusTo = null) {
    if (!modalState) return;
    if (focusTo) modalState.prevFocus = focusTo;
    if (modalState.closing) {
      if (immediate) finalizeModalUnmount();
      return;
    }
    modalState.closing = true;
    const { backdrop, card, wide, bdAnim, cardAnim } = modalState;
    const bdFromOp = getComputedStyle(backdrop).opacity || '1';
    const cardCs = getComputedStyle(card);
    const cardFromOp = cardCs.opacity || '1';
    const cardFromTf = cardCs.transform === 'none' ? 'translateY(0) scale(1)' : cardCs.transform;
    if (bdAnim) bdAnim.cancel();
    if (cardAnim) cardAnim.cancel();
    /* 附则 4：退场立即禁用内部交互，背幕全程 pointer-events:auto 拦截点击防穿透 */
    backdrop.querySelectorAll('button, input, select, textarea, a').forEach(el => { el.disabled = true; });
    if (immediate || Kit.still()) {
      finalizeModalUnmount();
      return;
    }
    backdrop.classList.add('is-closing');
    const outMs = wide ? 140 : 150;
    modalState.bdAnim = Kit.animate(backdrop, [{ opacity: bdFromOp }, { opacity: 0 }], { duration: outMs, easing: EXIT_CSS, fill: 'forwards' });
    modalState.cardAnim = Kit.animate(card, [
      { opacity: cardFromOp, transform: cardFromTf },
      { opacity: 0, transform: wide ? 'translateY(5px)' : 'translateY(6px) scale(.992)' },
    ], { duration: outMs, easing: EXIT_CSS, fill: 'forwards' });
    modalState.closeHandle = Kit.motion.schedule(outMs, finalizeModalUnmount);
  }

  function openModal({ title, wide = false, urgent = false, cls = '', body, foot = null, locked = false, cancelLabel = '取消', confirmLabel, confirmCls = 'btn primary', onConfirm }) {
    closeModal(true);
    const prevFocus = document.activeElement;
    const cancelBtn = h('button', { type: 'button', class: 'btn', onclick: () => closeModal(false) }, cancelLabel);
    const confirmBtn = confirmLabel ? h('button', {
      type: 'button', class: confirmCls,
      onclick: () => { const next = onConfirm?.(); if (next === false) return; if (next instanceof Element && modalState) modalState.prevFocus = next; closeModal(false); },
    }, confirmLabel) : null;
    const card = h('div', {
      class: `modal-card${wide ? ' wide' : ''}${cls ? ` ${cls}` : ''}`,
      role: 'dialog', 'aria-modal': 'true', 'aria-label': title, tabindex: -1,
    }, h('h2', { tabindex: -1 }, title), body, foot || h('div', { class: 'modal-actions' }, cancelBtn, confirmBtn));
    // 锁定的弹窗不能按 Esc 或点外面关掉，焦点先落在标题上。
    const home = locked ? card.querySelector('h2') : cancelBtn;
    const backdrop = h('div', {
      class: 'modal-backdrop',
      onclick: e => { if (e.target === backdrop && !locked && !modalState?.closing) closeModal(false); },
    }, card);
    portalRoot.append(backdrop);

    let bdAnim = null, cardAnim = null;
    if (!Kit.still()) {
      if (!urgent) bdAnim = Kit.animate(backdrop, [{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: FLOW_CSS });
      /* 冲突/紧急模态框文字第一帧可读（不透明），仅做极轻位置落定，宽框零缩放 */
      cardAnim = urgent
        ? Kit.animate(card, [{ transform: 'translateY(6px)' }, { transform: 'translateY(0)' }], { duration: 200, easing: FLOW_CSS })
        : Kit.animate(card, [
          { opacity: 0, transform: wide ? 'translateY(6px)' : locked ? 'translateY(8px)' : 'translateY(8px) scale(.992)' },
          { opacity: 1, transform: 'translateY(0) scale(1)' },
        ], { duration: 220, easing: FLOW_CSS });
    }

    const focusables = () => [...card.querySelectorAll('button, input, select, textarea, a[href], [tabindex]')]
      .filter(el => el.tabIndex >= 0 && !el.disabled && !el.closest('[inert],[hidden]'));
    const onFocus = e => { if (!card.contains(e.target)) home.focus(); };
    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (!locked) closeModal(false); }
      else if (e.key === 'Tab') {
        e.preventDefault();
        const list = focusables();
        const idx = list.indexOf(document.activeElement);
        const next = e.shiftKey ? (list[idx - 1] || list[list.length - 1]) : (list[idx + 1] || list[0]);
        (next || home).focus();
      }
    };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('focusin', onFocus, true);
    modalState = { backdrop, card, wide, prevFocus, onKey, onFocus, bdAnim, cardAnim, closeHandle: null, closing: false };
    home.focus({ preventScroll: true });
  }

  let saveCurrentDetail;

  /* 统一端口的数据整份文档共用，换场景才重新载入。 */
  const entry = FlowEntry.create({ ico, createDisclosure, createSaveBar, openModal, closeModal, notice: (...a) => showFlashNotice(...a), moreButton, navigateTo: (...a) => navigateTo(...a), shownName: id => shownName(id), lookupInstance });
  const keys = FlowKeys.create({ ico, createDisclosure, createSaveBar, openModal, closeModal, notice: (...a) => showFlashNotice(...a), moreButton, swap: entry.swap, values: entry.values });
  function openManualDiffModal(isRollback = false) {
    openModal({
      title: '检测到外部手工修改服务定义',
      wide: true,
      urgent: true,
      body: h('div', { class: 'stack-sm' },
        h('p', { style: 'margin:0' }, '磁盘上的 systemd 单元文件与工具上次保存的内容不一致。请核对脱敏差异后再决定是否覆盖。'),
        h('div', { class: 'stack-xs' },
          h('strong', { style: 'font-size:13px' }, `主服务定义差异 · llm-${state.instance?.name || 'chatbot'}.service`),
          h('div', { class: 'diff-list' },
            h('div', { class: 'diff-line del' }, h('span', { class: 'diff-sig' }, '−'), h('span', null, 'ExecStart=... --ctx-size 32768 --parallel 4')),
            h('div', { class: 'diff-line add' }, h('span', { class: 'diff-sig' }, '+'), h('span', null, 'ExecStart=... --ctx-size 16384 --parallel 2')),
            h('div', { class: 'diff-line mod' }, h('span', { class: 'diff-sig' }, '~'), h('span', null, 'API 密钥文件：已脱敏（保留原 0600 路径 /etc/chatbot/api.key）')))),
        h('div', { class: 'stack-xs' },
          h('strong', { style: 'font-size:13px' }, '附加覆盖文件 · 10-custom.conf（仅显示只读提示）'),
          h('div', { class: 'banner warn' },
            h('div', { class: 'banner-body' }, '发现外部 drop-in 文件包含自定义 Nice=5；目录外文件不会被本工具强行覆盖。')))),
      cancelLabel: isRollback ? '取消本次回退' : '取消本次保存（保留草稿）',
      confirmLabel: isRollback ? '覆盖外部修改并回退重新启动' : '覆盖外部修改并保存',
      confirmCls: 'btn danger-solid',
      onConfirm: () => {
        saveCurrentDetail?.('覆盖外部修改');
      },
    });
  }

  /* ========== 常驻顶栏 + 双端轻伸展共享指示线 + 路由舞台 + 演示条 ========== */
  const shell = {};
  let activeCleanup = null;

  let flashTimer = null;

  function buildShell() {
    const navItems = [
      { key: 'dashboard', label: '看板', dash: true },
      { key: 'launch', label: '开启生产' },
      { key: 'takeover', label: '接管' },
      { key: 'frameworks', label: '框架版本' },
      { key: 'settings', label: '本机与设置' },
    ];
    shell.navLinks = new Map();
    shell.navEl = h('nav', { class: 'app-links', 'aria-label': '主导航' }, navItems.map(item => {
      const a = item.dash
        ? h('a', { href: buildDashHref(), 'data-dash-link': '1' }, item.label)
        : h('a', {
          href: `#/${item.key}`,
          onclick: e => { e.preventDefault(); navigateTo(item.key); },
        }, item.label);
      shell.navLinks.set(item.key, a);
      return a;
    }));

    shell.topbar = h('header', { class: 'app-nav' },
      h('div', { class: 'app-nav-inner' },
        h('a', { class: 'brand', href: buildDashHref(), 'data-dash-link': '1', 'aria-label': 'local-llm-monitor 看板' },
          brandMark(), h('span', { class: 'brand-word' }, 'local-llm-monitor')),
        shell.navEl,
        h('div', { class: 'app-nav-right' },
          FlowTopbar.themeButton('icon-btn', setTheme),
          shell.idBtn = h('button', {
            type: 'button', class: 'identity-btn', 'aria-haspopup': 'menu', 'aria-expanded': 'false',
            'aria-label': '远程会话菜单',
            onclick: e => openIdentityMenu(e.currentTarget),
          }, '远程', ico('chevDown', 12)))));

    /* 独立于路由正文动画的紧急提示/反馈插槽（0ms 立即可读，绝不被父级 opacity:0 延迟） */
    shell.urgentSlot = h('div', { class: 'route-urgent-slot' });
    shell.flashSlot = h('div', { class: 'route-urgent-slot feedback-slot' });
    shell.stage = h('div', { class: 'route-stage' });
    shell.main = h('main', { class: 'page-body' }, shell.flashSlot, shell.urgentSlot, shell.stage);
    shell.loginHost = h('div', { hidden: true });
    shell.demoBar = buildDemoBar();

    app.replaceChildren(shell.topbar, shell.main, shell.loginHost, shell.demoBar);
    app.addEventListener('keydown', e => {
      if (e.key !== 'Escape' || e.defaultPrevented || popState || modalState) return;
      const cancel = e.target.closest('.inline-confirm')?.querySelector('.cancel');
      if (cancel) { e.preventDefault(); cancel.click(); }
    });
    app.addEventListener('click', e => {
      const link = e.target.closest('a[data-dash-link]');
      if (link && state.dirty && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
        e.preventDefault();
        guardLeave(() => location.assign(link.href));
      }
    });
    shell.navGlider = Kit.glider(shell.navEl, { axis: 'x', duration: FlowChanges.PAGE_MS });
  }

  function showFlashNotice(msg, tone = 'good', { undo } = {}) {
    if (flashTimer) { clearTimeout(flashTimer); flashTimer = null; }
    shell.flashSlot.style.removeProperty('bottom');
    shell.flashSlot.style.removeProperty('top');
    if (!msg) { shell.flashSlot.replaceChildren(); return; }
    const box = h('div', { class: `banner ${tone}${undo ? ' has-undo' : ''}`, role: tone === 'bad' ? 'alert' : 'status' }, h('div', { class: 'banner-body' }, msg));
    let edge = tone === 'good' ? 8 : -8; // 从靠着的那条屏幕边进来，也从那边出去
    function dismissNotice() {
      if (box.inert) return;
      clearTimeout(flashTimer);
      box.inert = true;
      Kit.animate(box, [{ opacity: 1 }, { opacity: 0, transform: `translateY(${edge}px)` }], { duration: 140, easing: EXIT_CSS, fill: 'forwards' });
      Kit.motion.schedule(140, () => box.remove());
    }
    if (undo) box.append(h('button', { 'data-verb': 'cancel', class: 'btn sm', type: 'button', onclick: () => { dismissNotice(); undo(); } }, '撤销'));
    box.append(h('button', { 'data-verb': 'cancel', class: 'btn ghost sm', type: 'button', onclick: dismissNotice }, '关闭'));
    shell.flashSlot.replaceChildren(box);
    if (tone !== 'good') return;
    // 操作成功不移动表单，也不盖住刚刚点击的控件。
    const button = document.activeElement?.closest('button');
    if (button && button.getBoundingClientRect().bottom > box.getBoundingClientRect().top - 8) {
      shell.flashSlot.style.bottom = 'auto';
      shell.flashSlot.style.top = `${shell.topbar.offsetHeight + 12}px`;
      edge = -8;
    }
    Kit.animate(box, [{ opacity: .3, transform: `translateY(${edge}px)` }, { opacity: 1, transform: 'none' }], { duration: FlowChanges.TURN_MS, easing: FLOW_CSS });
    // 能撤销的提示多留一会，底边的线走完就收起。鼠标或焦点停在上面时暂停计时。
    let left = undo ? 6500 : 3500, since = 0;
    box.style.setProperty('--left', `${left}ms`);
    const run = () => { if (!flashTimer && !box.inert) { since = Date.now(); flashTimer = setTimeout(dismissNotice, left); } };
    const hold = () => { if (!flashTimer) return; clearTimeout(flashTimer); flashTimer = null; left = Math.max(900, left - (Date.now() - since)); };
    box.addEventListener('pointerenter', hold);
    box.addEventListener('focusin', hold);
    box.addEventListener('pointerleave', () => { if (!box.contains(document.activeElement)) run(); });
    box.addEventListener('focusout', e => { if (!box.contains(e.relatedTarget) && !box.matches(':hover')) run(); });
    run();
  }

  function openIdentityMenu(trigger) {
    openPopover(trigger, 'identity', '远程会话', close => FlowTopbar.sessionMenu({
      local: state.scope === 'local',
      settings: { onclick: () => { close(); navigateTo('settings', { anchor: 'remote' }); } },
      logout: { onclick: () => { close(); navigateTo('login'); } },
      failure: state.logoutErr,
      forget: () => { state.logoutErr = ''; close(); mountRoute('login', 'default', { immediate: true }); },
    }), 'session-menu');
  }

  function syncTopbar(immediate = false) {
    const isDetail = state.route === 'detail';
    for (const [k, a] of shell.navLinks) {
      set(a, {
        'aria-current': k === state.route ? 'page' : null,
        'data-section-active': (k === 'dashboard' && isDetail) ? 'true' : null,
      });
    }
    const activeLink = shell.navLinks.get(state.route);
    if (activeLink && !isDetail) shell.navGlider.moveTo(activeLink, immediate);
    else shell.navGlider.hide();
  }

  function buildDemoBar() {
    if (nodemo) return h('div', { class: 'demo-bar', hidden: true });
    shell.demoRouteBtns = new Map();
    shell.demoSceneBox = h('span', { class: 'row', style: 'gap:6px' });
    shell.demoThemeBtns = new Map();
    shell.demoMotionBtns = new Map();
    const routes = [
      { id: 'dashboard', label: '看板', dash: true },
      { id: 'launch', label: '开启生产' },
      { id: 'detail', label: '实例详情' },
      { id: 'takeover', label: '接管' },
      { id: 'frameworks', label: '框架版本' },
      { id: 'settings', label: '本机与设置' },
      { id: 'login', label: '登录页' },
    ];
    const panel = h('div', { id: 'demo-tools', hidden: true },
      routes.map(r => {
        if (r.dash) return h('a', { class: 'demo-chip', href: buildDashHref(), 'data-dash-link': '1' }, r.label);
        const btn = h('button', { type: 'button', class: 'demo-chip', onclick: () => navigateTo(r.id) }, r.label);
        shell.demoRouteBtns.set(r.id, btn);
        return btn;
      }),
      h('span', { class: 'soft', 'aria-hidden': 'true' }, '|'),
      shell.demoSceneBox,
      h('span', { class: 'soft', 'aria-hidden': 'true' }, '|'),
      ['light', 'dark'].map(t => {
        const btn = h('button', { type: 'button', class: 'demo-chip', 'data-demo-theme': t, onclick: e => FlowTheme.change(e, setTheme, t) }, t === 'light' ? '浅色' : '深色');
        shell.demoThemeBtns.set(t, btn);
        return btn;
      }),
      h('button', { type: 'button', class: 'demo-chip', onclick: () => {
        state.logoutErr = '退出请求没有收到回应，旧会话可能仍然有效。';
        showFlashNotice(state.logoutErr, 'bad');
      } }, '退出失败'),
      ['normal', 'slow', 'off'].map(m => {
        const btn = h('button', { type: 'button', class: 'demo-chip', 'data-demo-motion': m, onclick: () => setMotionMode(m) }, m === 'normal' ? '动效' : m === 'slow' ? '0.35×' : '关闭');
        shell.demoMotionBtns.set(m, btn);
        return btn;
      }));
    const toggle = h('button', { type: 'button', class: 'demo-tag', 'aria-controls': panel.id,
      'aria-expanded': 'false', onclick: () => setOpen(panel.hidden) }, '演示', ico('chevDown', 13));
    function setOpen(open) {
      if (open === !panel.hidden) return;
      panel.hidden = !open;
      if (open) Kit.animate(panel, [{ opacity: .15, transform: `translateY(${innerWidth <= 860 ? -6 : 6}px)` }, { opacity: 1, transform: 'none' }], { duration: 215, easing: FLOW_CSS });
      toggle.setAttribute('aria-expanded', String(open));
    }
    const bar = h('div', { class: 'demo-bar', role: 'region', 'aria-label': '全站设计稿演示控制条' }, toggle, panel);
    document.addEventListener('pointerdown', e => { if (!bar.contains(e.target)) setOpen(false); });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && !panel.hidden && !modalState && !popState) { setOpen(false); toggle.focus(); }
    });
    return bar;
  }

  function syncDemoBarActive() {
    if (nodemo) return;
    for (const [id, btn] of shell.demoRouteBtns) btn.setAttribute('aria-pressed', String(state.route === id));
    if (shell.demoSceneBox.dataset.route !== state.route) {
      shell.demoSceneBox.dataset.route = state.route;
      shell.demoSceneBox.replaceChildren(...SCENES[state.route].map(sc =>
        h('button', { type: 'button', class: 'demo-chip', 'data-scene': sc.id,
          onclick: () => applyScene(state.route, sc.id, { sample: true }) }, sc.label)));
    }
    for (const btn of shell.demoSceneBox.children) btn.setAttribute('aria-pressed', String(btn.dataset.scene === state.scene));
    const curT = currentIsDark() ? 'dark' : 'light';
    for (const [t, btn] of shell.demoThemeBtns) btn.setAttribute('aria-pressed', String(curT === t));
    const curM = Kit.motion.mode();
    for (const [m, btn] of shell.demoMotionBtns) {
      btn.setAttribute('aria-pressed', String(curM === m));
      btn.disabled = Kit.motion.osReduced() && m !== 'off';
    }
  }

  /* ========== 未保存离开保护与带方向感路由交接 ========== */
  function guardLeave(go) {
    if (keys.hold()) return keys.hold().ask(go); // 密钥只显示这一次，先问再走
    if (!state.dirty) return go();
    openModal({
      title: '离开当前页面？',
      body: h('p', { style: 'margin:0' }, '当前表单还有尚未保存的修改。离开后，未提交的改动不会被保留。'),
      cancelLabel: '继续编辑', confirmLabel: '放弃修改并离开', confirmCls: 'btn danger',
      onConfirm: () => {
        state[state.route] = structuredClone(entryDraft);
        state.dirty = false;
        go();
      },
    });
  }

  function navigateTo(route, opts = {}) {
    if (route === state.route && !opts.scene && !opts.anchor && !opts.instance) { window.scrollTo(0, 0); return; }
    const go = () => {
      state.dirty = false;
      if (opts.model) {
        state.launch.framework = 'llama.cpp';
        state.launch.modelPath = opts.model;
        state.pendingModelTransfer = opts.model;
      }
      if (opts.framework) {
        state.launch.framework = opts.framework.fw.toLowerCase();
        state.launch.version = opts.framework.id;
        state.launch.modelPath = defaultModel(state.launch.framework);
        state.launch.manualEdited = false;
      }
      if (opts.copy) {
        // 名称和端口不能重复，密钥文件不跟着走，其余照原样带过去。
        const from = opts.copy, L = state.launch = structuredClone(example.launch), names = argNames(from.fw.toLowerCase());
        const same = versions.filter(v => v.fw === from.fw);
        Object.assign(L, { framework: from.fw.toLowerCase(), version: (same.find(v => v.ver === from.ver) || same[0]).id, modelPath: from.model,
          name: `${from.name}-2`, apiKeyFile: '', autostart: false, adoptedTier: null, manualEdited: true, desc: '' });
        L.args = [
          { id: 'arg-ctx', flag: names[0], value: String(from.ctx), desc: '上下文窗口长度' },
          { id: 'arg-np', flag: names[1], value: String(from.par), desc: '并发处理槽数' },
        ];
        state.pendingCopy = from.name;
      }
      if (route === 'detail') {
        state.instance = opts.instance || null;
        state.detail = structuredClone(example.detail);
      }
      mountRoute(route, opts.scene || SCENES[route][0].id, opts);
    };
    if (opts.force) go(); else guardLeave(go);
  }

  function applyScene(route, sceneId, opts = {}) {
    if (opts.sample) {
      state.dirty = false;
      if (example[route]) state[route] = structuredClone(example[route]);
      if (route === 'detail' || route === 'launch') state.instance = null;
    }
    mountRoute(route, sceneId, { ...opts, samePageScene: route === state.route });
  }

  /* 判断路由/场景是否含紧急异常或安全表单（这些场景不做旧视图重叠淡出叠字） */
  function isUrgentOrSensitive(route, sceneId) {
    if (route === 'login' || ['stale','uv_missing','refresh_diff','done_warn'].includes(sceneId)) return true;
    if (route === 'launch' && ['oom', 'needs_review', 'pending_verify', 'resource_changed'].includes(sceneId)) return true;
    if (route === 'detail' && ['crash_oom', 'needs_review', 'manual_diff'].includes(sceneId)) return true;
    if (route === 'takeover' && ['rollback', 'rollback_failed'].includes(sceneId)) return true;
    return false;
  }

  let entryLoaded = false;
  function mountRoute(nextRoute, nextScene, opts = {}) {
    FlowTheme.finish();
    const prevRoute = state.route;
    const prevSensitive = isUrgentOrSensitive(prevRoute, state.scene) || state.dirty;
    const oldContent = shell.stage.querySelector('.route-content');
    const isRouteChange = prevRoute !== nextRoute;
    const fromDashboard = opts.source === 'dashboard';
    const direction = (ROUTE_ORDER[nextRoute] ?? 0) >= (ROUTE_ORDER[prevRoute] ?? 0) ? 1 : -1;
    const allowMotion = (isRouteChange || fromDashboard) && !opts.immediate && !Kit.still() && !isUrgentOrSensitive(nextRoute, nextScene);
    if (allowMotion && !prevSensitive) FlowPanels.leave(oldContent, shell.topbar.offsetHeight);
    else FlowPanels.clear();
    state.route = nextRoute;
    state.scene = nextScene;
    if (opts.anchor) state.settingsAnchor = opts.anchor;
    if (opts.highlightId !== undefined) state.autostartHighlightId = opts.highlightId;
    else if (nextRoute === 'settings' && nextScene === 'autostart_target') {
      state.settingsAnchor = 'autostart';
      state.autostartHighlightId = 'chatbot';
    } else if (nextRoute === 'settings' && nextScene.startsWith('entry_')) {
      state.settingsAnchor = 'entry';
    } else if (nextRoute === 'settings' && nextScene.startsWith('keys_')) {
      state.settingsAnchor = 'api';
    } else if (nextRoute === 'settings' && !opts.anchor) {
      state.settingsAnchor = 'hardware';
      state.autostartHighlightId = null;
    }

    if (!opts.fromHistory) syncAddress(isRouteChange);
    if (isRouteChange || opts.sample) window.scrollTo(0, 0);
    shell.loginHost.replaceChildren();
    document.title = `${({ launch: '开启生产', detail: state.instance ? shownName(state.instance.name) : '生产实例详情', takeover: '接管', frameworks: '框架版本', settings: '本机与设置', login: '登录' })[nextRoute]} · 流线演示`;

    closePopover(true, false);
    closeModal(true);
    FlowChanges.clear();
    if (activeCleanup) { activeCleanup(); activeCleanup = null; }
    if (opts.sample || !isRouteChange || !entryLoaded) { entryLoaded = true; if (FlowEntry.load(nextScene)) entry.stop(); else if (opts.sample) { entry.stop(); FlowEntry.reset(); } if (!FlowKeys.load(nextScene) && opts.sample) FlowKeys.reset(); }
    showFlashNotice(null);
    shell.urgentSlot.replaceChildren();
    document.documentElement.style.setProperty('--sticky-bar-h', '0px');
    document.documentElement.style.setProperty('--save-bar-h', '0px');

    if (nextRoute === 'login') {
      state.dirty = false;
      state.logoutErr = '';
      shell.stage.replaceChildren();
      shell.topbar.hidden = true;
      shell.main.hidden = true;
      shell.loginHost.hidden = false;
      const view = mountLoginView();
      shell.loginHost.replaceChildren(view.el);
      activeCleanup = view.cleanup || null;
      syncDemoBarActive();
      return;
    }

    shell.topbar.hidden = false;
    shell.main.hidden = false;
    shell.loginHost.hidden = true;
    if (fromDashboard) shell.navGlider.moveTo(shell.navLinks.get('dashboard'), true);
    syncTopbar(Boolean(opts.immediate));
    syncDashLinks();

    let built = null;
    if (nextRoute === 'launch') built = mountLaunchView();
    else if (nextRoute === 'detail') built = mountDetailView();
    else if (nextRoute === 'takeover') built = mountTakeoverView();
    else if (nextRoute === 'frameworks') built = mountFrameworksView();
    else if (nextRoute === 'settings') built = mountSettingsView();

    const content = h('div', { class: 'route-content' }, built.el);
    shell.stage.replaceChildren(content);
    activeCleanup = built.cleanup || null;
    if (opts.confirmRestart) content.querySelector('.op-slot .btn')?.click();
    if (!state.dirty) stashDraft();

    if (allowMotion) FlowPanels.enter(nextRoute, content, direction);

    syncDemoBarActive();
    if (nextRoute === 'detail' && nextScene === 'manual_diff') {
      queueMicrotask(() => { if (content.isConnected) openManualDiffModal(false); });
    }
  }

  /* ========================================================================
   * 视图 1：开启生产
   * 左边依次选模型权重、推理框架和档位，右边从页首起就能提交。
   * ======================================================================== */
  const versions = [
    { id: 'fw-1', fw: 'llama.cpp', ver: 'b13302', kind: '二进制', path: '/opt/llama-b13302/llama-server', comp: 'CUDA 12.6', known: 148, unk: 2 },
    { id: 'fw-5', fw: 'llama.cpp', ver: 'b13180', kind: '二进制', path: '/opt/llama-b13180/llama-server', comp: 'CUDA 12.4', known: 141, unk: 0 },
    { id: 'fw-2', fw: 'SGLang', ver: '0.4.9', kind: '虚拟环境', path: '/var/lib/local-llm-monitor/frameworks/sglang-0.4.9', comp: 'sglang 0.4.9 · torch 2.6', known: 94, unk: 0 },
    { id: 'fw-3', fw: 'KTransformers', ver: '0.3.2', kind: '虚拟环境', path: '/var/lib/local-llm-monitor/frameworks/kt-0.3.2', comp: 'sglang-kt 0.3.2 · kt-kernel 0.2.1', known: 71, unk: 1 },
    { id: 'fw-4', fw: 'vLLM', ver: '0.8.4', kind: '虚拟环境', path: '/var/lib/local-llm-monitor/frameworks/vllm-0.8.4', comp: 'vllm 0.8.4 · flashinfer', known: 162, unk: 0 },
    { id: 'fw-6', fw: 'Strata', ver: '0.2.41', kind: '程序包', path: '/var/lib/local-llm-monitor/frameworks/strata-0.2.41', comp: '引擎 0.1.93 · CUDA 13 · 另装了 Glimmer 引擎', known: 512, unk: 0 },
  ];

  const argNames = fw => fw === 'llama.cpp' ? ['--ctx-size', '--parallel', '--cache-type-k']
    : fw === 'vllm' ? ['--max-model-len', '--max-num-seqs', '--kv-cache-dtype']
    : fw === 'strata' ? ['--max-context', '--parallel']
    : ['--context-length', '--max-running-requests', '--kv-cache-dtype'];
  const modelGGUF = example.launch.modelPath;
  const modelHF = '/srv/models/hf/Qwen3-32B-AWQ';
  // base 是模型权重预计占用的显存，单位 GiB。
  const MODELS = [
    { path: modelGGUF, fmt: 'GGUF', size: '17.2 GiB', base: 14.8, meta: ['qwen3moe', '48 层', '128 个专家，每次用 8 个', '最长上下文 131,072'] },
    { path: '/srv/models/gguf/DeepSeek-R1-Distill-Qwen-32B-Q4_K_M.gguf', fmt: 'GGUF', size: '18.5 GiB', base: 16.1, meta: ['qwen2', '64 层', '最长上下文 131,072'] },
    { path: '/srv/models/gguf/demo_chatbot-9b-v3.2-cot-rl2-Q4_K_M.gguf', fmt: 'GGUF', size: '5.6 GiB', base: 5.4, meta: ['qwen3', '36 层', '最长上下文 40,960'] },
    { path: modelHF, fmt: 'Hugging Face', size: '17.8 GiB', base: 15.4, meta: ['qwen3', '64 层', 'AWQ 4 位', '最长上下文 131,072'] },
  ];
  // Strata 只能用准备过的模型，选的是准备后得到的模型配置。
  MODELS.push(FlowStrata.prepared('qwen36', 'UD-Q4_K_XL', 21.3), FlowStrata.prepared('glimmer', 'UD-Q4_K_XL', 18.1));
  const modelName = m => m.label || fileName(m.path);
  const COMPANIONS = [{ path: '/srv/models/gguf/mmproj-Qwen3-VL-F16.gguf', fmt: 'GGUF', size: '1.1 GiB' }];
  const fileName = path => path.split('/').pop();
  const isGGUF = value => value.toLowerCase().endsWith('.gguf');
  const isPrepared = value => value.toLowerCase().endsWith('.json');
  const kindOf = fw => fw === 'llama.cpp' ? 'gguf' : fw === 'strata' ? 'prepared' : 'hf';
  const canLoad = (fw, path) => kindOf(fw) === (isGGUF(path) ? 'gguf' : isPrepared(path) ? 'prepared' : 'hf');
  const defaultModel = fw => fw === 'llama.cpp' ? modelGGUF : fw === 'strata' ? MODELS.find(m => m.fmt === 'Strata')?.path || '' : modelHF;
  const findVersion = L => versions.find(v => v.id === L.version) || versions[0];

  function previewCommand(L) {
    const v = findVersion(L);
    const program = L.framework === 'llama.cpp' ? `${v.path} -m`
      : L.framework === 'vllm' ? `${v.path}/bin/vllm serve` : `${v.path}/bin/python -m sglang.launch_server --model-path`;
    if (L.framework === 'strata') {
      const engine = L.args.map(a => `${a.flag} ${a.desc === '自己添加的参数' ? '[已隐藏]' : a.value}`).join(' ');
      return `${v.path}/control/python/bin/python3 ${v.path}/control/serve/server.py --engine strata \n  --config <运行时目录>/config.json --host ${L.host} --port ${L.port}\n\n写进运行时配置，由引擎读取：\n  ${engine}${L.apiKeyFile ? '\n  api_key [已隐藏]' : ''}`;
    }
    const args = L.args.map(a => `${a.flag} ${a.desc === '自己添加的参数' ? '[已隐藏]' : a.value}`).join(' ');
    return [`${program} ${L.modelPath}`, `--host ${L.host} --port ${L.port}`,
      L.framework === 'llama.cpp' && L.mmproj && `--mmproj ${L.mmproj}`,
      L.framework === 'ktransformers' && L.ktDir && `--kt-weight-path ${L.ktDir}`,
      L.apiKeyFile && (L.framework === 'llama.cpp' ? '--api-key-file [已隐藏]' : '--api-key [已隐藏]'), args].filter(Boolean).join(' \n  ');
  }

  const argValue = (args, id, fallback) => args.find(a => a.id === id)?.value || fallback;
  function computeLaunchEstimate(args = state.launch.args, tier = TIERS.find(t => t.id === state.launch.adoptedTier)) {
    const L = state.launch;
    const sc = state.scene;
    const ctx = parseInt(argValue(args, 'arg-ctx', '32768'), 10) || 32768;
    const np = parseInt(argValue(args, 'arg-np', '4'), 10) || 4;
    const ctk = argValue(args, 'arg-ctk', 'q8_0');
    const kvFactor = ctk === 'f16' ? 1.35 : ctk === 'q4_0' ? 0.65 : 1.0;
    const model = MODELS.find(m => m.path === L.modelPath), baseVram = model?.base ?? 14.8;
    const kvVram = (ctx / 16384) * (np / 2) * 1.4 * kvFactor;
    let vram = +(baseVram + kvVram).toFixed(2);
    let ram = +(2.6 + (ctx / 32768) * 1.1 + np * 0.1).toFixed(2);
    // Strata 会把放不下的专家挪到内存，显存总能留在预算以内。
    if (L.framework === 'strata') { const over = Math.max(0, vram - 22); vram = +(vram - over).toFixed(2); ram = +((model?.ram ?? 0) + 2.6 + over).toFixed(2); }
    if (sc === 'oom' && ctx === 32768 && np === 4) vram = 26.10;
    const totalGpu0 = sc === 'resource_changed' ? 19.80 : 24.0;
    const freeGpu0 = +(totalGpu0 - vram).toFixed(2);
    const pct = clamp(Math.round((vram / totalGpu0) * 100), 0, 100);
    let fit = 'good', fitLabel = '放得下';
    if (freeGpu0 < 0) { fit = 'bad'; fitLabel = '放不下'; }
    // 档位还没校准时，档位行和提交区给同一个结论。
    else if (sc === 'resource_changed' || tier?.check) { fit = 'warn'; fitLabel = '要再核对'; }
    return { vram: vram.toFixed(2), ram: ram.toFixed(2), np, freeGpu0, totalGpu0, pct, fit, fitLabel };
  }

  const ARG_TEXT = { 'arg-ctx': '上下文窗口长度', 'arg-np': '并发处理槽数', 'arg-ctk': 'KV 缓存精度', 'arg-fa': 'Flash Attention 加速' };
  const TIERS = [
    { id: 'speed', name: '速度优先', basis: '按张量估算，已校准 3 次', ctx: '16384', np: '2', ctk: 'f16', fa: true },
    { id: 'balanced', name: '长上下文', basis: '按张量估算，已校准 3 次', ctx: '32768', np: '4', ctk: 'q8_0', fa: true },
    { id: 'multi', name: '多并发', basis: '框架自带估算，还没校准', ctx: '16384', np: '8', ctk: 'q4_0', fa: false, check: true },
  ];
  function tierArgs(tier, fw) {
    const names = argNames(fw), llama = fw === 'llama.cpp';
    const row = (id, flag, value) => ({ id, flag, value, desc: ARG_TEXT[id] });
    return [row('arg-ctx', names[0], tier.ctx), row('arg-np', names[1], tier.np), names[2] && row('arg-ctk', names[2], llama ? tier.ctk : 'auto'),
      llama && tier.fa && row('arg-fa', '--flash-attn', 'on')].filter(Boolean);
  }

  function mountLaunchView() {
    const L = state.launch;
    const transferred = state.pendingModelTransfer, copiedFrom = state.pendingCopy, wantPrepare = state.pendingPrepare || ['strata_prepare', 'strata_offline'].includes(state.scene);
    state.pendingModelTransfer = state.pendingCopy = null;
    state.pendingPrepare = false;
    L.showPreview = L.oomApplied = L.verifyChecked = false;
    L.tierConfirmPending = null;
    const sc = state.scene;
    const isTracking = sc === 'oom' || sc === 'needs_review';
    const isPendingVerify = sc === 'pending_verify';
    const isResChanged = sc === 'resource_changed';
    if (sc === 'oom') { L.adoptedTier = 'balanced'; L.manualEdited = false; }
    if (sc.startsWith('strata') && L.framework !== 'strata') Object.assign(L, { framework: 'strata', version: 'fw-6', name: 'qwen36-35b', desc: 'Strata 样例' });
    if (sc === 'args_multi') Object.assign(L, { framework: 'vllm', version: 'fw-4', name: 'qwen3-32b-awq' });
    if (!canLoad(L.framework, L.modelPath)) L.modelPath = defaultModel(L.framework);
    if (!L.manualEdited) L.args = tierArgs(TIERS.find(t => t.id === L.adoptedTier) || TIERS[1], L.framework);

    if (sc === 'args_multi') L.args.push(
      { id: 'arg-numa', flag: '--numa-bind-nodes', values: ['0', '1'], value: '0 1', desc: '绑定的 NUMA 节点，可以填多个值' },
      { id: 'arg-batch', flag: '--max-num-batched-tokens', value: '32k', desc: '每批最多处理的 token，可以写 32k 或 32K' });

    function touch() {
      state.dirty = true;
      syncSummaries();
      if (L.showPreview) text(cmdPre, previewCommand(L));
    }
    function viewSubmitted(scene = 'running') {
      const v = findVersion(L);
      const instance = { catalogId: `sample-${createdInstances.size + 1}`, name: L.name, fw: v.fw, ver: v.ver, port: L.port, host: L.host, model: L.modelPath,
        companion: L.framework === 'llama.cpp' ? L.mmproj : L.framework === 'ktransformers' ? L.ktDir : '', key: L.apiKeyFile,
        boot: L.autostart, created: true, ctx: argValue(L.args, 'arg-ctx'), par: argValue(L.args, 'arg-np'), command: previewCommand(L) };
      if (scene === 'running') {
        const rows = state.settings.autostartList;
        if (!rows.some(item => item.id === L.name)) rows.push({ id: L.name, name: L.name, enabled: L.autostart, status: '运行中' });
      }
      createdInstances.set(instance.catalogId, instance);
      const callId = shownId();
      FlowEntry.ensure(L.name, { direct: `${L.host}:${L.port}`, key: L.apiKeyFile, alias: callId });
      if (callId && !FlowEntry.ownerOf(callId)) FlowEntry.E.ids.push({ id: callId, inst: L.name });
      navigateTo('detail', { instance, scene, force: true });
      if (scene === 'running') showFlashNotice(`演示中已${isTracking ? '保存配置并重新启动' : '创建并启动'}生产实例 ${L.name}。`);
      state.launch = structuredClone(example.launch);
    }

    /* ---------- 页首的紧急状态，第一帧就能读 ---------- */
    const urgentSlot = h('div', { class: 'route-urgent-slot' });
    const logBox = h('pre', { class: 'well err', style: 'margin-top:4px' }, 'ggml_backend_cuda_buffer_type_alloc_buffer: allocating 2150.40 MiB on device 0: cudaMalloc failed: out of memory\nllama_kv_cache_unified: failed to allocate buffer for kv cache');
    const logDisc = createDisclosure(logBox);
    const logBtn = h('button', { type: 'button', class: 'btn ghost sm', 'aria-expanded': 'false', onclick: () => {
      logBtn.setAttribute('aria-expanded', String(!logDisc.isOpen())); logDisc.setOpen(!logDisc.isOpen(), logBtn);
    } }, ico('chevRight', 13, 'fold-chev'), '看日志');
    function setOomArgs(on) {
      L.oomApplied = on;
      for (const a of L.args) {
        if (a.id === 'arg-ctx') a.value = on ? '16384' : '32768';
        if (a.id === 'arg-np') a.value = on ? '2' : '4';
      }
      state.dirty = on;
      if (on) argsFold.setOpen(true);
      syncArgsList(on ? ['--ctx-size', '--parallel'] : []);
      syncAll(true);
      syncUrgentSlot();
      if (on) argsFold.el.scrollIntoView({ block: 'nearest', behavior: Kit.still() ? 'instant' : 'smooth' });
    }
    function syncUrgentSlot() {
      urgentSlot.replaceChildren();
      const banner = (tone, title, body, ...actions) => urgentSlot.append(h('div', { class: `banner ${tone}` },
        h('div', { class: 'banner-title' }, title), h('div', { class: 'banner-body' }, body), actions.length ? h('div', { class: 'row' }, actions) : null));
      if (copiedFrom && !isTracking) {
        banner('accent', `已带入 ${copiedFrom} 的框架、模型权重和启动参数`, '名称和端口是建议值。API 密钥文件没有带过来，对外监听前请重新填写。');
      } else if (isPendingVerify) {
        banner('warn', '不确定刚才有没有创建成功',
          L.verifyChecked ? '找到 1 个同名生产实例 qwen3-30b-coder，直连地址 127.0.0.1:18006，核对编号 K7D4M2 也对得上。确认后会按服务端的实际配置打开。'
            : '提交时网络断了，服务端可能已经创建了这个生产实例。先核对结果，避免重复创建。',
          L.verifyChecked ? h('button', { type: 'button', class: 'btn primary', onclick: () => viewSubmitted() }, '确认追踪并查看详情')
            : h('button', { 'data-verb': 'refresh', type: 'button', class: 'btn primary', onclick: () => { L.verifyChecked = true; syncUrgentSlot(); } }, '核对当前结果'),
          h('button', { 'data-verb': 'cancel', type: 'button', class: 'btn', onclick: () => applyScene('launch', 'default') }, '返回草稿稍后处理'));
      } else if (sc === 'needs_review') {
        banner('warn', 'qwen3-30b-coder 待人工核对', '停止加载的系统作业没有返回结果，本机可能还有残留进程占着显存。先核对服务和进程归属，再决定要不要重试。',
          h('button', { 'data-verb': 'refresh', type: 'button', class: 'btn primary', onclick: () => viewSubmitted('needs_review') }, '核对当前状态'),
          h('button', { 'data-verb': 'add', type: 'button', class: 'btn', onclick: () => applyScene('launch', 'default', { sample: true }) }, '新建另一个生产实例'));
      } else if (sc === 'oom') {
        banner('bad', 'qwen3-30b-coder 启动失败，显存不足',
          L.oomApplied ? '已把上下文从 32768 改成 16384，并发从 4 改成 2，还没有保存。核对后在提交区保存并重试。' : 'GPU 0 分配 KV 缓存时还差约 2.1 GiB。可以减小上下文和并发，或者换一个档位。',
          L.oomApplied ? h('button', { 'data-verb': 'cancel', type: 'button', class: 'btn', onclick: () => setOomArgs(false) }, '撤销修改')
            : h('button', { type: 'button', class: 'btn', onclick: () => setOomArgs(true) }, '应用建议参数'),
          logBtn,
          h('a', { class: 'accent-link', href: '#/instances/chatbot', onclick: e => { e.preventDefault(); navigateTo('detail'); } }, '打开生产实例详情'));
        urgentSlot.append(logDisc.shell);
      }
    }

    /* ---------- 模型权重 ---------- */
    const MANUAL = '__manual';
    const modelOption = m => h('option', { value: m.path }, `${modelName(m)} · ${m.size}`);
    const modelSel = h('select', { id: 'l-model-pick', class: 'select', onchange: e => pickModel(e.target.value) },
      ['GGUF', 'Hugging Face'].map(fmt => h('optgroup', { label: fmt }, MODELS.filter(m => m.fmt === fmt).map(modelOption))),
      h('option', { value: MANUAL }, '手动填写路径'));
    const strataGroup = h('optgroup', { label: 'Strata，已准备好' });
    modelSel.insertBefore(strataGroup, modelSel.lastElementChild);
    function syncPrepared() { strataGroup.replaceChildren(...MODELS.filter(m => m.fmt === 'Strata').map(modelOption)); }
    syncPrepared();
    const modelInput = h('input', { id: 'l-model', required: true, class: 'input mono', type: 'text', value: L.modelPath, placeholder: '/srv/models/…', 'aria-label': '模型权重路径',
      oninput: e => { L.modelPath = e.target.value; syncAll(true); touch(); },
      onchange: () => settleModel(),
    });
    const modelDisc = createDisclosure(h('div', { style: 'padding-top:8px' }, modelInput));
    const modelMeta = h('p', { class: 'model-meta' });
    let manualModel = false, fitPath = L.modelPath;
    function pickModel(value) {
      manualModel = value === MANUAL;
      if (manualModel) { modelDisc.setOpen(true); modelInput.focus({ preventScroll: true }); modelInput.select(); return; }
      L.modelPath = value;
      touch();
      settleModel();
    }
    // 换成另一种格式的权重后，当前框架装不了，直接换到能装的框架并说明。
    function settleModel() {
      if (!L.modelPath.trim() || canLoad(L.framework, L.modelPath)) { syncAll(true); return; }
      const path = L.modelPath;
      L.modelPath = fitPath;
      swap(isGGUF(path) ? 'llama.cpp' : isPrepared(path) ? 'strata' : 'vllm', path, fw => `这份权重 ${findVersion({ version: fw }).fw} 装得了，已经换过去。`);
    }

    /* ---------- 推理框架 ---------- */
    const fwBtns = new Map();
    const FRAMEWORKS = ['llama.cpp', 'SGLang', 'KTransformers', 'vLLM', 'Strata'];
    const verSelect = h('select', { id: 'l-ver', class: 'select', 'aria-label': '框架版本', onchange: e => { L.version = e.target.value; syncAll(false); touch(); } });
    const verDisc = createDisclosure(h('div', { class: 'inline-field' }, h('label', { for: 'l-ver' }, '框架版本'), verSelect));
    const fwGrid = h('div', { class: 'fw-grid', role: 'group', 'aria-label': '选择推理框架' }, FRAMEWORKS.map(name => {
      const id = name.toLowerCase(), meta = h('span', { class: 'fw-card-meta' });
      const btn = h('button', { type: 'button', class: 'fw-card', onclick: () => pickFramework(id) }, h('span', { class: 'fw-card-name' }, name), meta);
      fwBtns.set(id, { btn, meta });
      return btn;
    }));
    function pickFramework(id) {
      if (id === L.framework) return;
      if (canLoad(id, L.modelPath)) return swap(id, L.modelPath);
      const next = MODELS.find(m => m.path === defaultModel(id));
      swap(id, next.path, () => id === 'strata' ? `Strata 只能用准备过的模型，已换成 ${modelName(next)}。` : `${versions.find(v => v.fw.toLowerCase() === id).fw} 装不了刚才那份权重，已换成 ${modelName(next)}。`);
    }

    /* ---------- 准备 Strata 模型：面板在模型下拉下面展开，进度也留在这里 ---------- */
    const prepareBtn = h('button', { type: 'button', class: 'btn ghost sm', 'aria-expanded': 'false', onclick: () => prepare.setOpen(!prepare.isOpen(), prepareBtn) }, '准备新模型');
    const prepare = FlowStrata.create({ createDisclosure, family: sc === 'strata_offline' ? 'dsv41' : null, dirs: state.settings.modelDirs, onToggle: syncPrepareOpen, onStart: ({ fam, spec, size, task }) => {
      if (!prepTasks.install({ ...task, entry: FlowStrata.prepared(fam.id, spec, size) }, .65)) return;
      prepare.setOpen(false, prepareBtn);
      showFlashNotice(`已开始准备 ${fam.title} ${spec}，可以离开这一页。`);
    } });
    const prepTasks = FlowTasks.create({ createFold, notify: showFlashNotice, label: '准备模型的任务', past: '以前准备的模型', onDone: task => {
      if (!MODELS.some(m => m.path === task.entry.path)) MODELS.push(task.entry);
      syncPrepared();
      if (L.framework !== 'strata' || !el.isConnected) { modelSel.value = manualModel ? MANUAL : L.modelPath; return; }
      L.modelPath = task.entry.path;
      manualModel = false;
      state.dirty = true;
      syncAll(true);
      Kit.animate(modelSel, [{ backgroundColor: 'var(--selected-bg)' }, { backgroundColor: 'var(--surface)' }], { duration: 900, easing: FLOW_CSS });
    } });
    const prepDisc = createDisclosure(h('div', { class: 'prepare-tasks' }, prepTasks.el), true);
    if (sc === 'strata_jobs') {
      const at = new Date(Date.now() - 7200e3), model = (name, ver, more) => ({ fw: 'strata', name, ver, kind: 'model', source: 'Hugging Face', steps: [[600, { stage: 'bytes', got: 21811, total: 21811 }], [900, { stage: 'config' }], [1100, { stage: 'completed' }]], entry: MODELS.find(m => m.fmt === 'Strata'), ...more });
      prepTasks.load([
        model('Swift 1.5', 'IQ3_XXS', { stage: 'completed', earlier: true }),
        model('Hy4-Flash', 'SQ-64', { stage: 'failed', at, error: '磁盘空间不够：/srv/models/gguf 还剩 96 GiB，这个模型要 122 GiB。换一个存放位置，或者先腾出空间再继续。' }),
        model('Qwen4-35B-A3B', 'Balanced', { stage: 'interrupted', got: 18330, total: 45670, what: '正在下载权重' }),
        model('Muse-Glimmer 1.5 30B', 'Q8_0', { stage: 'queued' }),
        model('Qwen3.6-35B-A3B', 'Q8_0', { stage: 'bytes', got: 9216, total: 36045, what: '正在下载权重' }),
      ]);
    }
    function syncPrepareOpen(open) {
      prepareBtn.setAttribute('aria-expanded', String(open));
      text(prepareBtn, open ? '收起' : '准备新模型');
      // 面板里有自己的主按钮，这时提交区的退成描边。
      if (el) { railPrimary.classList.toggle('primary', !open); mobPrimary.classList.toggle('primary', !open); }
    }
    // 换框架会同时换参数名。手改过参数先确认；换完给一次撤销。
    function swap(id, path, why) {
      const before = structuredClone({ ...L, tierConfirmPending: null }), wasDirty = state.dirty;
      const commit = () => {
        const tier = TIERS.find(t => t.id === L.adoptedTier) || TIERS[1];
        L.framework = id; L.modelPath = path;
        L.version = versions.find(v => v.fw.toLowerCase() === id).id;
        manualModel = !MODELS.some(m => m.path === path);
        adopt(tier, false);
        if (why) showFlashNotice(why(L.version), 'good', { undo: () => {
          Object.assign(L, before); state.dirty = wasDirty;
          manualModel = !MODELS.some(m => m.path === L.modelPath);
          syncArgsList(); syncAll(true);
        } });
      };
      if (!L.manualEdited) { commit(); return; }
      syncAll(false);
      openModal({
        title: '替换手改过的启动参数？', confirmLabel: '换框架并替换参数', onConfirm: commit,
        body: h('p', { style: 'margin:0' }, '不同框架的参数名不一样。换过去后会按当前档位重新填写参数，名称和直连地址不变。'),
      });
    }

    /* ---------- 三档推荐，一行一档，点整行采用 ---------- */
    const tierEls = new Map();
    const cell = (label, value, cls = '') => h('span', { class: `tier-cell ${cls}`, 'data-label': label }, value);
    const tierList = h('div', { class: 'tier-list', role: 'group', 'aria-label': '选择档位' },
      h('div', { class: 'tier-cols', 'aria-hidden': 'true' }, ['档位', '上下文', '并发', '预计显存', '预计内存', ''].map(t => h('span', null, t))),
      TIERS.map(tier => {
        const vram = h('b'), ram = h('span'), fit = h('span', { class: 'badge' }), sub = h('small');
        const row = h('button', { type: 'button', class: 'tier-row', 'data-tier-id': tier.id, onclick: () => pickTier(tier) },
          h('span', { class: 'tier-name' }, FlowStrands.glyph(tier.np), h('span', null, h('strong', null, tier.name), sub)),
          cell('上下文', `${tier.ctx / 1024}K`), cell('并发', tier.np), cell('显存', vram, 'num'), cell('内存', ram, 'num'), h('span', { class: 'tier-fit' }, fit));
        tierEls.set(tier.id, { row, vram, ram, fit, sub });
        return row;
      }));
    const tierMark = Kit.glider(tierList, { axis: 'y', duration: FlowChanges.TURN_MS });
    const tierConfirmSlot = h('div', { style: 'padding-top:12px' });
    const tierDisc = createDisclosure(tierConfirmSlot);
    function pickTier(tier) {
      if (tier.id === L.adoptedTier && !L.manualEdited) return;
      if (L.manualEdited) { L.tierConfirmPending = tier.id; syncTiers(); return; }
      adopt(tier);
    }
    function adopt(tier, mark = true) {
      const old = new Map(L.args.map(a => [a.flag, a.value]));
      Object.assign(L, { adoptedTier: tier.id, manualEdited: false, tierConfirmPending: null, args: tierArgs(tier, L.framework) });
      state.dirty = true;
      FlowChanges.resize(argsBox, () => syncArgsList(L.args.filter(a => old.get(a.flag) !== a.value).map(a => a.flag)));
      syncAll(true);
      if (mark) link.pulse();
    }
    function syncTiers() {
      for (const tier of TIERS) {
        const ref = tierEls.get(tier.id), adopted = L.adoptedTier === tier.id, est = computeLaunchEstimate(tierArgs(tier, L.framework), tier);
        text(ref.vram, `${est.vram} GiB`); text(ref.ram, `${est.ram} GiB`);
        ref.fit.className = `badge ${est.fit}`; text(ref.fit, est.fitLabel);
        text(ref.sub, adopted && L.manualEdited ? '在这一档上手改过参数' : tier.basis);
        set(ref.row, { 'aria-pressed': String(adopted), 'aria-label': `${tier.name}，上下文 ${tier.ctx / 1024}K，并发 ${tier.np}，预计显存 ${est.vram} GiB，预计内存 ${est.ram} GiB，${est.fitLabel}` });
      }
      const pending = TIERS.find(t => t.id === L.tierConfirmPending);
      if (pending) {
        tierConfirmSlot.replaceChildren(h('div', { class: 'banner warn' }, h('div', { class: 'banner-head' },
          h('span', { class: 'banner-body' }, `采用「${pending.name}」会覆盖手改过的启动参数，直连地址和密钥文件不变。`),
          h('div', { class: 'inline-confirm' }, h('span', { class: 'inline-confirm-btns' },
            h('button', { 'data-verb': 'cancel', type: 'button', class: 'pill-btn cancel', onclick: () => { L.tierConfirmPending = null; syncTiers(); } }, '取消'),
            h('button', { type: 'button', class: 'pill-btn solid', onclick: () => adopt(pending) }, '覆盖并采用'))))));
        tierDisc.setOpen(true);
        tierConfirmSlot.querySelector('.cancel').focus({ preventScroll: true });
      } else if (tierDisc.isOpen()) {
        const row = tierConfirmSlot.contains(document.activeElement) ? tierEls.get(L.adoptedTier)?.row : null;
        tierDisc.setOpen(false, row);
        tierConfirmSlot.querySelectorAll('button').forEach(b => { b.disabled = true; });
      }
    }

    /* ---------- 启动参数：原位编辑，增删有高度过渡，变动行亮一次 ---------- */
    const argsBox = h('div', { class: 'arg-list' });
    const argRowMap = new Map();
    let argIdSeq = Math.max(10, ...L.args.map(a => Number(a.id.slice(4)) || 0));
    let argMarks = [];
    function clearMarks() { for (const mark of argMarks) mark.cancel(); argMarks = []; }
    function edited() {
      clearMarks();
      L.manualEdited = true;
      L.tierConfirmPending = null;
      syncAll(true);
      touch();
    }
    /* 能填多个值的参数：一个值一个框，命令行里是几个独立的值。 */
    function makeValuesRow(arg) {
      const box = entry.values({ list: arg.values, label: `${arg.flag} 的值`, remove: '删值', add: '添加值', min: 1,
        check: v => (/^\d+$/.test(v) ? '' : v ? '要填整数' : '不能留空'),
        onChange: list => { const cur = L.args.find(x => x.id === arg.id); if (cur) { cur.values = list; cur.value = list.join(' '); } edited(); } });
      for (const row of box.rows) row.input.addEventListener('blur', () => box.say(row, /^\d+$/.test(row.input.value.trim()) ? '' : row.input.value.trim() ? '要填整数' : '不能留空'));
      const rowEl = h('div', { class: 'arg-row is-multi', 'data-flag': arg.flag },
        h('div', { class: 'arg-name' }, h('code', { class: 'mono' }, arg.flag), h('span', { class: 'field-hint' }, arg.desc)), box.el,
        h('button', { 'data-verb': 'remove', type: 'button', class: 'btn ghost sm', onclick: () => removeArgRow(arg.id) }, '移除'));
      const wrap = h('div', { class: 'reveal-shell' }, rowEl);
      argRowMap.set(arg.id, { wrap, rowEl, input: box.rows[0].input, arg, box });
      return wrap;
    }
    function makeArgRow(arg) {
      if (arg.values) return makeValuesRow(arg);
      const input = h('input', { class: 'input mono', value: arg.value, 'aria-label': `${arg.flag} 的值`,
        oninput: e => { const cur = L.args.find(x => x.id === arg.id); if (cur) cur.value = e.target.value; edited(); } });
      const rowEl = h('div', { class: 'arg-row', 'data-flag': arg.flag },
        h('div', { class: 'arg-name' }, h('code', { class: 'mono' }, arg.flag), h('span', { class: 'field-hint' }, arg.desc)), input,
        h('button', { 'data-verb': 'remove', type: 'button', class: 'btn ghost sm', onclick: () => removeArgRow(arg.id) }, '移除'));
      const wrap = h('div', { class: 'reveal-shell' }, rowEl);
      argRowMap.set(arg.id, { wrap, rowEl, input, arg });
      return wrap;
    }
    function removeArgRow(id) {
      const ref = argRowMap.get(id);
      if (!ref) return;
      const index = L.args.findIndex(a => a.id === id), neighbour = L.args[index + 1] || L.args[index - 1];
      if (ref.wrap.contains(document.activeElement)) (argRowMap.get(neighbour?.id)?.input || addFlagInput).focus({ preventScroll: true });
      ref.adding?.cancel();
      L.args = L.args.filter(a => a.id !== id);
      argRowMap.delete(id);
      edited();
      ref.wrap.inert = true;
      ref.wrap.querySelectorAll('input,button').forEach(node => { node.disabled = true; });
      const from = ref.wrap.getBoundingClientRect().height;
      if (Kit.still() || from <= 0) { ref.wrap.remove(); return; }
      Kit.animate(ref.rowEl, [{ opacity: 1 }, { opacity: 0 }], { duration: 105, easing: EXIT_CSS, fill: 'forwards' });
      Kit.tween(FlowChanges.TURN_MS, p => { ref.wrap.style.height = `${(from * (1 - p)).toFixed(2)}px`; }, () => ref.wrap.remove(), { ease: Kit.ease.flow });
    }
    function syncArgsList(changed = []) {
      clearMarks();
      const want = new Set(L.args.map(a => a.id));
      for (const [id, ref] of [...argRowMap]) if (!want.has(id)) { ref.wrap.remove(); argRowMap.delete(id); }
      for (const arg of L.args) {
        let ref = argRowMap.get(arg.id);
        if (ref && ref.arg.flag !== arg.flag) { ref.wrap.remove(); argRowMap.delete(arg.id); ref = null; }
        if (!ref) argsBox.append(makeArgRow(arg));
        else { ref.arg = arg; argsBox.append(ref.wrap); if (!arg.values && ref.input.value !== arg.value) ref.input.value = arg.value; }
      }
      if (Kit.still()) return;
      L.args.filter(a => changed.includes(a.flag)).slice(0, 3).forEach((arg, i) => argMarks.push(Kit.motion.schedule(i * 24, () => {
        const row = argRowMap.get(arg.id)?.rowEl;
        if (row?.isConnected) argMarks.push(Kit.animate(row, [{ backgroundColor: 'var(--selected-bg)' }, { backgroundColor: 'transparent' }], { duration: 420, easing: FLOW_CSS }));
      })));
    }
    const pendingWarn = h('div', { class: 'warn-fg field-hint', role: 'status', hidden: true });
    const notAdded = '这个参数还没加入配置，点「添加」后才会生效。';
    const addFlagInput = h('input', { id: 'l-add-flag', class: 'input mono', value: L.pendingFlag, placeholder: '--batch-size', 'aria-label': '新参数名', oninput: e => {
      L.pendingFlag = e.target.value;
      state.dirty = true;
      addArgBtn.disabled = pendingWarn.hidden = !L.pendingFlag.trim();
      text(pendingWarn, notAdded);
    } });
    const addValInput = h('input', { id: 'l-add-val', class: 'input mono', value: L.pendingVal, placeholder: '值', 'aria-label': '新参数的值', oninput: e => { L.pendingVal = e.target.value; } });
    const addArgBtn = h('button', { 'data-verb': 'add', type: 'button', class: 'btn', disabled: !L.pendingFlag.trim(), onclick: () => {
      const flag = L.pendingFlag.trim(), name = flag.toLowerCase().replaceAll('_', '-');
      const refuse = msg => { text(pendingWarn, msg); pendingWarn.hidden = false; addFlagInput.focus(); };
      if (!flag) return;
      if (!/^--[a-z0-9][a-z0-9-]*$/.test(name) || /(?:key|secret|token|password)/.test(name) ||
        ['--host', '--port', '--model', '--model-path', '--config', '--mmproj', '--kt-weight-path'].includes(name)) {
        refuse('参数名要以 -- 开头。模型权重、直连地址和密钥请在各自的位置填写。'); return;
      }
      if (L.args.some(a => a.flag === flag)) { refuse('已经有这个参数，直接改上面那一行。'); return; }
      const arg = { id: `arg-${++argIdSeq}`, flag, value: L.pendingVal.trim(), desc: '自己添加的参数' };
      L.args.push(arg);
      L.pendingFlag = L.pendingVal = addFlagInput.value = addValInput.value = '';
      addArgBtn.disabled = pendingWarn.hidden = true;
      const wrap = makeArgRow(arg);
      argsBox.append(wrap);
      if (!Kit.still()) {
        const to = wrap.scrollHeight;
        wrap.style.height = '0px';
        argRowMap.get(arg.id).adding = Kit.tween(FlowChanges.TURN_MS, p => { wrap.style.height = `${to * p}px`; }, () => { wrap.style.height = ''; }, { ease: Kit.ease.flow });
      }
      edited();
      addFlagInput.focus({ preventScroll: true });
    } }, '添加');
    const argsFold = createFold({ title: '启动参数', content: h('div', { class: 'fold-body' }, argsBox,
      h('div', { class: 'arg-add' }, addFlagInput, addValInput, addArgBtn), pendingWarn) });

    /* ---------- 直连地址、配套权重、其他 ---------- */
    const field = (label, control, hint) => h('div', { class: 'field' }, h('label', { for: control.id || null }, label), control, hint ? h('span', { class: 'field-hint' }, hint) : null);
    const bind = (key, props) => h('input', { class: 'input', value: L[key], ...props, oninput: e => { L[key] = e.target.value; touch(); } });
    const ktKeyWarn = h('div', { class: 'banner warn span-full', hidden: true }, h('div', { class: 'banner-body' }, 'KTransformers 带密钥启动时会把日志级别调到 warning，避免密钥写进系统日志。'));
    const hostIn = bind('host', { id: 'l-host', required: true, class: 'input mono' }), portIn = bind('port', { id: 'l-port', required: true, type: 'number', min: 1, max: 65535, class: 'input mono' });
    const ownDisc = createDisclosure(h('div', { class: 'field-grid own-addr' }, field('监听地址', hostIn), field('端口', portIn)), !L.autoPort);
    const autoChk = h('input', { id: 'l-auto-port', type: 'checkbox', checked: L.autoPort, onchange: e => {
      L.autoPort = e.target.checked;
      if (L.autoPort) { L.host = hostIn.value = '127.0.0.1'; L.port = portIn.value = '18006'; }
      ownDisc.setOpen(!L.autoPort); touch();
    } });
    const accessFold = createFold({ title: '直连地址', content: h('div', { class: 'fold-body field-grid' },
      h('div', { class: 'span-full' }, h('label', { class: 'check-row' }, autoChk, '自动选一个端口，只在本机可用'), ownDisc.shell),
      h('div', { class: 'span-full' }, field('API 密钥文件', bind('apiKeyFile', { id: 'l-key', class: 'input mono', placeholder: '/etc/llm/实例名.key' }), '文件权限须为 0600。留空就不校验密钥，只适合本机自用。')),
      ktKeyWarn) });
    const mmprojSel = h('select', { id: 'l-mmproj', class: 'select', value: L.mmproj, onchange: e => { L.mmproj = e.target.value; touch(); } },
      h('option', { value: '' }, '不使用'), COMPANIONS.map(c => h('option', { value: c.path }, `${fileName(c.path)} · ${c.size}`)));
    const mmprojField = field('视觉投影文件 mmproj', mmprojSel, '多模态模型才需要。');
    const ktField = field('专家权重目录', bind('ktDir', { id: 'l-kt', class: 'input mono' }), '用 LLAMAFILE 时填含 GGUF 的目录，原生方法可以沿用主权重目录。');
    const companionBody = h('div', { class: 'fold-body' }, mmprojField, ktField);
    const companionFold = createFold({ title: '配套权重', content: companionBody });
    const companionDisc = createDisclosure(companionFold.el, true);
    const num = (key, label) => field(label, bind(key, { id: `l-${key}`, type: 'number', min: 1, max: 86400, required: true, class: 'input mono' }));
    const moreFold = createFold({ title: '其他', content: h('div', { class: 'fold-body field-grid c3' },
      h('div', { class: 'span-full' }, field('描述', bind('desc', { id: 'l-desc' }))),
      h('div', { class: 'span-full' }, field('工作目录', bind('workdir', { id: 'l-workdir', class: 'input mono' }))),
      num('health', '健康检查超时，秒'), num('stopWait', '停止等待，秒'), num('restartGap', '重启间隔，秒'),
      h('div', { class: 'span-full stack-xs' }, h('span', { class: 'field-label' }, '环境变量'),
        h('code', { class: 'mono' }, 'CUDA_VISIBLE_DEVICES=0'), h('span', { class: 'field-hint' }, '由推荐配置填写。密钥不能放在环境变量里。'))) });
    const folds = [argsFold, accessFold, companionFold, moreFold];
    if (sc === 'args_multi') argsFold.setOpen(true, true);

    function syncSummaries() {
      const val = id => argValue(L.args, id, '未设');
      const extra = L.args.filter(a => a.desc === '自己添加的参数').length;
      text(argsFold.sum, [`上下文 ${val('arg-ctx')}`, `并发 ${val('arg-np')}`, L.args.some(a => a.id === 'arg-ctk') && `KV ${val('arg-ctk')}`, extra && `另加 ${extra} 项`].filter(Boolean).join(' · '));
      const local = /^(127\.|localhost|::1)/.test(L.host), open = !L.apiKeyFile.trim() && !local;
      accessFold.sum.replaceChildren(L.autoPort ? '自动选一个端口，只在本机可用' : h('span', { class: 'mono' }, `${L.host || '未填地址'}:${L.port || '未填端口'}`), h('span', { class: open ? 'warn-fg' : '' }, L.apiKeyFile.trim() ? ' · 已设密钥文件' : open ? ' · 没有密钥，同网段都能访问' : ''));
      text(companionFold.sum, L.framework === 'ktransformers' ? L.ktDir || '沿用主权重目录' : L.mmproj ? fileName(L.mmproj) : '不使用');
      text(moreFold.sum, [L.desc, `健康检查 ${L.health || '—'} 秒`].filter(Boolean).join(' · '));
      ktKeyWarn.hidden = !(L.framework === 'ktransformers' && L.apiKeyFile.trim());
    }

    /* ---------- 提交区 ---------- */
    const fitBadge = h('span', { class: 'badge good' }), vramVal = h('span'), ramVal = h('span', { class: 'num' }), freeVal = h('span', { class: 'num' }), barFill = h('div', { class: 'bar-fill accent' });
    const figure = h('div', { class: 'rail-figure' },
      h('div', { class: 'row-between' }, h('span', { class: 'field-label' }, '预计显存'), fitBadge),
      h('div', { class: 'rail-val' }, vramVal, h('small', null, 'GiB')),
      h('div', { class: 'bar-track' }, barFill),
      h('div', { class: 'row-between rail-line' }, h('span', null, 'GPU 0 · RTX 4090'), freeVal),
      h('div', { class: 'row-between rail-line' }, h('span', null, '预计内存'), ramVal));
    const cardDisc = createDisclosure(h('div', { class: 'stack-xs rail-more' },
      h('span', null, '全部放在 GPU 0，其余显卡不占用。'),
      h('span', null, '停掉 coder-32b 可以腾出 14.8 GiB。', h('a', { class: 'accent-link', href: 'site.html#/instances/coder-32b', target: '_blank', rel: 'noopener' }, '打开它的详情', ico('ext', 12)))));
    const cardBtn = h('button', { type: 'button', class: 'btn ghost sm', 'aria-expanded': 'false', onclick: () => {
      cardBtn.setAttribute('aria-expanded', String(!cardDisc.isOpen())); cardDisc.setOpen(!cardDisc.isOpen(), cardBtn);
    } }, ico('chevRight', 13, 'fold-chev'), '每张卡的分配');
    const cmdPre = h('pre', { class: 'well', style: 'margin-top:8px' });
    const cmdDisc = createDisclosure(cmdPre, false);
    const cmdBtn = h('button', { 'aria-expanded': 'false', type: 'button', class: 'btn ghost sm', onclick: () => {
      L.showPreview = !L.showPreview;
      text(cmdPre, previewCommand(L));
      cmdBtn.setAttribute('aria-expanded', String(L.showPreview));
      cmdDisc.setOpen(L.showPreview, cmdBtn);
    } }, ico('chevRight', 13, 'fold-chev'), '预览启动命令');
    const blocked = isPendingVerify || sc === 'needs_review';
    const railPrimary = h('button', { type: 'button', class: 'btn primary lg', disabled: blocked, onclick: () => submit() });
    const mobBadge = h('span', { class: 'badge good' }), mobVram = h('strong', { class: 'num' }), mobFree = h('span', { class: 'soft', style: 'font-size:12px' });
    const recalcBtn = isResChanged ? h('button', { 'data-verb': 'refresh', type: 'button', class: 'btn', onclick: () => applyScene('launch', 'default') }, '重新计算推荐') : null;
    // 显存已经放不下时，先推荐重新计算，继续开启退为次选。
    let preferRecalc = false;
    const mobPrimary = h('button', { type: 'button', class: 'btn primary', disabled: blocked, onclick: () => preferRecalc ? recalcBtn.click() : submit() });

    function submit() {
      if (!el.isConnected || railPrimary.disabled) return;
      if (L.pendingFlag.trim() || L.pendingVal.trim()) {
        openModal({
          title: '有一个参数还没加入',
          body: h('div', { class: 'stack-sm' }, h('p', { style: 'margin:0' }, `${L.pendingFlag || '新参数'} 还没加入配置。先添加并核对，或者清空它再提交。`),
            h('div', null, h('button', { type: 'button', class: 'btn', onclick: () => {
              addFlagInput.value = addValInput.value = L.pendingFlag = L.pendingVal = '';
              pendingWarn.hidden = addArgBtn.disabled = true; closeModal();
            } }, '清空并返回'))),
          cancelLabel: '返回编辑', confirmLabel: '添加这个参数',
          onConfirm: () => { argsFold.setOpen(true, true); if (L.pendingFlag.trim()) addArgBtn.click(); else addFlagInput.focus(); },
        });
        return;
      }
      const bad = [...el.querySelectorAll('input,select')].find(node => !node.disabled && !node.checkValidity());
      if (bad) {
        // 收起区里的控件不会弹出校验提示，先展开再报。
        const fold = folds.find(f => f.el.contains(bad));
        if (fold && !fold.isOpen()) fold.setOpen(true, true);
        if (bad === modelInput) modelDisc.setOpen(true, null, true);
        bad.scrollIntoView({ block: 'center', behavior: 'instant' });
        bad.reportValidity();
        return;
      }
      if (!isTracking && state.settings.autostartList.some(item => item.id === L.name)) {
        showFlashNotice('已经有同名的生产实例，请换一个名称。', 'bad');
        nameInput.focus(); return;
      }
      railPrimary.disabled = mobPrimary.disabled = true;
      viewSubmitted();
    }

    let lastFit = null;
    function swapNumber(node, value, soft) {
      if (node.textContent === value) return;
      text(node, value);
      node.classList.remove('num-swap');
      if (soft) { void node.offsetWidth; node.classList.add('num-swap'); }
    }
    function syncEstimate(fromUser) {
      const est = computeLaunchEstimate(), risk = lastFit !== null && lastFit !== est.fit, soft = fromUser && !risk && !Kit.still();
      if (risk) clearMarks();
      lastFit = est.fit;
      fitBadge.className = mobBadge.className = `badge ${est.fit}`;
      text(fitBadge, est.fitLabel); text(mobBadge, est.fitLabel);
      swapNumber(vramVal, est.vram, soft); swapNumber(ramVal, `${est.ram} GiB`, soft);
      const free = est.freeGpu0 < 0 ? `还差 ${Math.abs(est.freeGpu0).toFixed(2)} GiB` : `剩 ${est.freeGpu0.toFixed(2)} / ${est.totalGpu0.toFixed(1)} GiB`;
      freeVal.className = `num ${est.freeGpu0 < 0 ? 'bad-fg' : ''}`;
      text(freeVal, free); text(mobVram, `${est.vram} GiB`); text(mobFree, `GPU 0 ${free}`);
      barFill.className = `bar-fill ${est.fit === 'good' ? 'accent' : est.fit}`;
      barFill.style.transition = risk ? 'none' : '';
      barFill.style.width = `${est.pct}%`;
      const label = isResChanged ? '按现在的显存继续开启' : isTracking ? (L.oomApplied || state.dirty ? '保存修改并重试' : '重新启动') : '开启生产';
      text(railPrimary, label);
      if (recalcBtn && preferRecalc !== (est.fit === 'bad')) {
        preferRecalc = !preferRecalc;
        for (const cls of ['primary', 'lg']) { recalcBtn.classList.toggle(cls, preferRecalc); railPrimary.classList.toggle(cls, !preferRecalc); }
        if (preferRecalc) railPrimary.before(recalcBtn); else railPrimary.after(recalcBtn);
      }
      text(mobPrimary, preferRecalc ? '重新计算推荐' : isResChanged ? '继续开启' : label);
    }

    const nameInput = h('input', { id: 'l-name', required: true, pattern: '[a-z0-9][a-z0-9\\-]*', title: '只用小写字母、数字和连字符', class: 'input mono', type: 'text', value: L.name, placeholder: '小写字母、数字和连字符', readonly: isTracking, oninput: e => { L.name = e.target.value; touch(); syncId(); } });
    /* 模型标识：默认跟着服务名变，改过就不再跟。被占时只能先留空，启动成功后再换。 */
    const shownId = () => L.modelId ?? L.name;
    const idInput = h('input', { id: 'l-model-id', class: 'input mono', type: 'text', value: shownId(), placeholder: '留空只能用直连地址', autocomplete: 'off', spellcheck: 'false', readonly: isTracking, oninput: e => { L.modelId = e.target.value.trim(); touch(); syncId(true); } });
    const idHint = h('span', { class: 'field-hint' }), idClear = h('button', { type: 'button', class: 'btn ghost sm', hidden: true, onclick: () => { L.wanted = shownId(); L.modelId = idInput.value = ''; syncId(true); idInput.focus({ preventScroll: true }); } }, '留空');
    function syncId(own = false) {
      const id = shownId(), taken = id && FlowEntry.ownerOf(id), bad = id && FlowEntry.problem(id, '');
      if (!own && L.modelId === null) idInput.value = id;
      idInput.setCustomValidity(bad ? '这个标识不能用，先换一个或者留空' : '');
      idHint.className = `field-hint ${bad ? 'warn-fg' : ''}`;
      text(idHint, taken ? `现在归 ${taken.inst}，先留空，启动成功后可以换过来。` : bad || (id ? '从统一端口调用时，填在 model 里。清空就不挂上去。' : '只能用直连地址调用，之后随时能加。'));
      idClear.hidden = !taken;
    }
    const idField = h('div', { class: 'field' }, h('label', { for: 'l-model-id' }, '模型标识，选填'), idInput, idHint, h('div', null, idClear));
    if (sc === 'entry_taken' && L.modelId === null) L.modelId = idInput.value = 'chat';
    syncId();
    const railEl = h('aside', { id: 'launch-rail', class: 'estimate-rail is-sticky', 'aria-label': '核对并提交' },
      field(isTracking ? '正在修改的生产实例' : '生产实例名称', nameInput),
      isTracking ? null : idField,
      figure,
      h('div', null, cardBtn, cardDisc.shell),
      isResChanged ? h('div', { class: 'banner warn' }, h('div', { class: 'banner-title' }, '空闲显存少了 4.20 GiB'),
        h('div', { class: 'banner-body' }, 'GPU 0 只剩 19.80 GiB。建议重新计算推荐，或者确认后继续。')) : null,
      h('label', { class: 'check-row' }, h('input', { type: 'checkbox', checked: L.autostart, onchange: e => { L.autostart = e.target.checked; state.dirty = true; } }), '开机自动启动'),
      h('div', { class: 'stack-sm' }, railPrimary,
        recalcBtn),
      h('div', null, cmdBtn, cmdDisc.shell));
    const mobileBar = h('div', { id: 'launch-mobile-bar', class: 'mobile-sticky-bar' },
      h('div', { class: 'stack-xs' }, h('div', { class: 'row', style: 'gap:6px' }, mobBadge, mobVram), mobFree), mobPrimary);

    /* ---------- 连线：从采用的档位接到提交区，根数等于并发数 ---------- */
    const link = FlowStrands.link();
    const linkBox = h('div', { class: 'link-box' }, link.el);
    function syncLink(animated = false) {
      const box = linkBox.getBoundingClientRect();
      if (!box.width) return;
      const est = computeLaunchEstimate();
      const row = tierEls.get(L.adoptedTier)?.row || argsFold.btn;
      const from = row.getBoundingClientRect(), to = figure.getBoundingClientRect();
      // 入场时行和提交区还在移动，按它们落位后的位置接线。
      const shift = node => new DOMMatrixReadOnly(getComputedStyle(node).transform).m42;
      const n = Math.min(12, Math.max(1, est.np));
      link.set({ y0: from.top - shift(row) + from.height / 2 - box.top, s0: Math.min(30, n * 4.5), y1: to.top - shift(railEl) + to.height / 2 - box.top, s1: Math.min(to.height - 20, n * 13), n, fit: est.fit }, animated);
    }

    function syncAll(fromUser) {
      for (const [id, { btn, meta }] of fwBtns) {
        const own = versions.filter(v => v.fw.toLowerCase() === id), fits = canLoad(id, L.modelPath);
        set(btn, { 'aria-pressed': String(L.framework === id) });
        btn.classList.toggle('is-off', !fits);
        text(meta, fits ? (own.length > 1 ? `${own.length} 个版本` : own[0].ver) : id === 'llama.cpp' ? '要用 GGUF 权重' : id === 'strata' ? '要先准备模型' : '要用 Hugging Face 权重');
      }
      const own = versions.filter(v => v.fw.toLowerCase() === L.framework);
      if (!own.some(v => v.id === L.version)) L.version = own[0].id;
      if (verSelect.dataset.fw !== L.framework) {
        verSelect.dataset.fw = L.framework;
        verSelect.replaceChildren(...own.map(v => h('option', { value: v.id }, `${v.fw} ${v.ver} · ${v.comp}`)));
      }
      verSelect.value = L.version;
      verDisc.setOpen(own.length > 1, null, !el.isConnected);
      const known = MODELS.find(m => m.path === L.modelPath);
      if (canLoad(L.framework, L.modelPath)) fitPath = L.modelPath;
      if (!known) manualModel = true;
      modelSel.value = manualModel ? MANUAL : L.modelPath;
      if (modelInput.value !== L.modelPath) modelInput.value = L.modelPath;
      modelDisc.setOpen(manualModel, null, !el.isConnected);
      const strata = L.framework === 'strata';
      text(modelMeta, known ? known.meta.join(' · ') : L.modelPath ? `按 ${isGGUF(L.modelPath) ? 'GGUF 单文件' : isPrepared(L.modelPath) ? '准备好的 Strata 模型' : 'Hugging Face 目录'}处理，提交时核对文件` : '填写本机绝对路径');
      prepareBtn.hidden = !strata;
      if (!strata && prepare.isOpen()) prepare.setOpen(false, modelSel);
      prepDisc.setOpen(strata, null, !el.isConnected);
      const gguf = L.framework === 'llama.cpp', kt = L.framework === 'ktransformers';
      companionDisc.setOpen(gguf || kt, companionFold.btn, !el.isConnected);
      // 收起途中不换里面的字段，免得内容先空掉。
      if ((gguf || kt) && (mmprojField.hidden === gguf || ktField.hidden === kt)) FlowChanges.resize(companionBody, () => { mmprojField.hidden = !gguf; ktField.hidden = !kt; });
      syncTiers();
      tierMark.moveTo(tierEls.get(L.adoptedTier)?.row, !fromUser || !el.isConnected);
      syncSummaries();
      syncEstimate(fromUser);
      if (L.showPreview) text(cmdPre, previewCommand(L));
      syncLink(fromUser);
    }

    const block = (title, extra, ...kids) => h('section', { class: 'pick', 'aria-label': title }, h('div', { class: 'pick-head' }, h('h2', null, title), extra), kids);
    const el = h('div', { class: 'launch' },
      h('div', { class: 'page-head' }, h('h1', null, '开启生产'),
        isTracking ? h('div', { class: 'page-actions' }, h('button', { 'data-verb': 'add', type: 'button', class: 'btn', onclick: () => openModal({
          title: '用这份草稿另建一个？',
          body: h('p', { style: 'margin:0' }, `${L.name} 会保留在列表里。新草稿沿用框架、模型权重和常规参数，名称、端口和密钥文件要重新填写。`),
          confirmLabel: '另建一个',
          onConfirm: () => {
            L.name = L.port = L.apiKeyFile = L.pendingFlag = L.pendingVal = '';
            L.args = L.args.filter(a => ARG_TEXT[a.id]);
            applyScene('launch', 'default');
            showFlashNotice('已新建草稿，名称、端口和密钥文件要重新填写。');
          },
        }) }, '新建另一个生产实例')) : null),
      urgentSlot,
      h('div', { class: 'launch-grid' },
        h('div', { class: 'launch-main' },
          block('模型权重', h('button', { 'data-verb': 'refresh', type: 'button', class: 'btn ghost sm', onclick: () => showFlashNotice(`已重新扫描模型目录，共 ${MODELS.length} 份主权重。`) }, '重新扫描'),
            h('label', { class: 'sr', for: 'l-model-pick' }, '选择模型权重'), modelSel, modelDisc.shell, h('div', { class: 'row-between model-foot' }, modelMeta, prepareBtn), prepare.shell, prepDisc.shell),
          block('推理框架', h('a', { class: 'btn ghost sm', href: '#/frameworks', onclick: e => { e.preventDefault(); navigateTo('frameworks'); } }, '管理框架版本'), fwGrid, verDisc.shell),
          block('推荐配置', h('button', { 'data-verb': 'refresh', type: 'button', class: 'btn ghost sm', onclick: () => { syncAll(true); link.pulse(); showFlashNotice('已按现在的空闲显存重新计算三档。'); } }, '重新计算'), tierList, tierDisc.shell),
          h('div', { class: 'fold-list' }, folds.map(f => f === companionFold ? companionDisc.shell : f.el))),
        linkBox, railEl),
      mobileBar);

    syncUrgentSlot();
    syncArgsList();
    syncAll(false);
    if (copiedFrom) accessFold.setOpen(true, true);
    if (wantPrepare) prepare.setOpen(true, null, true);

    /* 提交区粘住顶部，太高时改为随页面滚动；窄屏换成吸底条。 */
    let sticky = true;
    const measure = () => {
      const maxH = (window.visualViewport?.height || innerHeight) - (shell.topbar?.offsetHeight || 64) - 36, tall = railEl.offsetHeight;
      if (sticky && tall > maxH) sticky = false;
      else if (!sticky && tall <= maxH - 20) sticky = true;
      railEl.classList.toggle('is-sticky', sticky && innerWidth >= 1180);
      const narrow = innerWidth < 1180, vv = window.visualViewport, typing = vv ? innerHeight - vv.height > 150 : false;
      mobileBar.classList.toggle('is-active', narrow);
      mobileBar.classList.toggle('is-keyboard-open', typing);
      document.documentElement.style.setProperty('--sticky-bar-h', `${narrow && !typing ? mobileBar.offsetHeight : 0}px`);
      syncLink();
    };
    let frame = 0;
    const onScroll = () => { frame ||= requestAnimationFrame(() => { frame = 0; syncLink(); }); };
    const ro = new ResizeObserver(measure);
    for (const node of [railEl, mobileBar, el.querySelector('.launch-main'), urgentSlot]) ro.observe(node);
    addEventListener('resize', measure);
    addEventListener('scroll', onScroll, { passive: true });
    window.visualViewport?.addEventListener('resize', measure);
    queueMicrotask(() => {
      measure();
      // 从别的页面带过来的模型权重亮一次，提醒已经选好。
      if (transferred) Kit.animate(modelSel, [{ backgroundColor: 'var(--selected-bg)' }, { backgroundColor: 'var(--surface)' }], { duration: 900, easing: FLOW_CSS });
    });

    return {
      el,
      cleanup() {
        clearMarks();
        tierMark.destroy();
        prepare.destroy();
        prepTasks.destroy();
        link.destroy();
        ro.disconnect();
        cancelAnimationFrame(frame);
        removeEventListener('resize', measure);
        removeEventListener('scroll', onScroll);
        window.visualViewport?.removeEventListener('resize', measure);
        document.documentElement.style.setProperty('--sticky-bar-h', '0px');
      },
    };
  }

  /* ========================================================================
   * 视图 2：生产实例详情
   * 页头是状态和操作，流线是最近 15 分钟的生成吞吐，改了参数才升起保存条。
   * ======================================================================== */
  function renderRollbackCompare(current, target) {
    const rows = [['上下文', current.ctx, target.ctx], ['并发', current.par, target.par]].filter(([, a, b]) => a !== b);
    return h('div', { class: 'change-list' },
      rows.map(([k, a, b]) => h('div', null, h('span', null, k), h('span', { class: 'mono' }, a), h('span', { 'aria-label': '改为' }, '→'), h('strong', { class: 'mono' }, b))),
      h('p', { class: 'field-hint' }, '直连地址、密钥文件和开机自启不变。'));
  }

  /* 显示名称只影响界面，服务名不变。没有设置时显示服务名。 */
  const displayNames = {};
  const shownName = id => displayNames[id] || id;
  const NAME_MAX = 40;
  function nameProblem(id, value) {
    if ([...value].length > NAME_MAX) return `最长 ${NAME_MAX} 个字，现在有 ${[...value].length} 个。`;
    const shown = value || id;
    return state.settings.autostartList.some(row => row.id !== id && shownName(row.id) === shown) ? `已经有生产实例显示为「${shown}」，换一个名称。` : '';
  }

  function mountDetailView() {
    const D = state.detail;
    const sc = state.scene;
    const isNeedsReview = sc === 'needs_review';
    let isCrash = sc === 'crash_oom' || sc === 'resave_failed' || sc === 'entry_port';
    // 框架版本变了，要把配置原样再存一次才能启动。
    let needResave = sc.startsWith('resave');
    const item = state.instance || { name: 'chatbot', fw: 'llama.cpp', ver: 'b13302', port: '8200', boot: true, ctx: sc === 'crash_oom' ? 65536 : 32768, par: 4,
      model: '/srv/models/gguf/demo_chatbot-9b-v3.2-cot-rl2-Q4_K_M.gguf', companion: '/srv/models/gguf/mmproj-chatbot-f16.gguf', key: '/etc/chatbot/api.key' };
    const { name, fw, ver, port, model } = item;
    const adoptedFrom = state.instance ? null : 'llama-chatbot.service';
    const address = `${item.host || '100.64.0.10'}:${port}`;
    const args = argNames(fw.toLowerCase());
    // 接过地址以后直连地址会变，跟着当前数据走。
    const nowAddr = () => FlowEntry.E.insts[name]?.direct || address;
    const addrText = h('span'), addrNote = h('span');
    const addrBtn = h('button', { type: 'button', class: 'copy-line mono', 'data-verb': 'copy', onclick: () => {
      const value = nowAddr(), copied = navigator.clipboard?.writeText(value);
      if (copied) copied.then(() => showFlashNotice(`已复制 ${value}`)).catch(() => showFlashNotice('浏览器不允许复制，请手动选中地址。', 'warn'));
    } }, addrText, ico('copy', 13));
    function syncAddr() {
      text(addrText, nowAddr()); text(addrNote, /^127\./.test(nowAddr()) ? '只在本机可用' : '');
      addrBtn.setAttribute('aria-label', `复制直连地址 ${nowAddr()}`);
    }
    const orderRows = state.settings.autostartList;
    if (!orderRows.some(row => row.id === name)) orderRows.push({ id: name, name, enabled: !!item.boot, status: '运行中' });
    const rank = orderRows.filter(row => row.enabled).findIndex(row => row.id === name) + 1;
    const stopped = () => ['stopped', 'resave', 'resave_error'].includes(state.scene);
    const revisions = item.revisions || [{ num: item.created ? 1 : 18, ctx: String(item.ctx || 32768), par: String(item.par || 4), ts: item.created ? '刚刚' : '2026-12-21 14:12', note: item.created ? '开启生产' : '当前启动配置' }];
    if (!item.created) revisions.push(
      { num: 17, ctx: '16384', par: '2', ts: '2026-12-20 21:05', note: '调整并发与缓存精度' },
      { num: 16, ctx: '8192', par: '1', ts: '2026-12-19 18:40', note: '初始配置' });
    let lastGood = item.lastGood || (isCrash || sc === 'saved_pending' ? 17 : revisions[0].num);
    Object.assign(D, { ctxVal: revisions[0].ctx, parallelVal: revisions[0].par, savedRevision: revisions[0].num, confirmAction: null, rollbackTarget: null, oomApplied: false, template: null, summary: '' });

    /* ---------- 状态与操作 ---------- */
    const dot = h('span', { class: 'status-dot' }), statusText = h('span');
    const statusMark = h('span', { class: 'status-mark', role: 'status' }, dot, statusText);
    function syncStatus(changed = false) {
      const [cls, label] = isNeedsReview ? ['warn', '待人工核对'] : isCrash ? ['bad', '启动失败'] : stopped() ? ['off', '已停止'] : ['good', '运行中'];
      dot.className = `status-dot ${cls}`;
      text(statusText, label);
      if (changed) pulseDot(dot);
    }
    const opSlot = h('div', { class: 'op-slot' });
    const main = (label, onclick, props = {}) => h('button', { type: 'button', class: 'btn primary', 'data-main': '1', onclick, ...props }, label);
    let lastTrigger = null;

    function changeStatus(scene) {
      state.scene = scene;
      D.confirmAction = null;
      isCrash = false;
      if (urgentSlot.firstElementChild) {
        FlowChanges.fade(urgentSlot.firstElementChild);
        FlowChanges.resize(urgentSlot, () => urgentSlot.replaceChildren());
      }
      if (!stopped()) lastGood = D.savedRevision;
      if (item.created) item.lastGood = lastGood;
      const row = orderRows.find(r => r.id === name);
      if (row) row.status = stopped() ? '已停止' : '运行中';
      pendingDisc.setOpen(false);
      syncStatus(true);
      flow?.setLive(!stopped());
      syncReadouts();
      syncHistory();
      syncAddress();
      syncDemoBarActive();
      syncOps(true);
      asking = false;
      syncSave(true); // 保存条上的“保存并重启”和“保存并启动”跟着状态换
    }
    function askFor(action) {
      lastTrigger = action;
      D.confirmAction = action;
      syncOps();
    }
    function syncOps(refocus = false) {
      const more = moreButton('更多操作', 'detail-more', () => [
        { label: '刷新状态', verb: 'refresh', run: () => showFlashNotice('已读取最新状态。') },
        stopped() || isCrash || isNeedsReview || FlowEntry.E.adopt || (FlowEntry.E.on && FlowEntry.E.listen === nowAddr()) || /^127\./.test(nowAddr()) ? null
          : { label: '让统一端口接过这个地址', hint: '调用方不用改地址，会重启一次', verb: 'link', run: () => entry.openAdopt(name, { draft: state.dirty }) },
        { label: '用这份配置再开一个', hint: '名称、端口和密钥文件重新填写', verb: 'add', run: () => navigateTo('launch', { copy: { ...item, ctx: revisions[0].ctx, par: revisions[0].par } }) },
        { label: '删除生产实例', danger: true, run: askDelete },
      ], true);
      let next, focus;
      if (D.confirmAction) {
        const stop = D.confirmAction === 'stop';
        focus = h('button', { 'data-verb': 'cancel', type: 'button', class: 'pill-btn cancel', onclick: () => { D.confirmAction = null; syncOps(true); } }, '取消');
        next = h('div', { class: 'inline-confirm' }, h('span', { class: 'soft', style: 'font-size:13px' }, stop ? '会中断正在进行的推理请求' : `会中断推理请求，然后按修订 #${D.savedRevision} 启动`),
          h('span', { class: 'inline-confirm-btns' }, focus, h('button', { type: 'button', class: 'pill-btn solid', 'data-verb': stop ? 'danger' : 'refresh', onclick: () => {
            changeStatus(stop ? 'stopped' : 'running');
            showFlashNotice(stop ? `已停止 ${shownName(name)}。` : `已重启 ${shownName(name)}，正在使用修订 #${D.savedRevision}。`);
          } }, stop ? '确认停止' : '确认重启')));
      } else if (isNeedsReview) {
        next = h('div', { class: 'row' }, main('核对当前状态', () => { mountRoute('detail', 'running'); showFlashNotice('没有发现残留进程，可以正常操作。'); }, { 'data-verb': 'refresh' }), more);
      } else if (stopped()) {
        const start = main('启动', () => { changeStatus('running'); showFlashNotice(`已启动 ${shownName(name)}，正在使用修订 #${D.savedRevision}。`); });
        blockUntilSaved(start);
        next = h('div', { class: 'row' }, start, more);
        focus = refocus ? start : null;
      } else {
        const restart = h('button', { 'data-verb': 'refresh', type: 'button', class: 'btn', onclick: () => askFor('restart') }, '重启');
        const stop = h('button', { 'data-verb': 'danger', type: 'button', class: 'btn', onclick: () => askFor('stop') }, '停止');
        blockUntilSaved(restart);
        next = h('div', { class: 'row' }, restart, stop, more);
        focus = refocus ? (lastTrigger === 'stop' ? stop : restart) : null;
      }
      FlowChanges.replaceActions(opSlot, next);
      focus?.focus({ preventScroll: true });
      syncMain();
    }
    /* 重存之前启动和重启一定会被拦下，先不让点，主按钮让给「重新保存配置」。 */
    function blockUntilSaved(btn) {
      if (!needResave) return;
      btn.disabled = true;
      btn.classList.remove('primary');
      btn.removeAttribute('data-main');
    }
    function askDelete() {
      openModal({
        title: `删除生产实例 ${shownName(name)}？`,
        body: h('div', { class: 'stack-sm' },
          h('p', { style: 'margin:0' }, displayNames[name] ? `对应的服务是 llm-${name}.service。` : '', '会停止服务、关闭开机自启并移除服务定义文件。模型权重和历史监控数据保留。'),
          adoptedFrom ? h('div', { class: 'banner warn' }, h('div', { class: 'banner-body' }, `它是接管来的。删除不会恢复原服务 ${adoptedFrom}，删除后也没法再恢复。`),
            h('div', null, h('button', { type: 'button', class: 'accent-link', 'data-verb': 'link', onclick: () => { closeModal(true); navigateTo('takeover'); } }, '先去接管页恢复原服务'))) : null),
        confirmLabel: '确认删除生产实例', confirmCls: 'btn danger-solid',
        onConfirm: () => showFlashNotice('演示中没有真的删除，数据不受影响。'),
      });
    }

    /* ---------- 页首的紧急状态 ---------- */
    const urgentSlot = h('div', { class: 'route-urgent-slot' });
    function syncUrgent() {
      urgentSlot.replaceChildren();
      if (isNeedsReview) {
        urgentSlot.append(h('div', { class: 'banner warn' }, h('div', { class: 'banner-title' }, '停止作业超时，不确定进程归谁'),
          h('div', { class: 'banner-body' }, '先核对当前状态，再决定要不要重试。在这之前参数暂时不能改。上一次用修订 #18 启动也失败了。')));
      } else if (isCrash) {
        const oom = sc === 'crash_oom';
        if (sc === 'entry_port') {
          urgentSlot.append(h('div', { class: 'banner bad' }, h('div', { class: 'banner-title' }, '启动失败，直连端口被占用'),
            h('div', { class: 'banner-body' }, `${nowAddr().split(':').pop()} 正被别的进程使用。换端口会存成新修订，从统一端口调用的不受影响。`),
            h('div', { class: 'row' }, main('换个端口并启动', e => {
              // 点下只锁按钮，地址和状态等结果回来再换。
              const b = e.currentTarget;
              b.disabled = true; text(b, '正在换端口');
              Kit.motion.schedule(900, () => {
                if (!el?.isConnected) return;
                FlowEntry.E.insts[name].direct = '127.0.0.1:18007'; FlowEntry.E.insts[name].run = 'running';
                saveRevision('换到端口 18007'); changeStatus('running'); syncAddr();
                showFlashNotice('已换到端口 18007 并启动成功。');
              });
            }))));
          syncMain();
          return;
        }
        urgentSlot.append(h('div', { class: 'stack-sm' }, h('div', { class: 'banner bad' },
          h('div', { class: 'banner-title' }, oom ? '启动失败，显存不足' : '启动失败'),
          h('div', { class: 'banner-body' }, oom ? '修订 #18 把上下文提高到 65536 后放不下。10 分钟内连续失败 3 次，已暂停自动重启。' : '进程退出，退出码 127。'),
          needResave ? h('ul', { class: 'banner-sublist' }, h('li', null, `下次启动会被拦下：${blockedWhy}`)) : null,
          h('div', { class: 'row' },
            main('回退到修订 #17 并启动', () => openModal({
              title: '回退到修订 #17 并启动？', urgent: true, body: renderRollbackCompare(revisions[0], revisions.find(r => r.num === 17)),
              confirmLabel: '回退并启动',
              onConfirm: () => { saveRevision('回退到修订 #17', 17); changeStatus('running'); showFlashNotice('已回退到修订 #17 的配置并启动成功。'); },
            })),
            needResave ? resaveSlot : null,
            D.oomApplied || !oom ? null : h('button', { type: 'button', class: 'btn', onclick: () => {
              D.oomApplied = true; D.ctxVal = ctxInput.value = '16384';
              FlowChanges.appear(ctxInput, 0, -6); syncUrgent(); syncSave();
            } }, '应用建议参数'))),
        h('pre', { class: 'well err' }, !oom ? 'llama-server: error while loading shared libraries: libggml-cuda.so: cannot open shared object file' : 'llama_kv_cache_unified: failed to allocate 4096.00 MiB on CUDA0 (free 1940.12 MiB)\nmain: error: failed to create context')));
      }
      syncMain();
    }
    /* ---------- 重新保存配置：把现有配置原样再存一次，服务定义按新的框架版本重写 ---------- */
    const blockedWhy = '框架版本的运行库路径已变化，重新保存配置后才能启动';
    let saving = false, failOnce = sc === 'resave_error';
    const resaveBtn = h('button', { type: 'button', class: stopped() ? 'btn primary' : 'btn', 'data-main': stopped() ? '1' : null, 'data-verb': 'commit', onclick: resave }, '重新保存配置');
    const resaveNote = h('span', { class: 'soft' }, '保存下面的改动时会一起更新。');
    const resaveSlot = h('div', { class: 'resave-slot' }, resaveBtn, resaveNote);
    const saveProblem = h('div', { class: 'banner bad', role: 'alert' }, h('div', { class: 'banner-body' }, '没存成：写入服务定义失败，磁盘已满。'));
    const blockedDisc = createDisclosure(h('div', { class: 'pending-pad' }, h('div', { class: 'banner warn', role: 'alert' }, h('div', { class: 'banner-head' },
      h('div', { class: 'banner-text' }, h('div', { class: 'banner-title' }, '下次启动会被拦下'), h('div', { class: 'banner-body' }, blockedWhy)), isCrash ? null : resaveSlot))), needResave && !isCrash);
    function syncResave() { resaveBtn.hidden = state.dirty; resaveNote.hidden = !state.dirty; }
    function resave() {
      if (saving) return;
      saving = true;
      resaveBtn.style.minWidth = `${resaveBtn.offsetWidth}px`;
      resaveBtn.setAttribute('aria-disabled', 'true');
      text(resaveBtn, '保存中');
      if (saveProblem.isConnected) FlowChanges.resize(urgentSlot, () => saveProblem.remove());
      setTimeout(() => {
        if (!el.isConnected) return;
        saving = false;
        resaveBtn.removeAttribute('aria-disabled');
        text(resaveBtn, '重新保存配置');
        if (failOnce) { failOnce = false; FlowChanges.resize(urgentSlot, () => urgentSlot.append(saveProblem)); return; }
        const num = ++D.savedRevision;
        revisions.unshift({ num, ts: '刚刚', note: '重新保存配置', ctx: revisions[0].ctx, par: revisions[0].par });
        FlowChanges.resize(revList, syncHistory);
        FlowChanges.appear(revList.firstElementChild, 0, -7);
        clearBlock();
        showFlashNotice(`修订 #${num} 已保存，${stopped() || isCrash ? '下次启动时' : '重启后'}生效。`);
      }, 700);
    }
    function clearBlock() {
      if (!needResave) return;
      needResave = false;
      // 焦点还在按钮上才跟着主按钮走，用户已经移开就不抢。
      const follow = resaveSlot.contains(document.activeElement);
      if (isCrash) FlowChanges.resize(urgentSlot, syncUrgent); else blockedDisc.setOpen(false);
      syncOps(follow);
    }
    const pendingText = h('div', { class: 'banner-body' });
    const pendingDisc = createDisclosure(h('div', { class: 'pending-pad' }, h('div', { class: 'banner accent' }, h('div', { class: 'banner-head' }, pendingText,
      main('立即重启以应用', () => { askFor('restart'); opSlot.scrollIntoView({ block: 'nearest' }); }, { 'data-verb': 'refresh' })))), sc === 'saved_pending');
    const syncPending = () => text(pendingText, `修订 #${D.savedRevision} 已保存，重启后生效。`);

    /* ---------- 最近 15 分钟 ---------- */
    const past = item.created ? null : sampleHistory(item.catalogId || name);
    const live = !stopped() && !isCrash && !isNeedsReview;
    const flow = past ? FlowStrands.ribbon({ values: past.values, color: past.color, live }) : null;
    const reads = { gen: h('b'), speed: h('b'), ttft: h('b') };
    const flowNote = h('span', { class: 'soft' });
    function syncReadouts() {
      if (!past) return; // 刚创建的实例还没有历史
      const f = LLMSim.fmt;
      text(reads.gen, f.tok(past.gen)); text(reads.speed, f.tok(past.speed)); text(reads.ttft, f.sec(past.ttft));
      text(flowNote, stopped() || isCrash ? '停止前 15 分钟的生成吞吐' : '最近 15 分钟的生成吞吐');
    }
    const flowPart = past ? h('section', { class: 'detail-flow', 'aria-label': '最近 15 分钟' }, h('div', { class: 'flow-figure' }, flow.el, flowNote),
      h('dl', { class: 'flow-reads' }, [['平均生成吞吐', reads.gen, ' tok/s'], ['生成速度', reads.speed, ' tok/s'], ['首 token 延迟', reads.ttft, '']].map(([k, v, unit]) =>
        h('div', null, h('dt', null, k), h('dd', null, v, unit && h('small', null, unit)))))) : null;
    syncReadouts();

    /* ---------- 启动参数与保存条 ---------- */
    const onEdit = key => e => { D[key] = e.target.value; if (D.template) { D.template = null; syncTemplates(); } syncSave(); };
    const ctxInput = h('input', { id: 'd-ctx', class: 'input mono', value: D.ctxVal, disabled: isNeedsReview, oninput: onEdit('ctxVal') });
    const parallelInput = h('input', { id: 'd-par', class: 'input mono', value: D.parallelVal, disabled: isNeedsReview, oninput: onEdit('parallelVal') });
    const templates = [['speed', '低延迟', '16384', '2'], ['long', '长上下文', '32768', '2'], ['multi', '多槽并行', '16384', '4']];
    const tplBtns = new Map(templates.map(([id, label, ctx, par]) => [id, h('button', { type: 'button', class: 'template-item', disabled: isNeedsReview, onclick: () => {
      D.template = id;
      D.ctxVal = ctxInput.value = ctx; D.parallelVal = parallelInput.value = par;
      for (const input of [ctxInput, parallelInput]) FlowChanges.appear(input, 0, -4);
      syncTemplates(); syncSave();
    } }, label)]));
    const syncTemplates = () => { for (const [id, btn] of tplBtns) btn.setAttribute('aria-pressed', String(D.template === id)); };
    const summaryInput = h('input', { id: 'd-sum', class: 'input', placeholder: '变更说明，可以不填', 'aria-label': '变更说明', oninput: e => { D.summary = e.target.value; } });
    const saveBar = createSaveBar('未保存的参数', h('div', { class: 'field' }, summaryInput));
    let asking = false;
    const changes = () => [
      ['上下文', revisions[0].ctx, D.ctxVal], ['并发', revisions[0].par, D.parallelVal],
    ].filter(([, a, b]) => a !== b).map(([k, a, b]) => `${k} ${a} → ${b || '空'}`).concat(D.oomApplied ? ['移除 --mlock'] : []);
    function saveActions() {
      const drop = h('button', { 'data-verb': 'cancel', type: 'button', class: 'btn ghost', onclick: discard }, '放弃');
      if (asking) {
        return [h('div', { class: 'inline-confirm' }, h('span', { class: 'soft', style: 'font-size:13px' }, '会中断正在进行的推理请求'), h('span', { class: 'inline-confirm-btns' },
          h('button', { 'data-verb': 'cancel', type: 'button', class: 'pill-btn cancel', onclick: () => { asking = false; syncSave(true); saveBar.slot.querySelector('.primary')?.focus({ preventScroll: true }); } }, '取消'),
          h('button', { 'data-verb': 'refresh', type: 'button', class: 'pill-btn solid', onclick: saveAndRun }, '确认保存并重启')))];
      }
      const idle = stopped() || isCrash;
      return [drop, h('button', { type: 'button', class: 'btn', onclick: () => { if (valid()) saveRevision(); } }, '只保存'),
        h('button', { 'data-verb': 'commit', type: 'button', class: 'btn primary', onclick: () => {
          if (!valid()) return;
          if (idle) { saveAndRun(); return; }
          asking = true; syncSave(true);
          saveBar.slot.querySelector('.cancel').focus({ preventScroll: true });
        } }, idle ? '保存并启动' : '保存并重启')];
    }
    function valid() {
      for (const input of [ctxInput, parallelInput]) {
        input.setCustomValidity(/^[1-9]\d*$/.test(input.value) ? '' : '请填写正整数');
        if (!input.reportValidity()) return false;
      }
      return true;
    }
    function syncSave(redraw = false) {
      for (const input of [ctxInput, parallelInput]) input.setCustomValidity('');
      const list = changes(), was = state.dirty;
      state.dirty = list.length > 0;
      if (needResave) syncResave();
      if (state.dirty) saveBar.show(list, !was || redraw ? saveActions : null);
      else { asking = false; if (saveBar.el.contains(document.activeElement)) ctxInput.focus({ preventScroll: true }); saveBar.hide(); }
      syncMain();
    }
    // 有未保存改动时，保存条里的按钮才是主按钮，页面其他地方退成普通按钮。
    function syncMain() { el?.querySelectorAll('[data-main]').forEach(btn => btn.classList.toggle('primary', !state.dirty)); }
    function discard() {
      Object.assign(D, { ctxVal: revisions[0].ctx, parallelVal: revisions[0].par, template: null, oomApplied: false, summary: '' });
      ctxInput.value = D.ctxVal; parallelInput.value = D.parallelVal; summaryInput.value = '';
      ctxInput.focus({ preventScroll: true });
      syncTemplates(); syncUrgent(); syncSave();
    }
    function saveRevision(note, target) {
      const old = revisions.find(r => r.num === target);
      if (old) { D.ctxVal = old.ctx; D.parallelVal = old.par; }
      const num = ++D.savedRevision;
      revisions.unshift({ num, ts: '刚刚', note: note || D.summary || '调整启动参数', ctx: D.ctxVal, par: D.parallelVal });
      if (item.created) Object.assign(item, { ctx: D.ctxVal, par: D.parallelVal, revisions, lastGood });
      ctxInput.value = D.ctxVal; parallelInput.value = D.parallelVal;
      D.summary = summaryInput.value = '';
      D.oomApplied = false; D.template = null; D.rollbackTarget = null; asking = false;
      syncTemplates();
      if (saveBar.el.contains(document.activeElement)) document.activeElement.blur();
      syncSave();
      if (!stopped() && !isCrash && !isNeedsReview) {
        state.scene = 'saved_pending';
        pendingDisc.setOpen(true);
        syncAddress(); syncDemoBarActive();
      }
      clearBlock();
      syncPending(); syncCommand();
      FlowChanges.resize(revList, syncHistory);
      FlowChanges.appear(revList.firstElementChild, 0, -7);
      stashDraft();
      showFlashNotice(`已保存为修订 #${num}，${stopped() || isCrash ? '下次启动时' : '重启后'}生效。`);
    }
    saveCurrentDetail = saveRevision;
    function saveAndRun() {
      const word = stopped() || isCrash ? '启动' : '重启';
      saveRevision();
      changeStatus('running');
      showFlashNotice(`已保存为修订 #${D.savedRevision}，并${word}了 ${shownName(name)}。`);
    }
    const cmdPre = h('pre', { class: 'well' });
    const cmdFold = createFold({ title: '启动命令', content: h('div', { class: 'fold-body' }, cmdPre, h('p', { class: 'field-hint' }, '这是已保存的配置，密钥已隐藏。')) });
    function syncCommand() {
      const rev = revisions[0], cmd = item.command || `${fw} ${ver} · ${model} · ${address} ${args[0]} ${rev.ctx} ${args[1]} ${rev.par}`;
      text(cmdPre, cmd.replace(new RegExp(`${args[0]} [^\\s]+`), `${args[0]} ${rev.ctx}`).replace(new RegExp(`${args[1]} [^\\s]+`), `${args[1]} ${rev.par}`));
    }

    /* ---------- 修订历史：对照就在所点那一行下面展开 ---------- */
    const revList = h('div', { class: 'line-list' });
    const revCtrls = new Map();
    function toggleRollback(num) {
      D.rollbackTarget = D.rollbackTarget === num ? null : num;
      for (const [id, ref] of revCtrls) {
        const open = id === D.rollbackTarget;
        if (open) ref.box.replaceChildren(renderRollbackCompare(revisions[0], revisions.find(r => r.num === id)), h('div', { class: 'row' },
          h('button', { 'data-verb': 'cancel', type: 'button', class: 'btn', onclick: () => toggleRollback(id) }, '取消'),
          h('button', { type: 'button', class: 'btn', 'data-verb': 'commit', onclick: () => { saveRevision(`回退到修订 #${id}`, id); revList.querySelector('button')?.focus({ preventScroll: true }); } }, '确认回退到此修订')));
        ref.btn.setAttribute('aria-expanded', String(open));
        text(ref.btn, open ? '收起' : '回退到此修订');
        ref.disc.setOpen(open, ref.btn);
      }
    }
    function syncHistory() {
      revCtrls.clear();
      revList.replaceChildren(...revisions.map(rev => {
        const now = rev.num === D.savedRevision;
        const box = h('div', { class: 'rev-compare' }), disc = createDisclosure(box);
        const btn = now || isNeedsReview ? null : h('button', { type: 'button', class: 'btn ghost sm', 'aria-expanded': 'false', onclick: () => toggleRollback(rev.num) }, '回退到此修订');
        if (btn) revCtrls.set(rev.num, { btn, disc, box });
        return h('div', { class: 'line-item', 'data-rev': rev.num }, h('div', { class: 'line-row rev-row' },
          h('span', { class: 'rev-no' }, h('b', { class: 'num' }, `#${rev.num}`), now ? h('span', { class: 'badge accent' }, '当前') : null, rev.num === lastGood ? h('span', { class: 'badge good' }, '最近成功') : null),
          h('span', { class: 'line-main' }, rev.note), h('span', { class: 'soft num' }, rev.ts), btn), disc.shell);
      }));
    }

    /* ---------- 修改显示名称 ----------
       标题和输入框的文字在同一个位置，边框从文字外沿展开，按钮贴着边框右沿，状态跟着让位。
       收回时原路返回，中途反向从眼前的位置接着走。回车保存，Esc 取消。 */
    const titleEl = h('h1', { class: 'latin' }, shownName(name));
    const nameInput = h('input', { id: 'rename-input', class: 'title-input', type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: name, 'aria-label': '显示名称', 'aria-describedby': 'rename-hint', oninput: () => say('') });
    const frame = h('span', { class: 'title-frame' }), nameText = h('div', { class: 'title-text' }, titleEl, frame);
    const editBtn = h('button', { type: 'button', class: 'icon-btn sm', 'data-verb': 'select', 'aria-label': '修改显示名称', title: '修改显示名称', onclick: () => {
      nameInput.value = shownName(name);
      nameInput.style.width = `${Math.max(380, nameText.offsetWidth) - 24}px`;
      say('');
      turn(true);
    } }, ico('edit', 15));
    const nameBtns = h('div', { class: 'rename-btns' }, h('button', { type: 'submit', class: 'btn', 'data-verb': 'commit' }, '保存'),
      h('button', { type: 'button', class: 'btn ghost', 'data-verb': 'cancel', onclick: () => turn(false) }, '取消'));
    const nameTail = h('div', { class: 'title-tail' }, editBtn), nameMark = h('span', { class: 'title-mark' }, statusMark), nameHint = h('p', { class: 'field-hint', id: 'rename-hint' });
    const nameField = h('form', { class: 'title-field', onsubmit: e => { e.preventDefault(); if (nameOpen) saveName(); },
      onkeydown: e => { if (e.key === 'Escape' && nameOpen && !e.isComposing) { e.preventDefault(); e.stopPropagation(); turn(false); } } }, nameText, nameTail);
    const titleBlock = h('div', { class: 'title-block' }, h('div', { class: 'row' }, nameField, nameMark));
    let nameOpen = false, nameRuns = [];
    function say(problem) {
      text(nameHint, problem || `只改界面上的名字，马上生效，不用重启。清空就恢复成 ${name}。`);
      nameHint.classList.toggle('bad-fg', !!problem);
      set(nameInput, { 'aria-invalid': String(!!problem) });
    }
    function look() {
      const o = titleBlock.getBoundingClientRect(), at = el => { const r = el.getBoundingClientRect(); return { x: r.left - o.left, y: r.top - o.top }; };
      const op = el => (el.isConnected ? Number(getComputedStyle(el).opacity) : 0), words = nameText.firstElementChild;
      return { width: frame.getBoundingClientRect().width, tail: at(nameTail).x, mark: at(nameMark), hintTop: nameHint.isConnected ? at(nameHint).y : 0,
        frame: op(frame), btns: op(nameBtns), pencil: op(editBtn), hint: op(nameHint), words: words.value?.trim() ?? words.textContent, height: nameText.offsetHeight };
    }
    /* 先读眼前的位置，再换内容，从原处走到新位置。 */
    function morph(change) {
      if (Kit.still()) { change(); settleName(); return; }
      const from = look();
      FlowChanges.resize(titleBlock, () => { change(); for (const run of nameRuns) run.cancel(); });
      nameHint.style.top = nameOpen ? '' : `${from.hintTop}px`;
      const to = look(), options = { duration: FlowChanges.TURN_MS, easing: FLOW_CSS };
      const dim = (el, a, b) => Kit.animate(el, [{ opacity: a }, { opacity: b }], options);
      const slide = (el, dx, dy) => Kit.animate(el, [{ transform: `translate(${dx}px,${dy}px)` }, { transform: 'none' }], options);
      nameRuns = [
        Kit.animate(frame, [{ width: `${from.width}px`, opacity: from.frame }, { width: `${to.width}px`, opacity: to.frame }], options),
        slide(nameTail, from.tail - to.tail, 0), slide(nameMark, from.mark.x - to.mark.x, from.mark.y - to.mark.y),
        dim(nameBtns, from.btns, to.btns), dim(editBtn, from.pencil, to.pencil), dim(nameHint, from.hint, to.hint),
        Kit.motion.schedule(FlowChanges.TURN_MS, settleName),
      ];
      // 文字没变就一直留在原处，换了名字或折行变了才淡入。
      if (from.words !== to.words || Math.abs(from.height - to.height) > 4) nameRuns.push(Kit.animate(nameText.firstElementChild, [{ opacity: .3 }, { opacity: 1 }], options));
    }
    function settleName() { (nameOpen ? editBtn : nameBtns).remove(); if (!nameOpen) nameHint.remove(); }
    function turn(open) {
      morph(() => {
        nameOpen = open;
        nameField.classList.toggle('is-editing', open);
        nameText.firstElementChild.replaceWith(open ? nameInput : titleEl);
        nameTail.append(nameBtns, editBtn);
        titleBlock.append(nameHint);
        for (const [el, on] of [[nameBtns, open], [nameHint, open], [editBtn, !open]]) { el.classList.toggle('is-leaving', !on); el.inert = !on; }
      });
      if (open) { nameInput.focus({ preventScroll: true }); nameInput.setSelectionRange(nameInput.value.length, nameInput.value.length); } else editBtn.focus({ preventScroll: true });
    }
    function applyName(value) {
      if (value && value !== name) displayNames[name] = value; else delete displayNames[name];
      text(titleEl, shownName(name));
      if (state.instance) document.title = `${shownName(name)} · 流线演示`;
    }
    function saveName() {
      const value = nameInput.value.trim(), before = displayNames[name] || '', problem = nameProblem(name, value);
      if (problem) { say(problem); nameInput.focus(); return; }
      const changed = (value || name) !== shownName(name);
      if (changed) applyName(value);
      turn(false);
      if (changed) showFlashNotice(value && value !== name ? `已改名为「${value}」。` : `已恢复成 ${name}。`, 'good', { undo: () => morph(() => applyName(before)) });
    }

    const fact = (label, ...value) => h('div', { class: 'kv-cell' }, h('dt', null, label), h('dd', null, value));
    /* ---------- 统一端口：标识行，以及接过地址的进度 ---------- */
    FlowEntry.ensure(name, { direct: address, run: stopped() || isCrash ? 'stopped' : 'running', key: item.key || '' });
    const idLine = entry.detailLine(name), adoptBox = entry.adoptPanel(name, () => titleBlock.querySelector('h1,button') || titleBlock);
    const unwatch = entry.watch(() => { adoptBox.sync(); idLine.paint(); syncAddr(); });
    let el = null;
    el = h('div', { class: 'detail' },
      h('nav', { class: 'breadcrumb', 'aria-label': '返回' }, h('a', { href: buildDashHref(), 'data-dash-link': '1' }, ico('chevRight', 12, 'back'), '看板')),
      h('div', { class: 'page-head' },
        h('div', { class: 'page-head-main' }, titleBlock, idLine.el,
          h('div', { class: 'meta-line' }, h('span', null, `${fw} ${ver}`), addrBtn, addrNote)),
        h('div', { class: 'page-actions' }, opSlot)),
      adoptBox.el, urgentSlot, blockedDisc.shell, pendingDisc.shell, sc === 'strata_args' ? h('div', { class: 'pending-pad' }, h('div', { class: 'banner accent', role: 'status' }, h('div', { class: 'banner-body' },
        '这次启动有 2 个参数没按设置生效：', h('code', { class: 'mono' }, '--spec-min-p'), '、', h('code', { class: 'mono' }, '--vram-reserve-mib'), '。实例正常运行。'))) : null, flowPart,
      h('div', { class: 'detail-cols' },
        h('section', { 'aria-label': '启动参数' }, h('div', { class: 'pick-head' }, h('h2', null, '启动参数')),
          fw === 'llama.cpp' ? h('div', { class: 'template-strip', role: 'group', 'aria-label': '固定参数模板' }, h('span', { class: 'soft' }, '套用模板'), [...tplBtns.values()]) : null,
          h('div', { class: 'field-grid' },
            h('div', { class: 'field' }, h('label', { for: 'd-ctx' }, '上下文', h('code', { class: 'mono' }, args[0])), ctxInput),
            h('div', { class: 'field' }, h('label', { for: 'd-par' }, '并发', h('code', { class: 'mono' }, args[1])), parallelInput)),
          h('div', { class: 'fold-list', style: 'margin-top:20px' }, cmdFold.el)),
        h('section', { 'aria-label': '基本信息' }, h('div', { class: 'pick-head' }, h('h2', null, '基本信息')),
          h('dl', { class: 'kv-structured' },
            fact('模型权重', h('span', { class: 'mono' }, model)),
            item.companion ? fact('配套权重', h('span', { class: 'mono' }, item.companion)) : null,
            fact('API 密钥文件', item.key ? h('span', { class: 'mono' }, item.key) : state.instance && !item.created ? '样例没有提供' : '没有设置'),
            fact('开机自启', rank ? `第 ${rank} 位启动` : '未开启', h('a', { class: 'accent-link', href: '#/settings#autostart',
              onclick: e => { e.preventDefault(); navigateTo('settings', { anchor: 'autostart', highlightId: name, scene: 'autostart_target' }); } }, '调整')),
            fact('systemd 单元', h('span', { class: 'mono' }, `llm-${name}.service`), adoptedFrom ? h('span', { class: 'soft' }, `接管自 ${adoptedFrom}`) : null)))),
      h('section', { class: 'detail-revs', 'aria-label': '修订历史' }, h('div', { class: 'pick-head' }, h('h2', null, '修订历史')), revList),
      saveBar.el);

    syncResave(); syncTemplates(); syncStatus(); syncPending(); syncCommand(); syncHistory(); syncOps(); syncUrgent();
    syncAddr(); adoptBox.sync();
    return { el, cleanup() { unwatch(); saveCurrentDetail = null; flow?.destroy(); saveBar.destroy(); } };
  }

  /* ========================================================================
   * 视图 3：接管
   * 先说哪些不变、哪些不会带过去，再确认切换。切换中按真实阶段推进。
   * ======================================================================== */
  function mountTakeoverView() {
    const T = state.takeover;
    const sc = state.scene;
    T.previewOpen = sc === 'preview';
    T.stepIdx = sc === 'done_warn' ? 5 : sc === 'switching' ? 1 : 3;
    T.failedAt = (sc === 'rollback' || sc === 'rollback_failed') ? 3 : -1;
    T.rollbackState = sc === 'rollback' ? 'auto_ok' : sc === 'rollback_failed' ? 'failed' : 'none';
    T.postWarn = sc === 'done_warn';

    const stepsDef = [
      { title: '准备与生成单元', sub: '校验方案，生成托管单元' },
      { title: '停止来源服务', sub: '等待端口释放' },
      { title: '启动与归属核对', sub: '确认进程属于新实例' },
      { title: '健康与冒烟校验', sub: '检查接口和一次文本生成' },
      { title: '开机自启与收尾', sub: '启用新自启，关闭旧自启' },
    ];

    let lineAnimHandle = null;
    const stepNodes = [];
    const jobBadge = h('span', { class: 'badge accent', role: 'status' });
    const jobOutcomeSlot = h('div');

    function makeGlyph(cls) {
      const line = { width: 10, height: 10, viewBox: '0 0 10 10', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
      if (cls === 'done') return s('svg', line, s('path', { d: 'M2 5.3L4.2 7.5L8.2 2.8' }));
      if (cls === 'failed') return s('svg', line, s('path', { d: 'M2.6 2.6L7.4 7.4M7.4 2.6L2.6 7.4' }));
      if (cls === 'active') return s('svg', { width: 6, height: 6, viewBox: '0 0 6 6' }, s('circle', { cx: 3, cy: 3, r: 2.5, fill: 'currentColor' }));
      return null;
    }

    const stepperEl = h('div', { class: 'stepper', role: 'list', 'aria-label': '切换五阶段' }, stepsDef.map(st => {
      const glyphEl = h('span', { class: 'step-glyph', 'aria-hidden': 'true' });
      const fillEl = h('span', { class: 'step-line-fill' });
      const subEl = h('div', { class: 'step-sub', hidden: true });
      const nodeEl = h('div', { class: 'step-node pending', role: 'listitem' },
        h('div', { class: 'step-rail' }, glyphEl, h('span', { class: 'step-line', 'aria-hidden': 'true' }, fillEl)),
        h('div', { class: 'step-title' }, st.title), subEl);
      stepNodes.push({ nodeEl, glyphEl, fillEl, subEl, def: st });
      return nodeEl;
    }));

    // 推进一步时，卡片高度、各节点位置和连线走同一段时间。
    const advanceJob = from => FlowChanges.resize(jobCard, () => FlowChanges.move(() => stepNodes.map((sn, i) => [i, sn.nodeEl]), () => syncTakeoverJob(from)));
    function syncTakeoverJob(animateFromIdx = -1) {
      if (lineAnimHandle) { lineAnimHandle.cancel(); lineAnimHandle = null; }
      const isVertical = window.innerWidth <= 720;
      const doneAll = T.stepIdx >= 5 && T.failedAt < 0;
      const [tone, label] = T.rollbackState === 'auto_ok' ? ['warn', '已自动回滚'] : T.rollbackState === 'failed' ? ['bad', '回滚失败']
        : doneAll ? ['good', '已完成'] : ['accent', `第 ${Math.min(5, T.stepIdx + 1)} 阶段，共 5 阶段`];
      jobBadge.className = `badge ${tone}`;
      text(jobBadge, label);

      stepNodes.forEach((sn, idx) => {
        const cls = T.failedAt >= 0 ? (idx < T.failedAt ? 'done' : idx === T.failedAt ? 'failed' : 'pending') : idx < T.stepIdx ? 'done' : idx === T.stepIdx ? 'active' : 'pending';
        sn.nodeEl.className = `step-node ${cls}`;
        const glyph = makeGlyph(cls);
        sn.glyphEl.replaceChildren(...(glyph ? [glyph] : []));
        sn.glyphEl.classList.remove('is-pulse');
        sn.subEl.hidden = cls !== 'failed' && cls !== 'active';
        if (!sn.subEl.hidden) text(sn.subEl, cls === 'failed' ? '健康检查失败，端口返回 503' : sn.def.sub);
        sn.fillEl.style.transform = '';
      });

      /* 真实阶段推进：连线长到下一节点后再点亮它。 */
      if (animateFromIdx >= 0 && animateFromIdx < 4 && T.failedAt < 0 && !Kit.still()) {
        const src = stepNodes[animateFromIdx], dst = stepNodes[animateFromIdx + 1], axisProp = isVertical ? 'scaleY' : 'scaleX';
        src.fillEl.style.transform = `${axisProp}(0)`;
        dst.nodeEl.classList.add('is-arriving');
        lineAnimHandle = Kit.tween(FlowChanges.TURN_MS, p => { src.fillEl.style.transform = `${axisProp}(${Kit.ease.flow(p).toFixed(4)})`; }, () => {
          lineAnimHandle = null;
          src.fillEl.style.transform = '';
          dst.nodeEl.classList.remove('is-arriving');
          if (T.failedAt < 0) {
            dst.glyphEl.classList.add('is-pulse');
            Kit.motion.schedule(140, () => dst.glyphEl.classList.remove('is-pulse'));
          }
        }, { ease: Kit.ease.linear });
      }

      /* 结果和回滚立即可读，不做入场。 */
      jobOutcomeSlot.replaceChildren();
      if (T.rollbackState === 'auto_ok') {
        jobOutcomeSlot.append(h('div', { class: 'rollback-strip' }, h('div', { class: 'stack-xs' },
          h('strong', { class: 'warn-fg' }, '已自动回滚，llama-chatbot.service 恢复可用'),
          h('span', null, '没启动成功的新实例已停掉，原地址正常响应。'))));
      } else if (T.rollbackState === 'failed') {
        jobOutcomeSlot.append(h('div', { class: 'banner bad' },
          h('div', { class: 'banner-title' }, '回滚失败，来源服务还没有确认恢复'),
          h('div', { class: 'banner-body' }, '请在本机依次运行下面两条命令。它们由服务端返回，单元名称已和这次任务核对过。'),
          h('pre', { class: 'well err' }, 'systemctl --user disable --now llm-chatbot.service\nsystemctl --user enable --now llama-chatbot.service')));
      } else if (doneAll) {
        jobOutcomeSlot.append(h('div', { class: 'stack-sm' },
          h('div', { class: 'banner good' }, h('div', { class: 'banner-head' }, h('span', { class: 'banner-title' }, '切换完成，chatbot 已接手原地址'),
            h('a', { class: 'accent-link', href: '#/instances/chatbot', onclick: e => { e.preventDefault(); navigateTo('detail'); } }, '查看生产实例')),
          h('div', { class: 'banner-body' }, '旧单元文件保留没删。如果有 Prometheus 在抓取原服务，请核对抓取配置。')),
          T.postWarn ? h('div', { class: 'banner warn' }, h('div', { class: 'banner-title' }, 'coder-32b 的开机自启顺序没有自动刷新'),
            h('div', null, h('a', { class: 'accent-link', href: '#/settings#autostart', onclick: e => { e.preventDefault(); navigateTo('settings', { anchor: 'autostart', highlightId: 'coder-32b' }); } }, '去核对启动顺序'))) : null));
      }
    }

    const stepControlRow = sc === 'switching' ? h('div', { class: 'row demo-row' }, h('span', { class: 'soft' }, '演示'),
      h('button', { 'data-verb': 'link', type: 'button', class: 'btn sm', onclick: () => {
        if (T.failedAt >= 0) { T.failedAt = -1; T.rollbackState = 'none'; T.stepIdx = 0; syncTakeoverJob(-1); return; }
        if (T.stepIdx >= 5) { T.stepIdx = 0; T.postWarn = false; syncTakeoverJob(-1); return; }
        const prev = T.stepIdx;
        T.stepIdx = Math.min(5, T.stepIdx + 1);
        if (T.stepIdx === 5) T.postWarn = true;
        advanceJob(prev);
      } }, '推进下一阶段'),
      h('button', { type: 'button', class: 'btn danger-ghost sm', onclick: () => {
        // 突发失败时立刻中断连线，直接显示失败和回滚。
        T.failedAt = Math.min(4, T.stepIdx);
        T.rollbackState = 'auto_ok';
        syncTakeoverJob(-1);
      } }, '模拟推进中突发失败')) : null;

    const jobCard = sc !== 'preview' ? h('section', { class: 'job-surface', 'aria-label': '当前切换任务' },
      h('div', { class: 'row' }, h('h2', null, 'chatbot'), jobBadge, h('span', { class: 'mono soft' }, 'llama-chatbot.service → llm-chatbot.service')),
      stepperEl, jobOutcomeSlot, stepControlRow) : null;
    if (jobCard) syncTakeoverJob(-1);

    /* ---------- 可以接管的服务与方案 ---------- */
    const keepFold = createFold({ title: '3 项原样保留', content: h('dl', { class: 'plain-kv fold-body' },
      [['监听地址', '100.64.0.10'], ['端口', '8200'], ['API 密钥文件', '/etc/chatbot/api.key']].map(([k, v]) => h('div', null, h('dt', null, k), h('dd', { class: 'mono' }, v)))) });
    text(keepFold.sum, '访问地址、端口、API 密钥文件');
    const timeoutInput = h('input', { id: 'tk-to', class: 'input mono', type: 'number', min: '1', max: '86400', placeholder: '180', value: T.timeoutInput, oninput: e => { T.timeoutInput = e.target.value; } });
    const propBox = h('div', { class: 'proposal-box', 'aria-label': '接管方案' },
      h('div', { class: 'plan-line good-fg' }, ico('check', 16), h('strong', null, '调用方不用改任何东西')),
      h('div', { class: 'fold-list' }, keepFold.el),
      h('div', { class: 'plan-line warn-fg' }, ico('alert', 16), h('span', null, h('code', { class: 'mono' }, 'Nice=5'), ' 不会带过去，原单元文件里还留着')),
      h('div', { class: 'plan-foot' },
        h('label', { class: 'plan-time', for: 'tk-to' }, '健康检查最多等', timeoutInput, '秒'),
        h('span', { class: 'soft num' }, '方案 14:45:26 前有效'),
        h('button', { type: 'button', class: 'btn primary', onclick: () => {
          if (!timeoutInput.reportValidity()) return;
          // 方案变成切换任务：旧的一行原位淡出，任务卡从同一处下来，其余分组滑到新位置。
          FlowChanges.fade(propBtn.closest('.list-group'));
          FlowChanges.move(() => [...shell.stage.querySelectorAll('.list-group')].map((node, i, all) => [node.getAttribute('aria-label') || 'history', node]), () => {
            applyScene('takeover', 'switching');
            window.scrollTo(0, 0);
          });
          FlowChanges.arrive(shell.stage.querySelector('.job-surface'));
        } }, '确认切换')),
      h('p', { class: 'field-hint' }, '切换时推理接口会短暂中断。新实例起不来会自动拉回原服务，旧单元文件不删。'));
    const propDisc = createDisclosure(propBox, T.previewOpen);
    const propBtn = h('button', { type: 'button', class: 'btn', 'aria-expanded': String(T.previewOpen), onclick: () => setPreview(!propDisc.isOpen()) }, T.previewOpen ? '收起方案' : '查看方案');
    function setPreview(open) {
      T.previewOpen = open;
      propBtn.setAttribute('aria-expanded', String(open));
      text(propBtn, open ? '收起方案' : '查看方案');
      propDisc.setOpen(open, propBtn);
    }
    const service = (name, info, tail, extra) => h('div', { class: 'line-item' }, h('div', { class: 'line-row' },
      h('div', { class: 'line-main' }, name, h('div', { class: 'line-sub' }, info)), tail), extra);
    const group = (title, ...kids) => h('section', { class: 'list-group', 'aria-label': title }, h('div', { class: 'pick-head' }, h('h2', null, title)), h('div', { class: 'line-list' }, kids));
    const instLink = id => h('a', { class: 'line-name', href: `#/instances/${id}`, onclick: e => { e.preventDefault(); navigateTo('detail', id === 'chatbot' ? {} : { instance: lookupInstance(id), scene: 'stopped' }); } }, id);
    const restore = (id, unit) => h('button', { type: 'button', class: 'btn', onclick: () => openModal({
      title: `恢复原服务 ${unit}？`,
      body: h('p', { style: 'margin:0' }, `会停掉生产实例 ${id}，重新启用原服务。推理接口会短暂中断。`),
      confirmLabel: '确认恢复原服务',
      onConfirm: () => showFlashNotice(`演示中已恢复原服务 ${unit}。`),
    }) }, '恢复原服务');

    const history = [
      { units: 'llama-embed.service → llm-embed-bge.service', cls: 'good', st: '已完成', ts: '2026-12-20 19:22', log: '健康检查、启动命令核对和文本冒烟都通过。' },
      { units: 'llama-old.service → llm-old.service', cls: 'warn', st: '已自动回滚', ts: '2026-12-18 11:04', log: '新实例端口就绪超时，已确认旧服务恢复。' },
    ];
    const histFold = createFold({ title: '切换记录', content: h('div', { class: 'fold-body line-list' }, history.map(j => service(
      h('span', { class: 'mono' }, j.units), j.log, h('span', { class: 'line-end' }, h('span', { class: `badge ${j.cls}` }, j.st), h('span', { class: 'soft num' }, j.ts))))) });
    text(histFold.sum, `${history.length} 条，最近一次 ${history[0].ts}`);

    const el = h('div', { class: 'takeover' },
      h('div', { class: 'page-head' }, h('div', { class: 'page-head-main' }, h('h1', null, '接管'), h('p', { class: 'page-sub' }, '把本机上自己跑着的 llama.cpp 服务转成生产实例。')),
        h('div', { class: 'page-actions' }, h('button', { 'data-verb': 'refresh', type: 'button', class: 'btn', onclick: () => showFlashNotice('已重新扫描本机的推理服务。') }, '重新扫描'))),
      jobCard,
      sc === 'preview' || sc.startsWith('rollback') ? group('可以接管', service(h('span', { class: 'line-name' }, 'llama-chatbot.service'),
        [h('span', null, 'demo_chatbot-9b-v3.2'), h('span', { class: 'mono' }, '100.64.0.10:8200'), h('span', { class: 'num' }, 'PID 4201')], propBtn, propDisc.shell)) : null,
      group('暂时不能接管', service(h('span', { class: 'line-name' }, 'llama-multi.service'),
        [h('span', null, '同时带 model-a 和 model-b 两个模型，需要转发入口，后续版本支持')], h('span', { class: 'mono soft' }, '127.0.0.1:8300'))),
      group('已接管', sc === 'done_warn' ? service(instLink('chatbot'), [h('span', { class: 'status-mark' }, h('span', { class: 'status-dot good' }), '运行中'), h('span', null, '来自 llama-chatbot.service')], restore('chatbot', 'llama-chatbot.service')) : null,
        service(instLink('embed-bge'), [h('span', { class: 'status-mark' }, h('span', { class: 'status-dot off' }), '已停止'), h('span', null, '来自 llama-embed.service')], restore('embed-bge', 'llama-embed.service'))),
      h('div', { class: 'fold-list list-group' }, histFold.el));

    return { el, cleanup() { if (lineAnimHandle) lineAnimHandle.cancel(); } };
  }

  /* ========================================================================
   * 视图 4：框架版本
   * 版本按框架分组，一行一个。获取面板从标题下展开，任务压成单行。
   * ======================================================================== */
  function mountFrameworksView() {
    const F = state.frameworks;
    F.confirmDelId = F.expandedParamId = null;
    const sc = state.scene;
    const isEmpty = sc === 'empty';
    const uvMissing = sc === 'uv_missing';
    if (uvMissing) { F.tab = 'download'; F.dlFw = 'ktransformers'; F.indexPreset = 'official'; F.confirmCustom = false; }
    F.acquireOpen = isEmpty || uvMissing;
    const list = isEmpty ? [] : versions;

    /* ---------- 已登记的版本 ---------- */
    const fwRows = new Map();
    const paramTable = fw => {
      const [ctx, parallel] = argNames(fw.fw.toLowerCase());
      const rows = [[ctx, 'int', '上下文长度'], [parallel, 'int', '并发请求数'], ['--port', 'int', '监听端口，在直连地址里填写']];
      const items = h('div', { class: 'param-list' }, rows.map(([flag, type, desc]) => h('div', { class: 'param-row' }, h('code', { class: 'mono' }, flag), h('span', { class: 'mono soft' }, type), h('span', null, desc))));
      return h('div', { class: 'param-box' },
        h('div', { class: 'row-between' }, h('span', null, `${fw.fw} ${fw.ver} 有 ${fw.known} 项已知参数`, fw.unk ? `，另有 ${fw.unk} 项这份参数目录里没有` : '', '。样例只列 3 项。'),
          h('button', { 'data-verb': 'collapse', type: 'button', class: 'btn ghost sm', onclick: () => toggleParam(fw.id) }, '收起')),
        h('input', { type: 'search', class: 'input', 'aria-label': '搜索参数', placeholder: '搜索参数名或说明', oninput: e => {
          const query = e.target.value.trim().toLowerCase();
          for (const row of items.children) row.hidden = !row.textContent.toLowerCase().includes(query);
        } }), items);
    };
    function makeRow(fw) {
      const opSlot = h('div', { class: 'op-slot' });
      const disc = createDisclosure(paramTable(fw));
      let moreBtn;
      function syncOps(refocus = false) {
        if (F.confirmDelId === fw.id) {
          const cancel = h('button', { 'data-verb': 'cancel', type: 'button', class: 'pill-btn cancel', onclick: () => { F.confirmDelId = null; syncOps(true); } }, '取消');
          FlowChanges.replaceActions(opSlot, h('div', { class: 'inline-confirm' }, h('span', { class: 'soft', style: 'font-size:13px' }, '只移除登记，本机文件保留'),
            h('span', { class: 'inline-confirm-btns' }, cancel, h('button', { type: 'button', class: 'pill-btn danger', onclick: () => remove() }, '确认删除登记'))));
          cancel.focus({ preventScroll: true });
          return;
        }
        moreBtn = moreButton(`${fw.fw} ${fw.ver} 的更多操作`, `fw-${fw.id}`, () => [
          { label: F.expandedParamId === fw.id ? '收起参数目录' : '查看参数目录', hint: `${fw.known} 项`, verb: 'expand', run: () => toggleParam(fw.id) },
          fw.fw === 'Strata' && { label: '准备新模型', hint: '下载或用本机权重', run: () => { state.pendingPrepare = true; navigateTo('launch', { framework: fw }); } },
          { label: '刷新探测', hint: '会运行一次框架程序', verb: 'refresh', run: () => refreshProbe(fw) },
          { label: '删除登记', danger: true, run: () => {
            const prev = F.confirmDelId; F.confirmDelId = fw.id;
            fwRows.get(prev)?.syncOps(); syncOps();
          } },
        ].filter(Boolean));
        FlowChanges.replaceActions(opSlot, h('div', { class: 'row fw-ops' },
          h('a', { class: 'btn', href: '#/launch', onclick: e => { e.preventDefault(); navigateTo('launch', { framework: fw }); } }, '开启生产'), moreBtn));
        if (refocus) moreBtn.focus({ preventScroll: true });
      }
      function remove() {
        F.confirmDelId = null;
        const all = [...listEl.querySelectorAll('.line-item')], next = all[all.indexOf(el) + 1] || all[all.indexOf(el) - 1];
        const groupEl = el.closest('.fw-group');
        fwRows.delete(fw.id);
        const alone = groupEl.querySelectorAll('.line-item').length === 1;
        FlowChanges.fade(alone ? groupEl : el);
        // 同组的行和后面的分组分别补位，组里的行跟着分组走，不重复位移。
        const rest = [...groupEl.querySelectorAll('.line-item'), ...listEl.children].filter(node => node !== el && node !== groupEl);
        FlowChanges.resize(listEl, () => Kit.flipY(rest, () => (alone ? groupEl : el).remove(), FlowChanges.TURN_MS));
        (next?.querySelector('.op-slot a') || acquireBtn).focus({ preventScroll: true });
        showFlashNotice(`演示中已删除 ${fw.fw} ${fw.ver} 的登记，本机文件保留。`);
      }
      const el = h('div', { class: 'line-item', 'data-fw-id': fw.id }, h('div', { class: 'line-row' },
        h('div', { class: 'line-main' }, h('div', { class: 'row', style: 'gap:8px' }, h('span', { class: 'line-name' }, fw.ver),
          fw.unk ? h('button', { type: 'button', class: 'badge warn badge-btn', onclick: () => { if (F.expandedParamId !== fw.id) toggleParam(fw.id); } }, `${fw.unk} 项未知参数`) : null),
          h('div', { class: 'line-sub' }, h('span', { class: 'mono' }, fw.path), h('span', null, fw.comp))), opSlot), disc.shell);
      const ref = { fw, el, disc, syncOps, more: () => moreBtn };
      fwRows.set(fw.id, ref);
      syncOps();
      return el;
    }
    const groups = [...new Set(list.map(v => v.fw))];
    const listEl = h('div', { class: 'fw-groups' }, groups.map(name => h('section', { class: 'fw-group', 'aria-label': name },
      h('h2', null, name), h('div', { class: 'line-list' }, list.filter(v => v.fw === name).map(makeRow)))));
    function toggleParam(id) {
      F.expandedParamId = F.expandedParamId === id ? null : id;
      for (const [k, ref] of fwRows) ref.disc.setOpen(k === F.expandedParamId, ref.more());
    }

    /* ---------- 获取新版本 ---------- */
    const tabOrder = ['download', 'scan', 'manual'];
    const tabBtns = new Map();
    const tabsBar = h('div', { class: 'tabs-bar', role: 'tablist', 'aria-label': '获取方式' }, [['download', '在线安装'], ['scan', '扫描本机'], ['manual', '手工登记']].map(([id, label]) => {
      const btn = h('button', { type: 'button', role: 'tab', class: 'tab-btn', 'aria-selected': String(F.tab === id), onclick: () => switchTab(id) }, label);
      tabBtns.set(id, btn);
      return btn;
    }));
    const tabsGlider = Kit.glider(tabsBar, { axis: 'x', duration: FlowChanges.TURN_MS });

    const customConfirmChk = h('input', { type: 'checkbox', checked: F.confirmCustom, onchange: e => { F.confirmCustom = e.target.checked; syncDlControls(); } });
    function resetRisk() { F.confirmCustom = customConfirmChk.checked = false; }
    const customUrlInput = h('input', { id: 'fw-cust-url', class: 'input mono', type: 'url', value: F.customUrl,
      oninput: e => { F.customUrl = e.target.value; resetRisk(); state.dirty = true; syncDlControls(); } });
    // 自定义包源没有官方校验，地址一改就要重新确认。
    const customBox = h('div', { class: 'stack-sm custom-box' },
      h('div', { class: 'field' }, h('label', { for: 'fw-cust-url' }, '自定义 HTTPS 索引地址'), customUrlInput),
      h('label', { class: 'check-row' }, customConfirmChk, '我已核对这个地址，知道它不受官方校验保护'));
    const dlIdxSelect = h('select', { id: 'fw-dl-idx', class: 'select', value: F.indexPreset, onchange: e => { F.indexPreset = e.target.value; resetRisk(); syncDlControls(); } },
      h('option', { value: 'official' }, '官方源'), h('option', { value: 'tuna' }, '清华镜像'), h('option', { value: 'custom' }, '自定义地址'));
    const idxField = h('div', { class: 'field' }, h('label', { for: 'fw-dl-idx' }, 'Python 包来源'), dlIdxSelect);
    const dlHint = h('p', { class: 'field-hint', style: 'margin:0' });
    // llama.cpp 和 Strata 直接下载 GitHub 上的程序包，其余靠 uv。
    const isPacked = fw => fw === 'llama.cpp' || fw === 'strata';
    const NEW_VER = { 'llama.cpp': 'b13360', strata: '0.2.42', sglang: '0.5.9', ktransformers: '0.7.3', vllm: '0.35.0' };
    const dlSubmitBtn = h('button', { type: 'button', class: 'btn primary', onclick: () => {
      const name = versions.find(v => v.fw.toLowerCase() === F.dlFw).fw;
      const isPy = !isPacked(F.dlFw), source = !isPy ? 'GitHub' : F.indexPreset === 'tuna' ? '清华镜像' : F.indexPreset === 'custom' ? new URL(F.customUrl).origin : '官方源';
      if (!tasks.install({ fw: F.dlFw, name, ver: NEW_VER[F.dlFw], source }, .65)) return;
      setAcquire(false);
      state.dirty = false;
      stashDraft();
      showFlashNotice(`已开始安装 ${name} ${NEW_VER[F.dlFw]}。`);
    } });
    function syncDlControls() {
      const isPy = !isPacked(F.dlFw), custom = isPy && F.indexPreset === 'custom';
      if (customBox.hidden === custom || idxField.hidden === isPy) {
        const added = [custom && customBox.hidden && customBox, isPy && idxField.hidden && idxField].filter(Boolean);
        FlowChanges.resize(paneDownload, () => { customBox.hidden = !custom; idxField.hidden = !isPy; });
        for (const node of added) FlowChanges.appear(node, 0, -6);
      }
      let valid = false;
      try { const url = new URL(F.customUrl); valid = url.protocol === 'https:' && !url.username && !url.password; } catch {}
      customUrlInput.setCustomValidity(valid ? '' : '请输入不含账号密码的 HTTPS 地址');
      dlSubmitBtn.disabled = isPy && (uvMissing || (custom && (!F.confirmCustom || !valid)));
      text(dlSubmitBtn, `安装 ${NEW_VER[F.dlFw]}`);
      text(dlHint, isPy ? '用 uv 装进独立的虚拟环境，不影响系统里的 Python。' : F.dlFw === 'strata' ? '下载控制包和引擎包，共约 690 MiB，按 SHA-256 校验后解压。自带 Python，不用装 uv。' : '下载官方程序包，按 SHA-256 校验后解压。');
    }
    const paneDownload = h('div', { class: 'stack' },
      h('div', { class: 'field-grid' },
        h('div', { class: 'field' }, h('label', { for: 'fw-dl-sel' }, '推理框架'),
          h('select', { id: 'fw-dl-sel', class: 'select', value: F.dlFw, onchange: e => { F.dlFw = e.target.value; resetRisk(); syncDlControls(); } },
            [['llama.cpp', 'llama.cpp'], ['vllm', 'vLLM'], ['sglang', 'SGLang'], ['ktransformers', 'KTransformers'], ['strata', 'Strata']].map(([v, l]) => h('option', { value: v }, l)))),
        idxField),
      uvMissing ? h('div', { class: 'banner warn' }, h('div', { class: 'banner-title' }, '本机没有可用的 uv 或 Python'),
        h('div', { class: 'banner-body' }, 'SGLang、KTransformers 和 vLLM 要靠 uv 安装，装好 uv 后再来。llama.cpp、Strata 和手工登记不受影响。')) : null,
      customBox, h('div', { class: 'row' }, dlSubmitBtn, dlHint));
    const paneScan = h('div', { class: 'stack' }, h('p', { class: 'page-sub' }, '只查看常见安装位置和正在运行的进程，不运行找到的程序。登记时才会运行它读取版本和参数。'),
      h('div', { class: 'row' }, h('button', { 'data-verb': 'refresh', type: 'button', class: 'btn primary', onclick: () => showFlashNotice('扫描完成，找到 1 个可以登记的虚拟环境。') }, '开始扫描')));
    const manualIn = (id, key, label, placeholder) => h('div', { class: 'field' }, h('label', { for: id }, label),
      h('input', { id, class: 'input mono', value: F[key], placeholder, oninput: e => { F[key] = e.target.value; state.dirty = true; manualBtn.disabled = !F.manualBin.trim(); } }));
    const manualBtn = h('button', { type: 'button', class: 'btn primary', disabled: !F.manualBin.trim(), onclick: () => { state.dirty = false; stashDraft(); showFlashNotice('演示中已登记并完成探测。'); } }, '登记');
    const paneManual = h('div', { class: 'stack' }, h('div', { class: 'field-grid' },
      manualIn('fw-man-bin', 'manualBin', '程序或虚拟环境目录', '/opt/llama-b13350/llama-server'),
      manualIn('fw-man-lib', 'manualLib', '附加动态库目录，可以不填', '/usr/local/cuda/lib64')), h('div', { class: 'row' }, manualBtn));
    const panes = new Map([['download', paneDownload], ['scan', paneScan], ['manual', paneManual]]), tabPages = FlowChanges.pager(panes);
    const paneHost = h('div', { class: 'acquire-panes' }, paneDownload, paneScan, paneManual);
    tabsBar.addEventListener('keydown', e => {
      const index = tabOrder.indexOf(F.tab);
      const next = { Home: 0, End: 2, ArrowLeft: (index + 2) % 3, ArrowRight: (index + 1) % 3 }[e.key];
      if (next === undefined) return;
      e.preventDefault();
      const tab = tabBtns.get(tabOrder[next]);
      tab.focus({ preventScroll: true });
      tab.click();
    });
    function switchTab(nextId, immediate = false) {
      const prevIdx = tabOrder.indexOf(F.tab), nextIdx = tabOrder.indexOf(nextId);
      F.tab = nextId;
      for (const [id, b] of tabBtns) b.setAttribute('aria-selected', String(id === nextId));
      for (const [id, b] of tabBtns) b.tabIndex = id === nextId ? 0 : -1;
      const show = () => tabPages.show(nextId, { dir: Math.sign(nextIdx - prevIdx), row: true, immediate, lead: () => tabsGlider.moveTo(tabBtns.get(nextId), immediate) });
      if (immediate) show(); else FlowChanges.resize(paneHost, show, FlowChanges.TURN_MS);
    }

    /* 安装位置放在获取面板底部，平时只占一行。 */
    const dirInput = h('input', { id: 'fw-dir-in', class: 'input mono', value: F.fwDir, 'aria-label': '框架目录', oninput: () => { dirSave.disabled = dirInput.value.trim() === F.fwDir || !dirInput.value.trim().startsWith('/'); } });
    const dirSave = h('button', { type: 'button', class: 'btn', disabled: true, onclick: () => {
      const before = F.fwDir;
      const apply = dir => { F.fwDir = dirInput.value = dir; dirSave.disabled = true; text(dirFold.sum, dir); if (!state.dirty) stashDraft(); };
      apply(dirInput.value.trim());
      dirFold.setOpen(false);
      showFlashNotice('框架目录已修改，只影响以后安装的版本。', 'good', { undo: () => apply(before) });
    } }, '保存目录');
    const dirFold = createFold({ title: '安装到', content: h('div', { class: 'fold-body dir-form' }, dirInput, dirSave,
      h('button', { 'data-verb': 'refresh', type: 'button', class: 'btn ghost', onclick: () => { dirInput.value = example.frameworks.fwDir; dirInput.dispatchEvent(new Event('input')); } }, '恢复默认')) });
    text(dirFold.sum, F.fwDir);
    dirFold.sum.classList.add('mono');
    const acquireBox = h('section', { class: 'acquire-box', 'aria-label': '获取新版本' }, tabsBar, paneHost, h('div', { class: 'acquire-foot' }, dirFold.el));
    const acquireDisc = createDisclosure(h('div', { style: 'padding-bottom:28px' }, acquireBox), F.acquireOpen);
    const acquireBtn = h('button', { type: 'button', 'aria-expanded': String(F.acquireOpen), onclick: () => setAcquire(!F.acquireOpen) });
    function setAcquire(open) {
      F.acquireOpen = open;
      acquireBtn.className = `btn${open ? '' : ' primary'}`;
      acquireBtn.setAttribute('aria-expanded', String(open));
      text(acquireBtn, open ? '收起' : '获取新版本');
      acquireDisc.setOpen(open, acquireBtn);
      if (open && el?.isConnected) requestAnimationFrame(() => tabsGlider.moveTo(tabBtns.get(F.tab), true));
    }

    /* ---------- 安装任务，一行一个，实现在 tasks.js ---------- */
    const KT = { fw: 'ktransformers', name: 'KTransformers', ver: '0.7.3' };
    const KT_ERROR = "安装后的框架版本探测失败：KTransformers 没能列出启动参数：exit status 1，ModuleNotFoundError: No module named 'remote_pdb'";
    const yesterday = new Date(Date.now() - 15 * 3600e3);
    const tasks = FlowTasks.create({ createFold, notify: showFlashNotice, onDone: addVersion });
    const vllmDown = { fw: 'vllm', name: 'vLLM', ver: '0.8.5', stage: 'down', done: 57, left: 9, mib: 3584 };
    const llamaDown = { fw: 'llama.cpp', name: 'llama.cpp', ver: 'b13350', source: 'GitHub', stage: 'bytes', got: 428, total: 760 };
    const ktFailed = { ...KT, stage: 'failed', at: yesterday, error: KT_ERROR };
    // 从早到晚排，页面上新的在前。
    tasks.load({
      empty: [],
      install_play: [ktFailed, vllmDown, llamaDown],
      install_states: [
        { fw: 'vllm', name: 'vLLM', ver: '0.8.4', stage: 'completed', earlier: true },
        { ...ktFailed, ver: '0.7.2', earlier: true },
        { fw: 'vllm', name: 'vLLM', ver: '0.34.1', stage: 'failed', at: yesterday, cleanup: true, source: 'https://index.example.org', error: 'uv pip 执行失败：exit status 2，error: Failed to write to `/var/lib/local-llm-monitor/frameworks/vllm-0.34.1-5OM63DILERRGODZHEEFGL5N35H/venv/lib/python3.12/site-packages/torch/lib/libtorch_cuda.so` cause: No space left on device (os error 28)' },
        ktFailed,
        { fw: 'sglang', name: 'SGLang', ver: '0.5.6', stage: 'cancelled' },
        { fw: 'sglang', name: 'SGLang', ver: '0.5.7', stage: 'completed' },
        { fw: 'sglang', name: 'SGLang', ver: '0.5.8', stage: 'cancelling' },
        { fw: 'vllm', name: 'vLLM', ver: '0.34.2', stage: 'register' },
        { fw: 'vllm', name: 'vLLM', ver: '0.34.3', stage: 'install' },
        { ...KT, ver: '0.7.3.post1', source: '清华镜像', stage: 'down', done: 60, left: 3, mib: 2099, idle: 4, used: 110 },
        { ...KT, ver: '0.7.4', stage: 'down', done: 60, left: 3, mib: 2099, idle: 4 },
        vllmDown,
        { fw: 'vllm', name: 'vLLM', ver: '0.35.0', stage: 'resolve' },
        { fw: 'vllm', name: 'vLLM', ver: '0.35.1', stage: 'venv' },
        { fw: 'sglang', name: 'SGLang', ver: '0.5.9', stage: 'queued' },
        llamaDown,
      ],
    }[sc] || [{ fw: 'vllm', name: 'vLLM', ver: '0.8.4', stage: 'completed', earlier: true }, { fw: 'sglang', name: 'SGLang', ver: '0.4.8', stage: 'cancelled', cleanup: true }, vllmDown, llamaDown]);
    const demoButton = (label, run) => h('button', { type: 'button', class: 'btn sm', onclick: run }, label);
    const playRow = sc !== 'install_play' ? null : h('div', { class: 'row demo-row task-demo' }, h('span', { class: 'soft' }, '演示'),
      demoButton('安装 KTransformers 0.7.3', () => tasks.install({ ...KT, source: '官方源' })),
      demoButton('让它失败', () => { if (!tasks.fail('ktransformers', KT_ERROR)) showFlashNotice('KTransformers 没有在安装。'); }),
      demoButton('从头来', () => applyScene('frameworks', 'install_play', { sample: true })));
    // 装好的版本读到以后插到同组最前面，等原来的首行让开再显出来。
    function addVersion(task) {
      if ([...fwRows.values()].some(row => row.fw.fw === task.name && row.fw.ver === task.ver)) return;
      const row = makeRow({ id: `fw-new-${task.fw}-${task.ver}`, fw: task.name, ver: task.ver, comp: task.source, known: 96, unk: 0,
        path: `/var/lib/local-llm-monitor/frameworks/${task.fw}-${task.ver}` });
      let group = [...listEl.children].find(node => node.getAttribute('aria-label') === task.name);
      if (!group) {
        group = h('section', { class: 'fw-group', 'aria-label': task.name }, h('h2', null, task.name), h('div', { class: 'line-list' }, row));
        FlowChanges.resize(listEl, () => listEl.append(group));
        FlowChanges.arrive(group, 0, 0);
        return;
      }
      const rest = [...group.querySelectorAll('.line-item'), ...listEl.children].filter(node => node !== group);
      FlowChanges.resize(listEl, () => Kit.flipY(rest, () => group.querySelector('.line-list').prepend(row), FlowChanges.TURN_MS));
      FlowChanges.arrive(row, 0, 0);
    }

    /* ---------- 刷新探测的差异 ---------- */
    const probeDisc = createDisclosure(h('div', { style: 'padding-bottom:20px' }, h('div', { class: 'banner warn' }, h('div', { class: 'banner-title' }, 'llama.cpp b13302 的参数有变化'),
      h('div', { class: 'banner-body' }, '多了 --reasoning-budget，少了 --old-rope-flag。生产实例 chatbot 用的就是这个版本，改它的参数前请先核对。'))), sc === 'refresh_diff');
    function refreshProbe(fw) {
      if (fw.id === 'fw-1' && !probeDisc.isOpen()) {
        state.scene = 'refresh_diff';
        syncAddress(); syncDemoBarActive();
        probeDisc.setOpen(true);
      } else showFlashNotice(`${fw.fw} ${fw.ver} 探测完成，参数目录没有变化。`);
    }

    let el = null;
    setAcquire(F.acquireOpen);
    el = h('div', { class: 'frameworks' },
      h('div', { class: 'page-head' }, h('div', { class: 'page-head-main' }, h('h1', null, '框架版本'),
        isEmpty ? h('p', { class: 'page-sub' }, '本机还没有登记框架版本。先装一个，或者登记已有的。') : null), h('div', { class: 'page-actions' }, isEmpty ? null : acquireBtn)),
      acquireDisc.shell, probeDisc.shell, tasks.el, playRow, listEl);
    syncDlControls();
    queueMicrotask(() => switchTab(F.tab, true));

    return { el, cleanup() { tasks.destroy(); tabsGlider.destroy(); tabPages.destroy(); } };
  }

  /* ========================================================================
   * 视图 5：本机与设置
   * 一次只看一个分区。开关拨动即生效并可撤销，文字和顺序改了才升起保存条。
   * ======================================================================== */
  function mountSettingsView() {
    const S = state.settings;
    const stale = state.scene === 'stale';
    const sections = [['hardware', '硬件与显卡'], ['models', '模型目录'], ['autostart', '开机自启'], ['charts', '看板显示'], ['entry', '统一端口'], ['api', '管理 API'], ['remote', '远程访问']];
    const order = sections.map(([id]) => id);
    // 访问令牌并入远程访问，旧地址里的 tokens 继续可用。
    const sectionOf = anchor => anchor === 'tokens' ? 'remote' : order.includes(anchor) ? anchor : 'hardware';
    let current = sectionOf(state.settingsAnchor);

    /* ---------- 草稿：每个分区各自记录，切换不丢 ---------- */
    const dirty = new Set();
    function mark(id, on) {
      if (on) dirty.add(id); else dirty.delete(id);
      state.dirty = dirty.size > 0;
      secLinks.get(id).classList.toggle('has-draft', on);
    }
    // 已经生效的值同时写进离开页面时的还原点，否则放弃别处草稿会把它一起退回去。
    function commit(...keys) { for (const key of keys) entryDraft[key] = structuredClone(S[key]); }
    function toggle(apply, message, ...keys) {
      apply(); commit(...keys);
      showFlashNotice(message, 'good', { undo: () => { apply(); commit(...keys); } });
    }
    const switchBtn = (label, on, onclick) => h('button', { type: 'button', role: 'switch', class: 'switch-btn', 'aria-checked': String(on), 'aria-label': label, onclick });
    const field = (label, control, hint) => h('div', { class: 'field' }, h('label', { for: control.id }, label), control, hint ? h('span', { class: 'field-hint' }, hint) : null);

    /* ---------- 目录：桌面竖排，窄屏变成横向标签 ---------- */
    const secLinks = new Map();
    const navEl = h('nav', { class: 'settings-nav', 'aria-label': '设置分区' }, sections.map(([id, label]) => {
      const link = h('a', { href: `#/settings#${id}`, onclick: e => { e.preventDefault(); if (keys.hold()) keys.hold().ask(); else showSection(id); } }, h('span', null, label));
      secLinks.set(id, link);
      return link;
    }));
    const narrow = matchMedia('(max-width: 1179px)');
    let secGlider;
    function mountGlider() {
      secGlider?.destroy();
      secGlider = Kit.glider(navEl, { axis: narrow.matches ? 'x' : 'y', duration: FlowChanges.TURN_MS });
      secGlider.moveTo(secLinks.get(current), true);
    }
    const panels = new Map(), pages = FlowChanges.pager(panels);
    function syncNav() { for (const [id, link] of secLinks) set(link, { 'aria-current': id === current ? 'location' : null }); }
    function showSection(id, immediate = false) {
      const dir = Math.sign(order.indexOf(id) - order.indexOf(current)), row = narrow.matches;
      if (!dir && !immediate) return;
      current = state.settingsAnchor = id;
      syncNav();
      const link = secLinks.get(id), x0 = navEl.scrollLeft;
      const x1 = clamp(link.offsetLeft + link.offsetWidth / 2 - navEl.clientWidth / 2, 0, navEl.scrollWidth - navEl.clientWidth);
      pages.show(id, { dir, row, immediate,
        lead: () => secGlider?.moveTo(link, immediate),
        relayout() {
          const top = navEl.closest('.settings-layout').getBoundingClientRect().top + scrollY - shell.topbar.offsetHeight - 24;
          if (dir && scrollY > top) scrollTo(0, Math.max(0, top));
        },
        // 横向标签放不下时，标签栏也按同一进度滚过去。
        follow: q => { if (row) navEl.scrollLeft = x0 + (x1 - x0) * q; } });
      document.documentElement.style.setProperty('--save-bar-h', '0px');
      ({ autostart: orderBar, entry: entryPart, api: keysPart, remote: remoteBar })[id]?.room();
      syncAddress();
    }

    /* ---------- 硬件与显卡 ---------- */
    const gpus = [
      { id: 'gpu-0', idx: 0, name: 'NVIDIA RTX 4090', bus: '0000:01:00.0', used: 18.4, total: 24.0, temp: 62, watt: 218, procs: [
        { pid: 4201, name: 'llama-server', type: '计算', vram: '10.80 GiB', owner: 'chatbot' },
        { pid: 4912, name: 'python3', type: '计算', vram: '7.20 GiB', owner: 'coder-32b' },
        { pid: 1022, name: 'gnome-shell', type: '图形', vram: '320 MiB' },
      ] },
      { id: 'gpu-1', idx: 1, name: 'NVIDIA RTX 4090', bus: '0000:02:00.0', used: 11.2, total: 24.0, temp: 53, watt: 145, procs: [{ pid: 4912, name: 'python3', type: '计算', vram: '11.20 GiB', owner: 'coder-32b' }] },
      { id: 'gpu-2', idx: 2, name: 'NVIDIA RTX 4090', bus: '0000:81:00.0', used: 0.4, total: 24.0, temp: 34, watt: 24, procs: [] },
      { id: 'gpu-3', idx: 3, name: 'NVIDIA RTX 4090', bus: '0000:82:00.0', used: 0.2, total: 24.0, temp: 31, watt: 18, procs: [] },
    ];
    const monCount = h('span', { class: 'soft num' });
    const syncMon = () => text(monCount, `正在监控 ${Object.values(S.gpuMonitored).filter(Boolean).length} / ${gpus.length} 张`);
    function gpuRow(g) {
      const pct = Math.round((g.used / g.total) * 1000) / 10;
      const titleEl = h('strong', null, `GPU ${g.idx}`), subEl = h('span', { class: 'soft' });
      const syncSub = () => text(subEl, S.gpuNotes[g.id] || g.name.replace('NVIDIA ', ''));
      const swBtn = switchBtn(`监控 GPU ${g.idx}`, S.gpuMonitored[g.id], () => toggle(() => {
        S.gpuMonitored[g.id] = !S.gpuMonitored[g.id];
        swBtn.setAttribute('aria-checked', String(S.gpuMonitored[g.id]));
        syncMon();
      }, `${S.gpuMonitored[g.id] ? '已停止' : '已开始'}监控 GPU ${g.idx}，不影响推理框架使用它。`, 'gpuMonitored'));
      // 每张卡各自展开，不收起别的卡，标题不会从鼠标下面移走。
      const expBtn = h('button', { type: 'button', class: 'btn ghost sm', onclick: () => {
        if (!S.openGpus.delete(g.id)) S.openGpus.add(g.id);
        syncOpen();
      } }, ico('chevRight', 13, 'fold-chev'), h('span'));
      const syncOpen = () => {
        const open = S.openGpus.has(g.id);
        set(expBtn, { 'aria-expanded': String(open), 'aria-label': `${open ? '收起' : '展开'} GPU ${g.idx} 的详情` });
        text(expBtn.lastChild, open ? '收起' : '详情');
        drawer.setOpen(open, expBtn);
      };

      const saveNote = h('button', { type: 'button', class: 'btn', onclick: () => {
        const before = S.gpuNotes[g.id];
        const apply = value => { S.gpuNotes[g.id] = S.gpuDraftNotes[g.id] = noteIn.value = value; syncSub(); syncNote(); commit('gpuNotes', 'gpuDraftNotes'); };
        apply(noteIn.value.trim());
        noteIn.focus({ preventScroll: true });
        showFlashNotice(`GPU ${g.idx} 的备注已保存。`, 'good', { undo: () => apply(before) });
      } }, '保存备注');
      const showSave = createPresence(saveNote, { y: 6, outMs: 110 });
      saveNote.hidden = true;
      const syncNote = () => {
        showSaveNow(S.gpuDraftNotes[g.id] !== S.gpuNotes[g.id]);
        mark('hardware', gpus.some(x => S.gpuDraftNotes[x.id] !== S.gpuNotes[x.id]));
      };
      let shown = false;
      function showSaveNow(on) { if (on !== shown) { shown = on; showSave(on); } }
      const noteIn = h('input', { id: `note-${g.id}`, class: 'input', value: S.gpuDraftNotes[g.id], placeholder: '例如 主推理卡', oninput: e => { S.gpuDraftNotes[g.id] = e.target.value; syncNote(); } });

      const procHost = h('div', { class: 'proc-list' });
      const filterSel = h('select', { id: `procs-${g.id}`, class: 'select', value: S.gpuFilter[g.id] || 'all', onchange: e => {
        S.gpuFilter[g.id] = e.target.value; commit('gpuFilter');
        FlowChanges.resize(procHost, syncProcs);
        FlowChanges.appear(procHost.firstElementChild, 0, -4);
      } }, h('option', { value: 'all' }, '全部进程'), h('option', { value: 'compute_managed' }, '计算进程和生产实例'), h('option', { value: 'hide_graphics' }, '不看图形进程'));
      function syncProcs() {
        const filter = S.gpuFilter[g.id] || 'all';
        const rows = g.procs.filter(p => filter === 'all' || (filter === 'hide_graphics' ? p.type !== '图形' : p.type === '计算'));
        if (stale || !rows.length) { procHost.replaceChildren(h('p', { class: 'soft' }, stale ? '显卡数据过期了，先不显示进程。' : g.procs.length ? '这个筛选下没有进程。' : '没有进程占用这张卡。')); return; }
        procHost.replaceChildren(...rows.map(p => h('div', { class: 'proc-row' },
          p.owner ? h('a', { class: 'line-name', href: `#/instances/${p.owner}`, onclick: e => { e.preventDefault(); navigateTo('detail', { instance: p.owner === 'chatbot' ? null : lookupInstance(p.owner) }); } }, shownName(p.owner)) : h('span', null, p.name),
          h('span', { class: 'soft' }, p.owner ? p.name : `${p.type}进程`), h('span', { class: 'soft num' }, `PID ${p.pid}`), h('span', { class: 'num' }, p.vram))));
      }
      const inner = h('div', { class: 'gpu-drawer' },
        h('div', { class: 'note-row' }, field('备注', noteIn), saveNote),
        h('div', { class: 'proc-head' }, h('label', { for: filterSel.id }, '占用显存的进程'), filterSel), procHost,
        h('p', { class: 'field-hint' }, `${g.name} · ${g.bus}`));
      const drawer = createDisclosure(inner, S.openGpus.has(g.id));
      syncOpen();
      syncSub(); syncProcs();
      if (S.gpuDraftNotes[g.id] !== S.gpuNotes[g.id]) { saveNote.hidden = false; shown = true; }
      return h('div', { class: 'gpu-row-wrap', 'data-gpu-id': g.id }, h('div', { class: 'gpu-row' },
        h('div', { class: 'gpu-id' }, titleEl, subEl),
        h('div', { class: 'gpu-mid' }, h('div', { class: `bar-track${stale ? ' stale' : ''}` }, h('div', { class: `bar-fill sampling ${pct > 85 ? 'warn' : 'accent'}`, style: { width: `${pct}%` } })),
          h('div', { class: 'row-between' }, h('span', { class: 'num' }, stale ? `— / ${g.total.toFixed(0)} GiB` : `${g.used.toFixed(1)} / ${g.total.toFixed(0)} GiB`), h('span', { class: 'soft num' }, stale ? '数据已过期' : `${g.temp} °C · ${g.watt} W`))),
        h('div', { class: 'gpu-ops' }, expBtn, h('span', { class: 'switch-wrap' }, h('span', { 'aria-hidden': 'true' }, '监控'), swBtn))), drawer.shell);
    }

    /* ---------- 模型目录 ---------- */
    const dirHost = h('div', { class: 'line-list' });
    function addDirRow(d, before = null) {
      const row = h('div', { class: 'line-item' }, h('div', { class: 'line-row slim' }, h('code', { class: 'mono line-main' }, d),
        h('button', { 'data-verb': 'remove', type: 'button', class: 'btn ghost sm', 'aria-label': `移除 ${d}`, onclick: () => {
          const next = row.nextElementSibling || row.previousElementSibling, at = S.modelDirs.indexOf(d);
          S.modelDirs = S.modelDirs.filter(x => x !== d);
          commit('modelDirs');
          const others = [...dirHost.children].filter(item => item !== row);
          FlowChanges.fade(row);
          FlowChanges.resize(dirHost, () => Kit.flipY(others, () => row.remove(), FlowChanges.TURN_MS));
          (next?.querySelector('button') || dirInput).focus({ preventScroll: true });
          showFlashNotice('已移除这个模型目录，里面的文件不动。', 'good', { undo: () => {
            S.modelDirs.splice(at, 0, d);
            commit('modelDirs');
            FlowChanges.resize(dirHost, () => Kit.flipY([...dirHost.children], () => addDirRow(d, dirHost.children[at]), FlowChanges.TURN_MS));
          } });
        } }, '移除')));
      dirHost.insertBefore(row, before);
      FlowChanges.appear(row, 0, -5);
    }
    const dirInput = h('input', { id: 'm-dir-in', class: 'input mono', value: S.newModelDir, placeholder: '/data/llm-models', 'aria-label': '要添加的模型目录',
      oninput: e => { S.newModelDir = e.target.value; e.target.setCustomValidity(''); addDirBtn.disabled = !S.newModelDir.trim(); mark('models', !!S.newModelDir.trim()); },
      onkeydown: e => { if (e.key === 'Enter' && !addDirBtn.disabled) { e.preventDefault(); addDirBtn.click(); } } });
    const addDirBtn = h('button', { 'data-verb': 'add', type: 'button', class: 'btn', disabled: !S.newModelDir.trim(), onclick: () => {
      const dir = S.newModelDir.trim();
      dirInput.setCustomValidity(!dir.startsWith('/') ? '请输入本机绝对路径。' : S.modelDirs.includes(dir) ? '已经登记过这个目录。' : '');
      if (!dirInput.reportValidity()) return;
      S.modelDirs.push(dir);
      S.newModelDir = dirInput.value = '';
      addDirBtn.disabled = true;
      mark('models', false); commit('modelDirs', 'newModelDir');
      FlowChanges.resize(dirHost, () => addDirRow(dir));
      dirInput.focus({ preventScroll: true });
    } }, '添加目录');
    for (const d of S.modelDirs) addDirRow(d);
    const modelRows = [...MODELS.map(m => ({ ...m, main: true })), ...COMPANIONS].map(m => h('div', { class: 'line-item' }, h('div', { class: 'line-row' },
      h('div', { class: 'line-main' }, h('span', { class: 'line-name' }, fileName(m.path)), h('div', { class: 'line-sub' }, h('span', null, m.size), h('span', { class: 'mono' }, m.path.slice(0, m.path.lastIndexOf('/'))))),
      m.main ? h('button', { 'data-verb': 'link', type: 'button', class: 'btn', onclick: () => navigateTo('launch', { model: m.path }) }, '开启生产') : h('span', { class: 'soft line-end' }, '配套权重'))));

    /* ---------- 开机自启：开关单条生效，顺序调完一起保存 ---------- */
    const autoList = h('div', { class: 'line-list auto-list' });
    const autoRefs = new Map();
    const savedOrder = () => entryDraft.autostartList.map(x => x.id);
    function autoRow(item) {
      let ref = autoRefs.get(item.id);
      if (ref) return ref;
      const rank = h('span', { class: 'auto-rank num' });
      const sw = switchBtn(`${shownName(item.id)} 开机自启`, item.enabled, () => {
        const on = !item.enabled;
        const apply = value => () => {
          const live = S.autostartList.find(x => x.id === item.id), saved = entryDraft.autostartList.find(x => x.id === item.id);
          live.enabled = value; if (saved) saved.enabled = value;
          syncAuto();
        };
        apply(on)();
        showFlashNotice(`${shownName(item.id)} ${on ? '以后随本机启动' : '不再随本机启动'}。`, 'good', { undo: apply(!on) });
      });
      const move = (dir, label, icon, verb) => h('button', { 'data-verb': verb, type: 'button', class: 'icon-btn sm', 'aria-label': `${label} ${shownName(item.id)}`, title: label, onclick: () => moveAuto(item.id, dir) }, ico(icon, 15));
      const up = move(-1, '上移', 'up', 'up'), down = move(1, '下移', 'down', 'down');
      const row = h('div', { class: `line-item${state.autostartHighlightId === item.id ? ' is-targeted' : ''}`, 'data-inst-id': item.id }, h('div', { class: 'line-row slim' }, rank,
        h('div', { class: 'line-main' }, h('span', { class: 'line-name' }, shownName(item.id))), h('div', { class: 'auto-move' }, up, down), sw));
      ref = { row, rank, sw, up, down };
      autoRefs.set(item.id, ref);
      return ref;
    }
    function syncAuto() {
      let rank = 0;
      S.autostartList.forEach((item, idx) => {
        const ref = autoRow(item);
        text(ref.rank, item.enabled ? String(++rank) : '—');
        ref.row.classList.toggle('is-off', !item.enabled);
        ref.sw.setAttribute('aria-checked', String(item.enabled));
        ref.up.disabled = idx === 0;
        ref.down.disabled = idx === S.autostartList.length - 1;
        if (autoList.children[idx] !== ref.row) autoList.insertBefore(ref.row, autoList.children[idx] || null);
      });
    }
    function moveAuto(id, dir) {
      const arr = S.autostartList, idx = arr.findIndex(x => x.id === id), next = idx + dir;
      if (idx < 0 || next < 0 || next >= arr.length) return;
      const ref = autoRow(arr[idx]);
      Kit.flipY(arr.map(x => autoRow(x).row), () => { [arr[idx], arr[next]] = [arr[next], arr[idx]]; syncAuto(); }, FlowChanges.TURN_MS, { activeEl: ref.row });
      // 焦点跟着被移动的实例，到头时换到同一行还能点的按钮。
      const [want, other] = dir < 0 ? [ref.up, ref.down] : [ref.down, ref.up];
      (want.disabled ? other : want).focus({ preventScroll: true });
      orderBar.refresh();
    }
    const orderBar = createSaveBar('未保存的启动顺序');
    const sameOrder = () => savedOrder().join() === S.autostartList.filter(x => savedOrder().includes(x.id)).map(x => x.id).join();
    orderBar.refresh = () => {
      const changed = !sameOrder();
      mark('autostart', changed);
      if (changed) orderBar.show(['启动顺序已调整'], () => [
        h('button', { 'data-verb': 'cancel', type: 'button', class: 'btn ghost', onclick: () => {
          const ids = savedOrder(), rows = S.autostartList.map(x => autoRow(x).row);
          Kit.flipY(rows, () => { S.autostartList.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)); syncAuto(); }, FlowChanges.TURN_MS);
          autoList.querySelector('button:not(:disabled)').focus({ preventScroll: true });
          orderBar.refresh();
        } }, '放弃'),
        h('button', { type: 'button', class: 'btn primary', onclick: () => {
          commit('autostartList');
          autoList.querySelector('button:not(:disabled)').focus({ preventScroll: true });
          orderBar.refresh();
          showFlashNotice('启动顺序已保存，下次开机生效。');
        } }, '保存顺序')]);
      else orderBar.hide();
    };

    /* ---------- 看板显示：与正式前端的 13 个图表 ID 一致 ---------- */
    const chartGroups = [
      ['吞吐', [['generation_throughput', '生成吞吐和生成速度'], ['prompt_throughput', '提示处理吞吐']]],
      ['负载', [['requests_processing', '处理中请求'], ['requests_queued', '排队请求'], ['kv_ratio', 'KV 缓存占用']]],
      ['延迟', [['ttft', '首 token 延迟'], ['itl', 'token 间隔']]],
      ['资源', [['vram', '显存'], ['memory', '内存'], ['cpu', 'CPU 占用'], ['gpu', 'GPU 利用率'], ['power', '功耗'], ['temp', '温度']]],
    ];
    const chartSwitches = new Map();
    const showAllBtn = h('button', { type: 'button', class: 'btn ghost sm', onclick: () => {
      const before = [...S.hiddenCharts];
      const apply = hidden => { S.hiddenCharts = new Set(hidden); commit('hiddenCharts'); syncCharts(); };
      apply([]);
      showFlashNotice('全部图表都会显示。', 'good', { undo: () => apply(before) });
    } }, '全部显示');
    function syncCharts() {
      for (const [id, sw] of chartSwitches) sw.setAttribute('aria-checked', String(!S.hiddenCharts.has(id)));
      if (showAllBtn.contains(document.activeElement) && !S.hiddenCharts.size) chartSwitches.values().next().value.focus({ preventScroll: true });
      showAllBtn.hidden = !S.hiddenCharts.size;
    }
    const chartRow = ([id, label]) => {
      const sw = switchBtn(`显示${label}`, !S.hiddenCharts.has(id), () => {
        const hiding = !S.hiddenCharts.has(id);
        toggle(() => { if (!S.hiddenCharts.delete(id)) S.hiddenCharts.add(id); syncCharts(); }, `看板${hiding ? '不再显示' : '会显示'}${label}。`, 'hiddenCharts');
      });
      chartSwitches.set(id, sw);
      return h('div', { class: 'toggle-row' }, h('span', null, label), sw);
    };

    /* ---------- 远程访问 ---------- */
    const REMOTE = { remoteEnabled: '开关', remoteListen: '监听地址', remoteHosts: '允许的 Host', tlsCert: 'TLS 证书', tlsKey: 'TLS 私钥' };
    const remoteInputs = {};
    const remoteIn = (key, props) => remoteInputs[key] = h('input', { id: `r-${key}`, class: 'input mono', value: S[key], ...props, oninput: e => { S[key] = e.target.value; remoteBar.refresh(); } });
    remoteInputs.remoteHosts = h('textarea', { id: 'r-hosts', class: 'textarea', value: S.remoteHosts, oninput: e => { S.remoteHosts = e.target.value; remoteBar.refresh(); } });
    remoteInputs.remoteEnabled = h('input', { type: 'checkbox', checked: S.remoteEnabled, onchange: e => { S.remoteEnabled = e.target.checked; remoteBar.refresh(); } });
    const remoteBar = createSaveBar('未保存的远程访问配置');
    remoteBar.refresh = () => {
      const changed = Object.keys(REMOTE).filter(key => S[key] !== entryDraft[key]);
      mark('remote', changed.length > 0);
      if (changed.length) remoteBar.show([changed.map(key => REMOTE[key]).join('、')], () => [
        h('button', { 'data-verb': 'cancel', type: 'button', class: 'btn ghost', onclick: () => {
          for (const key of Object.keys(REMOTE)) S[key] = entryDraft[key];
          for (const [key, input] of Object.entries(remoteInputs)) if (key === 'remoteEnabled') input.checked = S[key]; else input.value = S[key];
          remoteInputs.remoteListen.focus({ preventScroll: true });
          remoteBar.refresh();
        } }, '放弃'),
        h('button', { type: 'button', class: 'btn primary', onclick: () => openModal({
          title: '应用远程访问配置？',
          body: h('p', { style: 'margin:0' }, S.remoteEnabled ? '你正从远程访问。监听地址一变，这个页面会断开，要用新地址重新登录。' : '你正从远程访问。关闭后这个页面会立刻断开，只能在本机用命令行重新打开。'),
          confirmLabel: '应用配置', confirmCls: 'btn danger-solid',
          onConfirm: () => { commit(...Object.keys(REMOTE)); remoteBar.refresh(); showFlashNotice('演示中已保存远程访问配置。'); },
        }) }, '应用配置')]);
      else remoteBar.hide();
    };
    const token = (who, effect, done) => h('div', { class: 'line-item' }, h('div', { class: 'line-row' }, h('div', { class: 'line-main' }, h('span', { class: 'line-name' }, `${who}访问令牌`), h('div', { class: 'line-sub' }, effect)),
      h('button', { type: 'button', class: 'btn danger', onclick: () => openModal({
        title: `重置${who}访问令牌？`, body: h('p', { style: 'margin:0' }, `${effect}新令牌只写进本机文件，网页上不显示。`),
        confirmLabel: `确认重置${who}令牌`, confirmCls: 'btn danger-solid', onConfirm: () => showFlashNotice(done),
      }) }, '重置')));

    const entryPart = entry.section(state.scene, { onDirty: on => mark('entry', on), demo: state.scene === 'entry_list' && !nodemo });
    const keysPart = keys.section(state.scene, { onDirty: on => mark('api', on), demo: state.scene === 'keys_list' && !nodemo });

    /* ---------- 组装 ---------- */
    const head = (title, ...extra) => h('div', { class: 'pick-head' }, h('h2', null, title), extra);
    const part = (id, label, ...kids) => { const el = h('section', { id: `sec-${id}`, class: 'settings-panel', 'aria-label': label, hidden: id !== current }, kids); panels.set(id, el); return el; };
    const body = h('div', { class: 'settings-body' },
      part('hardware', '硬件与显卡', head('硬件与显卡', monCount),
        stale ? h('div', { class: 'banner warn', style: 'margin-bottom:16px' }, h('div', { class: 'banner-head' }, h('div', { class: 'banner-body' }, '显卡超过 6 秒没有新数据，读数和进程先不显示。备注和监控开关还能改。'),
          h('button', { 'data-verb': 'refresh', type: 'button', class: 'btn', onclick: () => { applyScene('settings', 'normal'); showFlashNotice('显卡数据已恢复。'); } }, '重新读取'))) : null,
        h('div', { class: 'gpu-list' }, gpus.map(gpuRow)),
        h('div', { class: 'host-line' }, h('span', null, 'AMD EPYC 9354P · 32 核 64 线程 · 192 GiB 内存 · Fedora 42'),
          h('button', { 'data-verb': 'refresh', type: 'button', class: 'btn ghost sm', onclick: () => showFlashNotice('已重新探测处理器、内存和系统信息。') }, '重新探测'))),
      part('models', '模型目录', head('模型目录', h('button', { 'data-verb': 'refresh', type: 'button', class: 'btn ghost sm', onclick: () => showFlashNotice(`扫描完成，共 ${MODELS.length} 份主权重、${COMPANIONS.length} 份配套权重。`) }, '重新扫描')),
        dirHost, h('div', { class: 'add-row' }, dirInput, addDirBtn),
        h('div', { class: 'list-group' }, head('找到的模型权重'), h('div', { class: 'line-list' }, modelRows))),
      part('autostart', '开机自启', head('开机自启'), h('p', { class: 'page-sub', style: 'margin-bottom:14px' }, '本机启动时按从上到下的顺序依次启动。'), autoList, orderBar.el),
      part('charts', '看板显示', head('看板显示', showAllBtn), h('div', { class: 'chart-groups' }, chartGroups.map(([title, rows]) => h('div', { class: 'chart-group' }, h('h3', null, title), rows.map(chartRow))))),
      part('entry', '统一端口', entryPart.el),
      part('api', '管理 API', keysPart.el),
      part('remote', '远程访问', head('远程访问', h('button', { type: 'button', class: 'btn ghost sm', 'aria-haspopup': 'dialog', onclick: e => openPopover(e.currentTarget, 'remote-help', '断开后怎么恢复', () => h('div', { class: 'stack-sm' },
        h('strong', null, '断开后怎么恢复'), h('p', { style: 'margin:0;font-size:13.5px' }, '在本机运行下面的命令，换成要监听的地址和端口。'), h('pre', { class: 'well' }, 'local-llm-monitor remote enable --listen <IP:端口>'))) }, '断开后怎么恢复')),
        h('label', { class: 'check-row', style: 'margin-bottom:12px' }, remoteInputs.remoteEnabled, '允许从其他设备打开'),
        h('div', { class: 'field-grid' }, field('监听地址', remoteIn('remoteListen'), '当前是 Tailscale 地址，链路已加密。'), field('允许的 Host，每行一个', remoteInputs.remoteHosts),
          field('TLS 证书', remoteIn('tlsCert', { placeholder: '/etc/llm/tls.crt' }), 'Tailscale 之外的地址必须填证书和私钥。'), field('TLS 私钥', remoteIn('tlsKey', { placeholder: '/etc/llm/tls.key' }), '文件权限须为 0600。')),
        remoteBar.el,
        h('div', { id: 'sec-tokens', class: 'list-group' }, head('访问令牌'), h('div', { class: 'line-list' },
          token('本机', '重置后本机打开的页面全部退出，需要运行 local-llm-monitor open 重新登录。', '演示中已重置本机访问令牌。'),
          token('远程', '重置后其他设备上的页面全部退出，需要在本机运行 local-llm-monitor remote reset-token 取得新令牌。', '演示中已重置远程访问令牌。')),
          h('p', { class: 'field-hint', style: 'margin:12px 0 0' }, '手机和脚本用的密钥在', h('button', { type: 'button', class: 'accent-link', onclick: () => showSection('api') }, '管理 API'), '。'))));
    syncMon(); syncAuto(); syncCharts(); syncNav();

    const el = h('div', null, h('div', { class: 'page-head' }, h('h1', null, '本机与设置')), h('div', { class: 'settings-layout' }, navEl, body));
    narrow.addEventListener('change', mountGlider);
    queueMicrotask(() => {
      if (!el.isConnected) return;
      mountGlider();
      if (narrow.matches) secLinks.get(current).scrollIntoView({ inline: 'center', block: 'nearest' });
      const row = state.autostartHighlightId && autoRefs.get(state.autostartHighlightId)?.row;
      if (row && current === 'autostart') Kit.animate(row, [{ backgroundColor: 'var(--selected-bg)' }, { backgroundColor: 'transparent' }], { duration: 900, easing: FLOW_CSS });
      // 样例切换或重新读取后，还没保存的内容继续标出来。
      orderBar.refresh(); remoteBar.refresh(); entryPart.refresh(); keysPart.refresh();
      mark('models', !!S.newModelDir.trim());
      mark('hardware', gpus.some(g => S.gpuDraftNotes[g.id] !== S.gpuNotes[g.id]));
      if (state.settingsAnchor === 'tokens') el.querySelector('#sec-tokens').scrollIntoView({ block: 'center' });
    });

    return {
      el,
      cleanup() {
        narrow.removeEventListener('change', mountGlider);
        secGlider?.destroy();
        pages.destroy();
        orderBar.destroy(); remoteBar.destroy(); entryPart.destroy(); keysPart.destroy();
      },
    };
  }

  /* ========================================================================
   * 视图 6：远程登录页 (/login) — 固定锚定报错 0ms 不推输入框 + 平滑展开指引
   * ======================================================================== */
  function mountLoginView() {
    const LG = state.login;
    const isErr = state.scene === 'error';
    LG.error = isErr ? '访问令牌无效，请核对后重新输入。' : '';
    LG.helpOpen = isErr;

    const errBanner = h('div', { class: 'banner bad', role: 'alert', hidden: !LG.error }, h('div', { class: 'banner-body' }, LG.error));
    const tokenIn = h('input', {
      id: 'login-token', class: 'input mono', type: 'password', autocomplete: 'off',
      placeholder: '输入任意示例文字',
    });

    const cmds = [
      { label: '在本机打开并自动登录', cmd: 'local-llm-monitor open' },
      { label: '重置远程访问令牌，其他设备要重新登录', cmd: 'local-llm-monitor remote reset-token' },
    ];
    const helpContent = h('div', { class: 'compare-box', style: 'margin-top:8px' },
      h('div', { class: 'stack-sm' },
        h('div', { class: 'soft', style: 'font-size:12.5px' }, '令牌只在生成时显示一次，忘了就在本机重新生成。'),
        ...cmds.map(c => {
          const cpBtn = h('button', { 'data-verb': 'copy',
            type: 'button', class: 'btn sm',
            onclick: () => navigator.clipboard?.writeText(c.cmd).then(() => text(cpBtn, '已复制')).catch(() => text(cpBtn, '请手动复制')),
          }, '复制');
          return h('div', { class: 'stack-xs' }, h('span', { style: 'font-size:12.5px;font-weight:550' }, c.label),
            h('div', { class: 'row-between well', style: 'padding:7px 10px' }, h('code', { class: 'mono' }, c.cmd), cpBtn));
        })));
    const helpDisc = createDisclosure(helpContent, LG.helpOpen);
    const helpBtn = h('button', {
      type: 'button', class: 'btn ghost sm', 'aria-expanded': String(LG.helpOpen),
      onclick: () => { LG.helpOpen = !LG.helpOpen; helpBtn.setAttribute('aria-expanded', String(LG.helpOpen)); helpDisc.setOpen(LG.helpOpen, helpBtn); },
    }, ico('chevRight', 13, 'fold-chev'), '登不进去怎么办');

    const el = h('div', { class: 'login-shell' },
      h('div', { class: 'login-top-tools' },
        FlowTopbar.themeButton('icon-btn', setTheme)),
      h('div', { class: 'login-box' },
        h('div', { class: 'stack-xs' },
          h('div', { class: 'row', style: 'gap:10px' }, brandMark(), h('strong', { style: 'font-size:17px;letter-spacing:-.015em' }, 'local-llm-monitor')),
          h('p', { class: 'page-sub' }, '这是演示页，不会发送或保存输入。请不要填真实的访问令牌。')),
        h('form', {
          class: 'login-surface',
          onsubmit: e => {
            e.preventDefault();
            if (!tokenIn.value.trim()) {
              LG.error = '访问令牌无效，请核对后重新输入。';
              tokenIn.value = '';
              text(errBanner.firstChild, LG.error);
              if (errBanner.hidden) {
                FlowChanges.resize(errBanner.parentElement, () => { errBanner.hidden = false; });
                FlowChanges.appear(errBanner, 0, -6);
              }
              tokenIn.focus();
              return;
            }
            LG.error = ''; tokenIn.value = '';
            mountRoute('launch', 'default');
          },
        },
          h('div', { class: 'field' }, h('label', { for: 'login-token' }, ico('lock', 13), '访问令牌'), tokenIn),
          errBanner,
          h('button', { type: 'submit', class: 'btn primary lg', style: 'width:100%' }, '登录')),
        h('div', null, helpBtn, helpDisc.shell)));

    return { el };
  }

  /* ========== 启动与测试钩子 ========== */
  buildShell();
  const crossPage = new URLSearchParams(location.search).get('from') === 'dashboard';
  mountRoute(state.route, state.scene, { immediate: !crossPage, source: crossPage ? 'dashboard' : null, anchor: init.anchor });
  window.addEventListener('popstate', () => {
    const dest = readRoute();
    const go = () => navigateTo(dest.route, { ...dest, force: true });
    if (keys.hold()) { // 密钥只显示这一次，后退前先问
      syncAddress(true);
      keys.hold().ask(go);
    } else if (state.dirty) {
      syncAddress(true);
      guardLeave(go);
    } else navigateTo(dest.route, { ...dest, fromHistory: true });
  });

  window.__FLOW_SITE__ = {
    state,
    shell,
    navigateTo,
    applyScene,
    setTheme,
    setMotionMode,
    openManualDiffModal,
    closeModal,
    closePopover,
    isModalOpen: () => Boolean(modalState),
    isPopoverOpen: () => Boolean(popState),
    navGlider: () => shell.navGlider,
  };
})();

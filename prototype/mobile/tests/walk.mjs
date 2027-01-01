// 在样式稿页面里运行的脚本，由 verify.mjs 注入。只读状态和位置，数据都是虚构的。

/** 走查共用的小工具，tick 按每秒 60 帧推进测试时钟。 */
function kit() {
  const P = document.querySelector('#phone'), S = App.S, out = []; let passed = 0;
  const shown = el => el && !el.closest('.rest,[hidden],[aria-hidden=true],.swap-ghost') && el.getBoundingClientRect().width > 0 && getComputedStyle(el).visibility !== 'hidden';
  const all = q => [...P.querySelectorAll(q)].filter(shown);
  const tick = (ms = 700) => { const end = performance.now() + ms; while (performance.now() < end - .01) Clock.advanceTo(Math.min(end, performance.now() + 1000 / 60)); };
  const go = (scene, o = {}) => { Clock.reset(scene, { w: 390, fs: 1, theme: 'light', ...o }); tick(500); };
  const find = (q, text) => all(q).find(e => !text || e.textContent.includes(text) || (e.getAttribute('aria-label') || '').includes(text));
  const tap = (q, text, ms) => { const el = find(q, text); if (!el) throw Error(`找不到 ${q}「${text || ''}」`); if (el.closest('[inert]')) tick(300); if (el.disabled) throw Error(`不能点 ${q}「${text || ''}」`); if (el.closest('[inert]')) throw Error(`被锁住 ${q}「${text || ''}」`); el.click(); tick(ms); return el; };
  const type = (q, v) => { const el = typeof q === 'string' ? all(q)[0] : q; if (!el) throw Error('没有输入框 ' + q); el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); tick(60); };
  const has = (text, q) => { const t = q ? all(q).map(e => e.textContent).join('|') : [...P.querySelectorAll('.layer:not(.rest),.dock,.popup,.snack,.bottom')].filter(shown).map(e => e.innerText).join('|'); return t.includes(text); };
  const ok = (v, label, got) => { if (v) passed++; else throw Error(`${label}${got !== undefined ? '，实际 ' + JSON.stringify(got) : ''}`); };
  const test = (name, fn) => { try { fn(); } catch (e) { out.push(`✗ ${name}：${e.message}`); } };
  const heights = q => all(q).map(e => Math.round(e.getBoundingClientRect().height));
  // 逐帧看某个量，返回相邻两帧最大变化占全程的比例
  const film = (read, ms) => { const v = [read()]; const end = performance.now() + ms; while (performance.now() < end) { Clock.frame(); v.push(read()); } const total = Math.max(...v) - Math.min(...v); return { v, worst: total ? Math.max(...v.slice(1).map((x, i) => Math.abs(x - v[i]))) / total : 0 }; };
  Object.assign(window, { P, S, out, shown, all, tick, go, find, tap, type, has, ok, test, heights, film, passed: () => passed });
}

/** 交互走查：每组从一个场景开始，点一遍再看结果。 */
function flows() {
  test('四页切换', () => { go('daily'); for (const [n, k] of [['管理', 'ops'], ['显卡', 'gpu'], ['设置', 'set'], ['看板', 'dash']]) { tap('.tabs button', n); ok(S.tab === k && !App.wipe, '到 ' + n, S.tab); } });
  test('页面顺序', () => { go('alerts'); const l = P.querySelector('.layer:not(.rest)'), at = q => l.querySelector(q)?.getBoundingClientRect().top; const o = ['.mh', '.todo-wrap', '.task-list', '.figs', '.range-seg', '.stream-wrap', '.inst-sec-head', '.insts', '.mboard', '.glance'].map(at); ok(o.every((v, i) => !i || v > o[i - 1]), '看板从上到下', o); });
  test('告警展开', () => { go('alerts'); tap('.todo-more', '另有'); ok(has('coder 在排队') && has('显卡 0 温度') && has('另外'), '其余告警'); tap('.todo-item', '启动失败'); ok(S.detail === 'chatbot', '进详情'); });
  test('任务一行进后台任务', () => { go('alerts'); ok(heights('.task-line')[0] === 48, '一行', heights('.task-line')); tap('.task-line'); ok(S.sub?.kind === 'tasks' && has('最近记录'), '后台任务页'); App.back(); tick(); ok(!S.sub, '返回'); });
  test('筛选和清除', () => { go('daily'); tap('.mblock', 'coder'); ok(S.focusModel === 'coder' && has('只看 coder'), '聚焦'); ok(getComputedStyle(all('.mblock')[1]).boxShadow.includes('2px'), '选中边 2'); tap('.focus-pill'); ok(!S.focusModel, '清除'); });
  test('四个以上第三格', () => { go('seven'); ok(all('.mblock').length === 3, '三格', all('.mblock').length); ok(has('model-7', '.mblock'), '第三格写选中名'); go('six'); ok(has('其余 4 个', '.mblock'), '其余 4 个'); tap('.mblock', '其余'); ok(all('.menu .rm-pick').length === 4, '菜单四项', all('.menu .rm-pick').length); tap('.menu .rm-pick', 'model-5'); ok(S.focusModel === 'model-5' && has('model-5', '.mblock'), '选中其余'); });
  test('筛选区总高不变', () => { const h = ['one', 'two', 'four', 'seven', 'crowd'].map(s => { go(s); return heights('.stream-canvas canvas')[0]; }); ok(new Set(h).size === 1, '高度一致', h); });
  test('行内不重复吞吐', () => { go('six'); const rows = all('.inst').map(e => e.textContent); ok(!rows[0].includes('tok/s') && rows[3].includes('tok/s'), '前两行不写、后面写', rows); });
  test('停止', () => { go('daily'); tap('.inst-ops button', '停止 chatbot'); ok(has('会中断 2 个请求') && has('确认停止'), '确认卡'); tap('.sure button', '取消'); ok(!S.ask, '取消'); tap('.inst-ops button', '停止 chatbot'); tap('.sure button', '确认停止', 1600); ok(App.S.machines[0].insts[0].state === 'stopped', '已停'); ok(heights('.inst')[0] === 60, '行高 60', heights('.inst')); });
  test('停着变运行中行高连续', () => { go('daily'); tap('.inst-open', 'q4-test'); tap('.acts .btn', '启动', 1500); App.back(); tick(); const el = P.querySelector('[data-inst=q4-test]'); const f = film(() => el.getBoundingClientRect().height, 5000); ok(f.v[0] >= 60 && f.v.at(-1) === 72, '到 72', [f.v[0], f.v.at(-1)]); ok(f.worst < .45, '没有跳变', f.worst); });
  test('读不到请求数', () => { go('daily'); S.machines[0].insts[0].proc = null; tap('.inst-ops button', '重启 chatbot'); ok(has('暂时读不到请求数，正在处理和排队的请求都会中断'), '文案'); ok(!find('.sure button', '确认重启').disabled, '仍可确认'); });
  test('指标面板', () => { go('daily'); tap('.pill', '选择指标'); ok(all('.sheet .check-row').length === 13, '13 项', all('.sheet .check-row').length); tap('.sheet .check-row', '功耗'); ok(S.metrics.includes('power'), '马上生效'); tap('.sheet .pill', '全部隐藏'); ok(!S.metrics.length, '全隐藏'); App.back(); tick(); ok(!S.menu && !S.covered && has('指标都隐藏了'), '关闭'); tap('.tabs button', '设置'); tap('.li', '看板指标'); ok(all('.sheet').length === 1, '设置里也能开'); tap('.sheet .icon', '关闭'); ok(S.tab === 'set', '回到设置'); });
  test('展开指标', () => { go('daily'); tap('.mcell', '首 token'); ok(S.expMetric === 'ttft' && has('不含排队'), '展开'); tap('.mcell', 'KV'); ok(S.expMetric === 'kv_ratio', '同排换'); App.back(); tick(); ok(!S.expMetric, '收起'); });
  test('时间范围', () => { go('daily'); tap('.range-seg button', '1h', 200); ok(has('正在读取'), '读取中'); tick(900); ok(S.history.range === '1h', '换成 1h'); tap('.tabs button', '显卡'); tap('.range-seg button', '24h', 900); ok(S.history.range === '24h', '显卡页也能换'); });
  test('二十个实例', () => { go('crowd'); ok(all('.inst').length === 20, '全列'); tap('.pill', '看指标'); tap('.pill', '回到实例'); tap('.chip', '只看异常'); ok(all('.inst').length < 6, '筛异常', all('.inst').length); type('.search input', 'zzz'); ok(has('没有符合的实例'), '空结果'); tap('.pill', '清除条件'); ok(all('.inst').length === 20, '恢复'); });
  test('端口冲突', () => { go('detail_portbad'); const addr = App.S.machines[0].insts[0].addr; ok(all('.acts .btn').map(b => b.textContent).join() === '启动,换空闲端口并启动', '底部两个按钮'); ok(all('button').filter(b => b.textContent.includes('空闲端口')).length === 1, '只有一处'); tap('.acts .btn', '启动', 2500); ok(App.S.machines[0].insts[0].addr === addr && App.S.machines[0].insts[0].state !== 'failed', '按原端口启动'); go('detail_portbad'); tap('.acts .btn.main'); tap('.save .btn', '更换并启动', 2500); ok(['starting', 'running'].includes(App.S.machines[0].insts[0].state), '启动', App.S.machines[0].insts[0].state); go('detail_portbad'); S.machines[0].key = 'operate'; App.commit({}); tick(); ok(has('换端口需要「完全」权限'), '没权限说明'); });
  test('详情', () => { go('daily'); tap('.inst-open', 'chatbot'); for (const t of ['已运行', '生成速度', '首 token 延迟', 'KV 缓存占用', 'token 间隔', '显存', '内存', 'CPU', '直连地址', '模型标识', '运行日志', '框架版本']) ok(has(t), t); tap('.icon', '直连地址的更多'); ok(has('换回环空闲端口') && has('让统一端口接过'), '更多'); App.back(); tick(); tap('.li.go', '运行日志'); ok(all('.log').length === 1, '日志'); App.back(); tick(); ok(!S.open.log && S.detail, '先收日志'); App.back(); tick(); ok(!S.detail, '再退出'); });
  test('改端口', () => { go('detail'); tap('.pill', '修改端口'); ok(S.detailTab === 'cfg' && document.activeElement?.dataset.portInput, '焦点到端口'); type(document.activeElement, '9001'); ok(all('.save-dock').length === 1, '保存条'); App.back(); tick(100); App.back(); tick(); ok(has('放弃没保存的改动'), '草稿保护'); tap('.save .btn', '继续编辑'); tap('.save-dock .btn', '保存并重启', 900); ok(has('确认重启'), '接确认'); tap('.sure .btn', '确认重启', 1200); ok(S.machines[0].insts[0].addr.endsWith(':9001'), '端口改了'); });
  test('改名、标识', () => { go('detail'); tap('.icon.rename'); type('.editing input', '客服'); tap('.editing .btn', '保存'); ok(S.machines[0].insts[0].displayName === '客服', '改名'); tap('.pill', '编辑'); type('.editing input', 'x1'); tap('.editing .btn', '保存'); ok(S.machines[0].insts[0].ids.includes('x1'), '标识'); });
  test('配置其他', () => { go('detail_cfg'); tap('.li.go', '框架版本'); tap('.radio-row', 'vLLM'); tap('.pill', '添加参数'); tap('.btn', '加入列表'); tap('.li.go', '启动命令'); ok(has('--cache-type-k', '.cmd-box'), '命令'); tap('.save-dock .pill', '放弃'); ok(!S.cfgDraft, '放弃'); tap('.pill', '回退到最近'); ok(has('回退到修订'), '回退'); App.back(); tick(); tap('.btn', '删除生产实例'); tap('.save .btn', '确认删除', 900); ok(S.machines[0].insts.length === 2, '删了'); });
  test('开启生产', () => { go('daily'); tap('.pill', '开启生产'); ok(S.sub.kind === 'launch', '进页'); tap('.li.go', '框架版本'); ok(all('.radio-row').length === 4, '四个框架'); tap('.radio-row', 'vLLM', 60); ok(S.launch.fwId === 'fw-vllm' && S.launch.open === 'fw', '先停一下'); tick(600); ok(S.launch.open === null, '收成一行', S.launch.open); tap('.li.go', '模型权重'); tap('.radio-row', 'DeepSeek'); tap('.tier-row', '长上下文'); ok(S.launch.tierId === 'long_context', '换档'); tap('.li.go', '名称、地址'); tap('.chip', '指定地址'); ok(all('.port-pair input').length >= 2, '地址输入'); App.back(); tick(); ok(has('放弃没保存'), '草稿'); tap('.save .btn', '继续编辑'); tap('.launch-bar .btn', '开启生产', 1200); ok(S.detail && S.machines[0].insts.length === 5, '创建', S.formError); });
  test('快速连点只收最后一次', () => { go('launch'); tap('.li.go', '框架版本'); tap('.radio-row', 'vLLM', 60); tap('.radio-row', 'SGLang', 60); ok(S.launch.open === 'fw', '还开着'); tick(500); ok(S.launch.open === null && S.launch.fwId === 'fw-sglang', '最后一次'); });
  test('统一端口', () => { go('entry'); const t = P.querySelector('.layer:not(.rest)').innerText; ok(t.indexOf('监听地址与端口') < t.indexOf('模型标识'), '状态在前'); ok(!has('entry.key'), '路径收着'); tap('.li.go', '密钥与证书'); ok(has('entry.key'), '展开'); tap('.li.go', '接过地址'); tap('.btn', '接过地址'); ok(has('让统一端口接过'), '确认'); App.back(); tick(); type('input.mono', '100.64.0.10:8300'); tap('.save-dock .btn', '保存', 900); ok(S.machines[0].forward.listen.endsWith('8300'), '保存'); tap('[role=switch]', '开启统一端口'); tap('.save-dock .btn', '保存', 600); ok(has('关闭统一端口？'), '关闭确认'); });
  test('准备 Strata', () => { go('ops'); tap('.btn', '准备新模型'); ok(S.subSeg === 'strata' && all('.launch-bar').length === 1, '底部提交'); tap('.radio-row', '30B-A3B-Q8'); ok(has('30.8 GiB', '.launch-bar'), '跟着变'); tap('.seg-bar button', '模型权重'); ok(!all('.launch-bar').length, '换段收起'); tap('.seg-bar button', '准备'); tap('.launch-bar .btn', '开始准备', 900); ok(S.sub.kind === 'tasks' && has('准备 Strata'), '到后台任务'); });
  test('安装框架', () => { go('install'); tap('.chip', 'SGLang'); ok(has('SGLang 1.0.3', '.launch-bar') && has('清华镜像'), '底部跟着变'); tap('.launch-bar .btn', '下载并安装', 900); ok(S.sub.kind === 'tasks', '到后台任务'); });
  test('接管', () => { go('takeover'); tap('.pill', '查看方案'); ok(find('.btn', '切换').disabled, '先接受差异'); tap('.check-row'); tap('.btn', '切换'); tap('.save .btn', '确认切换'); ok(has('正在切换'), '提交'); });
  test('自启顺序', () => { go('autostart'); tap('.icon', '下移 chatbot'); ok(all('.save-dock').length === 1, '保存条'); tap('.save-dock .btn', '保存顺序', 700); ok(S.machines[0].insts[0].name === 'coder', '换序'); });
  test('显卡', () => { go('gpu'); ok(has('其他程序') && has('剩余'), '明细'); tap('.part', 'coder'); ok(S.detail === 'coder', '进详情'); go('crowd'); tap('.tabs button', '显卡'); ok(all('.card').length === 8, '八卡'); tap('.card-head', '显卡 2'); ok(all('.card-body').length === 1, '展开'); go('gpu'); tap('[role=switch]', '参与监控'); ok(S.machines[0].gpus[0].monitored === false, '关监控'); tap('.li.go', '备注'); type('.editing input', '副卡'); tap('.editing .btn', '保存'); ok(S.machines[0].gpus[0].note === '副卡', '备注'); });
  test('设置、地址、绑定', () => { go('settings'); tap('.look'); ok(S.theme === 'auto', '跟随系统'); tap('.look'); ok(S.theme === 'dark' && P.dataset.theme === 'dark', '深色'); tap('.li', '通知'); tap('[role=switch]', '排队'); ok(has('撤销'), '可撤销'); tap('.snack button', '撤销'); ok(S.prefs.queue, '撤销生效'); App.back(); tick(); tap('.li', 'nas-lab'); tap('.pill', '添加地址'); type('.editing input', 'https://10.0.0.9:8766'); tap('.editing .btn', '保存'); ok(S.machines[1].addrs.length === 4, '加地址'); all('.icon').filter(e => (e.getAttribute('aria-label') || '').includes('更多操作'))[1].click(); tick(400); tap('.menu button', '移到最前'); App.back(); tick(); });
  test('绑定流程', () => { for (const s of ['bind_home', 'bind_permission', 'bind_scan', 'bind_notice', 'manual', 'verify', 'readonly', 'update', 'bind_full']) { go(s); ok(all('.bind h1').length === 1, s); } go('bind_permission'); ok(has('扫描二维码'), '权限在扫码页里'); tap('.bind .btn', '允许使用相机', 2600); ok(S.bind?.step === 'verify', '扫到', S.bind?.step); tap('.bind .btn', '绑定', 900); ok(S.machines.length === 1, '绑上'); });
  test('离线', () => { go('stale'); ok(has('离线 · 数据截至'), '页头'); ok(all('.inst-ops button').every(b => b.disabled), '启停锁住'); ok(find('.range-seg button', '1h').disabled, '没缓存不能选'); go('no_cache'); ok(has('没有可用的历史曲线'), '没缓存'); });
  test('只读', () => { go('viewer'); ok(!all('.inst-ops button').length && !find('.pill', '开启生产'), '不给操作'); go('operate_key'); ok(has('更换管理密钥'), '说明'); });
  test('空机器', () => { go('empty'); ok(has('开启生产') && has('接管已有服务') && !all('.stream-canvas').length, '两个入口'); });
  test('更新各状态', () => { for (const s of Data.UPDATES) { go(s === 'LOADING' ? 'upload' : s === 'AVAILABLE' ? 'upnew' : 'up_' + s.toLowerCase()); ok(all('.up').length === 1, s); } });
  test('关动画', () => { go('daily', { motion: 'off' }); tap('.tabs button', '管理', 0); ok(S.tab === 'ops' && !App.wipe, '直接到'); tap('.li', '框架版本', 0); ok(S.sub.kind === 'frameworks' && !App.wipe, '直接进'); });
  test('移除模型目录先确认', () => { go('weights'); const dirs = () => App.S.machines[0].modelDirs.length, before = dirs(); tap('.pill.danger', '移除'); ok(dirs() === before && has('里面的文件不会删除'), '先问'); tap('.save .btn', '移除', 600); ok(dirs() === before - 1, '确认后移除'); });
  test('子页套子页再回来', () => { go('ops'); tap('.btn', '开启生产'); tap('.li.go', '模型权重'); tap('.pill', '查看模型目录', 60); ok(App.wipe?.kind === 'box', '有揭开'); tick(); ok(S.sub.kind === 'models', '进目录'); App.back(); Clock.frame(); ok(App.wipe, '返回也有揭开'); tick(); ok(S.sub.kind === 'launch' && !App.wipe && P.querySelectorAll(':scope>.layer').length <= 6, '回开启生产', P.querySelectorAll(':scope>.layer').length); go('entry'); tap('.li', 'coder'); ok(S.detail === 'coder', '进详情'); App.back(); tick(); ok(S.sub?.kind === 'entry', '回统一端口'); });
  test('键盘弹出', () => { go('launch'); Clock.inject({ type: 'viewport', height: 420 }); tick(400); const d = P.querySelector('.dock,.inline-bar').getBoundingClientRect(), b = P.getBoundingClientRect(); ok(d.bottom <= b.top + 421, '提交条在键盘上面', d.bottom - b.top); Clock.inject({ type: 'viewport', height: null }); tick(400); ok(!S.keyboard, '收回'); });
  test('八张显卡', () => { go('gpu8'); ok(all('.card').length === 8, '八张'); tap('.card-head', '显卡 0'); ok(has('剩余'), '展开'); });
  test('打断换页', () => { go('daily'); tap('.tabs button', '显卡', 120); tap('.tabs button', '看板', 900); ok(S.tab === 'dash' && !App.wipe && !P.querySelector('.tab-snap'), '退回'); tap('.tabs button', '管理', 100); tap('.tabs button', '设置', 900); ok(S.tab === 'set' && !P.querySelector('.tab-snap'), '改第三页'); });
  return { passed: passed(), failed: out };
}

/**
 * 逐帧查跳动：操作期间，主要块在相邻两帧之间不能突然跳一大截。
 * 出故障时告警立即出现、当场顶开内容，是动效定稿规定的，不在这里查。
 */
function jumps() {
  const seen = []; const watch = (name, scene, act, qs, ms = 520, o = {}) => { go(scene, o); const els = () => qs.map(q => { const e = all(q)[0]; return e ? e.getBoundingClientRect() : null; }); if (act.pre) act.pre(); let prev = els(); act(); const span = qs.map(() => ({ lo: 1e9, hi: -1e9, worst: 0 })); const end = performance.now() + ms; let n = 0; while (performance.now() < end) { const now = els(); now.forEach((r, i) => { if (!r) return; for (const v of [r.top, r.bottom]) { span[i].lo = Math.min(span[i].lo, v); span[i].hi = Math.max(span[i].hi, v); } if (prev[i]) span[i].worst = Math.max(span[i].worst, Math.abs(r.top - prev[i].top), Math.abs(r.height - prev[i].height)); }); prev = now; Clock.frame(); n++; }
    span.forEach((s, i) => { if (s.worst > 24 && s.worst / (s.hi - s.lo) > .22) seen.push(`${name} ${qs[i]} 单帧 ${Math.round(s.worst)}，全程 ${Math.round(s.hi - s.lo)}`); }); };
  watch('展开指标', 'daily', () => find('.mcell', '首 token').click(), ['.mrow + .mrow', '.glance']);
  watch('告警展开', 'alerts', () => find('.todo-more').click(), ['.figs', '.stream-wrap']);
    watch('筛选变多', 'daily', () => find('.mblock', 'coder').click(), ['.stream-wrap', '.inst-sec-head']);
  watch('展开运行日志', 'detail', () => find('.li.go', '运行日志').click(), ['.facts']);
    watch('多卡展开', 'gpu8', () => find('.card-head', '显卡 0').click(), ['.card:nth-of-type(2)']);
  watch('选框架', 'launch', () => { find('.li.go', '框架版本').click(); }, ['.tiers']);
  watch('选好收起', 'launch', Object.assign(() => find('.radio-row', 'vLLM').click(), { pre: () => { find('.li.go', '框架版本').click(); tick(400); } }), ['.tiers'], 700);
  watch('故障解除', 'alerts', () => { S.machines[0].alerts = []; S.machines[1].alerts = []; S.machines[2].alerts = []; App.commit({}); }, ['.figs']);
  watch('换段', 'weights', () => find('.seg-bar button', '准备').click(), ['.seg-bar']);
  watch('读完换范围', 'daily', () => { find('.range-seg button', '1h').click(); }, ['.range-seg', '.inst-sec-head'], 900);
  watch('改名', 'detail', () => find('.icon.rename').click(), ['.d-sub', '.seg-bar', '.hero-read']);
  return seen;
}

/** 逐场景查报错、横向溢出、文字裁断与重叠、按钮热区。 */
function layout(ids, w, fs, theme) {
  const phone = document.querySelector('#phone'), out = {}, add = (k, s) => { (out[k] ??= new Set()).add(s); };
  const name = el => { const c = typeof el.className === 'string' ? el.className : el.className?.baseVal || ''; return `${el.tagName.toLowerCase()}.${c.trim().split(/\s+/).slice(0, 2).join('.')}`; };
  for (const id of ids) {
    try { Clock.reset(id, { w, fs, theme, motion: 'normal' }); Clock.advanceTo(900); } catch (e) { add(id, '报错 ' + (e.stack || e).toString().slice(0, 300)); continue; }
    const P = phone.getBoundingClientRect();
    const popup = phone.querySelector('.popup[data-phase]'), scope = popup && popup.children.length ? popup : phone;
    const vis = el => !el.closest('.rest,[hidden],[aria-hidden=true],.edge,.status,.swap-ghost,.range-mask') && getComputedStyle(el).visibility !== 'hidden';
    const strip = el => el.closest('[data-strip]');
    for (const el of scope.querySelectorAll('*')) {
      if (el.closest('svg') && el.tagName !== 'svg' || !vis(el)) continue;
      const r = el.getBoundingClientRect(); if (!r.width || !r.height) continue;
      if ((r.right > P.right + .6 || r.left < P.left - .6) && !strip(el) && !el.closest('.stream-canvas,.sure-bg')) add(id, `横向溢出 ${name(el)} ${Math.round(r.left - P.left)}–${Math.round(r.right - P.left)}`);
      if (el.tagName === 'BUTTON' && !el.closest('.range-seg') && (r.height < 43.5 || r.width < 43.5)) add(id, `热区小 ${name(el)} ${Math.round(r.width)}×${Math.round(r.height)} ${el.textContent.slice(0, 8)}`);
    }
    const texts = []; const walk = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    for (let n; (n = walk.nextNode());) {
      if (!n.nodeValue.trim() || !vis(n.parentElement) || n.parentElement.closest('svg,pre')) continue;
      const g = document.createRange(); g.selectNodeContents(n); const fsz = parseFloat(getComputedStyle(n.parentElement).fontSize);
      for (const q of g.getClientRects()) if (q.width > 1) { const d = Math.max(0, (q.height - fsz * 1.02) / 2), r = { left: q.left, right: q.right, top: q.top + d, bottom: q.bottom - d, height: q.height - 2 * d }; texts.push({ r, el: n.parentElement, t: n.nodeValue.trim().slice(0, 14) }); }
      let box = n.parentElement; const tr = g.getBoundingClientRect();
      while (box && box !== phone) { const s = getComputedStyle(box); if (s.overflowX !== 'visible' && !box.matches('.layer') && s.textOverflow !== 'ellipsis' && !box.closest('[data-strip],.rail-clip')) { const b = box.getBoundingClientRect(); if (b.height > 1 && (tr.right > b.right + 1 || tr.left < b.left - 1 || (!box.matches('.log,.sheet-body,.menu,.dialog-body') && s.overflowY === 'hidden' && tr.bottom > b.bottom + 1.5))) add(id, `文字被裁 ${name(box)}「${n.nodeValue.trim().slice(0, 14)}」`); break; } box = box.parentElement; }
      const btn = fsz < 30 && n.parentElement.closest('button,.badge'); if (btn) { const b = btn.getBoundingClientRect(); if (tr.right > b.right + 1 || tr.left < b.left - 1 || tr.bottom > b.bottom + 1 || tr.top < b.top - 1) add(id, `文字出按钮 ${name(btn)}「${n.nodeValue.trim().slice(0, 14)}」`); }
    }
    const layered = el => el.closest('.dock,.snack,.sheet,.save,.menu') || el.closest('.layer');
    for (let i = 0; i < texts.length; i++) for (let j = i + 1; j < texts.length; j++) {
      const a = texts[i], b = texts[j]; if (a.el === b.el || layered(a.el) !== layered(b.el) || a.el.closest('.sum,.mexp-ticks') || b.el.closest('.sum,.mexp-ticks')) continue;
      const ox = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left), oy = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
      if (ox > 1.5 && oy > Math.min(a.r.height, b.r.height) * .3) add(id, `文字重叠「${a.t}」×「${b.t}」 ${name(a.el)}`);
    }
  }
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, [...v].slice(0, 8)]));
}

export { kit, flows, jumps, layout };

/* 统一端口：设置分区、详情页的标识行、接过地址和调用方法。
   数据只在当前文档里保留，不访问正式接口。用词见 CONTEXT.md 的「转发入口」「模型标识」「直连地址」「接过地址」。 */
const FlowEntry = (() => {
  'use strict';
  const { h, s, text, set } = Kit;
  const KEY = '/home/dev/.config/local-llm-monitor/secrets/forward.key';
  const LONG = 'team-a/qwen3-30b-a3b-instruct-2507-unsloth-dynamic-q4_k_xl-ctx-131072-parallel-4-coding-and-tools-20261224';

  /* run：running、loading、stopped、error。direct 是直连地址，alias 是启动参数里的模型名。 */
  const base = () => ({
    on: true, listen: '100.64.0.10:8000', keyFile: KEY, cert: '', tlsKey: '',
    state: 'listening', applied: true, outdated: false, active: 2, unknown: '', failRead: false, adopt: null, outcome: 'done', failOnce: '',
    insts: {
      chatbot: { run: 'running', direct: '100.64.0.10:8200', key: '/etc/chatbot/api.key', alias: 'demo_chatbot-9b-v3.2-cot-rl2' },
      'coder-32b': { run: 'running', direct: '127.0.0.1:18000', key: '', alias: 'coder-32b' },
      'embed-bge': { run: 'stopped', direct: '127.0.0.1:18001', key: '', alias: 'bge-m3' },
      'vision-7b': { run: 'running', direct: '127.0.0.1:18002', key: '', alias: '' },
    },
    ids: [['chat', 'chatbot'], ['chatbot', 'chatbot'], ['coder-32b', 'coder-32b']].map(([id, inst]) => ({ id, inst })),
  });
  const E = base();
  const reset = patch => Object.assign(E, base(), patch);

  const valid = id => /^[A-Za-z0-9][A-Za-z0-9._/:-]{0,127}$/.test(id);
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  const ownerOf = id => E.ids.find(x => same(x.id, id));
  const idsOf = inst => E.ids.filter(x => x.inst === inst).map(x => x.id);
  const ensure = (name, info = {}) => (E.insts[name] ||= { run: 'running', direct: '127.0.0.1:18003', key: '', alias: '', ...info });
  const STATES = {
    running: ['good', '可调用', ''], loading: ['warn', '加载中，稍后重试', 'warn-fg'], stopped: ['off', '已停止', 'soft'], error: ['bad', '核对不上', 'bad-fg'],
  };
  const callable = () => E.on && E.state === 'listening';
  const stateOf = inst => {
    const run = E.insts[inst]?.run || 'stopped';
    if (run === 'running' && !callable()) return ['off', '统一端口没在监听', 'soft'];
    return STATES[run];
  };
  const readyCount = () => (callable() ? E.ids.filter(x => E.insts[x.inst]?.run === 'running').length : 0);
  const problem = (id, inst) => {
    if (!id) return '请填写模型标识';
    if (!valid(id)) return '以字母或数字开头，只能用字母、数字和 . _ - / :，最长 128 个字符';
    const own = ownerOf(id);
    return own && own.inst !== inst ? `现在归 ${own.inst}` : '';
  };

  function create(ctx) {
    const { ico, createDisclosure, createSaveBar, openModal, closeModal, notice, moreButton, navigateTo, shownName, lookupInstance } = ctx;
    const open = name => navigateTo('detail', { instance: name === 'chatbot' ? null : lookupInstance(name) || lookupInstance('coder-32b') });
    const mark = ([cls, label, fg]) => h('span', { class: 'status-mark' }, h('i', { class: `status-dot ${cls}` }), h('span', { class: fg }, label));
    const btn = (label, onclick, cls = 'btn', props = {}) => h('button', { type: 'button', class: cls, onclick, ...props }, label);
    const link = (label, onclick, props = {}) => btn(label, onclick, 'accent-link', props);
    const field = (label, control, hint) => h('div', { class: 'field' }, h('label', { for: control.id }, label), control, hint);
    const copyLine = (value, cls, what) => btn([value, ico('copy', 13)], () => copy(value), `copy-line ${cls}`, { 'data-verb': 'copy', 'aria-label': `复制${what} ${value}` });
    function copy(value, what = value) {
      const done = navigator.clipboard?.writeText(value);
      const fail = () => notice('复制失败，请手动选中。', 'warn');
      if (done) done.then(() => notice(`已复制 ${what}`)).catch(fail); else fail();
    }

    /** 同一块地方换成另一份内容：旧内容先淡完再出新内容，高度从眼前的实际高度走到新高度。
        back 表示换回刚才那份，半途反向时高度和透明度都从眼前的值接着走。 */
    const swaps = new WeakMap();
    function swap(box, change, back = false) {
      const from = box.getBoundingClientRect().height, old = swaps.get(box), seen = old?.look();
      old?.stop();
      const ghost = h('div', { class: 'swap-ghost', 'aria-hidden': 'true' }, ...[...box.childNodes].map(n => n.cloneNode(true)));
      change();
      if (Kit.still() || !box.isConnected || from <= 0) return;
      ghost.inert = true;
      for (const node of ghost.querySelectorAll('[id]')) node.removeAttribute('id');
      const to = box.getBoundingClientRect().height, kids = [...box.children];
      const resume = back && seen?.ghost > .02, ms = FlowChanges.TURN_MS;
      box.classList.add('is-swapping');
      box.style.height = `${from}px`;
      if (!resume) box.append(ghost);
      const out = resume ? null : Kit.animate(ghost, [{ opacity: seen?.now ?? 1 }, { opacity: 0 }], { duration: ms * .4, easing: 'linear', fill: 'forwards' });
      const into = kids.map(el => Kit.animate(el, resume ? [{ opacity: seen.ghost }, { opacity: 1 }] : [{ opacity: 0 }, { opacity: 0, offset: .4 }, { opacity: 1 }], { duration: ms, easing: 'linear' }));
      const clean = () => { for (const a of [out, ...into]) a?.cancel(); ghost.remove(); box.classList.remove('is-swapping'); box.style.height = ''; swaps.delete(box); };
      const tween = Kit.tween(ms, p => { box.style.height = `${(from + (to - from) * p).toFixed(2)}px`; }, clean, { ease: Kit.ease.flow });
      const seenAt = el => (el?.isConnected ? Number(getComputedStyle(el).opacity) : 0);
      swaps.set(box, { stop() { tween.cancel(); clean(); }, look: () => ({ ghost: seenAt(ghost), now: seenAt(kids[0]) }) });
    }

    /* ---------- 怎么调用 ---------- */
    function openCall(first) {
      const list = E.ids.map(x => x.id);
      const why = E.failRead ? '读不到统一端口的状态，请稍后再看。' : !E.on ? '统一端口还没开启，开启后这里会给出调用方法。'
        : E.state !== 'listening' ? `${stateWord()[1]}，恢复后这里会给出调用方法。` : !E.applied ? '设置还没生效，生效后这里会给出调用方法。'
        : !list.length ? '还没有模型标识，添加以后这里会给出调用方法。' : '';
      if (why) { openModal({ title: '怎么调用', body: h('p', { style: 'margin:0' }, why), cancelLabel: '关闭' }); return; }
      const url = `${E.cert ? 'https' : 'http'}://${E.listen}/v1`;
      const row = (label, value) => {
        const val = h('span', { class: 'mono call-value' }, value);
        return { val, el: h('div', { class: 'call-row' }, h('span', { class: 'field-label' }, label), val, btn('复制', () => copy(val.textContent), 'btn sm', { 'data-verb': 'copy', 'aria-label': `复制${label}` })) };
      };
      const idRow = row('模型标识', ''), sample = h('pre', { class: 'well' });
      const pick = h('select', { id: 'call-id', class: 'select mono', onchange: e => fill(e.target.value) }, list.map(id => h('option', { value: id }, id)));
      function fill(id) {
        text(idRow.val, id);
        text(sample, `curl ${url}/chat/completions \\\n  -H "Authorization: Bearer <密钥>" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model": "${id}", "messages": [{"role": "user", "content": "你好"}]}'`);
      }
      pick.value = first && list.includes(first) ? first : list[0];
      fill(pick.value);
      openModal({
        title: '怎么调用', cls: 'entry-modal', cancelLabel: '关闭',
        body: h('div', { class: 'modal-scroll stack-sm' }, list.length > 1 ? field('看哪个标识', pick) : null,
          h('div', { class: 'call-list' }, row('基础地址', url).el, idRow.el, row('密钥文件路径', E.keyFile).el),
          h('p', { class: 'field-hint', style: 'margin:0' }, '软件里填的是文件里的密钥，不是路径。网页不显示密钥，在本机运行下面这条查看：'),
          h('pre', { class: 'well' }, `cat ${E.keyFile}`),
          h('div', { class: 'row-between' }, h('span', { class: 'field-label' }, '请求示例，把 <密钥> 换成真的'), btn('复制', () => copy(sample.textContent, '请求示例'), 'btn sm', { 'data-verb': 'copy', 'aria-label': '复制请求示例' })), sample),
      });
    }

    /* ---------- 一组输入框：标识和多值参数共用排法 ---------- */
    function values({ list, label, remove, add, min = 0, max = Infinity, check = () => '', placeholder = '', onChange = () => {} }) {
      const box = h('div', { class: 'value-list' });
      const rows = [];
      const addBtn = btn([add], () => { const row = push('', true); row.input.focus({ preventScroll: true }); changed(); }, 'btn ghost sm', { 'data-verb': 'add' });
      const el = h('div', { class: 'value-box' }, box, addBtn);
      function push(value, moving = false) {
        const input = h('input', { class: 'input mono', value, placeholder, 'aria-label': label, autocomplete: 'off', spellcheck: 'false', oninput: () => { say(row, ''); changed(); } });
        const drop = btn(remove, () => {
          const at = rows.indexOf(row), next = rows[at + 1] || rows[at - 1];
          rows.splice(at, 1);
          FlowChanges.fade(row.el);
          FlowChanges.resize(box, () => FlowChanges.move(() => rows.map(r => [r, r.el]), () => row.el.remove()));
          (next?.input || addBtn).focus({ preventScroll: true });
          changed();
        }, 'btn ghost sm', { 'data-verb': 'remove' });
        const error = h('p', { class: 'field-hint bad-fg', role: 'alert', hidden: true });
        const row = { input, drop, error, el: h('div', { class: 'value-row' }, input, drop, error) };
        rows.push(row);
        const put = () => box.append(row.el);
        if (moving) { FlowChanges.resize(box, put); FlowChanges.appear(row.el, 0, -5); } else put();
        return row;
      }
      function say(row, why) {
        text(row.error, why);
        row.error.hidden = !why;
        set(row.input, { 'aria-invalid': why ? 'true' : null });
      }
      function changed() { for (const row of rows) row.drop.disabled = rows.length <= min; addBtn.disabled = rows.length >= max; onChange(api.read()); }
      const api = {
        el, rows, say, add(value) { (rows.find(r => !r.input.value.trim()) || push('', true)).input.value = value; changed(); }, focus: () => (rows[0]?.input || addBtn).focus({ preventScroll: true }),
        read: () => rows.map(r => r.input.value.trim()),
        validate() {
          let first = null;
          rows.forEach((row, i) => {
            const why = check(row.input.value.trim(), i, api.read());
            say(row, why);
            if (why) first ||= row.input;
          });
          first?.focus({ preventScroll: true });
          return !first;
        },
        lock(on) { for (const node of el.querySelectorAll('input,button')) node.disabled = on; if (!on) changed(); },
      };
      for (const value of list) push(value);
      for (const row of rows) row.drop.disabled = rows.length <= min;
      addBtn.disabled = rows.length >= max;
      return api;
    }
    const twice = (id, i, all) => (all.findIndex(x => same(x, id)) < i ? '和上面的重复，只差大小写也算' : '');

    /* ---------- 换给别的实例 ---------- */
    function takeOver(id, to, done) {
      const own = ownerOf(id), from = own.inst, stopped = E.insts[to].run !== 'running';
      openModal({
        title: `把 ${own.id} 换给 ${to}？`, confirmLabel: '确认换过来',
        body: h('div', { class: 'stack-sm' }, h('p', { style: 'margin:0' }, `下一个用 ${own.id} 的请求将由 ${to} 处理，${from} 的其他标识不变。`),
          stopped ? h('div', { class: 'banner warn' }, h('div', { class: 'banner-body' }, `${to} 还没在运行，换过去后暂时不能调用。`)) : null),
        onConfirm: () => {
          if (E.stolen) {
            own.inst = E.stolen;
            notice(`没有换：${own.id} 刚刚换给了 ${E.stolen}，请重新确认。`, 'warn');
            E.stolen = '';
            return done(false);
          }
          own.inst = to;
          notice(`${own.id} 现在归 ${to}。`);
          return done(true);
        },
      });
    }

    /* ---------- 详情页的标识行 ---------- */
    function detailLine(name) {
      ensure(name);
      const host = h('div', { class: 'model-host' });
      let all = false, editing = false;
      const label = () => h('span', { class: 'soft model-tag' }, '模型标识');
      function paint() {
        if (editing) return;
        const list = idsOf(name), show = all || list.length <= 2 ? list : list.slice(0, 2);
        host.replaceChildren(E.failRead
          ? h('div', { class: 'model-line' }, h('span', null, '读取失败'), h('span', { class: 'model-ops' }, link('重试', () => { E.failRead = false; paint(); })))
          : h('div', { class: 'model-line' },
            list.length ? show.map(id => copyLine(id, 'model-id', '模型标识')) : h('span', null, '没有挂到统一端口'),
            show.length < list.length ? link(`还有 ${list.length - show.length} 个`, () => { swap(host, () => { all = true; paint(); }); host.querySelectorAll('.copy-line')[2]?.focus({ preventScroll: true }); }) : null,
            h('span', { class: 'model-ops' }, link(list.length ? '编辑' : '添加', edit, { 'data-verb': 'select' }), list.length ? link('怎么调用', () => openCall(list[0])) : null,
              E.on ? null : link('统一端口还没开启', () => navigateTo('settings', { anchor: 'entry' })))));
      }
      function close() {
        editing = false;
        swap(host, paint, true);
        host.querySelector('.model-ops button')?.focus({ preventScroll: true });
      }
      function edit() {
        const before = idsOf(name);
        const warn = h('p', { class: 'field-hint warn-fg', role: 'status', hidden: true });
        const save = btn('保存', submit, 'btn primary', { 'data-verb': 'commit', disabled: true });
        const box = values({ list: before.length ? before : [''], label: '模型标识', remove: '去掉', add: '添加标识', placeholder: name,
          check: (id, i, list) => (id ? twice(id, i, list) || problem(id, name) : '请填写，不要的就去掉这一行'),
          onChange: list => {
            const gone = before.filter(id => !list.includes(id));
            const taken = list.map(ownerOf).find(own => own && own.inst !== name);
            text(warn, gone.length ? `原来的 ${gone.join('、')} 将不能再用。${list.some(Boolean) ? '' : '之后只能用直连地址。'}` : '');
            warn.hidden = !gone.length;
            save.disabled = list.join('\n') === before.join('\n');
            text(save, taken ? '换过来' : '保存');
            for (const row of box.rows) { const own = ownerOf(row.input.value.trim()); if (own && own.inst !== name) box.say(row, `现在归 ${own.inst}`); }
          } });
        function submit() {
          const list = box.read(), taken = list.map(ownerOf).find(own => own && own.inst !== name);
          if (taken) { takeOver(taken.id, name, ok => {
            if (!ok) { box.validate(); return box.rows.find(row => same(row.input.value.trim(), taken.id))?.input; }
            commit(list.map(id => (same(id, taken.id) ? taken.id : id)));
            return host.querySelector('.model-ops button');
          }); return; }
          if (!box.validate()) return;
          commit(list);
        }
        function commit(list) {
          E.ids = E.ids.filter(x => x.inst !== name).concat(list.filter(Boolean).map(id => ({ id, inst: name })));
          close();
          notice(list.some(Boolean) ? '模型标识已保存，马上生效。' : '已从统一端口去掉，直连地址仍可用。');
        }
        editing = true;
        swap(host, () => host.replaceChildren(h('form', { class: 'stack-sm', onsubmit: e => { e.preventDefault(); if (!save.disabled) submit(); },
          onkeydown: e => { if (e.key === 'Escape' && !e.isComposing) { e.stopPropagation(); close(); } } },
        box.el, warn, h('div', { class: 'row' }, save, btn('取消', close, 'btn ghost', { 'data-verb': 'cancel' })))));
        box.focus();
      }
      paint();
      return { el: h('div', { class: 'model-block' }, label(), host), paint, edit };
    }

    /* ---------- 接过地址 ---------- */
    const STEPS = [['prepare', '准备新地址'], ['restart', '重启实例'], ['listen', '等待统一端口监听'], ['verify', '核对模型列表']];
    const watchers = new Set();
    const tell = () => { for (const fn of [...watchers]) fn(); };
    let timer = null;
    const stop = () => { timer?.cancel(); timer = null; };
    const later = (ms, fn) => { timer = Kit.motion.schedule(ms, fn); };

    function openAdopt(name, { draft = false } = {}) {
      const inst = ensure(name), had = idsOf(name), was = E.on && E.listen !== inst.direct ? E.listen : '';
      const box = values({ list: had.length ? had : [inst.alias || name], label: '模型标识', remove: '去掉', add: '添加标识', min: 1,
        check: (id, i, list) => twice(id, i, list) || problem(id, name) });
      const why = h('div', { class: 'banner bad', role: 'alert', hidden: true }, h('div', { class: 'banner-body' }));
      const fact = (label, ...value) => [h('dt', null, label), h('dd', null, value)];
      openModal({
        title: `让统一端口接过 ${inst.direct}？`, cls: 'entry-modal', confirmLabel: '重启并接过地址',
        body: h('div', { class: 'modal-scroll stack-sm' }, h('dl', { class: 'adopt-facts' },
          fact('地址', h('div', null, `统一端口改用 `, h('span', { class: 'mono' }, inst.direct), `，调用方不用改地址。`),
            h('div', { class: 'soft' }, `${name} 换到一个只在本机可用的直连地址。${was ? `统一端口原来的 ${was} 停用。` : ''}`)),
          fact('标识', box.el, h('div', { class: 'field-hint' }, '这是建议的标识。请在机器人设置里核对 model，找不到时先不要接过。')),
          inst.key ? fact('密钥', h('div', null, '沿用 ', h('span', { class: 'mono' }, inst.key)), h('div', { class: 'soft' }, '这把密钥能调用统一端口上的全部模型。')) : null,
          fact('中断', '正在进行的请求会中断，等模型重新加载完才恢复。没有成功会自动退回。')),
        inst.key ? null : h('div', { class: 'banner warn' }, h('div', { class: 'banner-body' }, '现在不用密钥。接过后调用方必须带密钥，密钥在 ', h('span', { class: 'mono' }, KEY), '。')),
        draft ? h('div', { class: 'banner warn' }, h('div', { class: 'banner-body' }, '设置里没保存的改动不会应用。')) : null, why),
        onConfirm: () => {
          if (!box.validate()) return false;
          if (E.outcome === 'refused') {
            E.outcome = 'done';
            text(why.firstElementChild, `没有开始：${name} 的配置刚在别处改过，请重试。`);
            why.hidden = false;
            why.scrollIntoView({ block: 'nearest' });
            return false;
          }
          return startAdopt(name, box.read());
        },
      });
    }
    function startAdopt(name, list, at = 0) {
      stop();
      const inst = E.insts[name];
      const old = { on: E.on, listen: E.listen, keyFile: E.keyFile, ids: E.ids, direct: inst.direct };
      E.adopt = { name, listen: inst.direct, step: at, state: 'running', error: '' };
      E.ids = E.ids.filter(x => x.inst !== name).concat(list.map(id => ({ id, inst: name })));
      Object.assign(E, { on: true, listen: inst.direct, keyFile: inst.key || KEY, state: 'waiting', reason: `${inst.direct} 还被 ${name} 占着，正在重试` });
      Object.assign(inst, { direct: '127.0.0.1:18004', run: 'loading' });
      const run = () => {
        const A = E.adopt;
        if (A.step === 1 && E.outcome !== 'done') {
          Object.assign(A, { state: 'back', failed: 1, error: '新地址上的健康检查没有通过，端口返回 503' });
          tell();
          later(2600, () => {
            const ok = E.outcome === 'restored';
            A.state = ok ? 'restored' : 'broken';
            Object.assign(E, { on: old.on, listen: old.listen, keyFile: old.keyFile, ids: old.ids, state: 'listening' });
            Object.assign(inst, { direct: old.direct, run: ok ? 'running' : 'error' });
            tell();
          });
          return;
        }
        A.step++;
        if (A.step === 2) inst.run = 'running';
        if (A.step === 3) E.state = 'listening';
        if (A.step === 4) A.state = 'done';
        tell();
        if (A.step < 4) later(A.step === 1 ? 2400 : 1100, run);
      };
      tell();
      later(1100, run);
      // 确认框关掉后焦点只交给进度一次，不回到原来的按钮。
      const head = document.querySelector('.adopt-card h2');
      if (head && (head.getBoundingClientRect().top < 72 || head.getBoundingClientRect().bottom > innerHeight)) scrollTo({ top: scrollY + head.getBoundingClientRect().top - 120, behavior: 'instant' });
      return head;
    }
    const glyphs = { done: 'M2 5.3L4.2 7.5L8.2 2.8', failed: 'M2.6 2.6L7.4 7.4M7.4 2.6L2.6 7.4' };
    /** 进度放在页面里，设置分区和详情页各有一份，看的是同一个任务。 */
    function adoptPanel(only, home) {
      const outcome = h('div', { 'aria-live': 'polite' });
      const nodes = STEPS.map(([, title]) => {
        const glyph = h('span', { class: 'step-glyph', 'aria-hidden': 'true' }), fill = h('span', { class: 'step-line-fill' });
        const el = h('div', { class: 'step-node pending', role: 'listitem' }, h('div', { class: 'step-rail' }, glyph, h('span', { class: 'step-line', 'aria-hidden': 'true' }, fill)), h('div', { class: 'step-title' }, title));
        return { el, glyph, fill };
      });
      let stepsEl;
      const title = h('h2', { tabindex: -1 }), badge = h('span', { class: 'badge' });
      const card = h('div', { class: 'job-surface adopt-card' }, h('div', { class: 'pick-head' }, title, badge),
        stepsEl = h('div', { class: 'stepper', style: '--steps:4', role: 'list', 'aria-label': '接过地址的四步' }, nodes.map(n => n.el)), outcome);
      const disc = createDisclosure(h('div', { class: 'pending-pad' }, card));
      let shown = -1, anim = null;
      function draw(from) {
        const A = E.adopt, bad = A.state !== 'running' && A.state !== 'done';
        text(title, `${A.name} 的 ${A.listen} 交给统一端口`);
        const [tone, label] = { running: ['accent', `第 ${Math.min(4, A.step + 1)} 步，共 4 步`], done: ['good', '已接过'], back: ['warn', '正在退回'], restored: ['warn', '没有成功，已恢复'], broken: ['bad', '恢复失败'] }[A.state];
        badge.className = `badge ${tone}`;
        text(badge, label);
        stepsEl.hidden = A.state === 'done'; // 核对通过后四步收成一条结论
        nodes.forEach(({ el, glyph, fill }, i) => {
          const at = bad ? A.failed : A.step, cls = i < at ? 'done' : i > at ? 'pending' : bad ? 'failed' : 'active';
          el.className = `step-node ${cls}`;
          fill.style.transform = '';
          const line = { width: 10, height: 10, viewBox: '0 0 10 10', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.7, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
          glyph.replaceChildren(...(glyphs[cls] ? [s('svg', line, s('path', { d: glyphs[cls] }))] : cls === 'active' ? [s('svg', { width: 6, height: 6, viewBox: '0 0 6 6' }, s('circle', { cx: 3, cy: 3, r: 2.5, fill: 'currentColor' }))] : []));
        });
        outcome.replaceChildren(...{
          running: [h('p', { class: 'field-hint', style: 'margin:0' }, A.step === 1 ? '正在等模型重新加载，可以离开这个页面。' : '可以离开这个页面，回来还能看到进度。')],
          done: [h('div', { class: 'banner good' }, h('div', { class: 'banner-head' }, h('div', { class: 'banner-text' }, h('div', { class: 'banner-title' }, '地址已接过，模型列表核对通过'),
            h('div', { class: 'banner-body' }, `请让机器人发一条消息。${A.name} 的直连地址现在是 ${E.insts[A.name].direct}。`)), btn('知道了', dismiss)))],
          back: [h('div', { class: 'rollback-strip' }, h('div', { class: 'stack-xs' }, h('strong', { class: 'warn-fg' }, '正在退回原地址'), h('span', null, `原因：${A.error}`)))],
          restored: [h('div', { class: 'banner warn' }, h('div', { class: 'banner-head' }, h('div', { class: 'banner-text' }, h('div', { class: 'banner-title' }, '没有成功，已恢复原地址'),
            h('div', { class: 'banner-body' }, `${A.listen} 正常响应。原因：${A.error}`)), btn('知道了', dismiss)))],
          broken: [h('div', { class: 'banner bad' }, h('div', { class: 'banner-title' }, '恢复失败，请核对实例和统一端口的地址'), h('div', { class: 'banner-body' }, `${A.listen} 现在没有响应。原因：${A.error}`),
            h('div', { class: 'row' }, btn('查看这个实例', () => open(A.name)), btn('知道了', dismiss)))],
        }[A.state]);
        // 连线走到下一个节点才点亮，和接管页的步骤条一样。
        anim?.cancel(); anim = null;
        if (from < 0 || A.step !== from + 1 || A.step > 3 || bad || Kit.still()) return;
        const axis = innerWidth <= 720 ? 'scaleY' : 'scaleX', src = nodes[from], dst = nodes[A.step];
        src.fill.style.transform = `${axis}(0)`;
        dst.el.classList.add('is-arriving');
        anim = Kit.tween(FlowChanges.TURN_MS, p => { src.fill.style.transform = `${axis}(${Kit.ease.flow(p).toFixed(4)})`; }, () => {
          anim = null; dst.el.classList.remove('is-arriving');
        }, { ease: Kit.ease.linear });
      }
      function dismiss() { home?.()?.focus({ preventScroll: true }); E.adopt = null; tell(); }
      function sync() {
        const A = E.adopt, on = Boolean(A && (!only || A.name === only));
        if (on) {
          const from = disc.isOpen() ? shown : -1;
          if (from >= 0 && disc.shell.isConnected) FlowChanges.resize(card, () => draw(from)); else draw(from);
          shown = A.step;
        } else shown = -1;
        disc.setOpen(on);
      }
      return { el: disc.shell, sync };
    }

    /* ---------- 设置分区 ---------- */
    const stateWord = () => E.failRead ? ['bad', '读取失败'] : !E.on ? ['off', '已停止']
      : { listening: ['good', '监听中'], waiting: ['warn', '等待地址，正在重试'], error: ['bad', '出错'] }[E.state];

    function section(scene, { onDirty, demo }) {
      const bodyHost = h('div');
      const heading = h('h2', { tabindex: -1 }, '统一端口');
      const panel = adoptPanel('', () => heading);
      let bar = null, redraw = () => {}, check = () => {};
      const intro = h('p', { class: 'page-sub', style: 'margin-bottom:16px' }, '一个地址，按模型标识调用。各实例的直连地址仍可用。');

      /* 第一次开启 */
      function first() {
        const names = scene === 'entry_empty' ? [] : Object.keys(E.insts);
        const F = { place: 'local', rows: names.map(name => ({ name, on: E.insts[name].run === 'running' && !idsOf(name).length })) };
        const hosts = scene === 'entry_nohost' ? [] : ['100.64.0.10', '192.168.1.20'];
        const lan = hosts.length ? h('select', { id: 'e-host', class: 'select mono' }, hosts.map(x => h('option', null, `${x}:8000`)))
          : h('input', { id: 'e-host', class: 'input mono', placeholder: '100.64.0.10:8000' });
        const lanDisc = createDisclosure(h('div', { class: 'entry-host' }, field('监听地址', lan, h('span', { class: 'field-hint' }, 'Tailscale 地址可以直接用，其他地址要填证书。'))));
        const radios = [['local', '只在本机使用', '127.0.0.1:8000'], ['lan', '让其他设备也能用', '手机、电脑和别的机器都能调用']].map(([id, label, note]) => {
          const input = h('input', { type: 'radio', name: 'e-place', value: id, checked: id === F.place, onchange: () => { F.place = id; lanDisc.setOpen(id === 'lan'); } });
          return h('label', { class: 'entry-choice' }, input, h('span', null, h('b', null, label), h('small', { class: 'soft' }, note)));
        });
        const go = btn('', start, 'btn primary lg', { 'data-verb': 'commit' });
        const rows = F.rows.map(row => {
          const { name } = row, inst = E.insts[name], had = idsOf(name), stopped = inst.run !== 'running';
          const [dot, word] = stopped ? ['off', '已停止'] : ['good', '运行中'];
          const st = h('span', { class: 'status-mark' }, h('i', { class: `status-dot ${dot}` }), word);
          const note = stopped ? h('small', { class: 'soft' }, '已停止，添加后不会自动启动') : null;
          if (had.length) {
            const box = values({ list: had, label: `${name} 的模型标识`, remove: '去掉', add: '添加标识', check: (id, i, list) => twice(id, i, list) || problem(id, name) });
            return Object.assign(row, { on: true, added: true, box, el: h('div', { class: 'entry-pick' }, h('div', { class: 'entry-name' }, h('b', null, shownName(name)), h('span', { class: 'badge accent' }, '已添加'), note), box.el, st) });
          }
          const chk = h('input', { type: 'checkbox', checked: row.on, onchange: e => { row.on = e.target.checked; label(); } });
          const box = values({ list: [inst.alias || name], label: `${name} 的模型标识`, remove: '去掉', add: '添加标识', min: 1, check: (id, i, list) => twice(id, i, list) || problem(id, name) });
          return Object.assign(row, { box, el: h('div', { class: 'entry-pick' }, h('label', { class: 'entry-name' }, chk, h('span', null, h('b', null, shownName(name)), note)), box.el, st) });
        });
        const count = () => rows.filter(r => r.on).length;
        const label = () => text(go, count() ? `开启并挂上 ${count()} 个实例` : '先开启，稍后再添加标识');
        async function start() {
          const picked = rows.filter(r => r.on);
          for (const row of picked) if (!row.box.validate()) return;
          const seen = new Map();
          for (const row of picked) for (const [i, id] of row.box.read().entries()) {
            const own = seen.get(id.toLowerCase());
            if (own) { row.box.say(row.box.rows[i], `和 ${own} 填的一样，请换一个`); row.box.rows[i].input.focus(); return; }
            seen.set(id.toLowerCase(), row.name);
          }
          go.disabled = true; text(go, '正在开启');
          for (const row of rows) row.box.lock(true);
          await wait(500);
          const stuck = picked.find(row => row.name === E.failOnce);
          if (stuck) {
            E.failOnce = '';
            go.disabled = false; label();
            for (const row of rows) row.box.lock(false);
            for (const row of picked.slice(0, picked.indexOf(stuck))) E.ids = E.ids.filter(x => x.inst !== row.name).concat(row.box.read().map(id => ({ id, inst: row.name })));
            stuck.box.say(stuck.box.rows[0], '没存成：这个标识刚被别处占用。统一端口还没开启，改好再点一次');
            stuck.box.rows[0].input.focus();
            return;
          }
          E.ids = picked.flatMap(row => row.box.read().map(id => ({ id, inst: row.name })));
          Object.assign(E, { on: true, fresh: false, listen: F.place === 'local' ? '127.0.0.1:8000' : lan.value || '100.64.0.10:8000', state: 'listening', active: 0 });
          opened();
        }
        label();
        return h('div', { class: 'stack' }, h('div', { class: 'entry-choices', role: 'radiogroup', 'aria-label': '给谁用' }, radios), lanDisc.shell,
          h('div', null, h('div', { class: 'pick-head' }, h('h2', null, '挂上哪些实例')),
            rows.length ? h('div', { class: 'line-list' }, rows.map(r => h('div', { class: 'line-item' }, r.el)))
              : h('p', { class: 'soft', style: 'margin:0' }, '还没有生产实例，可以先开启。', link('开启生产', () => navigateTo('launch')))),
          h('p', { class: 'field-hint', style: 'margin:0' }, '调用时要带密钥。密钥自动生成在 ', h('span', { class: 'mono' }, KEY), '，网页不显示。'),
          h('div', { class: 'row' }, go));
      }
      const wait = ms => new Promise(done => Kit.motion.schedule(ms, done));
      /* 开启成功：表单整体换成状态行、清单和设置，三块同时出现。清单和表单的实例顺序一样，按原来的次序就能找到。 */
      function opened() {
        swap(bodyHost, paint);
        const head = bodyHost.querySelector('.entry-head b');
        head.tabIndex = -1;
        head.focus({ preventScroll: true });
        if (head.getBoundingClientRect().top < 72) bodyHost.scrollIntoView({ block: 'start', behavior: 'instant' });
        notice(`统一端口已开启，${readyCount()} 个标识可以调用。`);
      }

      /* 日常 */
      function daily() {
        const status = h('div'), extra = h('div', { class: 'stack-sm' }), list = h('div', { class: 'line-list entry-list' });
        const find = h('input', { id: 'e-find', class: 'input model-search', type: 'search', placeholder: '查找标识', 'aria-label': '查找标识', oninput: () => rowsNow() });
        const missing = h('p', { class: 'soft', role: 'status', hidden: true });
        const refs = new Map();

        /* 添加标识 */
        const addSel = h('select', { id: 'e-add-inst', class: 'select' }, Object.keys(E.insts).map(name => h('option', { value: name }, shownName(name))));
        const addId = h('input', { id: 'e-add-id', class: 'input mono', placeholder: 'chat', autocomplete: 'off', spellcheck: 'false', oninput: () => { addWhy.hidden = true; } });
        const addWhy = h('p', { class: 'field-hint bad-fg', role: 'alert', hidden: true });
        const addDisc = createDisclosure(h('form', { class: 'entry-add', onsubmit: e => {
          e.preventDefault();
          const id = addId.value.trim(), why = ownerOf(id) ? `已经归 ${ownerOf(id).inst}` : problem(id, addSel.value);
          if (why) { text(addWhy, why); addWhy.hidden = false; addId.focus(); return; }
          E.ids.push({ id, inst: addSel.value });
          if (E.unknown === id) E.unknown = '';
          addDisc.setOpen(false);
          change(() => {});
          FlowChanges.appear(refs.get(id)?.el, 0, -5);
          addBtn.focus({ preventScroll: true });
          notice(`已添加 ${id}，归 ${addSel.value}。`);
        } }, field('生产实例', addSel), field('模型标识', addId), h('div', { class: 'row' }, h('button', { type: 'submit', class: 'btn primary', 'data-verb': 'commit' }, '添加'),
          btn('取消', () => { addDisc.setOpen(false); addBtn.focus({ preventScroll: true }); }, 'btn ghost', { 'data-verb': 'cancel' })), addWhy));
        const addBtn = btn('添加标识', () => openAdd(''), 'btn', { 'data-verb': 'add' });
        function openAdd(id) { addId.value = id; addWhy.hidden = true; addDisc.setOpen(true); addId.focus({ preventScroll: true }); }

        function rowFor(item) {
          let ref = refs.get(item.id);
          if (ref) return ref;
          const sub = h('div', { class: 'line-sub' }), why = h('p', { class: 'field-hint', hidden: true }), name = h('div', { class: 'model-id' }, item.id);
          const slot = h('div', { class: 'entry-inline' }), disc = createDisclosure(slot);
          const ask = (...body) => { slot.replaceChildren(...body); disc.setOpen(true); slot.querySelector('input,select,button')?.focus({ preventScroll: true }); };
          const shut = () => { disc.setOpen(false); more.focus({ preventScroll: true }); };
          const cancel = () => btn('取消', shut, 'btn ghost', { 'data-verb': 'cancel' });
          const more = moreButton(`${item.id} 的更多操作`, `id-${item.id}`, () => [
            { label: '怎么调用', run: () => openCall(item.id) },
            { label: '换给别的实例', run: () => {
              const sel = h('select', { id: `mv-${item.id}`, class: 'select', onchange: () => word() }, Object.keys(E.insts).filter(x => x !== item.inst).map(x => h('option', { value: x }, `${shownName(x)}，${{ running: '运行中', stopped: '已停止', loading: '加载中', error: '核对不上' }[E.insts[x].run]}`)));
              const says = h('p', { class: 'field-hint', style: 'margin:0' });
              const word = () => text(says, `下一个用 ${item.id} 的请求将由 ${sel.value} 处理，${item.inst} 的其他标识不变。${E.insts[sel.value].run === 'running' ? '' : `${sel.value} 没在运行，换过去后暂时不能调用。`}`);
              ask(field('换给', sel), says, h('div', { class: 'row' }, btn('确认换给它', () => { item.inst = sel.value; shut(); change(() => {}); notice(`${item.id} 现在归 ${item.inst}。`); }, 'btn primary', { 'data-verb': 'commit' }), cancel()));
              word();
            } },
            { label: '改名', run: () => {
              const input = h('input', { id: `rn-${item.id}`, class: 'input mono', value: item.id, autocomplete: 'off', spellcheck: 'false' }), bad = h('p', { class: 'field-hint bad-fg', role: 'alert', hidden: true });
              const ok = () => {
                const next = input.value.trim(), own = ownerOf(next), says = own && own !== item ? `已经归 ${own.inst}` : problem(next, item.inst);
                if (says) { text(bad, says); bad.hidden = false; input.focus(); return; }
                const old = item.id;
                refs.delete(old); item.id = next; ref.item = null;
                refs.set(next, ref); ref.item = item;
                text(name, next); ref.el.dataset.id = next; shut(); change(() => {});
                notice(`${old} 改成了 ${next}。`);
              };
              ask(field('新的标识', input, bad), h('p', { class: 'field-hint', style: 'margin:0' }, `原来的 ${item.id} 将不能再用。`), h('div', { class: 'row' }, btn('确认改名', ok, 'btn primary', { 'data-verb': 'commit' }), cancel()));
              input.select();
            } },
            { label: '去掉', danger: true, run: () => ask(h('p', { style: 'margin:0' }, `${item.id} 将不能再用。${idsOf(item.inst).length === 1 ? `${item.inst} 之后只能用直连地址。` : ''}`), h('div', { class: 'row' }, btn('确认去掉', () => {
              E.ids = E.ids.filter(x => x !== item);
              FlowChanges.fade(ref.el);
              change(() => refs.delete(item.id));
              addBtn.focus({ preventScroll: true });
              notice(`已去掉 ${item.id}。`);
            }, 'btn primary', { 'data-verb': 'danger' }), cancel())) },
          ]);
          ref = { el: h('div', { class: 'line-item', 'data-id': item.id }, h('div', { class: 'line-row entry-row' }, h('div', { class: 'line-main' }, name, sub, why), more), disc.shell), sub, why, item };
          refs.set(item.id, ref);
          return ref;
        }
        // 刷新带来的变化当场换字，只有自己点出来的增删换位才移动。
        function rowsNow() {
          const word = find.value.trim().toLowerCase(), all = [...E.ids].sort((a, b) => a.inst.localeCompare(b.inst));
          const hit = all.filter(x => x.id.toLowerCase().includes(word));
          for (const item of hit) {
            const ref = rowFor(item), st = stateOf(item.inst);
            ref.sub.replaceChildren(h('a', { class: 'accent-link', href: `#/instances/${item.inst}`, onclick: e => { e.preventDefault(); open(item.inst); } }, shownName(item.inst)), mark(st));
            const bad = E.insts[item.inst].run === 'error';
            ref.why.hidden = !bad;
            text(ref.why, bad ? '无法确认端口属于这个生产实例，请检查端口占用' : '');
          }
          list.replaceChildren(...hit.map(item => rowFor(item).el));
          find.hidden = all.length <= 8;
          list.hidden = !hit.length;
          missing.hidden = Boolean(hit.length);
          text(missing, all.length ? `没有「${find.value.trim()}」，标识区分大小写。` : '还没有模型标识，添加以后才能从统一端口调用。');
          text(title, all.length ? `模型标识 ${all.length} 个` : '模型标识');
        }
        const change = fn => FlowChanges.resize(list, () => FlowChanges.move(() => [...refs].filter(([, r]) => r.el.isConnected).map(([k, r]) => [k, r.el]), () => { fn(); rowsNow(); head(); }));
        const title = h('h2');

        function head() {
          const [dot, word] = stateWord(), live = E.on && E.state === 'listening' && !E.failRead;
          status.replaceChildren(h('div', { class: 'entry-head' }, h('div', { class: 'stack-xs' },
            h('div', { class: 'row' }, h('span', { class: 'status-mark', role: 'status' }, h('i', { class: `status-dot ${dot}` }), h('b', null, word)),
              live ? h('span', { class: 'soft' }, `${readyCount()} 个标识可调用${E.active ? `，正在处理 ${E.active} 个请求` : ''}`) : null),
            live ? h('div', null, copyLine(E.listen, 'mono', '统一端口地址')) : null,
            E.on && E.state !== 'listening' && !E.failRead ? h('p', { class: E.state === 'error' ? 'bad-fg' : 'warn-fg', style: 'margin:0' }, E.reason) : null),
          h('div', { class: 'row' }, E.failRead ? btn('重试', () => { E.failRead = false; redraw(); }, 'btn', { 'data-verb': 'refresh' }) : null, btn('怎么调用', () => openCall()),
            btn('修改设置', () => { settings.scrollIntoView({ block: 'start', behavior: Kit.still() ? 'instant' : 'smooth' }); listen.focus({ preventScroll: true }); }))));
          extra.replaceChildren(...[
            E.applied ? null : h('div', { class: 'banner warn' }, h('div', { class: 'banner-body' }, E.state === 'listening' ? '已保存，统一端口仍在用旧设置。' : '已保存，还没连上统一端口。')),
            !E.outdated ? null : h('div', { class: 'banner accent' }, h('div', { class: 'banner-head' }, h('div', { class: 'banner-body' }, `统一端口的程序版本和网页不同，重启后更新。正在处理 ${E.active} 个请求，最多等它们 60 秒。`),
              btn('重启统一端口', e => { const b = e.currentTarget; b.disabled = true; text(b, '正在重启'); Kit.motion.schedule(1200, () => { E.outdated = false; FlowChanges.resize(extra, head); notice('统一端口已重启，版本和网页一致。'); }); }, 'btn', { 'data-verb': 'refresh' }))),
            !E.unknown ? null : h('div', { class: 'banner warn' }, h('div', { class: 'banner-head' }, h('div', { class: 'banner-body' }, '最近有请求用了没添加的标识 ', h('span', { class: 'model-id' }, E.unknown), '，都没有调用成功。'),
              btn('添加标识', () => openAdd(E.unknown), 'btn', { 'data-verb': 'add' }))),
          ].filter(Boolean));
        }

        /* 设置 */
        const D = { on: E.on, listen: E.listen, keyFile: E.keyFile, cert: E.cert, tlsKey: E.tlsKey };
        if (scene === 'entry_adopt') D.listen = E.insts.chatbot.direct;
        const LABEL = { on: '开关', listen: '监听地址', keyFile: '密钥文件', cert: '加密证书', tlsKey: '证书私钥' };
        const inp = (key, props) => h('input', { id: `e-${key}`, class: 'input mono', value: D[key], ...props, oninput: e => { D[key] = e.target.value; dirty(); } });
        const listen = inp('listen'), chk = h('input', { type: 'checkbox', checked: D.on, onchange: e => { D.on = e.target.checked; dirty(); } });
        const inputs = { listen, keyFile: inp('keyFile', { placeholder: '留空自动生成' }), cert: inp('cert', { placeholder: '/etc/llm/tls.crt' }), tlsKey: inp('tlsKey', { placeholder: '/etc/llm/tls.key' }) };
        const clash = h('div', { class: 'row field-hint', hidden: true });
        const settings = h('section', { class: 'list-group entry-settings', 'aria-label': '统一端口的设置' }, h('div', { class: 'pick-head' }, h('h2', null, '设置')),
          h('label', { class: 'check-row', style: 'margin-bottom:12px' }, chk, '启用统一端口'),
          h('div', { class: 'field-grid' }, field('监听地址', listen, [h('span', { class: 'field-hint' }, 'Tailscale 地址可以直接用，其他地址要填证书。'), clash]), field('密钥文件', inputs.keyFile, h('span', { class: 'field-hint' }, '一行一个密钥，权限须为 0600。网页不显示密钥。')),
            field('加密证书', inputs.cert), field('证书私钥', inputs.tlsKey)));
        bar = createSaveBar('未保存的统一端口设置');
        settings.append(bar.el);
        const owner = () => Object.keys(E.insts).find(name => E.insts[name].direct === D.listen.trim());
        function dirty() {
          const list = Object.keys(LABEL).filter(key => D[key] !== E[key]), own = D.listen !== E.listen && owner();
          clash.hidden = !own;
          if (own) clash.replaceChildren(h('span', { class: 'warn-fg' }, `${D.listen.split(':').pop()} 正由 ${own} 使用`), link('接过这个地址', () => openAdopt(own, { draft: list.length > 1 })));
          onDirty(list.length > 0);
          if (!list.length) { bar.hide(); return; }
          bar.show([list.map(key => LABEL[key]).join('、')], () => [btn('放弃', () => { Object.assign(D, { on: E.on, listen: E.listen, keyFile: E.keyFile, cert: E.cert, tlsKey: E.tlsKey }); chk.checked = D.on; for (const [k, i] of Object.entries(inputs)) i.value = D[k]; dirty(); listen.focus({ preventScroll: true }); }, 'btn ghost', { 'data-verb': 'cancel' }),
            btn('应用设置', apply, 'btn primary', { 'data-verb': 'commit' })]);
        }
        function apply() {
          const own = D.listen !== E.listen && owner();
          if (own) { notice(`没存成：监听地址和 ${own} 的直连地址冲突，请换一个，或者点「接过这个地址」。`, 'bad'); listen.focus(); return; }
          const save = () => {
            Object.assign(E, D, { state: 'listening', applied: true });
            onDirty(false); dirty();
            FlowChanges.resize(status, head); rowsNow();
            notice(E.on ? '设置已应用。' : '统一端口已关闭，各实例仍可用直连地址调用。');
          };
          if (D.on || !E.on) { save(); return; }
          openModal({ title: '关闭统一端口？', confirmLabel: '确认关闭', body: h('p', { style: 'margin:0' }, `会中断正在处理的 ${E.active} 个请求，并取消开机自启。标识保留，各实例继续运行，仍可用直连地址调用。`), onConfirm: save });
        }
        redraw = () => { head(); rowsNow(); };
        redraw();
        check = dirty; // 有没有没保存的改动，等页面挂好再核对
        const el = h('div', null, status, extra, h('section', { class: 'list-group', 'aria-label': '模型标识' }, h('div', { class: 'pick-head entry-tools' }, title, find, addBtn), addDisc.shell, list, missing), settings);
        if (demo) el.prepend(demoStrip(redraw));
        return el;
      }
      function paint() { bodyHost.replaceChildren(E.fresh ? first() : daily()); }
      const watch = () => { panel.sync(); if (!E.fresh) redraw(); };
      watchers.add(watch);
      paint(); panel.sync();
      return { el: [h('div', { class: 'pick-head entry-title' }, heading), intro, panel.el, bodyHost], room: () => bar?.room(), refresh: () => check(), destroy() { watchers.delete(watch); bar?.destroy(); } };
    }

    /* 演示：在同一个画面里切换各种状态。 */
    function demoStrip(redraw) {
      const ok = { on: true, state: 'listening', reason: '', failRead: false, applied: true, outdated: false, unknown: '' };
      const all = [['监听中', {}], ['等待地址', { state: 'waiting', reason: '100.64.0.10 还没就绪，每 2 秒重试一次' }], ['出错', { state: 'error', reason: '证书读不出来，请检查文件路径和权限' }], ['已停止', { on: false }],
        ['读取失败', { failRead: true }], ['设置没生效', { applied: false }], ['版本不同', { outdated: true }], ['没添加的标识', { unknown: 'Chat-v2' }]];
      const chips = all.map(([label, patch], i) => btn(label, () => { Object.assign(E, ok, patch); chips.forEach((c, k) => c.setAttribute('aria-pressed', String(k === i))); redraw(); }, 'demo-chip', { 'aria-pressed': String(!i) }));
      return h('div', { class: 'row demo-row entry-demo' }, h('span', { class: 'soft' }, '演示'), chips);
    }

    const LINKED = { off: { on: false }, unknown: { failRead: true }, error: { state: 'error', reason: '证书读不出来，请检查文件路径和权限' }, missing: { unknown: 'Chat-v2' } };
    Object.assign(E, LINKED[new URLSearchParams(location.search).get('entry')]);

    return { section, detailLine, adoptPanel, openAdopt, startAdopt, openCall, values, swap, watch: fn => { watchers.add(fn); return () => watchers.delete(fn); }, stop, takeOver };
  }

  /** 各场景的数据。 */
  function load(scene) {
    if (['entry_first', 'entry_fail', 'entry_empty', 'entry_nohost'].includes(scene)) {
      reset({ on: false, fresh: true, state: 'listening', active: 0, failOnce: scene === 'entry_fail' ? 'coder-32b' : '',
        ids: scene === 'entry_first' ? ['vision-7b', 'vl', 'look/7b'].map(id => ({ id, inst: 'vision-7b' })) : [] });
    } else if (scene === 'entry_list') {
      reset({});
      E.insts['embed-bge'].run = 'stopped'; E.insts['vision-7b'].run = 'loading';
      Object.assign(E.insts, { 'rerank-m3': { run: 'error', direct: '127.0.0.1:18005', key: '', alias: '' } });
      E.ids.push({ id: LONG, inst: 'coder-32b' }, { id: 'bge-m3', inst: 'embed-bge' }, { id: 'rerank', inst: 'rerank-m3' });
      for (const [i, id] of ['vision', 'vision-7b', 'gpt-4o-mini', 'claude-local', 'qwen3', 'qwen3-coder', 'agent', 'tools', 'summary', 'translate', 'fast', 'long', 'draft', 'night'].entries()) E.ids.push({ id, inst: ['vision-7b', 'coder-32b', 'chatbot'][i < 2 ? 0 : 1 + i % 2] });
    } else if (scene === 'entry_ids') {
      reset({});
      E.ids = ['chat', 'chatbot', 'demo_chatbot-9b-v3.2-cot-rl2', 'acme/chatbot:latest', 'fallback'].map(id => ({ id, inst: 'chatbot' })).concat([{ id: 'coder-32b', inst: 'coder-32b' }]);
    } else if (scene === 'entry_none') {
      reset({ ids: [{ id: 'chat', inst: 'coder-32b' }] });
    } else if (scene.startsWith('entry_adopt')) {
      reset({ outcome: { entry_adopt_back: 'restored', entry_adopt_broken: 'broken', entry_adopt_refused: 'refused' }[scene] || 'done' });
      if (scene === 'entry_adopt_nokey') E.insts.chatbot.key = '';
    } else return false;
    return true;
  }
  return { E, create, load, reset, idsOf, ownerOf, problem, readyCount, ensure };
})();

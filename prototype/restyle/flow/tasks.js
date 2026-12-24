/* 框架版本页的安装任务。演示用计时器代替后端，不访问正式接口，分钟数是加速过的。 */
const FlowTasks = (() => {
  const { h, text } = Kit;
  const TURN = FlowChanges.TURN_MS;
  const STAGES = {
    queued: '等待安装', venv: '正在创建虚拟环境', resolve: '正在解析依赖', install: '正在安装到虚拟环境', register: '正在探测并登记框架版本',
    verify: '正在校验 SHA-256', extract: '正在解压', cancelling: '正在取消', completed: '已装好并登记', cancelled: '已取消',
  };
  // 准备模型和安装框架共用这套任务行，只有这几句话不同。下载过的部分留着，可以接着来。
  const MODEL_STAGES = { queued: '等待前一个任务', config: '正在生成模型配置', completed: '已准备好', cancelled: '已取消，下载过的部分还在', interrupted: '服务重启时中断了，下载过的部分还在' };
  const ENDED = ['completed', 'cancelled', 'failed', 'interrupted'], QUIET = ['queued', 'cancelling', 'cancelled'];
  const SOURCED = ['resolve', 'down', 'bytes', 'verify', 'extract', ...ENDED];
  const size = mib => mib >= 1024 ? `${(mib / 1024).toFixed(1)} GiB` : `${Math.max(1, Math.round(mib))} MiB`;
  const bytes = (got, total) => total >= 1024 ? `${(got / 1024).toFixed(1)} / ${(total / 1024).toFixed(1)} GiB` : `${got} MiB / ${total} MiB`;
  const stamp = date => date.toLocaleString('zh-CN', { hour12: false });

  // 每一步是停留的毫秒数和要改的内容。包数和大小取自一次真实安装，时间压缩过。
  const down = (done, left, mib, more = {}) => ({ stage: 'down', done, left, mib, idle: 0, ...more });
  const PYTHON = [
    [900, { stage: 'venv' }], [900, { stage: 'resolve' }], [1400, down(0, 50, 5630)], [700, down(6, 47, 5540)], [700, down(18, 40, 5310)],
    [700, down(31, 31, 5020)], [700, down(44, 19, 4400)], [700, down(53, 10, 3580)], [700, down(57, 6, 3070)], [900, down(60, 3, 2099)],
    [1800, { idle: 3 }], [1100, { idle: 4 }], [1100, { idle: 5 }], [1100, down(61, 2, 1425)], [1300, { used: 110 }], [1300, { idle: 3, used: 113 }],
    [1300, down(62, 1, 567, { used: 114 })], [1100, down(63, 0, 0, { used: 115 })], [900, { stage: 'install', idle: 0 }], [1500, { stage: 'register' }], [1900, { stage: 'completed' }],
  ];
  const BINARY = [
    ...[0, 96, 214, 338, 465, 590, 702, 760].map((got, i) => [i ? 450 : 700, { stage: 'bytes', got, total: 760 }]),
    [500, { stage: 'verify' }], [700, { stage: 'extract' }], [800, { stage: 'register' }], [900, { stage: 'completed' }],
  ];

  function create({ createFold, notify, onDone, label: bandLabel = '安装任务', past: pastTitle = '以前的安装任务' }) {
    let tasks = [], serial = 0;
    const timers = new Set();
    const spoken = h('span', { class: 'sr', role: 'alert' });
    const box = h('section', { class: 'task-band is-empty', 'aria-label': bandLabel });
    const pastBox = h('div', { class: 'task-past' });
    const fold = createFold({ title: pastTitle, content: pastBox });
    const later = (ms, run) => { const id = setTimeout(() => { timers.delete(id); run(); }, ms); timers.add(id); return id; };
    const same = (a, b) => a.fw === b.fw && a.ver === b.ver && a.asset === b.asset;
    const retried = task => task.stage === 'failed' && tasks.some(other => other.created > task.created && other.stage !== 'cancelled' && same(other, task));
    const isPast = task => !task.cleanup && (task.earlier || retried(task));

    function makeRow(task) {
      const label = `${task.name} ${task.ver}`;
      const src = h('span', { class: 'task-src' }), line = h('div', { class: 'task-line' }), idle = h('span', null), used = h('span', { class: 'warn-fg' });
      const hints = h('div', { class: 'task-hints' }, idle, used), note = h('div', { class: 'task-note' }, line, hints);
      const fill = h('div', { class: 'task-progress-fill' }), bar = h('div', { class: 'task-progress', role: 'progressbar', 'aria-label': label }, fill);
      const stop = h('button', { 'data-verb': 'cancel', type: 'button', class: 'btn ghost sm', 'aria-label': `取消 ${label}`, onclick: () => cancel(task) }, '取消');
      const again = h('button', { 'data-verb': 'refresh', type: 'button', class: 'btn ghost sm', 'aria-label': `继续准备 ${label}`, hidden: true, onclick: () => resume(task) }, '继续');
      const el = h('div', { class: 'task-item', role: 'group', 'aria-label': label }, h('div', { class: 'task-name' }, h('strong', null, label), src), bar, note, stop, again);
      const words = task.kind === 'model' ? { ...STAGES, ...MODEL_STAGES } : STAGES;
      let shown = null;
      // quiet 表示这次直接到位。数字变化从不带动效，只有换阶段和提示第一次出现时由淡变实。
      function paint(quiet = false) {
        const { stage } = task, ended = ENDED.includes(stage), before = { src: !src.hidden, idle: !idle.hidden, used: !used.hidden };
        el.classList.toggle('no-bar', stage !== 'bytes');
        el.classList.toggle('is-ended', ended);
        el.classList.toggle('is-down', stage === 'down');
        el.classList.toggle('is-failed', stage === 'failed');
        bar.hidden = stage !== 'bytes';
        if (stage === 'bytes') { fill.style.width = `${task.got / task.total * 100}%`; bar.setAttribute('aria-valuenow', Math.round(task.got / task.total * 100)); }
        text(src, task.source);
        src.hidden = !SOURCED.includes(stage);
        line.classList.toggle('soft', QUIET.includes(stage));
        if (stage === 'failed') line.replaceChildren(h('b', { class: 'bad-fg' }, task.kind === 'model' ? '准备失败' : '安装失败'), h('span', { class: 'task-time num' }, stamp(task.at)));
        else if (stage === 'bytes') line.replaceChildren(`${bytes(task.got, task.total)}，${task.what || '正在下载'}`);
        else if (stage === 'down') line.replaceChildren(`下载中，已下完 ${task.done} 个包`, ...(task.left ? ['，还有 ', h('b', null, task.left), ' 个没下完，', h('span', { class: 'keep' }, '共约 ', h('b', null, size(task.mib)))] : []));
        else line.replaceChildren(words[stage]);
        const live = !ended && stage !== 'cancelling';
        idle.hidden = !(stage === 'down' && task.done > 0 && task.left > 0 && task.idle >= 3);
        used.hidden = !(live && task.used >= 110);
        text(idle, `上一个包在 ${task.idle} 分钟前下完`);
        text(used, `已用 ${task.used} 分钟，满 120 分钟会停止`);
        hints.hidden = idle.hidden && used.hidden;
        note.querySelectorAll('.task-tip, .task-why').forEach(node => node.remove());
        if (task.cleanup) note.append(h('div', { class: 'task-tip warn-fg' }, '残留目录还没清理完，服务恢复时会自动重试'));
        if (stage === 'failed') note.append(h('div', { class: 'task-why' }, task.error));
        if (ended && document.activeElement === stop) { line.tabIndex = -1; line.focus({ preventScroll: true }); }
        stop.hidden = ended;
        again.hidden = !(task.kind === 'model' && ended && stage !== 'completed');
        stop.setAttribute('aria-disabled', String(stage === 'cancelling'));
        // 上一次的淡入还没走完就要直接换字，先把它收掉，新字第一帧就是实的。
        if (quiet) for (const anim of note.getAnimations({ subtree: true })) anim.finish();
        else if (shown !== null && el.isConnected) {
          if (shown !== stage) FlowChanges.appear(line, 0, 0);
          if (!src.hidden && !before.src) FlowChanges.appear(src, 0, 0);
          if (!idle.hidden && !before.idle) FlowChanges.appear(idle, 0, 0);
          if (!used.hidden && !before.used) FlowChanges.appear(used, 0, 0);
        }
        shown = stage;
      }
      task.row = { el, paint };
      paint(true);
      return task;
    }

    // 有新失败时整批直接到位，正在走的动画和影子先收掉，错误第一帧就能看全。
    function settle() {
      FlowChanges.clear();
      for (const anim of box.getAnimations({ subtree: true })) anim.finish();
      document.querySelectorAll('[data-fading]').forEach(node => node.remove());
    }
    function layout({ lead, wait, quiet = false } = {}) {
      const past = tasks.filter(isPast), now = tasks.filter(task => !past.includes(task));
      const old = new Set([...box.querySelectorAll(':scope > .task-item')]), next = new Set(now.map(task => task.row.el));
      const hadFold = fold.el.isConnected, count = pastBox.children.length, fresh = now.filter(task => !old.has(task.row.el));
      const place = (parent, nodes) => {
        for (const node of [...parent.children]) if (!nodes.includes(node)) node.remove();
        nodes.forEach((node, i) => { if (parent.children[i] !== node) parent.insertBefore(node, parent.children[i] || null); });
      };
      const apply = () => {
        place(box, [spoken, ...now.map(task => task.row.el), ...(past.length ? [fold.el] : [])]);
        place(pastBox, past.map(task => task.row.el));
        text(fold.sum, `${past.length} 个`);
        box.classList.toggle('is-empty', !tasks.length);
      };
      if (quiet) { apply(); return; }
      for (const el of old) if (!next.has(el)) FlowChanges.fade(el, 4);
      if (hadFold && !past.length) FlowChanges.fade(fold.el);
      const stay = [...old].filter(el => next.has(el));
      FlowChanges.resize(box, () => Kit.flipY(hadFold && past.length ? [...stay, fold.el] : stay, apply, TURN));
      for (const task of fresh) {
        if (task === lead) FlowChanges.arrive(task.row.el, 0, 0, wait);
        else FlowChanges.arrive(task.row.el, 0, 4);
      }
      if (past.length && !hadFold) FlowChanges.arrive(fold.el, 0, 0);
      else if (past.length !== count && !fold.isOpen()) FlowChanges.appear(fold.sum, 0, past.length > count ? -4 : 4);
    }
    const add = data => makeRow({ asset: '', source: '官方源', stage: 'queued', done: 0, left: 0, mib: 0, idle: 0, used: 0, created: ++serial, ...data });

    function change(task, patch) {
      Object.assign(task, patch);
      if (task.stage === 'failed') {
        settle();
        task.at = new Date();
        task.row.paint(true);
        layout({ quiet: true });
        text(spoken, `${task.name} ${task.ver} ${task.kind === 'model' ? '准备' : '安装'}失败`);
        return;
      }
      FlowChanges.resize(task.row.el, () => task.row.paint());
      if (task.stage === 'completed') onDone(task);
    }
    function play(task, steps) {
      const [first, ...rest] = steps;
      if (!first) return;
      task.timer = later(first[0], () => { change(task, first[1]); play(task, rest); });
    }
    function halt(task) { clearTimeout(task.timer); timers.delete(task.timer); }
    // 取消前后两次换字都直接换，返回再快也不会忽明忽暗。
    function cancel(task) {
      if (task.stage === 'cancelling') return;
      halt(task);
      task.stage = 'cancelling';
      FlowChanges.resize(task.row.el, () => task.row.paint(true));
      task.timer = later(1100, () => {
        task.stage = 'cancelled';
        FlowChanges.resize(task.row.el, () => task.row.paint(true));
        layout();
      });
    }

    // 从断开的地方接着下，已经走完的步骤不重来。
    function resume(task) {
      const from = task.steps.findIndex(([, patch]) => patch.stage === 'bytes' && patch.what === task.what && patch.got > task.got);
      FlowChanges.resize(task.row.el, () => { task.stage = 'queued'; task.earlier = false; task.row.paint(true); });
      play(task, task.steps.slice(Math.max(0, from)));
    }

    return {
      el: box,
      load(list) { tasks = list.map(add).reverse(); layout({ quiet: true }); },
      /** wait 是新任务等多久再显出来：面板同时收起时要等它基本收完。 */
      install(data, wait = .4) {
        if (tasks.some(task => same(task, { asset: '', ...data }) && !ENDED.includes(task.stage))) { notify(data.kind === 'model' ? '这个模型正在准备。' : '这个安装包正在安装。'); return false; }
        const task = add(data);
        tasks.unshift(task);
        layout({ lead: task, wait });
        play(task, data.steps || (['llama.cpp', 'strata'].includes(data.fw) ? BINARY : PYTHON));
        return true;
      },
      fail(fw, error) {
        const task = tasks.find(item => item.fw === fw && !ENDED.includes(item.stage) && item.stage !== 'cancelling');
        if (!task) return false;
        halt(task);
        change(task, { stage: 'failed', error });
        return true;
      },
      destroy() { for (const id of timers) clearTimeout(id); timers.clear(); },
    };
  }
  return { create };
})();

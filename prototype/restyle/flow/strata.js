/* 准备 Strata 模型：先选系列再选规格，或者用本机已有的权重。清单来自 Strata 0.2.41 自带的模型表，
   占用按样例机器（24 GiB 显存、64 GiB 内存）粗算，演示不访问正式接口。 */
const FlowStrata = (() => {
  const { h, text } = Kit;
  const VRAM = 21.5, RAM = 52;
  const ctx = (...k) => k.map(n => n * 1024);
  const WIDE = ctx(8, 32, 64, 128, 256, 512), MID = ctx(8, 32, 64, 128), LONG = ctx(8, 32, 64, 128, 256);
  // 每个规格是：名称、下载大小（GiB）、说明。engine 是要单独下载的引擎包，已经装过的不再下载。
  const FAMILIES = [
    { id: 'qwen36', title: 'Qwen3.6-35B-A3B', about: 'Qwen 的 35B 专家模型，每次用 3B。Apache 2.0。', vision: true, ctx: WIDE, rec: 'UD-Q4_K_XL', sizes: [
      ['UD-Q4_K_XL', 21.3, '4 位，最小'], ['UD-Q6_K_XL', 30.4, '6 位，更接近原模型'], ['Q8_0', 35.2, '8 位，最接近原模型']] },
    { id: 'ornith', title: 'Ornith-1.5-35B-A3B', about: 'Ornith AI 的 35B 专家模型，每次用 3B。', vision: true, ctx: WIDE, rec: 'Q4_K_M', sizes: [
      ['Q4_K_M', 20.2, '4 位，最小'], ['Q5_K_M', 23.6, '5 位'], ['Q6_K', 27.2, '6 位'], ['Q8_0', 35.2, '8 位']] },
    { id: 'qwen4', title: 'Qwen4-35B-A3B', about: '能看图，可以开关思考。', vision: true, ctx: WIDE, engine: ['Qwen4 引擎', 618], rec: 'Balanced', sizes: [
      ['Compact', 35.7, '最小，适合 12 到 16 GB 显卡'], ['Balanced', 44.6, '适合 24 GB 显卡'], ['Ultra', 47.2, '质量最好'],
      ['UD-IQ3_XXS', 29.2, 'Unsloth，3 位'], ['UD-IQ4_XS', 32.3, 'Unsloth，4 位'], ['UD-Q4_K_XL', 36.2, 'Unsloth，4 位'], ['UD-Q5_K_XL', 42.7, 'Unsloth，5 位'],
      ['UD-Q6_K_XL', 51.0, 'Unsloth，6 位'], ['UD-Q8_K_XL', 60.4, 'Unsloth，8 位'], ['GSQ-RCO-IQ2_S', 33.5, '2 位'], ['GSQ-RCO-IQ3_S', 36.6, '3 位']] },
    { id: 'glimmer', title: 'Muse-Glimmer 1.5 30B', about: 'Meta 的 30B 稠密模型，能看图。', vision: true, ctx: LONG, engine: ['Glimmer 引擎', 573], rec: 'UD-Q4_K_XL', sizes: [
      ['GSQ-RCO-IQ2_XS', 13.7, '2 位，适合 12 GB 显卡'], ['GSQ-RCO-IQ3_S', 15.9, '3 位'], ['UD-Q4_K_XL', 18.1, 'Unsloth，4 位'], ['UD-Q6_K_XL', 27.8, 'Unsloth，6 位'], ['Q8_0', 31.0, '8 位']] },
    { id: 'inkling', title: 'Inkling-2-Mini', about: 'Thinking Machines 的 26B 专家模型。', vision: true, ctx: LONG, engine: ['Inkling 引擎', 445], rec: 'SQ-20', sizes: [
      ['SQ-10', 10.9, '最小'], ['SQ-15', 14.4, '适合 16 GB 显卡'], ['SQ-20', 19.2, '无损，适合 24 GB 显卡']] },
    { id: 'qwen', title: 'Qwen3.8-Flash-Next', about: 'Qwen 的 125B 专家模型，专家主要放在内存里。', vision: true, ctx: WIDE, rec: 'IQ3_XXS', sizes: [
      ['Q2_0', 61.8, '2 位，最快'], ['IQ2_XS', 63.3, '2 位'], ['IQ3_XXS', 70.6, '3 位'], ['IQ3_S', 77.9, '3 位，质量更好']] },
    { id: 'coder', title: 'Qwen3.8-Flash-Next Coder', about: '写代码用的精简版。', ctx: WIDE, rec: 'IQ1_M', sizes: [['IQ1_M', 54.4, '裁掉一部分专家，内存占用最少']] },
    { id: 'swift', title: 'Swift 1.5', about: 'Qwen3.8-Flash-Next 的微调版。', ctx: WIDE, rec: 'IQ3_XXS', sizes: [['IQ2_XS', 63.3, '2 位'], ['IQ3_XXS', 70.6, '3 位'], ['IQ3_S', 77.9, '3 位，质量更好']] },
    { id: 'unsloth', title: 'Qwen3.8-Flash-Next（Unsloth）', about: 'Unsloth 量化的 125B 专家模型。', ctx: WIDE, rec: 'UD-IQ3_XXS', sizes: [
      ['UD-IQ1_M', 63.3, '1 位'], ['UD-Q2_K_XL', 74.1, '2 位'], ['UD-IQ3_XXS', 77.9, '3 位'], ['UD-IQ4_XS', 87.3, '4 位'], ['UD-Q4_K_XL', 103.7, '4 位'], ['Q8_0', 175.3, '8 位']] },
    { id: 'gyro', title: 'Qwen3.8-Flash-Next（Gyro）', about: '占内存更少，但更慢。', ctx: WIDE, rec: 'Gyro-S', sizes: [['Gyro-S', 54.5, '小'], ['Gyro-M', 85.7, '中']] },
    { id: 'nvfp4', title: 'Qwen3.8-Flash-Next（NVFP4）', about: 'NVIDIA 4 位浮点格式。', ctx: WIDE, rec: 'NVFP4-QAD', sizes: [['NVFP4-QAD', 95.2, '量化训练版'], ['NVFP4', 119.2, '4 位浮点']] },
    { id: 'hy4', title: 'Hy4-Flash', about: '腾讯的 220B 专家模型，每次用 12B。', ctx: MID, engine: ['Hy4 引擎', 427], rec: 'SQ-64', sizes: [
      ['SQ-64', 121.5, '适合 64 GB 内存'], ['SQ-96', 147.2, '适合 96 GB 内存'], ['SQ-128', 169.7, '适合 128 GB 内存']] },
    { id: 'nemochonk', title: 'NemoChonk-Nano-95B', about: 'Mistral 的 95B 专家模型，每次用 7B。', vision: true, ctx: LONG, engine: ['NemoChonk 引擎', 563], rec: 'Compact', sizes: [['Compact', 37.3, '内存较少时用'], ['Ultra', 48.9, '质量最好']] },
    { id: 'ling', title: 'Ling-3.2-Air', about: '100B 专家模型，每次用 6B。', vision: true, ctx: LONG, engine: ['Ling 引擎', 51], rec: 'SQ-96', sizes: [['SQ-96', 82.6, '只有这一个规格']] },
  ];
  // 缺少官方摘要的规格不能在线准备，下完也没法核对。DeepSeek-V4.1 三个规格都缺，另拿一个规格演示只有部分缺的样子。
  const NO_SHA = '缺少官方摘要，下完没法核对。可以在「用本机已有的权重」里指定。';
  FAMILIES.push({ id: 'dsv41', title: 'DeepSeek-V4.1-Flash', about: 'DeepSeek 的专家模型。', ctx: MID, offline: ['IQ2_XS', 'IQ3_S', 'Q4_K_M'], rec: 'IQ3_S', sizes: [['IQ2_XS', 74.2, '2 位'], ['IQ3_S', 96.5, '3 位'], ['Q4_K_M', 131.0, '4 位']] });
  FAMILIES.find(f => f.id === 'unsloth').offline = ['Q8_0'];
  const isOff = (fam, name) => Boolean(fam.offline?.includes(name));
  const firstOk = fam => (isOff(fam, fam.rec) ? fam.sizes.find(([name]) => !isOff(fam, name))?.[0] ?? null : fam.rec);
  const LOCAL = [
    { name: 'Qwen3.6-35B-A3B-UD-Q4_K_XL.gguf', dir: '/srv/models/gguf', size: 21.3, as: 'Qwen3.6-35B-A3B UD-Q4_K_XL，和官方文件大小一致', fam: 'qwen36', spec: 'UD-Q4_K_XL' },
    { name: 'my-qwen35moe-tune-Q4_K_M.gguf', dir: '/srv/models/gguf', size: 20.4, as: '按 Qwen3.6-35B-A3B 的微调版处理', fam: 'qwen36', spec: '微调版' },
    { name: 'demo_chatbot-9b-v3.2-cot-rl2-Q4_K_M.gguf', dir: '/srv/models/gguf', size: 5.6, no: 'Strata 不支持 qwen35 架构，请用 llama.cpp' },
  ];
  const gib = n => `${n >= 100 ? Math.round(n) : n.toFixed(1)} GiB`;
  const ctxText = n => `${n / 1024}K`;

  function usage(size) {
    const total = size * .95 + 1.4, vram = Math.min(total, VRAM), ram = Math.min(total - vram, RAM), disk = Math.max(0, total - vram - ram);
    return { vram, ram, disk };
  }
  const configPath = (fam, spec) => `/var/lib/local-llm-monitor/strata/install/strata-${fam}-${spec}.json`.toLowerCase();
  // 准备好的模型和手工填的权重走同一个下拉。
  function prepared(famId, spec, size) {
    const fam = FAMILIES.find(f => f.id === famId), u = usage(size);
    return { path: configPath(famId, spec), fmt: 'Strata', size: gib(size), label: `${fam.title} ${spec}`, base: u.vram, ram: u.ram, disk: u.disk,
      meta: [fam.engine ? fam.engine[0] : '主引擎', fam.vision && '能看图', `最长上下文 ${Math.max(...fam.ctx).toLocaleString('en-US')}`].filter(Boolean) };
  }

  /** 下载各步的演示节奏。引擎包按 MiB，权重按 GiB 换算成 MiB。 */
  function steps(fam, size, local) {
    const run = (total, what, n) => Array.from({ length: n + 1 }, (_, i) => [i ? 420 : 600, { stage: 'bytes', got: Math.round(total * i / n), total, what }]);
    return [
      ...(fam.engine && !fam.engine[2] ? run(fam.engine[1], `正在下载 ${fam.engine[0]}`, 4) : []),
      ...(local ? [] : run(Math.round(size * 1024), '正在下载权重', 9)),
      [500, { stage: 'verify' }], [900, { stage: 'config' }], [1100, { stage: 'completed' }],
    ];
  }

  function create({ createDisclosure, dirs, onStart, onToggle, family }) {
    const P = { tab: 'official', fam: FAMILIES.find(f => f.id === family) || FAMILIES[0], all: false };
    P.spec = firstOk(P.fam);
    const id = name => `st-${name}`;
    const field = (label, control, hint) => h('div', { class: 'field' }, h('label', { for: control.id }, label), control, hint);
    const option = (value, label) => h('option', { value }, label);

    /* ---------- 官方模型 ---------- */
    const famSel = h('select', { id: id('fam'), class: 'select', onchange: e => pickFamily(e.target.value) },
      FAMILIES.map(f => option(f.id, `${f.title} · ${f.sizes.length} 个规格`)));
    const famHint = h('span', { class: 'field-hint' });
    const specBox = h('div', { class: 'spec-list', role: 'radiogroup', 'aria-label': '规格' });
    const moreBtn = h('button', { type: 'button', class: 'btn ghost sm', onclick: () => { P.all = true; FlowChanges.resize(specHost, paintSpecs); specBox.querySelector('[aria-checked="true"]')?.focus({ preventScroll: true }); } });
    const specHost = h('div', null,
      h('div', { class: 'spec-cols', 'aria-hidden': 'true' }, ['规格', '下载', '显存', '内存', ''].map(t => h('span', null, t))), specBox, moreBtn);
    const cell = (label, value) => h('span', { class: 'tier-cell num', 'data-label': label }, value);
    function paintSpecs() {
      const { sizes, rec } = P.fam, short = sizes.length > 6 && !P.all;
      // 收起时留下推荐的和当前选中的，其余按原来的顺序补到 5 个。
      const keep = new Set([rec, P.spec]);
      for (const [name] of sizes) if (keep.size < 5) keep.add(name);
      specBox.replaceChildren(...sizes.filter(([name]) => !short || keep.has(name)).map(([name, size, about]) => {
        const off = isOff(P.fam, name), u = usage(size), on = name === P.spec, note = off ? about : u.disk > .5 ? `${about}。另有 ${gib(u.disk)} 边跑边从硬盘读，明显变慢` : about;
        return h('button', { type: 'button', role: 'radio', class: 'spec-row', 'aria-checked': String(on), tabindex: on ? 0 : -1, disabled: off, 'data-spec': name, onclick: () => pickSpec(name) },
          h('span', { class: 'spec-name' }, h('strong', null, name, name === rec && !off ? h('span', { class: 'badge accent' }, '推荐') : null), h('small', null, note)),
          cell('下载', gib(size)), cell('显存', gib(u.vram)), cell('内存', gib(u.ram)),
          h('span', { class: 'tier-fit' }, h('span', { class: `badge ${off || u.disk > .5 ? 'warn' : 'good'}` }, off ? '不能在线准备' : u.disk > .5 ? '较慢' : '放得下')),
          off ? h('small', { class: 'spec-why' }, NO_SHA) : null);
      }));
      moreBtn.hidden = !short;
      text(moreBtn, `显示全部 ${sizes.length} 个规格`);
    }
    specBox.addEventListener('keydown', e => {
      const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
      if (!step) return;
      e.preventDefault();
      const rows = [...specBox.children].filter(row => !row.disabled), next = rows[(rows.indexOf(document.activeElement) + step + rows.length) % rows.length];
      pickSpec(next.dataset.spec);
      specBox.querySelector('[aria-checked="true"]').focus({ preventScroll: true });
    });
    function pickSpec(name) {
      P.spec = name;
      for (const row of specBox.children) { const on = row.dataset.spec === name; row.setAttribute('aria-checked', String(on)); row.tabIndex = on ? 0 : -1; }
      sync();
    }
    function pickFamily(famId) {
      Object.assign(P, { fam: FAMILIES.find(f => f.id === famId), all: false });
      P.spec = firstOk(P.fam);
      FlowChanges.resize(specHost, paintSpecs);
      syncOptions();
      sync();
    }

    /* ---------- 准备选项 ---------- */
    const dirSel = h('select', { id: id('dir'), class: 'select mono' }, dirs.map(d => option(d, `${d}/strata`)));
    const ctxSel = h('select', { id: id('ctx'), class: 'select' });
    const srcSel = h('select', { id: id('src'), class: 'select' }, option('official', 'Hugging Face 官方'), option('mirror', '国内镜像 hf-mirror.com'));
    const seeChk = h('input', { type: 'checkbox', checked: true });
    const seeRow = h('label', { class: 'check-row' }, seeChk, '带上看图部分');
    function syncOptions() {
      const now = Number(ctxSel.value) || 128 * 1024, list = P.fam.ctx;
      ctxSel.replaceChildren(...list.map(n => option(n, `${ctxText(n)}`)));
      ctxSel.value = String(list.includes(now) ? now : Math.min(128 * 1024, Math.max(...list)));
      seeRow.hidden = !P.fam.vision;
      text(famHint, P.fam.about);
    }
    const goBtn = h('button', { type: 'button', class: 'btn primary', onclick: () => start(P.fam, P.spec, P.fam.sizes.find(s => s[0] === P.spec)[1]) });
    const goHint = h('p', { class: 'field-hint', style: 'margin:0' });
    function sync() {
      goBtn.disabled = !P.spec;
      if (!P.spec) { text(goBtn, '开始准备'); text(goHint, '这个系列都不能在线准备，换一个系列，或者用本机已有的权重。'); return; }
      const size = P.fam.sizes.find(s => s[0] === P.spec)[1], engine = P.fam.engine && !P.fam.engine[2] ? P.fam.engine : null;
      text(goBtn, `开始准备，下载 ${gib(size)}`);
      text(goHint, `${engine ? `会先下载 ${engine[0]}，${engine[1]} MiB。` : ''}断开后能接着下，每个文件都核对官方 SHA-256。`);
    }
    const official = h('div', { class: 'stack' },
      field('模型系列', famSel, famHint), specHost,
      h('div', { class: 'field-grid c3' }, field('存放到', dirSel), field('上下文', ctxSel), field('下载来源', srcSel)), seeRow,
      h('div', { class: 'row' }, goBtn, goHint));

    /* ---------- 本机已有的权重 ---------- */
    const local = h('div', { class: 'stack' }, h('p', { class: 'page-sub' }, '从模型目录里找到的 GGUF。原文件不移动也不改动，自己下载的和微调过的都能用。'),
      h('div', { class: 'line-list' }, LOCAL.map(f => h('div', { class: 'line-item' }, h('div', { class: 'line-row' },
        h('div', { class: 'line-main' }, h('div', { class: `line-name${f.no ? ' soft' : ''}` }, f.name),
          h('div', { class: 'line-sub' }, h('span', { class: 'num' }, gib(f.size)), h('span', null, f.no || f.as))),
        f.no ? null : h('button', { type: 'button', class: 'btn', onclick: () => start(FAMILIES.find(x => x.id === f.fam), f.spec, f.size, true) }, '用它准备'))))));

    /* ---------- 两个标签 ---------- */
    const tabs = new Map(), panes = new Map([['official', official], ['local', local]]), pages = FlowChanges.pager(panes);
    const bar = h('div', { class: 'tabs-bar', role: 'tablist', 'aria-label': '模型来源' }, [['official', '下载官方模型'], ['local', '用本机已有的权重']].map(([key, label]) => {
      const btn = h('button', { type: 'button', role: 'tab', class: 'tab-btn', onclick: () => show(key) }, label);
      tabs.set(key, btn);
      return btn;
    }));
    bar.addEventListener('keydown', e => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault();
      const next = P.tab === 'official' ? 'local' : 'official';
      tabs.get(next).focus({ preventScroll: true });
      show(next);
    });
    const mark = Kit.glider(bar, { axis: 'x', duration: FlowChanges.TURN_MS });
    const host = h('div', { class: 'acquire-panes' }, official, local);
    function show(key, immediate = false) {
      const dir = key === P.tab ? 0 : key === 'local' ? 1 : -1;
      P.tab = key;
      for (const [k, btn] of tabs) { btn.setAttribute('aria-selected', String(k === key)); btn.tabIndex = k === key ? 0 : -1; }
      const turn = () => pages.show(key, { dir, row: true, immediate, lead: () => mark.moveTo(tabs.get(key), immediate) });
      if (immediate) turn(); else FlowChanges.resize(host, turn, FlowChanges.TURN_MS);
    }

    const disc = createDisclosure(h('div', { class: 'prepare-wrap' }, h('section', { class: 'acquire-box', 'aria-label': '准备新模型' }, bar, host)));
    function setOpen(open, trigger = null, immediate = false) {
      disc.setOpen(open, trigger, immediate);
      onToggle(open);
      if (open) requestAnimationFrame(() => mark.moveTo(tabs.get(P.tab), true));
    }
    function start(fam, spec, size, isLocal = false) {
      onStart({ fam, spec, size, task: { fw: 'strata', name: fam.title, ver: spec, kind: 'model', source: isLocal ? '本机权重' : srcSel.value === 'mirror' ? 'hf-mirror.com' : 'Hugging Face', steps: steps(fam, size, isLocal) } });
      if (fam.engine) fam.engine[2] = true;
    }
    pages.show('official', { immediate: true });
    for (const [k, btn] of tabs) { btn.setAttribute('aria-selected', String(k === 'official')); btn.tabIndex = k === 'official' ? 0 : -1; }
    famSel.value = P.fam.id;
    paintSpecs(); syncOptions(); sync();
    return { shell: disc.shell, isOpen: disc.isOpen, setOpen, destroy: () => mark.destroy() };
  }

  return { create, prepared, FAMILIES };
})();

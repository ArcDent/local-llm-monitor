/*
 * 管理首页和管理子页：开启生产、统一端口、模型与目录、框架版本、接管已有服务、开机自启顺序、后台任务。
 */
(function (root) {
  'use strict';
  const { h, Fragment } = preact, { useState, useLayoutEffect } = preactHooks;
  const { Icon, Pour, Shape } = Strands;
  const { Swap, Fold, Glider, Rows } = Moves;

  function createOps(ctx) {
    const { S, m, commit, snack, openSub, openDetail, startBind, Head, Lost, Pill, Note, BackBar, Go, More, later, layer, Check, TaskStrip, radios, radioRows, confirmAction, EditBox, beginEdit, protect } = ctx;
    const segment = subSeg => { if (S.subSeg !== subSeg) protect(() => commit({ subSeg, edit: null })); };
    const isFull = () => m().key === 'full';
    const keyName = () => (m().key === 'read' ? '只读' : '看和启停');
    const Gate = ({ title }) => h(Note, { row: h(Pill, { main: true, onClick: e => startBind('scan', 'key', e) }, '更换管理密钥') },
      `${title}需要「完全」权限的管理密钥，现在这把是「${keyName()}」。`);
    const Section = ({ title, right, children, ...rest }) => h('section', { class: 'section', ...rest },
      (title || right) && h('div', { class: 'sec-head' }, h('h2', { class: 'cap' }, title), right), children);
    const Seg = ({ items, now }) => h('div', { class: 'seg-bar' },
      items.map(([k, name]) => h('button', { key: k, 'aria-selected': now === k, onClick: () => segment(k) }, name)),
      h(Glider, { index: items.findIndex(i => i[0] === now), count: items.length, ms: 260, full: true }));
    const running = x => x.tasks.filter(t => ['queued', 'running'].includes(t.state));

    /* ---------- 管理首页 ---------- */
    const rights = x => {
      const full = x.key === 'full', eligible = x.takeover.filter(t => t.eligible).length, busy = running(x).length, bad = x.tasks.some(t => t.state === 'failed');
      return {
        full, busy, bad,
        entry: x.forward.enabled ? `监听中 · :${x.forward.listen.split(':').pop()}` : '未开启',
        models: full ? `${x.models.length} 个权重` : '需完全权限',
        frameworks: `${x.frameworks.length} 个已登记`,
        tasks: busy ? `${busy} 项进行中` : bad ? '有任务失败' : x.tasks.length ? `最近 ${x.tasks.length} 条` : '没有记录',
        takeover: full ? (eligible ? `发现 ${eligible} 个可接管` : '没有发现') : '需完全权限',
        autostart: full ? `${x.insts.filter(i => i.autostart).length} 个自启` : '需完全权限',
      };
    };
    function OpsHome() {
      const x = m(), r = rights(x), full = r.full;
      return layer('ops', x.offline ? 'late' : '',
        h(Head, { x }),
        h(Lost, { key: `ops-${x.id}:${S.v0}`, x, at: 'ops' }),
        full ? h('div', { class: 'ops-quick', 'data-ops-block': 'quick' },
          h('button', { class: 'btn main', disabled: x.offline, onClick: e => openSub('launch', e) }, h(Icon, { name: 'plus', size: 16 }), '开启生产'),
          h('button', { class: 'btn', disabled: x.offline, onClick: e => openSub('models', e, 'strata') }, '准备新模型'))
          : h('div', { 'data-ops-block': 'quick' }, h(Note, { row: h(Pill, { onClick: e => startBind('scan', 'key', e) }, '更换管理密钥') }, `现在的管理密钥是「${keyName()}」，开启生产、改端口和管理模型需要「完全」权限。`)),
        h('div', { class: 'list ops-tasks' }, r.busy ? h(TaskStrip, { x }) : h(Go, { id: 'tasks', name: '后台任务', right: r.tasks, tone: r.bad ? 'bad' : '', onClick: e => openSub('tasks', e) })),
        h(Section, { title: '服务与资源', 'data-ops-block': 'core' }, h('div', { class: 'list' },
          h(Go, { id: 'entry', name: '统一端口', right: r.entry, tone: x.forward.outdated ? 'warn' : '', onClick: e => openSub('entry', e) }),
          h(Go, { id: 'models', name: '模型与目录', right: r.models, onClick: e => openSub('models', e) }),
          h(Go, { id: 'frameworks', name: '框架版本', right: r.frameworks, onClick: e => openSub('frameworks', e) }))),
        h(Section, { title: '生产实例', 'data-ops-block': 'sys' }, h('div', { class: 'list' },
          h(Go, { id: 'takeover', name: '接管已有服务', right: r.takeover, onClick: e => openSub('takeover', e) }),
          h(Go, { id: 'autostart', name: '开机自启顺序', right: r.autostart, onClick: e => openSub('autostart', e) }))));
    }

    /* ---------- 1. 开启生产 ---------- */
    const slug = (name, n) => name.replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, n).replace(/^-|-$/g, '');
    function launchPick() {
      const x = m(), lf = S.launch, fw = x.frameworks.find(f => f.id === lf.fwId) || x.frameworks[0];
      const candidates = x.models.filter(md => md.role !== '配套权重' && (!fw || md.fws.includes(fw.framework)));
      const model = candidates.find(md => md.path === lf.modelPath) || candidates[0];
      const tiers = model ? Data.recommendFor(fw?.id, model.path) : [];
      return { fw, candidates, model, tiers, tier: tiers.find(t => t.id === lf.tierId && !t.unavailable) || tiers.find(t => !t.unavailable) };
    }
    function LaunchPage() {
      useLayoutEffect(ctx.controlStates);
      const x = m(), full = isFull(), lf = S.launch, { fw, candidates, model, tiers, tier } = launchPick();
      const [query, setQuery] = useState('');
      const patch = p => commit({ draftLaunch: S.draftLaunch || !('open' in p && Object.keys(p).length === 1), formError: '', launch: { ...S.launch, ...p } });
      const open = k => patch({ open: lf.open === k ? null : k });
      // 圆点先点亮 120ms，看清选了哪项再收成一行；期间又点了别的，以最后一次为准。
      const settle = () => { const ticket = S.pickTicket = (S.pickTicket || 0) + 1, at = lf.open; later(Motion.still() ? 0 : 120 * Motion.rate(), () => { if (ticket === S.pickTicket && S.sub?.kind === 'launch' && S.launch.open === at) commit({ launch: { ...S.launch, open: null } }); }); };
      const pickModel = (md, more = {}) => {
        const t = md && Data.recommendFor(more.fwId || fw?.id, md.path).find(t => !t.unavailable), name = md ? slug(md.name, 22) : '';
        patch({ ...more, modelPath: md?.path || '', tierId: t?.id || 'speed', ctx: String(t?.ctx || 32768), parallel: String(t?.parallel || 1), name, modelIds: name }); settle();
      };
      function choose(t) {
        if (t === tier) return;
        const apply = () => patch({ tierId: t.id, ctx: String(t.ctx), parallel: String(t.parallel), ignoreWarn: false });
        if (+lf.ctx !== tier.ctx || +lf.parallel !== tier.parallel) confirmAction('用推荐配置覆盖手工参数？', '覆盖参数', apply, '', false); else apply();
      }
      const custom = lf.portMode === 'custom', addr = custom ? `${lf.host}:${lf.port}` : '自动分配地址';
      const cmd = fw && model ? `${fw.framework === 'llama.cpp' ? 'llama-server' : fw.framework.toLowerCase()} --model ${model.path} --host ${custom ? lf.host : '127.0.0.1'} --port ${custom ? lf.port : '自动分配'} --ctx-size ${lf.ctx || tier?.ctx || 32768} --parallel ${lf.parallel || tier?.parallel || 1}` : '';
      const shown = candidates.filter(md => md.name.toLowerCase().includes(query.toLowerCase()));

      return layer('sub', 'sub sub-launch',
        h(BackBar, { title: '开启生产' }),
        x.offline && h(Note, { tone: 'bad' }, '推理机器离线，推荐配置已过期。填过的内容会保留。'),
        S.formError && h('p', { class: 'err', role: 'alert' }, S.formError),
        !full ? h(Gate, { title: '开启生产' })
          : !x.frameworks.length ? h(Note, { row: h(Pill, { main: true, onClick: e => openSub('frameworks', e, 'install') }, '去安装框架版本') }, '还没有已登记的框架版本，请先安装一个。')
            : h(Fragment, null,
              h('div', { class: 'list pick-list' },
                h(More, { name: '框架版本', right: fw ? `${fw.framework} ${fw.version}` : '请选择', open: lf.open === 'fw', onClick: () => open('fw') },
                  radioRows(x.frameworks.map(f => [f.id, `${f.framework} ${f.version}`]), fw?.id, id => { const f = x.frameworks.find(y => y.id === id); pickModel(x.models.find(md => md.fws.includes(f.framework) && md.role !== '配套权重'), { fwId: id }); })),
                h(More, { name: fw?.framework === 'Strata' ? '模型配置' : '模型权重', right: model?.name || '没有可用的', open: lf.open === 'model', onClick: () => open('model') },
                  candidates.length > 12 && h('div', { class: 'search pad' }, h('label', null, h(Icon, { name: 'find' }), h('input', { placeholder: '查找模型权重', value: query, onInput: e => setQuery(e.target.value) }))),
                  candidates.length ? radioRows(shown.map(md => [md.path, md.name, `${md.format} · ${md.role} · ${md.sizeGib} GiB`]), model?.path, path => pickModel(candidates.find(md => md.path === path)))
                    : h('p', { class: 'pad soft' }, '这个框架下还没有扫描到可用的模型。'),
                  h('div', { class: 'pad row-pills' }, fw?.framework === 'Strata' ? h(Pill, { onClick: e => openSub('models', e, 'strata') }, '准备新模型') : h(Pill, { onClick: e => openSub('models', e) }, '查看模型目录')))),
              tiers.length > 0 && h(Section, { title: '推荐配置' },
                h('div', { class: 'list tiers', role: 'radiogroup' }, tiers.map(t => {
                  const on = tier?.id === t.id;
                  return h('button', { key: t.id, class: 'li tier-row', role: 'radio', 'aria-checked': on, disabled: !!t.unavailable, onClick: () => choose(t) },
                    h('i', { class: 'radio-dot' }), h('span', { class: 'tier-body' },
                      h('span', { class: 'tier-top' }, h('b', null, t.label), h('span', { class: `badge ${t.fit}` }, t.fitText)),
                      h('small', null, `上下文 ${t.ctx / 1024}K · 并发 ${t.parallel}`),
                      h(Fold, { open: on, tag: 'span' }, h('small', null, `显存 ${t.vram} GiB · 内存 ${t.ram} GiB`), h('small', null, t.basis))));
                })),
                tier?.fit === 'bad' && h(Note, { tone: 'warn' }, '显存不足，开启生产可能失败。', h(Check, { on: lf.ignoreWarn, onClick: () => patch({ ignoreWarn: !lf.ignoreWarn }) }, '仍要尝试开启'))),
              h(Section, null, h('div', { class: 'list pick-list' },
                h(More, { name: '名称、地址与自启', wide: `${lf.name || '未命名'} · ${addr} · ${lf.autostart ? '开机自启' : '手动启动'}`, open: lf.open === 'name', onClick: () => open('name') },
                  h('div', { class: 'pad' },
                    h('label', { class: 'field' }, h('span', null, '服务名，创建后不能改'), h('input', { class: 'text mono', value: lf.name, placeholder: 'qwen3-coder', onInput: e => patch({ name: e.currentTarget.value }) })),
                    h('div', { class: 'field' }, h('span', null, '直连地址'), radios([['auto', '自动分配'], ['custom', '指定地址']], lf.portMode, portMode => patch({ portMode })),
                      h(Fold, { open: custom }, h('div', { class: 'port-pair' },
                        h('label', { class: 'field-sm' }, h('span', null, '监听地址'), h('input', { class: 'text mono', value: lf.host, placeholder: '100.64.0.10', onInput: e => patch({ host: e.currentTarget.value }) })),
                        h('label', { class: 'field-sm' }, h('span', null, '监听端口'), h('input', { class: 'text mono', inputMode: 'numeric', value: lf.port, placeholder: '18020', onInput: e => patch({ port: e.currentTarget.value }) }))))),
                    h('label', { class: 'field' }, h('span', null, '模型标识，多个用逗号隔开，留空就只能直连'), h('input', { class: 'text mono', value: lf.modelIds, placeholder: lf.name || 'chat', onInput: e => patch({ modelIds: e.currentTarget.value }) }))),
                  h('button', { class: 'li', role: 'switch', 'aria-checked': lf.autostart, onClick: () => patch({ autostart: !lf.autostart }) }, h('span', null, '开机自启'), h('span', { class: 'switch' }))),
                h(More, { name: '参数与启动命令', wide: `上下文 ${Math.round((+lf.ctx || 0) / 1024)}K · 并发 ${lf.parallel}`, open: lf.open === 'more', onClick: () => open('more') },
                  h('div', { class: 'pad' }, h('div', { class: 'port-pair even' },
                    h('label', { class: 'field-sm' }, h('span', null, '上下文长度'), h('input', { class: 'text mono', inputMode: 'numeric', value: lf.ctx, onInput: e => patch({ ctx: e.currentTarget.value }) })),
                    h('label', { class: 'field-sm' }, h('span', null, '并发槽位'), h('input', { class: 'text mono', inputMode: 'numeric', value: lf.parallel, onInput: e => patch({ parallel: e.currentTarget.value }) }))),
                    h('pre', { class: 'cmd-box' }, cmd)))))));
    }

    /* ---------- 2. 统一端口 ---------- */
    function entryState() {
      const x = m(), f = x.forward, ed = S.entryDraft || { enabled: f.enabled, listen: f.listen };
      const owner = ed.listen.trim() !== f.listen && x.insts.find(i => i.addr === ed.listen.trim());
      const adoptTask = x.tasks.find(t => t.kind === 'adopt' && t.state === 'running');
      return { ed, owner, adoptTask, locked: !!adoptTask || x.offline };
    }
    function saveForward(confirmed = false) {
      const f = m().forward, { ed, locked, owner } = entryState();
      if (locked || owner || !isFull() || !S.entryDraft) return;
      if (!confirmed && f.enabled && !ed.enabled && f.active > 0) return commit({ ask: { id: 'close_entry' } });
      f.enabled = ed.enabled; f.listen = ed.listen.trim() || f.listen; f.state = f.enabled ? 'listening' : 'disabled';
      commit({ ask: null, entryDraft: null });
      snack(f.enabled ? '统一端口设置已保存' : '已关闭统一端口');
    }
    function EntryPage() {
      useLayoutEffect(ctx.controlStates);
      const x = m(), f = x.forward, full = isFull(), { ed, owner, adoptTask, locked } = entryState();
      const setEd = p => { const next = { ...ed, ...p }; commit({ entryDraft: next.enabled === f.enabled && next.listen.trim() === f.listen ? null : next }); };
      const targets = x.insts.filter(i => i.host !== '127.0.0.1' && i.state === 'running');
      const [target, setTarget] = useState(targets[0]?.id), [ids, setIds] = useState(targets[0]?.ids.join(', ') || ''), [open, setOpen] = useState(null);
      const flip = k => setOpen(open === k ? null : k);
      return layer('sub', 'sub',
        h(BackBar, { title: '统一端口' }),
        !full && h(Note, null, '现在的管理密钥只能看，改端口和模型标识需要「完全」权限。'),
        h('div', { class: 'list' },
          h('div', { class: 'li entry-top' }, h('span', null, h('span', { class: `state ${f.enabled ? 'running' : 'stopped'}` }, h(Shape, { state: f.enabled ? 'running' : 'stopped' }), f.enabled ? '监听中' : '未开启'),
            h('code', { class: 'mono' }, f.listen), f.enabled && h('small', null, `${f.active} 个请求正在转发`)),
            full && f.enabled && h(Pill, { disabled: locked, onClick: () => snack('已重启统一端口，正在处理的请求不受影响') }, '重启')),
          full && h('button', { class: 'li', disabled: locked, role: 'switch', 'aria-checked': ed.enabled, onClick: () => setEd({ enabled: !ed.enabled }) }, h('span', null, '开启统一端口'), h('span', { class: 'switch' })),
          full && h('label', { class: 'field pad' }, h('span', null, '监听地址与端口'), h('input', { class: 'text mono', disabled: locked, value: ed.listen, placeholder: '100.64.0.10:8200', onInput: e => setEd({ listen: e.currentTarget.value }) }))),
        owner && h(Note, { tone: 'warn' }, `这个地址正由 ${owner.name} 使用，可以在下面接过它。`),
        adoptTask && h('div', { class: 'list' }, h('div', { class: 'pad step-box' }, h('b', null, adoptTask.title), h('p', { class: 'small soft' }, '完成前不能改端口，也不能启停这个实例。'),
          h('div', { class: 'stepper' }, ['准备', '重启实例', '接管监听', '核验'].map((s, i) => h('span', { key: s, class: i < 2 ? 'done' : i === 2 ? 'now' : '' }, s))))),
        h(Section, { title: `模型标识 ${f.models.length}` }, h('div', { class: 'list' }, f.models.map(md => {
          const i = x.insts.find(i => i.id === md.inst);
          return i ? h(Go, { key: md.id, name: md.id, right: i.displayName || i.name, onClick: () => openDetail(i.id) }) : h('div', { class: 'li', key: md.id }, h('span', null, md.id));
        }))),
        full && h(Section, null, h('div', { class: 'list pick-list' },
          h(More, { name: '密钥与证书', wide: f.tlsCert ? '已设置证书' : '没有设置证书', open: open === 'keys', onClick: () => flip('keys') },
            h('dl', { class: 'facts bare' }, [['密钥文件', f.keyFile], ['证书', f.tlsCert], ['私钥文件', f.tlsKey]].map(([name, path]) => h('div', { key: name }, h('dt', null, name), h('dd', { class: path ? 'mono' : 'soft' }, path || '未设置'))))),
          targets.length > 0 && h(More, { name: '接过地址', wide: '改用某个生产实例正在用的地址', open: open === 'adopt', onClick: () => flip('adopt') },
            radioRows(targets.map(i => [i.id, i.name, i.addr]), target, id => { setTarget(id); setIds(targets.find(i => i.id === id).ids.join(', ')); }),
            h('div', { class: 'pad' }, h('label', { class: 'field' }, h('span', null, '模型标识'), h('input', { class: 'text', value: ids, onInput: e => setIds(e.target.value) })),
              h('button', { class: 'btn wide', disabled: locked || !ids.trim(), onClick: () => commit({ ask: { id: 'adopt', instId: target, ids } }) }, '接过地址'))))));
    }

    /* ---------- 3. 模型与目录，含 Strata 准备 ---------- */
    function prepPick() {
      const x = m(), p = S.prep || {}, fam = Data.STRATA_FAMILIES.find(f => f.id === p.fam) || Data.STRATA_FAMILIES[0];
      return { strata: x.frameworks.find(f => f.framework === 'Strata')?.id, context: fam.defaultCtx, vision: false, mirror: 'official', dir: x.modelDirs[0] || '', ...p, fam, spec: fam.specs.find(s => s.id === p.spec) || fam.specs[0] };
    }
    function startPrepare() {
      const x = m(), { spec, strata, context, vision, mirror, dir } = prepPick();
      if (!strata || !dir || spec.verdict === 'no') return;
      x.tasks = [{ id: `prep-${Data.now()}`, kind: 'prepare', strata, context, vision, mirror, dir, title: `准备 Strata · ${spec.id}`, state: 'running', step: '正在下载并生成模型配置', doneMib: 120, totalMib: 16800, created: Data.now() }, ...x.tasks];
      snack(`已开始准备 ${spec.id}`); openSub('tasks');
    }
    const VERDICT = { fits: ['good', '放得下'], slower: ['warn', '较慢'], no: ['bad', '放不下'] };
    function ModelsPage() {
      useLayoutEffect(ctx.controlStates);
      const x = m(), full = isFull(), seg = S.subSeg || 'weights';
      const [q, setQ] = useState(''), [adding, setAdding] = useState(false), [newDir, setNewDir] = useState('/srv/models/');
      const pick = prepPick(), set = p => commit({ prep: { ...S.prep, ...p } });
      const found = x.models.filter(md => !q || md.name.toLowerCase().includes(q.toLowerCase()));
      const addDir = () => { S.dirDirty = false; const v = newDir.trim(); if (v && !x.modelDirs.includes(v)) { x.modelDirs = [...x.modelDirs, v]; setAdding(false); commit({}); snack('已添加模型目录'); } };
      return layer('sub', 'sub',
        h(BackBar, { title: '模型与目录' }),
        !full ? h(Gate, { title: '管理模型和目录' }) : h(Fragment, null,
          h(Seg, { items: [['weights', '模型权重'], ['strata', '准备 Strata 模型']], now: seg }),
          h(Swap, { k: seg }, seg === 'weights' ? h('div', null,
            h(Section, { title: `模型目录 ${x.modelDirs.length}`, right: h(Pill, { 'aria-expanded': adding, onClick: () => { S.dirDirty = false; setAdding(!adding); } }, '添加目录', h(Icon, { name: 'down' })) },
              h('div', { class: 'list' },
                h(Fold, { open: adding }, h('div', { class: 'pad inline-form' }, h('input', { class: 'text mono', 'aria-label': '模型目录', value: newDir, onInput: e => { S.dirDirty = true; setNewDir(e.target.value); } }), h('button', { class: 'btn main', onClick: addDir }, '保存'))),
                x.modelDirs.map(d => h('div', { key: d, class: 'li' }, h('span', { class: 'mono' }, d), x.modelDirs.length > 1 && h(Pill, { danger: true, onClick: () => confirmAction('移除这个模型目录？', '移除', () => { x.modelDirs = x.modelDirs.filter(y => y !== d); commit({}); snack(`已移除目录 ${d}`); }, `以后不再扫描 ${d}，里面的文件不会删除。`) }, '移除'))))),
            h(Section, { title: `扫描到的权重 ${found.length}`, right: h(Pill, { onClick: () => snack('已重新扫描模型目录') }, '重新扫描') },
              h('div', { class: 'search' }, h('label', null, h(Icon, { name: 'find' }), h('input', { placeholder: '查找权重', value: q, onInput: e => setQ(e.currentTarget.value) }))),
              found.length ? h('div', { class: 'list' }, found.map(md => h('div', { key: md.path, class: 'li' }, h('span', null, md.name, h('small', null, `${md.format} · ${md.role} · ${md.sizeGib} GiB`))))) : h('p', { class: 'empty' }, '没有符合的权重')))
            : h('div', null,
              h(Section, { title: 'Strata 框架版本' }, radios(x.frameworks.filter(f => f.framework === 'Strata').map(f => [f.id, f.version]), pick.strata, strata => set({ strata }))),
              h(Section, { title: '模型系列' }, radios(Data.STRATA_FAMILIES.map(f => [f.id, f.title]), pick.fam.id, fam => set({ fam, spec: null, context: undefined })), h('p', { class: 'small soft hint' }, pick.fam.note)),
              h(Section, { title: '规格' }, h('div', { class: 'list' }, pick.fam.specs.map(sp => h('button', { key: sp.id, class: 'li radio-row', role: 'radio', 'aria-checked': pick.spec === sp, disabled: sp.verdict === 'no', onClick: () => set({ spec: sp.id }) },
                h('i', { class: 'radio-dot' }), h('span', null, h('span', { class: 'tier-top' }, h('b', null, sp.id), h('span', { class: `badge ${VERDICT[sp.verdict][0]}` }, VERDICT[sp.verdict][1])),
                  h('small', null, `显存 ${sp.vram} · 内存 ${sp.ram}`), h('small', null, sp.note)))))),
              h(Section, { title: '上下文长度' }, radios(pick.fam.contexts.map(n => [n, `${n / 1024}K`]), pick.context ?? pick.fam.defaultCtx, context => set({ context }))),
              h(Section, { title: '下载来源' }, radios([['official', '官方源'], ['hf-mirror', 'HF 镜像']], pick.mirror, mirror => set({ mirror }))),
              h(Section, { title: '保存到' }, radioRows(x.modelDirs.map(d => [d, `${d}/strata`]), pick.dir, dir => set({ dir }), 'mono')),
              h('div', { class: 'list section' }, h('button', { class: 'li', role: 'switch', 'aria-checked': pick.vision, onClick: () => set({ vision: !pick.vision }) }, h('span', null, '视觉能力'), h('span', { class: 'switch' })))))));
    }

    /* ---------- 4. 框架版本 ---------- */
    function fwPick() { const p = S.fwPick || {}, name = p.name || 'llama.cpp', list = Data.FW_RELEASES[name] || []; return { name, mirror: p.mirror || 'tuna', list, rel: list[p.asset || 0] }; }
    function installRelease() {
      const x = m(), { name, rel, mirror } = fwPick();
      x.tasks = [{ id: `dl-${Data.now()}`, kind: 'download', mirror, title: `下载 ${name} ${rel.tag}`, state: 'running', step: '正在下载并核对', doneMib: 8, totalMib: 68, created: Data.now() }, ...x.tasks];
      snack(`已开始安装 ${name} ${rel.tag}`); openSub('tasks');
    }
    function FrameworksPage() {
      useLayoutEffect(ctx.controlStates);
      const x = m(), full = isFull(), seg = full ? (S.subSeg || 'reg') : 'reg', p = fwPick(), [found, setFound] = useState(false);
      const set = patch => commit({ fwPick: { ...S.fwPick, ...patch } });
      return layer('sub', 'sub',
        h(BackBar, { title: '框架版本' }),
        full ? h(Seg, { items: [['reg', '已登记'], ['install', '发现与安装']], now: seg }) : h(Note, null, '现在的管理密钥只能看，安装和重新探测需要「完全」权限。'),
        h(Swap, { k: seg }, seg === 'reg' ? h('div', null,
          h('div', { class: 'list section' }, x.frameworks.map(f => h('div', { key: f.id, class: 'fw-item' },
            h('div', { class: 'fw-top' }, h('span', null, h('b', null, `${f.framework} ${f.version}`), h('small', null, f.usedBy.length ? `${f.usedBy.join('、')} 在用` : '没有实例在用')), h('span', { class: 'badge good' }, '就绪')),
            full && h('div', { class: 'row-pills' }, h(Pill, { onClick: () => snack(`${f.framework} ${f.version} 已重新探测，参数没有变化`) }, '重新探测'),
              !f.usedBy.length && h(Pill, { danger: true, onClick: () => confirmAction(`取消登记 ${f.framework} ${f.version}？`, '取消登记', () => { x.frameworks = x.frameworks.filter(y => y !== f); commit({}); }, '安装的文件会保留，之后可以重新登记。') }, '取消登记'))))),
          full && h(Section, { title: '框架目录' }, h('div', { class: 'list' }, h(Swap, { k: S.edit?.what === 'fwDir' }, S.edit?.what === 'fwDir' ? h(EditBox, { label: '框架目录' }) : h('button', { class: 'li go', onClick: () => beginEdit({ what: 'fwDir', text: x.fwDir }) }, h('span', { class: 'mono' }, x.fwDir), h(Icon, { name: 'edit' }))))))
          : h('div', null,
            h(Section, { title: '推理框架' }, radios(Object.keys(Data.FW_RELEASES).map(k => [k, k]), p.name, name => set({ name, asset: 0 }))),
            h(Section, { title: '版本', right: h(Pill, { onClick: () => snack('已刷新版本列表') }, '刷新') }, radioRows(p.list.map((r, i) => [i, r.tag, `${r.note} · ${r.size}`]), S.fwPick?.asset || 0, asset => set({ asset }))),
            ['vLLM', 'SGLang', 'KTransformers'].includes(p.name) && h(Section, { title: '下载来源' }, radios([['official', '官方源'], ['tuna', '清华镜像']], p.mirror, mirror => set({ mirror }))),
            h(Section, { title: '本地已有的版本', right: h(Pill, { onClick: () => setFound(true) }, '扫描') }, found && h('div', { class: 'list' }, h('div', { class: 'li' }, h('span', null, 'llama.cpp b13290', h('small', null, '还没有登记')), h(Pill, { main: true, onClick: () => { x.frameworks.push({ id: 'local', framework: 'llama.cpp', version: 'b13290', params: 24, usedBy: [] }); setFound(false); commit({ subSeg: 'reg' }); snack('已登记 llama.cpp b13290'); } }, '登记')))))));
    }

    /* ---------- 5. 接管已有服务 ---------- */
    function TakeoverPage() {
      useLayoutEffect(ctx.controlStates);
      const x = m(), full = isFull(), [unit, setUnit] = useState(null), [accepted, setAccepted] = useState(false), [switched, setSwitched] = useState(false);
      const transition = on => {
        x.tasks.unshift({ id: `takeover-${Data.now()}`, kind: 'takeover', title: on ? '切换生产实例' : '恢复原服务', state: 'running', step: '正在核对服务' });
        setSwitched(on); setUnit(null); commit({}); snack('已加入后台任务');
      };
      return layer('sub', 'sub',
        h(BackBar, { title: '接管已有服务' }),
        !full ? h(Gate, { title: '接管已有服务' }) : h(Fragment, null,
          switched && h(Note, { tone: 'good', row: h(Pill, { onClick: () => confirmAction('恢复原服务？', '恢复原服务', () => transition(false), '新的生产实例会停掉，旧服务重新启动。') }, '恢复原服务') }, '正在切换，旧服务的定义还留着。'),
          h(Section, { title: '发现的服务' }, h('div', { class: 'list' }, x.takeover.map(sv => {
            const open = unit === sv.unit;
            return h('div', { key: sv.unit, class: 'fw-item' },
              h('div', { class: 'fw-top' }, h('span', null, h('b', null, sv.unit), h('small', null, `${sv.listen} · ${sv.model.split('/').pop()}`)), h('span', { class: `badge ${sv.eligible ? 'good' : 'neutral'}` }, sv.eligible ? '可接管' : '暂不支持')),
              !sv.eligible ? h('p', { class: 'small soft' }, sv.problem) : h('div', { class: 'row-pills' }, h(Pill, { 'aria-expanded': open, onClick: () => { setUnit(open ? null : sv.unit); setAccepted(false); } }, '查看方案', h(Icon, { name: 'down' }))),
              h(Fold, { open }, h('div', { class: 'diff-panel' }, h('b', null, '接管后会变的参数'),
                sv.diffs.map(d => h('div', { key: d.field, class: 'diff' }, h('b', { class: 'mono' }, d.field), h('p', { class: 'was' }, h('span', null, '现在'), h('span', null, d.actual)), h('p', null, h('span', null, '接管后'), h('span', null, d.expected)))),
                h('p', { class: 'small soft' }, '访问地址和密钥不变，切换时会短暂中断。'),
                sv.diffs.length > 0 && h(Check, { on: accepted, onClick: () => setAccepted(!accepted) }, '接受上面的改动'),
                h('button', { class: 'btn main wide', disabled: x.offline || !!sv.diffs.length && !accepted, onClick: () => confirmAction(`切换 ${sv.unit}？`, '确认切换', () => transition(true), '旧服务会停掉，新的生产实例起不来时自动换回旧服务。', false) }, '切换'))));
          })))));
    }

    /* ---------- 6. 开机自启顺序 ---------- */
    function saveOrder() {
      const x = m();
      if (S.conflict) { commit({ formError: '顺序已被修改，请重新加载' }); return; }
      S.autoDraft.forEach((r, i) => { const it = x.insts.find(y => y.id === r.id); if (it) { it.autostart = r.on; it.startOrder = (i + 1) * 10; } });
      x.insts.sort((a, b) => a.startOrder - b.startOrder); commit({ autoDraft: null }); snack('开机自启顺序已保存，下次开机生效');
    }
    function AutostartPage() {
      useLayoutEffect(ctx.controlStates);
      const x = m(), full = isFull(), draft = S.autoDraft || x.insts.map(i => ({ id: i.id, name: i.displayName || i.name, on: i.autostart }));
      const setDraft = next => commit(next.some((r, i) => r.id !== x.insts[i]?.id || r.on !== x.insts[i].autostart) ? { autoDraft: next } : { autoDraft: null, formError: '', conflict: false });
      const move = (i, d) => { const next = [...draft], to = i + d; if (to < 0 || to >= next.length) return; const [one] = next.splice(i, 1); next.splice(to, 0, one); setDraft(next); };
      return layer('sub', 'sub',
        h(BackBar, { title: '开机自启顺序' }),
        !full ? h(Gate, { title: '改开机自启顺序' }) : h(Fragment, null,
          S.formError && h(Note, { tone: 'bad', row: h(Pill, { onClick: () => commit({ formError: '', conflict: false, autoDraft: null }) }, '重新加载') }, S.formError),
          h(Rows, { tag: 'div', cls: 'list', scope: `auto-${x.id}`, attr: 'aid', ids: draft.map(r => r.id), flip: true, calm: S.calm }, draft.map((r, i) => h('div', { key: r.id, 'data-aid': r.id, class: 'li auto-row' },
            h('span', null, h('b', null, r.name), h('small', null, r.on ? `开机第 ${draft.slice(0, i + 1).filter(z => z.on).length} 个` : '手动启动')),
            h('div', { class: 'auto-arrows' }, h('button', { class: 'icon', disabled: i === 0, 'aria-label': `上移 ${r.name}`, onClick: () => move(i, -1) }, h(Icon, { name: 'up', size: 16 })), h('button', { class: 'icon', disabled: i === draft.length - 1, 'aria-label': `下移 ${r.name}`, onClick: () => move(i, 1) }, h(Icon, { name: 'downArrow', size: 16 }))),
            h('button', { class: 'switch-btn', role: 'switch', 'aria-label': `${r.name} 开机自启`, 'aria-checked': r.on, onClick: () => setDraft(draft.map(z => (z.id === r.id ? { ...z, on: !z.on } : z))) }, h('span', { class: 'switch' })))))));
    }

    /* ---------- 7. 后台任务 ---------- */
    const ENDED = { done: ['good', '已完成'], failed: ['bad', '失败'], cancelled: ['neutral', '已取消'] };
    function TasksPage() {
      useLayoutEffect(ctx.controlStates);
      const x = m(), full = isFull(), live = running(x), past = x.tasks.filter(t => !live.includes(t));
      return layer('sub', 'sub',
        h(BackBar, { title: '后台任务', right: h(Pill, { onClick: () => snack('已刷新后台任务') }, '刷新') }),
        !x.tasks.length && h('p', { class: 'empty' }, '最近没有后台任务。'),
        live.length > 0 && h(Section, { title: '进行中' }, h('div', { class: 'list' }, live.map(t => h('div', { key: t.id, class: 'fw-item' },
          h('div', { class: 'fw-top' }, h('span', null, h('b', null, t.title), h('small', null, t.totalMib ? `${t.step} · ${Math.round(t.doneMib)} / ${t.totalMib} MiB` : t.step)),
            full && ['download', 'prepare'].includes(t.kind) && h(Pill, { danger: true, onClick: () => { t.state = 'cancelled'; t.step = '已取消'; commit({}); snack(`已取消 ${t.title}`); } }, '取消')),
          !!t.totalMib && h(Pour, { p: t.doneMib / Math.max(1, t.totalMib), calm: false, tall: 32, label: t.title }))))),
        past.length > 0 && h(Section, { title: '最近记录' }, h('div', { class: 'list' }, past.map(t => h('div', { key: t.id, class: 'fw-item' },
          h('div', { class: 'fw-top' }, h('span', null, h('b', null, t.title), h('small', { class: t.state === 'failed' ? 'bad' : '' }, t.error || t.step)), h('span', { class: `badge ${(ENDED[t.state] || ENDED.cancelled)[0]}` }, (ENDED[t.state] || ENDED.cancelled)[1])),
          full && ['failed', 'cancelled', 'interrupted'].includes(t.state) && t.kind === 'prepare' && h('div', { class: 'row-pills' }, h(Pill, { onClick: () => { t.state = 'running'; t.error = ''; t.step = '正在续传下载'; commit({}); snack(`已重试 ${t.title}`); } }, '重试')))))));
    }

    return { OpsHome, LaunchPage, EntryPage, ModelsPage, FrameworksPage, TakeoverPage, AutostartPage, TasksPage, rights, launchPick, prepPick, fwPick, startPrepare, installRelease, entryState, saveForward, saveOrder };
  }

  root.Ops = { createOps };
})(window);

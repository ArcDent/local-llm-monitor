/*
 * 「管理」操作台与七个管理子页：
 * 开启生产、统一端口、模型与目录（含 Strata 准备）、框架版本、接管已有服务、开机自启顺序、后台任务。
 * 所有文案遵守 CONTEXT.md（不写「本机」「路由」「迁移」），严格按密钥权限（read/operate/full）降级。
 */
(function (root) {
  'use strict';
  const { h, Fragment } = preact, { useState } = preactHooks;
  const { Icon, TierGlyph, Pour, Shape } = Strands;
  const { Swap, Fold, Glider, GliderY, Rows } = Moves;

  function createOps(ctx) {
    const { S, m, commit, snack, openSub, closeTop, openDetail, startBind, Head, Lost, Pill, Note, BackBar, Go, layer, freshInst } = ctx;
    const isFull = () => m().key === 'full';
    const Gate = ({ title }) => h('div', { class: 'gate' },
      h(Note, { row: h(Pill, { main: true, onClick: e => startBind('scan', 'key', e) }, '更换管理密钥') },
        `${title}需要「完全」权限的管理密钥。当前密钥权限为「${m().key === 'read' ? '只读' : '看和启停'}」，请更换管理密钥后继续。`));

    /* ---------- 管理首页 ---------- */
    function OpsHome() {
      const x = m(), full = isFull();
      const runningTasks = x.tasks.filter(t => t.state === 'running');
      const eligibleTakeover = x.takeover.filter(t => t.eligible).length;
      const autoCount = x.insts.filter(i => i.autostart).length;
      return layer('ops', x.offline ? 'late' : '',
        h(Head, { x }),
        h(Lost, { key: `ops-${x.id}:${S.v0}`, x, at: 'ops' }),
        !full && h(Note, { row: h(Pill, { onClick: e => startBind('scan', 'key', e) }, '更换管理密钥') },
          `当前密钥权限为「${x.key === 'read' ? '只读' : '看和启停'}」。开启生产、改端口与模型管理需要「完全」权限。`),
        h('div', { class: 'ops-quick', 'data-ops-block': 'quick' },
          h('button', { class: 'btn main', disabled: !full || x.offline, onClick: e => openSub('launch', e) }, h(Icon, { name: 'plus', size: 16 }), '开启生产'),
          h('button', { class: 'btn', disabled: !full || x.offline, onClick: e => openSub('models', e, 'strata') }, '准备新模型')),
        runningTasks.length > 0 && h('button', { class: 'task-strip', onClick: e => openSub('tasks', e) },
          h('div', { class: 'task-strip-top' }, h('b', null, runningTasks[0].title), h('span', { class: 'small soft' }, runningTasks[0].step)),
          h('div', { class: 'task-strip-bar' }, h(Pour, { p: runningTasks[0].totalMib ? runningTasks[0].doneMib / runningTasks[0].totalMib : .5, calm: false, tall: 22, label: runningTasks[0].title }),
            h('span', { class: 'small soft' }, `${Math.round((runningTasks[0].doneMib / Math.max(1, runningTasks[0].totalMib)) * 100)}%`))),
        h('section', { class: 'section', 'data-ops-block': 'core' },
          h('h2', { class: 'cap' }, '服务与资源'),
          h('div', { class: 'list' },
            h(Go, { id: 'entry', name: '统一端口', right: x.forward.enabled ? `监听中 · :${x.forward.listen.split(':').pop()}` : '未开启', tone: x.forward.outdated ? 'warn' : '', onClick: e => openSub('entry', e) }),
            h(Go, { id: 'models', name: '模型与目录', right: full ? `${x.models.length} 个权重 · ${x.modelDirs.length} 个目录` : '需完全权限', onClick: e => openSub('models', e) }),
            h(Go, { id: 'frameworks', name: '框架版本', right: `${x.frameworks.length} 个已登记`, onClick: e => openSub('frameworks', e) }))),
        h('section', { class: 'section', 'data-ops-block': 'sys' },
          h('h2', { class: 'cap' }, '运维与任务'),
          h('div', { class: 'list' },
            h(Go, { id: 'tasks', name: '后台任务', right: runningTasks.length ? `${runningTasks.length} 项进行中` : x.tasks.some(t => t.state === 'failed') ? '有任务失败' : `最近 ${x.tasks.length} 条`, tone: runningTasks.length ? '' : (x.tasks.some(t => t.state === 'failed') ? 'bad' : ''), onClick: e => openSub('tasks', e) }),
            h(Go, { id: 'takeover', name: '接管已有服务', right: full ? (eligibleTakeover ? `发现 ${eligibleTakeover} 个可接管` : '无') : '需完全权限', onClick: e => openSub('takeover', e) }),
            h(Go, { id: 'autostart', name: '开机自启顺序', right: full ? `${autoCount} 个自启` : '需完全权限', onClick: e => openSub('autostart', e) }))));
    }

    /* ---------- 1. 开启生产（安排新实例） ---------- */
    function LaunchPage() {
      const x = m(), full = isFull();
      const lf = S.launch;
      const fw = x.frameworks.find(f => f.id === lf.fwId) || x.frameworks[0];
      const candidates = x.models.filter(md => md.role !== '配套权重' && (!fw || md.fws.includes(fw.framework)));
      const pickedModel = candidates.find(md => md.path === lf.modelPath) || candidates[0];
      const tiers = pickedModel ? Data.recommendFor(fw?.id, pickedModel.path) : [];
      const tier = tiers.find(t => t.id === lf.tierId) || tiers[0];
      const patch = p => commit({ launch: { ...S.launch, ...p } });

      const previewCmd = fw && pickedModel
        ? `${fw.framework === 'llama.cpp' ? 'llama-server' : fw.framework.toLowerCase()} --model ${pickedModel.path} --host ${lf.portMode === 'custom' ? lf.host : '127.0.0.1'} --port ${lf.portMode === 'custom' ? lf.port : '自动分配'} --ctx-size ${lf.ctx || tier?.ctx || 32768} --parallel ${lf.parallel || tier?.parallel || 1}`
        : '';

      return layer('sub', 'sub sub-launch',
        h(BackBar, { label: '返回' }),
        h('h1', null, '开启生产'),
        h('p', { class: 'small soft', style: { marginTop: '4px' } }, `在 ${x.name} 上安排一个新的生产实例`),
        !full ? h(Gate, { title: '开启生产' })
          : !x.frameworks.length ? h(Note, { row: h(Pill, { main: true, onClick: e => openSub('frameworks', e, 'install') }, '去安装框架版本') }, '推理机器还没有已登记的框架版本，请先安装或登记一个。')
          : h(Fragment, null,
              h('section', { class: 'section' },
                h('h2', { class: 'cap' }, '1. 框架版本'),
                h('div', { class: 'chips' }, x.frameworks.map(f => h('button', {
                  key: f.id, class: `chip ${fw?.id === f.id ? 'on' : ''}`, 'aria-pressed': fw?.id === f.id,
                  onClick: () => {
                    const nextModels = x.models.filter(md => md.fws.includes(f.framework));
                    const nextM = nextModels[0];
                    const nextT = nextM ? Data.recommendFor(f.id, nextM.path)[0] : null;
                    patch({ fwId: f.id, modelPath: nextM?.path || '', tierId: nextT?.id || 'speed', ctx: String(nextT?.ctx || 32768), parallel: String(nextT?.parallel || 1), name: nextM ? nextM.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 20).replace(/-$/, '') : '' });
                  },
                }, h('span', null, `${f.framework} ${f.version}`))))),
              h('section', { class: 'section' },
                h('div', { class: 'sec-head' },
                  h('h2', { class: 'cap' }, fw?.framework === 'Strata' ? '2. 已准备的模型配置' : '2. 模型权重'),
                  fw?.framework === 'Strata' && h(Pill, { onClick: e => openSub('models', e, 'strata') }, '准备新模型')),
                candidates.length ? h('div', { class: 'list' }, candidates.map(md => {
                  const on = pickedModel?.path === md.path;
                  return h('button', {
                    key: md.path, class: `li radio-row ${on ? 'on' : ''}`, role: 'radio', 'aria-checked': on,
                    onClick: () => {
                      const nextT = Data.recommendFor(fw.id, md.path)[0];
                      const suggested = md.name.replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 22).replace(/^-|-$/g, '');
                      patch({ modelPath: md.path, tierId: nextT.id, ctx: String(nextT.ctx), parallel: String(nextT.parallel), name: suggested, modelIds: suggested });
                    },
                  }, h('i', { class: 'radio-dot' }), h('span', null, h('b', null, md.name), h('small', null, `${md.format} · ${md.role} · ${md.sizeGib} GiB`)));
                })) : h(Note, { row: h(Pill, { onClick: e => openSub('models', e) }, '去查看模型目录') }, '这个框架下还没有扫描到可用模型。')),
              tiers.length > 0 && h('section', { class: 'section' },
                h('h2', { class: 'cap' }, '3. 推荐配置档位'),
                h('div', { class: 'tier-list' },
                  tiers.map(t => {
                    const on = tier?.id === t.id;
                    return h('button', {
                      key: t.id, class: `tier-row ${on ? 'on' : ''}`, 'aria-pressed': on,
                      onClick: () => patch({ tierId: t.id, ctx: String(t.ctx), parallel: String(t.parallel), ignoreWarn: false }),
                    }, h(TierGlyph, { n: t.parallel }),
                      h('div', { class: 'tier-body' },
                        h('div', { class: 'tier-top' }, h('b', null, t.label), h('span', { class: `badge ${t.fit}` }, t.fitText)),
                        h('div', { class: 'tier-meta' }, h('span', null, `上下文 ${t.ctx / 1024}K`), h('span', null, `并发 ${t.parallel}`), h('span', null, `显存 ${t.vram} GiB`), h('span', null, `内存 ${t.ram} GiB`)),
                        h('small', { class: 'soft' }, t.basis)));
                  }),
                  h(GliderY, { selector: '.tier-row[aria-pressed="true"]', watchKey: `${fw?.id}|${pickedModel?.path}|${tier?.id}` })),
                h(Fold, { open: Boolean(tier?.eviction) }, tier?.eviction && h(Note, { tone: 'warn', row: [
                  h(Pill, { onClick: () => commit({ ask: { id: 'evict', target: 'coder' } }) }, '去停掉 coder'),
                  h(Pill, { onClick: () => patch({ ignoreWarn: !lf.ignoreWarn }) }, lf.ignoreWarn ? '已勾选忽略显存警告' : '忽略警告并尝试'),
                ] }, tier.eviction))),
              h('section', { class: 'section' },
                h('h2', { class: 'cap' }, '4. 实例名称与直连地址'),
                h('label', { class: 'field' }, h('span', null, '服务名（创建后不可改）'),
                  h('input', { class: 'text mono', value: lf.name, placeholder: 'qwen3-coder', onInput: e => patch({ name: e.currentTarget.value }) })),
                h('label', { class: 'field' }, h('span', null, '显示名称（选填）'),
                  h('input', { class: 'text', value: lf.displayName, placeholder: '日常编码助手', onInput: e => patch({ displayName: e.currentTarget.value }) })),
                h('div', { class: 'field' }, h('span', null, '直连地址'),
                  h('div', { class: 'seg-inline' },
                    h('button', { type: 'button', class: `chip ${lf.portMode === 'auto' ? 'on' : ''}`, 'aria-pressed': lf.portMode === 'auto', onClick: () => patch({ portMode: 'auto' }) }, h('span', null, '自动分配（127.0.0.1）')),
                    h('button', { type: 'button', class: `chip ${lf.portMode === 'custom' ? 'on' : ''}`, 'aria-pressed': lf.portMode === 'custom', onClick: () => patch({ portMode: 'custom' }) }, h('span', null, '指定地址与端口'))),
                  h(Fold, { open: lf.portMode === 'custom' },
                    h('div', { class: 'port-pair', style: { marginTop: '10px' } },
                      h('label', { class: 'field-sm' }, h('span', null, '监听地址'), h('input', { class: 'text mono', value: lf.host, placeholder: '100.64.0.10', onInput: e => patch({ host: e.currentTarget.value }) })),
                      h('label', { class: 'field-sm' }, h('span', null, '监听端口'), h('input', { class: 'text mono', inputMode: 'numeric', value: lf.port, placeholder: '18020', onInput: e => patch({ port: e.currentTarget.value }) }))))),
                h('label', { class: 'field' }, h('span', null, '统一端口模型标识（多个用逗号隔开，留空则仅直连）'),
                  h('input', { class: 'text mono', value: lf.modelIds, placeholder: lf.name || 'chat', onInput: e => patch({ modelIds: e.currentTarget.value }) })),
                h('button', { class: 'li', style: { marginTop: '8px' }, role: 'switch', 'aria-checked': lf.autostart, onClick: () => patch({ autostart: !lf.autostart }) },
                  h('span', null, '开机自启', h('small', null, '推理机器启动时自动拉起这个生产实例')), h('span', { class: 'switch' }))),
              h('section', { class: 'section' },
                h('button', { class: 'li go', 'aria-expanded': Boolean(lf.more), onClick: () => patch({ more: !lf.more }) },
                  h('span', null, h('b', null, '微调参数与预览启动命令')), h(Icon, { name: 'down' })),
                h(Fold, { open: Boolean(lf.more) },
                  h('div', { class: 'fold-pad' },
                    h('div', { class: 'port-pair' },
                      h('label', { class: 'field-sm' }, h('span', null, '上下文长度'), h('input', { class: 'text mono', inputMode: 'numeric', value: lf.ctx, onInput: e => patch({ ctx: e.currentTarget.value }) })),
                      h('label', { class: 'field-sm' }, h('span', null, '并发槽位'), h('input', { class: 'text mono', inputMode: 'numeric', value: lf.parallel, onInput: e => patch({ parallel: e.currentTarget.value }) }))),
                    h('p', { class: 'small soft', style: { marginTop: '12px' } }, '启动命令预览'),
                    h('pre', { class: 'cmd-box' }, previewCmd))))));
    }

    /* ---------- 2. 统一端口 ---------- */
    function EntryPage() {
      const x = m(), f = x.forward, full = isFull();
      const ed = S.entryDraft || { enabled: f.enabled, listen: f.listen, keyFile: '', tlsCert: '', tlsKey: '' };
      const dirty = full && (ed.enabled !== f.enabled || ed.listen.trim() !== f.listen || ed.keyFile.trim() !== '' || ed.tlsCert.trim() !== '' || ed.tlsKey.trim() !== '');
      const owner = ed.listen.trim() !== f.listen && x.insts.find(i => i.addr === ed.listen.trim());
      const adoptTask = x.tasks.find(t => t.kind === 'adopt' && t.state === 'running');
      const locked = Boolean(adoptTask);
      const setEd = p => commit({ entryDraft: { ...ed, ...p } });
      const [adding, setAdding] = useState(false);
      const [newId, setNewId] = useState('');
      const [newTarget, setNewTarget] = useState(x.insts[0]?.id || '');

      const saveForward = () => {
        if (f.enabled && !ed.enabled && f.active > 0) {
          commit({ ask: { id: 'close_entry' } });
          return;
        }
        f.enabled = ed.enabled;
        f.listen = ed.listen.trim() || f.listen;
        if (ed.keyFile.trim()) f.keyFile = ed.keyFile.trim();
        f.state = f.enabled ? 'listening' : 'disabled';
        commit({ entryDraft: null });
        snack(f.enabled ? '统一端口设置已保存' : '已关闭统一端口');
      };
      const addModelId = e => {
        e.preventDefault();
        const id = newId.trim();
        if (!id) { snack('请填写模型标识'); return; }
        const dup = f.models.find(md => md.id === id);
        if (dup) { snack(`标识 ${id} 正由 ${dup.inst} 使用，请先移过来或改名`); return; }
        const target = x.insts.find(i => i.id === newTarget);
        if (!target) return;
        target.ids = [...target.ids, id];
        f.models = [...f.models, { id, inst: target.id }];
        setNewId(''); setAdding(false);
        commit({});
        snack(`已添加模型标识 ${id}，立即生效`);
      };

      return layer('sub', 'sub',
        h(BackBar, { label: '返回管理' }),
        h('h1', null, '统一端口'),
        h('p', { class: 'small soft', style: { marginTop: '4px' } }, '调用方只需记一个地址，按请求中的模型标识转发给对应生产实例'),
        !full && h(Note, null, '当前密钥为只读视图，修改监听端口与模型标识需要「完全」权限。'),
        h('div', { class: 'entry-status' },
          h('div', { class: 'entry-status-top' },
            h('span', { class: `state ${f.enabled ? 'running' : 'stopped'}` }, h(Shape, { state: f.enabled ? 'running' : 'stopped' }), f.enabled ? '监听中' : '未开启'),
            f.enabled && h('span', { class: 'small soft' }, `${f.models.length} 个标识 · ${f.active} 个活跃请求`)),
          f.enabled && h('div', { class: 'entry-addr-row' },
            h('code', { class: 'mono' }, f.listen),
            h(Pill, { onClick: () => snack(`已复制 ${f.listen}`) }, '复制'),
            full && h(Pill, { disabled: locked, onClick: () => snack('已重启统一端口，活跃请求平滑完成后切换') }, '重启'))),
        adoptTask && h('div', { class: 'step-box' },
          h('b', null, adoptTask.title),
          h('p', { class: 'small soft' }, '接过地址进行中，暂时锁定端口修改和对应实例的启停'),
          h('div', { class: 'stepper' }, ['准备', '重启实例', '接管监听', '核验'].map((s, i) => h('span', { key: s, class: i < 2 ? 'done' : i === 2 ? 'now' : '' }, s)))),
        h('section', { class: 'section' },
          h('div', { class: 'sec-head' },
            h('h2', { class: 'cap' }, `模型标识（${f.models.length}）`),
            full && h(Pill, { main: !adding, disabled: locked, onClick: () => setAdding(!adding) }, adding ? '取消' : '添加标识')),
          h(Fold, { open: adding && full },
            h('form', { class: 'inline-form', onSubmit: addModelId },
              h('label', { class: 'field-sm' }, h('span', null, '归属生产实例'),
                h('select', { class: 'text', value: newTarget, onChange: e => setNewTarget(e.currentTarget.value) },
                  x.insts.map(i => h('option', { key: i.id, value: i.id }, i.displayName || i.name)))),
              h('label', { class: 'field-sm' }, h('span', null, '模型标识'),
                h('input', { class: 'text mono', value: newId, placeholder: '例如 chat-fast', onInput: e => setNewId(e.currentTarget.value) })),
              h('div', { class: 'row-end' }, h(Pill, { main: true, type: 'submit' }, '添加')))),
          h('div', { class: 'list' }, f.models.map(md => {
            const instObj = x.insts.find(i => i.id === md.inst);
            return h('div', { key: md.id, class: 'li' },
              h('span', null, h('b', { class: 'mono' }, md.id),
                h('small', null, `${instObj?.displayName || md.inst} · ${instObj?.state === 'running' ? '可用' : '实例未运行'}`)),
              full && h('button', { class: 'icon', disabled: locked, 'aria-label': `操作模型标识 ${md.id}`, onClick: e => ctx.openMenu('modelid', e, md) }, h(Icon, { name: 'more' })));
          }))),
        full && h('section', { class: 'section' },
          h('h2', { class: 'cap' }, '端口与安全设置'),
          h('button', { class: 'li', disabled: locked, role: 'switch', 'aria-checked': ed.enabled, onClick: () => setEd({ enabled: !ed.enabled }) },
            h('span', null, '开启统一端口'), h('span', { class: 'switch' })),
          h('label', { class: 'field' }, h('span', null, '监听地址与端口'),
            h('input', { class: 'text mono', disabled: locked, value: ed.listen, placeholder: '100.64.0.10:8200', onInput: e => setEd({ listen: e.currentTarget.value }) })),
          owner && h(Note, { tone: 'warn', row: owner.state === 'running' && h(Pill, { main: true, onClick: () => ctx.startAdopt(owner) }, '由统一端口接过这个地址') },
            `地址 ${ed.listen} 正由生产实例 ${owner.displayName || owner.name} 占用。可直接接过它的地址，调用方无需改配置。`),
          h('label', { class: 'field' }, h('span', null, '统一端口密钥文件路径（留空保持不变）'),
            h('input', { class: 'text mono', disabled: locked, value: ed.keyFile, placeholder: f.keyFile || '自动生成', onInput: e => setEd({ keyFile: e.currentTarget.value }) })),
          h('label', { class: 'field' }, h('span', null, 'TLS 证书与私钥（可选，留空保持不变）'),
            h('input', { class: 'text mono', disabled: locked, value: ed.tlsCert, placeholder: '/etc/llmon/tls.crt', onInput: e => setEd({ tlsCert: e.currentTarget.value }) })),
          dirty && h('div', { class: 'inline-save' },
            h(Pill, { onClick: () => commit({ entryDraft: null }) }, '放弃'),
            h(Pill, { main: true, onClick: saveForward }, '保存端口设置'))));
    }

    /* ---------- 3. 模型与目录（含 Strata 准备） ---------- */
    function ModelsPage() {
      const x = m(), full = isFull();
      const seg = S.subSeg || 'weights';
      const [q, setQ] = useState('');
      const [addingDir, setAddingDir] = useState(false);
      const [newDir, setNewDir] = useState('/srv/models/');
      const [famId, setFamId] = useState(Data.STRATA_FAMILIES[0].id);
      const fam = Data.STRATA_FAMILIES.find(f => f.id === famId) || Data.STRATA_FAMILIES[0];
      const [specId, setSpecId] = useState(fam.specs[0].id);
      const spec = fam.specs.find(s => s.id === specId) || fam.specs[0];
      const [mirror, setMirror] = useState('official');
      const [dir, setDir] = useState(x.modelDirs[0] || '');
      const filtered = x.models.filter(md => !q || md.name.toLowerCase().includes(q.toLowerCase()));

      const startPrepare = () => {
        const task = { id: `prep-${Date.now()}`, kind: 'prepare', title: `准备 Strata · ${spec.id}`, state: 'running', step: '正在下载并生成模型配置', doneMib: 120, totalMib: 16800, created: Data.now() };
        x.tasks = [task, ...x.tasks];
        snack(`已开始准备 ${spec.id}，可在后台任务查看进度`);
        openSub('tasks');
      };

      return layer('sub', 'sub',
        h(BackBar, { label: '返回管理' }),
        h('h1', null, '模型与目录'),
        !full ? h(Gate, { title: '模型与目录管理' })
          : h(Fragment, null,
              h('div', { class: 'seg-bar' },
                h('button', { 'aria-selected': seg === 'weights', onClick: () => commit({ subSeg: 'weights' }) }, '已有权重'),
                h('button', { 'aria-selected': seg === 'strata', onClick: () => commit({ subSeg: 'strata' }) }, '准备 Strata 模型'),
                h(Glider, { index: seg === 'weights' ? 0 : 1, count: 2, ms: 260, full: true })),
              h(Swap, { k: seg }, seg === 'weights'
                ? h('div', null,
                    h('section', { class: 'section' },
                      h('div', { class: 'sec-head' }, h('h2', { class: 'cap' }, `模型目录（${x.modelDirs.length}）`), h(Pill, { onClick: () => setAddingDir(!addingDir) }, addingDir ? '取消' : '添加目录')),
                      h(Fold, { open: addingDir },
                        h('form', { class: 'inline-form', onSubmit: e => { e.preventDefault(); const v = newDir.trim(); if (v && !x.modelDirs.includes(v)) { x.modelDirs = [...x.modelDirs, v]; setAddingDir(false); commit({}); snack('已添加模型目录'); } } },
                          h('input', { class: 'text mono', value: newDir, onInput: e => setNewDir(e.currentTarget.value) }),
                          h('div', { class: 'row-end' }, h(Pill, { main: true, type: 'submit' }, '保存')))),
                      h('div', { class: 'list' }, x.modelDirs.map(d => h('div', { key: d, class: 'li' },
                        h('span', { class: 'mono' }, d),
                        x.modelDirs.length > 1 && h(Pill, { onClick: () => { x.modelDirs = x.modelDirs.filter(y => y !== d); commit({}); snack(`已移除目录 ${d}`); } }, '移除'))))),
                    h('section', { class: 'section' },
                      h('div', { class: 'sec-head' }, h('h2', { class: 'cap' }, `扫描到的权重（${filtered.length}）`), h(Pill, { onClick: () => snack('已重新扫描模型目录') }, '重新扫描')),
                      h('div', { class: 'search', style: { marginBottom: '8px' } }, h('label', null, h(Icon, { name: 'find' }), h('input', { placeholder: '搜索权重文件名', value: q, onInput: e => setQ(e.currentTarget.value) }))),
                      h('div', { class: 'list' }, filtered.map(md => h('div', { key: md.path, class: 'li' },
                        h('span', null, h('b', null, md.name), h('small', null, `${md.format} · ${md.role} · ${md.sizeGib} GiB`)),
                        md.role !== '配套权重' && h(Pill, { onClick: e => {
                          const matchFw = x.frameworks.find(f => md.fws.includes(f.framework)) || x.frameworks[0];
                          const nextT = Data.recommendFor(matchFw?.id, md.path)[0];
                          commit({ launch: { ...S.launch, fwId: matchFw?.id, modelPath: md.path, tierId: nextT.id, ctx: String(nextT.ctx), parallel: String(nextT.parallel), name: md.name.replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 20) } });
                          openSub('launch', e);
                        } }, '开启生产'))))))
                : h('div', null,
                    h('section', { class: 'section' },
                      h('h2', { class: 'cap' }, '模型系列'),
                      h('div', { class: 'chips' }, Data.STRATA_FAMILIES.map(f => h('button', {
                        key: f.id, class: `chip ${fam.id === f.id ? 'on' : ''}`, 'aria-pressed': fam.id === f.id,
                        onClick: () => { setFamId(f.id); setSpecId(f.specs[0].id); },
                      }, h('span', null, f.title)))),
                      h('p', { class: 'small soft', style: { marginTop: '8px' } }, fam.note)),
                    h('section', { class: 'section' },
                      h('h2', { class: 'cap' }, '选择规格'),
                      h('div', { class: 'list' }, fam.specs.map(sp => {
                        const on = spec.id === sp.id, tone = sp.verdict === 'fits' ? 'good' : sp.verdict === 'slower' ? 'warn' : 'bad';
                        const badgeText = sp.verdict === 'fits' ? '放得下' : sp.verdict === 'slower' ? '较慢' : '放不下';
                        return h('button', {
                          key: sp.id, class: `li radio-row ${on ? 'on' : ''}`, role: 'radio', 'aria-checked': on,
                          onClick: () => setSpecId(sp.id),
                        }, h('i', { class: 'radio-dot' }),
                          h('span', null,
                            h('div', { class: 'tier-top' }, h('b', null, sp.id), h('span', { class: `badge ${tone}` }, badgeText)),
                            h('small', null, `下载 ${sp.download} · 显存 ${sp.vram} · 内存 ${sp.ram}`),
                            h('small', null, sp.note)));
                      }))),
                    h('section', { class: 'section' },
                      h('div', { class: 'port-pair' },
                        h('label', { class: 'field-sm' }, h('span', null, '目标目录'),
                          h('select', { class: 'text mono', value: dir, onChange: e => setDir(e.currentTarget.value) },
                            x.modelDirs.map(d => h('option', { key: d, value: d }, `${d}/strata`)))),
                        h('label', { class: 'field-sm' }, h('span', null, '下载来源'),
                          h('select', { class: 'text', value: mirror, onChange: e => setMirror(e.currentTarget.value) },
                            h('option', { value: 'official' }, '官方源'), h('option', { value: 'hf-mirror' }, 'HF 镜像')))),
                      h('div', { class: 'stack' },
                        h('button', { class: 'btn main wide', disabled: spec.verdict === 'no', onClick: startPrepare },
                          spec.verdict === 'no' ? '超出可用内存，无法准备' : `开始准备（下载 ${spec.download}）`),
                        h('button', { class: 'btn wide', onClick: () => snack('已扫描推理机器已登记目录，未发现新的 Strata 权重') }, '扫描推理机器已有权重')))))));
    }

    /* ---------- 4. 框架版本 ---------- */
    function FrameworksPage() {
      const x = m(), full = isFull();
      const seg = full ? (S.subSeg || 'reg') : 'reg';
      const [pickFw, setPickFw] = useState('llama.cpp');
      const [mirror, setMirror] = useState('tuna');
      const [showParams, setShowParams] = useState(null);
      const [paramQ, setParamQ] = useState('');
      const dlTasks = x.tasks.filter(t => t.kind === 'download' && t.state === 'running');
      const releases = Data.FW_RELEASES[pickFw] || [];

      const installRelease = rel => {
        const task = { id: `dl-${Date.now()}`, kind: 'download', title: `下载 ${pickFw} ${rel.tag}`, state: 'running', step: '正在下载并校验 SHA-256', doneMib: 8, totalMib: 68, created: Data.now() };
        x.tasks = [task, ...x.tasks];
        commit({});
        snack(`已开始安装 ${pickFw} ${rel.tag}`);
      };

      return layer('sub', 'sub',
        h(BackBar, { label: '返回管理' }),
        h('h1', null, '框架版本'),
        !full && h(Note, null, '当前密钥仅可查看已登记列表；在线安装、刷新探测与参数目录需要「完全」权限。'),
        dlTasks.map(t => h('div', { key: t.id, class: 'task-strip', style: { marginTop: '14px' } },
          h('div', { class: 'task-strip-top' }, h('b', null, t.title), h('span', { class: 'small soft' }, t.step)),
          h('div', { class: 'task-strip-bar' }, h(Pour, { p: t.doneMib / Math.max(1, t.totalMib), calm: false, tall: 24, label: t.title }),
            h('span', { class: 'small soft' }, `${Math.round(t.doneMib / Math.max(1, t.totalMib) * 100)}%`)))),
        full && h('div', { class: 'seg-bar' },
          h('button', { 'aria-selected': seg === 'reg', onClick: () => commit({ subSeg: 'reg' }) }, '已登记'),
          h('button', { 'aria-selected': seg === 'install', onClick: () => commit({ subSeg: 'install' }) }, '在线安装'),
          h(Glider, { index: seg === 'reg' ? 0 : 1, count: 2, ms: 260, full: true })),
        h(Swap, { k: seg }, seg === 'reg'
          ? h('div', null,
              h('div', { class: 'list', style: { marginTop: '14px' } }, x.frameworks.map(f => h('div', { key: f.id, class: 'fw-item' },
                h('div', { class: 'fw-top' },
                  h('span', null, h('b', null, `${f.framework} ${f.version}`), h('small', { class: 'soft', style: { display: 'block' } }, full ? `${f.params} 项参数 · ${f.usedBy.length ? `被 ${f.usedBy.join('、')} 使用` : '当前未被引用'}` : '已就绪')),
                  h('span', { class: 'badge good' }, '就绪')),
                full && h('div', { class: 'row-pills' },
                  h(Pill, { onClick: () => snack(`${f.framework} ${f.version} 探测完成，参数无变化`) }, '刷新探测'),
                  h(Pill, { onClick: () => setShowParams(showParams === f.id ? null : f.id) }, showParams === f.id ? '收起参数' : '参数目录'),
                  h(Pill, { disabled: f.usedBy.length > 0, onClick: () => { x.frameworks = x.frameworks.filter(y => y.id !== f.id); commit({}); snack(`已取消登记 ${f.framework} ${f.version}`); } }, '取消登记')),
                h(Fold, { open: full && showParams === f.id },
                  h('div', { class: 'param-drawer' },
                    h('input', { class: 'text', placeholder: '筛选参数名或说明', value: paramQ, onInput: e => setParamQ(e.currentTarget.value) }),
                    Data.PARAM_CATALOG.filter(p => !paramQ || p.flag.includes(paramQ) || p.desc.includes(paramQ)).map(p =>
                      h('div', { key: p.flag, class: 'param-row' }, h('code', { class: 'mono' }, p.flag), h('small', { class: 'soft' }, p.desc)))))))),
              full && h('section', { class: 'section' },
                h('h2', { class: 'cap' }, '框架目录'),
                h('p', { class: 'mono soft', style: { marginTop: '4px' } }, x.fwDir)))
          : h('div', null,
              h('section', { class: 'section' },
                h('h2', { class: 'cap' }, '选择推理框架'),
                h('div', { class: 'chips' }, Object.keys(Data.FW_RELEASES).map(fwName => h('button', {
                  key: fwName, class: `chip ${pickFw === fwName ? 'on' : ''}`, 'aria-pressed': pickFw === fwName,
                  onClick: () => setPickFw(fwName),
                }, h('span', null, fwName))))),
              ['vLLM', 'SGLang', 'KTransformers'].includes(pickFw) && h('section', { class: 'section' },
                h('h2', { class: 'cap' }, 'Python 包来源'),
                h('div', { class: 'chips' }, [['official', '官方源'], ['tuna', '清华镜像']].map(([k, label]) =>
                  h('button', { key: k, class: `chip ${mirror === k ? 'on' : ''}`, 'aria-pressed': mirror === k, onClick: () => setMirror(k) }, h('span', null, label))))),
              h('section', { class: 'section' },
                h('div', { class: 'sec-head' }, h('h2', { class: 'cap' }, '官方发布版本'), h(Pill, { onClick: () => snack('已刷新版本列表') }, '刷新列表')),
                h('div', { class: 'list' }, releases.map(rel => h('div', { key: rel.tag, class: 'li' },
                  h('span', null, h('b', null, `${pickFw} ${rel.tag}`), h('small', null, `${rel.note} · ${rel.size}`)),
                  h(Pill, { main: true, onClick: () => installRelease(rel) }, '安装'))))))));
    }

    /* ---------- 5. 接管已有服务 ---------- */
    function TakeoverPage() {
      const x = m(), full = isFull();
      const [previewUnit, setPreviewUnit] = useState(null);
      const [accepted, setAccepted] = useState(false);
      const [switched, setSwitched] = useState(false);
      const target = x.takeover.find(t => t.unit === previewUnit);
      return layer('sub', 'sub',
        h(BackBar, { label: '返回管理' }),
        h('h1', null, '接管已有服务'),
        h('p', { class: 'small soft', style: { marginTop: '4px' } }, '把推理机器上未托管的 llama.cpp 服务转为受管生产实例，保持原地址与密钥不变'),
        !full ? h(Gate, { title: '接管已有服务' })
          : h(Fragment, null,
              switched && h(Note, { tone: 'good', row: h(Pill, { onClick: () => { setSwitched(false); snack('已恢复原服务'); } }, '恢复原服务') },
                '切换已完成，新生产实例已接手原地址 100.64.0.10:8090，旧服务定义保留未删。'),
              h('section', { class: 'section' },
                h('h2', { class: 'cap' }, '发现的服务'),
                h('div', { class: 'list' }, x.takeover.map(sv => h('div', { key: sv.unit, class: 'fw-item' },
                  h('div', { class: 'fw-top' },
                    h('span', null, h('b', { class: 'mono' }, sv.unit), h('small', { class: 'soft', style: { display: 'block' } }, `${sv.listen} · ${sv.model.split('/').pop()}`)),
                    h('span', { class: `badge ${sv.eligible ? 'good' : 'neutral'}` }, sv.eligible ? '可接管' : '暂不支持')),
                  !sv.eligible ? h('p', { class: 'small soft', style: { marginTop: '6px' } }, sv.problem)
                    : h('div', { class: 'row-pills' }, h(Pill, { main: previewUnit !== sv.unit, onClick: () => { setPreviewUnit(previewUnit === sv.unit ? null : sv.unit); setAccepted(false); } }, previewUnit === sv.unit ? '收起方案' : '查看方案')),
                  h(Fold, { open: previewUnit === sv.unit && Boolean(target) }, target && h('div', { class: 'diff-panel' },
                    h('b', null, '接管后参数差异'),
                    target.diffs.map(d => h('div', { key: d.field, class: 'diff' }, h('b', { class: 'mono' }, d.field), h('p', { class: 'was' }, h('span', null, '现在'), h('span', null, d.actual)), h('p', null, h('span', null, '接管后'), h('span', null, d.expected)))),
                    h('button', { class: 'li', role: 'switch', 'aria-checked': accepted, onClick: () => setAccepted(!accepted) }, h('span', null, '我已核对参数差异，确认切换'), h('span', { class: 'switch' })),
                    h('div', { class: 'stack', style: { marginTop: '12px' } },
                      h('button', { class: 'btn main wide', disabled: !accepted, onClick: () => { setSwitched(true); setPreviewUnit(null); snack('切换完成，已转为生产实例'); } }, '确认切换'))))))))));
    }

    /* ---------- 6. 开机自启顺序 ---------- */
    function AutostartPage() {
      const x = m(), full = isFull();
      const draft = S.autoDraft || x.insts.map(i => ({ id: i.id, name: i.displayName || i.name, on: i.autostart }));
      const dirty = Boolean(S.autoDraft);
      const setDraft = next => commit({ autoDraft: next });
      const toggle = id => setDraft(draft.map(r => (r.id === id ? { ...r, on: !r.on } : r)));
      const move = (idx, delta) => {
        const next = [...draft], to = idx + delta;
        if (to < 0 || to >= next.length) return;
        const [item] = next.splice(idx, 1); next.splice(to, 0, item);
        setDraft(next);
      };
      const save = () => {
        draft.forEach((r, idx) => { const it = x.insts.find(i => i.id === r.id); if (it) { it.autostart = r.on; it.startOrder = (idx + 1) * 10; } });
        commit({ autoDraft: null });
        snack('开机自启顺序已保存，下次开机生效');
      };
      return layer('sub', 'sub',
        h(BackBar, { label: '返回管理' }),
        h('h1', null, '开机自启顺序'),
        h('p', { class: 'small soft', style: { marginTop: '4px' } }, '排在前面的生产实例先加载就绪，再依次启动下一个'),
        !full ? h(Gate, { title: '开机自启顺序' })
          : h(Fragment, null,
              h(Rows, { tag: 'div', cls: 'list', scope: `auto-${x.id}`, attr: 'aid', ids: draft.map(r => r.id), flip: true, calm: S.calm },
                draft.map((r, idx) => h('div', { key: r.id, 'data-aid': r.id, class: 'li auto-row' },
                  h('span', null, h('b', null, r.name), h('small', null, r.on ? `顺位 #${draft.slice(0, idx + 1).filter(z => z.on).length}` : '手动启动')),
                  r.on && h('div', { class: 'auto-arrows' },
                    h('button', { class: 'icon', disabled: idx === 0, 'aria-label': `上移 ${r.name}`, onClick: () => move(idx, -1) }, h(Icon, { name: 'up', size: 16 })),
                    h('button', { class: 'icon', disabled: idx === draft.length - 1, 'aria-label': `下移 ${r.name}`, onClick: () => move(idx, 1) }, h(Icon, { name: 'downArrow', size: 16 }))),
                  h('button', { class: 'switch-btn', role: 'switch', 'aria-label': `${r.name} 开机自启`, 'aria-checked': r.on, onClick: () => toggle(r.id) }, h('span', { class: 'switch' }))))),
              dirty && h('div', { class: 'inline-save' },
                h(Pill, { onClick: () => commit({ autoDraft: null }) }, '放弃'),
                h(Pill, { main: true, onClick: save }, '保存顺序'))));
    }

    /* ---------- 7. 后台任务 ---------- */
    function TasksPage() {
      const x = m(), full = isFull();
      const running = x.tasks.filter(t => t.state === 'running');
      const past = x.tasks.filter(t => t.state !== 'running');
      return layer('sub', 'sub',
        h(BackBar, { label: '返回管理' }),
        h('h1', null, '后台任务'),
        !x.tasks.length ? h('p', { class: 'empty' }, '最近没有后台任务。')
          : h(Fragment, null,
              running.length > 0 && h('section', { class: 'section' },
                h('h2', { class: 'cap' }, '进行中'),
                h('div', { class: 'list' }, running.map(t => h('div', { key: t.id, class: 'fw-item' },
                  h('div', { class: 'fw-top' }, h('b', null, t.title), h('span', { class: 'badge accent' }, '进行中')),
                  h('p', { class: 'small soft', style: { marginTop: '4px' } }, `${t.step} · ${Math.round(t.doneMib)} / ${t.totalMib} MiB`),
                  h('div', { class: 'task-strip-bar', style: { marginTop: '8px' } },
                    h(Pour, { p: t.doneMib / Math.max(1, t.totalMib), calm: false, tall: 26, label: t.title }),
                    full && h(Pill, { onClick: () => { t.state = 'cancelled'; t.step = '已取消'; commit({}); snack(`已取消 ${t.title}`); } }, '取消')))))),
              past.length > 0 && h('section', { class: 'section' },
                h('h2', { class: 'cap' }, '最近记录'),
                h('div', { class: 'list' }, past.map(t => h('div', { key: t.id, class: 'fw-item' },
                  h('div', { class: 'fw-top' },
                    h('b', null, t.title),
                    h('span', { class: `badge ${t.state === 'done' ? 'good' : t.state === 'failed' ? 'bad' : 'neutral'}` }, t.state === 'done' ? '已完成' : t.state === 'failed' ? '失败' : '已取消')),
                  h('p', { class: `small ${t.state === 'failed' ? 'bad' : 'soft'}`, style: { marginTop: '4px' } }, t.error || t.step),
                  full && t.state === 'failed' && t.kind === 'prepare' && h('div', { class: 'row-pills' },
                    h(Pill, { main: true, onClick: () => { t.state = 'running'; t.error = ''; t.step = '正在续传下载'; commit({}); snack(`已重试 ${t.title}`); } }, '重试'))))))));
    }

    return { OpsHome, LaunchPage, EntryPage, ModelsPage, FrameworksPage, TakeoverPage, AutostartPage, TasksPage };
  }

  root.Ops = { createOps };
})(window);

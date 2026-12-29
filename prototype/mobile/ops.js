/*
 * 「管理」操作台与七个管理子页：
 * 开启生产、统一端口、模型与目录（含 Strata 准备）、框架版本、接管已有服务、开机自启顺序、后台任务。
 * 严格按密钥权限（read/operate/full）降级。
 */
(function (root) {
  'use strict';
  const { h, Fragment } = preact, { useState } = preactHooks;
  const { Icon, TierGlyph, Pour, Shape } = Strands;
  const { Swap, Fold, Glider, GliderY, Rows } = Moves;

  function createOps(ctx) {
    const { S, m, commit, snack, openSub, closeTop, openDetail, startBind, Head, Lost, Pill, Note, BackBar, Go, layer, Check, TaskStrip, radios, confirmAction, EditBox, beginEdit, protect } = ctx;
    const segment = subSeg => { if (S.subSeg !== subSeg) protect(() => commit({ subSeg, edit: null })); };
    const isFull = () => m().key === 'full';
    const Gate = ({ title }) => h('div', { class: 'gate' },
      h(Note, { row: h(Pill, { main: true, onClick: e => startBind('scan', 'key', e) }, '更换管理密钥') },
        `${title}需要「完全」权限的管理密钥。当前密钥权限为「${m().key === 'read' ? '只读' : '看和启停'}」，请更换管理密钥后继续。`));

    /* ---------- 管理首页 ---------- */
    function OpsHome() {
      const x = m(), full = isFull();
      const runningTasks = x.tasks.filter(t => ['queued', 'running'].includes(t.state));
      const eligibleTakeover = x.takeover.filter(t => t.eligible).length;
      const autoCount = x.insts.filter(i => i.autostart).length;
      return layer('ops', x.offline ? 'late' : '',
        h(Head, { x }),
        h(Lost, { key: `ops-${x.id}:${S.v0}`, x, at: 'ops' }),
        !full && h(Note, { row: h(Pill, { onClick: e => startBind('scan', 'key', e) }, '更换管理密钥') },
          `当前密钥权限为「${x.key === 'read' ? '只读' : '看和启停'}」。开启生产、改端口与模型管理需要「完全」权限。`),
        full && h('div', { class: 'ops-quick', 'data-ops-block': 'quick' },
          h('button', { class: 'btn main', disabled: !full || x.offline, onClick: e => openSub('launch', e) }, h(Icon, { name: 'plus', size: 16 }), '开启生产'),
          h('button', { class: 'btn', disabled: !full || x.offline, onClick: e => openSub('models', e, 'strata') }, '准备新模型')),
        h(TaskStrip, { x }),
        !full && h(Go, { id: 'launch', name: '开启生产', right: '需完全权限', onClick: e => openSub('launch', e) }),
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
      const tier = tiers.find(t => t.id === lf.tierId && !t.unavailable) || tiers.find(t => !t.unavailable);
      const [query, setQuery] = useState('');
      const patch = p => commit({ draftLaunch: S.draftLaunch || !('more' in p), formError: '', launch: { ...S.launch, ...p } });
      function choose(t) {
        if (t === tier) return;
        const apply = () => patch({ tierId: t.id, ctx: String(t.ctx), parallel: String(t.parallel), ignoreWarn: false });
        if (+lf.ctx !== tier.ctx || +lf.parallel !== tier.parallel) confirmAction('用推荐配置覆盖手工参数？', '覆盖参数', apply); else apply();
      }

      const previewCmd = fw && pickedModel
        ? `${fw.framework === 'llama.cpp' ? 'llama-server' : fw.framework.toLowerCase()} --model ${pickedModel.path} --host ${lf.portMode === 'custom' ? lf.host : '127.0.0.1'} --port ${lf.portMode === 'custom' ? lf.port : '自动分配'} --ctx-size ${lf.ctx || tier?.ctx || 32768} --parallel ${lf.parallel || tier?.parallel || 1}`
        : '';

      return layer('sub', 'sub sub-launch',
        h(BackBar, { label: '返回' }),
        h('h1', null, '开启生产'),
        h('p', { class: 'small soft', style: { marginTop: '4px' } }, `在 ${x.name} 上安排一个新的生产实例`),
        x.offline && h(Note, { tone: 'bad' }, '推理机器离线，推荐配置与估算已过期。手工参数已保留。'), S.formError && h('p', { class: 'err', role: 'alert' }, S.formError),
        !full ? h(Gate, { title: '开启生产' })
          : !x.frameworks.length ? h(Note, { row: h(Pill, { main: true, onClick: e => openSub('frameworks', e, 'install') }, '去安装框架版本') }, '推理机器还没有已登记的框架版本，请先安装或登记一个。')
          : h(Fragment, null,
              h('section', { class: 'section' },
                h('h2', { class: 'cap' }, '1. 框架版本'),
                h('div', { class: 'chips' }, x.frameworks.map(f => h('button', {
                  key: f.id, class: `chip ${fw?.id === f.id ? 'on' : ''}`, role: 'radio', 'aria-checked': fw?.id === f.id,
                  onClick: () => {
                    if (fw === f) return;
                    const nextModels = x.models.filter(md => md.fws.includes(f.framework));
                    const nextM = nextModels.find(md => md.role !== '配套权重');
                    const nextT = nextM ? Data.recommendFor(f.id, nextM.path).find(t => !t.unavailable) : null;
                    patch({ fwId: f.id, modelPath: nextM?.path || '', tierId: nextT?.id || 'speed', ctx: String(nextT?.ctx || 32768), parallel: String(nextT?.parallel || 1), name: nextM ? nextM.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 20).replace(/-$/, '') : '' });
                  },
                }, h('span', null, h('i', { class: 'radio-dot' }), `${f.framework} ${f.version}`))))),
              h('section', { class: 'section' },
                h('div', { class: 'sec-head' },
                  h('h2', { class: 'cap' }, fw?.framework === 'Strata' ? '2. 已准备的模型配置' : '2. 模型权重'),
                  fw?.framework === 'Strata' && h(Pill, { onClick: e => openSub('models', e, 'strata') }, '准备新模型')),
                h(Fold, { open: candidates.length > 12 }, h('input', { class: 'text', placeholder: '查找模型权重', value: query, onInput: e => setQuery(e.target.value) })),
                candidates.length ? h('div', { class: 'list' }, candidates.filter(md => md.name.toLowerCase().includes(query.toLowerCase())).map(md => {
                  const on = pickedModel?.path === md.path;
                  return h('button', {
                    key: md.path, class: `li radio-row ${on ? 'on' : ''}`, role: 'radio', 'aria-checked': on,
                    onClick: () => {
                      if (on) return;
                      const nextT = Data.recommendFor(fw.id, md.path).find(t => !t.unavailable);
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
                      key: t.id, class: `tier-row ${on ? 'on' : ''}`, role: 'radio', 'aria-checked': on, disabled: !!t.unavailable, onClick: () => choose(t),
                    }, h('i', { class: 'radio-dot' }), h(TierGlyph, { n: t.parallel }),
                      h('div', { class: 'tier-body' },
                        h('div', { class: 'tier-top' }, h('b', null, t.label), h('span', { class: `badge ${t.fit}` }, t.fitText)),
                        h('div', { class: 'tier-meta' }, h('span', null, `上下文 ${t.ctx / 1024}K`), h('span', null, `并发 ${t.parallel}`), h('span', null, `显存 ${t.vram} GiB`), h('span', null, `内存 ${t.ram} GiB`)),
                        h('small', { class: 'soft' }, t.basis)));
                  }),
                  h(GliderY, { selector: '.tier-row[aria-checked="true"]', watchKey: `${fw?.id}|${pickedModel?.path}|${tier?.id}` })),
                tier?.fit === 'bad' && h(Note, { tone: 'warn' }, '显存不足，开启生产可能失败。', h(Check, { on: lf.ignoreWarn, onClick: () => patch({ ignoreWarn: !lf.ignoreWarn }) }, '仍要尝试开启'))),
              h('section', { class: 'section' },
                h('h2', { class: 'cap' }, '4. 实例名称与直连地址'),
                h('label', { class: 'field' }, h('span', null, '服务名（创建后不可改）'),
                  h('input', { class: 'text mono', value: lf.name, placeholder: 'qwen3-coder', onInput: e => patch({ name: e.currentTarget.value }) })),
                h('div', { class: 'field' }, h('span', null, '直连地址'), radios([['auto', '自动分配（127.0.0.1）'], ['custom', '指定地址与端口']], lf.portMode, portMode => patch({ portMode })),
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
    function entryState() {
      const x = m(), f = x.forward;
      const ed = S.entryDraft || { enabled: f.enabled, listen: f.listen };
      const owner = ed.listen.trim() !== f.listen && x.insts.find(i => i.addr === ed.listen.trim());
      const adoptTask = x.tasks.find(t => t.kind === 'adopt' && t.state === 'running');
      return { ed, owner, adoptTask, locked: !!adoptTask || x.offline };
    }
    function saveForward(confirmed = false) {
      const f = m().forward, { ed, locked, owner } = entryState();
      if (locked || owner || !isFull() || !S.entryDraft) return;
      if (!confirmed && f.enabled && !ed.enabled && f.active > 0) return commit({ ask: { id: 'close_entry' } });
      f.enabled = ed.enabled;
      f.listen = ed.listen.trim() || f.listen;
      f.state = f.enabled ? 'listening' : 'disabled';
      commit({ ask: null, entryDraft: null });
      snack(f.enabled ? '统一端口设置已保存' : '已关闭统一端口');
    }
    function EntryPage() {
      preactHooks.useLayoutEffect(ctx.controlStates);
      const x = m(), f = x.forward, full = isFull();
      const { ed, owner, adoptTask, locked } = entryState();
      const setEd = p => {
        const next = { ...ed, ...p };
        commit({ entryDraft: next.enabled === f.enabled && next.listen.trim() === f.listen ? null : next });
      };
      const targets = x.insts.filter(i => i.host !== '127.0.0.1' && i.state === 'running');
      const [target, setTarget] = useState(targets[0]?.id), [ids, setIds] = useState(targets[0]?.ids.join(', ') || '');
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
            full && h(Pill, { disabled: locked, onClick: () => snack('已重启统一端口，活跃请求平滑完成后切换') }, '重启'))),
        adoptTask && h('div', { class: 'step-box' },
          h('b', null, adoptTask.title),
          h('p', { class: 'small soft' }, '接过地址进行中，暂时锁定端口修改和对应实例的启停'),
          h('div', { class: 'stepper' }, ['准备', '重启实例', '接管监听', '核验'].map((s, i) => h('span', { key: s, class: i < 2 ? 'done' : i === 2 ? 'now' : '' }, s)))),
        h('section', { class: 'section' },
          h('h2', { class: 'cap' }, `模型标识（${f.models.length}）`), h('div', { class: 'list' }, f.models.map(md => {
            const i = x.insts.find(i => i.id === md.inst);
            return i ? h(Go, { key: md.id, name: md.id, right: i.displayName || i.name, onClick: () => openDetail(i.id) }) : h('p', null, md.id);
          }))),
        full && h('section', { class: 'section' },
          h('h2', { class: 'cap' }, '端口与安全设置'),
          h('button', { class: 'li', disabled: locked, role: 'switch', 'aria-checked': ed.enabled, onClick: () => setEd({ enabled: !ed.enabled }) },
            h('span', null, '开启统一端口'), h('span', { class: 'switch' })),
          h('label', { class: 'field' }, h('span', null, '监听地址与端口'),
            h('input', { class: 'text mono', disabled: locked, value: ed.listen, placeholder: '100.64.0.10:8200', onInput: e => setEd({ listen: e.currentTarget.value }) })),
          owner && h(Note, { tone: 'warn' }, `地址由 ${owner.name} 使用，请在下方接过地址。`),
          h('dl', { class: 'facts' }, [['密钥文件', f.keyFile], ['证书', f.tlsCert], ['私钥文件', f.tlsKey]].map(([name, path]) => h('div', null, h('dt', null, name), h('dd', null, path || '未设置')))),
          targets.length > 0 && h('section', { class: 'section' }, h('h2', { class: 'cap' }, '接过地址'),
            radios(targets.map(i => [i.id, `${i.name} · ${i.addr}`]), target, id => { setTarget(id); setIds(targets.find(i => i.id === id).ids.join(', ')); }),
            h('label', { class: 'field' }, h('span', null, '模型标识'), h('input', { class: 'text', value: ids, onInput: e => setIds(e.target.value) })),
            h(Pill, { disabled: locked || !ids.trim(), onClick: () => commit({ ask: { id: 'adopt', instId: target, ids } }) }, '接过地址'))));
    }

    /* ---------- 3. 模型与目录（含 Strata 准备） ---------- */
    function ModelsPage() {
      preactHooks.useLayoutEffect(ctx.controlStates);
      const x = m(), full = isFull();
      const seg = S.subSeg || 'weights';
      const [q, setQ] = useState('');
      const [addingDir, setAddingDir] = useState(false);
      const [newDir, setNewDir] = useState('/srv/models/');
      const [strata, setStrata] = useState(x.frameworks.find(f => f.framework === 'Strata')?.id);
      const [famId, setFamId] = useState(Data.STRATA_FAMILIES[0].id);
      const fam = Data.STRATA_FAMILIES.find(f => f.id === famId) || Data.STRATA_FAMILIES[0];
      const [specId, setSpecId] = useState(fam.specs[0].id);
      const spec = fam.specs.find(s => s.id === specId) || fam.specs[0];
      const [mirror, setMirror] = useState('official');
      const [context, setContext] = useState(fam.defaultCtx), [vision, setVision] = useState(false);
      const [dir, setDir] = useState(x.modelDirs[0] || '');
      const filtered = x.models.filter(md => !q || md.name.toLowerCase().includes(q.toLowerCase()));

      const startPrepare = () => {
        const task = { id: `prep-${Data.now()}`, kind: 'prepare', strata, context, vision, mirror, dir, title: `准备 Strata · ${spec.id}`, state: 'running', step: '正在下载并生成模型配置', doneMib: 120, totalMib: 16800, created: Data.now() };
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
              h('button', { 'aria-selected': seg === 'weights', onClick: () => segment('weights') }, '模型权重'),
              h('button', { 'aria-selected': seg === 'strata', onClick: () => segment('strata') }, 'Strata 准备'),
                h(Glider, { index: seg === 'weights' ? 0 : 1, count: 2, ms: 260, full: true })),
              h(Swap, { k: seg }, seg === 'weights'
                ? h('div', null,
                    h('section', { class: 'section' },
                  h('div', { class: 'sec-head' }, h('h2', { class: 'cap' }, `模型目录（${x.modelDirs.length}）`), h(Pill, { 'aria-expanded': addingDir, onClick: () => { S.dirDirty = false; setAddingDir(!addingDir); } }, '添加目录', h(Icon, { name: 'down' }))),
                      h(Fold, { open: addingDir },
                    h('div', { class: 'inline-form' }, h('input', { class: 'text mono', value: newDir, onInput: e => { S.dirDirty = true; setNewDir(e.target.value); } }), h('div', { class: 'row-end' }, h(Pill, { main: true, onClick: () => { S.dirDirty = false; const v = newDir.trim(); if (v && !x.modelDirs.includes(v)) { x.modelDirs = [...x.modelDirs, v]; setAddingDir(false); commit({}); snack('已添加模型目录'); } } }, '保存')))),
                      h('div', { class: 'list' }, x.modelDirs.map(d => h('div', { key: d, class: 'li' },
                        h('span', { class: 'mono' }, d),
                    x.modelDirs.length > 1 && h(Pill, { onClick: () => { x.modelDirs = x.modelDirs.filter(y => y !== d); commit({}); snack(`已移除目录 ${d}`); } }, '移除目录'))))),
                    h('section', { class: 'section' },
                      h('div', { class: 'sec-head' }, h('h2', { class: 'cap' }, `扫描到的权重（${filtered.length}）`), h(Pill, { onClick: () => snack('已重新扫描模型目录') }, '重新扫描')),
                      h('div', { class: 'search', style: { marginBottom: '8px' } }, h('label', null, h(Icon, { name: 'find' }), h('input', { placeholder: '搜索权重文件名', value: q, onInput: e => setQ(e.currentTarget.value) }))),
                      h('div', { class: 'list' }, filtered.map(md => h('div', { key: md.path, class: 'li' },
                    h('span', null, h('b', null, md.name), h('small', null, `${md.format} · ${md.role} · ${md.sizeGib} GiB`)))))))
                : h('div', null,
                    h('section', { class: 'section' },
                  h('h2', { class: 'cap' }, 'Strata 框架版本'), radios(x.frameworks.filter(f => f.framework === 'Strata').map(f => [f.id, f.version]), strata, setStrata), h('h2', { class: 'cap' }, '模型系列'),
                      h('div', { class: 'chips' }, Data.STRATA_FAMILIES.map(f => h('button', {
                    key: f.id, class: `chip ${fam.id === f.id ? 'on' : ''}`, role: 'radio', 'aria-checked': fam.id === f.id,
                    onClick: () => { if (fam === f) return; setContext(f.defaultCtx); setFamId(f.id); setSpecId(f.specs[0].id); },
                  }, h('span', null, h('i', { class: 'radio-dot' }), f.title)))),
                      h('p', { class: 'small soft', style: { marginTop: '8px' } }, fam.note)),
                    h('section', { class: 'section' },
                      h('h2', { class: 'cap' }, '选择规格'),
                      h('div', { class: 'list' }, fam.specs.map(sp => {
                        const on = spec.id === sp.id, tone = sp.verdict === 'fits' ? 'good' : sp.verdict === 'slower' ? 'warn' : 'bad';
                        const badgeText = sp.verdict === 'fits' ? '放得下' : sp.verdict === 'slower' ? '较慢' : '放不下';
                        return h('button', {
                          key: sp.id, class: `li radio-row ${on ? 'on' : ''}`, role: 'radio', 'aria-checked': on,
                      disabled: sp.verdict === 'no', onClick: () => setSpecId(sp.id),
                        }, h('i', { class: 'radio-dot' }),
                          h('span', null,
                            h('div', { class: 'tier-top' }, h('b', null, sp.id), h('span', { class: `badge ${tone}` }, badgeText)),
                            h('small', null, `下载 ${sp.download} · 显存 ${sp.vram} · 内存 ${sp.ram}`),
                            h('small', null, sp.note)));
                      }))),
                    h('section', { class: 'section' },
                  h('h2', { class: 'cap' }, '上下文长度'), radios(fam.contexts.map(n => [n, `${n / 1024}K`]), context, setContext),
                  h('h2', { class: 'cap' }, '目标目录'), radios(x.modelDirs.map(d => [d, `${d}/strata`]), dir, setDir),
                  h('h2', { class: 'cap' }, '下载来源'), radios([['official', '官方源'], ['hf-mirror', 'HF 镜像']], mirror, setMirror),
                  h('button', { class: 'li', role: 'switch', 'aria-checked': vision, onClick: () => setVision(!vision) }, h('span', null, '视觉能力'), h('span', { class: 'switch' })),
                  h('button', { class: 'btn main wide', disabled: !strata || !dir || spec.verdict === 'no' || x.offline, onClick: startPrepare }, `开始准备（下载 ${spec.download}）`))))));
    }

    /* ---------- 4. 框架版本 ---------- */
    function FrameworksPage() {
      preactHooks.useLayoutEffect(ctx.controlStates);
      const x = m(), full = isFull();
      const seg = full ? (S.subSeg || 'reg') : 'reg';
      const [pickFw, setPickFw] = useState('llama.cpp');
      const [mirror, setMirror] = useState('tuna');
      const [asset, setAsset] = useState(0), [found, setFound] = useState(false);
      const releases = Data.FW_RELEASES[pickFw] || [];

      const installRelease = rel => {
        const task = { id: `dl-${Data.now()}`, kind: 'download', mirror, title: `下载 ${pickFw} ${rel.tag}`, state: 'running', step: '正在下载并校验 SHA-256', doneMib: 8, totalMib: 68, created: Data.now() };
        x.tasks = [task, ...x.tasks];
        commit({});
        snack(`已开始安装 ${pickFw} ${rel.tag}`);
      };

      return layer('sub', 'sub',
        h(BackBar, { label: '返回管理' }),
        h('h1', null, '框架版本'),
        !full && h(Note, null, '当前密钥仅可查看已登记列表；在线安装与刷新探测需要「完全」权限。'),
        full && h('div', { class: 'seg-bar' },
          h('button', { 'aria-selected': seg === 'reg', onClick: () => segment('reg') }, '已登记'),
          h('button', { 'aria-selected': seg === 'install', onClick: () => segment('install') }, '发现与安装'),
          h(Glider, { index: seg === 'reg' ? 0 : 1, count: 2, ms: 260, full: true })),
        h(Swap, { k: seg }, seg === 'reg'
          ? h('div', null,
              h('div', { class: 'list', style: { marginTop: '14px' } }, x.frameworks.map(f => h('div', { key: f.id, class: 'fw-item' },
                h('div', { class: 'fw-top' },
                  h('span', null, h('b', null, `${f.framework} ${f.version}`), h('small', { class: 'soft', style: { display: 'block' } }, full ? `${f.params} 项参数 · ${f.usedBy.length ? `被 ${f.usedBy.join('、')} 使用` : '当前未被引用'}` : '已就绪')),
                  h('span', { class: 'badge good' }, '就绪')),
                full && h('div', { class: 'row-pills' },
                  h(Pill, { onClick: () => snack(`${f.framework} ${f.version} 探测完成，参数无变化`) }, '刷新探测'),
                h(Pill, { disabled: !!f.usedBy.length, onClick: () => confirmAction(`取消登记 ${f.framework} ${f.version}？`, '取消登记', () => { x.frameworks = x.frameworks.filter(y => y !== f); commit({}); }) }, '取消登记'))))),
            full && h('section', { class: 'section' }, h('h2', { class: 'cap' }, '框架目录'),
              h(Swap, { k: S.edit?.what === 'fwDir' }, S.edit?.what === 'fwDir' ? h(EditBox, { label: '框架目录' }) : h('button', { class: 'li go', onClick: () => beginEdit({ what: 'fwDir', text: x.fwDir }) }, h('span', { class: 'mono' }, x.fwDir), h(Icon, { name: 'edit' })))))
          : h('div', null, h('section', { class: 'section' }, h(Pill, { onClick: () => setFound(true) }, '扫描'), found && h('div', { class: 'li' }, h('span', null, 'llama.cpp b13290'), h(Pill, { onClick: () => { x.frameworks.push({ id: 'local', framework: 'llama.cpp', version: 'b13290', params: 24, usedBy: [] }); setFound(false); commit({ subSeg: 'reg' }); } }, '登记'))),
            h('section', { class: 'section' }, h('h2', { class: 'cap' }, '推理框架'), radios(Object.keys(Data.FW_RELEASES).map(k => [k, k]), pickFw, k => { setAsset(0); setPickFw(k); }),
              ['vLLM', 'SGLang', 'KTransformers'].includes(pickFw) && radios([['official', '官方源'], ['tuna', '清华镜像']], mirror, setMirror)),
            h('section', { class: 'section' }, h('div', { class: 'sec-head' }, h('h2', { class: 'cap' }, '安装包'), h(Pill, { onClick: () => snack('已刷新版本列表') }, '刷新列表')),
              radios(releases.map((r, i) => [i, `${r.tag} · ${r.note} · ${r.size}`]), asset, setAsset),
              h('button', { class: 'btn main wide', disabled: x.offline, onClick: () => installRelease(releases[asset]) }, '下载并安装')))));
    }

    /* ---------- 5. 接管已有服务 ---------- */
    function TakeoverPage() {
      preactHooks.useLayoutEffect(ctx.controlStates);
      const x = m(), full = isFull();
      const [previewUnit, setPreviewUnit] = useState(null);
      const [accepted, setAccepted] = useState(false);
      const [switched, setSwitched] = useState(false);
      const transition = on => {
        x.tasks.unshift({ id: `takeover-${Data.now()}`, kind: 'takeover', title: on ? '切换生产实例' : '恢复原服务', state: 'running', step: '正在核对服务' });
        setSwitched(on); setPreviewUnit(null); commit({}); snack('已加入后台任务');
      };
      const target = x.takeover.find(t => t.unit === previewUnit);
      return layer('sub', 'sub',
        h(BackBar, { label: '返回管理' }),
        h('h1', null, '接管已有服务'),
        h('p', { class: 'small soft', style: { marginTop: '4px' } }, '把推理机器上未托管的 llama.cpp 服务转为受管生产实例，保持原地址与密钥不变'),
        !full ? h(Gate, { title: '接管已有服务' })
          : h(Fragment, null,
            switched && h(Note, { tone: 'good', row: h(Pill, { onClick: () => confirmAction('恢复原服务？', '恢复原服务', () => transition(false)) }, '恢复原服务') },
              '切换任务已提交，旧服务定义保留。'),
              h('section', { class: 'section' },
                h('h2', { class: 'cap' }, '发现的服务'),
                h('div', { class: 'list' }, x.takeover.map(sv => h('div', { key: sv.unit, class: 'fw-item' },
                  h('div', { class: 'fw-top' },
                    h('span', null, h('b', { class: 'mono' }, sv.unit), h('small', { class: 'soft', style: { display: 'block' } }, `${sv.listen} · ${sv.model.split('/').pop()}`)),
                    h('span', { class: `badge ${sv.eligible ? 'good' : 'neutral'}` }, sv.eligible ? '可接管' : '暂不支持')),
                  !sv.eligible ? h('p', { class: 'small soft', style: { marginTop: '6px' } }, sv.problem)
                  : h('div', { class: 'row-pills' }, h(Pill, { 'aria-expanded': previewUnit === sv.unit, onClick: () => { setPreviewUnit(previewUnit === sv.unit ? null : sv.unit); setAccepted(false); } }, '查看方案', h(Icon, { name: 'down' }))),
                  h(Fold, { open: previewUnit === sv.unit && Boolean(target) }, target && h('div', { class: 'diff-panel' },
                    h('b', null, '接管后参数差异'),
                    target.diffs.map(d => h('div', { key: d.field, class: 'diff' }, h('b', { class: 'mono' }, d.field), h('p', { class: 'was' }, h('span', null, '现在'), h('span', null, d.actual)), h('p', null, h('span', null, '接管后'), h('span', null, d.expected)))),
                  target.diffs.length > 0 && h(Check, { on: accepted, onClick: () => setAccepted(!accepted) }, '确认接受上述差异'),
                  target.blockers.map(text => h(Note, { tone: 'bad' }, text)), target.expired ? h(Pill, { onClick: () => { target.expired = false; setAccepted(false); commit({}); } }, '重新生成方案') :
                  h('button', { class: 'btn main wide', disabled: x.offline || !!target.blockers.length || !!target.diffs.length && !accepted, onClick: () => confirmAction(`切换 ${target.unit}？`, '确认切换', () => transition(true)) }, '确认切换')))))))));
    }

    /* ---------- 6. 开机自启顺序 ---------- */
    function saveOrder() {
      const x = m();
      if (S.conflict) { commit({ formError: '顺序已被修改，请重新加载' }); return; }
      S.autoDraft.forEach((r, idx) => { const it = x.insts.find(i => i.id === r.id); if (it) { it.autostart = r.on; it.startOrder = (idx + 1) * 10; } });
      x.insts.sort((a, b) => a.startOrder - b.startOrder); commit({ autoDraft: null });
      snack('开机自启顺序已保存，下次开机生效');
    }
    function AutostartPage() {
      const x = m(), full = isFull();
      const draft = S.autoDraft || x.insts.map(i => ({ id: i.id, name: i.displayName || i.name, on: i.autostart }));
      const setDraft = next => {
        const changed = next.some((r, i) => r.id !== x.insts[i]?.id || r.on !== x.insts[i].autostart);
        commit(changed ? { autoDraft: next } : { autoDraft: null, formError: '', conflict: false });
      };
      const toggle = id => setDraft(draft.map(r => (r.id === id ? { ...r, on: !r.on } : r)));
      const move = (idx, delta) => {
        const next = [...draft], to = idx + delta;
        if (to < 0 || to >= next.length) return;
        const [item] = next.splice(idx, 1); next.splice(to, 0, item);
        setDraft(next);
      };
      return layer('sub', 'sub',
        h(BackBar, { label: '返回管理' }),
        h('h1', null, '开机自启顺序'),
        h('p', { class: 'small soft', style: { marginTop: '4px' } }, '可以先调整位置。开机时按列表顺序启动已开启的生产实例'),
        !full ? h(Gate, { title: '开机自启顺序' })
          : h(Fragment, null,
              h(Rows, { tag: 'div', cls: 'list', scope: `auto-${x.id}`, attr: 'aid', ids: draft.map(r => r.id), flip: true, calm: S.calm },
                draft.map((r, idx) => h('div', { key: r.id, 'data-aid': r.id, class: 'li auto-row' },
                h('span', null, h('b', null, r.name), h('small', null, r.on ? `开机第 ${draft.slice(0, idx + 1).filter(z => z.on).length} 个` : `手动启动 ·${S.fs > 1.15 ? '\n' : ' '}开启后排第 ${draft.slice(0, idx).filter(z => z.on).length + 1}`)),
                h('div', { class: 'auto-arrows' },
                    h('button', { class: 'icon', disabled: idx === 0, 'aria-label': `上移 ${r.name}`, onClick: () => move(idx, -1) }, h(Icon, { name: 'up', size: 16 })),
                    h('button', { class: 'icon', disabled: idx === draft.length - 1, 'aria-label': `下移 ${r.name}`, onClick: () => move(idx, 1) }, h(Icon, { name: 'downArrow', size: 16 }))),
                  h('button', { class: 'switch-btn', role: 'switch', 'aria-label': `${r.name} 开机自启`, 'aria-checked': r.on, onClick: () => toggle(r.id) }, h('span', { class: 'switch' }))))),
            S.formError && h(Note, { tone: 'bad', row: h(Pill, { onClick: () => commit({ formError: '', conflict: false, autoDraft: null }) }, '重新加载') }, S.formError)));
    }

    /* ---------- 7. 后台任务 ---------- */
    function TasksPage() {
      const x = m(), full = isFull();
      const running = x.tasks.filter(t => ['queued', 'running'].includes(t.state));
      const past = x.tasks.filter(t => !running.includes(t));
      return layer('sub', 'sub',
        h(BackBar, { label: '返回管理' }),
        h('div', { class: 'sec-head' }, h('h1', null, '后台任务'), h(Pill, { onClick: () => snack('已刷新后台任务') }, '刷新')),
        !x.tasks.length ? h('p', { class: 'empty' }, '最近没有后台任务。')
          : h(Fragment, null,
              running.length > 0 && h('section', { class: 'section' },
                h('h2', { class: 'cap' }, '进行中'),
                h('div', { class: 'list' }, running.map(t => h('div', { key: t.id, class: 'fw-item' },
                  h('div', { class: 'fw-top' }, h('b', null, t.title), h('span', { class: 'badge accent' }, '进行中')),
                h('p', { class: 'small soft', style: { marginTop: '4px' } }, t.totalMib ? `${t.step} · ${Math.round(t.doneMib)} / ${t.totalMib} MiB` : t.step),
                  h('div', { class: 'task-strip-bar', style: { marginTop: '8px' } },
                  !!t.totalMib && h(Pour, { p: t.doneMib / Math.max(1, t.totalMib), calm: false, tall: 32, label: t.title }),
                  full && ['download', 'prepare'].includes(t.kind) && h(Pill, { onClick: () => { t.state = 'cancelled'; t.step = '已取消'; commit({}); snack(`已取消 ${t.title}`); } }, '取消')))))),
              past.length > 0 && h('section', { class: 'section' },
                h('h2', { class: 'cap' }, '最近记录'),
                h('div', { class: 'list' }, past.map(t => h('div', { key: t.id, class: 'fw-item' },
                  h('div', { class: 'fw-top' },
                    h('b', null, t.title),
                    h('span', { class: `badge ${t.state === 'done' ? 'good' : t.state === 'failed' ? 'bad' : 'neutral'}` }, t.state === 'done' ? '已完成' : t.state === 'failed' ? '失败' : '已取消')),
                  h('p', { class: `small ${t.state === 'failed' ? 'bad' : 'soft'}`, style: { marginTop: '4px' } }, t.error || t.step),
                full && ['failed', 'cancelled', 'interrupted'].includes(t.state) && t.kind === 'prepare' && h('div', { class: 'row-pills' },
                    h(Pill, { main: true, onClick: () => { t.state = 'running'; t.error = ''; t.step = '正在续传下载'; commit({}); snack(`已重试 ${t.title}`); } }, '重试'))))))));
    }

    return { OpsHome, LaunchPage, EntryPage, ModelsPage, FrameworksPage, TakeoverPage, AutostartPage, TasksPage, entryState, saveForward, saveOrder };
  }

  root.Ops = { createOps };
})(window);

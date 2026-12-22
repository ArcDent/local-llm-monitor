/*
 * 细线（lines）：共用时间轴的逐生产实例独立历史轨道看板。
 * 专属主动作：精密资源尺钴蓝游标 140ms 滑移 + 轨道指标与范围滑动下划线 140ms 定位 + 聚焦状态竖条 18px->32px（12 实例上限 24px）。
 * 工程底座：每张图固定三层 SVG（data-layer / request-layer / hover-layer），悬停零重建且请求点按稳定序号复用保键盘焦点；表格原地复用保滚动锚点。
 */
(function () {
  'use strict';
  const { h, s, set, text, keyed, linear, logScale, timeTicks, line, panel, clamp, ok, p1, wasDragged } = Kit;
  const board = Board.create();
  const { M, METRICS, RANGES, fmt } = board;
  const app = document.getElementById('app');

  const TRACK_METRICS = ['gen', 'speed', 'ttft', 'itl', 'kv', 'que', 'vram'];
  const DEFAULT_MAINS = ['gen', 'load'];
  const PRESET_MAP = {
    default: { label: '默认总览', mains: ['gen', 'load'], track: 'gen' },
    wait: { label: '等得久', mains: ['que', 'pre'], track: 'ttft' },
    slow: { label: '生成慢', mains: ['itl', 'gpu'], track: 'speed' },
    vram: { label: '显存紧', mains: ['vram', 'ram'], track: 'kv' },
  };
  const LOAD_META = {
    key: 'load', label: '请求负载', unit: '个', scope: 'inst', group: '负载', sum: true,
    note: '实线为处理中请求，虚线为排队请求',
  };
  const metaOf = key => key === 'load' ? LOAD_META : M[key];
  const colorOf = slot => `var(--c${slot})`;
  const pad2 = n => String(n).padStart(2, '0');

  const local = {
    mains: DEFAULT_MAINS.slice(),
    track: 'gen',
    perRowScale: false,
    catalogOpen: false,
    expandedLogs: new Set(),
    confirmKey: '',
    lastOp: null,
  };
  const isMobile = matchMedia('(max-width: 820px)');
  /* 缓存每张图的坐标转换函数供悬停交点层 O(1) 复用 */
  const plotGeo = new WeakMap();
  let hoverRaf = 0, lastHoverSig = '';

  function activePresetKey() {
    for (const [k, def] of Object.entries(PRESET_MAP)) {
      if (def.mains.join(',') === local.mains.join(',') && def.track === local.track) return k;
    }
    return null;
  }

  /* 滑动下划线定位器（仅当按钮单行可测量时启用） */
  function moveIndicator(groupEl, activeBtn) {
    if (!groupEl) return;
    const ind = groupEl.querySelector(':scope > .tab-indicator');
    if (!ind) return;
    if (!activeBtn || activeBtn.hidden || !activeBtn.offsetWidth) {
      ind.classList.remove('on');
      groupEl.classList.remove('has-ind');
      return;
    }
    const gr = groupEl.getBoundingClientRect();
    const br = activeBtn.getBoundingClientRect();
    /* 若按钮区折成多行，退回按钮自身底边以免错位 */
    if (br.bottom < gr.bottom - 10) {
      ind.classList.remove('on');
      groupEl.classList.remove('has-ind');
      return;
    }
    groupEl.classList.add('has-ind');
    ind.classList.add('on');
    ind.style.width = Math.round(br.width) + 'px';
    ind.style.transform = `translateX(${Math.round(br.left - gr.left)}px)`;
  }

  const ICON_D = {
    restart: 'M13 8a5 5 0 1 1-1.5-3.6M13.2 2v3h-3',
    stop: 'M4.5 4.5h7v7h-7z',
    sun: 'M8 5.2a2.8 2.8 0 1 1 0 5.6 2.8 2.8 0 0 1 0-5.6M8 1.5v1.4M8 13.1v1.4M1.5 8h1.4M13.1 8h1.4M3.4 3.4l1 1M11.6 11.6l1 1M3.4 12.6l1-1M11.6 4.4l1-1',
  };
  const icon = name => s('svg', {
    width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
    'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  }, s('path', { d: ICON_D[name] }));

  /* ---------- 悬浮明细 ---------- */
  const tip = panel({
    className: 'panel',
    draw(body, p) {
      const v = board.view();
      const d = p.kind === 'load' ? {
        title: '请求负载',
        value: `${fmt.count(v.total.run)} / ${fmt.count(v.total.que)}`,
        unit: '处理中 / 排队',
        note: '实线为正在处理的请求总数，虚线为正在排队的请求总数。',
        rows: v.rows.filter(r => r.status === 'running').map(r => ({
          id: r.id, slot: r.slot, label: `${r.id} · ${r.framework}`,
          value: `处理 ${fmt.count(r.now.run)} / 排队 ${fmt.count(r.now.que)}`,
        })),
      } : board.detail(p.kind, p.arg);
      if (!d) return false;
      body.append(
        h('div', { class: 'panel-head', style: d.slot ? { '--c': colorOf(d.slot) } : null },
          d.slot ? h('i') : null,
          h('b', null, d.title),
          h('span', null, `${d.value}${d.unit ? ' ' + d.unit : ''}`)),
        d.note ? h('p', { class: 'panel-note' }, d.note) : null,
        d.rows?.length ? h('dl', { class: 'panel-list' }, d.rows.map(r =>
          h('div', { class: 'panel-item', style: { '--c': r.slot || d.slot ? colorOf(r.slot || d.slot) : 'var(--ink-data)' } },
            h('dt', null, r.label, r.est ? h('em', null, '估算') : null, r.sub ? h('em', null, r.sub) : null),
            h('dd', null, r.value),
            ok(r.share) ? h('div', { class: 'panel-bar' + (r.est ? ' est' : '') }, h('i', { style: { width: p1(clamp(r.share, 0, 1) * 100) + '%' } })) : null))) : null,
        d.logs?.length ? h('pre', null, d.logs.join('\n')) : null,
      );
    },
  });

  let ui = {};
  let summaryObs = null;

  /* 创建三层结构 SVG */
  function makeLayeredSvg(ariaLabel) {
    return s('svg', { role: 'img', 'aria-label': ariaLabel },
      s('g', { class: 'data-layer' }),
      s('g', { class: 'request-layer' }),
      s('g', { class: 'hover-layer', 'pointer-events': 'none', 'aria-hidden': 'true' }),
    );
  }

  /* ---------- 骨架构建 ---------- */
  function build(v) {
    ui = {};
    lastHoverSig = '';
    if (summaryObs) { summaryObs.disconnect(); summaryObs = null; }
    const dark = () => (document.documentElement.dataset.theme || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')) === 'dark';

    ui.ribbonLive = h('span', { class: 'ribbon-live' }, h('i', { class: 'ribbon-dot' }), ui.ribbonConn = h('span'));
    ui.ribbonStats = h('span', { class: 'ribbon-item' });
    ui.ribbonAlert = h('button', { type: 'button', class: 'ribbon-alert', hidden: true });
    ui.ribbonPin = h('span', { class: 'ribbon-pin', hidden: true }, ui.ribbonPinTag = h('span', { class: 'tag' }), h('button', { type: 'button', onclick: () => board.release() }, '回到现在'));
    ui.ribbon = h('div', { class: 'ribbon', role: 'region', 'aria-label': '实时状态摘要' },
      h('div', { class: 'ribbon-inner' }, ui.ribbonLive, ui.ribbonStats, ui.ribbonAlert, ui.ribbonPin));

    ui.connText = h('span');
    const logo = s('svg', { width: 26, height: 18, viewBox: '0 0 26 18', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'aria-hidden': 'true' },
      s('path', { d: 'M1 3h24M1 9h24M1 15h24', opacity: '.35' }),
      s('path', { d: 'M1 9l6-4 5 7 6-5 7 2', stroke: 'var(--ink)' }),
      s('path', { d: 'M18 1v16', stroke: 'var(--accent)', 'stroke-width': 1.6 }),
    );
    const topbar = h('header', { class: 'topbar' },
      h('a', { class: 'brand', href: '#', onclick: e => e.preventDefault() }, logo, h('span', null, 'local-llm-monitor')),
      h('nav', { 'aria-label': '主导航' }, Board.NAV.map((n, i) => h('a', { href: '#', 'aria-current': i ? null : 'page', onclick: e => e.preventDefault() }, n))),
      h('div', { class: 'top-meta' },
        tip.attach(h('span', { class: 'conn', role: 'status', tabindex: 0 }, h('i'), ui.connText), { kind: 'host' }),
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': '切换明暗主题', title: '切换明暗主题', onclick: () => board.theme(dark() ? 'light' : 'dark') }, icon('sun'))),
    );

    const makeStat = (key, label, minor) => {
      const strong = h('strong'), unit = h('small'), sub = h('span', { class: 'stat-sub' });
      const box = tip.attach(h('div', { class: 'stat' + (minor ? ' minor' : ''), tabindex: 0 },
        h('span', { class: 'stat-k' }, label),
        h('div', { class: 'stat-v' }, strong, unit),
        sub), key === 'running' ? { kind: 'host' } : { kind: 'total', arg: key });
      return { box, strong, unit, sub };
    };
    ui.stGen = makeStat('gen', '总生成吞吐', false);
    ui.stPre = makeStat('pre', '提示处理吞吐', true);
    ui.stRun = makeStat('run', '处理中', true);
    ui.stQue = makeStat('que', '排队', true);
    ui.stInst = makeStat('running', '运行实例', true);
    ui.summaryAlerts = h('div', { class: 'summary-alerts' });
    ui.summary = h('section', { class: 'summary', 'aria-label': '本机实时摘要' },
      ui.stGen.box, ui.stPre.box, ui.stRun.box, ui.stQue.box, ui.stInst.box, ui.summaryAlerts);

    ui.resRows = h('div', { class: 'res-rows' });
    ui.resources = h('section', { class: 'resources', 'aria-label': '本机显存与内存资源' },
      h('div', { class: 'res-head' },
        h('b', null, '本机资源'),
        h('span', { class: 'res-legend' },
          h('span', null, h('i', { class: 'lg-solid' }), '模型权重'),
          h('span', null, h('i', { class: 'lg-kv' }), 'KV 缓存（估算）'),
          h('span', null, h('i', { class: 'lg-other' }), '其他占用'))),
      ui.resRows,
      h('div', { class: 'res-scale', 'aria-hidden': 'true' },
        h('div', { class: 'res-scale-ticks' }, ['0%', '25%', '50%', '75%', '100%'].map(x => h('span', null, x)))),
    );

    const none = !v.rows.length;
    if (none) {
      ui.page = h('div', { class: 'page' },
        topbar, ui.summary, ui.resources,
        h('section', { class: 'empty-state' },
          h('h1', null, '还没有生产实例'),
          h('p', null, '选择推理框架与模型权重开启第一个生产实例，或接管本机已在运行的推理服务。'),
          h('div', { class: 'empty-actions' },
            h('button', { type: 'button', class: 'op-txt primary' }, '开启生产'),
            h('button', { type: 'button', class: 'op-txt' }, '接管已有服务'))));
      app.replaceChildren(ui.ribbon, ui.page);
      return;
    }

    ui.rangeBtns = Object.keys(RANGES).map(r => h('button', { type: 'button', class: 'tbtn', 'data-r': r, onclick: () => board.range(r) }, RANGES[r].label));
    ui.presetBtns = Object.keys(PRESET_MAP).map(k => h('button', {
      type: 'button', class: 'tbtn', 'data-p': k,
      onclick: () => {
        local.mains = PRESET_MAP[k].mains.slice();
        local.track = PRESET_MAP[k].track;
        render(board.view(), new Set(['mains']));
      },
    }, PRESET_MAP[k].label));
    ui.rangeGroup = h('div', { class: 'btn-group', role: 'group', 'aria-label': '时间范围' }, ui.rangeBtns, h('i', { class: 'tab-indicator' }));
    ui.customTag = h('span', { class: 'custom-tag', hidden: true }, '自定义');
    ui.presetGroup = h('div', { class: 'btn-group', role: 'group', 'aria-label': '排查组合' }, ui.presetBtns, ui.customTag, h('i', { class: 'tab-indicator' }));
    ui.freshFault = h('button', { type: 'button', class: 'fresh-fault', hidden: true });
    ui.pinStatus = h('span', { class: 'pin-status', hidden: true }, ui.pinTime = h('span'), h('button', { type: 'button', onclick: () => board.release() }, '回到现在'));
    ui.pinBtn = h('button', { type: 'button', class: 'tbtn', onclick: () => board.pause() }, '定格');
    ui.tableBtn = h('button', { type: 'button', class: 'tbtn', onclick: () => board.table() }, '表格');
    ui.catalogBtn = h('button', {
      type: 'button', class: 'tbtn',
      onclick: () => { local.catalogOpen = !local.catalogOpen; render(board.view(), new Set(['catalog'])); },
    }, '全部指标');
    ui.catalog = h('section', { class: 'catalog', hidden: true, 'aria-label': '指标目录' });

    const toolbar = h('div', { class: 'toolbar' },
      ui.rangeGroup,
      h('span', { class: 'toolbar-sep', 'aria-hidden': 'true' }),
      ui.presetGroup,
      h('div', { class: 'toolbar-right' }, ui.freshFault, ui.pinStatus, ui.pinBtn, ui.tableBtn, ui.catalogBtn),
    );

    ui.overviews = h('div', { class: 'overviews' });
    ui.legendItems = h('div', { class: 'legend-items' });
    ui.legendStrip = h('div', { class: 'legend-strip' }, h('span', { class: 'legend-title' }, '曲线显隐'), ui.legendItems);

    ui.trackBtns = TRACK_METRICS.map(k => h('button', {
      type: 'button', class: 'track-metric-btn', 'data-k': k,
      onclick: () => { local.track = k; render(board.view(), new Set(['track'])); },
    }, M[k].label));
    ui.scaleToggle = h('button', {
      type: 'button', class: 'scale-toggle',
      onclick: () => { local.perRowScale = !local.perRowScale; render(board.view(), new Set(['scale'])); },
    }, '统一尺度');
    ui.trackCount = h('small');
    ui.trackMid = h('div', { class: 'track-bar-mid', role: 'group', 'aria-label': '轨道指标' },
      h('span', { class: 'label' }, '轨道：'), ...ui.trackBtns, ui.scaleToggle, h('i', { class: 'tab-indicator' }));
    ui.trackBar = h('div', { class: 'track-bar' },
      h('div', { class: 'track-bar-left' }, '生产实例历史轨道', ui.trackCount),
      ui.trackMid,
      h('div', { class: 'track-bar-right' }, h('span', null, '现在读数'), h('span', null, '操作')),
    );

    ui.tracksBox = h('div', { class: 'tracks', role: 'table', 'aria-label': '生产实例历史轨道' });
    ui.axis = h('div', { class: 'time-axis', 'aria-hidden': 'true' });
    ui.axisRow = h('div', { class: 'time-axis-row' }, ui.axis);
    ui.crossTag = h('span', { class: 'crosshair-tag' });
    ui.crosshair = h('div', { class: 'crosshair', 'aria-hidden': 'true' }, ui.crossTag);
    ui.tablesWrap = h('div', { class: 'tables-wrap', hidden: true });

    ui.stage = h('section', { class: 'stage', 'aria-label': '同步时间趋势与实例轨道' },
      ui.overviews, ui.legendStrip, ui.trackBar, ui.tracksBox, ui.axisRow, ui.crosshair);

    ui.page = h('div', { class: 'page' }, topbar, ui.summary, ui.resources, toolbar, ui.catalog, ui.stage, ui.tablesWrap);
    app.replaceChildren(ui.ribbon, ui.page);

    ui.ribbon.inert = true;
    summaryObs = new IntersectionObserver(entries => {
      const visible = entries[0]?.isIntersecting ?? true;
      ui.ribbon.classList.toggle('show', !visible);
      ui.ribbon.inert = visible;
    }, { threshold: 0 });
    summaryObs.observe(ui.summary);

    new ResizeObserver(() => {
      if (ui.stage.isConnected) {
        const cur = board.view();
        drawOverviews(cur);
        drawTracks(cur);
        drawAxis(cur);
        updateIndicators(cur);
        updateHoverOverlay(cur, true);
      }
    }).observe(ui.stage);
  }

  function bindPlotTrack(el) {
    if (el.dataset.tracked) return;
    el.dataset.tracked = '1';
    board.track(el, e => {
      const r = el.getBoundingClientRect();
      const d = board.view().data;
      return clamp(d.t0 + (e.clientX - r.left) / Math.max(1, r.width) * (d.t1 - d.t0), d.t0, d.t1);
    }, '[data-time]');
  }

  function updateIndicators(v) {
    moveIndicator(ui.rangeGroup, ui.rangeBtns?.find(b => b.dataset.r === v.state.range));
    const pKey = activePresetKey();
    moveIndicator(ui.presetGroup, pKey ? ui.presetBtns?.find(b => b.dataset.p === pKey) : null);
    moveIndicator(ui.trackMid, ui.trackBtns?.find(b => b.dataset.k === local.track));
  }

  /* ---------- 顶部实时摘要 + 吸顶条 ---------- */
  function drawSummary(v) {
    app.classList.toggle('stale', v.stale);
    app.classList.toggle('compact', v.rows.length > 6);
    text(ui.connText, v.stale ? `数据停在 ${fmt.clock(v.now, true)}，正在重连` : '实时 · 2s');
    text(ui.ribbonConn, v.stale ? `数据停在 ${fmt.clock(v.now, true)}` : '实时');
    ui.ribbonStats.replaceChildren(
      '运行 ', h('b', null, `${v.running}/${v.rows.length}`),
      ' · 生成 ', h('b', null, ok(v.total.gen) ? `${fmt.tok(v.total.gen)} tok/s` : '暂无数据'),
      ' · 排队 ', h('b', null, ok(v.total.que) ? String(v.total.que) : '—'),
    );

    const topAlert = v.alerts[0] || null;
    ui.ribbonAlert.hidden = !topAlert;
    if (topAlert) {
      ui.ribbonAlert.className = 'ribbon-alert' + (topAlert.level === 'warn' ? ' warn' : '');
      ui.ribbonAlert.disabled = !topAlert.id;
      text(ui.ribbonAlert, `现在：${topAlert.title}`);
      ui.ribbonAlert.onclick = topAlert.id ? () => {
        board.focus(topAlert.id);
        ui.tracksBox?.querySelector(`[data-key="${topAlert.id}"]`)?.scrollIntoView({ behavior: Kit.still() ? 'auto' : 'smooth', block: 'center' });
      } : null;
    }
    ui.ribbonPin.hidden = !v.pinned;
    if (v.pinned) text(ui.ribbonPinTag, `历史已定格 ${v.atText}`);

    ui.stGen.box.classList.toggle('idle', Boolean(v.idle));
    ui.stGen.box.classList.toggle('is-focus', Boolean(v.share));
    if (v.idle) {
      text(ui.stGen.strong, `空闲 ${v.idle.text}`);
      text(ui.stGen.unit, '');
      text(ui.stGen.sub, `停下前 ${fmt.tok(v.idle.last)} tok/s`);
    } else if (v.coverage.gen.missing) {
      text(ui.stGen.strong, '暂无数据');
      text(ui.stGen.unit, '');
      text(ui.stGen.sub, '运行中实例未回报有效采样');
    } else {
      text(ui.stGen.strong, fmt.tok(v.total.gen));
      text(ui.stGen.unit, 'tok/s');
      text(ui.stGen.sub, v.share
        ? `${v.share.id} 占 ${ok(v.share.gen) ? fmt.tok(v.share.gen) + ' tok/s' : '—'}`
        : v.coverage.gen.partial ? `${v.coverage.gen.valid}/${v.coverage.gen.running} 实例有数据` : '');
    }

    text(ui.stPre.strong, v.coverage.pre.missing ? '—' : fmt.tok(v.total.pre));
    text(ui.stPre.unit, 'tok/s');
    text(ui.stPre.sub, v.share ? `其中 ${ok(v.share.pre) ? fmt.tok(v.share.pre) : '—'}` : v.coverage.pre.partial ? `${v.coverage.pre.valid}/${v.coverage.pre.running} 实例有数据` : '');

    text(ui.stRun.strong, v.coverage.run.missing ? '—' : String(v.total.run));
    text(ui.stRun.unit, '个');
    text(ui.stRun.sub, v.share ? `其中 ${ok(v.share.run) ? v.share.run : '—'}` : '');

    ui.stQue.box.classList.toggle('warn', v.alerts.some(a => a.kind === 'queue'));
    text(ui.stQue.strong, v.coverage.que.missing ? '—' : String(v.total.que));
    text(ui.stQue.unit, '个');
    text(ui.stQue.sub, v.share ? `其中 ${ok(v.share.que) ? v.share.que : '—'}` : '');

    text(ui.stInst.strong, `${v.running} / ${v.rows.length}`);
    text(ui.stInst.unit, '运行');
    const sp = v.speedSummary;
    text(ui.stInst.sub, sp.count > 1 ? `速度 ${fmt.tok(sp.min)}–${fmt.tok(sp.max)} tok/s` : sp.count === 1 ? `速度 ${fmt.tok(sp.min)} tok/s` : '当前无生成请求');

    keyed(ui.summaryAlerts, v.alerts.slice(0, 2), a => a.key, a =>
      a.id ? h('button', { type: 'button', class: 'alert-link' }) : h('span', { class: 'alert-link' }),
      (el, a) => {
        el.className = 'alert-link' + (a.level === 'warn' ? ' warn' : '');
        text(el, `${a.level === 'bad' ? '✕' : '△'} ${a.title}`);
        if (a.id) {
          el.onclick = () => {
            board.focus(a.id);
            ui.tracksBox?.querySelector(`[data-key="${a.id}"]`)?.scrollIntoView({ behavior: Kit.still() ? 'auto' : 'smooth', block: 'center' });
          };
        }
      });
  }

  /* ---------- 逐卡精密连续资源尺（保留持久游标针实现 140ms 平滑滑移） ---------- */
  function drawResources(v) {
    const items = [
      ...v.cards.map(c => ({ key: 'gpu-' + c.index, kind: 'vram', arg: c.index, title: v.cards.length > 1 ? `GPU ${c.index + 1}` : '显存', sub: c.name, u: c, card: c })),
      { key: 'ram', kind: 'ram', arg: undefined, title: '内存', sub: `${v.host.cores} 核 CPU`, u: v.ram, card: null },
    ];
    keyed(ui.resRows, items, it => it.key, it => {
      const nameEl = tip.attach(h('div', { class: 'res-name', tabindex: 0 }, h('b', null, it.title), h('span', null, it.sub)), { kind: it.kind, arg: it.arg });
      const svg = s('svg', { viewBox: '0 0 1000 26', preserveAspectRatio: 'none', role: 'img', 'aria-label': `${it.title}使用尺` },
        s('g', { class: 'res-base-layer' }),
        s('path', { class: 'res-needle', d: 'M0 7V19', stroke: 'var(--accent)', 'stroke-width': 1.6, 'vector-effect': 'non-scaling-stroke' }),
      );
      const valEl = tip.attach(h('div', { class: 'res-val', tabindex: 0 }, h('strong'), h('small')), { kind: it.kind, arg: it.arg });
      return h('div', { class: 'res-row' }, nameEl, h('div', { class: 'res-track' }, svg), valEl);
    }, (row, it) => {
      const svg = row.children[1].firstChild;
      const baseLayer = svg.children[0];
      const needle = svg.children[1];
      const valEl = row.children[2];
      const u = it.u;
      const swap = it.kind === 'ram' && v.host.swapUsed > 0.25;
      const oomOn = it.kind === 'vram' && u.oomAlerts?.length > 0;
      const reclaimSet = new Set(u.reclaimIds || []);

      text(valEl.children[0], oomOn ? `显存不足 · 剩 ${fmt.gb(u.free)}` : swap ? `swap ${fmt.gb(v.host.swapUsed)}` : `剩 ${fmt.gb(u.free)}`);
      valEl.children[0].className = oomOn ? 'oom' : swap ? 'swap-warn' : '';
      text(valEl.children[1], it.card ? `${u.used.toFixed(1)}/${u.total}G · ${Math.round(it.card.temp)}°C` : `${u.used.toFixed(1)}/${u.total}G`);

      const kids = [s('path', { d: 'M0 13H1000', stroke: 'var(--rule-strong)', 'stroke-width': 1, 'vector-effect': 'non-scaling-stroke' })];
      for (const pct of [0, 250, 500, 750, 1000]) {
        const major = pct % 500 === 0;
        kids.push(s('path', { d: `M${pct} ${major ? 9.5 : 11}V${major ? 16.5 : 15}`, stroke: 'var(--rule-strong)', 'stroke-width': 1, 'vector-effect': 'non-scaling-stroke' }));
      }
      let cumGb = 0;
      const toX = gb => clamp(gb / Math.max(.001, u.total) * 1000, 0, 1000);
      if (u.others > 0) {
        const x0 = toX(cumGb), x1 = toX(cumGb += u.others);
        if (x1 - x0 > 1) kids.push(s('path', { d: `M${p1(x0)} 13H${p1(Math.max(x0 + 1, x1 - 1.5))}`, stroke: 'var(--c0)', 'stroke-width': 3, 'stroke-dasharray': '4 3', 'vector-effect': 'non-scaling-stroke' }));
      }
      for (const seg of u.list) {
        const startGb = cumGb;
        cumGb += seg.gb;
        const x0 = toX(startGb), x1 = toX(cumGb), drawEnd = Math.max(x0 + 1.5, x1 - 1.5);
        const dim = Boolean(v.state.focus) && v.state.focus !== seg.id;
        const recCls = reclaimSet.has(seg.id) ? ' reclaim' : '';
        const c = colorOf(seg.slot);
        if (it.kind === 'vram') {
          const wGb = seg.parts[0]?.[2] || 0, kvGb = seg.parts[1]?.[2] || 0;
          const xW = Math.min(drawEnd, toX(startGb + wGb));
          const xKV = Math.min(drawEnd, toX(startGb + wGb + kvGb));
          if (xW > x0) kids.push(s('path', { class: 'res-seg' + (dim ? ' dim' : '') + recCls, d: `M${p1(x0)} 13H${p1(xW)}`, stroke: c, 'stroke-width': 3.2, 'vector-effect': 'non-scaling-stroke' }));
          if (xKV - xW > 1.5) kids.push(s('path', { class: 'res-seg' + (dim ? ' dim' : ''), d: `M${p1(xW)} 10.5H${p1(xKV)}M${p1(xW)} 15.5H${p1(xKV)}`, stroke: c, 'stroke-width': 1.2, 'vector-effect': 'non-scaling-stroke' }));
          if (drawEnd - xKV > 1.5) kids.push(s('path', { class: 'res-seg' + (dim ? ' dim' : ''), d: `M${p1(xKV)} 13H${p1(drawEnd)}`, stroke: 'var(--c0)', 'stroke-width': 2.2, 'stroke-dasharray': '2 2', 'vector-effect': 'non-scaling-stroke' }));
        } else {
          kids.push(s('path', { class: 'res-seg' + (dim ? ' dim' : ''), d: `M${p1(x0)} 13H${p1(drawEnd)}`, stroke: c, 'stroke-width': 3, 'vector-effect': 'non-scaling-stroke' }));
        }
        kids.push(tip.attach(s('rect', {
          class: 'res-hit', x: p1(x0), y: 0, width: p1(Math.max(10, x1 - x0)), height: 26,
          onclick: () => { if (!wasDragged()) board.focus(seg.id); },
        }), it.kind === 'vram' ? { kind: 'seg', arg: seg.id } : { kind: 'ram' }));
      }
      if (oomOn) {
        kids.push(s('path', { d: 'M996 6V20', stroke: 'var(--bad)', 'stroke-width': 3, 'vector-effect': 'non-scaling-stroke' }));
      }
      baseLayer.replaceChildren(...kids);
      needle.style.transform = `translateX(${p1(toX(u.used))}px)`;
    });
  }

  /* ---------- 工具条与指标目录 ---------- */
  function drawToolbar(v) {
    ui.rangeBtns.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.r === v.state.range)));
    const pKey = activePresetKey();
    ui.presetBtns.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.p === pKey)));
    ui.customTag.hidden = Boolean(pKey);
    ui.tableBtn.setAttribute('aria-pressed', String(v.state.table));
    ui.catalogBtn.setAttribute('aria-pressed', String(local.catalogOpen));
    ui.pinBtn.hidden = v.pinned;
    ui.pinStatus.hidden = !v.pinned;
    if (v.pinned) text(ui.pinTime, `定格于 ${v.atText}`);

    const news = v.freshAlerts || [];
    const badCnt = news.filter(a => a.kind === 'failed').length;
    const queCnt = news.filter(a => a.kind === 'queue').length;
    ui.freshFault.hidden = !news.length;
    if (news.length) {
      const first = news[0];
      text(ui.freshFault, badCnt ? `现在有 ${badCnt} 个生产实例故障，查看` : queCnt ? `现在有 ${queCnt} 个生产实例在排队，查看` : `现在：${first.title}`);
      ui.freshFault.onclick = first.id ? () => {
        board.focus(first.id);
        ui.tracksBox?.querySelector(`[data-key="${first.id}"]`)?.scrollIntoView({ behavior: Kit.still() ? 'auto' : 'smooth', block: 'center' });
      } : null;
    }

    ui.catalog.hidden = !local.catalogOpen;
    if (local.catalogOpen) drawCatalog(v);
    updateIndicators(v);
  }

  function drawCatalog(v) {
    const groups = ['吞吐', '负载', '延迟', '资源'];
    const nodes = [];
    for (const g of groups) {
      nodes.push(h('div', { class: 'cat-group-title' }, g));
      for (const m of METRICS.filter(x => x.group === g)) {
        const inMain = local.mains.includes(m.key);
        const isTrack = local.track === m.key;
        const rd = board.reading(v, m.key);
        const spark = s('svg', { viewBox: '0 0 54 14', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
        const d = v.data;
        if (!m.points) {
          const vs = board.totals(v, m.key);
          const ax = board.axis(v, m.key, 2);
          const X = linear(d.t0, d.t1, 0, 54), Y = linear(ax.lo, ax.hi, 13, 1);
          spark.append(s('path', { d: line(d.times, vs, X, Y), fill: 'none', stroke: 'var(--ink-data)', 'stroke-width': 1.2, 'vector-effect': 'non-scaling-stroke' }));
        }
        nodes.push(h('div', { class: 'cat-item' + (inMain || isTrack ? ' active' : '') },
          h('span', { class: 'cat-name' }, m.label, rd.prefix ? ` · ${rd.prefix}` : ''),
          h('span', { class: 'cat-val' }, rd.text),
          h('div', { class: 'cat-ops' },
            h('button', {
              type: 'button',
              onclick: () => {
                if (!local.mains.includes(m.key)) local.mains = [...local.mains.slice(0, -1), m.key];
                render(board.view(), new Set(['mains']));
              },
            }, inMain ? '已在主图' : '换入主图'),
            !inMain && local.mains.length < 3 ? h('button', {
              type: 'button',
              onclick: () => { local.mains = [...local.mains, m.key]; render(board.view(), new Set(['mains'])); },
            }, '+ 对比') : null,
            m.scope === 'inst' && TRACK_METRICS.includes(m.key) ? h('button', {
              type: 'button',
              onclick: () => { local.track = m.key; render(board.view(), new Set(['track'])); },
            }, isTrack ? '当前轨道' : '设为轨道') : null,
            spark),
        ));
      }
    }
    ui.catalog.replaceChildren(...nodes);
  }

  /* ---------- 顶部总览趋势（三层 SVG，请求点原地复用） ---------- */
  function drawOverviews(v) {
    ui.stage.hidden = v.state.table;
    ui.tablesWrap.hidden = !v.state.table;
    if (v.state.table) return;

    const three = local.mains.length > 2;
    const todo = [];
    keyed(ui.overviews, local.mains, k => k, k => {
      const m = metaOf(k);
      const plot = h('div', { class: 'ov-plot' }, makeLayeredSvg(`${m.label}趋势图`));
      bindPlotTrack(plot);
      return h('div', { class: 'band-row ov-row' },
        h('div', { class: 'ov-head' },
          h('div', { class: 'ov-title-line' },
            tip.attach(h('b', { class: 'ov-title', tabindex: 0 }, m.label), k === 'load' ? { kind: 'load' } : { kind: 'metric', arg: k }),
            h('button', {
              type: 'button', class: 'ov-remove', 'aria-label': `移出${m.label}`,
              onclick: () => {
                if (local.mains.length > 1) {
                  local.mains = local.mains.filter(x => x !== k);
                  render(board.view(), new Set(['mains']));
                }
              },
            }, '移出')),
          h('span', { class: 'ov-scope' })),
        plot,
        h('div', { class: 'ov-read' }, h('span', { class: 'ov-read-main' }), h('span', { class: 'ov-read-at' }), h('span', { class: 'ov-read-sub' })),
      );
    }, (row, k) => {
      row.classList.toggle('three', three);
      row.querySelector('.ov-remove').hidden = local.mains.length <= 1;
      todo.push([row, k]);
    });

    for (const [row, k] of todo) drawOverviewRow(row, k, v);
  }

  function loadAxisOf(v, H) {
    const runTot = board.totals(v, 'run'), queTot = board.totals(v, 'que');
    const hi = Math.max(2, Math.ceil(Kit.maxOf(runTot, queTot)));
    const step = hi <= 4 ? 1 : hi <= 10 ? 2 : Math.ceil(hi / 4);
    const tks = [];
    for (let tk = 0; tk <= Math.ceil(hi / step) * step; tk += step) tks.push(tk);
    return { runTot, queTot, tks, Y: linear(0, tks[tks.length - 1], H - 8, 8) };
  }

  function drawOverviewRow(row, key, v) {
    const m = metaOf(key);
    const scopeEl = row.querySelector('.ov-scope');
    const plot = row.querySelector('.ov-plot');
    const svg = plot.firstChild;
    const dataLayer = svg.children[0];
    const reqLayer = svg.children[1];
    const readMain = row.querySelector('.ov-read-main');
    const readSub = row.querySelector('.ov-read-sub');

    const W = plot.clientWidth || 640;
    const H = plot.clientHeight || 90;
    const d = v.data;
    const X = linear(d.t0, d.t1, 0, W);
    const f = v.state.focus;
    const visibleRows = v.rows.filter(r => !r.hidden);
    const out = [], ticksOut = [];
    let reqItems = [];

    if (key === 'load') {
      text(scopeEl, `实线 处理中 · 虚线 排队 · ${v.stepLabel}`);
      const { runTot, queTot, tks, Y } = loadAxisOf(v, H);
      plotGeo.set(plot, { kind: 'load', X, Y, H, W });
      let prevTickY = -99;
      for (const tk of [...tks].reverse()) {
        const y = Math.round(Y(tk)) + .5;
        out.push(s('path', { class: 'svg-grid', d: `M0 ${y}H${W}` }));
        if (tk > 0) {
          const ly = y < 14 ? y + 11 : y - 3;
          if (Math.abs(ly - prevTickY) >= 14) { ticksOut.push(s('text', { class: 'svg-tick', x: 4, y: p1(ly) }, String(tk))); prevTickY = ly; }
        }
      }
      out.push(s('path', { class: 'svg-line', stroke: 'var(--ink)', d: stepPath(d.times, runTot, X, Y) }));
      out.push(s('path', { class: 'svg-line dashed', stroke: 'var(--warn)', d: stepPath(d.times, queTot, X, Y) }));
      if (f) out.push(s('path', { class: 'svg-line strong', stroke: colorOf(v.sim.byId[f].slot), d: stepPath(d.times, board.totals(v, 'run', f), X, Y) }));
      text(readMain, `${ok(v.total.run) ? v.total.run : '—'} / ${ok(v.total.que) ? v.total.que : '—'}`);
      text(readSub, f ? `${f} ${ok(v.share.run) ? v.share.run : '—'} / ${ok(v.share.que) ? v.share.que : '—'}` : '处理中 / 排队');
    } else {
      const latMode = d.live ? '实心点 逐请求 · ◆ P50 · ─ P95' : '实线 P50 · 虚线 P95';
      const scopeHint = key === 'ttft' ? `${latMode} · ${v.stepLabel}`
        : key === 'itl' ? `${d.live ? 'vLLM 按解码步' : '实线 P50 · 虚线 P95'} · ${v.stepLabel}`
        : key === 'kv' ? `llama.cpp 含提示缓存 · ${v.stepLabel}`
        : key === 'vram' ? `含其他进程 · 权重/KV 估算 · ${v.stepLabel}`
        : key === 'gen' ? `全机 · ${v.stepLabel}`
        : m.scope === 'host' ? `监控显卡汇总 · ${v.stepLabel}` : `${m.unit} · ${v.stepLabel}`;
      text(scopeEl, scopeHint);

      const ax = board.axis(v, key, 3);
      const Y = ax.log ? logScale(ax.lo, ax.hi, H - 8, 8) : linear(ax.lo, ax.hi, H - 8, 8);
      plotGeo.set(plot, { kind: 'metric', key, m, X, Y, H, W });
      const tks = ax.log && (H - 16) / (ax.ticks.length - 1) < 18 ? ax.ticks.filter(tk => Number.isInteger(Math.log10(tk))) : ax.ticks;
      let prevTickY = -99;
      for (const tk of [...tks].reverse()) {
        const y = Math.round(Y(tk)) + .5;
        out.push(s('path', { class: 'svg-grid', d: `M0 ${y}H${W}` }));
        if (tk !== ax.lo) {
          const ly = y < 14 ? y + 11 : y - 3;
          if (Math.abs(ly - prevTickY) >= 14) { ticksOut.push(s('text', { class: 'svg-tick', x: 4, y: p1(ly) }, board.tick(key, tk))); prevTickY = ly; }
        }
      }
      if (ax.cap) out.push(s('path', { class: 'svg-cap', d: `M0 ${p1(Y(ax.cap))}H${W}` }));

      if (m.scope === 'host') {
        out.push(s('path', { class: 'svg-line', stroke: 'var(--ink)', d: line(d.times, d.host[key], X, Y) }));
      } else if (m.points) {
        reqItems = collectLatencyItems(out, v, key, visibleRows, X, Y, f, false);
      } else if (m.sum) {
        out.push(s('path', { class: 'svg-line', stroke: 'var(--ink)', d: line(d.times, board.totals(v, key), X, Y) }));
        if (f && !v.state.hidden.has(f)) out.push(s('path', { class: 'svg-line strong', stroke: colorOf(v.sim.byId[f].slot), d: line(d.times, board.totals(v, key, f), X, Y) }));
      } else {
        for (const r of visibleRows) {
          const isF = f === r.id;
          out.push(s('path', { class: 'svg-line' + (isF ? ' strong' : f ? ' dim' : ''), stroke: isF || visibleRows.length <= 4 ? colorOf(r.slot) : 'var(--ink-data)', d: line(d.times, d.inst[r.id][key], X, Y) }));
        }
      }

      const liveView = { ...v, at: null, index: v.recent.n - 1 };
      const liveRd = board.reading(liveView, key);
      text(readMain, liveRd.text);
      text(readSub, f && m.scope === 'inst'
        ? `${f} ${board.reading(liveView, key, f).text}`
        : liveRd.prefix ? `${liveRd.prefix}口径` : (v.allHidden && m.scope === 'inst' ? '曲线已隐藏 · 总量不变' : ''));
    }

    dataLayer.replaceChildren(...out, ...ticksOut);
    syncRequestLayer(reqLayer, reqItems, plot);
  }

  function stepPath(ts, vs, X, Y) {
    let d = '', prevY = null;
    for (let i = 0; i < ts.length; i++) {
      if (!ok(vs[i])) { prevY = null; continue; }
      const x = p1(X(ts[i])), y = p1(Y(vs[i]));
      d += prevY == null ? `M${x} ${y}` : `H${x}V${y}`;
      prevY = y;
    }
    return d;
  }

  /* 收集逐请求点与分钟 P50/P95 须线条目，供 keyed 原地更新保焦点 */
  function collectLatencyItems(outLines, v, key, rows, X, Y, focusId, monoInk = false) {
    const d = v.data, every = d.live ? 60e3 : d.step, wide = X(d.t0 + every) - X(d.t0), maxX = X(d.t1);
    const items = [];
    for (const r of rows) {
      const q = d.inst[r.id][key];
      const dim = Boolean(focusId) && focusId !== r.id;
      const c = monoInk && focusId !== r.id ? 'var(--ink-data)' : colorOf(r.slot);
      if (q.points) {
        const rad = rows.length > 6 ? 1.8 : 2.3;
        for (const p of q.points) {
          const px = X(p.t);
          if (px < 2 || px > maxX) continue;
          items.push({
            kind: 'req', id: `${r.id}:${key}:r:${p.req.seq ?? p.t}`,
            t: p.t, x: p1(px), y: p1(Y(p.v)), r: rad, c, dim, monoInk, req: p.req,
          });
        }
        continue;
      }
      if (wide > 5 && q.p50?.length) {
        q.p50.forEach((p, idx) => {
          const mid = p.t - every / 2, x = p1(X(mid));
          if (x < 4) return;
          items.push({
            kind: 'min', id: `${r.id}:${key}:m:${p.t}`,
            t: mid, x, y50: p1(Y(p.v)), y95: p1(Y(q.p95[idx].v)), c, dim, monoInk,
            arg: { id: r.id, key, t: p.t, p50: p.v, p95: q.p95[idx].v },
          });
        });
      } else if (q.p50?.length) {
        const ts = [], v50 = [], v95 = [];
        q.p50.forEach((p, idx) => {
          if (idx && p.t - q.p50[idx - 1].t > every * 1.5) { ts.push(p.t - 1); v50.push(NaN); v95.push(NaN); }
          ts.push(p.t); v50.push(p.v); v95.push(q.p95[idx].v);
        });
        outLines.push(s('path', { class: 'svg-line dashed' + (dim ? ' dim' : ''), stroke: c, d: line(ts, v95, X, Y) }));
        outLines.push(s('path', { class: 'svg-line' + (dim ? ' dim' : ''), stroke: c, d: line(ts, v50, X, Y) }));
      }
    }
    return items;
  }

  /* 请求点与分钟须线原地 keyed 更新；若当前聚焦点滚出窗口，优雅移交焦点至最近点或图容器 */
  function syncRequestLayer(layer, items, plotEl) {
    const active = document.activeElement;
    const focusedTime = layer.contains(active) ? Number(active.dataset.time) : null;
    keyed(layer, items, it => it.id, it => {
      if (it.kind === 'req') {
        return tip.attach(s('circle', { class: 'svg-pt' + (it.monoInk ? ' pt-fill' : ''), tabindex: -1 }), { kind: 'req', arg: it.req });
      }
      return tip.attach(s('g', { class: 'svg-pt', tabindex: -1 },
        s('path', { class: it.monoInk ? 'pt-stroke' : '', 'stroke-width': 1, 'vector-effect': 'non-scaling-stroke' }),
        s('path', { class: it.monoInk ? 'pt-stroke' : '', 'stroke-width': 1.5, 'vector-effect': 'non-scaling-stroke' }),
        s('path', { class: it.monoInk ? 'pt-fill' : '' }),
        s('rect', { class: 'svg-hit' })), { kind: 'minute', arg: it.arg });
    }, (el, it) => {
      el.classList.toggle('dim', it.dim);
      set(el, { 'data-time': it.t });
      if (it.kind === 'req') {
        set(el, { cx: it.x, cy: it.y, r: it.r, fill: it.c });
      } else {
        const [stem, cap, dia, hit] = el.children;
        set(stem, { d: `M${it.x} ${it.y50}V${it.y95}`, stroke: it.c });
        set(cap, { d: `M${p1(it.x - 3.5)} ${it.y95}H${p1(it.x + 3.5)}`, stroke: it.c });
        set(dia, { d: `M${it.x} ${p1(it.y50 - 2.6)}L${p1(it.x + 2.6)} ${it.y50}L${it.x} ${p1(it.y50 + 2.6)}L${p1(it.x - 2.6)} ${it.y50}Z`, fill: it.c });
        set(hit, { x: p1(it.x - 7), y: p1(it.y95 - 5), width: 14, height: Math.max(12, it.y50 - it.y95 + 10) });
      }
    });
    if (focusedTime != null && !active.isConnected) {
      const remain = [...layer.children];
      if (remain.length) {
        remain.sort((a, b) => Math.abs(Number(a.dataset.time) - focusedTime) - Math.abs(Number(b.dataset.time) - focusedTime));
        remain[0].focus({ preventScroll: true });
      } else plotEl.focus({ preventScroll: true });
    }
  }

  /* ---------- 图例 ---------- */
  function drawLegend(v) {
    const items = [...(v.state.hidden.size > 0 ? [{ _all: true }] : []), ...v.rows];
    keyed(ui.legendItems, items, it => it._all ? '_all' : it.id, it => {
      if (it._all) {
        return h('span', { class: 'all-hidden-bar' }, h('span', { class: 'all-hidden-msg' }),
          h('button', { type: 'button', onclick: () => board.showAllHidden() }, '全部显示'));
      }
      return h('span', { class: 'leg-chip', style: { '--c': colorOf(it.slot) } },
        h('i', { class: 'leg-swatch' }),
        h('button', { type: 'button', class: 'leg-name', onclick: () => board.focus(it.id) }),
        h('button', { type: 'button', class: 'leg-eye', onclick: () => board.toggleHidden(it.id) }));
    }, (el, it) => {
      if (it._all) { text(el.firstChild, v.allHidden ? '所有曲线已隐藏（顶部总量保持不变）' : `已隐藏 ${v.state.hidden.size} 条`); return; }
      el.classList.toggle('dim', it.dimmed);
      el.classList.toggle('off', it.hidden);
      text(el.children[1], v.rows.length > 6 ? `${pad2(it.slot)} ${it.id}` : it.id);
      const eye = el.children[2];
      text(eye, it.hidden ? '显示' : '隐藏');
      eye.setAttribute('aria-label', it.hidden ? `显示 ${it.id} 曲线` : `隐藏 ${it.id} 曲线`);
    });
  }

  /* ---------- 逐实例同步历史轨道（零 hover 重绘，纯 CSS 行悬停上色） ---------- */
  function drawTracks(v) {
    if (v.state.table) return;
    text(ui.trackCount, `(${v.rows.length})`);
    ui.trackBtns.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.k === local.track)));
    const m = M[local.track];
    const sharedAx = board.axis(v, local.track, 3, true);
    const hiTxt = board.tick(local.track, sharedAx.hi);
    text(ui.scaleToggle, local.perRowScale ? '各自范围（不可直比高度）' : `统一尺度 · 0–${hiTxt}${['gen', 'speed', 'pre'].includes(local.track) ? ' tok/s' : ''}`);
    ui.scaleToggle.setAttribute('aria-pressed', String(local.perRowScale));

    const liveView = { ...v, at: null, index: v.recent.n - 1 };

    keyed(ui.tracksBox, v.rows, r => r.id, r => {
      const id = r.id;
      const nameBtn = tip.attach(h('button', { type: 'button', class: 't-name', onclick: () => { if (!wasDragged()) board.focus(id); } }, id), { kind: 'inst', arg: id });
      const plot = h('div', { class: 't-plot' }, makeLayeredSvg(`${id} 历史轨道`), h('span', { class: 't-stopped-label', hidden: true }));
      bindPlotTrack(plot);
      return h('div', { class: 'track-row', role: 'row', style: { '--c': colorOf(r.slot) } },
        h('div', { class: 't-who', role: 'cell' },
          h('i', { class: 't-bar' }),
          h('div', { class: 't-id-box' },
            h('div', { class: 't-id-top' }, h('i', { class: 't-status-dot' }), h('span', { class: 't-slot' }, pad2(r.slot)), nameBtn),
            h('div', { class: 't-meta' }, h('span', { class: 'fw' }, r.framework), h('span', { class: 'st' })))),
        plot,
        h('div', { class: 't-right', role: 'cell' },
          h('div', { class: 't-nums' }, h('span', { class: 't-live' }), h('span', { class: 't-at-val' }), h('span', { class: 't-sub-val' })),
          h('div', { class: 't-ops' })),
      );
    }, (row, r) => {
      const bad = r.status === 'failed';
      const off = r.status === 'stopped' || bad;
      row.classList.toggle('focused', r.focused);
      row.classList.toggle('off', r.status !== 'running');
      row.classList.toggle('bad', bad);
      row.classList.toggle('fine', r.fine);
      row.setAttribute('aria-selected', String(r.focused));

      const fwEl = row.querySelector('.t-meta .fw');
      text(fwEl, v.rows.length > 6 && r.framework === 'KTransformers' ? 'KT' : r.framework);
      const stEl = row.querySelector('.t-meta .st');
      if (bad) { text(stEl, '· 故障'); stEl.className = 'st bad'; }
      else if (r.confirmNotice) { text(stEl, `· ${r.confirmNotice}`); stEl.className = 'st warn'; }
      else if (r.alert?.kind === 'queue') { text(stEl, ok(r.now.que) && r.now.que > 0 ? `· 排队 ${r.now.que}` : '· 排队观察中'); stEl.className = 'st warn'; }
      else if (r.slow) { text(stEl, `· 延迟 ${r.slow.toFixed(1)}×`); stEl.className = 'st warn'; }
      else if (r.status === 'stopped') { text(stEl, v.rows.length > 6 ? '' : `· 已停止 ${r.sinceText}`); stEl.className = 'st'; }
      else { text(stEl, `· ${r.activity || r.label}`); stEl.className = 'st'; }

      const liveRd = board.reading(liveView, local.track, r.id);
      text(row.querySelector('.t-live'), off ? (bad ? '故障' : '已停止') : liveRd.text);
      text(row.querySelector('.t-sub-val'), off ? '' : `首 token ${fmt.sec(r.now.ttft)} · ${fmt.gb(r.now.vram)}`);

      const opsSig = [r.status, r.pending, r.confirm, Boolean(r.rollbackTarget), r.alert?.hint || '', v.stale, local.expandedLogs.has(r.id)].join('|');
      if (row.dataset.opsSig !== opsSig) {
        row.dataset.opsSig = opsSig;
        const opsBox = row.querySelector('.t-ops');
        row.querySelectorAll('.track-detail').forEach(n => n.remove());
        const mkBtn = (what, label) => {
          const isIcon = what === 'restart' || what === 'stop';
          return h('button', {
            type: 'button', class: isIcon ? 'op-ico' : 'op-txt', 'data-op': what,
            'aria-label': label, title: label, disabled: v.stale,
            onclick: () => { local.lastOp = { id: r.id, what }; board.ask(r.id, what); },
          }, isIcon ? icon(what) : label);
        };
        if (r.confirm) {
          opsBox.replaceChildren();
          const confirmLabel = r.confirm === 'rollback' ? `确认回退 #${r.rollbackTarget?.num || ''}` : `确认${r.ask}`;
          const yes = h('button', { type: 'button', class: 'op-txt danger', disabled: v.stale, onclick: () => board.confirm() }, confirmLabel);
          const cancel = h('button', {
            type: 'button', class: 'op-txt',
            onclick: () => {
              const op = local.lastOp?.id === r.id ? local.lastOp.what : null;
              board.cancel();
              queueMicrotask(() => {
                const target = (op && row.querySelector(`button[data-op="${op}"]`)) || row.querySelector('.t-name');
                target?.focus({ preventScroll: true });
              });
            },
          }, '取消');
          const bar = h('div', { class: 'track-detail confirm-bar' },
            h('span', { class: 'msg' }, r.note),
            h('span', { class: 'confirm-btns' }, yes, cancel));
          row.append(bar);
          const ck = `${r.id}:${r.confirm}`;
          if (local.confirmKey !== ck) { local.confirmKey = ck; cancel.focus({ preventScroll: true }); }
        } else {
          if (local.confirmKey.startsWith(r.id + ':')) local.confirmKey = '';
          if (bad) {
            opsBox.replaceChildren(mkBtn('start', '启动'));
            const showLog = local.expandedLogs.has(r.id);
            const bar = h('div', { class: 'track-detail bad' },
              h('span', { class: 'msg' }, r.reason || '启动失败'),
              r.alert?.hint ? h('span', { class: 'hint' }, r.alert.hint) : null,
              r.logs.length ? h('button', {
                type: 'button', class: 'op-txt', 'aria-expanded': String(showLog),
                onclick: () => {
                  if (local.expandedLogs.has(r.id)) local.expandedLogs.delete(r.id); else local.expandedLogs.add(r.id);
                  delete row.dataset.opsSig;
                  drawTracks(board.view());
                },
              }, showLog ? '收起日志' : '看日志') : null,
              r.rollbackTarget ? h('button', { type: 'button', class: 'op-txt', 'data-op': 'rollback', disabled: v.stale, onclick: () => { local.lastOp = { id: r.id, what: 'rollback' }; board.ask(r.id, 'rollback'); } }, `回退到 #${r.rollbackTarget.num}`) : null,
              showLog && r.logs.length ? h('pre', null, r.logs.join('\n')) : null);
            row.append(bar);
          } else {
            opsBox.replaceChildren(...r.can.map(w => mkBtn(w, { restart: '重启', stop: '停止', start: '启动' }[w])));
          }
        }
      } else if (r.confirm) {
        const msgEl = row.querySelector('.track-detail.confirm-bar .msg');
        if (msgEl) {
          const prev = msgEl.textContent;
          text(msgEl, r.note);
          if (prev && prev !== r.note && r.confirmChanged) {
            msgEl.classList.remove('bump'); void msgEl.offsetWidth; msgEl.classList.add('bump');
          }
        }
      }

      drawTrackSvg(row, r, v, m, sharedAx);
    });
  }

  function drawTrackSvg(row, r, v, m, sharedAx) {
    const plot = row.querySelector('.t-plot');
    const svg = plot.firstChild;
    const dataLayer = svg.children[0];
    const reqLayer = svg.children[1];
    const stopLbl = plot.children[1];
    const W = plot.clientWidth || 640;
    const H = plot.clientHeight || 40;
    const d = v.data;
    const X = linear(d.t0, d.t1, 0, W);

    if (r.hidden) {
      stopLbl.hidden = false;
      text(stopLbl, '曲线已隐藏');
      plotGeo.delete(plot);
      dataLayer.replaceChildren(s('path', { class: 'svg-base', d: `M0 ${H - 6}H${W}`, 'stroke-dasharray': '2 4' }));
      syncRequestLayer(reqLayer, [], plot);
      return;
    }

    const q = d.inst[r.id][m.key];
    const hasAny = m.points ? Boolean((q.points?.length || q.p50?.length)) : q.some(ok);
    if (!hasAny) {
      stopLbl.hidden = false;
      text(stopLbl, r.status === 'stopped' ? '已停止 · 该时间段无采样' : '暂无采样');
      plotGeo.delete(plot);
      dataLayer.replaceChildren(s('path', { class: 'svg-base', d: `M0 ${H - 6}H${W}`, 'stroke-dasharray': '2 4' }));
      syncRequestLayer(reqLayer, [], plot);
      return;
    }
    stopLbl.hidden = true;

    let ax = sharedAx;
    if (local.perRowScale && !m.max) {
      if (m.points) {
        const vs = (q.points || [...q.p50, ...q.p95]).map(p => p.v).filter(ok);
        if (m.log) { const t = vs.length ? Kit.logTicks(Math.min(...vs), Math.max(...vs)) : [.1, 1, 10]; ax = { lo: t[0], hi: t[t.length - 1], log: true }; }
        else { const t = Kit.ticks(vs.length ? Math.max(...vs) * 1.08 : 10, 2); ax = { lo: 0, hi: t[t.length - 1], log: false }; }
      } else {
        const hi = Math.max(Kit.maxOf(q), 1);
        const t = Kit.ticks(hi, 2);
        ax = { lo: 0, hi: t[t.length - 1], log: false };
      }
    }

    const Y = ax.log ? logScale(ax.lo, ax.hi, H - 5, 5) : linear(ax.lo, ax.hi, H - 5, 5);
    plotGeo.set(plot, { kind: 'track', r, m, q, X, Y, H, W });
    const out = [s('path', { class: 'svg-base', d: `M0 ${H - 5}.5H${W}` })];
    const stroke = r.focused ? colorOf(r.slot) : 'var(--ink-data)';
    let reqItems = [];

    if (m.points) {
      reqItems = collectLatencyItems(out, v, m.key, [r], X, Y, v.state.focus, true);
    } else {
      const pathD = m.key === 'run' || m.key === 'que' ? stepPath(d.times, q, X, Y) : line(d.times, q, X, Y);
      out.push(s('path', { class: 'svg-line' + (r.focused ? ' strong' : ''), stroke, d: pathD }));
    }

    for (const mk of v.marks) {
      if (mk.id !== r.id) continue;
      const mx = p1(X(mk.t));
      if (mk.kind === 'failed') {
        out.push(tip.attach(s('g', { transform: `translate(${mx},${p1(H / 2)})` },
          s('path', { d: 'M-4 -4L4 4M4 -4L-4 4', stroke: 'var(--bad)', 'stroke-width': 1.8 }),
          s('circle', { class: 'svg-hit', r: 10 })), { kind: 'mark', arg: mk }));
      } else {
        out.push(tip.attach(s('g', { transform: `translate(${mx},${H - 5})` },
          s('path', { d: 'M0 -5L4 0L0 5L-4 0Z', fill: 'var(--paper)', stroke: 'var(--ink)', 'stroke-width': 1.2 }),
          s('circle', { class: 'svg-hit', r: 10 })), { kind: 'mark', arg: mk }));
      }
    }

    dataLayer.replaceChildren(...out);
    syncRequestLayer(reqLayer, reqItems, plot);
  }

  /* ---------- 轻量悬停/定格覆盖层更新（零 DOM 重建，仅更新 hover-layer、贯穿线与读数） ---------- */
  function updateHoverOverlay(v, force = false) {
    if (v.state.table || !ui.crosshair || !ui.axis) return;
    const sig = `${v.at == null ? '' : v.index}|${v.pinned}|${v.atText}|${v.state.focus || ''}`;
    if (!force && sig === lastHoverSig) return;
    lastHoverSig = sig;

    const on = v.at != null;
    ui.crosshair.classList.toggle('on', on);
    ui.crosshair.classList.toggle('pinned', v.pinned);
    if (on) {
      const stageRect = ui.stage.getBoundingClientRect();
      const axisRect = ui.axis.getBoundingClientRect();
      if (axisRect.width) {
        const d = v.data;
        const relX = clamp((d.times[v.index] - d.t0) / Math.max(1, d.t1 - d.t0), 0, 1) * axisRect.width;
        ui.crosshair.style.left = p1(axisRect.left - stageRect.left + relX) + 'px';
        text(ui.crossTag, (v.pinned ? '定格于 ' : '') + v.atText);
      }
    }

    /* 总览行悬停交点与读数 */
    for (const row of ui.overviews.children) {
      const plot = row.querySelector('.ov-plot');
      const hoverLayer = plot?.firstChild?.children[2];
      const readAt = row.querySelector('.ov-read-at');
      const g = plot && plotGeo.get(plot);
      if (!hoverLayer || !g) continue;
      if (!on) {
        if (hoverLayer.childElementCount) hoverLayer.replaceChildren();
        if (readAt) text(readAt, '');
        continue;
      }
      const cx = p1(g.X(v.data.times[v.index]));
      const nodes = [];
      if (isMobile.matches) nodes.push(s('path', { d: `M${cx} 0V${g.H}`, stroke: 'var(--accent)', 'stroke-width': 1 }));
      if (g.kind === 'load') {
        const rAt = board.valueAt(v, 'run'), qAt = board.valueAt(v, 'que');
        text(readAt, `@${v.atText}  ${ok(rAt) ? Math.round(rAt) : '—'} / ${ok(qAt) ? Math.round(qAt) : '—'}`);
        if (ok(rAt)) nodes.push(s('circle', { cx, cy: p1(g.Y(rAt)), r: 3, fill: 'var(--paper)', stroke: 'var(--accent)', 'stroke-width': 1.5 }));
        if (ok(qAt)) nodes.push(s('circle', { cx, cy: p1(g.Y(qAt)), r: 2.6, fill: 'var(--paper)', stroke: 'var(--warn)', 'stroke-width': 1.5 }));
      } else {
        text(readAt, `@${v.atText}  ${board.reading(v, g.key).text}`);
        const val = board.valueAt(v, g.key);
        if (ok(val) && !g.m.points) nodes.push(s('circle', { cx, cy: p1(g.Y(val)), r: 3, fill: 'var(--paper)', stroke: 'var(--accent)', 'stroke-width': 1.5 }));
      }
      hoverLayer.replaceChildren(...nodes);
    }

    /* 轨道行悬停交点与读数 */
    for (const row of ui.tracksBox.children) {
      const plot = row.querySelector('.t-plot');
      const hoverLayer = plot?.firstChild?.children[2];
      const atEl = row.querySelector('.t-at-val');
      const g = plot && plotGeo.get(plot);
      if (!hoverLayer) continue;
      if (!on || !g || g.r.hidden) {
        if (hoverLayer.childElementCount) hoverLayer.replaceChildren();
        if (atEl) text(atEl, '');
        continue;
      }
      const cx = p1(g.X(v.data.times[v.index]));
      const nodes = [];
      if (isMobile.matches) nodes.push(s('path', { d: `M${cx} 0V${g.H}`, stroke: 'var(--accent)', 'stroke-width': 1 }));
      if (!g.m.points) {
        const val = g.q[v.index];
        if (ok(val)) {
          const stroke = g.r.focused ? colorOf(g.r.slot) : 'var(--accent)';
          nodes.push(s('circle', { cx, cy: p1(g.Y(val)), r: g.r.focused ? 3.5 : 2.8, fill: g.r.focused ? stroke : 'var(--paper)', stroke, 'stroke-width': 1.5 }));
        }
      }
      hoverLayer.replaceChildren(...nodes);
      text(atEl, `@${v.atText} ${board.reading(v, local.track, g.r.id).text}`);
    }
  }

  function scheduleHover(v) {
    if (hoverRaf) return;
    hoverRaf = requestAnimationFrame(() => {
      hoverRaf = 0;
      updateHoverOverlay(board.view(), false);
    });
  }

  /* ---------- 共用时间轴 ---------- */
  function drawAxis(v) {
    if (v.state.table || !ui.axis) return;
    const W = ui.axis.clientWidth || 640;
    const d = v.data;
    const X = linear(d.t0, d.t1, 0, W);
    const long = d.t1 - d.t0 > 26 * 3600e3;
    const tks = timeTicks(d.t0, d.t1, W < 420 ? 4 : W < 760 ? 6 : 8).filter(t => X(t) > 28 && X(t) < W - 28);
    ui.axis.replaceChildren(...tks.map(t => h('span', { style: { left: p1(X(t)) + 'px' } }, long ? fmt.day(t) : fmt.clock(t))));
  }

  /* ---------- 表格视图（原地复用容器与历史行保滚动锚点，且请求负载完整展开处理中与排队） ---------- */
  function drawTables(v) {
    if (!v.state.table) return;
    const expanded = local.mains.flatMap(k => k === 'load' ? ['run', 'que'] : [k]);
    const keys = [...new Set([...expanded, local.track])];
    keyed(ui.tablesWrap, keys, k => k, k => {
      const m = M[k];
      return h('div', { class: 'table-scroll', tabindex: 0 },
        h('table', null,
          h('caption', null, `${m.label}（${m.unit}）`),
          h('thead', null, h('tr')),
          h('tbody')));
    }, (wrap, k) => {
      const t = board.tableOf(v, k);
      const theadRow = wrap.querySelector('thead tr');
      const tbody = wrap.querySelector('tbody');
      let anchorKey = null, anchorOffset = 0;
      if (wrap.scrollTop > 0) {
        const wr = wrap.getBoundingClientRect();
        for (const tr of tbody.children) {
          if (tr.dataset.key === 'latest') continue;
          const r = tr.getBoundingClientRect();
          if (r.bottom > wr.top + 30) { anchorKey = tr.dataset.key; anchorOffset = r.top - wr.top; break; }
        }
      }
      if (theadRow.dataset.head !== t.head.join('|')) {
        theadRow.dataset.head = t.head.join('|');
        theadRow.replaceChildren(...t.head.map(c => h('th', { scope: 'col' }, c)));
      }
      const items = t.rows.map((cells, i) => ({ key: t.rowKeys[i], cells }));
      keyed(tbody, items, it => it.key, it => h('tr', null, it.cells.map(c => h('td', null, c))), (tr, it) => {
        while (tr.children.length < it.cells.length) tr.append(h('td'));
        while (tr.children.length > it.cells.length) tr.lastElementChild.remove();
        it.cells.forEach((c, ci) => text(tr.children[ci], c));
      });
      if (anchorKey) {
        const hit = tbody.querySelector(`tr[data-key="${anchorKey}"]`);
        if (hit) wrap.scrollTop += hit.getBoundingClientRect().top - wrap.getBoundingClientRect().top - anchorOffset;
      }
    });
  }

  /* ---------- 渲染接线（彻底拆开悬停层与数据层） ---------- */
  function render(v, why) {
    if (why.has('init')) {
      tip.hide();
      local.expandedLogs.clear();
      build(v);
    }
    const hoverOnly = why.size === 1 && why.has('hover');
    if (hoverOnly) {
      if (v.rows.length && !v.state.table) scheduleHover(v);
      return;
    }
    const pinOnly = why.size === 1 && why.has('pin');
    if (pinOnly) {
      if (v.rows.length) {
        drawToolbar(v);
        if (!v.state.table) updateHoverOverlay(v, true);
      }
      return;
    }
    drawSummary(v);
    drawResources(v);
    if (!v.rows.length) return;
    const held = why.size === 1 && why.has('tick') && Boolean(tip.anchor?.ownerSVGElement);
    drawToolbar(v);
    if (!v.state.table) {
      if (!held) {
        drawOverviews(v);
        drawLegend(v);
        drawTracks(v);
        drawAxis(v);
      }
      updateHoverOverlay(v, true);
    } else {
      drawOverviews(v);
      drawTables(v);
    }
    tip.refresh();
  }

  board.on(render);
  document.fonts.ready.then(() => { const v = board.view(); updateIndicators(v); updateHoverOverlay(v, true); });
  board.start();
  Board.demo(board, 'lines');
})();

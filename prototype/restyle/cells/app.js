(() => {
  'use strict';
  const { h, s, keyed, text, set, ok, clamp, linear, logScale, tween } = Kit;
  const board = Board.create(), { fmt, valueAt } = board;
  const root = document.documentElement, main = document.querySelector('main');
  const system = matchMedia('(prefers-color-scheme: dark)');
  const $ = (sel, parent = main) => parent.querySelector(sel);
  const all = (sel, parent = main) => [...parent.querySelectorAll(sel)];
  const box = (cls, ...kids) => h('div', { class: cls }, kids);
  const span = (cls, ...kids) => h('span', { class: cls }, kids);
  const btn = (cls, label, onclick) => h('button', { class: cls, onclick }, label);
  const number = slot => String(slot).padStart(2, '0');
  const ink = slot => `var(--c${slot})`;
  const tint = slot => ({ '--ink': ink(slot) });
  const swatch = slot => h('i', { class: 'swatch', style: tint(slot) });
  const symbols = {
    theme: 'M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18M12 3v18a9 9 0 0 0 0-18',
    down: 'M6 9l6 6 6-6', close: 'M5 5l14 14M5 19L19 5',
    warn: 'M12 3L2 21h20ZM12 9v5m0 2v2', bad: 'M3 3h18v18H3ZM8 8l8 8m0-8-8 8',
    pause: 'M7 4h2v16H7zM15 4h2v16h-2z', table: 'M3 4h18v16H3zM3 9h18M3 15h18M10 9v11',
    back: 'M4 4v6h6M4 10a8 8 0 1 1 1 7', stop: 'M5 5h14v14H5z',
  };
  const icon = name => s('svg', { class: `icon ${name}`, viewBox: '0 0 24 24', 'aria-hidden': true }, s('path', { d: symbols[name] }));
  const pressed = (el, on) => set(el, { 'aria-pressed': String(on) });
  const squares = n => Array.from({ length: n }, () => h('i'));
  let p, cols, colors, ticks;
  function measure() {
    const width = innerWidth;
    cols = width < 696 ? 48 : 96;
    const margins = cols === 48 ? 28 : clamp((width - 260) / 12, 24, 96);
    p = width < 480 ? 7 : clamp(Math.floor((width - margins) / cols), 7, 16);
    root.style.setProperty('--p', p + 'px');
    root.style.setProperty('--cols', cols);
  }
  function theme() {
    root.classList.toggle('dark', system.matches);
    const css = getComputedStyle(root);
    colors = Object.fromEntries(['bg', 'fg', 'free', 'bad', ...Array.from({ length: 13 }, (_, i) => 'c' + i)].map(k => [k, css.getPropertyValue('--' + k).trim()]));
  }
  function pen(canvas) {
    const { clientWidth: w, clientHeight: h } = canvas, d = devicePixelRatio;
    if (canvas.width !== Math.round(w * d)) canvas.width = Math.round(w * d);
    if (canvas.height !== Math.round(h * d)) canvas.height = Math.round(h * d);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(d, 0, 0, d, 0, 0);
    ctx.clearRect(0, 0, w, h);
    return { ctx, w, h };
  }
  const panel = Kit.panel({ className: 'detail', draw(body, [kind, arg]) {
    const d = board.detail(kind, arg);
    if (!d) return false;
    body.append(box('panel-title', d.slot && swatch(d.slot), d.slot && span('', number(d.slot)), d.title, h('b', null, d.value, d.unit && ' ' + d.unit)));
    for (const r of d.rows) {
      const line = box('item', span('term', r.slot && swatch(r.slot), r.slot && number(r.slot) + ' ', r.label, r.est && span('estimate', '估算')),
        span('reading', r.value, r.sub && h('small', null, r.sub)));
      if (ok(r.share)) line.append(h('div', { class: 'fraction', style: tint(r.slot ?? d.slot ?? 0) }, squares(24).map((cell, i) => {
        if (i < Math.round(24 * r.share)) cell.className = 'filled';
        return cell;
      })));
      body.append(line);
    }
    if (d.note) body.append(box('note', d.note));
  } });
  const detail = (el, kind, arg) => panel.attach(el, [kind, arg]);
  function header() {
    $('.logo').append(...squares(9));
    const menu = $('.menu'), nav = $('nav');
    menu.append(icon('down'));
    const show = on => menu.setAttribute('aria-expanded', String(on));
    menu.onclick = () => show(menu.getAttribute('aria-expanded') !== 'true');
    $('header').onkeydown = e => { if (e.key === 'Escape' && menu.getAttribute('aria-expanded') === 'true') { show(false); menu.focus(); } };
    $('header').onfocusout = e => { if (!nav.contains(e.relatedTarget) && e.relatedTarget !== menu) show(false); };
    Board.NAV.forEach((name, i) => nav.append(h('a', { href: '#', 'aria-current': i ? null : 'page', onclick: e => { e.preventDefault(); show(false); } }, name)));
    detail($('.connection'), 'host');
    $('.theme').append(icon('theme'));
    $('.theme').onclick = () => board.theme((root.dataset.theme ? root.dataset.theme === 'dark' : system.matches) ? 'light' : 'dark');
    for (const [k, label] of Object.entries({ gen: '总生成吞吐', pre: '提示处理吞吐', run: '处理中', que: '排队' })) {
      $('.totals').append(detail(h('div', { class: `stat ${k}`, tabindex: 0 }, span('caption', k === 'que' && icon('warn'), label, (k === 'gen' || k === 'pre') && span('unit', 'tok/s')),
        h('strong'), span('share')), 'total', k));
    }
    $('.totals').append(detail(h('div', { class: 'memory', tabindex: 0 }, span('ram-label', '内存 ', h('b')), box('ram-cells'), span('swap', icon('warn'), span('usage'))), 'ram'));
  }
  function totals(v) {
    main.classList.toggle('stale', v.stale);
    text($('.connection'), v.stale ? `数据停在 ${fmt.clock(v.now, true)}　正在重连` : '实时');
    for (const b of all('.launch,.takeover')) b.disabled = v.stale;
    $('.totals').classList.toggle('idle', !!v.idle);
    for (const k of ['gen', 'pre', 'run', 'que']) {
      const el = $('.stat.' + k), idle = k === 'gen' && v.idle, cov = v.coverage[k];
      text($('strong', el), idle ? `空闲 ${idle.text}` : cov?.missing ? '暂无数据' : fmt.of(k, v.total[k]));
      text($('.share', el), idle ? `停下前 ${fmt.tok(idle.last)} tok/s`
        : v.share ? `其中 ${k === 'gen' ? v.share.id + ' ' : ''}${ok(v.share[k]) ? fmt.of(k, v.share[k]) : '—'}`
        : cov?.partial ? `${cov.valid}/${cov.running} 个生产实例有数据` : '');
    }
    const queueAlert = v.alerts.some(a => a.kind === 'queue');
    $('.que .warn').style.display = queueAlert ? '' : 'none';
    const { total, used, others, list } = v.ram, unit = [1, 2, 4, 8].find(g => total / g <= 72);
    text($('.ram-label b'), `${used.toFixed(1)} / ${total} GB`);
    $('.swap').hidden = !(v.host.swapUsed > 0.25);
    text($('.usage'), `swap ${fmt.gb(v.host.swapUsed)}`);
    const ram = $('.ram-cells');
    if (!ram.children.length) ram.append(...squares(Math.ceil(total / unit)));
    let n = 0, gb = 0;
    for (const seg of [{ gb: others, slot: 0 }, ...list, { gb: total - used }]) {
      gb += seg.gb;
      while (n < Math.round(gb / unit)) {
        const cell = ram.children[n++];
        cell.style.background = seg.slot == null ? 'var(--free)' : ink(seg.slot);
        cell.classList.toggle('dim', !!(v.share && seg.id && v.share.id !== seg.id));
      }
    }
  }

  function ruler(card, multi) {
    const title = detail(h('div', { class: 'ruler-title', tabindex: 0 }, h('b', null, '显存', multi && ` ${card.index + 1}`), card.name,
      box('key', span('solid', '模型权重'), span('outline', 'KV 缓存'), span('estimate', '估算'), span('other', '其他占用'), span('free', '空闲')), h('strong')), 'vram', card.index);
    return box('ruler', title, box('tracks'));
  }
  function track(card, start) {
    const scale = box('scale');
    for (let i = 0; i <= cols; i += 8) {
      const gb = (start + i) * card.total / 96;
      scale.append(h('span', { style: { left: i * p + 'px' } }, gb + (i === cols ? ' GB' : '')));
    }
    const canvas = h('canvas', { role: 'img' });
    detail(canvas, 'vram', card.index);
    return box('track', canvas, box('segments'), scale);
  }
  function drawRuler(el, card, v, reset, userAction = false) {
    const oomOn = card.oomAlerts?.length > 0;
    const reclaimSet = new Set(card.reclaimIds || []);
    const remEl = $('strong', el);
    text(remEl, oomOn ? `显存不足 · 剩 ${fmt.gb(card.free)}` : `剩 ${fmt.gb(card.free)}`);
    remEl.classList.toggle('oom', oomOn);
    const tracks = $('.tracks', el), size = 384 / card.total;
    if (reset) tracks.replaceChildren(...Array.from({ length: 96 / cols }, (_, i) => track(card, i * cols)));
    let gb = 0;
    const parts = [{ gb: card.others, slot: 0 }, ...card.list].map(seg => {
      const start = Math.round(gb * size), end = Math.round((gb += seg.gb) * size);
      const hollow = seg.slot ? Math.round(seg.parts[1][2] * size * (1 - seg.kvUsed)) : 0;
      return { ...seg, start, count: end - start, hollow,
        alpha: v.share && seg.slot && v.share.id !== seg.id ? .25 : 1 };
    });
    const old = el.parts;
    const changed = !old || old.length !== parts.length || parts.some((a, i) => ['slot', 'start', 'count', 'hollow', 'alpha', 'gb'].some(k => a[k] !== old[i][k]));
    if (!changed && !reset && el.palette === colors && el.oomOn === oomOn) return;
    el.palette = colors;
    el.oomOn = oomOn;
    const layers = all('.track', el).map((row, i) => {
      const from = i * cols * 4, to = from + cols * 4;
      const shown = parts.filter(a => a.slot && a.start < to && a.start + a.count > from);
      keyed($('.segments', row), shown, a => a.id, a => detail(btn('segment', [h('b', null, number(a.slot)), span('name', ` ${a.id}  `), span('amount')], () => { if (!Kit.wasDragged()) board.focus(a.id); }), 'seg', a.id), (b, a) => {
        const start = Math.max(a.start, from) - from, end = Math.min(a.start + a.count, to) - from;
        const left = Math.floor(start / 4), width = (Math.ceil(end / 4) - left) * p, shift = parseFloat(b.style.left) - left * p;
        text($('.amount', b), fmt.gb(a.gb));
        b.classList.remove('short', 'tiny');
        Object.assign(b.style, { left: left * p + 'px', width: 'max-content' });
        const over = a === shown.at(-1) ? clamp(b.offsetWidth - width, 0, (cols - left) * p - width) : 0;
        b.style.width = width + over + 'px';
        if (shift && !reset) Kit.animate(b, [{ translate: shift + 'px' }, { translate: '0' }], { duration: 140, easing: 'cubic-bezier(.2,.9,.3,1)', sampling: !userAction });
        for (const [k, px] of Object.entries({ start: (4 - start % 4) * p, end: (4 - (end % 4 || 4)) * p, over, gap: over ? 0 : p })) b.style.setProperty('--' + k, px + 'px');
        b.classList.toggle('dim', a.alpha < 1);
        b.classList.toggle('reclaim', reclaimSet.has(a.id));
        pressed(b, v.share?.id === a.id);
        set(b, { 'aria-label': `${number(a.slot)} ${a.id} ${fmt.gb(a.gb)}` });
        if (b.scrollWidth > width + over) b.classList.add('short');
        if ($('b', b).offsetWidth > width - p) b.classList.add('tiny');
      });
      const canvas = $('canvas', row);
      set(canvas, { 'aria-label': `${card.name} 显存 ${fmt.gb(card.total)}，剩 ${fmt.gb(card.free)}` });
      return { ...pen(canvas), from, to };
    });
    const buildCells = list => {
      const cells = Array(384);
      for (const a of list || []) {
        const solid = a.count - a.hollow;
        for (let j = 0; j < a.count; j++) cells[a.start + j] = { slot: a.slot, color: colors['c' + a.slot], alpha: a.alpha, filled: j < solid };
      }
      return cells;
    };
    const prevCells = old ? buildCells(old) : null;
    const nextCells = buildCells(parts);
    const diffCols = new Set();
    if (prevCells) {
      for (let i = 0; i < 384; i++) {
        const a = prevCells[i], b = nextCells[i];
        if (a?.slot !== b?.slot || a?.filled !== b?.filled || a?.alpha !== b?.alpha) diffCols.add(Math.floor(i / 4));
      }
    }
    const minCol = diffCols.size ? Math.min(...diffCols) : 0;
    const maxCol = diffCols.size ? Math.max(...diffCols) : 0;
    const spanCols = maxCol - minCol;
    const multiGroup = spanCols > 1 && !Kit.still();
    const totalMs = !old || !changed || reset ? 0 : multiGroup ? 168 : 120;
    el.parts = parts;
    el.tween?.cancel();
    el.tween = tween(totalMs, t => {
      const drawCell = (ctx, c, x, y, aMul) => {
        ctx.beginPath(); ctx.globalAlpha = c.alpha * aMul;
        if (c.filled) { ctx.fillStyle = c.color; ctx.roundRect(x + 1, y + 1, p - 2, p - 2, 2); ctx.fill(); }
        else { ctx.lineWidth = 2; ctx.strokeStyle = c.color; ctx.roundRect(x + 2, y + 2, p - 4, p - 4, 1); ctx.stroke(); }
      };
      for (const { ctx, w, h, from, to } of layers) {
        ctx.clearRect(0, 0, w, h);
        for (let i = from; i < to; i++) {
          const x = Math.floor((i - from) / 4) * p, y = i % 4 * p;
          const a = prevCells?.[i], b = nextCells[i];
          let lt = t;
          if (multiGroup && diffCols.has(Math.floor(i / 4))) {
            const grp = Math.min(3, Math.floor((Math.floor(i / 4) - minCol) * 4 / Math.max(1, spanCols + 1)));
            const startFrac = (grp * 16) / 168;
            lt = clamp((t - startFrac) / (120 / 168), 0, 1);
          }
          if (!a && !b) {
            ctx.beginPath(); ctx.globalAlpha = 1; ctx.fillStyle = colors.free;
            ctx.arc(x + p / 2, y + p / 2, 1.5, 0, Math.PI * 2); ctx.fill();
          } else if (a && b && a.slot === b.slot && a.filled === b.filled) {
            drawCell(ctx, { ...b, alpha: a.alpha + (b.alpha - a.alpha) * lt }, x, y, 1);
          } else {
            if (!b || lt < 1) {
              ctx.beginPath(); ctx.globalAlpha = 1; ctx.fillStyle = colors.free;
              ctx.arc(x + p / 2, y + p / 2, 1.5, 0, Math.PI * 2); ctx.fill();
            }
            if (a && lt < 1) drawCell(ctx, a, x, y, 1 - lt);
            if (b && lt > 0) drawCell(ctx, b, x, y, lt);
          }
        }
        /* 单卡显存不足静态末端缺口标记 */
        if (oomOn && to === 384) {
          ctx.globalAlpha = 1; ctx.fillStyle = colors.bad || '#C4122F';
          ctx.fillRect(w - 3, 0, 3, h);
        }
        ctx.globalAlpha = 1;
      }
    }, null, { sampling: !userAction });
  }

  const headings = ['生产实例', '状态', '生成吞吐', '提示处理吞吐', '首 token 延迟', '处理中', '排队', 'KV 缓存占用', '显存', '操作'];
  const actions = { start: '启动', rollback: '回退到上次能用的配置', restart: '重启', stop: '停止' };
  let lastOp = null;
  function record(r) {
    const name = detail(btn('identity', [swatch(r.slot), span('num', number(r.slot)), h('b', null, r.id)], () => { if (!Kit.wasDragged()) board.focus(r.id); }), 'inst', r.id);
    const fields = ['gen', 'pre', 'ttft', 'run', 'que', 'kv', 'vram'].map((k, i) => box('metric ' + k,
      span('mobile', ['生成', '提示处理', '首 token', '处理', '排队', 'KV 缓存', '显存'][i]),
      k === 'kv' || k === 'vram' ? span('meter') : null, span('value')));
    const line = box('line', name, box('state', span('status'), span('duration')), fields, box('actions'));
    line.onclick = e => { if (!Kit.wasDragged() && !e.target.closest('button,.actions')) board.focus(r.id); };
    return h('article', { class: 'record', style: tint(r.slot) }, line, box('notice'));
  }
  /* 拆开操作按钮区与告警提示区签名：确认期间出现排队告警绝不重建确认按钮或抢焦点 */
  function controls(row, r, v) {
    const group = $('.actions', row), notice = $('.notice', row);
    const alert = v.alerts.find(a => a.id === r.id && a.kind !== 'slow');
    const confirming = r.can.includes(r.confirm);
    const actSig = [r.can.filter(w => w !== 'rollback').join(','), confirming ? r.confirm : '', r.rollbackTarget?.num || ''].join('|');
    if (group.dataset.mode !== actSig) {
      const inside = group.contains(document.activeElement) || notice.contains(document.activeElement);
      const wasConfirming = group.dataset.confirming === '1';
      group.dataset.mode = actSig;
      group.dataset.confirming = confirming ? '1' : '0';
      group.classList.toggle('restarting', confirming && r.confirm === 'restart');
      group.replaceChildren();
      if (confirming) {
        const confirmLabel = r.confirm === 'rollback' && r.rollbackTarget ? `确认回退 #${r.rollbackTarget.num}` : '确认' + actions[r.confirm];
        const cancelBtn = btn('cancel', '取消', () => {
          const op = lastOp?.id === r.id ? lastOp.what : null;
          board.cancel();
          queueMicrotask(() => {
            const target = (op && row.querySelector(`button[data-op="${op}"]`)) || $('.identity', row);
            target?.focus({ preventScroll: true });
          });
        });
        group.append(span('interrupt'), btn('primary confirm', confirmLabel, board.confirm), cancelBtn);
        if (inside || !wasConfirming) cancelBtn.focus({ preventScroll: true });
      } else {
        for (const what of r.can) {
          if (what === 'rollback') continue;
          const img = what === 'restart' ? icon('back') : what === 'stop' ? icon('stop') : null;
          const button = set(btn(what, [img, actions[what]], () => { lastOp = { id: r.id, what }; board.ask(r.id, what); }), { 'data-op': what });
          group.append(button);
        }
      }
    }
    const noticeSig = [confirming ? 'c' : 'n', alert?.kind || '', r.reason || '', alert?.hint || '', r.can.includes('rollback') && r.rollbackTarget ? r.rollbackTarget.num : '', !confirming && r.confirmNotice || ''].join('|');
    if (notice.dataset.mode !== noticeSig) {
      notice.dataset.mode = noticeSig;
      notice.replaceChildren();
      if (!confirming && r.can.includes('rollback') && r.rollbackTarget) {
        notice.append(set(btn('rollback', `回退到 #${r.rollbackTarget.num}`, () => { lastOp = { id: r.id, what: 'rollback' }; board.ask(r.id, 'rollback'); }), { 'data-op': 'rollback' }));
      }
      if (alert) {
        notice.prepend(icon(alert.level), span('reason', r.reason), alert.hint && span('hint', alert.hint) || '');
        if (r.logs.length) {
          const logs = h('pre', { hidden: true }, r.logs.join('\n'));
          const open = btn('logs', '看日志', () => {
            logs.hidden = !logs.hidden; text(open, logs.hidden ? '看日志' : '收起日志');
            set(open, { 'aria-expanded': String(!logs.hidden) });
          });
          notice.append(set(open, { 'aria-expanded': 'false' }), logs);
        }
      } else if (!confirming && r.confirmNotice) {
        notice.prepend(icon('warn'), span('reason', r.confirmNotice));
      }
    }
    if (alert?.kind === 'queue') {
      const rs = $('.reason', notice);
      if (rs) text(rs, `在排队，${alert.text}`);
    }
    if (confirming) {
      const intEl = $('.interrupt', row);
      if (intEl) {
        const prev = intEl.textContent;
        text(intEl, r.note);
        if (prev && prev !== r.note && r.confirmChanged) {
          intEl.classList.remove('bump'); void intEl.offsetWidth; intEl.classList.add('bump');
        }
      }
    }
    for (const b of all('.actions button,.rollback', row)) b.disabled = v.stale && !b.matches('.cancel');
  }
  function updateRow(row, r, v) {
    row.classList.toggle('dim', r.dimmed);
    row.dataset.status = r.status;
    pressed($('.identity', row), r.focused);
    const slow = r.status === 'running' && !r.pending && r.slow;
    row.classList.toggle('slow', !!slow);
    text($('.status', row), slow ? '首 token 是' : r.label); text($('.duration', row), slow ? `平时 ${r.slow.toFixed(1)} 倍` : r.sinceText);
    for (const k of ['gen', 'pre', 'ttft', 'run', 'que', 'kv', 'vram']) {
      const field = $('.' + k, row), value = r.now[k];
      text($('.value', field), r.status === 'stopped' || r.status === 'failed' ? '' : fmt.of(k, value));
      if (k === 'kv' || k === 'vram') {
        const most = Math.max(...v.rows.map(o => o.now.vram || 0)), unit = [.5, 1, 2, 4].find(gb => most / gb <= 14);
        const bar = $('.meter', field), count = !ok(value) ? 0 : k === 'kv' ? 10 : Math.max(1, Math.round(value / unit));
        if (bar.children.length !== count) bar.replaceChildren(...squares(count));
        for (const [i, cell] of [...bar.children].entries()) cell.classList.toggle('filled', k === 'vram' || i < Math.round(value / 10));
      }
    }
    controls(row, r, v);
  }
  function toolbar() {
    for (const [key, range] of Object.entries(board.RANGES)) $('.ranges').append(set(btn('', range.label, () => board.range(key)), { 'data-range': key }));
    for (const [key, preset] of Object.entries(Board.PRESETS)) $('.presets').append(set(btn('', preset.label, () => board.preset(key)), { 'data-preset': key }));
    $('.controls').append(btn('pause', [icon('pause'), '定格'], board.pause), btn('table', [icon('table'), '表格视图'], () => board.table()));
    $('.frozen').append(h('time'), btn('release', '回到现在', board.release), span('faults'));
  }
  function tools(v) {
    all('[data-range]').forEach(b => pressed(b, b.dataset.range === v.state.range));
    all('[data-preset]').forEach(b => pressed(b, b.dataset.preset === v.preset));
    pressed($('button.table'), v.state.table);
    $('button.pause').hidden = v.pinned;
    $('.frozen').hidden = !v.pinned;
    if (!v.pinned) return;
    const at = v.data.times[Kit.nearest(v.data.times, v.state.pin)];
    text($('.frozen time'), `定格于 ${v.live ? fmt.clock(at, true) : fmt.day(at) + ' ' + fmt.clock(at)}`);
    const news = v.freshAlerts || [];
    $('.faults').replaceChildren(...news.map(a => {
      const node = a.id
        ? btn('fault', [icon(a.level === 'bad' ? 'bad' : 'warn'), `${a.title}，查看`], () => {
          board.focus(a.id);
          all('.record').find(el => el.dataset.key === a.id)?.scrollIntoView({ behavior: Kit.still() ? 'auto' : 'smooth', block: 'center' });
        })
        : span('fault', icon('warn'), a.title, ' ', a.text);
      return node;
    }));
  }

  const ratio = v => linear(v.data.t0, v.data.t1, 0, 1);
  const timeAt = e => {
    const rect = e.currentTarget.getBoundingClientRect();
    return ratio(board.view()).invert((e.clientX - rect.left) / rect.width);
  };
  function graph(m) {
    const name = detail(h('div', { class: 'title', tabindex: 0 }, h('b', null, m.label), span('reading-now', span('peak'), h('strong')), span('portion')), 'metric', m.key);
    const remove = set(btn('remove', icon('close'), () => board.demote(m.key)), { 'aria-label': `移出大图：${m.label}` });
    const guide = m.points ? box('guide', span('sample', '请求'), span('median', 'P50'), span('tail', 'P95')) : m.stack && box('guide', span('', swatch(0), '其他占用'));
    const chart = box('plot', box('grid'), m.sum ? h('canvas') : s('svg', { class: 'traces' }));
    set(chart, { role: 'img', tabindex: 0 });
    board.track(chart, timeAt, '[data-time]');
    const showAll = set(btn('show-all', '全部显示', () => board.showAllHidden()), { hidden: true });
    return box('graph', box('graph-head', name, box('legend'), showAll, guide, remove), chart, box('sheet'));
  }
  function legend(el, v, m) {
    const list = $('.legend', el), first = v.mains.find(a => a.scope === 'inst');
    if (m.points) { $('.sample', el).hidden = !v.live; $('.tail', el).hidden = v.rows.length > 6 && !v.state.focus; }
    list.classList.toggle('compact', v.rows.length > 4);
    keyed(list, m === first && v.rows.length > 1 ? v.rows : [], r => r.id,
      r => box('series-item',
        detail(btn('series', [swatch(r.slot), number(r.slot), span('series-name', r.id)], e => e.shiftKey ? board.toggleHidden(r.id) : board.focus(r.id)), 'inst', r.id),
        btn('series-eye', '隐藏', () => board.toggleHidden(r.id))), (wrap, r) => {
        const b = $('.series', wrap), eye = $('.series-eye', wrap);
        pressed(b, r.focused); b.classList.toggle('dim', r.dimmed); b.classList.toggle('off', r.hidden);
        set(b, { 'aria-label': `聚焦 ${r.id}` });
        text(eye, r.hidden ? '显示' : '隐藏');
        pressed(eye, r.hidden);
        set(eye, { 'aria-label': `${r.hidden ? '显示' : '隐藏'} ${r.id}` });
      });
    const showAll = $('.show-all', el);
    showAll.hidden = !(m === first && v.state.hidden.size > 0);
    text(showAll, v.allHidden ? '所有曲线已隐藏 · 全部显示' : '全部显示');
    $('.remove', el).hidden = v.mains.length === 1;
  }
  function grid(el, v, m) {
    const axis = board.axis(v, m.key, 3), height = el.clientHeight;
    const y = (axis.log ? logScale : linear)(axis.lo, axis.hi, height - 5, 5);
    const marks = [], step = Math.ceil((axis.ticks.length - 1) * 16 / (height - 10));
    axis.ticks.forEach((n, i) => {
      // 单位只写在最上面那个刻度上。
      const top = axis.ticks.length - 1, label = i === top ? board.tick(m.key, n) : n.toLocaleString('en');
      if ((top - i) % step === 0) marks.push(h('span', { class: 'level', style: { top: Math.round(y(n)) + 'px' } }, h('small', null, label)));
    });
    for (const t of ticks) marks.push(h('i', { style: { left: ratio(v)(t) * 100 + '%' } }));
    $('.grid', el).replaceChildren(...marks);
    set(el, { 'aria-label': `${board.RANGES[v.state.range].label}内的${m.label}，单位 ${m.unit}，${axis.log ? '对数轴' : '线性轴'}。` });
    return y;
  }
  function columns(canvas, v, m, rows, y) {
    const { ctx, w, h } = pen(canvas), width = p / 2, count = w / width;
    const hid = v.rows.filter(r => r.hidden);
    const sets = rows.map(r => ({ ...r, values: v.data.inst[r.id][m.key] }));
    if (hid.length) {
      const hidVals = v.data.times.map((_, idx) => {
        let s = 0, any = false;
        for (const hr of hid) { const val = v.data.inst[hr.id][m.key][idx]; if (ok(val)) { s += val; any = true; } }
        return any ? s : NaN;
      });
      sets.unshift({ slot: 0, id: null, values: hidVals, dimmed: true });
    }
    if (m.stack) sets.unshift({ slot: 0, values: v.data.host[m.key === 'ram' ? 'otherRam' : 'other'] });
    const bars = Array.from({ length: count }, (_, i) => {
      const lo = Math.floor(i * v.data.n / count), hi = Math.floor((i + 1) * v.data.n / count);
      let sum = 0;
      return sets.flatMap(r => {
        const vs = r.values.slice(lo, hi).filter(ok);
        if (!vs.length) return [];
        const val = vs.reduce((a, b) => a + b, 0) / vs.length;
        const bottom = y(sum), top = y(sum += val);
        return val > 0 ? [{ bottom, top, id: r.id, color: colors['c' + r.slot], alpha: r.dimmed ? .32 : 1 }] : [];
      });
    });
    canvas.onclick = null;
    canvas.draw = (progress, enter) => {
      ctx.clearRect(0, 0, w, h);
      bars.forEach((bar, i) => {
        const phase = clamp((progress - .3 * i / count) / .7, 0, 1), k = enter ? phase : 1 - phase;
        const scale = py => y(0) - (y(0) - py) * k;
        for (const [j, c] of bar.entries()) {
          const bottom = scale(c.bottom), top = scale(c.top), height = bottom - top;
          ctx.globalAlpha = c.alpha; ctx.fillStyle = c.color;
          ctx.fillRect(i * width, top, width - 1, height - (j ? Math.min(.8, height * .2) : 0));
        }
      });
      ctx.globalAlpha = 1; ctx.fillStyle = colors.bg;
      for (let yy = y(0) - width; yy > 0; yy -= width) ctx.fillRect(0, yy, w, 1);
    };
    canvas.draw(1, true);
  }
  function traces(svg, v, m, rows, y) {
    const { times, inst, host, t0, t1, step } = v.data, x = linear(t0, t1, 0, svg.clientWidth);
    // 一个点代表它之前那一段，所以从上一个时刻画到它自己。
    function stairs(points, gap) {
      let d = '', prev;
      for (const pt of points) {
        if (!ok(pt.v)) { prev = null; continue; }
        const py = Kit.p1(y(pt.v));
        d += (prev && pt.t - prev.t <= gap ? `V${py}` : `M${Kit.p1(Math.max(0, x(pt.t - gap)))} ${py}`) + `H${Kit.p1(x(pt.t))}`;
        prev = pt;
      }
      return s('path', { d });
    }
    // 有请求点的画在最上面，不被别人的 P95 色带盖住
    const order = m.points ? [...rows].sort((a, b) => !!inst[a.id][m.key].points - !!inst[b.id][m.key].points) : rows;
    keyed(svg, m.scope === 'host' ? [{ id: 'host' }] : order, r => r.id,
      r => s('g', { style: { '--ink': r.slot ? ink(r.slot) : 'var(--fg)' } }), (g, r) => {
        g.classList.toggle('dim', !!r.dimmed);
        const data = (r.slot ? inst[r.id] : host)[m.key];
        if (data.points) {
          keyed(g, data.points.filter(pt => ok(pt.v)), pt => `${pt.t}:${pt.req.prompt}`, pt => detail(s('rect', { width: 8, height: 8, tabindex: -1, 'data-time': pt.t }), 'req', pt.req),
            (rect, pt) => set(rect, { x: Math.round(x(pt.t)) - 4, y: Math.round(y(pt.v)) - 4 }));
        } else if (m.points) {
          const gap = v.live ? 60000 : step;
          const spread = data.p50.map((pt, i) => `M${Kit.p1(Math.max(0, x(pt.t - gap)))} ${Kit.p1(y(data.p95[i].v))}H${Kit.p1(x(pt.t))}V${Kit.p1(y(pt.v))}H${Kit.p1(Math.max(0, x(pt.t - gap)))}Z`).join('');
          // 实例多时色带叠成一片，聚焦到谁才画谁的
          g.replaceChildren(...(v.rows.length > 6 && !r.focused ? [] : [s('path', { class: 'spread', d: spread })]), stairs(data.p50, gap));
        } else g.replaceChildren(stairs(times.map((t, i) => ({ t, v: data[i] })), step));
      });
  }
  function sheet(el, v, m) {
    const table = board.tableOf(v, m.key);
    let tbl = $('table', el);
    if (!tbl) {
      tbl = h('table', { 'aria-label': m.label }, h('thead', null, h('tr')), h('tbody'));
      el.replaceChildren(tbl);
    }
    const theadRow = $('thead tr', tbl), tbody = $('tbody', tbl);
    let anchorKey = null, anchorOffset = 0;
    if (el.scrollTop > 0) {
      const er = el.getBoundingClientRect();
      for (const tr of tbody.children) {
        if (tr.dataset.key === 'latest') continue;
        const r = tr.getBoundingClientRect();
        if (r.bottom > er.top + 30) { anchorKey = tr.dataset.key; anchorOffset = r.top - er.top; break; }
      }
    }
    if (theadRow.dataset.head !== table.head.join('|')) {
      theadRow.dataset.head = table.head.join('|');
      theadRow.replaceChildren(...table.head.map(label => h('th', { scope: 'col' }, label)));
    }
    const items = table.rows.map((cells, i) => ({ key: table.rowKeys[i], cells }));
    keyed(tbody, items, it => it.key, it => h('tr', null, it.cells.map((val, i) => i ? h('td', { 'data-name': table.head[i] }, val) : h('th', { scope: 'row' }, val))), (tr, it) => {
      while (tr.children.length < it.cells.length) tr.append(h('td'));
      while (tr.children.length > it.cells.length) tr.lastElementChild.remove();
      it.cells.forEach((val, i) => {
        text(tr.children[i], val);
        if (i) tr.children[i].dataset.name = table.head[i];
      });
    });
    if (anchorKey) {
      const hit = tbody.querySelector(`tr[data-key="${anchorKey}"]`);
      if (hit) el.scrollTop += hit.getBoundingClientRect().top - el.getBoundingClientRect().top - anchorOffset;
    }
    el.classList.toggle('stacked', el.scrollWidth > el.clientWidth);
  }
  function plot(el, m, v) {
    legend(el, v, m);
    const chart = $('.plot', el), table = $('.sheet', el);
    chart.hidden = v.state.table; table.hidden = !v.state.table;
    if ($('.guide', el)) $('.guide', el).hidden = v.state.table;
    if (v.state.table) return sheet(table, v, m);
    const rows = v.rows.filter(r => !r.hidden), y = grid(chart, v, m);
    if (m.sum) columns($('canvas', el), v, m, rows, y);
    else traces($('.traces', el), v, m, rows, y);
  }
  function small(m) {
    const mainBtn = detail(btn('small-main', [span('small-title', m.label, span('reading-now', span('peak'), h('b'))), h('canvas', { role: 'img', 'aria-label': `${m.label}随时间变化的细柱图。` })], e => board.promote(m.key, e.shiftKey)), 'metric', m.key);
    const addBtn = set(btn('small-add', '+ 对比', () => board.promote(m.key, true)), { 'aria-label': `将 ${m.label} 加入第 3 张大图`, title: '加入第 3 张大图' });
    return box('small', mainBtn, addBtn);
  }
  function spark(el, m, v) {
    $('.small-add', el).hidden = v.mains.length >= 3;
    const { ctx, w, h } = pen($('canvas', el)), count = Math.floor(w / 4);
    if (m.points) {
      const axis = board.axis(v, m.key), x = linear(v.data.t0, v.data.t1, 0, w - 3), y = (axis.log ? logScale : linear)(axis.lo, axis.hi, h - 3, 0);
      ctx.fillStyle = colors.fg;
      for (const r of v.rows.filter(o => !o.hidden)) {
        const data = v.data.inst[r.id][m.key];
        if (v.live) for (const pt of data.points || data.p50) ctx.fillRect(Math.round(x(pt.t)), Math.round(y(pt.v)), 3, 3);
        else board.trail(v, m.key, r.id, count).vs.forEach((n, i) => ok(n) && ctx.fillRect(i * 4, Math.round(y(n)), 3, 3));
      }
      return;
    }
    const values = board.totals(v, m.key);
    const { lo, hi } = board.axis(v, m.key);
    ctx.fillStyle = colors.fg;
    for (let i = 0; i < count; i++) {
      const group = values.slice(Math.floor(i * values.length / count), Math.floor((i + 1) * values.length / count)).filter(ok);
      if (group.length) ctx.fillRect(i * 4, h, 3, -h * (Math.max(...group) - lo) / (hi - lo));
    }
  }
  function timeline(v) {
    const line = $('.timeline'), x = ratio(v);
    line.hidden = v.state.table;
    if (v.state.table) return;
    line.replaceChildren(...ticks.map(t => h('time', { style: { left: `clamp(3ch, ${x(t) * 100}%, 100% - 3ch)` } }, v.data.range.endsWith('d') ? fmt.day(t) : fmt.clock(t))));
    // 标记只占一行，从右往左排：放不下就只留方块，停一下看明细。故障的原因总要写出来。
    let limit = line.clientWidth;
    for (const mark of [...v.marks].reverse()) {
      const bad = mark.kind === 'failed', slot = v.sim.byId[mark.id].slot;
      const event = detail(btn('mark', [bad ? icon('bad') : swatch(slot), span('mark-text', `${number(slot)} ${bad ? mark.text : '保存配置'}`)], () => board.pinAt(mark.t)), 'mark', mark);
      line.append(event);
      const px = clamp(x(mark.t) * line.clientWidth, 0, line.clientWidth), place = () => Math.max(0, Math.min(px - 5, limit - event.offsetWidth));
      if (!bad && px - 5 - place() > 40) event.classList.add('short');
      const left = place();
      event.style.cssText = `left:${left}px;--tick:${px - left}px`;
      limit = left - 4;
    }
    line.style.height = v.marks.length ? 'calc(24px + var(--hit))' : '24px';
  }
  function charts(v) {
    ticks = Kit.timeTicks(v.data.t0, v.data.t1, Math.min(9, Math.floor(p * cols / 70)));
    keyed($('.mains'), v.mains, m => m.key, graph, (el, m) => plot(el, m, v));
    timeline(v);
    keyed($('.smalls'), v.smalls, m => m.key, small, (el, m) => spark(el, m, v));
  }
  function readings(v) {
    const cursor = $('.cursor');
    cursor.hidden = v.at == null || v.state.table;
    cursor.classList.toggle('pin', v.pinned);
    if (!cursor.hidden) {
      const px = ratio(v)(v.data.times[v.index]) * p * cols;
      cursor.style.top = $('.plot').offsetTop + 'px';
      cursor.style.left = px + 'px';
      const time = text($('time', cursor), v.atText);
      time.style.left = clamp(-time.offsetWidth / 2, -px, p * cols - px - time.offsetWidth) + 'px';
    }
    for (const el of all('.graph,.small')) {
      const key = el.dataset.key, m = board.M[key];
      const rd = board.reading(v, key);
      text($('.peak', el), rd.prefix);
      if (el.matches('.small')) text($('b', el), rd.text);
      else {
        text($('strong', el), rd.text);
        text($('.portion', el), v.share && m.scope === 'inst' ? `${m.sum ? '其中 ' : ''}${v.share.id} ${board.reading(v, key, v.share.id).text}` : '');
      }
    }
  }
  function swap(v) {
    const oldKeys = new Set([...$('.mains').children].map(el => el.dataset.key));
    const focus = document.activeElement;
    charts(v); readings(v); panel.refresh();
    for (const el of $('.mains').children) {
      if (!oldKeys.has(el.dataset.key)) Kit.animate(el, [{ opacity: 0 }, { opacity: 1 }], { duration: 100, easing: 'ease-out' });
    }
    if (focus && !focus.isConnected) $('.graph:last-child .title')?.focus({ preventScroll: true });
  }
  function build(v) {
    panel.hide();
    main.replaceChildren($('#layout', document).content.cloneNode(true));
    header();
    $('.rulers').append(...v.cards.map(c => ruler(c, v.cards.length > 1)));
    $('.history').hidden = !v.rows.length;
    if (!v.rows.length) {
      $('.instances').append(box('empty', h('h1', null, '还没有生产实例'), btn('primary launch', '开启生产'), btn('takeover', '接管已有服务')));
      return;
    }
    $('.instances').classList.toggle('dense', v.rows.length > 6);
    $('.instances').append(box('line headings', headings.map(label => span('', label))), ...v.rows.map(r => { const el = record(r); el.dataset.key = r.id; return el; }));
    toolbar();
  }
  function render(v, why) {
    const has = (...keys) => keys.some(k => why.has(k));
    const hoverOnly = why.size === 1 && has('hover');
    const reset = has('init', 'resize'), live = reset || has('tick', 'status', 'conn', 'focus', 'theme');
    if (reset) measure();
    if (has('init', 'theme')) theme();
    if (has('init')) build(v);
    if (live) {
      totals(v);
      const userAct = has('status', 'focus');
      all('.ruler').forEach((el, i) => drawRuler(el, v.cards[i], v, reset, userAct));
    }
    if (v.rows.length) {
      if (!hoverOnly && (live || has('confirm', 'hidden'))) all('.record').forEach((el, i) => updateRow(el, v.rows[i], v));
      if (!hoverOnly && (live || has('pin', 'range', 'mains', 'table'))) tools(v);
      const held = why.size === 1 && has('tick') && panel.anchor?.ownerSVGElement;
      if (!hoverOnly && !held && (live || has('mains', 'range', 'table', 'hidden'))) {
        if (has('mains') && !v.state.table) swap(v); else charts(v);
      }
      readings(v);
    }
    if (!hoverOnly) panel.refresh();
  }
  board.on(render);
  addEventListener('resize', () => render(board.view(), new Set(['resize'])));
  system.addEventListener('change', () => render(board.view(), new Set(['theme'])));
  board.start();
  document.fonts.ready.then(() => render(board.view(), new Set(['resize'])));
  Board.demo(board, 'cells');
})();

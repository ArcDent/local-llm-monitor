/* 切页。每页有自己的揭开方式，形状来自那一页的内容；时长和曲线都跟顶栏标记一样。
   新内容跟着揭开的边走：边扫到哪里，哪里的内容才动，最后同一刻停下。 */
const FlowPanels = (() => {
  'use strict';
  const { h, clamp } = Kit;
  const ease = 'cubic-bezier(.32,.16,.24,1)';
  const progress = Kit.ease.flow, timeAt = Kit.cubicBezier(.16, .32, 1, .24); // 后者是前者的反函数
  const MS = FlowChanges.PAGE_MS, END = MS + 60;
  const LEAD = 26, SOFT = 18, STAGGER = .42;
  const active = [];
  let ghost = null, run = null;

  function drop() {
    run?.cancel();
    run = null;
    ghost?.el.remove();
    ghost = null;
  }
  function clear() {
    drop();
    for (const handle of active.splice(0)) handle.cancel();
  }

  /* 一页拆成几格，每格有一条边朝 to 的方向扫过。at 是起步先后，0 最早，1 最晚。
     right/left 横扫，down/up 竖扫。 */
  function cells(route, dir, W, H, axis) {
    const along = dir > 0 ? 'right' : 'left';
    switch (route) {
      case 'launch': // 从中线向两边分开
        return [{ x: 0, y: 0, w: W / 2, h: H, to: 'left', at: 0 }, { x: W / 2, y: 0, w: W / 2, h: H, to: 'right', at: 0 }];
      case 'takeover': { // 五列依次落下，对应切换的五个阶段
        const n = W < 640 ? 3 : 5;
        return Array.from({ length: n }, (_, i) => ({ x: W * i / n, y: 0, w: W / n, h: H, to: 'down', at: (dir > 0 ? i : n - 1 - i) / (n - 1) }));
      }
      case 'frameworks': // 四条横带从下往上依次掠过，对应四个框架
        return Array.from({ length: 4 }, (_, i) => ({ x: 0, y: H * i / 4, w: W, h: H / 4, to: along, at: (3 - i) / 3 }));
      case 'detail': // 从吞吐带那条线向上下张开
        return [{ x: 0, y: 0, w: W, h: axis, to: 'up', at: 0 }, { x: 0, y: axis, w: W, h: H - axis, to: 'down', at: 0 }];
      default: // 一条边从目录扫到右侧
        return [{ x: 0, y: 0, w: W, h: H, to: along, at: 0 }];
    }
  }
  const flat = cell => cell.to === 'left' || cell.to === 'right';
  const length = cell => flat(cell) ? cell.w : cell.h;
  const start = cell => cell.at * STAGGER;
  // 有先后的几格挤在同一段时间里走完，最后一格和标记同时到。
  const local = (cell, q, list) => list.length > 2 ? clamp((q - start(cell)) / (1 - STAGGER), 0, 1) : q;

  function mask(list, q, lead) {
    const angle = { right: 90, left: 270, down: 180, up: 0 };
    return list.map(cell => {
      const edge = -SOFT + (length(cell) + SOFT) * local(cell, q, list) + (q > 0 ? lead * Math.min(1, local(cell, q, list) * 6) : 0);
      return `linear-gradient(${angle[cell.to]}deg, transparent ${edge.toFixed(1)}px, #000 ${(edge + SOFT).toFixed(1)}px) ${cell.x.toFixed(2)}px ${cell.y.toFixed(2)}px / ${(cell.w + .6).toFixed(2)}px ${(cell.h + .6).toFixed(2)}px no-repeat`;
    }).join(', ');
  }

  // 旧画面按离开时的位置留一份影子。滚到中段再切页时，不会闪回旧页第一屏。
  function leave(content, top) {
    for (const handle of active.splice(0)) handle.cancel();
    if (Kit.still()) return;
    // 连点时影子还在，接着把它扫完，不把刚露出的半张新页重新盖上。
    if (ghost) return;
    const ink = h('div', { class: 'outgoing-ink' });
    if (content) {
      const r = content.getBoundingClientRect(), copy = content.cloneNode(true);
      copy.className = 'outgoing-page';
      copy.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
      copy.querySelectorAll('.mobile-sticky-bar, .save-bar').forEach(bar => bar.remove());
      Object.assign(copy.style, { position: 'absolute', left: `${r.left}px`, width: `${r.width}px`, top: `${r.top - top}px` });
      const menu = copy.querySelector('.settings-nav'), live = content.querySelector('.settings-nav');
      if (menu) Object.assign(menu.style, { position: 'relative', top: `${live.getBoundingClientRect().top - content.querySelector('.settings-layout').getBoundingClientRect().top}px` });
      ink.append(copy);
      if (menu) menu.dataset.x = live.scrollLeft;
    }
    // 背景和旧文字分开遮。文字先退一步，新旧两组文字不会叠印。
    const back = h('div', { class: 'route-ghost', inert: true, 'aria-hidden': 'true' }, ink);
    const el = h('div', { class: 'route-exit' }, back);
    el.style.top = `${top}px`;
    document.body.append(el);
    const menu = ink.querySelector('[data-x]');
    if (menu) menu.scrollLeft = Number(menu.dataset.x);
    ghost = { el, back, ink, top, q: 0 };
  }

  function play(node, frames, ms, delay = 0) {
    if (!node || Kit.still()) return;
    const bounds = node.getBoundingClientRect();
    if (!bounds.height || bounds.top >= innerHeight || bounds.bottom <= 0) return;
    active.push(Kit.animate(node, frames, { duration: ms, delay: Kit.motion.duration(delay), fill: 'backwards', easing: ease }));
  }

  const PARTS = {
    launch: '.pick-head, #l-model-pick, .fw-card, .tier-cols, .tier-row, .launch-main .fold-item, .launch-rail',
    takeover: '.job-surface, .list-group > .pick-head, .list-group .line-row, .proposal-box, .takeover > .fold-list',
    frameworks: '.acquire-box, .task-item, .fw-group > h2, .fw-group .line-item',
    settings: '.settings-nav a > span, .settings-panel:not([hidden]) :is(.pick-head, .page-sub, .gpu-row-wrap, .host-line, .line-item, .add-row, h3, .toggle-row, .check-row, .field)',
    detail: '.breadcrumb, .flow-reads > *, .detail-cols > *, .rev-row',
  };

  function enter(route, root, direction = 1) {
    if (Kit.still()) { drop(); return; }
    const one = selector => root.querySelector(selector);
    const each = (selector, fn) => root.querySelectorAll(selector).forEach(fn);
    // 标题只淡入，不移动。计时错开只影响视觉，不延迟按钮、键盘焦点和数据更新。
    play(one('.page-head'), [{ opacity: .2 }, { opacity: 1 }], MS);

    if (route === 'dashboard') {
      // 历史曲线从左画到现在，画到右端时各实例接上来。
      each('.stream canvas', node => play(node, [{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0% 0 0)' }],
        node.matches('.bridge') ? 120 : 340, node.matches('.bridge') ? 320 : 0));
      each('.row:not(.bad)', (row, i) => play(row, [{ opacity: .1, transform: 'translateX(14px)' }, { opacity: 1, transform: 'none' }], 260, END - 260));
      for (const node of [one('.mains'), one('.smalls')]) play(node, [{ opacity: .1, transform: 'translateX(14px)' }, { opacity: 1, transform: 'none' }], MS, END - MS);
      return;
    }

    const top = ghost?.top ?? document.querySelector('.app-nav').offsetHeight, W = innerWidth, H = innerHeight - top;
    const band = one('.ribbon')?.getBoundingClientRect();
    const list = cells(route, direction, W, H, clamp(band ? band.top + band.height / 2 - top : H * .4, 60, H - 60));
    // 一个元素开始动的时刻，就是揭开的边扫到它的时刻。
    function reach(node) {
      const r = node.getBoundingClientRect(), mid = r.left + r.width / 2;
      const px = clamp(direction > 0 ? r.left : r.right, 1, W - 1), py = clamp(r.top - top + Math.min(r.height / 2, 40), 1, H - 1);
      const hit = (x, y) => list.find(c => x >= c.x && x <= c.x + c.w && y >= c.y && y <= c.y + c.h) || list[0];
      const cell = route === 'launch' ? hit(clamp(mid, 1, W - 1), py) : hit(px, py);
      const near = { right: r.left - cell.x, left: cell.x + cell.w - r.right, down: r.top - top - cell.y, up: cell.y + cell.h - (r.bottom - top) }[cell.to];
      const u = clamp(near / length(cell), 0, 1);
      return { cell, wait: Math.min(MS * .56, MS * timeAt(list.length > 2 ? start(cell) + u * (1 - STAGGER) : u)) };
    }
    const push = { right: [-16, 0], left: [16, 0], down: [0, -14], up: [0, 14] };
    each(PARTS[route], node => {
      const { cell, wait } = reach(node), [x, y] = push[cell.to];
      play(node, [{ transform: `translate(${x}px,${y}px)`, opacity: .1 }, { transform: 'translate(0,0)', opacity: 1 }], END - wait, wait);
    });
    // 每页只有一处自己的图形，画完时刚好和其他内容一起停下。
    if (route === 'launch') play(one('.link-box'), [{ clipPath: 'inset(-999px 100% -999px 0)' }, { clipPath: 'inset(-999px 0% -999px 0)' }], 240, END - 240);
    if (route === 'detail') play(one('.ribbon'), [{ clipPath: 'inset(-9px 100% -9px 0)' }, { clipPath: 'inset(-9px -9px -9px 0)' }], END);

    if (!ghost) return;
    const exit = ghost, from = exit.q;
    run?.cancel();
    // 连点换到第三页时，影子按原来的形状扫完，形状不会中途突变。
    if (!exit.list) {
      Object.assign(exit, { list, edges: list.map(() => h('i', { class: 'route-edge' })),
        drift: { launch: [0, 0], takeover: [0, 10], detail: [0, 0] }[route] || [direction * 14, 0] });
      exit.el.append(...exit.edges);
    }
    const frame = p => {
      const q = exit.q = from + (1 - from) * progress(p);
      exit.back.style.mask = mask(exit.list, q, 0);
      exit.ink.style.mask = mask(exit.list, q, LEAD);
      const page = exit.ink.firstChild;
      if (page) { page.style.transform = `translate(${(exit.drift[0] * q).toFixed(2)}px,${(exit.drift[1] * q).toFixed(2)}px)`; page.style.opacity = (1 - .5 * q).toFixed(3); }
      // 边线画出这一页揭开的形状，两头淡、走到头就消失。
      exit.list.forEach((cell, i) => {
        const u = local(cell, q, exit.list), at = length(cell) * u, node = exit.edges[i];
        const x = cell.to === 'right' ? cell.x + at : cell.to === 'left' ? cell.x + cell.w - at : cell.x;
        const y = cell.to === 'down' ? cell.y + at : cell.to === 'up' ? cell.y + cell.h - at : cell.y;
        node.style.cssText = `width:${flat(cell) ? 1.5 : cell.w}px;height:${flat(cell) ? cell.h : 1.5}px;transform:translate(${x.toFixed(2)}px,${y.toFixed(2)}px);opacity:${(Math.min(1, u * 8, (1 - u) * 5) * .7).toFixed(3)}`;
        node.dataset.axis = flat(cell) ? 'y' : 'x';
      });
    };
    frame(0);
    run = Kit.tween(MS, frame, () => { run = null; drop(); }, { ease: Kit.ease.linear });
  }

  // 一旦用户操作业务内容，未结束的入场让位，避免移动鼠标下的目标或影响高度测量。
  document.addEventListener('pointerdown', e => {
    if (e.target.closest('main, .now')) clear();
  }, true);
  document.addEventListener('focusin', e => { if (e.target.closest('main')) clear(); });
  window.addEventListener('wheel', clear, { passive: true });
  window.addEventListener('touchmove', clear, { passive: true });
  window.addEventListener('pagehide', clear);
  return { enter, leave, clear };
})();

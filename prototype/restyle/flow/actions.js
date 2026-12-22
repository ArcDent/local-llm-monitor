/* 反馈只画在控件边缘。路径由操作决定，点击位置决定起笔点，不缩放文字也不延迟提交。 */
(() => {
  'use strict';
  const { s, clamp, ease, motion } = Kit;
  const target = 'button, a[href], summary, input[type=checkbox], input[type=radio], [role=button], [role=switch], .rows .row';
  const active = new Map();
  const INK_MS = 380;
  const selector = [
    ['.danger,.danger-solid,.danger-ghost,[data-op=stop]', 'danger'],
    ['.cancel,.modal-actions button:first-child', 'cancel'],
    ['[data-op=restart],[data-op=rollback]', 'refresh'],
    ['.icon-btn,[data-demo-theme]', 'theme'],
    ['[role=switch],input[type=checkbox],input[type=radio]', 'switch'],
    ['.fw-card,.template-item,.tier-row', 'choice'],
    ['.small-add', 'add'],
    ['.small,.key,.seg,.rows .row', 'plot'],
    ['.key-eye,.badge-btn', 'peek'],
    ['.primary,.pill-btn.solid,[type=submit],[data-op=start]', 'commit'],
    ['.demo-chip,.demo button,.seg-set button,[aria-pressed]', 'select'],
    ['a[href]', 'link'],
  ];
  function action(el) {
    if (el.dataset.verb) return el.dataset.verb;
    if (el.hasAttribute('aria-haspopup')) return 'peek';
    if (el.hasAttribute('aria-expanded')) return el.getAttribute('aria-expanded') === 'true' ? 'collapse' : 'expand';
    if (el.matches('summary')) return el.parentElement.open ? 'collapse' : 'expand';
    return selector.find(([query]) => el.matches(query))?.[1] || 'trace';
  }
  function control(e) {
    if (!(e.target instanceof Element) || Kit.still() || e.target.closest('[inert],:disabled,[aria-disabled=true],pre')) return;
    const el = e.target.closest(target);
    // 有滑动标记的一组控件由标记回应，再画线条会同时出现两条线。跳到另一份文档的链接，标记来不及动，仍然画。
    if (el?.parentNode.querySelector(':scope > :is(.flow-glider, .flow-glider-y)') && !el.matches('.top nav a, [data-dash-link]')) return;
    return el;
  }
  function stop(el) {
    const prior = active.get(el);
    if (!prior) return;
    prior.handle?.cancel();
    prior.svg.remove();
    active.delete(el);
  }
  function reset() { for (const el of active.keys()) stop(el); }
  addEventListener('pagehide', reset);
  addEventListener('resize', reset);
  addEventListener('scroll', e => {
    // 页面滚动时保留固定顶栏、演示条上的反馈，清理已随正文离开的反馈。
    for (const el of active.keys()) {
      if (!el.closest('.app-nav, .demo-bar, .demo, .modal-backdrop') || e.target !== document && e.target.contains?.(el)) stop(el);
    }
  }, { capture: true, passive: true });
  motion.onChange(() => { if (Kit.still()) reset(); });

  function draw(el, event, held) {
    const rect = el.getBoundingClientRect();
    const { width: w, height: h } = rect;
    if (w < 3 || h < 3 || rect.bottom < 0 || rect.top >= innerHeight) return;
    stop(el);
    const kind = action(el);
    if (el.closest('.demo-bar,.demo')) {
      for (const node of active.keys()) if (node.closest('.demo-bar,.demo')) stop(node);
    }
    const round = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 3;
    const x = event.pointerType ? clamp(event.clientX - rect.left, 1, w - 1) : w / 2;
    const solid = el.matches('.primary,.pill-btn.solid,.danger-solid,.demo-chip[aria-pressed=true],.act.danger');
    const ink = kind === 'danger' ? 'var(--bad)' : solid ? getComputedStyle(el).color
      : kind === 'plot' ? getComputedStyle(el).getPropertyValue('--c') || 'var(--accent)' : 'var(--accent)';
    const svg = s('svg', { 'aria-hidden': 'true', 'data-ink': kind, width: w, height: h,
      style: { position: 'fixed', left: `${rect.left}px`, top: `${rect.top}px`, 'pointer-events': 'none',
        overflow: 'visible', color: ink, 'z-index': el.closest('.modal-card,.pop-surface,.demo,.demo-bar') ? 101 : 45 } });
    const wash = s('rect', { width: w, height: h, rx: Math.min(round, h / 2), fill: 'currentColor', opacity: 0 });
    svg.append(wash);
    const m = w / 2, y = h / 2;
    // 看板的文字按钮选中时有自己的下划线，描边落在同一条线上，不出现上下两条。
    const b = el.matches('.seg-set button,.word') ? h - 3.5 : h - 1;
    const strokes = [];
    function line(d, width = 1.8, alpha = 1) {
      const path = s('path', { d, fill: 'none', stroke: 'currentColor', 'stroke-width': width,
        'stroke-linecap': 'round', 'stroke-linejoin': 'round', pathLength: 1, 'stroke-dasharray': '1 1', opacity: alpha });
      strokes.push(path); svg.append(path);
    }
    const pressed = el.getAttribute('aria-pressed') === 'true';
    switch (kind) {
      case 'pin':
        for (const side of [-1, 1]) {
          const from = m + side * (pressed ? 1 : m - 2), to = m + side * (pressed ? m - 2 : 1);
          line(`M${from} ${b - 1} H${to} v-4`);
        }
        break;
      case 'table':
        for (let i = 0; i < 3; i++) {
          const dx = w / 3;
          line(`M${i * dx + 1} ${b - 1} h${dx - 3}`, 2);
        }
        break;
      case 'danger':
        // 红色短括线向内收拢，不显示表示成功的对勾。
        for (const [edge, dx] of [[0,1],[w,-1]]) {
          line(`M${edge + dx*8} 1 H${edge} V${b} h${dx*8}`, 2);
        }
        break;
      case 'theme': case 'refresh': case 'switch': {
        const toggle = kind === 'switch';
        const cx = toggle && el.matches('[role=switch]') ? (el.getAttribute('aria-checked') === 'true' ? y : w-y) : m;
        const r = Math.min(y, m) + 1;
        if (kind === 'refresh' && w > h * 1.35) {
          const left = y, right = w-y;
          line(`M${left} 0 H${right} a${y} ${y} 0 0 1 0 ${h} H${left} a${y} ${y} 0 0 1 0 ${-h}`);
        } else {
          line(`M${cx} ${y-r} a${r} ${r} 0 1 1 -.01 0`);
        }
        break;
      }
      case 'up': case 'down': case 'expand': case 'collapse': {
        const up = kind === 'up' || kind === 'collapse';
        const order = kind === 'up' || kind === 'down';
        const end = up ? 1 : b;
        if (order) {
          for (const side of [1, w-1]) line(`M${side} ${up ? b : 1} V${end}`);
        } else {
          line(`M${x} ${end} H1`); line(`M${x} ${end} H${w-1}`);
        }
        break;
      }
      case 'choice': {
        const inset = Math.min(10, y/2);
        for (const [edge, sign] of [[0,1],[w,-1]]) {
          line(`M${m} ${b} H${edge + sign*inset} Q${edge} ${b} ${edge} ${b-inset} V${inset} Q${edge} 0 ${edge+sign*inset} 0 H${m}`);
        }
        break;
      }
      case 'plot': case 'trace':
        for (const i of [-1,0,1]) {
          line(`M1 ${b-3} C${m} ${b-3+i*4} ${m} ${b-3-i*4} ${w-1} ${b-3}`, 1.35, i ? .55 : 1);
        }
        break;
      case 'commit':
        line(`M2 ${b} C${m*.62} ${b} ${m*.74} ${b-2} ${m} ${b-2}`);
        line(`M${w-2} ${b} C${w-m*.62} ${b} ${w-m*.74} ${b-2} ${m} ${b-2}`);
        break;
      case 'remove':
        line(`M${m - 2} ${b} H1 V${y}`); line(`M${m + 2} ${b} H${w-1} V${y}`);
        break;
      case 'cancel':
        line(`M1 ${b} H${m}`); line(`M${w-1} ${b} H${m}`);
        break;
      case 'add':
        line(`M1 ${y} V${b} H${m}`); line(`M${w-1} ${y} V${b} H${m}`);
        break;
      case 'select':
        line(`M${x} ${b} H1`); line(`M${x} ${b} H${w-1}`);
        break;
      case 'copy':
        line(`M1 ${y} V${b} H${w-5} M5 ${b-4} H${w-1} V${y}`);
        break;
      case 'peek':
        line(`M1 1 H${w-1}`, 1.4); line(`M${w-1} ${b} H1`, 1.4);
        break;
      case 'link':
        line(`M1 ${b-1} H${w-1}`);
        break;
    }
    document.body.append(svg);
    const entry = { svg };
    // 按钮被确认区、切页或下一行替换时，不能把旧轮廓画在新文字上。
    const owner = el.closest('.op-slot,.rows .row,.modal-card,.pop-surface,.route-content,.demo-bar,.demo');
    active.set(el, entry);
    function paint(t) {
      // 和它带动的变化同一刻画完，之后只剩淡出。
      const drawn = clamp(t * INK_MS / FlowChanges.TURN_MS, 0, 1), progress = ease.flow(drawn);
      const fade = 1 - ease.exit(clamp((t - .5) / .5, 0, 1));
      if (!el.isConnected || el.closest('[inert],[hidden]')) {
        if (!owner?.isConnected || !owner.matches('.op-slot,.rows .row')) { stop(el); return; }
        const replacement = owner.querySelector('.inline-confirm-btns,.sure') || owner.querySelector('.ops,.row,button');
        if (!replacement) { stop(el); return; }
        const group = replacement.getBoundingClientRect();
        if (group.width < 1) { stop(el); return; }
        svg.style.transform = `translate(${group.right - rect.right}px,${group.bottom - rect.bottom}px)`;
        wash.style.display = 'none';
        svg.style.clipPath = 'inset(calc(100% - 3px) 0 0)';
      } else {
        const now = el.getBoundingClientRect();
        if (now.width && now.height) {
          svg.style.transform = `translate(${now.left - rect.left + (now.width - w) / 2}px,${now.top - rect.top}px)`;
        }
      }
      svg.style.opacity = fade;
      wash.setAttribute('opacity', String((kind === 'danger' ? .14 : .105) * (1 - progress)));
      const tail = kind === 'refresh' || kind === 'plot' || kind === 'trace' || kind === 'link';
      strokes.forEach((path, i) => {
        const step = kind === 'table' ? ease.flow(clamp((drawn - i * .13) / .74, 0, 1)) : progress;
        path.setAttribute('stroke-dashoffset', String(1 - (tail ? 1.92 : 1) * step));
      });
    }
    // 按住时只给浅色底，抬起才画路径。长按和快速点击都不会把同一笔重播两次。
    paint(0);
    const update = held ? t => { wash.setAttribute('opacity', String(.11 * (1 - t))); } : paint;
    entry.handle = Kit.tween(held ? 225 : INK_MS, update, () => {
      svg.remove(); active.delete(el);
    }, { ease: ease.linear });
  }

  // 捕获阶段先量按钮，处理器可能立即把它替换为确认控件。触摸以完成点击为准，滚动不着色。
  document.addEventListener('pointerdown', e => {
    const el = control(e);
    if (el && e.isPrimary && !e.button && e.pointerType !== 'touch') draw(el, e, true);
  }, true);
  document.addEventListener('keydown', e => {
    if (e.repeat || (e.key !== ' ' && e.key !== 'Enter')) return;
    const el = control(e);
    if (el && (e.key !== ' ' || !el.matches('a,.rows .row'))) draw(el, e, !el.matches('.rows .row'));
  }, true);
  document.addEventListener('pointercancel', reset, true);
  document.addEventListener('click', e => {
    const el = control(e);
    if (el && !e.button && !(e.pointerType === 'touch' && Kit.wasDragged())) draw(el, e, false);
  }, true);
})();

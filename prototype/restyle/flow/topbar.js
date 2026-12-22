/* 看板和其他页面共用的两个顶栏部件：外观按钮和「远程」菜单。 */
const FlowTopbar = (() => {
  'use strict';
  const { h, s, set } = Kit;
  const root = document.documentElement;
  const system = matchMedia('(prefers-color-scheme: dark)');
  const NAMES = { auto: '跟随系统', light: '浅色', dark: '深色' };
  let serial = 0;

  const preference = () => root.dataset.theme || 'auto';
  // 从跟随系统开始，先换到相反的颜色，再换回来，最后回到跟随系统。前两下都能看见页面变色。
  function nextPreference(now = preference()) {
    const same = system.matches ? 'dark' : 'light', other = system.matches ? 'light' : 'dark';
    return now === 'auto' ? other : now === other ? same : 'auto';
  }

  /* 三种图标是同一个圆变出来的。浅色是小圆加光芒，深色被咬掉一块成月牙，跟随系统是一半空一半实。
     样式按根元素上的 data-theme 决定停在哪一种，所以各处的按钮始终一致。 */
  function themeIcon() {
    const id = `theme-cut-${++serial}`;
    return s('svg', { class: 'theme-ico', width: 20, height: 20, viewBox: '0 0 20 20', 'aria-hidden': 'true' },
      s('mask', { id, maskUnits: 'userSpaceOnUse', x: 0, y: 0, width: 20, height: 20 },
        s('rect', { width: 20, height: 20, fill: '#fff' }),
        s('circle', { class: 'bite', cx: 10, cy: 10, r: 6.4, fill: '#000' }),
        s('path', { class: 'half', d: 'M10 4.6A5.4 5.4 0 0 0 10 15.4Z', fill: '#000' })),
      s('g', { mask: `url(#${id})` }, s('circle', { class: 'core', cx: 10, cy: 10, r: 7, fill: 'currentColor' })),
      s('g', { class: 'rays', stroke: 'currentColor', 'stroke-width': 1.6, 'stroke-linecap': 'round' },
        Array.from({ length: 8 }, (_, i) => s('path', { d: 'M10 1.9V3.6', transform: `rotate(${i * 45} 10 10)` }))));
  }
  const buttons = new Set();
  function syncButtons() {
    const now = preference(), label = `外观：${NAMES[now]}，点按换成${NAMES[nextPreference(now)]}`;
    for (const btn of buttons) set(btn, { 'aria-label': label, title: `外观：${NAMES[now]}` });
  }
  function themeButton(className, apply) {
    const btn = h('button', { type: 'button', class: `${className} theme-btn`, 'data-verb': 'theme', onclick: e => FlowTheme.change(e, apply) }, themeIcon());
    buttons.add(btn);
    syncButtons();
    return btn;
  }
  new MutationObserver(syncButtons).observe(root, { attributes: true, attributeFilter: ['data-theme'] });
  system.addEventListener('change', syncButtons);

  /* 「远程」菜单只留连接状态和两个操作，两页长得一样。 */
  const line = d => s('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' }, s('path', { d }));
  const LOCK = 'M4 7.2h8v5.6H4zM5.7 7.2V5.3a2.3 2.3 0 0 1 4.6 0v1.9';
  const SETTINGS = 'M2 4.8h6.2M12 4.8h2M2 11.2h2M7.8 11.2H14M10.1 2.9a1.9 1.9 0 1 1 0 3.8 1.9 1.9 0 0 1 0-3.8M5.9 9.3a1.9 1.9 0 1 1 0 3.8 1.9 1.9 0 0 1 0-3.8';
  const LEAVE = 'M6.5 2.8H3.4v10.4h3.1M10 5l3 3-3 3M13 8H6.8';
  function sessionMenu({ local = false, settings, logout, failure, forget }) {
    const item = (icon, label, props, cls = '') => h(props.href ? 'a' : 'button', { class: `session-item ${cls}`, role: 'menuitem', type: props.href ? null : 'button', ...props }, line(icon), label);
    return [
      h('div', { class: 'session-state' }, line(LOCK), local ? '只在本机访问' : '已通过 Tailscale 加密'),
      failure ? h('div', { class: 'session-fail', role: 'alert' }, failure, h('button', { type: 'button', role: 'menuitem', onclick: forget }, '只清除这个浏览器')) : null,
      item(SETTINGS, '远程访问设置', settings),
      item(LEAVE, '退出登录', { 'data-verb': 'link', ...logout }, 'is-leave'),
    ];
  }
  /* 看板用的按钮和菜单。其他页面有统一的浮层，只取菜单内容。 */
  function sessionButton(options) {
    const menu = h('div', { class: 'session-menu', role: 'menu', 'aria-label': '远程会话', hidden: true }, sessionMenu(options));
    const btn = h('button', { type: 'button', class: 'session-btn', 'aria-haspopup': 'menu', 'aria-expanded': 'false', onclick: () => toggle(!open) },
      '远程', s('svg', { width: 12, height: 12, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' }, s('path', { d: 'M4 6l4 4 4-4' })));
    const el = h('div', { class: 'session' }, btn, menu);
    const items = () => [...menu.querySelectorAll('[role=menuitem]')];
    let open = false, anim = null, wait = null;
    function toggle(next, back = true) {
      if (next === open) return;
      open = next;
      set(btn, { 'aria-expanded': String(open) });
      const from = anim ? getComputedStyle(menu) : null, start = from ? { opacity: from.opacity, transform: from.transform } : open ? { opacity: 0, transform: 'translateY(-5px)' } : { opacity: 1, transform: 'none' };
      anim?.cancel(); wait?.cancel();
      menu.hidden = false;
      menu.inert = !open;
      const ms = open ? 170 : 120, done = () => { anim?.cancel(); anim = wait = null; menu.hidden = !open; };
      if (Kit.still()) done();
      else {
        anim = Kit.animate(menu, [start, open ? { opacity: 1, transform: 'none' } : { opacity: 0, transform: 'translateY(-5px)' }], { duration: ms, easing: open ? 'cubic-bezier(.32,.16,.24,1)' : 'cubic-bezier(.4,0,1,1)', fill: 'forwards' });
        wait = Kit.motion.schedule(ms, done);
      }
      if (open) items()[0].focus({ preventScroll: true }); else if (back) btn.focus({ preventScroll: true });
    }
    el.addEventListener('keydown', e => {
      if (!open) return;
      if (e.key === 'Escape' || e.key === 'Tab') { if (e.key === 'Escape') e.preventDefault(); e.stopPropagation(); toggle(false); return; }
      const list = items(), at = list.indexOf(document.activeElement);
      const next = { ArrowDown: (at + 1) % list.length, ArrowUp: (at - 1 + list.length) % list.length, Home: 0, End: list.length - 1 }[e.key];
      if (next !== undefined) { e.preventDefault(); list[next].focus(); }
    });
    document.addEventListener('pointerdown', e => { if (open && el.isConnected && !el.contains(e.target)) toggle(false, false); }, true);
    return el;
  }
  return { themeButton, nextPreference, sessionMenu, sessionButton };
})();

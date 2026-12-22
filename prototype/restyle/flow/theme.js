/* 只截取旧配色，逐帧露出可操作的新页面。表单、图表与焦点始终属于原来的节点。 */
const FlowTheme = (() => {
  const root = document.documentElement;
  const system = matchMedia('(prefers-color-scheme: dark)');
  const resolve = theme => theme === 'auto' ? (system.matches ? 'dark' : 'light') : theme;
  const current = () => resolve(root.dataset.theme || 'auto');
  const controls = '.theme-btn,[data-demo-theme],[data-verb="theme"]';
  let sweep = null;

  // 一条封闭曲线画主体，另外两对曲线围出边缘细线。各帧顶点数量固定，浏览器负责帧间插值。
  function frames(x, y, dark) {
    const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    const step = Math.min(9, Math.max(4, radius * .006));
    const angle = Math.atan2(innerHeight / 2 - y, innerWidth / 2 - x);
    // 等角采样闭合样条，使用三次曲线避免在宽屏上看见折角。
    const count = 32;
    const rays = Array.from({ length: count }, (_, i) => {
      const a = 2 * Math.PI * i / count;
      const phase = a - angle;
      const spread = 1 + .088 * Math.sin(phase * 3) + .045 * Math.sin(phase * 5 + .7);
      return { x: Math.cos(a), y: Math.sin(a), spread, phase };
    });
    const coord = ([u,v]) => `${(x+u).toFixed(2)} ${(y+v).toFixed(2)}`;
    const handle = (a,b,c) => [a[0] + (b[0]-c[0])/6, a[1] + (b[1]-c[1])/6];
    return Array.from({ length: 9 }, (_, i) => {
      const t = i / 8;
      const base = radius * 1.18 * t;
      const wave = Math.sin(Math.PI * t);
      let path = `M-1 -1 H${innerWidth+1} V${innerHeight+1} H-1 Z`;
      for (const band of [0, .86, 1.04, 1.74, 1.83]) {
        const pts = rays.map(ray => {
          const bend = Math.sin(ray.phase * 4 + t * 4) * (dark ? 1 : -1);
          const r = base * ray.spread + step * wave * (bend * 4 + band * (1.65 + bend * .6));
          return [ray.x * r, ray.y * r];
        });
        path += `M${coord(pts[0])}`;
        for (let j = 0; j < count; j++) {
          const here = pts[j], next = pts[(j+1)%count];
          const a = handle(here, next, pts[(j+count-1)%count]);
          const b = handle(next, here, pts[(j+2)%count]);
          path += `C${coord(a)} ${coord(b)} ${coord(next)}`;
        }
        path += 'Z';
      }
      return { clipPath: `path(evenodd, "${path}")` };
    });
  }

  function finish() {
    const run = sweep;
    if (!run) return;
    sweep = null;
    run.animation?.cancel();
    run.transition?.skipTransition();
    delete root.dataset.themeSweep;
    delete root.dataset.liveTheme;
    if (run.applied !== run.request) {
      // 折返到底时旧画面已经盖回来，图标直接落位，不再从中间状态变一遍。
      root.dataset.themeSnap = '';
      run.apply(run.request);
      void root.offsetWidth;
      delete root.dataset.themeSnap;
    }
  }
  // 顶栏按钮不传 preference，在跟随系统、浅色、深色之间轮换。演示条传 'toggle'，只在明暗之间来回。
  function change(e, apply, preference) {
    const target = preference === 'toggle' ? ((sweep?.target || current()) === 'dark' ? 'light' : 'dark')
      : preference || FlowTopbar.nextPreference(sweep?.request);
    const next = resolve(target);
    const button = e.currentTarget;
    if (sweep && next === sweep.target) { sweep.request = target; return; }
    if (sweep && !sweep.animation) {
      sweep.request = target;
      finish();
      return;
    }
    if (sweep?.animation && sweep.animation.playState === 'running') {
      // 已在移动的分界沿原路折返，不能先把整页闪到终点再重播。
      sweep.request = target;
      sweep.target = next;
      root.dataset.themeSweep = next;
      sweep.animation.reverse();
      return;
    }
    finish();
    if (next === current() || Kit.still() || !document.startViewTransition ||
        !CSS.supports('clip-path', 'path(evenodd, "M0 0H1V1Z")')) {
      apply(target); return;
    }
    const rect = button.getBoundingClientRect();
    const x = e.pointerType && e.detail ? e.clientX : rect.left + rect.width / 2;
    const y = e.pointerType && e.detail ? e.clientY : rect.top + rect.height / 2;
    const run = { target: next, request: target, apply };
    FlowPanels.clear();
    sweep = run;
    root.dataset.themeSweep = next;
    const transition = run.transition = document.startViewTransition(() => {
      if (sweep !== run) return;
      // 切掉根元素的快照名，让浏览器在旧画面下对真实控件做点击命中测试。
      root.dataset.liveTheme = '';
      apply(target);
      run.applied = target;
    });
    transition.ready.then(() => {
      if (sweep !== run) return;
      const duration = Kit.motion.duration(innerWidth < 640 ? 555 : 690);
      if (!duration || !('pseudoElement' in KeyframeEffect.prototype)) return finish();
      run.animation = root.animate(frames(x, y, next === 'dark'), {
        pseudoElement: '::view-transition-old(root)', duration, fill: 'both',
        easing: 'cubic-bezier(.32,.13,.23,1)',
      });
      run.animation.onfinish = () => { if (sweep === run) finish(); };
    }).catch(() => { if (sweep === run) finish(); });
    const cleanup = () => { if (sweep === run) finish(); };
    transition.finished.then(cleanup, cleanup);
  }
  Kit.motion.onChange(() => { if (Kit.still()) finish(); });
  for (const event of ['pagehide','resize','popstate','wheel','touchmove','scroll']) {
    window.addEventListener(event, finish, { passive: true });
  }
  for (const event of ['pointerdown', 'keydown', 'click']) {
    document.addEventListener(event, e => {
      if (sweep && !e.target.closest?.(controls)) finish();
    }, true);
  }
  return { change, finish };
})();

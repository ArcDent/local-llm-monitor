/* 一个区域只保留最后一次过渡。先读当前可见高度，再改变内容；不缩放文字，不改业务提交时机。 */
const FlowChanges = (() => {
  const moving = new Map();
  const accents = new WeakMap();
  const curve = 'cubic-bezier(.32,.16,.24,1)';

  /* 全站只有两档时长：一次点击带动的变化都用 TURN_MS，切页用 PAGE_MS。
     同一次操作里的标记、内容、数字和高度因此同时开始、同时停下。 */
  const TURN_MS = 260, PAGE_MS = 380;

  function resize(box, change, ms = TURN_MS) {
    if (!box?.isConnected || Kit.still()) { change(); return; }
    const rect = box.getBoundingClientRect();
    const prior = moving.get(box);
    if (prior) prior.cancel();
    if (rect.top >= innerHeight && !prior) { change(); return; }
    const style = box.style;
    const { height, overflow, overflowAnchor } = style;
    // 测量时避免收短页面导致浏览器立刻把视口夹到新的页底。
    const y = window.scrollY;
    change();
    const target = box.getBoundingClientRect().height;
    if (Math.abs(rect.height - target) < .5) return;
    style.overflow = 'clip';
    style.overflowAnchor = 'none';
    style.height = `${rect.height}px`;
    if (window.scrollY < y && y - window.scrollY > 1) window.scrollTo(0, y);
    const finish = () => {
      moving.delete(box);
      Object.assign(style, { height, overflow, overflowAnchor });
    };
    const handle = Kit.tween(ms, t => {
      style.height = `${rect.height + (target - rect.height) * t}px`;
    }, finish, { ease: Kit.ease.flow });
    moving.set(box, { cancel() { handle.cancel(); finish(); } });
  }

  function appear(el, dx = 0, dy = 5, ms = TURN_MS) {
    if (!el?.isConnected || Kit.still() || el.hidden) return;
    const prev = accents.get(el);
    const cs = getComputedStyle(el);
    const mid = prev && cs.transform !== 'none';
    const start = mid ? { opacity: cs.opacity, transform: cs.transform }
      : { opacity: .3, transform: `translate(${dx}px,${dy}px)` };
    prev?.cancel();
    accents.set(el, Kit.animate(el, [start, { opacity: 1, transform: 'none' }], { duration: ms, easing: curve }));
  }

  // 新内容要占用别人刚让出的位置时用这个：先等旧内容让开，再显出来，停下的时刻不变。
  function arrive(el, dx = 0, dy = -10, wait = .4) {
    if (!el?.isConnected || Kit.still()) return;
    appear(el, dx, dy);
    Kit.animate(el, [{ opacity: 0 }, { opacity: 0, offset: wait }, { opacity: 1 }], { duration: TURN_MS, easing: 'linear' });
  }

  /* 目录和内容一起切换。旧内容跟着标记离开，新内容从同一方向进来，和标记同一帧到位。
     标记用同样的时长和曲线（Kit.glider 的 duration 传 TURN_MS），两边的进度始终相等。 */
  function pager(panes) {
    const live = new Map();
    let run = null, goal = null;
    const all = () => [...panes.values()];
    function paint(pane, row, at) {
      live.set(pane, at);
      pane.style.opacity = at.o.toFixed(3);
      pane.style.transform = `translate(${(row ? at.d : 0).toFixed(2)}px,${((row ? 0 : at.d) + at.hold).toFixed(2)}px)`;
    }
    function settle() {
      for (const pane of all()) {
        pane.hidden = pane !== goal;
        pane.inert = false;
        pane.classList.remove('is-leaving');
        pane.style.opacity = pane.style.transform = '';
      }
      live.clear();
      run = null;
    }
    // dir 是标记移动的方向；lead 启动标记，和内容从同一刻起算；relayout 里可以滚动页面，旧内容会停在原来的屏幕位置；follow 跟着同一进度走。
    function show(id, { dir = 0, row = false, immediate = false, lead, relayout, follow } = {}) {
      const next = panes.get(id);
      const was = new Map(all().filter(pane => !pane.hidden).map(pane => [pane, live.get(pane) || { o: 1, d: 0, hold: 0 }]));
      if (next === goal && (run || was.has(next)) && !immediate) return;
      run?.cancel();
      run = null;
      goal = next;
      if (immediate || !dir || Kit.still()) { settle(); relayout?.(); follow?.(1); lead?.(); return; }
      const tops = new Map([...was.keys()].map(pane => [pane, pane.getBoundingClientRect().top]));
      for (const pane of all()) {
        const leaving = pane !== next && was.has(pane);
        pane.hidden = pane !== next && !leaving;
        pane.inert = leaving;
        pane.classList.toggle('is-leaving', leaving);
      }
      relayout?.();
      for (const [pane, at] of was) at.hold += tops.get(pane) - pane.getBoundingClientRect().top;
      // 横向位移不超过窄屏的页边距，免得撑出横向滚动。先退字再进字，两组文字不叠在一起。
      const shift = dir * (row ? 16 : 24), start = was.get(next) || { o: 0, d: -shift, hold: 0 }, gate = start.o ? 0 : .3;
      const frame = p => {
        const q = Kit.ease.flow(p);
        for (const [pane, at] of was) if (pane !== next) paint(pane, row, { o: at.o * (1 - Kit.clamp(p / .36, 0, 1)), d: at.d + shift * q, hold: at.hold });
        paint(next, row, { o: start.o + (1 - start.o) * Kit.clamp((p - gate) / (.85 - gate), 0, 1), d: start.d * (1 - q), hold: start.hold * (1 - q) });
        follow?.(q);
      };
      frame(0);
      lead?.();
      run = Kit.tween(TURN_MS, frame, settle, { ease: Kit.ease.linear });
    }
    return { show, destroy() { run?.cancel(); } };
  }

  /* 换位：先记住每一项的屏幕位置，换完再从原位平移过去，不缩放文字。
     items 返回 [名称, 元素]，内容整体重建后按名称对上新的元素。 */
  function move(items, change) {
    if (Kit.still()) { change(); return; }
    const before = new Map(items().map(([key, el]) => [key, el.getBoundingClientRect()]));
    for (const [, el] of items()) accents.get(el)?.cancel();
    change();
    for (const [key, el] of items()) {
      const a = before.get(key), b = el.getBoundingClientRect();
      if (!a || !a.width || !b.width) continue;
      const dx = a.left - b.left, dy = a.top - b.top;
      if (Math.abs(dx) + Math.abs(dy) < .5) continue;
      accents.set(el, Kit.animate(el, [{ transform: `translate(${dx}px,${dy}px)` }, { transform: 'none' }], { duration: TURN_MS, easing: curve }));
    }
  }

  /* 要删掉的内容先在原位留一份不能操作的影子，淡完再撤，其余内容同时补位。dy 让影子朝去向挪一小段。 */
  function fade(el, dy = 0) {
    if (!el?.isConnected || Kit.still()) return;
    const r = el.getBoundingClientRect();
    if (!r.width || r.bottom < 0 || r.top > innerHeight) return;
    const ghost = el.cloneNode(true), cs = getComputedStyle(el);
    for (const node of [ghost, ...ghost.querySelectorAll('[id]')]) node.removeAttribute('id');
    ghost.inert = true;
    ghost.setAttribute('aria-hidden', 'true');
    ghost.dataset.fading = '';
    Object.assign(ghost.style, { position: 'fixed', left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`,
      margin: 0, zIndex: 5, pointerEvents: 'none', font: cs.font, color: cs.color, display: cs.display, gridTemplateColumns: cs.gridTemplateColumns });
    document.body.append(ghost);
    Kit.animate(ghost, [{ opacity: 1, transform: 'none' }, { opacity: 0, transform: `translateY(${dy}px)` }], { duration: TURN_MS * .4, easing: 'cubic-bezier(.4,0,1,1)', fill: 'forwards' });
    Kit.motion.schedule(TURN_MS * .4, () => ghost.remove());
  }

  // 在行内切换操作组，不复制上一组文字。取消一点击就还焦，旧确认不能被二次触发。
  function replaceActions(slot, next) {
    const hadActions = !!slot.firstElementChild;
    const before = slot.closest('.page-head');
    if (before && hadActions) resize(before, () => slot.replaceChildren(next));
    else slot.replaceChildren(next);
    if (hadActions) appear(next, next.matches('.inline-confirm') ? 8 : -8, 0);
  }

  function clear() {
    for (const entry of moving.values()) entry.cancel();
  }
  window.addEventListener('resize', clear);
  window.addEventListener('pagehide', clear);
  // Tab 移入新内容时先解除裁剪，避免焦点环被挡住。
  document.addEventListener('focusin', e => {
    for (const [box, entry] of moving) {
      if (box.contains(e.target) && e.target.getBoundingClientRect().bottom > box.getBoundingClientRect().bottom) {
        // 让同一轮点击先完成。只在键盘焦点确实停在裁剪区时解除高度限制。
        requestAnimationFrame(() => {
          if (document.activeElement === e.target && moving.get(box) === entry) entry.cancel();
        });
      }
    }
  });
  return { resize, appear, arrive, move, fade, pager, TURN_MS, PAGE_MS, replaceActions, clear };
})();

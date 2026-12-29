// node prototype/mobile/tests/verify.mjs，设置 SHOTS_DIR 另存审阅图。
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { startTest, openPage } from '../../tests/browser.mjs';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const themes = ['light', 'dark'], widths = [360, 390, 430], scales = [1, 1.3];
const assert = (ok, why) => { if (!ok) throw Error(why); };
const css = fs.readFileSync(path.join(root, 'mobile/style.css'), 'utf8');
function contrast() {
  const lum = rgb => {
    const [r, g, b] = rgb.map(v => v / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
    return .2126 * r + .7152 * g + .0722 * b + .05;
  };
  const mix = (a, b, p) => a.map((v, i) => v + (b[i] - v) * p);
  const ratio = (a, b) => Math.max(lum(a) / lum(b), lum(b) / lum(a));
  let min = Infinity, checked = 0;
  for (const theme of themes) {
    const dark = theme === 'dark';
    const color = name => {
      const m = css.match(new RegExp(`--${name}: light-dark\\(#(\\w+), #(\\w+)\\)`));
      return m[dark ? 2 : 1].match(/../g).map(v => parseInt(v, 16));
    };
    const S = color('surface'), W = color('well'), G = color('page'), ink = color('ink'), soft = color('soft');
    const k = dark ? .1 : .08;
    for (let i = 1; i <= 12; i++) {
      const c = color('c' + i), f = mix(S, c, k), off = mix(W, c, k);
      const states = [[mix(S, c, .1), S, S], [f, f, S], [G, G, G], [W, W, W], [off, off, W]];
      for (const state of states) for (const next of states) for (const t of [0, .5, 1]) {
        const [a, b, n] = state.map((v, j) => mix(v, next[j], t));
        for (const p of [0, .25, .8, 1]) for (const x of [0, 10, 20, 30]) {
          const bg = mix(mix(a, b, Math.min(1, x / 20)), mix(n, ink, dark ? .055 : .042), p);
          const r = ratio(soft, bg); min = Math.min(min, r); checked++;
          assert(r >= 4.97 && ratio(ink, bg) >= 4.5, `${theme} c${i} x=${x} t=${t} p=${p} 文字对比度 ${r}`);
        }
      }
      for (const bg of [S, W, G, mix(S, c, .1)]) assert(ratio(color('control-line'), bg) >= 3.11, `${theme} c${i} 可操作描边不足 3.11`);
    }
    for (const [a, b] of [['on-primary', 'ink'], ['on-danger', 'bad'], ['accent', 'surface'], ['soft', 'well'], ['muted', 'surface'], ...['good', 'accent', 'bad', 'warn', 'neutral'].map(k => [k === 'neutral' ? 'ink' : k === 'accent' ? k : k + '-fg', `badge-${k}-bg`])]) {
      const r = ratio(color(a), color(b)); assert(r >= 4.5, `${theme} ${a}/${b} 文字对比度 ${r}`);
    }
  }
  console.log(`第三层配色：24 组，${checked} 个采样点，soft 最低 ${min}`);
}

// 这些函数在隔离的浏览器页面执行。仅输出状态、坐标与数值，不打印输入内容。
function helpers() {
  const phone = document.querySelector('#phone'), S = App.S;
  const shown = el => !!el && !el.closest('.rest,[hidden],[inert],div[aria-hidden=true]') && el.getBoundingClientRect().width > 0;
  const all = (q, el = phone) => [...el.querySelectorAll(q)].filter(shown);
  const one = (q, el) => all(q, el)[0];
  const rect = el => el.getBoundingClientRect();
  let events = [], count = 0, options = {}, pointer = 0;
  const ok = (result, label, actual = '') => {
    count++;
    if (!result) throw Error(JSON.stringify({ scene: S.scene, width: S.w, fs: S.fs, theme: S.theme, events, time: performance.now(), expected: label, actual }));
  };
  const near = (a, b, message, epsilon = .01) => ok(Math.abs(a - b) <= epsilon, `${message} 应为 ${b} ±${epsilon}`, a);
  const reset = (id, extra = {}) => { events = []; Clock.reset(id, { ...options, ...extra }); };
  const at = t => { events.push(t); Clock.advanceTo(t); };
  const tick = ms => at(performance.now() + ms);
  const inject = (type, fields = {}) => { events.push(type); Clock.inject({ type, ...fields }); };
  const spot = el => {
    ok(!!el, '目标存在');
    const layer = el.closest('.layer,.menu');
    if (layer) {
      layer.scrollTop += rect(el).top - rect(layer).top - (layer.clientHeight - rect(el).height) / 2;
      const dock = one('.dock');
      if (dock && rect(el).bottom > rect(dock).top - 8) layer.scrollTop += rect(el).bottom - rect(dock).top + 8;
    }
    const r = rect(el), x = r.left + r.width / 2, y = r.top + r.height / 2, hit = document.elementFromPoint(x, y);
    ok(hit && el.contains(hit), '控件或其子元素命中 ' + el.className, hit?.className);
    return { x, y };
  };
  const find = text => all('button').find(b => b.textContent === text || b.getAttribute('aria-label') === text);
  const tap = el => {
    if (typeof el === 'string') el = find(el) || one(el);
    ok(!!el && !el.disabled, '可用按钮', el?.className); events.push(el.className); el.click();
  };
  const input = (el, value) => { el.value = value; el.dispatchEvent(new Event('input', { bubbles: true })); };
  function down(el, point = spot(el), pointerType = 'touch') {
    const id = ++pointer; events.push('按下 ' + el.className);
    const fire = (type, dx = 0, dy = 0) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: id, pointerType, button: 0, detail: 1, clientX: point.x + dx, clientY: point.y + dy }));
    fire('pointerdown');
    return { move: (x, y) => fire('pointermove', x, y), cancel: () => fire('pointercancel'), up: (x = 0, y = 0) => { fire('pointerup', x, y); fire('lostpointercapture'); fire('click', x, y); } };
  }
  const state = () => Clock.snapshot();
  const progress = (el, k = '--p') => +el.style.getPropertyValue(k);
  const raw = (el, k) => el.style.getPropertyValue(k).match(/[\d.]+/g).map(Number);
  const rgb = k => { const el = document.createElement('i'); phone.append(el); el.style.color = `var(--${k})`; const v = getComputedStyle(el).color.match(/[\d.]+/g).map(Number); el.remove(); return v; };
  function staticLayout({ w, fs, theme }) {
    options = { w, fs, theme, motion: 'off' };
    const bad = /手机端|移动端|本机|主机|服务器|节点|部署|网关|代理|undefined|NaN|object Object/;
    const overlap = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > .01 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > .01;
    function checkBar(group) {
      const box = rect(group), screen = rect(phone), buttons = all('button', group);
      ok(box.left >= screen.left + 19.99 && box.right <= screen.right - 19.99 && group.scrollWidth <= group.clientWidth && !bad.test(group.textContent), '操作条无溢出或异常文案');
      near(buttons.length, 2, '两个操作热区');
      for (const b of buttons) {
        const r = rect(b), min = b.matches('.btn') ? 48 : 44;
        ok(r.width >= min && r.height >= min && r.left >= box.left && r.right <= box.right && r.top >= box.top && r.bottom <= box.bottom, '操作条热区完整', [r.width, r.height]);
      }
      ok(!overlap(...buttons.map(rect)), '操作条按钮不重叠');
    }
    for (const { id } of Data.SCENES) {
      reset(id); const layer = one('.layer'), box = rect(phone);
      ok(layer && layer.scrollWidth <= layer.clientWidth && phone.scrollWidth <= phone.clientWidth, '无横向溢出', layer?.scrollWidth);
      ok(!bad.test(phone.textContent), '无禁用词及异常值');
      for (const el of all('button,b,span,li,input,select,h1,h2,p,dd,pre,small')) {
        const r = rect(el); ok(r.left >= box.left - .5 && r.right <= box.right + .5, '未超出屏幕 ' + el.className, [r.left - box.left, r.right - box.right]);
      }
      const buttons = all('button,input,select');
      for (const el of buttons) {
        const r = rect(el), large = el.matches('.btn,input,select,.tabs button,.seg-bar button');
        ok(r.width >= (large ? 48 : 44) && r.height >= (large ? 48 : 44), '最小热区 ' + el.className, [r.width, r.height]);
        if (el.matches('[aria-haspopup]')) ok(!!el.querySelector('[data-icon=menu],[data-icon=more]'), '菜单图标');
        if (el.matches('[aria-expanded]') && !el.matches('.pill[data-op]')) ok(!!el.querySelector('[data-icon=down]'), '开口箭头 ' + el.className);
        if (el.matches('[role=radio],[role=checkbox]')) ok(!!el.querySelector('.radio-dot,.checkbox'), '单选或复选标志');
        if (el.matches('.inst-open,.task-strip,.li.go[data-row]')) ok(!!el.querySelector('[data-icon=right]'), '跳转箭头');
        if (el.matches('.icon')) near(parseFloat(getComputedStyle(el, '::before').width) + 2 * parseFloat(getComputedStyle(el, '::before').borderLeftWidth), 36, '图标按钮可见宽');
        ok(!el.querySelector('button,input,select'), '不嵌套热区');
      }
      for (const group of [layer, one('.dock')].filter(Boolean)) {
        const items = buttons.filter(b => group.contains(b)).map(el => [el, rect(el)]);
        for (const [i, [el, a]] of items.entries()) for (const [other, b] of items.slice(i + 1)) ok(!overlap(a, b), '相邻热区无交集', [el.className, other.className]);
      }
      ok(!one('button.badge,.badge [data-icon=right],.badge button') && all('[data-submit]').length <= 1, '展示徽章无入口，提交组唯一');
      if (one('.mh')) {
        const head = one('.mh');
        ok(!head.querySelector('.mh-route,.addrs,.fold-box') && !head.textContent.includes('连接方式') && one('.mh-name') && one('.fresh'), '页头只留机器和新鲜度');
        near(rect(head).height, rect(one('.mh-top')).height, '移除地址行不留空位');
      }
      if (one('.look')) {
        const look = one('.look'), icon = rect(one('.look .theme-ico')), r = rect(look), frame = getComputedStyle(look, '::before');
        ok(look.matches('.icon:not(.pill)') && !look.textContent && look.dataset.look === theme && /^外观：.+，点一下换成.+$/.test(look.ariaLabel), '外观仅图标，标签保留两种状态');
        near(r.width, 44, '外观宽'); near(r.height, 44, '外观高'); near(parseFloat(frame.borderRadius), 8, '外观可见框圆角');
        near(parseFloat(frame.height) + 2 * parseFloat(frame.borderTopWidth), 36, '外观可见框高度');
        ok(icon.width >= 18 && icon.width <= 20 && icon.width === icon.height && getComputedStyle(one('.theme-ico')).overflow === 'visible', '外观图标保留光芒');
        near(icon.left + icon.width / 2, r.left + 22, '图标水平居中'); near(icon.top + icon.height / 2, r.top + 22, '图标垂直居中');
      }
      if (id === 'settings') near(all('[data-step="1"] .right').filter((el, i) => el.textContent === ['经局域网', '经 Tailscale', '经域名'][i]).length, 3, '每台显示各自的连接方式');
      if (id === 'box') ok(one('.box-route').textContent === '连接方式 · 经局域网' && one('.box-route + .addrs') && !one('.box-route button') && all('.addr-open').length === 3, '摘要下直接列出全部地址');
      const rail = one('.model-rail');
      if (rail) {
        const R = (fs === 1 ? [72, 76, 80] : [78, 80, 82])[[360, 390, 430].indexOf(w)];
        near(rect(rail).width, R, '筛选栏宽'); near(rect(rail).top, rect(one('.stream-main')).top, '组名与画布顶部齐平');
        for (const b of all('.mblock')) { near(rect(b).height, fs === 1 ? 48 : 56, '模型按钮高'); near(parseFloat(getComputedStyle(b, '::before').width), 3, '色条宽'); }
      }
      for (const grid of all('.mgrid')) {
        const pair = all('.mcell', grid);
        for (const el of pair) near(rect(el.querySelector('.spark')).height, 30, '迷你折线高度');
        if (pair.length === 2 && grid.dataset.grade !== '3') for (let i = 0; i < 4; i++)near(rect(pair[0].children[i]).top, rect(pair[1].children[i]).top, '四层对齐');
      }
      if (one('.about')) near(rect(one('.about .pill')).width, fs === 1 ? 100 : 116, '检查更新定宽');
      if (one('.up-load')) { near(rect(one('.cancel-slot')).width, 44, '取消槽'); near(rect(one('.up-state')).width, fs === 1 ? 54 : 71, '状态槽'); ok(rect(one('.up-load .pour')).width >= 96, '进度最小宽'); }
      if (one('.diff') && fs > 1) ok(rect(one('.diff p span')).width >= 55, '差异标签宽');
      if (id === 'daily') {
        ok(all('.mcell').length === 6 && all('.mblock').length === 3, '日常模型与六项指标');
        near(rect(rail).height, fs === 1 ? 178 : 207, '三模型高');
        for (const row of all('.inst')) {
          const body = row.querySelector('.inst-body'), open = row.querySelector('.inst-open'), arrow = open.querySelector('svg[data-icon=right]');
          ok(row.classList.contains('stacked') === (fs > 1), '整表分区'); ok(rect(body).width >= 176, '正文净宽');
          near(rect(arrow).top + 8, rect(open).top + rect(open).height / 2, '详情箭头居中');
        }
        spot(one('.mblock')); tap('.mblock'); ok(one('.focus-pill') && all('.mblock.dim').length === 2, '聚焦与清除'); tap('.focus-pill');
        const row = one('.inst'), stop = row.querySelector('[data-op=stop]'); spot(stop); const r = rect(row);
        down(stop, { x: rect(stop).left + 10, y: rect(stop).top + 10 }).up();
        near(rect(row).top, r.top, '静止模式行不移动', 0); near(rect(row).height, r.height, '静止模式行不改高', 0);
        checkBar(one('.dock .sure')); tap('取消');
      }
      if (id === 'entry' || id === 'autostart') {
        ok(!one('.dock') && !one('[data-submit]') && !phone.querySelector('.inline-save'), '无改动时收起保存条');
        tap('.sub [role=switch]'); checkBar(one('.dock .save-dock'));
        layer.scrollTop = 1e6;
        ok(all('button,li,p,span,dd,input', layer).every(el => rect(el).bottom <= rect(one('.dock')).top + .5), '保存条不遮最后一行');
        inject('viewport', { height: 160 }); checkBar(one('.inline-bar .save-dock'));
        ok(!one('.dock') && all('[data-submit]').length === 1, '小视口页末唯一提交组');
        inject('viewport', { height: null }); tick(80); tap('放弃');
      }
      if (id === 'four') { tap('.mblock-pack'); ok(all('.rm-row').length === 4 && one('.menu').textContent.includes('显存占用'), '菜单明细'); inject('back'); }
      if (id === 'empty' || id === 'history') ok(!rail && !!one('.stream-canvas') === (id === 'history'), '零运行中形态');
      if (id === 'waiting') ok(one('.waiting') && one('.mblock').textContent.includes('不可用'), '等待采样且吞吐未知');
      if (id === 'readonly') ok(!!find('以只读权限绑定'), '只读核对');
      if (id === 'operate_key') ok(!one('.ops-quick') && one('[data-row=launch]'), '弱权限说明页');
      layer.scrollTop = 1e6;
      const dock = one('.dock');
      if (dock) { const bottom = Math.max(...all('button,li,p,span,dd,input', layer).map(el => rect(el).bottom)); ok(bottom <= rect(dock).top + .5, '最后一行无遮挡', bottom - rect(dock).top); }
      ok(!state().native && !state().running, '静止布局无遗留动画');
    }
    options = {}; return Data.SCENES.length;
  }
  function A() {
    for (const ms of [30, 50, 90, 99, 100, 101, 160]) {
      reset('daily'); const b = one('.mblock'), g = down(b); at(ms);
      if (ms <= 100) near(progress(b), 0, '等待期不闪'); else ok(progress(b) > 0, '开始按压');
      g.up(); ok(S.focusModel === 'chatbot', '有效点击当帧执行'); let max = progress(b);
      for (let i = 0; i < 15; i++) { Clock.frame(); max = Math.max(max, progress(b)); }
      ok(max >= .8, '真实补足帧', max); near(progress(b), 0, '释放结束');
    }
    for (const ms of [40, 60, 99, 101, 140]) {
      reset('daily'); const b = one('.mblock'), g = down(b); at(ms); g.move(0, 9); g.move(0, 0); g.up();
      if (ms < 100) near(progress(b), 0, '等待期滚动不闪'); tick(60); near(progress(b), 0, '取消清零'); ok(!S.focusModel, '滑回不恢复');
    }
    for (const [id, q] of [['daily', '.inst-open'], ['four', '.mblock-pack'], ['settings', '.about .pill'], ['recovered', '.past .pill'], ['autostart', '.auto-row:last-child .icon']]) {
      reset(id); const b = one(q), g = down(b); tick(30); g.up(); Clock.frame(3); near(progress(b), 0, '旧入口不补足 ' + q);
    }
    reset('daily'); const b = one('.mblock'); down(b).up(); Clock.frame(4); const g = down(b, spot(b), 'mouse'); Clock.frame(5); near(progress(b), 1, '再次按住'); g.cancel(); tick(60); near(progress(b), 0, '取消');
  }
  function B() {
    reset('daily'); const b = one('.mblock'), g = down(b); at(30); g.up();
    const S0 = rgb('surface'), c = rgb('c1'), wash = rgb('wash'), mix = (a, b, t) => a * (1 - t) + b * t;
    for (let i = 0; i < 12; i++) {
      Clock.frame(); const q = Motion.ease.flow(Math.min(1, (performance.now() - 30) / 180));
      for (const [k, start] of [['--rail-a', .1], ['--rail-b', 0]]) raw(b, k).forEach((v, j) => near(v, mix(mix(S0[j], c[j], mix(start, .08, q)), mix(S0[j], wash[j], wash[3]), progress(b)), '单层色标', .002));
    }
    tap('.mblock.dim'); tick(72); for (const path of all('.mblock path')) near(+path.style.strokeDashoffset, 1, '折角交接'); tick(108);
    inject('offline'); tick(180); ok(!!S.focusModel && one('.mblock.on'), '离线不清聚焦');
    inject('offline', { value: false }); inject('models', { running: 4 }); tick(104); ok(one('.mblock-pack'), '拼块接替'); tick(156); near(rect(one('.model-rail')).height, 108, '四模型高');
    for (const n of [6, 7, 6, 7]) { inject('models', { running: n }); tick(260); ok(all('.pack-tile').length === 6 && !!one('.pack-tile.more') === (n === 7), '拼块数量'); }
    tap('.mblock-pack'); tick(170); tap(all('.rm-pick').at(-1)); tick(180); ok(all('.pack-tile')[4].dataset.id === S.focusModel, '第五格保留聚焦');
    tap('.mblock-pack'); tick(170); inject('models', { running: 3 }); ok(state().phase === 'exiting' && !S.focusModel, '菜单退出并解除失效聚焦'); tick(120); ok(state().phase === 'unmounted', '菜单卸载'); tick(140); near(rect(one('.model-rail')).height, 178, '恢复高度');
    for (const recorded of [9, 8, 9]) { inject('models', { running: 3, recorded }); tick(260); ok(!!one('.sum') === (recorded > 8), '有效采样分界'); }
    inject('models', { running: 0, recorded: 3 }); tick(260); near(rect(one('.stream-main')).width, 370, '历史全宽含左出血');
    inject('models', { running: 0 }); tick(260); ok(!one('.stream-wrap'), '无历史收起');
    inject('models', { running: 1, recorded: 0 }); tick(260); ok(one('.waiting') && one('.mblock'), '等待采样保留筛选');
  }
  function C() {
    reset('daily'); tap('选择指标'); tick(260); tap('全选 13'); tick(260); tap('完成'); tick(260);
    const cells = all('.mcell'); near(cells.length, 13, '全部指标'); tap(cells[0]); tick(260);
    const checkCenter = () => {
      const line = one('.connector'), b = rect(one('.mcell.on'));
      near((rect(line).left + 1) * devicePixelRatio, (b.left + b.width / 2) * devicePixelRatio, '连接线中心', 1);
      near(rect(line).height, 8, '连接线长度'); near(rect(one('.mexp-plot svg')).height, 84, '详图高度');
    };
    checkCenter(); tap(cells[1]);
    for (const t of [103, 104, 105]) {
      tick(t === 103 ? 103 : 1); const box = one('.mexp-fold .swap'), op = [...box.children].map(el => +el.style.opacity);
      ok(rect(box).height > 8 && op.filter(v => v > 0).length === (t === 104 ? 0 : 1), '连接线唯一且不归零', op);
    }
    tick(155); checkCenter(); tap(cells[12]); tick(260); checkCenter();
    tap('.mblock'); tick(180); near(all('.spark g').filter(g => +g.style.opacity > 0).length, 8, '实例指标仅八项');
    ok(all('.scope').map(el => el.textContent).includes('整机'), '内存口径');
    tap('选择指标'); tick(260); tap('全部隐藏'); tick(260); ok(!one('.mcell') && !one('.mexp') && one('.range-seg') && one('.focus-pill'), '全隐藏保留筛选');
    reset('daily', { w: 360, fs: 1.3 }); const grid = one('.mgrid');
    const measure = document.createElement('canvas').getContext('2d');
    const width = (text, size, weight) => { measure.font = `${weight} ${size * 1.3}px Hanken`; return measure.measureText(text).width; };
    const samples = [4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map(n => Number('1'.repeat(n)));
    const fits = n => width(`28–${n}`, 18, 480);
    const unit = samples.find(n => fits(n) <= 136 && fits(n) + 4 + width('tok/s', 12, 450) > 136);
    const split = samples.find(n => fits(n) > 136 && width(String(n), 18, 480) < 136);
    const full = samples.find(n => width(String(n), 18, 480) > 136);
    ok(unit && split && full, '实际字体可构造三种超宽边界');
    for (const [speed, expected] of [[unit, 1], [split, 2], [full, 3], [45, 3], [46, 0]]) {
      inject('sample', { id: 'chatbot', patch: { speed } }); tick(260); near(+grid.dataset.grade, expected, '读数分档与两次缩高');
    }
  }
  function D() {
    const confirmed = () => {
      const dock = one('.dock'), sure = one('.dock .sure[role=alertdialog]');
      ok(sure && !one('.inst-ask') && one('.sure .btn.final') && find('取消'), '悬浮栏承接启停确认');
      near(rect(dock).width, S.w - 40, '确认条全宽'); near(parseFloat(dock.style.borderRadius), 18, '确认条圆角');
      ok(rect(sure).top >= rect(dock).top && rect(sure).bottom <= rect(dock).bottom && rect(dock).bottom <= rect(phone).bottom - 8, '确认条完整可见');
      spot(one('.sure .btn.final')); spot(find('取消'));
    };
    const tabs = () => {
      ok(!S.ask && !one('.is-asking') && !phone.querySelector('.dock .sure,.dock .ghost') && all('.dock .tabs button').length === 4, '恢复四格导航，无旧确认');
      near(rect(one('.dock')).width, 312, '导航栏宽');
    };
    for (const event of ['alert', 'reorder', 'sample', 'permission', 'delete']) {
      reset('daily'); const b = one('[data-op=restart]'), g = down(b), r = rect(b);
      const valid = ['alert', 'reorder'].includes(event);
      inject(event, { id: 'chatbot', patch: { state: 'failed' }, key: 'read' }); Clock.frame(10);
      near(rect(b).top, r.top, '按住不移标'); near(rect(b).left, r.left, '横坐标不变'); g.up(); tick(260);
      ok(!!S.ask === valid, '重核权限、对象与动作', event);
      if (valid) confirmed();
    }
    for (const fs of [1, 1.3]) for (const op of ['restart', 'stop', 'abort']) {
      reset('daily', { w: 360, fs });
      if (op === 'abort') { inject('sample', { id: 'chatbot', patch: { state: 'starting', startAt: Data.now(), proc: 0 } }); tick(260); }
      const row = one('.inst'), b = one(`[data-op=${op}]`), dock = one('.dock'), g = down(b);
      const r = rect(row), bt = rect(b).top, from = rect(dock); g.up();
      ok(S.ask?.what === op && row === one('.is-asking') && one('.dock') === dock, '确认不换行和悬浮栏外壳');
      const inner = dock.firstElementChild, final = inner.querySelector('.btn.final');
      for (const dt of [0, 40, 63, 1, 26, 60, 69, 1]) {
        tick(dt); const time = performance.now() - (op === 'abort' ? 260 : 0), q = Motion.ease.flow(time / 260);
        ok(b.isConnected && row.contains(b) && !row.querySelector('.inst-ask'), '原按钮一直在行内');
        near(rect(row).top, r.top, '行顶零跳动', 0); near(rect(row).height, r.height, '行高不变', 0); near(rect(b).top, bt, '启停按钮原地不动', 0);
        near(rect(dock).bottom, from.bottom, '悬浮栏底边固定'); near(rect(dock).width, 312 + 8 * q, '260ms 宽度插值', .03);
        near(rect(dock).height, from.height + (inner.firstElementChild.offsetHeight + 2 - from.height) * q, '260ms 高度插值', .03);
        near(parseFloat(dock.style.borderRadius), 18 + ((48 + 16 * fs) / 2 - 18) * (1 - q), '260ms 圆角插值');
        ok(inner.inert === (time < 104), '透明期锁定新按钮');
        if (time < 104) { final.click(); ok(!S.doing.chatbot && S.ask?.what === op, '透明期不能确认'); }
      }
      confirmed(); ok(one('.sure').textContent.includes('chatbot') && (op === 'abort' || one('.sure p').textContent.includes('2 个请求')), '说明实例与请求影响');
      if (op === 'stop') { tap('确认停止'); ok(S.doing.chatbot === 'check', '同步核对锁'); }
      else if (op === 'abort') inject('back'); else tap('取消');
      tick(130); near(rect(dock).width, 320 - 8 * Motion.ease.flow(.5), '缩回导航不中断', .03); tick(130); tabs();
    }
    reset('daily'); const old = one('[data-op=stop]'), hold = down(old), heldRow = old.closest('.inst'), y = rect(heldRow).top;
    old.remove(); Clock.frame(); near(rect(heldRow).top, y, '子按钮卸载改用行顶锚点', 0); heldRow.querySelector('.inst-ops').append(old); hold.cancel();
    reset('daily'); tap('[data-op=restart]'); tick(260); tap('[data-inst=coder] [data-op=stop]');
    ok(one('.is-asking').dataset.inst === 'coder' && all('.is-asking').length === 1 && phone.querySelector('.dock .ghost[inert]'), '交接时只标识新行');
    tick(103); ok(!one('.sure .btn.final'), '新实例确认仍锁定'); tick(157); confirmed();
    ok(one('.sure').textContent.includes('coder') && find('确认停止') && !find('确认重启'), '交接到新实例和动作');
    inject('offline'); tick(260); tabs();
    reset('alerts'); tap('[data-op=restart]'); tick(80); inject('machine', { index: 1 }); tick(380); tabs();
    reset('daily'); tap('[data-op=stop]'); tick(260); App.switchTab('gpu'); tick(380); tabs();
    reset('detail'); tap('停止'); tick(260); confirmed(); tap('配置与修订'); tick(260);
    ok(!S.ask && !one('.sure') && one('.dock .acts'), '详情切换分段清理确认');
    for (const dx of [109, 110, 111, -111]) {
      reset('recovered'); const row = one('[data-past]'), g = down(row); g.move(dx, 0); g.up(dx, 0); tick(260);
      near(S.machines[0].recent.length, Math.abs(dx) > 110 ? 0 : 1, '划掉边界');
    }
    reset('recent'); tap('.past-line'); tick(260); tap('.past .pill'); tick(260); near(S.machines[0].recent.length, 2, '按钮单次隐藏');
  }
  function E() {
    reset('daily'); tap('24h'); tick(90); const mask = one('.range-seg').querySelector('.range-mask'), clip = mask.style.clipPath;
    tap('1h'); ok(one('.range-seg').querySelector('.range-mask').style.clipPath === clip, '滑移打断连续'); tick(260);
    ok(!one('.range-seg').querySelector('.range-mask'), '静止无副本');
    reset('daily'); for (const v of ['1h', '24h', '1h']) { tap(v); tick(50); }
    const ts = new Date(2026, 11, 28, 0, 6).getTime(); inject('range', { request: 3, ts }); inject('range', { request: 1, ts: ts + 99999 });
    ok(state().ts === ts && S.history.request === 3, '旧响应不得覆盖同值新请求'); tap('1h'); near(S.request, 3, '同项不重拉');
    tap('24h'); tick(100); inject('offline'); ok(!one('.range-seg').querySelector('.range-mask') && all('.range-seg button:disabled').length === 2, '断线立即锁定');
    tick(260); ok(one('.stream-axis').textContent.includes('12月27日') && one('.stream-axis').textContent.includes('00:06'), '跨日冻结');
    reset('no_cache'); near(all('.range-seg button:disabled').length, 3, '无缓存全禁'); ok(!one('.range-seg [aria-pressed=true]'), '无选中底');
    reset('daily'); tap('1h'); tick(50); inject('range', { request: 1, fail: true }); tick(260); ok(one('.err') && find('15m').getAttribute('aria-pressed') === 'true', '失败回退');
  }
  function F() {
    for (const [scene, button] of [['four', '.mblock-pack'], ['box', '.addr .icon'], ['detail_portbad', '换回环空闲端口并启动'], ['box', '解除绑定']]) for (const ms of [60, 170]) {
      reset(scene); tap(button); tick(ms); inject('back'); inject('back');
      const wrap = phone.querySelector('.popup');
      for (const d of [0, 60, 59]) {
        tick(d); ok(state().phase === 'exiting' && wrap.firstElementChild.inert && wrap.firstElementChild.getAttribute('aria-hidden') === 'true', '退场首帧锁定');
        const b = wrap.querySelector('button'); b.click(); ok(state().phase === 'exiting' && !S.focusModel && !S.ask, '旧按钮不可操作');
      }
      tick(1); ok(state().phase === 'unmounted' && !wrap.children.length, '120ms 卸载');
    }
    reset('four'); tap('.mblock-pack'); tick(60); inject('back'); tick(60); inject('menu'); tick(170); ok(state().phase === 'open' && all('.menu').length === 1, '退场重开');
    reset('manual'); const box = one('form'), secret = box.querySelector('input[type=password]'); secret.value = String(Math.random()); const copy = Moves.shadow(box);
    ok(copy.inert && copy.getAttribute('aria-hidden') === 'true' && !copy.querySelector('input[type=password]').value, '副本排除敏感输入');
  }
  function G() {
    for (const configDelay of [50, 300, 2000]) for (const cancel of ['', 'scroll', 'tab', 'leave', 'permission']) {
      reset('detail', { configDelay }); tap('修改端口'); tick(25);
      if (cancel === 'tab') tap('概览'); else if (cancel === 'leave') inject('back'); else if (cancel) inject(cancel, { key: 'read' });
      tick(configDelay); Clock.frame(32);
      ok(document.activeElement.matches('[data-port-input]') === !cancel, '延迟定位 ' + configDelay + ' ' + cancel, document.activeElement.tagName);
    }
    for (const fs of [1, 1.3]) {
      reset('detail_cfg', { fs }); const field = one('[data-port-input]'); input(field, '8099'); tick(260);
      field.focus(); field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); near(S.saveCount, 0, '完成键不保存');
      const min = fs === 1 ? 112 : 124;
      for (const [delta, level] of [[1, 0], [0, 0], [-1, 1]]) { inject('viewport', { height: 114 + min + delta }); near(state().level, level, '键盘阈值'); }
      const g = down(one('[data-submit] .btn.main'), { x: 120, y: 120 }); inject('viewport', { height: min + 59 }); g.up(); near(state().level, 2, '末尾降级'); near(state().submits, 0, '换位时撤旧手势');
      ok(all('[data-submit]').length === 1, '仅一个提交组'); inject('viewport', { height: 600 }); tick(79); near(state().level, 2, '79ms 不提前恢复'); tick(1); near(state().level, 0, '80ms 恢复');
      tick(260); const save = one('[data-submit] .btn.main'); tap(save); save.click(); near(state().submits, 1, '同步提交锁'); tick(100); ok(S.ask?.what === 'restart' && S.machines[0].insts[0].port === 8099, '先保存再确认重启');
    }
    reset('launch'); tap('指定地址与端口'); tick(260); input(one('.sub-launch .port-pair input[inputmode=numeric]'), '18088'); tap('.launch-bar .btn'); tick(100); ok(S.detail && S.machines[0].insts.some(i => i.port === 18088), '按指定端口开启生产');
    reset('ops'); tap('准备新模型'); tick(380); ok(S.sub.kind === 'models' && S.subSeg === 'strata', '快捷入口直达准备模型'); tap('.sub .btn.main'); ok(S.sub.kind === 'tasks' && S.machines[0].tasks[0].kind === 'prepare', '准备任务');
    reset('entry'); tap('.sub .li.go'); tick(380); inject('back'); tick(380); ok(S.sub.kind === 'entry', '返回统一端口');
    input(one('.sub input'), '100.64.0.10:8081'); tick(260); ok(one('.sub .note').textContent.includes('接过地址') && find('保存端口设置').disabled, '检测地址占用并禁用保存');
    tap('放弃'); tick(260); ok(!S.entryDraft && !one('.dock') && !one('[data-submit]'), '放弃端口改动');
    tap('.sub [role=switch]'); tick(260); tap('保存端口设置'); tick(100);
    ok(S.ask?.id === 'close_entry' && S.machines[0].forward.enabled && one('.save').textContent.includes('2 个活跃请求'), '有活跃请求先确认');
    tap('取消'); tick(120); ok(S.entryDraft && find('保存端口设置'), '取消关闭保留端口草稿');
    tap('保存端口设置'); tick(100); tick(170); tap('确认关闭'); tick(260);
    ok(!S.entryDraft && !S.ask && !one('.dock') && !S.machines[0].forward.enabled, '确认后才关闭并收起');
    for (const [kind, name, save] of [['entry', '统一端口', '保存端口设置'], ['autostart', '开机自启顺序', '保存顺序']]) {
      reset('ops'); tap(`[data-row=${kind}]`); tick(380);
      const dock = phone.querySelector('.dock'), clean = rect(dock).top;
      ok(!one('.dock') && clean >= rect(phone).bottom, '进入子页导航沉下');
      const change = () => kind === 'entry' ? input(one('.sub input'), '100.64.0.10:8201') : tap('.auto-row [role=switch]');
      change(); tick(130); const mid = rect(dock).top; tick(130);
      ok(clean > mid && mid > rect(dock).top && one('.dock') === dock, '保存条原位升起');
      ok(one('.dock .save-dock-top').textContent === `${name}有未保存的改动放弃` && one('.save-dock .btn.main') === find(save), '保存条内容与入口');
      near(parseFloat(phone.style.getPropertyValue('--reserved')), rect(dock).height + 48, '保存条底留白');
      inject('offline'); ok(find(save).disabled && !!find('放弃'), '断线保留草稿，禁用保存'); inject('offline', { value: false });
      inject('viewport', { height: 190 }); tick(260); near(state().level, 1, '精简保存条'); ok(one('.dock .save-dock') && !find('放弃'), '精简时仅主操作');
      const g = down(find(save), { x: 120, y: 120 }); inject('viewport', { height: 160 }); g.up();
      ok(state().level === 2 && !state().submits && !one('.dock') && all('[data-submit]').length === 1 && one('.inline-bar .btn.main') === find(save), '换位取消旧手势，页末唯一提交');
      inject('viewport', { height: 600 }); tick(79); near(state().level, 2, '恢复前稳定 80ms'); tick(1); tick(260);
      ok(state().level === 0 && !one('.inline-bar') && one('.dock .btn.main') === find(save), '恢复完整保存条');
      inject('viewport', { height: null }); tap('放弃'); tick(130); ok(rect(dock).top > rect(phone).bottom - 160, '放弃后下沉'); tick(130);
      ok(!S.entryDraft && !S.autoDraft && !one('[data-submit]') && !one('.dock'), '放弃后收起，无旧草稿');
      inject('viewport', { height: 160 }); change(); tick(260); const action = one('.inline-bar .btn.main'); tap(action); action.click();
      near(state().submits, 1, '先开键盘再改动，页末提交只执行一次'); tick(100); tick(260);
      ok(!one('[data-submit]') && !S.entryDraft && !S.autoDraft && (kind === 'entry' ? S.machines[0].forward.listen.endsWith(':8201') : !S.machines[0].insts[0].autostart), '小视口保存成功');
    }
    reset('detail_portbad'); tap('换回环空闲端口并启动'); tick(170); tap('更换并启动'); ok(S.machines[0].insts[0].host === '127.0.0.1' && S.machines[0].insts[0].port !== 8081, '换回环空闲端口');
  }
  function H() {
    reset('settings', { theme: 'auto' }); const modes = new Set();
    for (let i = 0; i < 3; i++) {
      const b = one('.look.icon'), label = b.ariaLabel, dark = S.dark; modes.add(b.dataset.look);
      const g = down(b, spot(b), 'mouse'); tick(60); near(progress(b), 1, '图标按压'); g.up();
      ok(label.endsWith(b.ariaLabel.split('，')[0].slice(3)) && b.dataset.look === S.theme, '外观标签预告下一状态');
      const parts = () => document.getAnimations().filter(a => b.contains(a.effect.target));
      ok(parts().length === 4 && parts().every(a => a.effect.getTiming().duration === 380), '图标四部分变形 380ms');
      ok(!!phone.querySelector('.fade-theme') === (dark !== S.dark), '只在明暗改变时弧线揭开'); tick(380); near(parts().length, 0, '图标变形结束'); tick(175);
    }
    ok(modes.size === 3 && S.theme === 'auto', '外观三态循环');
    for (const [i, text] of ['经局域网', '经 Tailscale', '经域名'].entries()) {
      const machine = S.machines[i]; tap(`[data-row="${machine.id}"]`); tick(380);
      const addrs = all('.addr-open');
      ok(one('.box-route').textContent === `连接方式 · ${text}` && addrs.length === machine.addrs.length && addrs.every((el, j) => el.textContent.includes('当前使用') === (j === machine.route)), '摘要与当前地址一致');
      inject('back'); tick(380);
    }
    reset('connecting'); App.switchTab('set'); tick(380); ok(one('[data-step="1"] .right').textContent === '正在连接', '加载时不显示旧连接方式');
    for (const tab of ['dash', 'ops', 'gpu']) for (const wrong of [false, true]) {
      reset('stale'); const machine = S.machines[0]; if (wrong) machine.trouble = 'wrong';
      App.switchTab('set'); tick(380); ok(one('[data-step="1"] .right.bad').textContent === (wrong ? '地址连错机器' : '连不上'), '异常优先于连接方式');
      App.switchTab(tab); tick(380); tap(wrong ? '检查地址' : '查看地址'); tick(380);
      ok(S.sub?.kind === 'box' && S.sub.id === machine.id && one('.box-route .bad') && !one('.addrs').textContent.includes('当前使用'), '异常提示直达对应推理机器，离线不标当前地址');
      inject('back'); tick(380); ok(S.topk === tab && one('.mh'), '返回实际来源页');
    }
    reset('up_idle');
    for (const step of Data.UPDATES) {
      inject('update', { step });
      if (Data.UPDATES.indexOf(step) >= 10) ok(one('.up [role=alert]') && !one('.up .pour'), '错误当帧可见且停绘 ' + step);
      tick(260); ok(one('.up').dataset.step === step, '更新状态 ' + step);
    }
    reset('upload'); const pour = one('.up-load .pour'), width = rect(pour).width, dot = pour.querySelector('circle');
    for (const t of [699, 700, 701]) { at(t); near(+dot.getAttribute('cx'), 4 + (width - 8) * 4 / 9, '不虚增进度', .1); }
    inject('update', { step: 'VERIFYING' }); near(+dot.style.opacity, 1, '核对起点'); tick(130); near(+dot.style.opacity, 1 - Motion.ease.flow(.5), '拉平进度'); tick(130); near(+dot.style.opacity, 0, '核对圆点消失');
    inject('update', { step: 'INSTALLING' }); ok(pour === one('.up-load .pour') && rect(pour).width === width, '安装不重挂载');
    reset('trying'); const ring = one('[data-icon=trying]');
    for (const t of [0, 260, 520, 780, 1040]) { at(t); near(parseFloat(ring.style.transform.slice(7)), (t % 1040) * 360 / 1040, '连接环角度'); }
    inject('back'); tick(380); tick(260); ok(!one('[data-icon=trying]') && !state().running, '离页停绘');
  }
  function I() {
    const shapes = new Set();
    for (const tab of ['dash', 'ops', 'gpu', 'set']) {
      reset(tab === 'dash' ? 'ops' : 'daily'); App.switchTab(tab); tick(190); shapes.add(phone.querySelector('.edge path').getAttribute('d')); tick(190);
    }
    near(shapes.size, 4, '四种揭开轮廓');
    reset('notes'); inject('snack', { text: '提示' }); at(3499); ok(!!S.snack, '未提前消失'); at(3500); ok(!S.snack, '普通提示到期');
    tap('[role=switch]'); tick(6499); ok(!!S.snack, '撤销仍可用'); tick(1); ok(!S.snack, '撤销到期');
    tap(all('[role=switch]')[1]); tap(all('[role=switch]')[2]); tap('撤销'); ok(!S.prefs.crash && S.prefs.exited, '异对象只撤销最近字段');
    tap(all('[role=switch]')[1]); tap('撤销'); ok(!S.snack, '同对象旧操作永久失效');
    reset('box'); tap('.addr .icon'); tick(170); tap('删除'); tick(120); tap('.addr .icon'); tick(6800); ok(!!S.snack, '遮挡暂停可用时间');
    reset('alerts'); inject('snack', { text: '操作完成' }); inject('machine', { index: 1 }); ok(!S.snack, '切机清除提示');
    reset('autostart'); tap('.auto-row:last-child .icon'); tick(100); tap('[data-aid=q4-test] .icon'); tick(260); tap('保存顺序'); tick(100); ok(S.machines[0].insts[0].id === 'q4-test' && !S.autoDraft, '手动行保存后不回跳');
    tick(260); tap('.auto-row:last-child .icon'); inject('conflict'); tick(260); tap('保存顺序'); tick(100); ok(S.autoDraft && S.formError && one('.note.bad'), '409 保留草稿');
    tap('重新加载'); tick(260); ok(!S.autoDraft && !S.formError && !one('.dock'), '重新加载清除冲突和保存条');
    reset('launch'); input(one('.sub-launch input'), 'test-name'); const r = rect(phone), g = down(one('.sub-launch'), { x: r.left + 8, y: r.top + 400 }); g.move(270, 0); ok(S.busy && S.draftLaunch, '预测返回不丢草稿'); g.cancel(); tick(380); ok(S.sub && S.draftLaunch && !S.busy, '取消返回保留草稿');
    const swipe = cancel => {
      const g = down(one('.layer'), { x: r.left + 8, y: r.top + 400 }); g.move(270, 0);
      if (cancel) g.cancel(); else g.up(270, 0);
      tick(380);
    };
    reset('daily'); tap('[data-op=restart]'); tick(260); swipe(true); ok(S.ask && one('.sure'), '取消预测返回仍可确认');
    swipe(false); ok(!S.ask && one('.tabs') && S.topk === 'dash', '完成预测返回只撤销本次确认');
    reset('entry'); tap('.sub [role=switch]'); tick(260); swipe(true);
    ok(S.entryDraft && !S.busy && one('.dock .save-dock') && !phone.querySelector('.dock .ghost'), '取消返回后保存条复原');
    swipe(false); tick(170); ok(S.ask?.id === 'drop' && S.entryDraft, '完成返回先保护草稿');
    tap('放弃改动'); tick(380); ok(!S.sub && !S.ask && one('.tabs') && !one('[data-submit]'), '放弃后回到管理');
    for (const [scene, button] of [['detail', '修改显示名称'], ['detail', '编辑'], ['gpu', '.gpu-ctrl .go'], ['box', '.addr-open'], ['notes', '.sub-li'], ['frameworks', '.section .li.go']]) {
      reset(scene); if (scene === 'detail') { tap('重启'); tick(260); }
      tap(button); tick(260); Clock.frame(18);
      ok(!S.ask && !one('.dock') && !one('[data-submit]') && one('.editing .btn.main') && find('取消'), '原地编辑只留紧邻的保存与取消 ' + scene);
      tap('取消'); tick(260); ok(!S.edit && !S.editIds && !S.ask && !!one('.dock') === !S.sub, '退出编辑恢复对应悬浮栏 ' + scene);
    }
    reset('gpu'); const dock = one('.dock'); inject('viewport', { height: 400 }); tick(130);
    ok(dock.inert && progress(dock, '--tuck') > 0 && progress(dock, '--tuck') < 1, '软键盘弹出时立即锁定并平滑下沉');
    tick(130); inject('viewport', { height: null }); tick(260); ok(one('.tabs') && !dock.inert, '收键盘恢复导航');
    reset('daily'); tap('选择指标'); tick(260); tap('.mcell'); tick(260); inject('back'); ok(!S.expMetric && S.pickMetrics, '只关最后打开的详情'); inject('back'); ok(!S.pickMetrics, '再关选择器');
  }
  function clockContract() {
    reset('daily'); let fired = 0;
    requestAnimationFrame(() => { cancelAnimationFrame(old); requestAnimationFrame(() => fired++); }); const old = requestAnimationFrame(() => fired += 100);
    Clock.frame(); near(fired, 0, '同帧取消'); Clock.frame(); near(fired, 1, '新注册留到下一帧');
    Motion.tween(100, () => { }, () => fired++); setTimeout(() => fired++, 1); reset('daily', { motion: 'off' }); tick(100); near(fired, 1, '重置不执行旧回调');
    const v = Motion.value(0, () => { }); v.go(1); ok(!v.moving && v.now === 1, '同步无运行句柄');
  }
  function replay(hz, drop) {
    reset('daily', { hz }); const el = one('.mblock'); down(el).up(); const record = [];
    for (let i = 0; i < hz * .4; i++) {
      if (i === 1 && drop) tick(50); else Clock.frame();
      record.push([progress(el), progress(el, '--q'), state().focus, ...raw(el, '--rail-a')]);
    }
    ok(record.some(row => row[0] >= .8) && !record.at(-1)[0] && record.at(-1)[1] === 1, '快点峰值和终点'); return record;
  }
  // 从浏览器实际合成的像素取样，避开文字、色条及圆角的抗锯齿边缘。
  async function pixels(png) {
    const blob = new Blob([Uint8Array.from(atob(png), ch => ch.charCodeAt(0))], { type: 'image/png' });
    const image = await createImageBitmap(blob), canvas = document.createElement('canvas');
    canvas.width = image.width; canvas.height = image.height;
    const g = canvas.getContext('2d'); g.drawImage(image, 0, 0); image.close();
    const d = devicePixelRatio, block = one('.mblock'), a = raw(block, '--rail-a'), b = raw(block, '--rail-b');
    const sample = (x, y, expected) => {
      const px = g.getImageData(Math.floor(x * d), Math.floor(y * d), 1, 1).data;
      for (let j = 0; j < 3; j++)near(px[j], expected[j], `合成像素 ${d}× ${x},${y} 通道 ${j}`, 3);
    };
    for (const offset of [3, 9, 15, 19, 20, 21, 25]) {
      const x = rect(block).left + offset, local = (Math.floor(x * d) + .5) / d - rect(block).left;
      sample(x, rect(block).top + 6, a.map((v, j) => v + (b[j] - v) * Math.min(1, local / 20)));
    }
    const seg = rect(one('.range-seg')), X = seg.left, y = seg.top + 8;
    const left = Math.round((X + 96 * Motion.ease.flow(.5) + 3) * d) / d;
    for (const offset of [7, 15, 20, 25, 32, 35]) sample(left + offset, y, rgb('ink'));
  }
  function seams() {
    reset('daily'); const block = one('.mblock'), style = getComputedStyle(block);
    ok(style.backgroundOrigin === 'border-box' && style.backgroundClip === 'border-box' && style.backgroundRepeat === 'no-repeat' && style.backgroundImage.includes('20px'), '渐变起点和终点', style.backgroundImage);
    const a = raw(block, '--rail-a'), b = raw(block, '--rail-b');
    for (const x of [0, 10, 20, 21]) for (let j = 0; j < 3; j++)near(a[j] + (b[j] - a[j]) * Math.min(x / 20, 1), rgb('surface')[j] + (rgb('c1')[j] - rgb('surface')[j]) * .1 * Math.max(0, 1 - x / 20), '渐隐色标');
    tap('24h');
    for (let i = 0; i < 15; i++) {
      Clock.frame(); const seg = one('.range-seg'), mask = seg.querySelector('.range-mask'), X = rect(seg).left, d = devicePixelRatio;
      const values = mask.style.clipPath.split('round')[0].match(/[\d.]+/g); const x = +(values[3] ?? values[1] ?? values[0]); near((X + x) * d, Math.round((X + x) * d), '物理像素对齐', .002);
      ok(mask.inert && mask.getAttribute('aria-hidden') === 'true' && all('button', seg).length === 3, '遮片不重复语义');
    }
    Clock.frame(2); ok(!phone.querySelector('.range-mask'), '滑动结束卸载');
    const lines = all('.spark-main', one('.mcell')); ok(lines.length === 2 && lines[0].getAttribute('d') === lines[1].getAttribute('d') && lines[1].getAttribute('stroke-dashoffset') === '3', '互补虚线同路径');
  }
  const families = {
    board: ['daily', () => { tap('.mblock'); tap('.mcell'); tap('1h'); }, 260],
    popup: ['four', () => tap('.mblock-pack'), 170], exit: ['four', () => { tap('.mblock-pack'); tick(170); inject('back'); }, 120],
    page: ['daily', () => App.switchTab('ops'), 380], theme: ['settings', () => tap('.look'), 555],
    dock: ['detail', () => tap('重启'), 260], switch: ['notes', () => tap('[role=switch]'), 260],
    confirm: ['daily', () => tap('[data-op=restart]'), 260],
    retarget: ['daily', () => { tap('[data-op=restart]'); tick(260); tap('[data-inst=coder] [data-op=stop]'); }, 260],
    saveEntry: ['entry', () => tap('.sub [role=switch]'), 260],
    discardOrder: ['autostart', () => { tap('.auto-row [role=switch]'); tick(260); tap('放弃'); }, 260],
    swap: ['detail', () => tap('配置与修订'), 260], rows: ['autostart', () => tap('.auto-row:last-child .icon'), 260],
    pour: ['upload', () => inject('update', { step: 'VERIFYING' }), 260], ring: ['trying', () => { }, 1040],
    gesture: ['recovered', () => tap('.past .pill'), 260], edit: ['gpu', () => tap('.gpu-ctrl .go'), 260],
    picker: ['daily', () => tap('选择指标'), 260], log: ['detail', () => tap('运行日志'), 260],
  };
  function startFamily(key, fraction, motion) {
    const [id, act, duration] = families[key]; reset(id, { motion, theme: key === 'theme' ? 'dark' : 'light' }); act(); if (fraction) tick(duration * fraction);
  }
  function stopped() {
    const stat = state(); ok(Motion.still() && !stat.running && !stat.native && !stat.frames && !phone.querySelector('.ghost,.swap-ghost,.edge,.tab-snap,.fade-theme,.range-mask,.popup[data-phase=exiting]'), '关闭动效无残留', stat);
    for (const el of all('.layer,.fold-box,.swap')) ok(!el.style.clipPath && !el.style.height, '无残留裁切 ' + el.className);
    const ring = one('[data-icon=trying]'); if (ring) ok(ring.style.transform === 'rotate(0deg)', '环定格');
    const glint = one('.up-load .glint'); if (glint) near(+glint.style.opacity, 0, '静止无扫光');
    if (S.ask?.what) ok(one('.dock .sure .btn.final') && !one('.inst-ask'), '关动画后确认可操作');
    if (S.entryDraft || S.autoDraft) ok(one('.dock .save-dock') && all('[data-submit]').length === 1, '关动画后保留唯一保存条');
    if (S.sub?.kind === 'autostart' && !S.autoDraft) ok(!one('.dock') && !one('[data-submit]'), '关动画后无草稿不留保存条');
  }
  const shots = { daily: 'daily', focus: 'focus', four: 'four', menu: 'seven', metrics: 'daily', rows: 'daily', ops: 'ops', detail: 'detail', settings: 'upnew', binding: 'readonly', gpu: 'gpu', launch: 'launch', entry: 'entry', strata: 'models', crowd: 'crowd', conflict: 'detail_portbad', save: 'detail_cfg' };
  function picture(name, theme) {
    const big = ['rows', 'crowd', 'save'].includes(name);
    reset(shots[name], { theme, w: big ? 360 : 390, fs: big ? 1.3 : 1, motion: 'off' });
    if (name === 'menu') tap('.mblock-pack');
    if (name === 'metrics') { tap('.mcell'); spot(one('.mcell')); }
    if (name === 'rows') spot(one('.inst'));
    if (name === 'settings') spot(one('.about .pill'));
    if (name === 'save') input(one('[data-port-input]'), '8099');
    const { x, y, width, height } = rect(phone); return { x, y, width, height, scale: 2 };
  }
  window.T = { staticLayout, A, B, C, D, E, F, G, H, I, clockContract, replay, seams, pixels, families: Object.keys(families), startFamily, stopped, reset, spot, one, find, tap, inject, tick, shots: Object.keys(shots), picture, get count() { return count; } };
}

const server = http.createServer((req, res) => {
  const file = path.join(root, path.normalize(decodeURIComponent(req.url.split('?')[0])));
  const type = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css', '.woff2': 'font/woff2' }[path.extname(file)];
  if (!file.startsWith(root + path.sep) || !type || !fs.existsSync(file)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': type }); fs.createReadStream(file).pipe(res);
});
async function verify() {
  contrast();
  await new Promise((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done); });
  const t = await startTest();
  try {
    const { call, evalJS: run, pageErrors, setVP, nav } = await openPage(t.browser, `http://127.0.0.1:${server.address().port}`, null, 0);
    t.browser.on('Runtime.consoleAPICalled', e => { if (e.type === 'error') pageErrors.push('console.error'); });
    t.browser.on('Log.entryAdded', e => { if (e.entry.level === 'error') pageErrors.push(e.entry.text); });
    await call('Log.enable');
    const check = async name => {
      const snapshot = await run('Clock.snapshot()');
      assert(!pageErrors.length, `${name} ${JSON.stringify(snapshot)} ${pageErrors.join('\n')}`);
      console.log('通过 ' + name);
    };
    await setVP(1280, 940, false, 1);
    await nav('mobile/index.html?test&theme=light');
    assert(await run(`(async()=>{const loaded=await document.fonts.load('600 16px Hanken');await document.fonts.ready;return loaded.length>0 && loaded.every(f=>f.status==='loaded') && document.fonts.check('600 16px Hanken');})()`), 'Hanken 未加载');
    await run(`(${helpers})();0`);
    let scenes = 0;
    for (const w of widths) for (const fs of scales) for (const theme of themes) {
      scenes += await run(`T.staticLayout(${JSON.stringify({ w, fs, theme })})`); await check(`第一层 ${w} × ${fs} ${theme}`);
    }
    const n1 = await run('T.count'); console.log(`第一层 12 组，${scenes} 个画面，${n1} 条断言`);
    await run('T.reset("daily");0');
    for (const group of 'ABCDEFGHI') {
      await run(`T.${group}();0`); await check(`第二层 ${group}`);
    }
    // 读浏览器无障碍树，而不是从视觉副本的 DOM 数量推断。
    await call('Accessibility.enable');
    await run(`Clock.reset('daily');T.tap('24h');0`);
    for (const ms of [0, 130, 130]) {
      await run(`T.tick(${ms});0`);
      const { nodes } = await call('Accessibility.getFullAXTree');
      const buttons = nodes.filter(n => !n.ignored && n.role?.value === 'button' && /^(15m|1h|24h)$/.test(n.name?.value));
      assert(buttons.length === 3 && buttons.filter(b => b.properties.some(p => p.name === 'pressed' && String(p.value.value) === 'true')).length === 1, '时间范围读屏操作数或选中数不对');
    }
    const mouse = (type, point) => call('Input.dispatchMouseEvent', { type, ...point, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 });
    for (const open of [60, 170]) {
      const points = await run(`(()=>{Clock.reset('four');const danger=T.spot(T.one('[data-op=stop]')),layer=App.layers.dash;layer.scrollTop=0;T.tap('.mblock-pack');T.tick(${open});const menu=T.spot(T.one('.rm-pick'));T.inject('back');const row=layer.querySelector('[data-op=stop]').getBoundingClientRect();layer.scrollTop+=row.top+row.height/2-danger.y;return {danger,menu};})()`);
      for (const ms of [0, 60, 59]) {
        await run(`T.tick(${ms});0`);
        for (const pos of [points.menu, points.danger]) { await mouse('mousePressed', pos); await mouse('mouseReleased', pos); }
      }
      await mouse('mousePressed', points.danger); await run('T.tick(2);0'); await mouse('mouseReleased', points.danger);
      assert(await run('!App.S.ask && !App.S.focusModel && Clock.snapshot().phase==="unmounted"'), '119ms 按下穿透到底页');
      await mouse('mousePressed', points.danger); await mouse('mouseReleased', points.danger);
      assert(await run('App.S.ask?.what==="stop"'), '退出后独立手势未生效');
    }
    await check('第二层 E/F 读屏与真实坐标防穿透');
    const n2 = await run('T.count'); console.log(`第二层 9 组，页面断言 ${n2 - n1} 条`);
    await run('T.clockContract();0');
    for (const d of [1, 1.5, 2, 2.625, 3]) {
      await setVP(1280, 940, false, d); await run('T.seams();0');
      for (const theme of themes) {
        await run(`Clock.reset('daily',{theme:'${theme}'});T.tap('24h');Clock.advanceTo(130);0`);
        const { data } = await call('Page.captureScreenshot', { format: 'png' });
        await run(`T.pixels('${data}').then(()=>0)`);
      }
      await check(`第三层 ${d}× 接缝`);
    }
    await setVP(1280, 940, false, 1);
    for (const hz of [60, 120]) for (const drop of [false, true]) {
      const recordings = await run(`Array.from({length:3},()=>JSON.stringify(T.replay(${hz},${drop})))`);
      assert(new Set(recordings).size === 1, `${hz}Hz 丢帧=${drop} 三次重放不一致`);
    }
    const media = async reduce => {
      await run(`window.changed=new Promise(resolve=>{const mq=matchMedia('(prefers-reduced-motion: reduce)');if(mq.matches===${reduce})resolve();else mq.addEventListener('change',()=>resolve(),{once:true});});0`);
      await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }, { name: 'prefers-reduced-motion', value: reduce ? 'reduce' : 'no-preference' }] });
      await run('changed.then(()=>0)');
    };
    const families = await run('T.families');
    for (const key of families) for (const fraction of [0, .25, .5, .75]) {
      for (const os of [false, true]) {
        if (os && !fraction) await media(true);
        await run(`T.startFamily('${key}',${fraction},'${os || fraction ? 'normal' : 'off'}');0`);
        if (fraction) { if (os) await media(true); else await run(`T.inject('motion',{mode:'off'});0`); }
        await run('T.stopped();0');
        if (os) await media(false);
      }
    }
    await check(`第三层 ${families.length} 类 × 4 时点 × 两种关动画方式，页面断言 ${await run('T.count') - n2} 条`);
    if (process.env.SHOTS_DIR) {
      fs.mkdirSync(process.env.SHOTS_DIR, { recursive: true }); const shots = await run('T.shots');
      for (const theme of themes) for (const name of shots) {
        const clip = await run(`T.picture('${name}','${theme}')`);
        const { data } = await call('Page.captureScreenshot', { format: 'png', clip });
        const bytes = Buffer.from(data, 'base64'); assert(bytes.readUInt32BE(0) === 0x89504e47 && bytes.readUInt32BE(16) > 0, '截图无效 ' + name);
        fs.writeFileSync(path.join(process.env.SHOTS_DIR, `${name}_${theme}.png`), bytes);
      }
      await check(`审阅截图 ${shots.length * 2} 张`);
    }
    await check('零控制台错误、零未登记动画');
  } finally { await t.close(); }
}
try { await verify(); } catch (e) { console.error(e.stack); process.exitCode = 1; } finally { server.close(); }

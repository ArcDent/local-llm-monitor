// 从手机样式稿导出核对数据，安卓测试拿它比较画面和动效。样式稿本身不用改。
// 用法：node prototype/mobile/tests/export_baseline.mjs          重新导出
//       node prototype/mobile/tests/export_baseline.mjs --check  样式稿改了却没重新导出时报错，不开浏览器
// 控件的名字集中写在下面的 nameAll 里，安卓那边用同样的名字当测试标签。
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTest, openPage, sleep } from '../../tests/browser.mjs';

const root = path.resolve(fileURLToPath(new URL('../../', import.meta.url))), out = path.join(root, '../android/app/src/test/resources/baseline');
const LAYOUTS = [360, 390, 430].flatMap(w => [1, 1.3].map(fs => ({ w, fs })));
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.woff2': 'font/woff2' };

/**
 * 样式稿和导出结果每个文件的指纹。--check 只比它，不重新量：字的宽度跟着系统自带的中文字体走，
 * macOS 26 和 27 就差 0.5 到 1 像素，换台电脑重新量必定对不上。
 */
function stamp() {
  const list = (dir, keep) => fs.readdirSync(path.join(root, dir), { recursive: true }).map(f => path.posix.join(dir, f.replaceAll(path.sep, '/'))).filter(keep);
  const files = [...list('mobile', f => /\.(html|css|js)$/.test(f)), 'mobile/tests/export_baseline.mjs', 'restyle/fonts/hanken-grotesk.woff2'].map(f => [f, path.join(root, f)]);
  for (const f of fs.readdirSync(out, { recursive: true })) if (f.endsWith('.json') && f !== 'stamp.json') files.push([`baseline/${f.replaceAll(path.sep, '/')}`, path.join(out, f)]);
  return Object.fromEntries(files.sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, file]) => [name, crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')]));
}
if (process.argv.includes('--check')) {
  const file = path.join(out, 'stamp.json'), old = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}, now = stamp();
  const changed = [...new Set([...Object.keys(old), ...Object.keys(now)])].filter(f => old[f] !== now[f]);
  console.log(changed.length ? `✗ 上次导出以后变了：${changed.join('、')}\n确认改动后重新运行 node prototype/mobile/tests/export_baseline.mjs` : `${Object.keys(now).length} 个文件都对得上`);
  process.exit(changed.length ? 1 : 0);
}

/** 时钟停在固定的一刻，随机数用固定的种子，两次导出才会一样。step 为真时动画也由脚本一帧一帧往前推。 */
const FREEZE = step => `(() => {
  let at = 0, seed = 7, id = 0; const queue = new Map();
  performance.now = () => at;
  Math.random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  if (${step}) {
    window.requestAnimationFrame = fn => { queue.set(++id, fn); return id; };
    window.cancelAnimationFrame = n => queue.delete(n);
    window.advance = (ms, frame = 1000 / 120) => {
      const end = at + ms;
      while (at < end - 1e-6) {
        at = Math.min(end, at + frame);
        for (const k of [...queue.keys()]) {
          if (!queue.has(k)) continue;
          const fn = queue.get(k); queue.delete(k); fn(at);
        }
      }
    };
  }
})()`;

/* ---------- 下面两段在页面里运行 ---------- */
function nameAll(phone) {
  const used = new Map(), errors = [], pick = (box, q) => (box ? [...box.querySelectorAll(q)] : []);
  const name = (el, key, kind = 'text') => { if (!el) return; if (el.dataset.k) return; if (used.has(key)) errors.push(`名字重复：${key}`); used.set(key, el); el.dataset.k = key; el.dataset.kind = kind; };
  const each = (box, q, key, kind) => pick(box, q).forEach((el, i) => name(el, typeof key === 'function' ? key(el, i) : `${key}.${i}`, kind));
  const one = (box, q, key, kind) => name(box?.querySelector(q), key, kind);
  const pill = (b, key) => { name(b, key, 'box'); name(b?.firstElementChild, `${key}.text`); };
  const axis = (box, q, key) => pick(box, q).forEach((el, i, all) => name(el, `${key}.${i === all.length - 1 ? 2 : i}`));
  phone.querySelectorAll('[data-k]').forEach(el => { delete el.dataset.k; delete el.dataset.kind; });
  const layer = [...phone.querySelectorAll('.layer:not(.rest)')].at(-1), dock = phone.querySelector('.dock:not([hidden]):not([inert])'), menu = phone.querySelector('.menu');

  one(layer, '.bar-top .icon', 'back', 'box'); one(layer, '.bar-top .fresh', 'head.fresh');
  // 页头
  const head = layer?.querySelector('.mh');
  one(head, '.mh-name span', 'head.name'); one(head, '.mh-name', 'head.machine', 'box'); one(head, '.fresh', 'head.fresh'); one(head, '.mh-route', 'head.route');
  pick(layer, '.addr').map(el => el.closest('li')).forEach((li, i) => { name(li, `addr.${i}`, 'box'); one(li, 'b', `addr.${i}.url`); one(li, 'small', `addr.${i}.state`); one(li, '.addr-open', `addr.${i}.open`, 'box'); one(li, '.icon', `addr.${i}.more`, 'box'); });
  pick(layer, '.note').forEach((el, i) => { name(el, `note.${i}`, 'note'); pick(el, '.pill').forEach((b, k) => { name(b, `note.${i}.act.${k}`, 'box'); name(b.firstElementChild, `note.${i}.act.${k}.text`); }); });
  // 看板
  pick(layer, '.todo > li').forEach((li, i) => { const key = li.classList.contains('quiet') ? 'todo.more' : `todo.${i}`; one(li, 'button', key, 'box'); one(li, 'b', `${key}.title`); one(li, key === 'todo.more' ? 'span' : 'small', `${key}.text`); });
  const past = layer?.querySelector('.past');
  one(past, '.past-line', 'past', 'box'); one(past, '.past-line > span', 'past.text'); one(past, 'small', 'past.hint');
  pick(past, 'li > div').forEach((row, i) => {
    const k = past.querySelector('.past-line') ? `past.item.${i}` : 'past';
    name(row, k, 'box'); one(row, ':scope > span', `${k}.text`); one(row, '.pill', `${k}.dismiss`, 'button');
  });
  pick(layer, '.task-strip').forEach((el, i) => {
    const k = i ? `task.strip.${i}` : 'task.strip';
    name(el, k, 'box'); one(el, '.task-strip-top b', `${k}.head`);
    one(el, '.task-strip-top + div', `${k}.title`); one(el, ':scope > div.small', `${k}.step`);
    one(el, '.pour', `${k}.pour`, 'box'); one(el, '.task-strip-bar > span:last-child', `${k}.pct`);
  });
  pick(layer, '.figs > div').forEach((el, i) => { const key = ['fig.gen', 'fig.proc', 'fig.queue'][i]; one(el, '.label', `${key}.label`); one(el, '.num', key); });
  one(layer, '.sum', 'stream.sum'); one(layer, '.stream-canvas canvas', 'stream', 'box'); axis(layer, '.stream-axis span', 'stream.axis');
  one(layer, '.stream-main .waiting', 'stream.wait'); one(layer, '.model-rail .rail-title', 'model.title');
  pick(layer, '.model-rail .mblock').forEach((b, i) => { name(b, `model.${i}`, 'box'); one(b, 'b', `model.${i}.name`); one(b, 'span', `model.${i}.gen`); });
  const pack = layer?.querySelector('.mblock-pack');
  if (pack) {
    name(pack, 'model.pack', 'box'); one(pack, 'small', 'model.pack.count');
    pick(pack, '.pack-tile').forEach((tile, i) => {
      name(tile, `model.pack.tile.${i}`, tile.classList.contains('more') ? 'note' : 'box');
      one(tile, '[data-icon=check]', `model.pack.check.${i}`, 'box');
    });
  }
  const mboard = layer?.querySelector('.mboard');
  if (mboard) {
    one(mboard, '.mhead-1 h2', 'metrics.title');
    pill(mboard.querySelector('.mhead-1 .pill'), 'metrics.pick');
    each(mboard, '.range-seg button', 'metrics.range', 'button'); one(mboard, '.range-seg .glider', 'metrics.range.line', 'box');
    one(mboard, '.focus-pill', 'metrics.focus', 'button');
    one(mboard, '.mhead-2 > p', 'metrics.tip'); one(mboard, '.mpicker > p', 'metrics.current');
    each(mboard, '.mpicker-presets .pill', 'metrics.preset', 'button');
    pick(mboard, '.mpicker-group').forEach((g, i) => { one(g, '.cap', `metrics.group.${i}`); each(g, '.chips .chip', `metrics.opt.${i}`, 'button'); });
    pick(mboard, '.mcell').forEach((el, i) => {
      const k = `metric.${i}`; name(el, k, 'box'); one(el, '.mcell-k > span', `${k}.label`); one(el, '.scope', `${k}.tag`);
      one(el, '.mcell-k svg', `${k}.arrow`, 'box');
      one(el, '.mcell-v', `${k}.value`); one(el, '.spark', `${k}.spark`, 'box');
    });
    const mexp = mboard.querySelector('.mexp');
    if (mexp) {
      name(mexp, 'mexp', 'box'); one(mexp, '.mexp-head b', 'mexp.title'); one(mexp, '.mexp-head small', 'mexp.note'); one(mexp, '.mexp-head .icon', 'mexp.close', 'box');
      one(mexp, '.mexp-plot svg', 'mexp.plot', 'box'); each(mexp, '.mexp-ticks span', 'mexp.tick'); axis(mexp, '.mexp-plot .axis span', 'mexp.axis');
      pick(mexp, '.mexp-row').forEach((el, i) => { name(el, `mexp.row.${i}`, el.tagName === 'BUTTON' ? 'box' : 'note'); one(el, ':scope > span', `mexp.row.${i}.name`); one(el, ':scope > b', `mexp.row.${i}.val`); });
    }
  }
  const glance = layer?.querySelector('.glance');
  if (glance?.tagName === 'P') name(glance, 'glance.text'); else { name(glance, 'glance', 'box'); one(glance, 'span:first-child', 'glance.hot'); one(glance, 'span:nth-child(2)', 'glance.free'); }
  const instHead = layer?.querySelector('.inst-sec-head');
  if (instHead) { one(instHead, 'h2', 'insts.title'); const lb = instHead.querySelector('.pill'); name(lb, 'insts.launch', 'box'); name(lb?.firstElementChild, 'insts.launch.text'); }
  one(layer, '.search label', 'find', 'box'); one(layer, '.search input', 'find.input', 'input'); one(layer, '.search .chip', 'find.only', 'button');
  pick(layer, 'li.inst').forEach(li => {
    const key = `inst.${li.dataset.inst}`; name(li, key, 'box'); one(li, '.inst-open', `${key}.open`, 'box'); one(li, '.inst-top b', `${key}.name`); one(li, '.state', `${key}.state`);
    const read = li.querySelector('.inst-read'), parts = pick(read, ':scope > span'); if (parts.length) parts.forEach((el, i) => name(el, `${key}.${['gen', 'queue', 'vram', 'pending'][i] || i}`)); else name(read, `${key}.read`);
    pick(li, '.inst-ops button').forEach(b => name(b, `${key}.${b.dataset.op === 'restart' ? 'restart' : 'stop'}`, b.classList.contains('btn') ? 'button' : 'box'));
  });
  each(layer, 'p.empty', 'empty');
  const emptyBox = layer?.querySelector('.empty-box');
  if (emptyBox) { one(emptyBox, 'p', 'empty.text'); each(emptyBox, '.stack .btn', 'empty.act', 'button'); }
  // 管理首页快捷入口
  each(layer, '.ops-quick .btn', 'ops.quick', 'button');
  // 显卡
  pick(layer, 'section.card').forEach((card, i) => {
    const key = `gpu.${i}`; one(card, '.card-main h2', `${key}.name`); one(card, '.temp > span', `${key}.temp`); one(card, '.temp > small', `${key}.over`);
    one(card, '.card-head', key, 'box'); one(card, '.card-head b', `${key}.name`); each(card, '.card-head small > span', `${key}.sum`);
    pick(card, '.pair > div').forEach((el, k) => { const n = `${key}.${['power', 'util'][k]}`; one(el, '.label', `${n}.label`); one(el, '.num', n); });
    each(card, '.vram-head > *', `${key}.vram`); one(card, '.track', `${key}.track`, 'box'); one(card, '.vram > p', `${key}.nosplit`);
    pick(card, '.part').forEach((el, k, all) => {
      const tag = el.dataset.inst || (el.classList.contains('part-other') ? 'other' : k === all.length - 1 ? 'free' : el.querySelector('span')?.textContent.trim() || String(k));
      const n = `${key}.part.${tag}`; name(el, n, 'note'); one(el, 'span', `${n}.name`);
    });
    pick(card, '.plot').forEach((el, k) => { const n = `${key}.plot.${k}`; each(el, '.plot-head span', `${n}.head`); one(el, 'svg.line', n, 'box'); axis(el, '.axis span', `${n}.axis`); });
    const ctrl = card.querySelector('.gpu-ctrl');
    if (ctrl) {
      const sw = ctrl.querySelector('.li[role=switch]'); name(sw, `${key}.monitor`, 'box'); one(sw, ':scope > span:first-child', `${key}.monitor.name`); one(sw, '.switch', `${key}.monitor.knob`, 'box');
      const gn = ctrl.querySelector('.li.go'); name(gn, `${key}.note`, 'box'); one(gn, ':scope > span:first-child', `${key}.note.label`); one(gn, '.right', `${key}.note.value`);
    }
  });
  const hostSpec = layer?.querySelector('.host-spec');
  if (hostSpec) { each(hostSpec, '.facts dt', 'host.key'); each(hostSpec, '.facts dd', 'host.value'); }
  // 实例详情
  if (layer && layer === App.layers.detail) {
    one(layer, '.section > .pill', 'cfg.estimate', 'button');
    one(layer, '.d-title-row .icon', 'rename', 'box');
    one(layer, '.d-head .state', 'state'); one(layer, '.d-head .small', 'since'); one(layer, '.d-head .badge', 'pending');
    one(layer, '.fail', 'fail'); one(layer, '.log', 'log'); one(layer, '.d-cap', 'ribbon.cap'); one(layer, '.ribbon', 'ribbon', 'box');
    pick(layer, '.fail-fold .row-pills .pill').forEach((b, k) => { name(b, `fail.act.${k}`, 'box'); name(b.firstElementChild, `fail.act.${k}.text`); });
    const more = [...layer.querySelectorAll('.fail-fold .pill')].find(b => !b.dataset.k); name(more, 'log.more', 'box'); name(more?.firstElementChild, 'log.more.text');
    pick(layer, '.pair > div').forEach((el, k) => { const n = ['ttft', 'kv', 'speed', 'itl'][k] || `pair.${k}`; one(el, '.label', `${n}.label`); one(el, '.num', n); one(el, '.why', `${n}.why`); });
    pick(layer, '.kv-block').forEach((el, i) => {
      one(el, '.kv-head > span', `kv.${i}.label`); one(el, '.kv-head code', `kv.${i}.addr`);
      const act = el.querySelector('.kv-head .pill'); name(act, `kv.${i}.act`, 'box'); name(act?.firstElementChild, `kv.${i}.act.text`);
      each(el, '.id-chips > *', `kv.${i}.id`);
      pick(el, '.row-pills .pill').forEach((b, k) => { name(b, `kv.${i}.btn.${k}`, 'box'); name(b.firstElementChild, `kv.${i}.btn.${k}.text`); });
    });
    one(layer, '.facts h2', 'facts.title'); each(layer, '.facts dt', 'facts.key'); each(layer, '.facts dd', 'facts.value');
  }
  // 设置、管理子页和详情配置页
  one(layer, 'h1', 'title'); one(layer, '.look', 'look', 'box'); one(layer, '.look > span', 'look.text'); one(layer, ':scope > p.small', 'sub');
  each(layer, 'h2.cap', 'cap');
  pick(layer, '.sec-head .pill').forEach((b, i) => { const k = i ? `cap.act.${i}` : 'cap.act'; name(b, k, 'box'); name(b.firstElementChild, `${k}.text`); });
  each(layer, '.seg-bar button', 'seg', 'button'); one(layer, '.seg-bar .glider', 'seg.line', 'box');
  pick(layer, '.li.go[data-row]').forEach(el => { const n = `row.${el.dataset.row}`; name(el, n, 'box'); one(el, 'b', `${n}.name`); one(el, 'small', `${n}.tag`); one(el, '.right', `${n}.right`); });
  one(layer, '.look .theme-ico', 'look.icon', 'box');
  one(layer, '.about', 'about', 'box'); one(layer, '.about b', 'about.name'); one(layer, '.about .small', 'about.version');
  const up = layer?.querySelector('.up');
  pill(up?.querySelector('.about .pill'), 'up'); one(up, '.about .pill svg', 'up.icon', 'box');
  one(up, ':scope > p.good', 'up.right'); one(up, '.up-ver', 'up.version'); one(up, '.up-more [role=alert]', 'up.say');
  pill(up?.querySelector('.up-act .pill'), 'up.act'); one(up, '.pour', 'up.pour', 'box'); one(up, '.up-state', 'up.pct');
  one(up, '.cancel-slot', 'up.cancel.slot', 'box'); one(up, '.cancel-slot .icon', 'up.drop', 'box');
  one(layer, '.unbind', 'unbind', 'button');
  const pills = layer?.classList.contains('sub') ? pick(layer, '.section .add-fold .pill') : []; pills.forEach(b => { name(b, 'addr.add', 'box'); name(b.firstElementChild, 'addr.add.text'); });
  each(layer, '.swap:has(.sub-li)', () => 'temp', 'box'); one(layer, '.sub-li > span', 'temp.name'); one(layer, '.sub-li .right', 'temp.value');
  if (App.S.subShown?.kind === 'notes') {
    pick(layer, '.li[role=switch]').forEach((el, i) => { const n = `switch.${['failed', 'crash', 'exited', 'queue', 'slow', 'hot', 'lost'][i]}`; name(el, n, 'box'); one(el, 'span', `${n}.name`); one(el, '.switch', `${n}.knob`, 'box'); });
  } else {
    pick(layer, '.li[role=switch]').filter(el => !el.dataset.k).forEach((el, i) => { const n = `switch.${i}`; name(el, n, 'box'); one(el, ':scope > span:first-child', `${n}.name`); one(el, '.switch', `${n}.knob`, 'box'); });
  }
  const entrySt = layer?.querySelector('.entry-status');
  if (entrySt) {
    one(entrySt, '.state', 'entry.state'); one(entrySt, '.entry-status-top .small', 'entry.meta'); one(entrySt, '.entry-addr-row code', 'entry.addr');
    pick(entrySt, '.entry-addr-row .pill').forEach((b, k) => { name(b, `entry.act.${k}`, 'box'); name(b.firstElementChild, `entry.act.${k}.text`); });
    each(layer, '.facts dt', 'facts.key'); each(layer, '.facts dd', 'facts.value');
    one(layer, '.section > .section > .pill', 'forward.adopt.btn', 'button');
  }
  if (App.S.subShown?.kind === 'frameworks') one(layer, '.section > .pill', 'fw.scan', 'button');
  if (App.S.subShown?.kind === 'launch') one(layer, '.section .fold-in > input.text', 'launch.search', 'input');
  const stepBox = layer?.querySelector('.step-box');
  if (stepBox) { one(stepBox, 'b', 'step.title'); one(stepBox, 'p', 'step.text'); each(stepBox, '.stepper span', 'step.item'); }
  pick(layer, '.chips .chip, .seg-inline .chip').filter(el => !el.dataset.k).forEach((el, i) => name(el, `chip.${i}`, 'button'));
  pick(layer, '.radio-row').forEach((el, i) => { const k = `radio.${i}`; name(el, k, 'box'); one(el, 'b', `${k}.name`); one(el, '.badge', `${k}.badge`); each(el, 'small', `${k}.desc`); });
  pick(layer, '.tier-row').forEach((el, i) => { const k = `tier.${i}`; name(el, k, 'box'); one(el, '.tier-top b', `${k}.name`); one(el, '.badge', `${k}.fit`); each(el, '.tier-meta span', `${k}.meta`); one(el, 'small', `${k}.basis`); });
  const estBar = layer?.querySelector('.est-bar');
  if (estBar) { one(estBar, ':scope > span:first-child', 'est.text'); one(estBar, '.badge', 'est.fit'); }
  pick(layer, '.arg-row').forEach((el, i) => { one(el, 'code', `arg.${i}.flag`); one(el, 'input', `arg.${i}.val`, 'input'); one(el, '.icon', `arg.${i}.del`, 'box'); });
  pick(layer, '.fw-item').forEach((el, i) => {
    const k = `item.${i}`; name(el, k, 'box'); one(el, '.fw-top b', `${k}.name`); one(el, '.fw-top small', `${k}.meta`); one(el, '.badge', `${k}.badge`);
    one(el, ':scope > p', `${k}.desc`); one(el, '.pour', `${k}.pour`, 'box');
    pick(el, '.row-pills .pill, .task-strip-bar .pill').forEach((b, j) => { name(b, `${k}.act.${j}`, 'box'); name(b.firstElementChild, `${k}.act.${j}.text`); });
  });
  pick(layer, '.list > .li:not(.go):not(.about):not(.radio-row):not([role=switch])').filter(el => !el.dataset.k).forEach((el, i) => {
    const k = `list.${i}`; name(el, k, 'box');
    const lead = el.querySelector(':scope > span:first-child');
    if (lead?.querySelector('b')) { one(lead, 'b', `${k}.name`); one(lead, 'small', `${k}.desc`); }
    else name(lead, `${k}.name`);
    pick(el, '.icon').forEach((b, j) => name(b, `${k}.btn.${j}`, 'box'));
    pick(el, '.pill').forEach((b, j) => { name(b, `${k}.act.${j}`, 'box'); name(b.firstElementChild, `${k}.act.${j}.text`); });
    const sw = el.querySelector('.switch-btn'); if (sw) { name(sw, `${k}.sw`, 'box'); one(sw, '.switch', `${k}.sw.knob`, 'box'); }
  });
  if (!layer?.classList.contains('bind')) {
    pick(layer, '.field, .field-sm').forEach((el, i) => { one(el, ':scope > span', `field.${i}.label`); one(el, 'input, select', `field.${i}`, 'input'); });
    pick(layer, '.section > p').filter(el => !el.dataset.k).forEach((el, i) => name(el, `sec.note.${i}`));
    pick(layer, '.stack .btn, .section > .btn').filter(el => !el.dataset.k).forEach((el, i) => name(el, `act.${i}`, 'button'));
  }
  pick(layer, '.li.go:not([data-row])').filter(el => !el.dataset.k).forEach((el, i) => {
    const n = App.S.subShown?.kind === 'box' ? 'rekey' : `go.${i}`;
    name(el, n, 'box'); one(el, 'span', `${n}.name`); one(el, '.right', `${n}.right`);
  });
  // 绑定
  if (layer?.classList.contains('bind')) {
    each(layer, 'p.soft', (el, i) => (i ? `lead.${i}` : 'lead')); each(layer, 'p.err', 'err'); one(layer, '.finder', 'finder', 'box');
    pick(layer, '.pill').filter(b => !b.dataset.k).forEach(b => { name(b, 'rescan', 'box'); name(b.firstElementChild, 'rescan.text'); });
    pick(layer, '.field').forEach((el, i) => { one(el, 'span', `field.${i}.label`); one(el, 'input', `field.${i}`, 'input'); }); pick(layer, '.kv').forEach((el, i) => { name(el.children[0], `kv.${i}.key`); name(el.children[1], `kv.${i}.value`); });
    pick(layer, '.diff').forEach((el, i) => { one(el, 'b', `diff.${i}.name`); each(el, 'p', `diff.${i}`); });
    const actions = { permission: ['act.0', 'camera.settings', 'act.1'], scan: ['rescan', 'act.0'] }[App.S.bind.step];
    each(layer, '.stack .btn', (_, i) => actions?.[i] ?? `act.${i}`, 'button');
  }
  // 悬浮栏和菜单
  if (dock) {
    name(dock, 'dock', 'box');
    pick(dock, '.tabs button').forEach((b, i) => { const k = `tab.${['dash', 'ops', 'gpu', 'set'][i]}`; name(b, k, 'button'); one(b, '.spot', `${k}.spot`, 'box'); });
    one(dock, '.glider', 'dock.line', 'box'); each(dock, '.acts .btn', 'dock.act', 'button'); one(dock, '.acts p', 'dock.text');
    const lb = dock.querySelector('.launch-bar');
    if (lb) { one(lb, '.launch-fit b', 'dock.fit'); one(lb, '.launch-fit small', 'dock.addr'); one(lb, '.btn', 'dock.submit', 'button'); }
    const sd = dock.querySelector('.save-dock');
    if (sd) { one(sd, '.save-dock-top span', 'dock.hint'); const db = sd.querySelector('.save-dock-top .pill'); name(db, 'dock.drop', 'box'); name(db?.firstElementChild, 'dock.drop.text'); each(sd, '.save-dock-btns .btn', 'dock.save', 'button'); }
  }
  if (menu) { name(menu, 'menu', 'box'); pick(menu, '[role=menuitem]').forEach((el, i) => { name(el, `menu.${i}`, 'box'); one(el, 'b', `menu.${i}.name`); one(el, 'small', `menu.${i}.text`); one(el, ':scope > span:nth-of-type(2)', `menu.${i}.right`); }); }

  // 看得见的字和能点的东西，都要在某个有名字的控件里
  const seen = el => el.checkVisibility({ visibilityProperty: true }) && el.getBoundingClientRect().width > 0;
  for (const area of [layer, dock, menu]) {
    if (!area) continue;
    const walk = document.createTreeWalker(area, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) { const p = walk.currentNode.parentElement; if (walk.currentNode.nodeValue.trim() && seen(p) && !p.closest('svg') && !p.closest('[data-kind=text], [data-kind=note], [data-kind=button], [data-kind=input]')) errors.push(`没起名字的文字：${walk.currentNode.nodeValue.trim().slice(0, 30)}`); }
    area.querySelectorAll('button, input, [role=switch], canvas, svg.line').forEach(el => { if (seen(el) && !el.dataset.k && !el.closest('.swap[data-k]')) errors.push(`没起名字的控件：${el.tagName} ${el.className?.baseVal ?? el.className} ${(el.getAttribute('aria-label') || el.textContent).slice(0, 30)}`); });
  }
  return { layer, errors };
}

function measure(phone, layer, tokens, full, scale) {
  const box = phone.getBoundingClientRect(), r1 = v => Math.round(v * 10) / 10, nodes = {};
  const own = el => { // 这个控件自己的字：不含图标，也不含里面另外起了名字的控件
    const list = [], walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) { const p = walk.currentNode.parentElement; if (!p.closest('svg') && p.closest('[data-k]') === el && walk.currentNode.nodeValue) list.push(walk.currentNode); }
    return list;
  };
  // color-mix(in srgb, ...) 的计算值是 0..1 的通道，转成与安卓 Color 相同的 8 位值。
  const rgb = value => {
    if (!value.startsWith('color(srgb ')) return value;
    const [r, g, b, a = 1] = value.slice(11, -1).split(/\s+(?:\/\s+)?/).map(Number);
    const channels = [r, g, b].map(c => Math.round(c * 255)).join(', ');
    return !a ? 'rgba(0, 0, 0, 0)' : a === 1 ? `rgb(${channels})` : `rgba(${channels}, ${a})`;
  };
  const token = (el, prop, pseudo) => {
    const theme = phone.closest('[data-theme]'), was = theme.dataset.theme;
    const read = t => {
      theme.dataset.theme = t;
      const value = getComputedStyle(el, pseudo)[prop];
      return rgb(prop === 'boxShadow' ? value.match(/(?:rgba?|color)\([^)]+\)/)[0] : value);
    };
    const pair = `${read('light')}|${read('dark')}`; theme.dataset.theme = was;
    return pair === 'rgba(0, 0, 0, 0)|rgba(0, 0, 0, 0)' ? undefined : tokens[pair] || pair;
  };
  const paint = (el, pseudo, frame) => {
    const s = getComputedStyle(el, pseudo), fill = token(el, 'backgroundColor', pseudo);
    if (!frame) return { fill };
    const line = parseFloat(s.borderTopWidth) > 0 && s.borderTopStyle !== 'none' ? token(el, 'borderTopColor', pseudo)
      : el.matches('.mcell, .mblock-pack, .mexp') && s.boxShadow !== 'none' ? token(el, 'boxShadow') : undefined;
    return { fill, line, radius: parseFloat(s.borderTopLeftRadius) || undefined };
  };
  phone.querySelectorAll('[data-k]').forEach(el => {
    const r = el.getBoundingClientRect(); if (!r.width && !r.height) return;
    const inPage = layer?.contains(el), top = inPage ? layer.getBoundingClientRect().top - layer.scrollTop : box.top, n = nodes[el.dataset.k] = { kind: el.dataset.kind }, place = q => { n.x = r1(q.left - box.left); n.y = r1(q.top - top); n.w = r1(q.right - q.left); n.h = r1(q.bottom - q.top); };
    if (!inPage) n.over = true; // 位置按整屏算，不随页面滚动
    if (n.kind !== 'text') place(r);
    // 图标和胶囊的可见框小于点击区，分别量两层。
    if (el.matches('button.icon, button.pill')) {
      const icon = el.classList.contains('icon'), face = icon ? el : el.firstElementChild, pseudo = icon ? '::before' : null;
      const s = getComputedStyle(face, pseudo), q = face.getBoundingClientRect();
      const rect = icon ? [parseFloat(s.left), parseFloat(s.top), r.width - parseFloat(s.left) - parseFloat(s.right), r.height - parseFloat(s.top) - parseFloat(s.bottom)]
        : [q.left - r.left, q.top - r.top, q.width, q.height];
      n.face = { rect: rect.map(r1), ...paint(face, pseudo, true) };
    }
    if (n.kind === 'input') { n.text = el.tagName === 'SELECT' ? (el.selectedOptions?.[0]?.textContent || el.value) : el.type === 'password' ? el.placeholder : el.value || el.placeholder; }
    const parts = own(el);
    if (parts.length) {
      const lines = [];
      for (const node of parts) for (let i = 0; i < node.length; i++) { // 一个字一个字量，才知道在哪里换行
        const range = document.createRange(); range.setStart(node, i); range.setEnd(node, i + 1);
        const q = range.getClientRects()[0]; if (!q) { continue; }
        const line = lines.at(-1), mid = (q.top + q.bottom) / 2;
        if (line && mid > line.top && mid < line.bottom) { line.text += node.nodeValue[i]; line.left = Math.min(line.left, q.left); line.right = Math.max(line.right, q.right); line.top = Math.min(line.top, q.top); line.bottom = Math.max(line.bottom, q.bottom); } else lines.push({ text: node.nodeValue[i], left: q.left, right: q.right, top: q.top, bottom: q.bottom });
      }
      const rect = { left: Math.min(...lines.map(l => l.left)), right: Math.max(...lines.map(l => l.right)), top: Math.min(...lines.map(l => l.top)), bottom: Math.max(...lines.map(l => l.bottom)) };
      if (n.kind === 'text') place(rect); else n.tx = [rect.left - box.left, rect.top - top, rect.right - rect.left, rect.bottom - rect.top].map(r1);
      n.lines = lines.map(l => l.text.trim());
    }
    // 大字号的实例动作从图标换成文字按钮，悬浮栏圆角也跟着高度变。
    if (full || el.matches('.inst-ops .btn, .dock')) {
      const style = full ? n : (n.style = {});
      let fade = 1; for (let p = el; p && p !== phone; p = p.parentElement) fade *= +getComputedStyle(p).opacity;
      if (n.lines || n.kind === 'input') { const lead = parts[0]?.parentElement || el, f = getComputedStyle(lead); Object.assign(style, { ink: token(lead, 'color'), size: parseFloat(f.fontSize) / scale, weight: +f.fontWeight }); }
      Object.assign(style, paint(el, null, n.kind !== 'text'));
      if (fade < 1) style.fade = Math.round(fade * 100) / 100;
    }
  });
  return nodes;
}

/* ---------- 导出 ---------- */
const server = http.createServer((req, res) => {
  const file = path.join(root, path.normalize(decodeURIComponent(req.url.split('?')[0])));
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' }); fs.createReadStream(file).pipe(res);
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${server.address().port}`;
async function open(query, step) {
  const t = await startTest(), p = await openPage(t.browser, base, os.tmpdir(), 60);
  await p.setVP(1240, 940); await p.call('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Shanghai' });
  await p.call('Page.addScriptToEvaluateOnNewDocument', { source: FREEZE(step) });
  await p.nav(`mobile/index.html?theme=light&frozen&${query}`);
  await p.evalJS("document.fonts.load('600 16px Hanken').then(() => document.fonts.ready).then(() => 0)");
  p.close = t.close; return p;
}

/** 样式里用到的颜色变量，浅色和深色各是多少。 */
const readTheme = p => p.evalJS(`(() => {
  const css = [...document.styleSheets].flatMap(s => [...s.cssRules]).find(r => r.selectorText === '.phone, .stage'), phone = document.getElementById('phone'), theme = phone.closest('[data-theme]'), was = theme.dataset.theme, probe = document.createElement('i'), out = {};
  phone.append(probe);
  for (const key of [...css.style].filter(k => k.startsWith('--') && CSS.supports('color', css.style.getPropertyValue(k)))) { const read = t => { theme.dataset.theme = t; probe.style.color = 'var(' + key + ')'; return getComputedStyle(probe).color; }; out[key.slice(2)] = [read('light'), read('dark')]; }
  probe.remove(); theme.dataset.theme = was; return out;
})()`);

async function layoutOf({ w, fs: size }) {
  const p = await open(`motion=off&w=${w}&fs=${size}`), full = w === 390 && size === 1;
  try {
    const theme = await readTheme(p), tokens = {};
    for (const [key, [a, b]] of Object.entries(theme)) tokens[`${a}|${b}`] ??= key;
    const scenes = await p.evalJS(`(async () => {
      const nameAll = ${nameAll}, measure = ${measure}, phone = document.getElementById('phone'), out = {};
      for (const { id } of Data.SCENES) {
        App.load(id); await new Promise(done => setTimeout(done, 60));
        const { layer, errors } = nameAll(phone);
        out[id] = { errors, nodes: measure(phone, layer, ${JSON.stringify(tokens)}, ${full}, ${size}), tall: layer ? layer.scrollHeight : 0 };
      }
      return out;
    })()`);
    if (p.pageErrors.length) throw new Error(p.pageErrors[0]);
    const input = full && await p.evalJS(`Object.fromEntries(Data.SCENES.map(s => [s.id, { name: s.name, group: s.group, ...s.make() }]))`);
    return { w, fs: size, theme, scenes, input, now: await p.evalJS('Data.now()') };
  } finally { await p.close(); }
}

/** 动效：输入固定，把换页轮廓、悬浮栏、流线在每一步的坐标记下来。 */
async function motionOf() {
  const p = await open('motion=normal&w=390&fs=1', true);
  try {
    const motion = await p.evalJS(`(async () => {
      const wait = ms => new Promise(done => setTimeout(done, ms)), phone = document.getElementById('phone'), steps = Array.from({ length: 11 }, (_, i) => i / 10), out = { size: [phone.clientWidth, phone.clientHeight], wipes: [], dock: [], pour: [], ribbon: [] };
      // 换页轮廓
      const at = { dash: [246], ops: [150, 340, 570], gpu: [[96, 170], [196, 268], [292, 520], [548, 660], [684, 812]], set: [0, 150, 276, 372], detail: [420], box: [208], notes: [318], bind: [186, 300] };
      const top = document.createElement('div'); phone.append(top);
      for (const [kind, list] of Object.entries(at)) for (const dir of ['dash', 'ops', 'gpu', 'set'].includes(kind) ? [1, -1] : [1]) {
        const wipe = Moves.createWipe(phone, top, kind, { dir, at: list, color: 'red' });
        out.wipes.push({ kind, dir, at: list, steps: steps.map(q => { wipe.set(q); return { q, clip: top.style.clipPath.slice(6, -2), line: phone.querySelector('.edge path').getAttribute('d') }; }) }); wipe.clear();
      }
      // 另外两种高度的详情：所点那一行贴着上边、贴着下边
      for (const y of [60, 800]) { const wipe = Moves.createWipe(phone, top, 'detail', { at: [y], color: 'red' }); out.wipes.push({ kind: 'detail', dir: 1, at: [y], steps: steps.map(q => { wipe.set(q); return { q, clip: top.style.clipPath.slice(6, -2), line: phone.querySelector('.edge path').getAttribute('d') }; }) }); wipe.clear(); }
      top.remove();
      // 悬浮栏变成确认框，再变回来
      App.load('detail'); await wait(150); advance(600);
      const dock = phone.querySelector('.dock'), rect = () => { const r = dock.getBoundingClientRect(), b = phone.getBoundingClientRect(); return { x: r.left - b.left, y: r.top - b.top, w: r.width, h: r.height, r: parseFloat(dock.style.borderRadius) }; };
      const film = async (name, act) => { const list = [{ t: 0, ...rect() }]; act(); await wait(0); for (let i = 1; i <= 13; i++) { advance(20); list.push({ t: i * 20, ...rect() }); } out.dock.push({ name, frames: list }); advance(400); };
      const press = text => [...dock.querySelectorAll('.dock-in:not(.ghost) button')].find(b => b.textContent === text).click();
      await film('重启的确认框展开', () => press('重启')); await film('取消，收回去', () => press('取消'));
      // 看板流线图：把画布上的每一笔记下来
      const P = window.Path2D, strokes = []; window.Path2D = class extends P { constructor() { super(); this.pts = []; } moveTo(x, y) { super.moveTo(x, y); this.pts.push('M' + x.toFixed(2) + ' ' + y.toFixed(2)); } lineTo(x, y) { super.lineTo(x, y); this.pts.push('L' + x.toFixed(2) + ' ' + y.toFixed(2)); } };
      const ctx = CanvasRenderingContext2D.prototype, stroke = ctx.stroke; ctx.stroke = function (path) { if (path?.pts) strokes.push({ ink: this.strokeStyle, alpha: +this.globalAlpha.toFixed(3), width: this.lineWidth, d: path.pts.join('') }); return stroke.apply(this, arguments); };
      for (const id of ['daily', 'crowd', 'alerts']) { App.load(id); await wait(80); advance(20); strokes.length = 0; Object.assign(App.S, { v0: App.S.v0 + 1 }); App.commit({}); const c = phone.querySelector('.stream-canvas canvas'); (out.stream ??= []).push({ scene: id, w: parseFloat(c.style.width), h: parseFloat(c.style.height), strokes: strokes.splice(0), unit: null }); }
      window.Path2D = P; ctx.stroke = stroke;
      // 详情里的九根线：运行中，和停止后收成一根
      for (const id of ['detail', 'failed']) { App.load(id); await wait(80); advance(600); const box = App.layers.detail.querySelector('.ribbon'); out.ribbon.push({ scene: id, h: box.clientHeight, view: box.querySelector('svg').getAttribute('viewBox'), lines: [...box.querySelectorAll('path')].map(el => el.getAttribute('d')) }); }
      // 下载流线：每 100 毫秒来一段数据，再停 1 秒，最后收成一根
      const host = document.createElement('div'); host.style.cssText = 'display:grid;width:222px'; phone.append(host);
      const show = (got, calm) => preact.render(preact.h(Strands.Pour, { p: got, calm, label: '下载进度' }), host), snap = note => out.pour.push({ note, w: 222, lines: [...host.querySelectorAll('path[stroke-opacity]')].map(el => el.getAttribute('d')), rest: host.querySelector('.rest-line').getAttribute('d'), glint: host.querySelector('.glint').getAttribute('d'), glintAlpha: +(+host.querySelector('.glint').style.opacity).toFixed(4), dot: +host.querySelector('circle').getAttribute('cx'), dotAlpha: +(+host.querySelector('circle').style.opacity).toFixed(4) });
      show(.1, false); await wait(150); advance(1000 / 60); snap('第一帧');
      for (let i = 1; i <= 10; i++) { show(.1 + i * .05, false); advance(100, 1000 / 60); if (i === 5 || i === 10) snap('下了 ' + i * 100 + ' 毫秒'); }
      advance(1000, 1000 / 60); snap('停了 1 秒没有数据'); show(1, true); advance(130, 1000 / 60); snap('开始核对 130 毫秒'); advance(470, 1000 / 60); snap('核对 600 毫秒');
      preact.render(null, host); host.remove();
      return out;
    })()`);
    if (p.pageErrors.length) throw new Error(p.pageErrors[0]);
    return motion;
  } finally { await p.close(); }
}

function build(layouts, motion) {
  const main = layouts.find(l => l.w === 390 && l.fs === 1), files = {}, ids = Object.keys(main.scenes), errors = [];
  for (const l of layouts) for (const id of ids) for (const e of l.scenes[id].errors) errors.push(`${id}，${l.w} 宽 ${l.fs} 倍：${e}`);
  if (errors.length) throw new Error([...new Set(errors)].join('\n'));
  const one = v => JSON.stringify(v), rows = obj => `{\n${Object.entries(obj).map(([k, v]) => `    ${one(k)}: ${one(v)}`).join(',\n')}\n  }`;
  files['index.json'] = `{\n  "now": ${main.now}, "top": 40, "bottom": 24,\n  "scenes": ${one(ids)},\n  "theme": ${rows(main.theme)}\n}\n`;
  for (const id of ids) {
    const { name, group, machines, ui = {} } = main.input[id], style = {}, places = {};
    for (const [key, { ink, size, weight, fill, line, radius, fade }] of Object.entries(main.scenes[id].nodes)) style[key] = { ink, size, weight, fill, line, radius, fade };
    for (const l of layouts) places[`${l.w}x${l.fs}`] = Object.fromEntries(Object.entries(l.scenes[id].nodes).map(([key, { ink, size, weight, fill, line, radius, fade, ...rest }]) => [key, rest]));
    files[`scenes/${id}.json`] = `{\n  "name": ${one(name)}, "group": ${one(group)},\n  "ui": ${one(ui)},\n  "machines": ${one(machines)},\n  "style": ${rows(style)},\n${Object.entries(places).map(([k, v]) => `  "${k}": ${rows(v)}`).join(',\n')}\n}\n`;
  }
  const list = (key, all) => `  "${key}": [\n${all.map(v => `    ${one(v)}`).join(',\n')}\n  ]`;
  files['motion.json'] = `{\n  "size": ${one(motion.size)},\n${['wipes', 'dock', 'stream', 'ribbon', 'pour'].map(k => list(k, motion[k])).join(',\n')}\n}\n`;
  return files;
}

let code = 0;
try {
  const [motion, ...layouts] = await Promise.all([motionOf(), ...LAYOUTS.map(layoutOf)]), files = build(layouts, motion);
  fs.rmSync(out, { recursive: true, force: true }); // 整个目录都是这个脚本生成的
  for (const [name, text] of Object.entries(files)) { const file = path.join(out, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); }
  fs.writeFileSync(path.join(out, 'stamp.json'), `${JSON.stringify(stamp(), null, 1)}\n`);
  console.log(`导出 ${Object.keys(files).length} 个文件到 ${path.relative(process.cwd(), out)}`);
} catch (e) { code = 1; console.error(e.message); }
server.close(); await sleep(0); process.exit(code);

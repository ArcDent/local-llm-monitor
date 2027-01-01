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
  const used = new Set(), errors = [], pick = (box, q) => (box ? [...box.querySelectorAll(q)] : []);
  const name = (el, key, kind = 'text') => {
    if (!el) return;
    if (used.has(key)) errors.push(`名字重复：${key}`);
    if (el.dataset.k) errors.push(`同一个控件起了两个名字：${el.dataset.k}、${key}`);
    used.add(key); el.dataset.k = key; el.dataset.kind = kind;
  };
  const each = (box, q, key, kind) => pick(box, q).forEach((el, i) => name(el, typeof key === 'function' ? key(el, i) : `${key}.${i}`, kind));
  const one = (box, q, key, kind) => name(box?.querySelector(q), key, kind);
  const pill = (b, key) => { name(b, key, 'box'); name(b?.firstElementChild, `${key}.text`); };
  const axis = (box, q, key) => pick(box, q).forEach((el, i, all) => name(el, `${key}.${i === all.length - 1 ? 2 : i}`));
  const row = (el, k) => { name(el, k, 'box'); one(el, ':scope > span:first-of-type:not(.switch)', `${k}.name`); one(el, 'small', `${k}.tag`); one(el, '.right', `${k}.right`); };
  const toggle = (el, k) => { row(el, k); one(el, '.switch', `${k}.knob`, 'box'); };
  const num = (el, k) => { one(el, '.label', `${k}.label`); one(el, '.num', k); one(el, '.why', `${k}.why`); };
  phone.querySelectorAll('[data-k]').forEach(el => { delete el.dataset.k; delete el.dataset.kind; });
  const layer = pick(phone, '.layer:not(.rest)').at(-1), dock = phone.querySelector('.dock:not([hidden]):not([inert])'), popup = phone.querySelector('.popup');
  const sub = App.S.subShown?.kind, machine = App.S.machines[App.S.cur];

  // 页头、分组和跳转行。组名和白底各自按页面顺序编号，有的白底没有组名。
  one(layer, '.bar-top .icon:first-child', 'back', 'box'); one(layer, 'h1', 'title'); one(layer, '.fresh', 'head.fresh');
  one(layer, '.mh-name', 'head.machine', 'box'); one(layer, '.mh-name span', 'head.name');
  each(layer, '.list:not(.list .list), .mrows, .bind div:has(> .kv), .bind ul', 'group', 'box');
  pick(layer, '.sec-head h2.cap').forEach((el, i) => {
    name(el, `cap.${i}`);
    const b = el.parentElement.querySelector('.pill');
    if (!b) return;
    // 移到组名旁边的已有操作，保留安卓按用途起的名字。
    if (sub === 'box') pill(b, 'addr.add');
    else if (sub === 'frameworks' && i === 2) name(b, 'fw.scan', 'button');
    else if (sub === 'models') name(b, i === 0 ? 'models.dir.add' : 'models.refresh', 'button');
    else if (el.closest('.cfg-page')) name(b, el.closest('[data-part=rev]') ? 'cfg.rollback_healthy' : 'cfg.arg.add', 'button');
    else if (el.closest('.host-spec')) name(b, 'gpu.reprobe', 'button');
    else pill(b, `cap.act.${i}`);
  });
  pick(layer, '.li.go[data-row]').forEach(el => row(el, `row.${el.dataset.row}`));
  each(layer, '.seg-bar button', 'seg', 'button'); one(layer, '.seg-bar .glider', 'seg.line', 'box');
  pick(layer, '.note').forEach((el, i) => { name(el, `note.${i}`, 'note'); pick(el, '.pill').forEach((b, j) => pill(b, `note.${i}.act.${j}`)); });
  each(layer, 'p.empty', 'empty');
  row(layer.querySelector('.task-line'), 'task.line'); one(layer, '.task-line .task-bar', 'task.line.bar', 'box');
  one(layer, '.range-seg', 'metrics.range', 'box'); each(layer, '.range-seg button', 'metrics.range', 'button');
  one(layer, '.mhead-2 > p', 'metrics.tip'); one(layer, '.focus-pill', 'metrics.focus', 'button');
  one(layer, '.search label', 'find', 'box'); one(layer, '.search input', 'find.input', 'input'); one(layer, '.search .chip', 'find.only', 'button');
  one(layer, '.search .checkbox', 'find.only.check', 'box');

  // 看板
  pick(layer, '.todo-item').forEach((el, i) => { name(el, `todo.${i}`, 'box'); one(el, 'b', `todo.${i}.title`); one(el, 'small', `todo.${i}.text`); });
  one(layer, '.todo-more', 'todo.more', 'box'); one(layer, '.todo-more span', 'todo.more.text');
  const past = layer.querySelector('.past');
  one(past, 'button.go', 'past', 'box'); one(past, 'button.go > span', 'past.text');
  pick(past, 'li > div').forEach((el, i) => {
    const k = past.querySelector('button.go') ? `past.item.${i}` : 'past';
    name(el, k, 'box'); one(el, ':scope > span', `${k}.text`); one(el, '.pill', `${k}.dismiss`, 'button');
  });
  pick(layer, '.figs > div').forEach((el, i) => num(el, ['fig.gen', 'fig.proc', 'fig.queue'][i]));
  one(layer, '.sum', 'stream.sum'); one(layer, '.stream-canvas canvas', 'stream', 'box'); axis(layer, '.stream-axis span', 'stream.axis');
  one(layer, '.stream-main .waiting', 'stream.wait'); one(layer, '.rail-title', 'model.title');
  pick(layer, '.model-rail .mblock').forEach((el, i) => {
    // 第三格选中后仍是同一个入口，原来的「其余 N 个」换成名称和吞吐。
    const k = el.dataset.model === '_rest' ? 'model.rest' : `model.${i}`;
    name(el, k, 'box'); one(el, '.mark', `${k}.mark`, 'box'); one(el, 'b', el.classList.contains('rest-cell') ? 'model.rest.count' : `${k}.name`);
    one(el, ':scope > span:not(.mark)', `${k}.gen`);
  });
  one(layer, '.inst-sec-head h2', 'insts.title'); one(layer, '.inst-sec-head small', 'insts.count');
  pick(layer, '.inst-sec-head .pill').forEach(b => pill(b, b.querySelector('[data-icon=plus]') ? 'insts.launch' : 'insts.metrics'));
  pick(layer, 'li.inst').forEach(li => {
    const k = `inst.${li.dataset.inst}`, read = li.querySelector('.read-swap > div');
    name(li, k, 'box'); one(li, '.inst-open', `${k}.open`, 'box'); one(li, '.inst-top b', `${k}.name`); one(li, '.state', `${k}.state`); one(li, '.badge', `${k}.pending`);
    if (read.children.length) {
      one(read, 'b', `${k}.gen`); one(read, 'span:first-of-type', `${k}.queue`); one(read, 'span:nth-of-type(2)', `${k}.vram`);
    } else name(read, `${k}.read`);
    pick(li, '.inst-ops button').forEach(b => name(b, `${k}.${b.dataset.op === 'restart' ? 'restart' : 'stop'}`, b.classList.contains('btn') ? 'button' : 'box'));
  });
  one(layer, '.empty-box p', 'empty.text'); each(layer, '.empty-box .stack .btn', 'empty.act', 'button');
  one(layer, '.mboard h2', 'metrics.title'); pill(layer.querySelector('.mboard [data-op=pick]'), 'metrics.pick');
  pill(layer.querySelector('.mboard .sec-head .pill:not([data-op])'), 'metrics.insts');
  pick(layer, '.mcell').forEach((el, i) => {
    const k = `metric.${i}`; name(el, k, 'box'); one(el, '.mcell-k > span', `${k}.label`); one(el, '.scope', `${k}.tag`);
    one(el, '.mcell-k svg', `${k}.arrow`, 'box'); one(el, '.mcell-v', `${k}.value`); one(el, '.spark', `${k}.spark`, 'box');
  });
  const mexp = layer.querySelector('.mexp');
  name(mexp, 'mexp', 'box'); one(mexp, ':scope > p', 'mexp.note'); one(mexp, '.mexp-plot svg', 'mexp.plot', 'box');
  each(mexp, '.mexp-ticks span', 'mexp.tick'); axis(mexp, '.axis span', 'mexp.axis');
  pick(mexp, '.mexp-row').forEach((el, i) => {
    const k = `mexp.row.${i}`; name(el, k, 'box'); one(el, ':scope > span', `${k}.name`); one(el, 'small', `${k}.tag`); one(el, 'b', `${k}.val`);
  });
  row(layer.querySelector('.glance button'), 'glance'); one(layer, '.glance p', 'glance.text');

  // 显卡
  pick(layer, 'section.card').forEach((card, i) => {
    const k = `gpu.${i}`;
    one(card, '.card-main h2, .card-head b', `${k}.name`); one(card, '.card-main p, .card-head b i', `${k}.model`);
    one(card, '.temp > span', `${k}.temp`); one(card, '.temp > small', `${k}.over`);
    one(card, '.card-head', k, 'box'); each(card, '.card-head small > span', `${k}.sum`); one(card, '.card-head .task-bar', `${k}.bar`, 'box');
    pick(card, '.cells > div').forEach((el, j) => num(el, `${k}.${['power', 'util'][j]}`));
    each(card, '.vram-head > *', `${k}.vram`); one(card, '.track', `${k}.track`, 'box'); one(card, '.vram .pad p', `${k}.nosplit`);
    pick(card, '.part').forEach((el, j) => {
      const key = `${k}.part.${machine.gpus[i].parts[j]?.id ?? (el.classList.contains('part-other') ? 'other' : 'free')}`;
      name(el, key, 'note'); one(el, 'span', `${key}.name`);
    });
    pick(card, '.plot').forEach((el, j) => { const key = `${k}.plot.${j}`; each(el, '.plot-head span', `${key}.head`); one(el, 'svg.line', key, 'box'); axis(el, '.axis span', `${key}.axis`); });
    toggle(card.querySelector('[role=switch]'), `${k}.monitor`);
    const note = card.querySelector('.gpu-ctrl .go'); name(note, `${k}.note`, 'box'); one(note, 'span', `${k}.note.label`); one(note, '.right', `${k}.note.value`);
  });
  each(layer, '.host-spec dt', 'host.key'); each(layer, '.host-spec dd', 'host.value');

  // 生产实例详情
  if (layer === App.layers.detail) {
    one(layer, '.rename', 'rename', 'box'); one(layer, '.d-sub .state', 'state'); one(layer, '.d-sub .small', 'since'); one(layer, '.d-sub .badge', 'pending');
    one(layer, '.fail', 'fail', 'note'); one(layer, '.log', 'log'); pill(layer.querySelector('.fail .pill'), 'log.more');
    one(layer, '.d-cap', 'ribbon.cap'); one(layer, '.ribbon', 'ribbon', 'box');
    pick(layer, '.d-cells > div').forEach((el, i) => num(el, ['speed', 'ttft', 'kv', 'itl'][i]));
    pick(layer, '.cells.three > div').forEach((el, i) => num(el, ['res.vram', 'res.memory', 'res.cpu'][i]));
    one(layer, '.li.kv-block small', 'addr.label'); one(layer, '.kv-block code', 'addr.value'); one(layer, '.kv-block .icon', 'addr.more', 'box');
    one(layer, '.li.kv-block .pill', 'addr.edit_port', 'button'); one(layer, '.swap.kv-block small', 'model_ids.label');
    each(layer, '.id-chips > span', el => `model_ids.chip.${el.textContent}`, 'note'); one(layer, '.swap.kv-block .pill', 'model_ids.edit', 'button');
    row(layer.querySelector('.over .li.go'), 'runlog.toggle'); each(layer, '.facts dt', 'facts.key'); each(layer, '.facts dd', 'facts.value');
    const cfg = layer.querySelector('.cfg-page');
    name(cfg, 'cfg.root', 'box'); toggle(cfg?.querySelector('[role=switch]'), 'cfg.autostart');
    pick(cfg, '.pick-list .go').forEach((el, i) => row(el, ['cfg.fw', 'cfg.model_path'][i]));
    pick(cfg, '.arg-row').forEach((el, i) => {
      const k = `cfg.arg.${i}`; name(el, k, 'box'); one(el, 'code', `${k}.flag`); one(el, 'input', `${k}.input`, 'input'); one(el, '.icon', `${k}.del`, 'box');
    });
    one(cfg, '.arg-row + .li > span', 'cfg.estimate.label'); one(cfg, '.arg-row + .li .pill', 'cfg.estimate', 'button');
    row(cfg?.querySelector('.arg-row ~ .go'), 'cfg.preview'); one(cfg, '.btn.danger', 'cfg.delete', 'button');
    pick(cfg, '[data-part=rev] .li').forEach(el => {
      const k = `cfg.rev.${el.querySelector('b').textContent.slice(1)}`; name(el, k, 'box'); one(el, 'b', `${k}.number`);
      each(el, '.badge', `${k}.badge`); one(el, 'small', `${k}.desc`); one(el, '.pill', `${k}.rollback`, 'button');
    });
  }
  pick(layer, '.field, .field-sm').forEach((el, i) => {
    const cfg = el.closest('.cfg-page'), k = cfg ? ['cfg.host', 'cfg.port'][i] : `field.${i}`;
    if (cfg) name(el, k, 'box');
    if (sub === 'entry') name(el, 'forward.listen.input', 'box');
    one(el, ':scope > span', `${k}.label`); one(el, 'input', cfg ? `${k}.input` : k, 'input');
  });

  // 管理首页和子页
  each(layer, '.ops-quick .btn', 'ops.quick', 'button');
  if (sub === 'launch') {
    pick(layer, '.pick-list .go').forEach((el, i) => row(el, ['launch.fw.0', 'launch.model.0', 'launch.name', 'launch.adv'][i]));
    pick(layer, '.tier-row').forEach((el, i) => {
      const k = `tier.${['speed', 'long_context', 'concurrent'][i]}`; name(el, k, 'box'); one(el, 'b', `${k}.name`); one(el, '.badge', `${k}.fit`);
      one(el, '.tier-body > small', `${k}.meta.0`); one(el, '.fold-in small', `${k}.meta.1`); one(el, '.fold-in small + small', `${k}.basis`);
    });
  }
  if (sub === 'entry') {
    one(layer, '.entry-top .state', 'entry.state'); one(layer, '.entry-top small', 'entry.meta'); one(layer, '.entry-top code', 'entry.addr');
    pill(layer.querySelector('.entry-top .pill'), 'entry.act.0'); toggle(layer.querySelector('[role=switch]'), 'switch.0');
    pick(layer, '.list:not(.pick-list) > .go').forEach((el, i) => row(el, `go.${i}`));
    pick(layer, '.pick-list .go').forEach((el, i) => row(el, ['forward.security', 'forward.adopt'][i]));
  }
  if (sub === 'models' && App.S.subSeg === 'strata') {
    const fw = machine.frameworks.filter(f => f.framework === 'Strata'), families = Data.STRATA_FAMILIES;
    const choices = [fw.map(f => `strata.fw.${f.id}`), families.map(f => `strata.family.${f.id}`), families[0].contexts.map(n => `strata.context.${n}`), ['strata.mirror.official', 'strata.mirror.hf-mirror']];
    pick(layer, '.chips').forEach((group, i) => each(group, '.chip', (_, j) => choices[i][j], 'button'));
    one(layer, '.hint', 'strata.hint'); toggle(layer.querySelector('[role=switch]'), 'strata.vision');
    pick(layer, '.radio-row:has(b)').forEach(el => {
      const k = `strata.spec.${el.querySelector('b').textContent}`;
      name(el, k, 'box'); one(el, 'b', `${k}.name`); one(el, '.badge', `${k}.badge`); each(el, 'small', `${k}.desc`);
    });
    pick(layer, '.radio-row:has(.mono)').forEach((el, i) => { name(el, `strata.dir.${i}`, 'box'); one(el, '.mono', `strata.dir.${i}.name`); });
  } else if (sub === 'models') {
    pick(layer, '.li:has(.mono)').forEach((el, i) => {
      name(el, `models.dir.${i}`, 'box'); one(el, '.mono', `models.dir.${i}.name`); one(el, '.pill', `models.dir.del.${i}`, 'button');
    });
    pick(layer, '.search + .list .li').forEach((el, i) => {
      const k = `models.weight.${i}`; name(el, k, 'box'); one(el, 'span', `${k}.name`); one(el, 'small', `${k}.desc`);
    });
  }
  if (sub === 'frameworks') {
    one(layer, '.li.go', 'fw.dir.edit', 'box'); one(layer, '.li.go .mono', 'fw.dir.value');
    each(layer, '.chip', el => `fw.pick.${el.textContent.trim().toLowerCase()}`, 'button');
    pick(layer, '.radio-row').forEach((el, i) => { const k = `fw.rel.${i}`; name(el, k, 'box'); one(el, 'span', `${k}.name`); one(el, 'small', `${k}.desc.0`); });
  }
  // 任务页先列进行中的任务，最近记录排在后面。
  const live = t => ['running', 'queued'].includes(t.state);
  const tasks = sub === 'tasks' && [...machine.tasks].sort((a, b) => Number(live(b)) - Number(live(a)));
  if (sub === 'tasks') one(layer, '.bar-top .pill', 'tasks.refresh', 'button');
  pick(layer, '.fw-item').forEach((el, i) => {
    const k = sub === 'tasks' ? `task.${tasks[i].id}` : sub === 'takeover' ? `takeover.svc.${i}` : `fw.reg.${i}`;
    name(el, k, 'box'); one(el, 'b', `${k}.name`); one(el, '.fw-top small', `${k}.meta`); one(el, '.badge', `${k}.badge`);
    one(el, ':scope > p', `${k}.desc`); one(el, '.pour', `${k}.pour`, 'box');
    if (sub === 'tasks') { one(el, '.fw-top .pill', `${k}.cancel`, 'button'); one(el, '.row-pills .pill', `${k}.retry`, 'button'); }
    else if (sub === 'takeover') one(el, '.pill', `takeover.preview.${i}`, 'button');
    else { one(el, '.pill', `fw.refresh.${i}`, 'button'); one(el, '.pill.danger', `fw.del.${i}`, 'button'); }
  });
  pick(layer, '.auto-row').forEach(el => {
    const k = `auto.${el.dataset.aid}`; name(el, k, 'box'); one(el, 'b', `${k}.name`); one(el, 'small', `${k}.desc`);
    one(el, '.icon:first-child', `${k}.up`, 'box'); one(el, '.icon:last-child', `${k}.down`, 'box'); toggle(el.querySelector('.switch-btn'), `${k}.toggle`);
  });
  pick(layer, '.radio-dot').forEach(el => name(el, `${el.parentElement.dataset.k}.dot`, 'box'));

  // 设置、推理机器和通知
  one(layer, '.look', 'look', 'box'); one(layer, '.look .theme-ico', 'look.icon', 'box');
  one(layer, '.about', 'about', 'box'); one(layer, '.about b', 'about.name'); one(layer, '.about .small', 'about.version');
  const up = layer.querySelector('.up');
  pill(up?.querySelector('.about .pill'), 'up'); one(up, '.about .pill svg', 'up.icon', 'box');
  one(up, ':scope > p.good', 'up.right'); one(up, '.up-ver', 'up.version'); one(up, '.up-more [role=alert]', 'up.say');
  pill(up?.querySelector('.up-act .pill'), 'up.act'); one(up, '.pour', 'up.pour', 'box'); one(up, '.up-state', 'up.pct');
  one(up, '.cancel-slot', 'up.cancel.slot', 'box'); one(up, '.cancel-slot .icon', 'up.drop', 'box');
  pick(layer, '.addr').forEach((el, i) => {
    const k = `addr.${i}`; name(el.closest('li'), k, 'box'); one(el, 'b, .addr-open span', `${k}.url`); one(el, 'small', `${k}.state`);
    one(el, '.addr-open', `${k}.open`, 'box'); one(el, '.icon', `${k}.more`, 'box');
  });
  if (sub === 'box') {
    row(layer.querySelector('.li.go'), 'rekey'); row(layer.querySelector('div.li'), 'machine.version'); one(layer, '.btn.danger', 'unbind', 'button');
  }
  if (sub === 'notes') {
    one(layer, '.hint', 'sub'); one(layer, '.li.go', 'temp', 'box'); one(layer, '.go > span', 'temp.name'); one(layer, '.go .right', 'temp.value');
    pick(layer, '[role=switch]').forEach((el, i) => toggle(el, `switch.${['failed', 'crash', 'exited', 'queue', 'slow', 'hot', 'lost'][i]}`));
  }
  if (layer.classList.contains('bind')) {
    one(layer, 'p.soft', 'lead'); one(layer, '.finder', 'finder', 'box'); one(layer, '.ask-camera p', 'camera.title');
    one(layer, '.ask-camera .pill', 'camera.settings', 'button'); each(layer, '.btn', 'act', 'button');
    pick(layer, '.kv').forEach((el, i) => { name(el.children[0], `kv.${i}.key`); name(el.children[1], `kv.${i}.value`); });
    pick(layer, '.diff').forEach((el, i) => { one(el, 'b', `diff.${i}.name`); each(el, 'p', `diff.${i}`); });
  }

  // 悬浮栏、确认卡和选择指标面板
  if (dock) {
    name(dock, 'dock', 'box');
    pick(dock, '.tabs button').forEach((b, i) => { const k = `tab.${['dash', 'ops', 'gpu', 'set'][i]}`; name(b, k, 'button'); one(b, '.spot', `${k}.spot`, 'box'); });
    one(dock, '.glider', 'dock.line', 'box'); each(dock, '.acts .btn', 'dock.act', 'button'); one(dock, '.acts p', 'dock.text');
    const sure = dock.querySelector('.sure');
    name(sure, 'sure', 'box'); one(sure, '.sure-ico', 'sure.icon', 'box'); one(sure, 'b', 'sure.title'); one(sure, 'p', 'sure.text');
    one(sure, '.btn:first-child', 'sure.cancel', 'button'); one(sure, '.btn:last-child', 'sure.go', 'button');
  }
  const bar = dock || layer.querySelector('.inline-bar');
  one(bar, '.launch-fit b', 'dock.fit'); one(bar, '.launch-fit small', 'dock.addr'); one(bar, '.launch-bar .btn', 'dock.submit', 'button');
  one(bar, '.save-dock-top span', 'dock.hint'); pill(bar?.querySelector('.save-dock-top .pill'), 'dock.drop'); each(bar, '.save-dock-btns .btn', 'dock.save', 'button');
  const menu = popup?.querySelector('.menu');
  name(menu, 'menu', 'box');
  pick(menu, 'button').forEach((el, i) => {
    const k = `menu.${i}`; name(el, k, el.querySelector('b') ? 'box' : 'button');
    one(el, 'b', `${k}.name`); one(el, 'small', `${k}.text`); one(el, ':scope > span:nth-of-type(2)', `${k}.right`);
  });
  const sheet = popup?.querySelector('.sheet');
  if (sheet) {
    one(popup, '.sure-bg', 'sheet.backdrop', 'box'); name(sheet, 'sheet', 'box'); one(sheet, 'h1', 'sheet.title'); one(sheet, '.icon', 'sheet.close', 'box');
    one(sheet, '.sheet-top .small', 'metrics.current'); each(sheet, '.presets .pill', 'metrics.preset', 'button');
    pick(sheet, '.pick-grid').forEach((grid, i) => {
      name(grid.previousElementSibling, `metrics.group.${i}`);
      pick(grid, 'button').forEach((el, j) => { const k = `metrics.opt.${i}.${j}`; name(el, k, 'button'); one(el, '.checkbox', `${k}.check`, 'box'); });
    });
  }

  // 看得见的字和能点的东西，都要在某个有名字的控件里
  const seen = el => el.checkVisibility({ visibilityProperty: true }) && el.getBoundingClientRect().width > 0;
  for (const area of [layer, dock, popup]) {
    if (!area) continue;
    const walk = document.createTreeWalker(area, NodeFilter.SHOW_TEXT);
    while (walk.nextNode()) { const p = walk.currentNode.parentElement; if (walk.currentNode.nodeValue.trim() && seen(p) && !p.closest('svg') && !p.closest('[data-kind=text], [data-kind=note], [data-kind=button], [data-kind=input]')) errors.push(`没起名字的文字：${walk.currentNode.nodeValue.trim().slice(0, 30)}`); }
    area.querySelectorAll('button, input, select, [role=switch], [role=menuitem], .sure-bg, canvas, svg.line').forEach(el => { if (seen(el) && !el.dataset.k) errors.push(`没起名字的控件：${el.tagName} ${el.className?.baseVal ?? el.className} ${(el.getAttribute('aria-label') || el.textContent).slice(0, 30)}`); });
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
  const token = (el, prop, pseudo, stop) => {
    const theme = phone.closest('[data-theme]'), was = theme.dataset.theme;
    const read = t => {
      theme.dataset.theme = t;
      const value = getComputedStyle(el, pseudo)[prop];
      return rgb(stop === undefined ? value : value.match(/(?:rgba?|color)\([^)]+\)/g)[stop]);
    };
    const pair = `${read('light')}|${read('dark')}`; theme.dataset.theme = was;
    return pair === 'rgba(0, 0, 0, 0)|rgba(0, 0, 0, 0)' ? undefined : tokens[pair] || pair;
  };
  const paint = (el, pseudo, frame) => {
    const s = getComputedStyle(el, pseudo), gradient = el.matches('.mblock, .note, .fail') && s.backgroundImage.startsWith('linear-gradient');
    const fill = gradient ? token(el, 'backgroundImage', pseudo, 0) : token(el, 'backgroundColor', pseudo);
    if (!frame) return { fill };
    const fillEnd = gradient ? token(el, 'backgroundImage', pseudo, 1) : undefined;
    let lineWidth = parseFloat(s.borderTopWidth), line = lineWidth ? token(el, 'borderTopColor', pseudo) : undefined;
    if (s.boxShadow.includes('inset')) {
      // 选中边用扩张半径，异常行的左侧色条用水平偏移。外投影不是描边。
      const [x, , , spread] = s.boxShadow.match(/-?[\d.]+px/g).map(parseFloat);
      lineWidth = spread || x;
      if (lineWidth) line = token(el, 'boxShadow', pseudo, 0);
    }
    return { fill, fillEnd, line, lineWidth: lineWidth || undefined, radius: parseFloat(s.borderTopLeftRadius) || undefined };
  };
  phone.querySelectorAll('[data-k]').forEach(el => {
    const r = el.getBoundingClientRect(); if (!r.width && !r.height) return;
    const inPage = layer?.contains(el), top = inPage ? layer.getBoundingClientRect().top - layer.scrollTop : box.top, n = nodes[el.dataset.k] = { kind: el.dataset.kind }, place = q => { n.x = r1(q.left - box.left); n.y = r1(q.top - top); n.w = r1(q.right - q.left); n.h = r1(q.bottom - q.top); };
    if (!inPage) n.over = true; // 位置按整屏算，不随页面滚动
    place(r);
    // 图标、胶囊、选项和时间范围的可见框小于点击区，分别量两层。
    if (el.matches('button.icon, button.pill, button.chip, .range-seg button')) {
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
      if (n.lines || n.kind === 'input') {
        const lead = parts[0]?.parentElement || el, pseudo = el.matches(':placeholder-shown') ? '::placeholder' : null, f = getComputedStyle(lead, pseudo);
        Object.assign(style, { ink: token(lead, 'color', pseudo), size: parseFloat(f.fontSize) / scale, weight: +f.fontWeight });
      }
      // 绑定核对页的两行共用一块白底，背景和上圆角画在第一行。
      const face = el.firstElementChild?.matches('.kv') ? el.firstElementChild : el;
      Object.assign(style, paint(face, null, n.kind !== 'text'));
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
      // 与管理页 profile 一样，第一道弧对准快捷入口，第二道弧对准下面两组的整体中心。
      App.load('ops');
      const H = phone.clientHeight, y0 = phone.getBoundingClientRect().top;
      const blocks = q => [...App.layers.ops.querySelectorAll(q)].map(el => el.getBoundingClientRect())
        .filter(r => r.bottom - y0 > 40 && r.top - y0 < H - 40);
      const mid = rows => rows.length && (Math.max(0, rows[0].top - y0) + Math.min(H, rows.at(-1).bottom - y0)) / 2;
      const quick = mid(blocks('[data-ops-block=quick]')), rest = mid(blocks('[data-ops-block=core], [data-ops-block=sys]'));
      const ops = quick && rest - quick >= 200 ? [quick, rest] : [H * .28, H * .65];
      const at = { dash: [246], ops, gpu: [[96, 170], [196, 268], [292, 520], [548, 660], [684, 812]], set: [0, 150, 276, 372], detail: [420], box: [208], notes: [318], bind: [186, 300] };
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
    for (const [key, { ink, size, weight, fill, fillEnd, line, lineWidth, radius, fade }] of Object.entries(main.scenes[id].nodes)) style[key] = { ink, size, weight, fill, fillEnd, line, lineWidth, radius, fade };
    for (const l of layouts) places[`${l.w}x${l.fs}`] = Object.fromEntries(Object.entries(l.scenes[id].nodes).map(([key, { ink, size, weight, fill, fillEnd, line, lineWidth, radius, fade, ...rest }]) => [key, rest]));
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

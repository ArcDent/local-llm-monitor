/* 管理 API：设置分区、管理密钥、手机绑定二维码和调用方法。
   数据只在当前文档里保留，不访问正式接口，密钥是随机编的。交互见 .local/密钥页面/ 的三份终稿。 */
const FlowKeys = (() => {
  'use strict';
  const { h, s, text, set } = Kit;
  const KIND = { local: '本机', ts: 'Tailscale', lan: '局域网' };
  const SCOPES = {
    read: ['只读', '看状态、实时指标和生产实例日志，不能做任何操作。', ''],
    operate: ['看和启停', '除查看外，还能启动、停止和重启生产实例。', 'accent'],
    full: ['完全', '除看和启停外，还能新建、修改和删除生产实例，管理框架版本和模型。', 'warn'],
  };
  const NO_DOMAIN = '只能在本机、Tailscale 和局域网用';
  const LAN_NOTE = '局域网地址不加密，同一局域网里的其他设备可能看到管理密钥。';
  const LOCAL = { ip: '127.0.0.1', kind: 'local' }, TS = { ip: '100.64.0.10', kind: 'ts' }, LAN = { ip: '192.168.1.20', kind: 'lan' };

  const demoKeys = () => [
    { id: 'k3f9a2bc', name: '手机', scope: 'operate', domains: ['llm.example.com'], created: '2026-12-24 09:12', used: ['3 分钟前', '100.64.0.9'] },
    { id: '7hq2mx4d', name: '备份脚本', scope: 'read', domains: [], created: '2026-12-20 21:40', used: ['2 小时前', '127.0.0.1'] },
    { id: 'p8vw61ze', name: '部署用的 agent', scope: 'full', domains: ['ops.example.com', 'llm.example.com', 'agent.lab.example.net'], created: '2026-12-18 15:03', used: null },
  ];
  const base = () => ({
    on: true, saved: true, hosts: [LOCAL, TS, LAN, { ip: '10.0.8.4', kind: 'lan' }], picked: ['127.0.0.1', '100.64.0.10', '192.168.1.20'], port: 8766,
    bad: {}, next: '', loading: false, failRead: false, clash: false, keys: demoKeys(),
  });
  const K = base();
  const reset = patch => Object.assign(K, base(), patch);

  const random = (n, set = 'abcdefghjkmnpqrstvwxyz0123456789') => [...crypto.getRandomValues(new Uint8Array(n))].map(x => set[x % set.length]).join('');
  const hostOf = ip => K.hosts.find(x => x.ip === ip) || { ip, kind: 'lan', gone: true };
  const urlOf = (ip, port = K.port) => `http://${ip}:${port}`;
  const live = () => (K.on ? K.picked.filter(ip => !K.bad[ip]) : []);
  const domainsOf = keys => [...new Set(keys.flatMap(k => k.domains))];
  const summary = list => (!list.length ? NO_DOMAIN : list.length === 1 ? list[0] : `允许 ${list.length} 个域名`);
  /** 域名写错在哪。可以带端口以外的任何东西都不收。 */
  function domainProblem(value) {
    if (!value) return '请填写，不要的就去掉这一行';
    if (/:\/\//.test(value)) return '只写域名，不要带 https://';
    if (value.includes('/')) return '只写域名，不要带路径';
    if (value.includes('*')) return '不支持通配符，一行写一个域名';
    if (/^[\d.]+$/.test(value) || value.includes('[') || (value.match(/:/g) || []).length > 1) return '这里填域名，不填 IP 地址';
    if (value.includes(':')) return '不要带端口，端口在「手机会收到的地址」里填';
    if (value.length > 253 || !/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/.test(value)) return '这不是完整的域名，例如 llm.example.com';
    return '';
  }

  function create(ctx) {
    const { ico, createDisclosure, createSaveBar, openModal, closeModal, notice, moreButton, swap, values } = ctx;
    const btn = (label, onclick, cls = 'btn', props = {}) => h('button', { type: 'button', class: cls, onclick, ...props }, label);
    const link = (label, onclick, props = {}) => btn(label, onclick, 'accent-link', props);
    const field = (label, control, hint) => h('div', { class: 'field' }, h('label', { for: control.id }, label), control, hint);
    const mark = (cls, label, fg = '') => h('span', { class: 'status-mark' }, h('i', { class: `status-dot ${cls}` }), h('span', { class: fg }, label));
    const badge = scope => h('span', { class: `badge scope-${scope} ${SCOPES[scope][2]}` }, SCOPES[scope][0]);
    const banner = (tone, body, ...extra) => h('div', { class: `banner ${tone}` }, h('div', { class: 'banner-body' }, body), extra);
    /** 警告条：出现时直接显示完整，消失时才收高。 */
    const warn = (body, on = false) => { const disc = createDisclosure(h('div', { style: 'padding-top:8px' }, banner('warn', body)), on); return { el: disc.shell, show: next => disc.setOpen(next, null, next) }; };
    const wait = ms => new Promise(done => Kit.motion.schedule(ms, done));
    /** 复制成功返回 true。演示里可以让它失败一次。 */
    async function put(value) {
      if (K.next === 'copy') { K.next = ''; return false; }
      try { await navigator.clipboard.writeText(value); return true; } catch { return false; }
    }
    const copyLine = value => btn([value, ico('copy', 13)], async () => notice(await put(value) ? `已复制 ${value}` : '复制失败，请手动选中。', 'good'), 'copy-line mono', { 'data-verb': 'copy', 'aria-label': `复制基础地址 ${value}` });
    const copyBtn = (label, read, done = () => {}) => {
      const el = btn(label, async () => {
        const ok = await put(read());
        set(el, { 'aria-live': 'polite' }); // 只播报结果，换回原来的字时不播
        text(el, ok ? '已复制' : '请手动复制');
        done(ok);
        Kit.motion.schedule(2000, () => { set(el, { 'aria-live': null }); text(el, label); });
      }, 'btn sm', { 'data-verb': 'copy' });
      return el;
    };

    /** 一个问题两个选项，横排成一行。 */
    function pair(name, label, options, onPick) {
      const inputs = options.map(([id]) => h('input', { type: 'radio', name, value: id, onchange: () => onPick(id) }));
      const el = h('div', { class: 'entry-choices choice-pair', role: 'radiogroup', 'aria-label': label },
        options.map(([, title, note], i) => h('label', { class: 'entry-choice' }, inputs[i], h('span', null, h('b', null, title), h('small', { class: 'soft' }, note)))));
      return { el, pick: id => { for (const x of inputs) x.checked = x.value === id; } };
    }
    const group = (title, ...kids) => h('div', { class: 'key-group' }, h('h3', null, title), kids);
    /** 监听地址的勾选行。找不到网卡的留着标黄，仍然能取消。 */
    function hostRows(picked, onChange) {
      const rows = [...K.hosts, ...K.picked.filter(ip => !K.hosts.some(x => x.ip === ip)).map(hostOf)].map(host => h('label', { class: 'check-row addr-pick' },
        h('input', { type: 'checkbox', checked: picked.has(host.ip), onchange: e => { if (e.target.checked) picked.add(host.ip); else picked.delete(host.ip); onChange(); } }),
        h('span', { class: 'mono' }, host.ip), h('span', { class: 'soft' }, KIND[host.kind]), host.gone ? mark('warn', '当前未检测到这个网卡', 'warn-fg') : null));
      return h('div', { class: 'addr-picks' }, rows);
    }

    /* ---------- 新建密钥要填的内容 ---------- */
    /** where 返回准备监听的地址，给手机挑地址用；ready 表示已经开启。 */
    function keyFields({ who, where, ready, port = () => K.port }) {
      let touched = { name: false, scope: false }, scope = 'read', stamp = 0;
      const chosen = new Map(), ports = new Map();
      const name = h('input', { id: `k-name-${++serial}`, class: 'input', maxlength: 40, autocomplete: 'off', oninput: () => { touched.name = true; say(''); } });
      const why = h('p', { class: 'field-hint bad-fg', role: 'alert', hidden: true });
      const say = msg => { text(why, msg); why.hidden = !msg; set(name, { 'aria-invalid': msg ? 'true' : null }); };
      const radios = Object.entries(SCOPES).map(([id]) => h('input', { type: 'radio', name: `k-scope-${serial}`, value: id, onchange: () => { touched.scope = true; scope = id; advise(); } }));
      const tooLow = warn('选这一档，手机上就不能开启生产、改配置和管理模型。');
      const best = h('span', { class: 'badge accent' }, '推荐');
      /** 手机软件能做全部业务操作，所以推荐「完全」。 */
      const advise = () => { best.hidden = !phone(); tooLow.show(phone() && scope !== 'full'); };
      const scopes = h('div', { class: 'entry-choices', role: 'radiogroup', 'aria-label': '权限' }, Object.entries(SCOPES).map(([id, [label, note]], i) => h('label', { class: 'entry-choice' }, radios[i], h('span', null, h('b', null, label, id === 'full' ? best : null), h('small', { class: 'soft' }, note)))));
      const phone = () => who() === 'phone';
      const domains = domainFold([], () => addresses());
      const list = h('div', { class: 'addr-list' }), none = h('p', { class: 'field-hint', style: 'margin:0' }), over = h('p', { class: 'field-hint bad-fg', role: 'alert', hidden: true });
      const send = createDisclosure(group('手机会收到的地址', list, over, none));

      /** 局域网、Tailscale、域名的顺序，默认各带一个。 */
      function candidates() {
        const hosts = where().map(hostOf);
        const out = ['lan', 'ts'].flatMap(kind => hosts.filter(x => x.kind === kind).map((x, i) => ({ id: x.ip, kind, first: !i })));
        return [...out, ...domains.read().filter(x => !domainProblem(x)).map((x, i) => ({ id: x, kind: 'domain', first: !i }))];
      }
      const on = item => chosen.get(item.id) ?? item.first;
      const addrOf = item => (item.kind === 'domain' ? `https://${item.id}${(ports.get(item.id) || '443') === '443' ? '' : `:${ports.get(item.id)}`}` : urlOf(item.id, port()));
      function addresses() {
        const items = candidates(), focus = document.activeElement?.dataset?.port;
        list.replaceChildren(...items.map(item => {
          const isDomain = item.kind === 'domain', bad = K.bad[item.id];
          const state = isDomain ? h('span', { class: 'soft' }, '转发没验证过') : !ready() ? h('span', { class: 'soft' }, '还没开启') : bad ? mark(bad.wait ? 'warn' : 'bad', bad.wait ? '等待地址' : '没监听上') : mark('good', '监听中');
          const num = isDomain ? h('input', { class: 'input mono addr-port', 'data-port': item.id, value: ports.get(item.id) || '443', inputmode: 'numeric', 'aria-label': `${item.id} 的端口`, oninput: e => { ports.set(item.id, e.target.value.trim()); check(); } }) : null;
          return h('div', { class: 'addr-row' }, h('label', { class: 'check-row' }, h('input', { type: 'checkbox', checked: on(item), onchange: e => { chosen.set(item.id, e.target.checked); check(); } }),
            h('span', { class: 'mono' }, isDomain ? `https://${item.id}` : urlOf(item.id, port())), isDomain ? null : h('span', { class: 'soft' }, KIND[item.kind])), num, h('span', { class: 'addr-state' }, state));
        }));
        if (focus) list.querySelector(`[data-port="${focus}"]`)?.focus({ preventScroll: true });
        list.hidden = !items.length;
        text(none, !items.length ? '手机不能使用本机地址，请选择局域网、Tailscale 地址或填写域名。' : items.some(x => x.kind === 'domain') ? '' : '离开局域网后，需要连接 Tailscale 或添加域名。');
        none.className = `field-hint${items.length ? '' : ' warn-fg'}`;
        none.hidden = !none.textContent;
        check();
      }
      const picked = () => candidates().filter(on);
      const sent = () => picked().map(addrOf);
      function check(strict = false) {
        const all = picked(), badPort = all.find(x => x.kind === 'domain' && !(Number(ports.get(x.id) || 443) >= 1 && Number(ports.get(x.id) || 443) <= 65535));
        const long = all.length > 5 || new TextEncoder().encode(payload(sent(), `llmon_${'x'.repeat(8)}_${'x'.repeat(43)}`)).length > 400;
        const says = badPort ? '端口要填 1 到 65535' : long ? '地址太多或太长，二维码装不下，请去掉几个。' : strict && !all.length && candidates().length ? '至少勾选一个地址。' : '';
        text(over, says);
        over.hidden = !says;
        return !says && (all.length > 0 || !strict);
      }
      /** 换用途时只替换没手改过的默认值。 */
      function sync() {
        if (!touched.name) {
          let next = '';
          if (phone()) for (let i = 1; !next; i++) { const label = i === 1 ? '手机' : `手机 ${i}`; if (!K.keys.some(k => k.name === label)) next = label; }
          name.value = next;
        }
        set(name, { placeholder: phone() ? '例如 我的手机' : '例如 备份脚本' });
        if (!touched.scope) scope = phone() ? 'full' : 'read';
        for (const x of radios) x.checked = x.value === scope;
        advise();
        addresses();
        send.setOpen(phone(), null, !stamp++);
      }
      function validate() {
        const value = name.value.trim();
        const says = !value ? '请填写名称' : K.keys.some(k => k.name === value) ? `已经有一把叫「${value}」的密钥，换个名称才分得清` : '';
        say(says);
        const okDomains = domains.validate();
        const okSend = !phone() || check(true);
        if (says) name.focus(); else if (okDomains && !okSend) (list.querySelector('input') || domains.button).focus();
        return !says && okDomains && okSend;
      }
      const el = h('div', { class: 'stack' }, h('div', { class: 'entry-host' }, field('名称', name, why)),
        h('div', null, h('span', { class: 'field-label' }, '权限'), scopes, h('p', { class: 'field-hint', style: 'margin:8px 0 0' }, '哪一档都不能修改管理密钥、访问令牌、远程访问和管理 API 设置。'), tooLow.el),
        domains.el, send.shell);
      sync();
      return { el, name, sync, addresses, validate, domains, picked, read: () => ({ name: name.value.trim(), scope, domains: domains.read(), addrs: phone() ? sent() : [] }),
        dirty: () => touched.name || touched.scope || domains.read().length > 0, lock: on => lockAll(el, on) };
    }
    let serial = 0;
    const lockAll = (el, on) => { for (const node of el.querySelectorAll('input,button,select')) node.disabled = on; };

    /** 允许的域名：收起时一行摘要，展开后一行一个。 */
    function domainFold(start, onChange = () => {}, open = false) {
      const box = values({ list: start, label: '允许的域名', remove: '去掉', add: '添加域名', max: 10, placeholder: 'llm.example.com',
        check: (value, i, all) => domainProblem(value.toLowerCase()) || (all.findIndex(x => x.toLowerCase() === value.toLowerCase()) < i ? '和上面的重复' : ''),
        onChange: () => { changed(); onChange(); } });
      const read = () => [...new Set(box.read().map(x => x.toLowerCase()).filter(Boolean))];
      const used = domainsOf(K.keys).slice(0, 6);
      const tags = used.map(domain => btn([ico('plus', 12), h('span', null, domain)], () => { box.add(domain); }, 'template-item domain-tag mono'));
      const tagRow = used.length ? h('div', { class: 'stack-xs' }, h('span', { class: 'field-hint' }, '其他密钥用过的：'), h('div', { class: 'domain-tags' }, tags)) : null;
      const sum = h('span', { class: 'fold-summary' });
      const disc = createDisclosure(h('div', { class: 'fold-body stack-sm' }, box.el, tagRow, h('p', { class: 'field-hint', style: 'margin:0' }, `需要自己用 HTTPS 把这个域名转发到管理 API 的端口（当前 ${K.port}），并保留原来的 Host。`)), open);
      const button = btn([h('span', { class: 'fold-left' }, ico('chevRight', 14, 'fold-chev'), '允许的域名（选填）'), sum], () => show(!disc.isOpen()), 'fold-btn', { 'aria-expanded': String(open) });
      function show(on) { disc.setOpen(on, button); set(button, { 'aria-expanded': String(on) }); }
      function changed() {
        const list = read();
        text(sum, summary(list));
        set(sum, { title: list.length === 1 ? list[0] : null });
        sum.classList.toggle('is-default', !list.length);
        tags.forEach((tag, i) => { const had = list.includes(used[i]); tag.disabled = had || box.rows.length >= 10; tag.firstChild.replaceWith(ico(had ? 'check' : 'plus', 12)); });
      }
      changed();
      return { el: h('div', { class: 'fold-item' }, button, disc.shell), read, show, button, validate() {
        for (const row of [...box.rows]) if (!row.input.value.trim()) row.drop.click();
        const ok = box.validate();
        if (!ok) { show(true); box.rows.find(r => !r.error.hidden)?.input.focus({ preventScroll: true }); }
        return ok;
      } };
    }

    /* ---------- 只显示一次的结果 ---------- */
    const MACHINE = 'b2f1c0de9a7e4d15';
    const payload = (addr, key) => JSON.stringify({ t: 'llmon-bind', v: 1, id: MACHINE, addr, key });
    let hold = null; // 正在新建或弹窗开着时，后退、刷新和切分区都要先拦住
    const busy = { ask: () => notice('正在新建密钥，请等结果出来。', 'warn') };
    addEventListener('beforeunload', e => { if (hold) e.preventDefault(); });

    function showResult(key, secret, addrs, done) {
      const phone = addrs.length > 0, narrow = innerWidth <= 640;
      let copied = false, after = null;
      const secretCode = h('code', { class: 'mono', tabindex: 0, 'aria-label': '管理密钥，点一下全选', onclick: () => select() }, secret);
      const select = () => getSelection().selectAllChildren(secretCode);
      const onCopy = () => { if (getSelection().toString().includes(secret)) copied = true; };
      document.addEventListener('copy', onCopy);
      const copySecret = () => copyBtn('复制密钥', () => secret, ok => { if (ok) { copied = true; return; } reveal?.(true, true); select(); });
      let reveal = null;
      const well = (label, node, action) => h('div', { class: 'well secret-well' }, h('div', { class: 'row-between' }, h('span', { class: 'field-label' }, label), action), node);
      const baseUrl = live()[0] ? `${urlOf(live().find(ip => hostOf(ip).kind !== 'local') || live()[0])}/api/v1` : `${urlOf('127.0.0.1')}/api/v1`;
      const callRow = (label, value) => h('div', { class: 'call-row' }, h('span', { class: 'field-label' }, label), h('span', { class: 'mono call-value' }, value), copyBtn('复制', () => value));

      let body, code = null;
      if (!phone) {
        const sample = `curl -H "Authorization: Bearer <管理密钥>" \\\n  ${baseUrl}/instances`;
        body = [h('div', { class: 'call-list' }, callRow('基础地址', baseUrl)), well('管理密钥', secretCode, copySecret()), well('试一下，把 <管理密钥> 换成真的', h('code', { class: 'mono is-pre' }, sample), copyBtn('复制', () => sample))];
      } else {
        code = qrBox(payload(addrs, secret), () => reveal?.(true, true)); // 画不下就直接给手动填写
        const manual = [addrs.length > 1 ? h('div', { class: 'call-list' }, addrs.map((x, i) => callRow(i ? '' : '地址', x))) : h('div', { class: 'call-list' }, callRow('地址', addrs[0]))];
        if (narrow) {
          body = [h('p', { style: 'margin:0' }, '在这部手机手动绑定：在手机软件选「手动填写」，依次复制地址和密钥。切回网页若被刷新导致密钥消失，吊销后重来即可。'),
            ...manual, well('管理密钥', secretCode, copySecret()), h('h3', { class: 'qr-title' }, '用另一部手机扫码'), code.el];
        } else {
          const disc = createDisclosure(h('div', { class: 'stack-sm', style: 'padding-top:4px' }, ...manual, well('管理密钥', secretCode)));
          const fold = btn([ico('chevRight', 14, 'fold-chev'), '不能扫码？手动填写'], () => reveal(!disc.isOpen()), 'fold-left manual-fold', { 'aria-expanded': 'false' });
          reveal = (on, at = false) => { disc.setOpen(on, fold, at); set(fold, { 'aria-expanded': String(on) }); };
          body = [code.el, h('p', { class: 'field-hint qr-addrs' }, '手机会收到 ', h('span', { class: 'mono' }, addrs.join('、'))), h('div', null, h('div', { class: 'manual-bar' }, fold, copySecret()), disc.shell)];
        }
        if (code.failed) reveal?.(true, true);
      }
      const scroll = h('div', { class: 'modal-scroll stack-sm' }, body);
      const once = h('p', { class: 'field-hint', style: 'margin:0' }, '只显示这一次，关掉或刷新后都找不回来。密钥不会过期。');
      const status = h('div', { class: 'key-status', role: 'status' });

      /* 按钮行的位置始终不变，当场换成新按钮；说明文字从它上沿向上展开，盖住正文底部。 */
      const why = h('p', { class: 'bad-fg', role: 'alert', hidden: true });
      const ask = h('p', null);
      const doneBtn = btn('完成', () => (copied ? leave() : turn('sure')), 'btn primary');
      const dropBtn = btn('放弃这把密钥', () => turn('drop'), 'btn danger-ghost', { 'data-verb': 'danger' });
      const back = btn('再看看', () => { after = null; turn('main'); doneBtn.focus({ preventScroll: true }); }, 'btn primary');
      const revoke = btn('确认吊销', async () => {
        revoke.disabled = keep.disabled = true; text(revoke, '正在吊销'); why.hidden = true;
        await wait(700);
        revoke.disabled = keep.disabled = false; text(revoke, '确认吊销');
        if (K.next === 'revoke') { K.next = ''; text(why, '连不上服务，无法确认是否已吊销，请恢复连接后再试。'); why.hidden = false; roomFor(); revoke.focus({ preventScroll: true }); return; }
        K.keys = K.keys.filter(x => x !== key);
        leave(false);
        notice(`已吊销「${key.name}」。`);
      }, 'btn danger-solid', { 'data-verb': 'danger' });
      const keep = btn('取消', () => { why.hidden = true; turn('main'); dropBtn.focus({ preventScroll: true }); }, 'btn');
      const sureBtn = btn('确认关闭', () => leave(), 'btn');
      const says = createDisclosure(h('div', { class: 'key-ask', id: 'key-ask' }, ask, why)), actions = h('div', { class: 'modal-actions is-split' });
      const foot = h('div', { class: 'key-foot' }, h('div', { class: 'key-says' }, says.shell), actions);
      function turn(at) {
        actions.replaceChildren(...{ main: [dropBtn, doneBtn], sure: [sureBtn, back], drop: [keep, revoke] }[at]);
        if (at === 'main') { says.setOpen(false); scroll.style.paddingBottom = scroll.style.height = ''; return; }
        text(ask, at === 'drop' ? '吊销后，使用它的程序或手机会立刻连不上，无法恢复。' : phone ? '手机绑好了吗？关掉后二维码和密钥都看不到了。' : copied ? '关掉后再也看不到这把密钥。' : '还没有复制密钥，关掉后再也看不到。');
        scroll.style.height ||= `${scroll.offsetHeight}px`; // 弹窗不跟着变高
        says.setOpen(true);
        roomFor();
        (at === 'sure' ? back : keep).focus({ preventScroll: true });
      }
      /** 正文底部补上被盖住的高度，盖住的内容仍能滚出来。 */
      const roomFor = () => { scroll.style.paddingBottom = `${foot.querySelector('.key-ask').offsetHeight + 2}px`; };
      for (const b of [back, keep, sureBtn, revoke]) b.setAttribute('aria-describedby', 'key-ask');
      turn('main');
      /** 先把明文和二维码从页面里去掉，再关弹窗。 */
      function leave(kept = true) {
        document.removeEventListener('copy', onCopy);
        getSelection().removeAllRanges();
        hold = null;
        code?.destroy();
        scroll.style.height = `${scroll.offsetHeight}px`;
        text(secretCode, '');
        scroll.replaceChildren();
        const next = after;
        closeModal(false, done(kept));
        next?.();
      }
      openModal({ title: key.name, cls: 'entry-modal key-modal', locked: true, body: [once, scroll, status], foot });
      hold = { ask(go) { after = go; turn('sure'); }, close: () => leave(), say: msg => status.replaceChildren(banner('warn', msg)) };
      code?.fit();
    }

    /** 二维码。每格都是整数个物理像素，放大只换成更大的整数，不缩放图形。 */
    function qrBox(content, onTight = () => {}) {
      const grid = K.next === 'qr' ? null : FlowQR.matrix(content);
      if (!grid) {
        K.next = '';
        return { failed: true, el: banner('bad', '二维码没有生成出来。密钥已经建好，请用下面的手动填写。'), fit() {}, destroy() {} };
      }
      const { size, d } = FlowQR.path(grid);
      const svg = s('svg', { viewBox: `0 0 ${size} ${size}`, role: 'img', 'aria-label': '绑定手机的二维码', 'shape-rendering': 'crispEdges' }, s('rect', { width: size, height: size, fill: '#FFFFFF' }), s('path', { d, fill: '#151B2B' }));
      const plate = h('div', { class: 'qr-plate' }, svg);
      const zoom = btn('放大二维码', () => { big = !big; fit(true); }, 'btn sm', { 'aria-expanded': 'false', hidden: true });
      const narrowNote = h('p', { class: 'field-hint', style: 'margin:0', hidden: true }, '窗口太窄，放不下二维码。把窗口拉宽，或者手动填写。');
      const el = h('div', { class: 'qr-stage' }, plate, narrowNote, zoom);
      let big = false;
      function sizes() {
        const card = el.closest('.modal-card'), scroll = el.closest('.modal-scroll'), dpr = devicePixelRatio || 1;
        const wide = el.clientWidth - 2, tall = Number.parseFloat(getComputedStyle(card).maxHeight) - (card.offsetHeight - scroll.offsetHeight) - 56;
        const most = Math.floor(wide * dpr / size), normal = Math.min(most, Math.max(4, Math.round(4 * dpr)));
        if (most < 4) return null;
        return { normal: normal / dpr, large: Math.max(normal, Math.min(most, Math.floor(tall * dpr / size))) / dpr };
      }
      function fit(moving = false) {
        if (!el.isConnected) return;
        const at = sizes(), tight = !at;
        plate.hidden = tight; narrowNote.hidden = !tight;
        if (tight) { zoom.hidden = true; onTight(); return; }
        const had = document.activeElement === zoom;
        zoom.hidden = at.large / at.normal < 1.15;
        if (zoom.hidden) { big = false; if (had) el.closest('.modal-card').querySelector('[data-verb="copy"]')?.focus({ preventScroll: true }); }
        const cell = big ? at.large : at.normal, side = cell * size;
        text(zoom, big ? '缩小' : '放大二维码');
        set(zoom, { 'aria-expanded': String(big) });
        // 途中始终用大的那张图跟着外框缩小，到位才换成目标大小，静止时每格是整数个物理像素。
        const from = Number.parseFloat(plate.style.width) || side, most = Math.max(from, side);
        const fitTo = (px, base = px) => { for (const [node, at] of [[plate, px], [svg, base]]) Object.assign(node.style, { width: `${at}px`, height: `${at}px` }); svg.style.transform = px === base ? '' : `scale(${px / base})`; };
        run?.cancel(); run = null;
        if (!moving || Kit.still()) { fitTo(side); return; }
        fitTo(from, most);
        let free = false;
        const scroll = el.closest('.modal-scroll'), stop = () => { free = true; };
        for (const type of ['wheel', 'touchstart', 'keydown']) scroll.addEventListener(type, stop, { once: true, passive: true });
        run = Kit.tween(FlowChanges.TURN_MS, p => {
          fitTo(from + (side - from) * p, most);
          if (free || !big) return;
          // 尽量露出「缩小」，但二维码的上边不能滚出去。
          const s = scroll.getBoundingClientRect(), low = zoom.getBoundingClientRect().bottom - s.bottom + 4, top = plate.getBoundingClientRect().top - s.top - 2;
          if (low > 0) scroll.scrollTop += Math.max(0, Math.min(low, top));
        }, () => { run = null; fitTo(side); }, { ease: Kit.ease.flow });
      }
      let run = null;
      const again = () => fit();
      addEventListener('resize', again);
      return { el, fit, destroy() { removeEventListener('resize', again); run?.cancel(); svg.replaceChildren(); } };
    }

    /* ---------- 怎么调用 ---------- */
    function openCall() {
      const list = live().map(ip => [urlOf(ip), `${urlOf(ip)}，${KIND[hostOf(ip).kind]}`]), domains = domainsOf(K.keys).map(x => [`https://${x}`, `https://${x}，域名`]);
      const all = [...list, ...domains];
      const value = h('span', { class: 'mono call-value' }), sample = h('code', { class: 'mono is-pre' }), note = h('p', { class: 'field-hint', style: 'margin:0' }, '转发是否配通，这里验证不了。转发时要保留原来的 Host。对外端口不是 443 时，要在域名后面加上 :端口。');
      const pick = h('select', { id: 'k-call', class: 'select mono', onchange: () => fill() }, all.map(([v, label]) => h('option', { value: v }, label)));
      function fill() {
        const url = `${pick.value}/api/v1`;
        text(value, url);
        text(sample, `curl -H "Authorization: Bearer <管理密钥>" ${url}/info\ncurl -H "Authorization: Bearer <管理密钥>" ${url}/instances`);
        note.hidden = !pick.value.startsWith('https:');
      }
      if (all.length) fill();
      const fact = (label, ...text) => [h('dt', null, label), h('dd', null, text)];
      openModal({ title: '怎么调用管理 API', cls: 'entry-modal', cancelLabel: '关闭', body: h('div', { class: 'modal-scroll stack-sm' },
        K.on ? null : banner('warn', '管理 API 还没开启，开启后才能连上。'), K.keys.length ? null : banner('accent', '还没有管理密钥，先在清单里新建一把。'),
        all.length ? [field('从哪里调用', pick), note, h('div', { class: 'call-list' }, h('div', { class: 'call-row' }, h('span', { class: 'field-label' }, '基础地址'), value, copyBtn('复制', () => value.textContent))),
          h('div', { class: 'well secret-well' }, h('div', { class: 'row-between' }, h('span', { class: 'field-label' }, '把 <管理密钥> 换成真的'), copyBtn('复制', () => sample.textContent)), sample)] : null,
        h('div', { class: 'well secret-well' }, h('div', { class: 'row-between' }, h('span', { class: 'field-label' }, '在这台机器上，不用密钥'), copyBtn('复制', () => 'llmon ls')), h('code', { class: 'mono' }, 'llmon ls')),
        h('h3', { class: 'qr-title' }, '连不上时'), h('dl', { class: 'adopt-facts' },
          fact('连接被拒绝', '看是否开启、这个地址是否在监听。'), fact('401', '密钥不对，或者已经吊销。'), fact('403', '按报错看是权限不够、域名不允许，还是从浏览器里直接调用。'), fact('421', '检查地址、端口，以及反代或隧道有没有保留原来的 Host。'))) });
    }

    /* ---------- 设置分区 ---------- */
    function stateWord() {
      if (!K.on) return ['off', '已关闭'];
      const ok = live().length, all = K.picked.length;
      return ok === all ? ['good', all > 1 ? `${all} 个地址监听中` : '监听中'] : ok ? ['warn', `${all} 个地址中 ${ok} 个监听中`] : ['bad', all > 1 ? '所有地址都没监听上' : '没监听上'];
    }
    function listen(on, picked, port) {
      Object.assign(K, { on, saved: true, picked: [...picked], port, bad: K.clash && on ? Object.fromEntries([...picked].map(ip => [ip, { why: `端口 ${port} 已被其他程序占用` }])) : {} });
      K.clash = false;
    }
    const badRows = () => K.picked.filter(ip => K.bad[ip]).map(ip => h('div', { class: 'line-item addr-bad' }, mark(K.bad[ip].wait ? 'warn' : 'bad', urlOf(ip), 'mono'), h('p', { class: 'field-hint' }, K.bad[ip].why)));
    function mint({ name, scope, domains }) {
      const id = random(8), key = { id, name, scope, domains, created: '刚刚', used: null };
      K.keys.unshift(key);
      return [key, `llmon_${id}_${random(43, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_')}`];
    }
    const lost = name => `没有收到结果，请先看密钥清单。如果「${name}」已在列表里，吊销它再新建一把。`;

    function section(scene, { onDirty, demo, remote = true }) {
      const host = h('div'), heading = h('h2', { tabindex: -1 }, '管理 API');
      let bar = null, check = () => {}, showNew = () => {};

      /* 第一次用：给谁用、哪里能用、第一把密钥，一次提交 */
      function first() {
        let who = 'app', where = 'local', touched = false, forced = false;
        const ts = K.hosts.filter(x => x.kind === 'ts'), others = K.hosts.some(x => x.kind !== 'local');
        const picked = new Set(ts.length === 1 ? [ts[0].ip] : []);
        const port = h('input', { id: 'k-port', class: 'input mono api-port', value: K.port, inputmode: 'numeric', oninput: () => { portWhy.hidden = true; form.addresses(); } });
        const portWhy = h('p', { class: 'field-hint bad-fg', role: 'alert', hidden: true }), hostWhy = h('p', { class: 'field-hint bad-fg', role: 'alert', hidden: true });
        const lan = warn(LAN_NOTE);
        const hosts = createDisclosure(h('div', { style: 'padding-top:4px' }, others ? hostRows(picked, () => { hostWhy.hidden = true; lan.show([...picked].some(ip => hostOf(ip).kind === 'lan')); form.addresses(); }) : '', hostWhy, lan.el));
        const nowhere = createDisclosure(h('p', { class: 'field-hint', style: 'margin:0;padding-top:8px' }, '没有检测到局域网或 Tailscale 地址。用反向代理或隧道配合下面的域名也能连接。'));
        const whoPick = pair('k-who', '给谁用', [['app', '给程序用', '脚本或 agent'], ['phone', '给手机用', '扫码绑定']], id => {
          who = id;
          if (!touched && others) setWhere(id === 'phone' ? 'net' : 'local');
          form.sync();
          if (id === 'phone' && !others) form.domains.show(true);
          nowhere.setOpen(!others && (id === 'phone' || where === 'net'));
        });
        const wherePick = pair('k-where', '哪里能用', [['local', '只在本机', '127.0.0.1'], ['net', '其他设备也能用', 'Tailscale 或局域网']], id => { touched = true; setWhere(id); form.addresses(); });
        const chosen = () => (where === 'local' || !others ? ['127.0.0.1'] : [...picked]);
        function setWhere(id) { where = id; wherePick.pick(id); hosts.setOpen(others && id === 'net'); nowhere.setOpen(!others && (who === 'phone' || id === 'net')); }
        const form = keyFields({ who: () => who, where: chosen, ready: () => false, port: () => port.value.trim() || 8766 });
        whoPick.pick(who); wherePick.pick(where);
        const says = h('div', { role: 'alert' }), go = btn('开启并新建', () => submit(true), 'btn primary lg', { 'data-verb': 'commit' }), only = btn('只开启，暂不建密钥', () => submit(false), 'btn lg');
        async function submit(withKey) {
          const n = Number(port.value.trim());
          if (!chosen().length) { text(hostWhy, '至少勾选一个地址。'); hostWhy.hidden = false; hosts.shell.querySelector('input').focus(); return; }
          if (!(Number.isInteger(n) && n >= 1024 && n <= 65535)) { text(portWhy, '端口要填 1024 到 65535 的整数'); portWhy.hidden = false; port.focus(); return; }
          if (withKey && !form.validate()) return;
          lockAll(el, true);
          text(withKey ? go : only, withKey ? '正在新建' : '正在开启');
          hold = busy;
          await wait(600);
          hold = null;
          if (!forced) listen(true, chosen(), n);
          const data = form.read(), usable = who === 'phone' ? form.picked().some(x => x.kind !== 'domain' && !K.bad[x.id]) || (form.picked().some(x => x.kind === 'domain') && live().length) : live().length;
          if (withKey && !usable && !forced) {
            forced = true;
            lockAll(el, false);
            text(go, '仍然新建'); text(only, '先不建密钥');
            only.onclick = () => { swap(host, paint); heading.focus({ preventScroll: true }); };
            says.replaceChildren(h('div', { class: 'banner warn' }, h('div', { class: 'banner-title' }, '管理 API 已开启，以下地址还没监听上：'), h('div', { class: 'line-list' }, badRows())));
            says.scrollIntoView({ block: 'nearest' });
            go.focus({ preventScroll: true });
            return;
          }
          if (!withKey) { swap(host, paint); focusHead(); notice('管理 API 已开启，还没有密钥。'); return; }
          if (K.next === 'create') {
            K.next = '';
            paint();
            showNew({ who, data, why: '管理 API 已开启，但密钥没有建成：连不上服务，请再试一次。', at: true });
            return;
          }
          const [key, secret] = mint(data);
          fresh = key;
          paint();
          if (host.getBoundingClientRect().top < 72) heading.scrollIntoView({ block: 'center', behavior: 'instant' });
          showResult(key, secret, data.addrs, settle);
        }
        const el = h('div', { class: 'stack api-form' }, group('给谁用', whoPick.el), group('哪里能用', wherePick.el, hosts.shell, nowhere.shell, h('div', { class: 'inline-field' }, h('label', { for: 'k-port' }, '端口'), port), portWhy),
          group('第一把管理密钥', form.el), says, h('div', { class: 'row' }, go, only));
        return el;
      }
      const focusHead = () => { const el = host.querySelector('.entry-head b'); if (el) { el.tabIndex = -1; el.focus({ preventScroll: true }); if (el.getBoundingClientRect().top < 72) host.scrollIntoView({ block: 'start', behavior: 'instant' }); } };

      /* 开启以后：状态、清单、监听设置 */
      let fresh = null, settle = () => {}, leaveNew = () => {};
      function daily() {
        const status = h('div'), list = h('div', { class: 'line-list' }), missing = h('p', { class: 'soft', role: 'status', hidden: true }), title = h('h2');
        const find = h('input', { id: 'k-find', class: 'input model-search', type: 'search', placeholder: '按名称、编号或域名找', 'aria-label': '查找管理密钥', oninput: () => rowsNow() });
        const refs = new Map();

        /* 新建 */
        const newHost = h('div'), newDisc = createDisclosure(newHost);
        const newBtn = btn('新建管理密钥', () => (newDisc.isOpen() ? closeNew() : showNew()), 'btn primary', { 'data-verb': 'add', 'aria-expanded': 'false' });
        let form = null;
        const quiet = () => { newBtn.className = newDisc.isOpen() || bar?.isOn() ? 'btn' : 'btn primary'; };
        function closeNew() { newDisc.setOpen(false, newBtn); set(newBtn, { 'aria-expanded': 'false' }); form = null; onDirty(Boolean(bar?.isOn())); quiet(); newBtn.focus({ preventScroll: true }); }
        leaveNew = closeNew;
        showNew = ({ who: start = 'app', data = null, why = '', at = false } = {}) => {
          let who = start;
          const says = h('div', { role: 'alert' });
          form = keyFields({ who: () => who, where: () => K.picked, ready: () => K.on });
          const whoPick = pair('k-who2', '给谁用', [['app', '给程序用', '脚本或 agent'], ['phone', '给手机用', '扫码绑定']], id => { who = id; form.sync(); offNow(); });
          whoPick.pick(who);
          if (data) { form.name.value = data.name; form.name.dispatchEvent(new Event('input')); }
          const go = btn('新建', submit, 'btn primary', { 'data-verb': 'commit' });
          function offNow() {
            go.disabled = !K.on && who === 'phone';
            says.replaceChildren(...(why ? [banner('bad', why)] : K.on ? [] : who === 'phone'
              ? [h('div', { class: 'banner warn' }, h('div', { class: 'banner-head' }, h('div', { class: 'banner-body' }, '先开启管理 API，手机才能连接。'), btn('去开启', () => { settings.scrollIntoView({ block: 'center', behavior: Kit.still() ? 'instant' : 'smooth' }); chk.focus({ preventScroll: true }); })))]
              : [banner('accent', '管理 API 还没开启，建好后要开启才能用。')]));
          }
          async function submit() {
            why = '';
            offNow();
            if (!form.validate()) return;
            const read = form.read();
            lockAll(newHost, true); text(go, '正在新建');
            hold = busy;
            await wait(600);
            hold = null;
            lockAll(newHost, false); text(go, '新建'); offNow();
            if (K.next === 'lost') { K.next = ''; mint(read); says.replaceChildren(banner('bad', lost(read.name))); change(() => {}); says.scrollIntoView({ block: 'nearest' }); return; }
            if (K.next === 'create') { K.next = ''; says.replaceChildren(banner('bad', '没有建成：连不上服务，请再试一次。')); return; }
            const [key, secret] = mint(read), late = K.next === 'refresh';
            if (late) K.next = '';
            fresh = key;
            find.value = '';
            rowsNow();
            showResult(key, secret, read.addrs, settle);
            if (late) hold.say('密钥已新建，清单刷新失败。');
            newDisc.setOpen(false, null, true); set(newBtn, { 'aria-expanded': 'false' }); form = null; onDirty(Boolean(bar?.isOn())); quiet();
          }
          redrawNew = offNow;
          offNow();
          newHost.replaceChildren(h('div', { class: 'stack api-form key-new' }, group('给谁用', whoPick.el), form.el, says, h('div', { class: 'row' }, go, btn('取消', closeNew, 'btn ghost', { 'data-verb': 'cancel' }))));
          newDisc.setOpen(true, null, at); set(newBtn, { 'aria-expanded': 'true' }); quiet();
          form.name.focus({ preventScroll: true });
        };
        let redrawNew = () => {};
        /** 弹窗关掉以后，新的一行才进清单，看得见它落在哪。 */
        settle = kept => {
          const key = fresh;
          fresh = null;
          change(() => {});
          const row = kept && refs.get(key.id);
          if (!row) return newBtn;
          FlowChanges.arrive(row.el);
          return row.name;
        };

        /* 清单 */
        function rowFor(key) {
          let ref = refs.get(key.id);
          if (ref) return ref;
          const name = h('span', { class: 'line-name', tabindex: -1 }), tag = h('span'), sub = h('div', { class: 'line-sub key-sub' }), slot = h('div'), disc = createDisclosure(slot);
          let mode = '';
          const show = (next, ...body) => {
            mode = next;
            if (next) { if (disc.isOpen() && !disc.shell.style.height) swap(slot, () => slot.replaceChildren(...body)); else slot.replaceChildren(...body); }
            disc.setOpen(Boolean(next));
            draw();
          };
          const cancel = () => { show(''); more.focus({ preventScroll: true }); };
          const details = () => show(mode === 'domains' ? '' : 'domains', h('div', { class: 'entry-inline key-domains' }, key.domains.map(x => h('div', { class: 'mono' }, x)), h('div', { class: 'soft' }, `创建于 ${key.created}`)));
          function edit() {
            let scope = key.scope;
            const input = h('input', { id: `ke-${key.id}`, class: 'input', value: key.name, maxlength: 40, autocomplete: 'off', oninput: () => { why.hidden = true; } }), why = h('p', { class: 'field-hint bad-fg', role: 'alert', hidden: true });
            const domains = domainFold(key.domains, () => {}, key.domains.length > 0);
            const says = h('div', { role: 'alert' });
            const save = btn('保存更改', async () => {
              const value = input.value.trim(), bad = !value ? '请填写名称' : K.keys.some(k => k !== key && k.name === value) ? `已经有一把叫「${value}」的密钥，换个名称才分得清` : '';
              text(why, bad); why.hidden = !bad;
              if (bad) { input.focus(); return; }
              if (!domains.validate()) return;
              lockAll(slot, true); text(save, '保存中');
              await wait(400);
              if (K.next === 'gone') {
                K.next = '';
                K.keys = K.keys.filter(k => k !== key);
                FlowChanges.fade(ref.el);
                change(() => refs.delete(key.id));
                newBtn.focus({ preventScroll: true });
                notice('这把密钥已经不在了，清单已更新。', 'warn');
                return;
              }
              Object.assign(key, { name: value, scope, domains: domains.read() });
              cancel();
              notice(`「${key.name}」已更新，马上生效。`);
            }, 'btn primary', { 'data-verb': 'commit' });
            const radios = Object.entries(SCOPES).map(([id, [label, note]]) => h('label', { class: 'entry-choice' }, h('input', { type: 'radio', name: `ke-s-${key.id}`, checked: id === scope, onchange: () => { scope = id; } }), h('span', null, h('b', null, label), h('small', { class: 'soft' }, note))));
            show('edit', h('div', { class: 'stack api-form key-edit' }, h('div', { class: 'soft' }, `创建于 ${key.created}`), h('div', { class: 'entry-host' }, field('名称', input, why)),
              h('div', null, h('span', { class: 'field-label' }, '权限'), h('div', { class: 'entry-choices', role: 'radiogroup', 'aria-label': '权限' }, radios)), domains.el, says,
              h('div', { class: 'row' }, save, btn('取消', cancel, 'btn ghost', { 'data-verb': 'cancel' }), h('span', { class: 'field-hint' }, '更改马上生效，不用换密钥。'))));
            input.focus({ preventScroll: true });
          }
          const more = moreButton('更多操作', `key-${key.id}`, () => [{ label: '编辑', run: edit }, { label: '吊销', danger: true, run: () => openModal({
            title: `吊销「${key.name}」？`, body: h('p', { style: 'margin:0' }, '吊销后，使用它的程序或手机会立刻连不上，无法恢复。'), confirmLabel: '确认吊销', confirmCls: 'btn danger-solid',
            onConfirm: () => {
              K.keys = K.keys.filter(k => k !== key);
              FlowChanges.fade(ref.el);
              change(() => refs.delete(key.id));
              notice(`已吊销「${key.name}」。`);
              return newBtn;
            },
          }) }]);
          function draw() {
            text(name, key.name);
            set(more, { 'aria-label': `${key.name} 的更多操作` });
            tag.replaceChildren(badge(key.scope));
            const [when, from] = key.used || [], extra = key.domains.length - 1;
            sub.replaceChildren(h('span', { class: 'mono' }, key.id),
              key.domains.length ? h('span', { class: 'key-domain' }, h('span', { class: 'mono key-domain-one' }, key.domains[0]), link(extra > 0 ? (mode === 'domains' ? '收起' : `还有 ${extra} 个`) : mode === 'domains' ? '收起' : '详情', details, { 'aria-expanded': String(mode === 'domains') }))
                : h('span', null, NO_DOMAIN),
              h('span', { class: 'key-used' }, !key.used ? '还没用过' : from === '127.0.0.1' ? `${when}，来自本机或本机代理、隧道` : `${when}，来自 ${from}`));
          }
          ref = { el: h('div', { class: 'line-item', 'data-key': key.id }, h('div', { class: 'line-row key-row' }, h('div', { class: 'line-main' }, h('div', { class: 'key-top' }, name, tag), sub), more), disc.shell), name, draw };
          refs.set(key.id, ref);
          return ref;
        }
        function rowsNow() {
          const word = find.value.trim().toLowerCase(), all = K.keys.filter(k => k !== fresh);
          const hit = all.filter(k => [k.name, k.id, ...k.domains].some(x => x.toLowerCase().includes(word)));
          list.replaceChildren(...hit.map(k => { const ref = rowFor(k); ref.draw(); return ref.el; }));
          find.hidden = all.length <= 8;
          list.hidden = !hit.length;
          missing.hidden = Boolean(hit.length);
          text(missing, all.length ? `没有和「${find.value.trim()}」匹配的密钥。` : '还没有管理密钥，新建以后程序和手机才能连上。');
          text(title, all.length ? `管理密钥 ${all.length} 把` : '管理密钥');
        }
        const change = fn => FlowChanges.resize(list, () => FlowChanges.move(() => [...refs].filter(([, r]) => r.el.isConnected).map(([k, r]) => [k, r.el]), () => { fn(); rowsNow(); }));

        /* 状态 */
        function head() {
          const [dot, word] = stateWord(), ok = live(), bad = badRows();
          status.replaceChildren(h('div', { class: 'entry-head api-state' }, h('div', { class: 'stack-xs' }, h('div', { class: 'row' }, h('span', { class: 'status-mark', role: 'status' }, h('i', { class: `status-dot ${dot}` }), h('b', null, word))),
            ok.slice(0, 3).map(ip => h('div', null, copyLine(`${urlOf(ip)}/api/v1`))), ok.length > 3 ? h('div', null, link(`还有 ${ok.length - 3} 个`, openCall)) : null),
          h('div', { class: 'row' }, btn('怎么调用', openCall, 'btn', { 'data-verb': 'peek' }), btn('修改设置', () => { settings.scrollIntoView({ block: 'start', behavior: Kit.still() ? 'instant' : 'smooth' }); chk.focus({ preventScroll: true }); }))),
          bad.length && K.on ? h('div', { class: 'line-list api-bad' }, bad) : '');
        }

        /* 监听设置 */
        const D = { on: K.on, picked: new Set(K.picked), port: String(K.port) };
        const chk = h('input', { type: 'checkbox', checked: D.on, onchange: e => { D.on = e.target.checked; dirty(); } });
        const port = h('input', { id: 'k-port2', class: 'input mono api-port', value: D.port, inputmode: 'numeric', oninput: e => { D.port = e.target.value.trim(); portWhy.hidden = true; dirty(); } });
        const portWhy = h('p', { class: 'field-hint bad-fg', role: 'alert', hidden: true }), hostWhy = h('p', { class: 'field-hint bad-fg', role: 'alert', hidden: true });
        const lan = warn(LAN_NOTE, [...D.picked].some(ip => hostOf(ip).kind === 'lan'));
        const picks = h('div');
        const again = createDisclosure(h('p', { class: 'field-hint', style: 'margin:0;padding-bottom:10px' }), !K.on && K.keys.length > 0);
        const settings = h('section', { class: 'list-group api-form', 'aria-label': '监听设置' }, h('div', { class: 'pick-head' }, h('h2', null, '监听设置')),
          h('label', { class: 'check-row' }, chk, '启用管理 API'), again.shell,
          h('div', { class: 'stack' }, h('div', null, h('span', { class: 'field-label' }, '监听地址'), picks, hostWhy, lan.el), h('div', null, h('div', { class: 'inline-field' }, h('label', { for: 'k-port2' }, '端口'), port), portWhy)));
        bar = Object.assign(createSaveBar('未保存的管理 API 设置'), { on: false, isOn() { return this.on; } });
        settings.append(bar.el);
        const same = () => D.picked.size === K.picked.length && K.picked.every(ip => D.picked.has(ip));
        function dirty() {
          const changed = [D.on !== K.on && '开关', !same() && '监听地址', D.port !== String(K.port) && '端口'].filter(Boolean);
          hostWhy.hidden = true;
          lan.show([...D.picked].some(ip => hostOf(ip).kind === 'lan'));
          onDirty(changed.length > 0);
          bar.on = changed.length > 0;
          quiet();
          if (!changed.length) { bar.hide(); return; }
          bar.show([changed.join('、')], () => [btn('放弃改动', () => { fillSettings(); dirty(); chk.focus({ preventScroll: true }); }, 'btn ghost', { 'data-verb': 'cancel' }), btn('应用配置', apply, 'btn primary', { 'data-verb': 'commit' })]);
        }
        function fillSettings() {
          Object.assign(D, { on: K.on, picked: new Set(K.picked), port: String(K.port) });
          chk.checked = D.on; port.value = D.port;
          picks.replaceChildren(hostRows(D.picked, dirty));
          text(again.shell.querySelector('p'), `重新开启后，原有的 ${K.keys.length} 把密钥恢复可用。`);
          again.setOpen(!K.on && K.keys.length > 0);
        }
        function apply() {
          const n = Number(D.port);
          if (!D.picked.size) { text(hostWhy, '至少勾选一个地址。'); hostWhy.hidden = false; picks.querySelector('input').focus(); return; }
          if (!(Number.isInteger(n) && n >= 1024 && n <= 65535)) { text(portWhy, '端口要填 1024 到 65535 的整数'); portWhy.hidden = false; port.focus(); return; }
          const gone = K.picked.filter(ip => !D.picked.has(ip)), stay = remote ? '当前网页不会断开。' : '';
          const save = () => {
            const was = K.on;
            if (K.next === 'set') { K.next = ''; notice('没有存成：连不上服务，请再试一次。改动还在。', 'bad'); return; }
            listen(D.on, D.picked, n);
            if (!K.on && !K.keys.length) {
              onDirty(false);
              swap(host, paint);
              notice('管理 API 已关闭。');
              return heading;
            }
            FlowChanges.resize(status, head);
            fillSettings(); dirty(); redrawNew(); form?.addresses();
            if (was !== K.on && K.on && form) newHost.scrollIntoView({ block: 'nearest', behavior: Kit.still() ? 'instant' : 'smooth' });
            notice(!K.on ? '管理 API 已关闭，密钥都保留着。' : live().length === K.picked.length ? '设置已应用。' : '设置已保存，有地址没监听上。', live().length || !K.on ? 'good' : 'warn');
          };
          const say = (t, body, label) => openModal({ title: t, body: h('p', { style: 'margin:0' }, body), confirmLabel: label, confirmCls: D.on ? 'btn primary' : 'btn danger-solid', onConfirm: save });
          const recent = K.keys.filter(k => k.used).map(k => k.name);
          if (K.on && !D.on) say('关闭管理 API？', `${recent.length ? `最近 24 小时用过的密钥：${recent.slice(0, 3).join('、')}${recent.length > 3 ? `等 ${recent.length} 把` : ''}。` : ''}关闭后所有调用方会立刻连不上，正在处理的请求最多等 10 秒。${K.keys.length ? `已有 ${K.keys.length} 把管理密钥会保留，重新开启后可继续使用。` : ''}${stay}`, '确认关闭');
          else if (K.on && n !== K.port) say(`把管理 API 换到端口 ${n}？`, `旧端口在正在处理的请求做完（最多 10 秒）后停止，调用方需要改用新端口。${stay}`, '确认应用');
          else if (K.on && gone.length) say(`去掉 ${gone.join('、')}？`, '只连这个地址的程序会连不上，其他地址不受影响。手机若有其他可用地址会自动切换，否则需要重新绑定。', '确认应用');
          else save();
        }
        fillSettings(); head(); rowsNow(); quiet();
        check = dirty;
        return h('div', null, status, h('section', { 'aria-label': '管理密钥' }, h('div', { class: 'pick-head entry-tools' }, title, find, newBtn), newDisc.shell, list, missing), settings);
      }
      function paint() {
        bar?.destroy();
        bar = null; check = () => {};
        host.replaceChildren(K.loading ? h('p', { class: 'soft', role: 'status' }, '正在读取管理 API 设置') : K.failRead
          ? h('div', { class: 'banner bad' }, h('div', { class: 'banner-head' }, h('div', { class: 'banner-body' }, '读取失败，请重试。'), btn('重试', () => { K.failRead = false; paint(); }, 'btn', { 'data-verb': 'refresh' })))
          : !K.on && !K.keys.length ? first() : daily());
      }
      paint();
      return { el: [h('div', { class: 'pick-head entry-title' }, heading),
        h('p', { class: 'page-sub', style: 'margin-bottom:16px' }, '给手机软件、agent 和脚本调用的 HTTP 接口，单独监听。这里用管理密钥；登录网页用访问令牌，调用模型用统一端口或生产实例的 API 密钥。'), demo ? demoStrip(paint) : null, host],
      room: () => bar?.room(), refresh: () => check(), destroy() { bar?.destroy(); } };
    }

    /* 演示：换画面里的状态，和让下一次操作失败。 */
    function demoStrip(paint) {
      const many = Array.from({ length: 27 }, (_, i) => ({ id: random(8), name: i ? `脚本 ${i}` : '一个写满四十个字的名称用来看换行和按钮有没有被挤开所以特意写得这么长还要再长一点点', scope: ['read', 'operate', 'full'][i % 3], domains: i === 1 ? ['a-very-long-subdomain-name-for-wrapping.another-long-label-here.internal.corp.example.com'] : [], created: '2026-12-01 10:00', used: i % 2 ? ['昨天', '192.168.1.31'] : null }));
      const five = [LOCAL, TS, LAN, { ip: '10.0.8.4', kind: 'lan' }, { ip: 'fd7a:115c:a1e0::22', kind: 'ts' }];
      const all = [['监听中', {}], ['5 个地址', { hosts: five.slice(0, 4).concat({ ip: '172.16.5.3', kind: 'lan' }), picked: ['127.0.0.1', '100.64.0.10', '192.168.1.20', '10.0.8.4', '172.16.5.3'] }],
        ['部分没监听上', { bad: { '100.64.0.10': { wait: true, why: '还没有这个地址，每 2 秒重试一次' }, '192.168.1.20': { why: '端口 8766 已被其他程序占用' } } }],
        ['都没监听上', { bad: Object.fromEntries(['127.0.0.1', '100.64.0.10', '192.168.1.20'].map(ip => [ip, { why: '端口 8766 已被其他程序占用' }])) }],
        ['网卡不在了', { hosts: [LOCAL, LAN], bad: { '100.64.0.10': { wait: true, why: '还没有这个地址，每 2 秒重试一次' } } }],
        ['已关闭', { on: false }], ['没有密钥', { keys: [] }], ['30 把', { keys: demoKeys().concat(many) }], ['读取中', { loading: true }], ['读取失败', { failRead: true }]];
      const states = all.map(([label, patch], i) => btn(label, () => { reset(patch); states.forEach((c, k) => c.setAttribute('aria-pressed', String(k === i))); paint(); }, 'demo-chip', { 'aria-pressed': String(!i) }));
      const fails = [['copy', '复制失败'], ['create', '没建成'], ['lost', '断网没收到结果'], ['refresh', '清单刷新失败'], ['qr', '二维码生成失败'], ['revoke', '放弃时吊销失败'], ['gone', '编辑时已被吊销'], ['set', '设置没存成']];
      const once = fails.map(([id, label]) => btn(label, e => { K.next = id; notice(`下一次操作会演示「${label}」。`); e.currentTarget.blur(); }, 'demo-chip'));
      return h('div', { class: 'entry-demo' }, h('div', { class: 'row demo-row' }, h('span', { class: 'soft' }, '演示状态'), states), h('div', { class: 'row demo-row' }, h('span', { class: 'soft' }, '下一次操作'), once));
    }

    return { section, hold: () => hold };
  }

  /** 各场景的数据。 */
  function load(scene) {
    const none = { on: false, saved: false, picked: [], keys: [] };
    if (scene === 'keys_first') reset(none);
    else if (scene === 'keys_first_ts') reset({ ...none, hosts: [LOCAL, TS, { ip: '100.101.7.3', kind: 'ts' }, LAN] });
    else if (scene === 'keys_first_none') reset({ ...none, hosts: [LOCAL] });
    else if (scene === 'keys_first_clash') reset({ ...none, clash: true });
    else if (scene === 'keys_first_half') reset({ ...none, next: 'create' });
    else if (scene === 'keys_off') reset({ on: false });
    else if (scene === 'keys_list') reset({});
    else return false;
    return true;
  }
  return { K, create, load, reset, domainProblem };
})();

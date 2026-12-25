// 逐帧检查顶栏切页、设置分区切换与中途接手。
import assert from 'node:assert/strict';
import { startTest, openPage, outputDir, sleep } from './browser.mjs';
const test = await startTest();
const out = outputDir('panels');
try {
  const { nav, evalJS, shot, setVP, call, pageErrors, setOsReduced } = await openPage(test.browser, test.baseUrl, out);
  const sections = ['hardware', 'models', 'autostart', 'charts', 'entry', 'remote'];
  const frame = () => evalJS(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`);
  const current = async () => evalJS(`(() => {
    const a = document.querySelector('.settings-nav a[aria-current]');
    const bar = document.querySelector('.settings-nav :is(.flow-glider, .flow-glider-y)');
    const r = a.getBoundingClientRect(), b = bar.getBoundingClientRect(), row = innerWidth < 1180;
    return { active: a.hash.split('#').at(-1), hash: location.hash.split('#').at(-1),
      shown: [...document.querySelectorAll('.settings-panel')].filter(el => el.getClientRects().length).map(el => el.id),
      offset: row ? Math.abs(b.left - r.left) : Math.abs(b.top - r.top), visible: r.left >= 0 && r.right <= innerWidth };
  })()`);
  function checkSection(id, state) {
    assert.equal(state.active, id);
    // 第一个分区是默认页，地址里不写锚点。
    assert.equal(state.hash, id === 'hardware' ? '/settings' : id);
    assert.deepEqual(state.shown, [`sec-${id}`]);
    assert.ok(state.offset <= 1 && state.visible, `marker ${JSON.stringify(state)}`);
  }
  const jump = id => evalJS(`document.querySelector('.settings-nav a[href$="#${id}"]').click()`);
  for (const width of [1440, 390]) {
    await setVP(width, width === 390 ? 844 : 805, width === 390);
    await nav(`flow/site.html?route=settings&theme=light&w=${width}`);
    for (const id of [...sections, ...sections.slice(0,-1).reverse()]) {
      await jump(id);
      await sleep(420);
      checkSection(id, await current());
      if (id === 'charts') await shot(`section-${width}`);
    }
    // 旧地址里的访问令牌锚点落到远程访问，并滚到令牌一节。
    await nav(`flow/site.html?route=settings&theme=light&w=${width}&old=1#/settings#tokens`);
    await sleep(120);
    assert.equal((await current()).active, 'remote');
    assert.ok(await evalJS(`(() => { const r = document.querySelector('#sec-tokens').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })()`));
    console.log(`PASS ${width}px 6 sections in both directions, legacy token address`);
  }
  await setVP(1440, 805);
  await nav('flow/site.html?route=settings&theme=light&motion=slow');
  // 目录标记和内容是同一个动作：每一帧进度相等，方向相同，同一帧到位，旧内容停止前不闪掉。
  for (const [width, from, to] of [[1440, 'models', 'remote'], [1440, 'charts', 'hardware'], [390, 'hardware', 'remote'], [390, 'charts', 'models']]) {
    await setVP(width, 805, width === 390);
    await nav(`flow/site.html?route=settings&theme=light&motion=slow&sync=${width}${from}#/settings#${from}`);
    const sync = await evalJS(`(async () => {
      const row = innerWidth < 1180, mark = document.querySelector('.settings-nav :is(.flow-glider, .flow-glider-y)');
      const at = el => { const m = new DOMMatrixReadOnly(getComputedStyle(el).transform); return row ? m.m41 : m.m42; };
      const size = () => row ? mark.offsetWidth : mark.offsetHeight, spot = () => at(mark) + size() / 2;
      const [old, next] = ['${from}', '${to}'].map(id => document.querySelector('#sec-' + id));
      const a = spot(); const frames = [];
      document.querySelector('.settings-nav a[href$="#${to}"]').click();
      const d0 = at(next), first = +getComputedStyle(old).opacity;
      for (let i = 0; i < 90 && !old.hidden; i++) {
        await new Promise(requestAnimationFrame);
        frames.push({ m: spot(), d: at(next), o: old.hidden ? 0 : +getComputedStyle(old).opacity, n: +getComputedStyle(next).opacity, wide: document.documentElement.scrollWidth - innerWidth });
      }
      const b = spot(), last = frames.at(-1);
      return { frames: frames.length, first, same: Math.sign(b - a) === Math.sign(-d0),
        gap: Math.max(...frames.map(f => Math.abs((f.m - a) / (b - a) - (1 - f.d / d0)))),
        overlap: Math.max(...frames.map(f => Math.min(f.o, f.n))), wide: Math.max(...frames.map(f => f.wide)),
        ink: document.querySelectorAll('body > svg[data-ink]').length, end: last.d };
    })()`);
    assert.ok(sync.frames > 10 && sync.first === 1 && sync.same && sync.gap < .04 && sync.overlap < .15 && sync.wide <= 0 && !sync.ink && sync.end === 0, `${width} ${from}->${to} ${JSON.stringify(sync)}`);
    console.log('PASS marker and content in step', width, `${from} to ${to}`, JSON.stringify(sync));
  }
  await setVP(1440, 805);
  await nav('flow/site.html?route=settings&theme=light&motion=slow');
  await jump('models');
  await evalJS(`(() => { const el = document.querySelector('#m-dir-in'); el.value = '/srv/draft'; el.dispatchEvent(new Event('input')); })()`);
  await jump('charts'); await frame(); await jump('remote');
  await setOsReduced(true);
  await frame(); checkSection('remote', await current());
  assert.ok(await evalJS(`document.querySelector('.settings-nav a[href$="#models"]').matches('.has-draft') && !document.querySelector('.settings-body').getAnimations({subtree:true}).length`));
  await jump('models');
  assert.equal(await evalJS(`document.querySelector('#m-dir-in').value`), '/srv/draft');
  await evalJS(`(() => { const el = document.querySelector('#m-dir-in'); el.value = ''; el.dispatchEvent(new Event('input')); })()`);
  assert.equal(await evalJS(`document.querySelectorAll('.settings-nav .has-draft').length`), 0);
  console.log('PASS direction, rapid switching, drafts kept and reduced motion');
  await setOsReduced(false);
  const select = route => evalJS(`document.querySelector('.app-links a[href="#/${route}"]').click()`);
  const masks = new Set();
  for (const [route,selector] of [['launch','.fw-card'],['takeover','.proposal-box'],['frameworks','.task-item'],['settings','.settings-nav a span']]) {
    await select(route);
    const info = await evalJS(`(() => {
      const old = document.querySelector('.route-ghost');
      const first = document.querySelector('.route-content ${selector}');
      return { inert: old?.inert, mask: old?.style.maskImage, frames: first?.getAnimations().length,
        fixedHeader: document.querySelector('.app-nav').getBoundingClientRect().top === 0,
        content: document.querySelector('.route-content').getAnimations().length };
    })()`);
    assert.ok(info.inert && info.frames && info.fixedHeader && !info.content, `${route}: ${JSON.stringify(info)}`);
    masks.add(info.mask);
    await sleep(435); await shot(`enter-${route}`);
    await sleep(620);
    assert.equal(await evalJS(`document.querySelectorAll('.route-ghost').length`), 0);
  }
  assert.equal(masks.size, 4);
  console.log('PASS 4 distinct panel masks and content animations');
  await select('launch'); await frame(); await select('takeover'); await frame(); await select('frameworks');
  await setOsReduced(true);
  assert.ok(await evalJS(`!document.querySelector('.route-ghost') && document.querySelector('h1').textContent === '框架版本' && !document.querySelector('.route-content').getAnimations({subtree:true}).length`));
  await setOsReduced(false);
  await select('settings');
  await evalJS(`window.__FLOW_SITE__.applyScene('settings','stale')`);
  assert.ok(await evalJS(`!document.querySelector('.route-ghost') && getComputedStyle(document.querySelector('.route-content')).opacity === '1'`));
  console.log('PASS rapid retarget, immediate failure visibility and cleanup');
  const dashboard = await evalJS(`document.querySelector('.app-links [data-dash-link]').getAttribute('href')`);
  await nav(`flow/${dashboard}`);
  assert.ok(await evalJS(`document.querySelector('.stream canvas').getAnimations().length > 0`));
  await shot('enter-dashboard');
  await setOsReduced(true);
  assert.ok(await evalJS(`!document.querySelector('.stream canvas').getAnimations().length && !document.querySelector('.top nav .flow-glider')`));
  assert.deepEqual(pageErrors, []);
  console.log('PASS dashboard entry and reduced motion. Screenshots:', out);
} finally { await test.close(); }

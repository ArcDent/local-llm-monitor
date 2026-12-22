import assert from 'node:assert/strict';
import { startTest, openPage, outputDir, sleep } from './browser.mjs';

const test = await startTest();
const out = outputDir('actions');
try {
  const { nav, evalJS, shot, setVP, call, pageErrors, setOsReduced } = await openPage(test.browser, test.baseUrl, out);
  const point = async selector => evalJS(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width/2, y: r.top + r.height/2 };
  })()`);
  const mouse = (type, pos) => call('Input.dispatchMouseEvent', { type, ...pos, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 });
  const row = '.row[data-key="coder-14b"]';
  const ink = () => evalJS(`Array.from(document.querySelectorAll('body > svg[data-ink]'), el => el.dataset.ink)`);
  const click = async selector => {
    const pos = await point(selector);
    await mouse('mouseMoved', pos);
    await mouse('mousePressed', pos);
    await mouse('mouseReleased', pos);
  };
  for (const [width, height] of [[1440,900],[1024,600],[390,844],[320,390]]) {
    await setVP(width, height, width < 400);
    await nav(`flow/index.html?theme=light&nodemo=1&w=${width}`);
    await evalJS(`document.querySelector('${row}').scrollIntoView({block:'center'})`);
    await sleep(40);
    await mouse('mouseMoved', await point(`${row} .who a`));
    await sleep(230);
    const result = await evalJS(`(() => {
      const row = document.querySelector('${row}');
      const panel = document.querySelector('#panel[data-open]');
      if (!panel) return {missing: true};
      const r = row.getBoundingClientRect(), p = panel.getBoundingClientRect();
      const button = row.querySelector('[data-op=start]'), b = button.getBoundingClientRect();
      const body = panel.firstChild;
      return { gap: Math.max(r.left - p.right, p.left - r.right, r.top - p.bottom, p.top - r.bottom),
        fits: p.top >= 8 && p.bottom <= innerHeight - 8 && p.left >= 11 && p.right <= innerWidth - 11,
        side: panel.dataset.side, scroll: body.scrollHeight > body.clientHeight + 1,
        readable: body.scrollWidth <= body.clientWidth && panel.innerText.includes('coder-14b'),
        clickable: button.contains(document.elementFromPoint(b.left+b.width/2,b.top+b.height/2)) };
    })()`);
    assert.ok(result.gap >= 12 && result.fits && result.readable && result.clickable, JSON.stringify({width,result}));
    if (width > 860) assert.equal(result.side,'left');
    if (height < 400) assert.ok(result.scroll);
    await shot(`tip-${width}`);
    await call('Input.dispatchKeyEvent', {type:'keyDown', key:'Escape', code:'Escape'});
    assert.equal(await evalJS(`!!document.querySelector('#panel[data-open]')`), false);
    console.log('PASS', width, result.side, result.gap, 'px', result.scroll ? 'scroll' : 'full');
  }
  await setVP(1440,900);
  await nav('flow/index.html?theme=light&motion=slow');
  await click('[data-verb=pin]');
  assert.deepEqual(await ink(), ['pin']);
  await click('[data-verb=pin]');
  assert.deepEqual(await ink(), ['pin']);
  await click('[data-verb=table]');
  assert.ok((await ink()).includes('table'));
  await setOsReduced(true);
  assert.deepEqual(await ink(), []);
  await click('.theme');
  assert.deepEqual(await ink(), []);
  await setOsReduced(false);
  console.log('PASS dashboard, rapid click, system motion override');
  await nav('flow/site.html?route=settings&theme=light&motion=slow');
  await click('.page-actions button[data-verb=refresh], #sec-hardware [data-verb=refresh]');
  await sleep(210);
  assert.deepEqual(await ink(), ['refresh']);
  await shot('refresh');
  const partial = await evalJS(`document.querySelector('[data-ink=refresh] path').getAttribute('stroke-dashoffset')`);
  await sleep(100);
  assert.notEqual(await evalJS(`document.querySelector('[data-ink=refresh] path').getAttribute('stroke-dashoffset')`),partial);
  await evalJS(`document.querySelector('.switch-btn').focus()`);
  for (const type of ['keyDown','keyUp']) await call('Input.dispatchKeyEvent', {type,key:' ',code:'Space',windowsVirtualKeyCode:32});
  assert.ok((await ink()).includes('switch'));
  await evalJS(`Kit.motion.setMode('off')`);
  assert.deepEqual(await ink(), []);
  await evalJS(`Kit.motion.setMode('slow')`);
  await setVP(390,844,true);
  await call('Emulation.setTouchEmulationEnabled', { enabled: true });
  await nav('flow/site.html?route=launch&theme=dark&motion=slow');
  const card = await point('.fw-card:nth-child(2)');
  await call('Input.dispatchTouchEvent', {type:'touchStart', touchPoints:[card]});
  await call('Input.dispatchTouchEvent', {type:'touchEnd', touchPoints:[]});
  await sleep(180);
  assert.deepEqual(await ink(), ['choice']);
  await shot('choice');
  await call('Emulation.setTouchEmulationEnabled',{enabled:false});
  console.log('PASS mouse, keyboard, touch, manual motion override');
  await setVP(1440,900);
  await nav('flow/site.html?route=launch&theme=light');
  await evalJS(`document.querySelector('.fold-btn').scrollIntoView({block:'center'})`);
  await sleep(80);
  await click('.fold-btn');
  assert.deepEqual(await ink(), ['expand']);
  await click('.fold-btn');
  assert.deepEqual(await ink(), ['collapse']);
  await sleep(450);
  assert.deepEqual(await ink(), []);
  await evalJS(`document.querySelector('#l-add-val').closest('.arg-add').querySelector('button:disabled').click()`);
  assert.deepEqual(await ink(), []);
  await nav('flow/site.html?route=detail&theme=dark&motion=slow');
  await click('.page-actions [data-verb=danger]');
  assert.deepEqual(await ink(), ['danger']);
  await click('.pill-btn.cancel');
  assert.ok((await ink()).includes('cancel'));
  await setOsReduced(true);
  assert.deepEqual(await ink(), []);
  await setOsReduced(false);
  // 只读遍历可见控件。让捕获阶段绘制反馈，在业务处理器前截断测试点击，避免误切页面。
  const kinds = new Set();
  let total = 0, marked = 0;
  // 收起的内容和设置的各个分区也要遍历到，所以先全部展开。
  for (const path of ['index.html', ...['launch','detail','takeover','frameworks','login'].map(r => `site.html?route=${r}`), ...['hardware','models','autostart','charts','remote'].map(id => `site.html?route=settings&part=${id}#/settings#${id}`)]) {
    await nav('flow/' + path);
    await evalJS(`(() => {
      Kit.motion.setMode('off');
      document.querySelectorAll('.route-content button[aria-expanded=false]:not([aria-haspopup])').forEach(el => el.click());
      Kit.motion.setMode('normal');
    })()`);
    const report = await evalJS(`(() => {
      const controls = [...document.querySelectorAll('button:enabled, summary, a[href], input[type=checkbox]:enabled')]
        .filter(el => el.getClientRects().length && !el.closest('[inert]'));
      const block = e => { e.preventDefault(); e.stopImmediatePropagation(); };
      document.addEventListener('click', block, true);
      const kinds = [], missing = []; let marked = 0;
      for (const el of controls) {
        el.scrollIntoView({block:'center',inline:'nearest'});
        el.click();
        const layer = document.querySelector('body > svg[data-ink]');
        // 有滑动标记的一组控件由标记回应，不能再叠一层线条。
        if (el.parentNode.querySelector(':scope > :is(.flow-glider, .flow-glider-y)') && !el.matches('.top nav a, [data-dash-link]')) { if (layer) missing.push(['marker', el.textContent]); marked++; continue; }
        if (!layer?.querySelector('path') || getComputedStyle(layer).pointerEvents !== 'none')
          missing.push([el.className,el.textContent.trim().slice(0,28)]);
        else kinds.push(layer.dataset.ink);
        Kit.motion.finishAll();
      }
      document.removeEventListener('click', block, true);
      return { missing, kinds, marked };
    })()`);
    assert.deepEqual(report.missing, [], path);
    total += report.kinds.length; marked += report.marked;
    for (const kind of report.kinds) kinds.add(kind);
  }
  assert.ok(total > 100 && marked > 20 && kinds.size >= 15);
  console.log('PASS control coverage', total, 'marker controls', marked, [...kinds].sort().join(', '));
  assert.deepEqual(pageErrors, []);
  console.log('PASS disclosure, disabled, removed controls, zero runtime errors. Screenshots:', out);
} finally { await test.close(); }

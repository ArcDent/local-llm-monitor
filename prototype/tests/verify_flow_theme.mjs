import assert from 'node:assert/strict';
import { startTest, openPage, outputDir, sleep } from './browser.mjs';
const out = outputDir('theme');
const test = await startTest();
try {
  const { nav, evalJS, shot, call, setVP, setOsReduced, pageErrors } = await openPage(test.browser, test.baseUrl, out);
  const animation = `document.getAnimations().find(a => a.effect.pseudoElement === '::view-transition-old(root)')`;
  // 没有 data-theme 就是跟随系统；检查里的系统固定为浅色。
  const theme = () => evalJS(`document.documentElement.dataset.theme || 'auto'`);
  const clean = () => evalJS(`!document.documentElement.hasAttribute('data-theme-sweep') && !${animation}`);
  const waitUntil = async (expr, msg) => {
    const result = await evalJS(`new Promise(resolve => {
      const started=performance.now();
      function check() {
        if (${expr}) resolve(true);
        else if(performance.now()-started>3300) resolve(false);
        else requestAnimationFrame(check);
      }
      check();
    })`);
    assert.ok(result, msg);
  };
  const mid = () => waitUntil(`(${animation}?.currentTime || 0)>160`, 'theme animation did not start');
  const settled = () => waitUntil(`!document.documentElement.hasAttribute('data-theme-sweep') && !${animation}`, 'old snapshot remains');
  const click = async selector => {
    const pos = await evalJS(`(() => { const r=document.querySelector('${selector}').getBoundingClientRect();return {x:r.left+r.width*.45,y:r.top+r.height*.5} })()`);
    for (const type of ['mousePressed','mouseReleased']) await call('Input.dispatchMouseEvent', {type, ...pos,button:'left',clickCount:1});
    return pos;
  };
  await setVP(1440,900);
  await call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  // 跟随系统、深色、浅色轮换，三种图标各不相同，切完停在各自的形状上，刷新和换页后保留。
  const shown = `[...document.querySelectorAll('.theme-btn')].find(el => el.getClientRects().length)`;
  for (const path of ['index.html?theme=auto', 'site.html?route=settings&theme=auto', 'site.html?route=login&theme=auto']) {
    await nav(`flow/${path}`);
    const looks = [];
    for (const want of ['auto', 'dark', 'light', 'auto']) {
      if (looks.length) { await evalJS(`${shown}.click()`); await waitUntil(`(document.documentElement.dataset.theme || 'auto') === '${want}'`, want); await settled(); await sleep(420); }
      const look = await evalJS(`(() => {
        const btn = ${shown}, at = name => getComputedStyle(btn.querySelector('.' + name)).transform + getComputedStyle(btn.querySelector('.' + name)).opacity;
        return { shape: ['core', 'bite', 'half', 'rays'].map(at).join('|'), label: btn.getAttribute('aria-label'), saved: localStorage.getItem('llm-monitor-theme'), url: new URL(location.href).searchParams.get('theme') };
      })()`);
      assert.ok(look.label.startsWith(`外观：${{ auto: '跟随系统', dark: '深色', light: '浅色' }[want]}`), look.label);
      if (looks.length) assert.ok(look.saved === want && (look.url || 'auto') === want, `${path} ${want} ${JSON.stringify(look)}`);
      looks.push(look.shape);
    }
    assert.ok(new Set(looks).size === 3 && looks[0] === looks[3], path);
  }
  console.log('PASS three preferences, three icons, saved and in the address');
  await nav('flow/index.html?theme=auto&motion=slow');
  const start = await click('.top .theme');
  await mid();
  const path = await evalJS(`(${animation}).effect.getKeyframes()[0].clipPath`);
  const [x,y] = path.split('Z')[1].match(/[0-9.]+/g).map(Number);
  assert.ok(Math.hypot(x-start.x, y-start.y) < 2 && path.includes('evenodd'));
  await shot('dashboard-night');
  await evalJS(`window.firstSweep=${animation};void 0`);
  await click('.top .theme');
  await waitUntil(`window.firstSweep.playbackRate<0`, 'not reversed');
  assert.ok(await evalJS(`window.firstSweep===${animation}`));
  await settled();
  assert.equal(await theme(),'light');
  await nav('flow/index.html?theme=light&motion=slow');
  console.log('PASS pointer origin, reverse without new snapshot');
  await click('.demo-tab');
  await click('.demo [data-verb=theme]');
  await mid();
  await setOsReduced(true);
  await settled();
  assert.equal(await theme(),'dark');
  await click('.top .theme');
  assert.ok(await clean());
  assert.equal(await theme(),'light');
  await setOsReduced(false);
  console.log('PASS dashboard demo toggle, midflight reduced motion');
  await nav('flow/site.html?route=launch&theme=dark&motion=slow');
  await evalJS(`(() => { const input = window.draft = document.querySelector('#l-name');input.value = 'demo-keep';input.dispatchEvent(new Event('input'));input.focus();input.setSelectionRange(2,5);scrollTo(0,220);window.prevY=scrollY; })()`);
  await sleep(70);
  await evalJS(`document.querySelector('.app-nav .theme-btn').click()`);
  await mid();
  await shot('launch-day');
  await settled();
  assert.ok(await evalJS(`window.draft === document.activeElement && draft.value==='demo-keep' && draft.selectionStart===2 && draft.selectionEnd===5 && scrollY===prevY`));
  assert.equal(await theme(),'light');
  console.log('PASS draft, selection, scroll and keyboard focus');
  await nav('flow/site.html?route=detail&theme=auto&motion=slow');
  await click('.page-actions [data-verb=danger]');
  await click('.app-nav .theme-btn');
  await mid();
  assert.ok(await evalJS(`!!document.querySelector('.inline-confirm-btns .cancel')`));
  await click('.app-links a[href="#/settings"]');
  await settled();
  assert.equal(await evalJS('location.hash'),'#/settings');
  assert.equal(await theme(),'dark');
  console.log('PASS confirmation preserved, route change clears snapshots');
  await setVP(390,844,true);
  await nav('flow/site.html?route=login&theme=dark&motion=slow');
  await click('.login-top-tools .theme-btn');
  await mid(); await shot('login-day');
  await evalJS(`Kit.motion.setMode('off')`);
  await settled();
  assert.equal(await theme(),'light');
  await evalJS(`Kit.motion.setMode('slow')`);
  await click('.demo-tag');
  await click('[data-demo-theme=dark]');
  await mid(); await settled();
  assert.equal(await theme(),'dark');
  await evalJS(`document.startViewTransition=undefined`);
  await click('[data-demo-theme=light]');
  assert.equal(await theme(),'light');
  assert.ok(await clean());
  assert.deepEqual(pageErrors, []);
  console.log('PASS mobile login and demo controls, unsupported browser fallback. Screenshots:', out);
} finally { await test.close(); }

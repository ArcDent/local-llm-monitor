import assert from 'node:assert/strict';
import { startTest, openPage, outputDir } from './browser.mjs';

const test = await startTest();
try {
  const { nav, evalJS, setVP, pageErrors } = await openPage(test.browser, test.baseUrl, outputDir('continuity'));
  const check = async (name, run) => {
    const result = await evalJS(`(async () => {
      const $ = sel => document.querySelector(sel);
      const all = sel => [...document.querySelectorAll(sel)];
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const center = async el => { el.scrollIntoView({block:'center'}); await wait(45); };
      const click = el => { el.focus({preventScroll:true}); el.click(); };
      const y = el => el.getBoundingClientRect().top;
      const h = el => el.getBoundingClientRect().height;
      const frames = async (el, n=6) => {
        const heights = [h(el)];
        for(let i=0;i<n;i++) { await new Promise(requestAnimationFrame); heights.push(h(el)); }
        return heights;
      };
      const checkReverse = async (el, first, reverse) => {
        const before = h(el);
        click(first);
        const heights = await frames(el);
        const mid = h(el);
        click(reverse);
        const jump = Math.abs(h(el) - mid);
        Kit.motion.setMode('off');
        const reset = Math.abs(h(el) - before);
        Kit.motion.setMode('slow');
        const ok = Math.abs(before - heights[0]) < 1 && Math.abs(before - mid) > 1 && jump < 1 && reset < 1 && (el.hidden || !el.style.height);
        return {ok, heights, jump, reset};
      };
      return (${run})();
    })()`);
    assert.ok(result.ok, `${name} ${JSON.stringify(result)}`);
    console.log('PASS', name, JSON.stringify(result));
  };
  for (const width of [1440, 390]) {
    await setVP(width, 900, width < 400);
    const go = route => nav(`flow/site.html?route=${route}&theme=light&motion=slow&width=${width}`);
    await go('launch');
    await check(`${width} framework`, async () => {
      const cards = all('.fw-card');
      return checkReverse($('.fw-grid + .reveal-shell'), cards[1], cards[0]);
    });
    await check(`${width} add and remove while opening`, async () => {
      const field = $('#l-add-flag'); field.closest('.fold-item').querySelector('.fold-btn').click();
      Kit.motion.finishAll(); await center(field);
      field.value = '--batch-size'; field.dispatchEvent(new Event('input'));
      click(field.closest('.arg-add').querySelector('button'));
      const row = $('.arg-row[data-flag="--batch-size"]').parentNode;
      await wait(85);
      const mid = h(row); click(row.querySelector('button'));
      const heights = await frames(row);
      Kit.motion.setMode('off');
      return {ok:mid>0 && heights.every((h,i) => !i || h <= heights[i-1]) && !row.isConnected && document.activeElement!==document.body,mid,heights};
    });
    await go('launch');
    if (width === 1440) await check(`${width} tier link turns back mid way`, async () => {
      Kit.motion.setMode('slow');
      const ends=()=>all('.launch-link path:not(.spark)').map(p=>{const n=p.getAttribute('d').match(/-?[\d.]+/g).map(Number);return [n[1],n.at(-1)];});
      const far=(a,b)=>Math.max(...a.flatMap((p,i)=>p.map((v,k)=>Math.abs(v-b[i][k]))));
      const pick=id=>$('[data-tier-id='+id+']').click();
      window.scrollTo(0,0); pick('balanced'); Kit.motion.finishAll(); await wait(60);
      const start=ends(); pick('speed'); await wait(150);
      const mid=ends(); pick('balanced'); const jump=far(ends(),mid);
      Kit.motion.setMode('off'); await wait(40);
      const moved=far(mid,start), reset=far(ends(),start);
      return {ok:moved>2 && jump<1 && reset<1,moved,jump,reset};
    });
    await go('frameworks');
    await check(`${width} open and close the acquire panel`, async () => {
      const btn=$('.page-actions button');
      const res=await checkReverse($('.acquire-box').closest('.reveal-shell'),btn,btn);
      Kit.motion.setMode('off'); btn.click(); Kit.motion.setMode('slow');
      res.ok &&= btn.getAttribute('aria-expanded') === 'true';
      return res;
    });
    await check(`${width} tabs`, async () => {
      const tabs=all('.tab-btn'); await center(tabs[0]);
      const res=await checkReverse($('.acquire-panes'),tabs[1],tabs[0]);
      tabs[0].dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true}));
      res.ok &&= document.activeElement === tabs[2] && tabs[2].getAttribute('aria-selected') === 'true';
      return res;
    });
    await check(`${width} package source`, async () => {
      click(all('.tab-btn')[0]); Kit.motion.finishAll();
      const pick=$('#fw-dl-idx'), pane=$('#fw-dl-idx').closest('.stack'); await center(pick);
      const go=value => ({focus(){pick.focus({preventScroll:true});},click(){pick.value=value;pick.dispatchEvent(new Event('change'));}});
      return checkReverse(pane,go('custom'),go('official'));
    });
    await check(`${width} parameter drawer`, async () => {
      const btn=$('.fw-ops [aria-haspopup]'); await center(btn);
      const slot=btn.closest('.line-item').querySelector('.reveal-shell');
      const toggle=label => { click(btn); all('.menu-item').find(el=>el.textContent.startsWith(label)).click(); };
      toggle('查看参数目录'); await wait(105);
      const mid=h(slot); toggle('收起参数目录'); const jump=Math.abs(mid-h(slot));
      const inert=slot.inert; Kit.motion.setMode('off');
      return {ok:mid>1 && jump<1 && inert && slot.hidden && btn.isConnected && document.activeElement===btn,mid,jump};
    });
    await go('detail');
    await check(`${width} cancel and return focus`, async () => {
      const ops=$('.page-actions .op-slot');
      for (let i=0;i<4;i++) {
        click(ops.querySelector('[data-verb=danger]')); await wait(45);
        click(ops.querySelector('.cancel')); await wait(30);
      }
      const ok=ops.contains(document.activeElement) && document.activeElement.textContent==='停止' && !ops.querySelector('.inline-confirm,.op-exit-ghost');
      Kit.motion.setMode('off'); return {ok};
    });
    await check(`${width} throughput ribbon and state turn back mid way`, async () => {
      Kit.motion.setMode('slow');
      const gap=()=>{const y=all('.ribbon path').map(p=>+p.getAttribute('d').match(/[\d.]+$/)[0]);return Math.max(...y)-Math.min(...y);};
      const press=label=>all('.op-slot button').find(b=>b.textContent===label).click();
      const open=gap(); press('停止'); press('确认停止'); await wait(420);
      const mid=gap(); press('启动'); const jump=Math.abs(gap()-mid);
      Kit.motion.setMode('off');
      return {ok:open>1 && mid<open-.5 && mid>.05 && jump<.2 && Math.abs(gap()-open)<.05 && !$('.dot-ring') && $('.status-mark').innerText==='运行中',open,mid,jump};
    });
    await go('settings');
    await check(`${width} section turns back mid way`, async () => {
      const go=id=>$('.settings-nav a[href$="#'+id+'"]').click();
      const read=id=>{const c=getComputedStyle($('#sec-'+id)),m=new DOMMatrixReadOnly(c.transform);return [+c.opacity*20,m.m41,m.m42];};
      const far=(a,b)=>Math.max(...a.map((v,i)=>Math.abs(v-b[i])));
      go('charts'); await wait(110);
      const a=[read('hardware'),read('charts')]; go('hardware');
      const jump=Math.max(far(read('hardware'),a[0]),far(read('charts'),a[1]));
      const inert=$('#sec-charts').inert && !$('#sec-hardware').inert;
      Kit.motion.setMode('off');
      const clean=$('#sec-charts').hidden && !$('#sec-charts').inert && !$('#sec-hardware').style.transform && !$('.is-leaving');
      Kit.motion.setMode('slow'); return {ok:a[0][0]>1 && a[0][0]<19 && jump<1 && inert && clean,jump,mid:a[0]};
    });
    await check(`${width} scrolled page keeps the old section in place while it leaves`, async () => {
      const cards=()=>all('.gpu-ops .btn').forEach(b=>b.click());
      Kit.motion.setMode('off'); cards(); await wait(30);
      window.scrollTo(0, 260); const y0=scrollY; Kit.motion.setMode('slow');
      const old=$('#sec-hardware'), before=y(old);
      $('.settings-nav a[href$="#charts"]').click();
      const jump=Math.abs(y(old)-before), after=scrollY;
      Kit.motion.setMode('off'); $('.settings-nav a[href$="#hardware"]').click(); cards(); window.scrollTo(0,0); Kit.motion.setMode('slow');
      return {ok:y0>150 && after<y0 && jump<1,y0,after,jump};
    });
    await check(`${width} graphics card details`, async () => {
      const btn=$('[data-gpu-id=gpu-1] .gpu-ops .btn');
      return checkReverse($('[data-gpu-id=gpu-1] .reveal-shell'),btn,btn);
    });
    await check(`${width} directory`, async () => {
      Kit.motion.setMode('off'); $('.settings-nav a[href$="#models"]').click(); Kit.motion.setMode('slow');
      const field=$('#m-dir-in'); await center(field);
      const first=$('#sec-models [data-verb=remove]'); const host=first.closest('.line-list');
      const before=h(host); field.value='/srv/extra';field.dispatchEvent(new Event('input'));
      click($('#sec-models [data-verb=add]')); const heights=await frames(host);
      const mid=h(host); click(host.lastChild.querySelector('button'));const jump=Math.abs(mid-h(host));
      Kit.motion.setMode('off');
      return {ok:mid>before && heights[0]===before && first.isConnected && jump<1 && Math.abs(h(host)-before)<1 && host.contains(document.activeElement), mid,heights,jump};
    });
    await check(`${width} repeated reorder`, async () => {
      $('.settings-nav a[href$="#autostart"]').click(); Kit.motion.setMode('slow');
      const row=$('[data-inst-id=chatbot]');await center(row);
      click(row.querySelector('[data-verb=down]'));await wait(105);
      const before=y(row);click(row.querySelector('[data-verb=up]'));const jump=Math.abs(y(row)-before);
      Kit.motion.setMode('off');
      const clean=!$('.is-flip-lead') && !row.getAnimations().length;
      return {ok:jump<1 && row.contains(document.activeElement) && clean && row.parentNode.firstChild===row,jump,clean};
    });
    await check(`${width} save bar rises, reverses and keeps the field visible`, async () => {
      $('.settings-nav a[href$="#remote"]').click(); Kit.motion.setMode('slow');
      const field=$('#r-remoteListen'), bar=$('#sec-remote .save-bar'), saved=field.value;
      const type=value => { field.value=value; field.dispatchEvent(new Event('input')); };
      field.focus(); type('100.64.0.10:9000'); await wait(120);
      const mid=+getComputedStyle(bar).opacity; type(saved);
      const jump=Math.abs(+getComputedStyle(bar).opacity-mid), inert=bar.inert;
      type('100.64.0.10:9000'); Kit.motion.setMode('off');
      const a=field.getBoundingClientRect(), b=bar.getBoundingClientRect();
      const res={mid,jump,inert,dot:$('.settings-nav a[href$="#remote"]').matches('.has-draft'),covered:a.bottom>b.top && a.top<b.bottom};
      return {ok:mid>0 && mid<1 && jump<.05 && inert && res.dot && !res.covered && !bar.hidden && document.activeElement===field,...res};
    });
  }
  assert.deepEqual(pageErrors, []);
} finally { await test.close(); }

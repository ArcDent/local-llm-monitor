// 保留演示条，从用户实际能点击的入口走完整条流程，不调用页面测试钩子。
import assert from 'node:assert/strict';
import { startTest, openPage, outputDir, sleep } from './browser.mjs';

const outDir = outputDir('journey');
const test = await startTest();
let count = 0;
try {
  const { nav, evalJS, setVP, shot, pageErrors, call } = await openPage(test.browser, test.baseUrl, outDir);
  const check = async (name, fn) => {
    const result = await evalJS(`(async () => {
      const $ = sel => document.querySelector(sel);
      const find = (label, sel = 'button') => [...document.querySelectorAll(sel)].find(el => el.textContent.trim() === label && el.getClientRects().length && !el.closest('[inert]'));
      const click = (label, sel) => find(label, sel).click();
      const input = (sel, val) => { const el = $(sel); el.value = val; el.dispatchEvent(new Event('input', {bubbles: true})); };
      return (${fn})();
    })()`);
    assert.equal(result, true, `${name}: ${JSON.stringify(result)}`);
    console.log('PASS', ++count, name);
  };
  await setVP(1440, 900);
  await nav('flow/index.html?theme=light&motion=slow');
  await check('看板刻度有坐标，实例链接保留显示偏好', () => {
    const link = $('[data-key="gpt-oss-20b"] .who a');
    return !document.querySelector('path[d*="NaN"],text[x*="NaN"]') && !!$('.stream path.scale') &&
      link.href.includes('motion=slow') && link.href.includes('theme=light');
  });
  await nav(await evalJS(`document.querySelector('[data-key="gpt-oss-20b"] .who a').href.slice(location.origin.length+1)`));
  await check('生产实例详情与看板选中的名称、框架版本和端口对应', () => $('h1').textContent === 'gpt-oss-20b' && $('.page-head').innerText.includes('SGLang 0.5.6') && $('.page-head').innerText.includes(':30000'));
  await nav('flow/site.html?route=frameworks&theme=light&motion=off');
  await check('安装草稿显示正确，下拉框与风险确认联动', () => {
    const fw = $('#fw-dl-sel'), idx = $('#fw-dl-idx'), box = $('#fw-cust-url').closest('.stack-sm'), entry = find('获取新版本');
    if (entry.getAttribute('aria-expanded') !== 'false' || fw.getClientRects().length) return false;
    entry.click();
    if (entry.textContent !== '收起' || entry.matches('.primary') || !fw.getClientRects().length) return false;
    if (fw.value !== 'vllm' || idx.value !== 'official' || !box.hidden || find('安装 0.35.0').disabled) return false;
    idx.value = 'custom'; idx.dispatchEvent(new Event('change', {bubbles: true}));
    if (box.hidden || !find('安装 0.35.0').disabled) return false;
    box.querySelector('input[type=checkbox]').click();
    input('#fw-cust-url', 'https://example.org/simple');
    if (box.querySelector('input[type=checkbox]').checked || !find('安装 0.35.0').disabled) return false;
    click('开启生产', '[data-fw-id=fw-4] a');
    click('继续编辑');
    return $('#fw-cust-url').value === 'https://example.org/simple' && location.hash === '#/frameworks';
  });
  await check('确认离开后带入正确框架版本，预览与模型权重一致', () => {
    click('开启生产', '[data-fw-id=fw-4] a'); click('放弃修改并离开');
    input('#l-key', '/etc/llm/journey.key'); click('预览启动命令');
    return location.hash === '#/launch' && $('#l-ver').selectedOptions[0].textContent.includes('vLLM 0.8.4') &&
      $('#launch-rail pre').textContent.includes('vllm serve') && $('#launch-rail pre').textContent.includes($('#l-model').value) &&
      !$('#launch-rail pre').textContent.includes('/etc/llm/journey.key');
  });
  await check('模拟提交后进入同名实例，不会重复创建', () => {
    input('#l-name', 'journey-local'); $('#l-auto-port').click(); input('#l-port', '8711');
    const submit = $('#launch-rail button.primary'); submit.click(); submit.click();
    return $('h1').innerText === 'journey-local' && $('.page-head').innerText.includes(':8711') && !$('#launch-rail') &&
      !location.href.includes('journey-local') && !location.href.includes('/srv/');
  });
  await check('保存修订、重启应用、停止再启动', () => {
    if (find('只保存')) return false;
    input('#d-ctx', '8192'); input('#d-sum','核对演示修订'); click('只保存');
    if (!$('.rev-row').innerText.includes('核对演示修订') || !find('立即重启以应用') || find('只保存')) return false;
    click('立即重启以应用'); click('确认重启');
    if (find('立即重启以应用') || !$('.rev-row').innerText.includes('#2') || !$('.rev-row').innerText.includes('当前')) return false;
    input('#d-ctx', '4096');
    if (!find('保存并重启')) return false;
    click('停止'); click('确认停止');
    if ($('.status-mark').innerText !== '已停止' || !find('保存并启动') || find('保存并重启')) return false;
    click('放弃');
    if (find('放弃')) return false;
    click('启动'); return $('.status-mark').innerText === '运行中';
  });
  await check('改参数后一次确认就能保存并重启', () => {
    input('#d-par', '2'); click('保存并重启');
    if (!$('.rev-row').innerText.includes('#2') || $('.rev-row').innerText.includes('#3')) return false;
    click('确认保存并重启');
    return $('.rev-row').innerText.includes('#3') && $('.rev-row').innerText.includes('当前') && !find('立即重启以应用') && $('.status-mark').innerText === '运行中';
  });
  await check('切页自动回顶，接管拦截越界超时', () => {
    window.scrollTo(0, 800); click('接管','.app-links a');
    if (scrollY !== 0 || location.hash !== '#/takeover') return false;
    input('#tk-to', '86401'); click('确认切换');
    if ($('.job-surface') || $('#tk-to').validity.valid) return false;
    input('#tk-to', ''); click('确认切换');
    return !!$('.job-surface') && location.search.includes('switching');
  });
  await check('浏览器后退', async () => {
    await new Promise(resolve => { addEventListener('popstate', resolve, {once: true}); history.back(); });
    return $('h1').innerText === 'journey-local';
  });
  await nav('flow/site.html?route=login&theme=dark&motion=off');
  await check('演示登录只接受示例输入，离开不保留输入框', () => {
    click('登录');
    if (document.activeElement !== $('#login-token') || $('[role=alert]').hidden) return false;
    input('#login-token','example'); click('登录');
    return !$('#login-token') && !!$('#l-name') && !location.href.includes('example');
  });
  await check('待核对场景不会沿用旧提交和确认', () => {
    click('演示'); click('创建待核对');
    if (!$('#launch-rail .primary').disabled) return false;
    click('核对当前结果'); click('新建草稿'); click('创建待核对');
    return !!find('核对当前结果') && !find('确认追踪并查看详情');
  });
  await nav('flow/site.html?route=launch&theme=light&motion=off&nodemo=1');
  await check('手改过参数再换档位要先确认，取消后手改内容还在', () => {
    $('[data-tier-id=speed]').click();
    if (find('覆盖并采用') || $('[data-tier-id=speed]').getAttribute('aria-pressed') !== 'true') return false;
    const field = '.arg-row[data-flag="--ctx-size"] input';
    input(field, '12000'); $('[data-tier-id=multi]').click();
    if (!find('覆盖并采用') || $(field).value !== '12000') return false;
    click('取消');
    if (find('覆盖并采用') || $(field).value !== '12000') return false;
    $('[data-tier-id=multi]').click(); click('覆盖并采用');
    // 还没校准的档位，档位行和提交区给同一个结论。
    return $(field).value === '16384' && $('[data-tier-id=multi] .badge').innerText === '要再核对' && $('#launch-rail .badge').innerText === '要再核对';
  });
  await nav('flow/site.html?route=launch&scene=resource_changed&theme=light&motion=off&nodemo=1');
  await check('显存变少后放不下时主按钮是重新计算，换到放得下的档位才推荐继续开启', () => {
    const main = () => [...document.querySelectorAll('#launch-rail .btn.primary')].map(el => el.textContent).join() + '/' + $('#launch-mobile-bar .btn').textContent;
    if (main() !== '重新计算推荐/重新计算推荐' || !find('按现在的显存继续开启')) return false;
    $('[data-tier-id=speed]').click();
    return main() === '按现在的显存继续开启/继续开启' && !!find('重新计算推荐');
  });
  await nav('flow/site.html?route=settings&theme=light&motion=off&nodemo=1');
  await check('开关拨动即生效并可撤销，不出现保存条，离开也不用确认', () => {
    const sw = $('[data-gpu-id=gpu-0] .switch-btn'), on = () => sw.getAttribute('aria-checked');
    sw.click();
    if (on() !== 'false' || !find('撤销') || [...document.querySelectorAll('.save-bar')].some(el => !el.hidden)) return false;
    click('撤销');
    if (on() !== 'true') return false;
    sw.click(); click('接管', '.app-links a');
    return location.hash === '#/takeover' && !find('继续编辑');
  });
  await check('一次放弃远程访问的草稿，不会把已生效的开关退回去', () => {
    click('本机与设置', '.app-links a');
    if ($('[data-gpu-id=gpu-0] .switch-btn').getAttribute('aria-checked') !== 'false') return false;
    click('远程访问', '.settings-nav a'); input('#r-remoteListen', '100.64.0.10:9000');
    click('接管', '.app-links a'); click('放弃修改并离开'); click('本机与设置', '.app-links a');
    return $('[data-gpu-id=gpu-0] .switch-btn').getAttribute('aria-checked') === 'false' && $('#r-remoteListen').value === '100.64.0.10:8090';
  });
  const press = async key => { for (const type of ['keyDown', 'keyUp']) await call('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: key === 'Enter' ? 13 : 27, ...(key === 'Enter' && type === 'keyDown' ? { text: '\r' } : {}) }); await sleep(60); };
  const rename = value => evalJS(`(() => {
    document.querySelector('.page-head [aria-label="修改显示名称"]').click();
    const el = document.querySelector('#rename-input'); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await nav('flow/site.html?route=detail&theme=light&motion=off&nodemo=1');
  await rename('不要保存');
  await press('Escape');
  await check('改名时按 Esc 不保存，焦点回到铅笔按钮', () => $('h1').textContent === 'chatbot' && !$('#rename-input') && document.activeElement.getAttribute('aria-label') === '修改显示名称');
  await rename('  日常 聊天  ');
  await press('Enter');
  await check('回车改名后标题立即更新，服务名不变，撤销能退回', () => {
    if ($('h1').textContent !== '日常 聊天' || !$('.kv-structured, dl')?.closest('main, body').innerText.includes('llm-chatbot.service') || $('.save-bar:not([hidden])')) return false;
    click('撤销');
    return $('h1').textContent === 'chatbot';
  });
  await rename('coder-32b');
  await press('Enter');
  await check('重名和超过 40 字都不保存，说明原因并保留输入', () => {
    const el = $('#rename-input'), note = () => $('#rename-hint').textContent;
    if (!note().includes('coder-32b') || el.getAttribute('aria-invalid') !== 'true') return false;
    input('#rename-input', '长'.repeat(41)); find('保存').click();
    if (!note().includes('41') || $('#rename-input').value.length !== 41) return false;
    input('#rename-input', '长'.repeat(40)); find('保存').click();
    return $('h1').textContent === '长'.repeat(40);
  });
  await check('设置页跟着显示新名称，删除确认写出服务名', () => {
    find('更多').click(); click('删除生产实例', '[role=menuitem]');
    const dialog = $('[role=dialog]').innerText;
    if (!dialog.includes('长'.repeat(40)) || !dialog.includes('llm-chatbot.service')) return false;
    click('取消', '[role=dialog] button'); click('调整', 'a');
    return $('[data-inst-id=chatbot] .line-name').textContent === '长'.repeat(40);
  });
  await nav('flow/site.html?route=detail&theme=light&motion=off&nodemo=1');
  await rename('临时');
  await press('Enter');
  await rename('');
  await press('Enter');
  await check('清空后恢复成服务名', () => $('h1').textContent === 'chatbot');
  for (const width of [390, 320]) {
    await setVP(width, 844, true);
    await nav('flow/site.html?route=detail&theme=light&motion=off&nodemo=1');
    await rename('长'.repeat(40));
    await check(`${width}px 改名输入框和长名称不撑破页面`, () => {
      if (document.documentElement.scrollWidth > innerWidth) return false;
      find('保存').click();
      return $('h1').textContent.length === 40 && document.documentElement.scrollWidth <= innerWidth;
    });
  }
  for (const width of [390, 320]) {
    await setVP(width, 844, true);
    await nav(`flow/site.html?theme=light&motion=off&width=${width}`);
    await check(`${width}px 真实点击位置不受演示条遮挡`, () => {
      const button = $('#launch-mobile-bar button'), rect = button.getBoundingClientRect();
      const hit = () => button.contains(document.elementFromPoint(rect.left + rect.width/2, rect.top + rect.height/2));
      if (!hit()) return false;
      click('演示');
      return hit() && !$('#demo-tools').hidden && document.documentElement.scrollWidth <= innerWidth;
    });
    await shot(`mobile-${width}-controls`);
    const { x, y } = await evalJS(`(() => { const r = document.querySelector('#launch-mobile-bar button').getBoundingClientRect(); return {x:r.left+r.width/2, y:r.top+r.height/2}; })()`);
    for (const type of ['mousePressed','mouseReleased']) await call('Input.dispatchMouseEvent', {type,x,y,button:'left',clickCount:1});
    await sleep(60);
    await check(`${width}px 吸底提交可达`, () => $('h1').innerText === 'qwen3-30b-coder' && document.documentElement.scrollWidth <= innerWidth);
    await shot(`mobile-${width}-detail`);
  }
  assert.deepEqual(pageErrors, []);
  console.log(`${count} checks passed, screenshots: ${outDir}`);
} finally { await test.close(); }

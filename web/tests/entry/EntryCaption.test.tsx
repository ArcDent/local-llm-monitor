import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, expect, it, vi } from 'vitest';
import { login, logout } from '../../src/auth/session';
import { EntryCaption } from '../../src/pages/dashboard/EntryCaption';
import { fakeBackend, instance } from './fakeForward';

afterEach(async () => { cleanup(); try { await logout(); } catch { /* 假后端可能已经换掉 */ } vi.unstubAllGlobals(); localStorage.clear(); });
async function show(set: (back: ReturnType<typeof fakeBackend>) => void) {
  const back = fakeBackend([instance('chatbot')]), go = vi.fn();
  back.open();
  back.forward.models = [{ model_id: 'chat', instance_id: 'id-chatbot' }];
  set(back);
  await login('t');
  render(<EntryCaption onNavigate={go} />);
  await waitFor(() => expect(back.sent('GET', '/api/forward').length).toBeGreaterThan(0));
  return go;
}

it('开着时写几个标识能调用，点了去设置', async () => {
  const go = await show(() => {});
  fireEvent.click(await screen.findByText('统一端口 · 1 个标识可调用'));
  expect(go).toHaveBeenCalledWith('/settings#entry');
});
it('没开时不出现', async () => {
  await show(back => { back.forward.config.enabled = false; back.refresh(); });
  await waitFor(() => expect(document.querySelector('.entry-caption')).toBeTruthy());
  expect(document.querySelector<HTMLElement>('.entry-caption .reveal-shell')!.hidden).toBe(true);
});
it('等不到地址、用了没添加的标识、读不到时各写各的', async () => {
  await show(back => { Object.assign(back.forward.status!, { state: 'waiting', reason: '网卡没就绪' }); });
  expect((await screen.findByText('统一端口在等地址，查看')).className).toBe('warn');
  cleanup();
  await show(back => { back.forward.status!.unknown_models = [{ model: 'Chat-v2', at: 1 }]; });
  expect(await screen.findByText('有请求用了没添加的标识 Chat-v2，查看')).toBeTruthy();
  cleanup();
  await show(back => { back.extra['GET /api/forward'] = () => { throw back.fail(500, { code: 'x', error: '忙' }); }; });
  expect(await screen.findByText('统一端口状态未知')).toBeTruthy();
});

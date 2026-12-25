import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { login, logout } from '../../src/auth/session';
import { useNotice } from '../../src/components/Notice';
import { EntrySection } from '../../src/pages/settings/EntrySection';
import { fakeBackend, instance, KEY } from './fakeForward';

const onNavigate = vi.fn(), onDirty = vi.fn();
function Page() { const notice = useNotice(); return <><EntrySection active notice={notice} onDirty={onDirty} onNavigate={onNavigate} />{notice.node}</>; }
let back: ReturnType<typeof fakeBackend>;
async function open(list = [instance('chatbot', { ListenHost: '100.64.0.10', ListenPort: 8200, APIKeyFile: '/etc/chatbot/api.key', Args: [{ flag: '--alias', value: 'demo-9b' }] }), instance('coder'), instance('embed', {}, 'stopped')], ready = true) {
  back = fakeBackend(list);
  if (ready) { back.open(); back.forward.models = [{ model_id: 'chat', instance_id: 'id-chatbot' }, { model_id: 'coder', instance_id: 'id-coder' }]; }
  await login('t');
  render(<Page />);
}
const row = (id: string) => document.querySelector<HTMLElement>(`.line-item[data-id="${id}"]`)!;
async function menu(id: string, item: string) { fireEvent.click(within(row(id)).getByRole('button', { name: `${id} 的更多操作` })); fireEvent.click(await screen.findByRole('menuitem', { name: new RegExp(`^${item}`) })); }

beforeEach(() => { localStorage.clear(); onNavigate.mockClear(); onDirty.mockClear(); });
afterEach(async () => { cleanup(); try { await logout(); } catch { /* 假后端可能已经换掉 */ } vi.unstubAllGlobals(); localStorage.clear(); });

it('第一次开启：预填标识、逐个存、再开启，存不成的停在那一行', async () => {
  await open(undefined, false);
  const pick = await screen.findByRole('button', { name: '开启并挂上 2 个实例' });
  expect((screen.getByLabelText('chatbot 的模型标识') as HTMLInputElement).value).toBe('demo-9b');
  expect(screen.getByText('已停止，添加后不会自动启动')).toBeTruthy();
  fireEvent.click(screen.getByLabelText(/让其他设备也能用/));
  expect((await screen.findByLabelText('监听地址') as HTMLSelectElement).value).toBe('100.64.0.10:8000');

  fireEvent.input(screen.getByLabelText('coder 的模型标识'), { target: { value: 'DEMO-9b' } });
  fireEvent.click(pick);
  expect(await screen.findByText('和 chatbot 填的一样，请换一个')).toBeTruthy();
  expect(back.sent('PUT', '/api/forward')).toHaveLength(0);

  // 第二个没存成时不开启，第一个保持已添加。
  back.extra['PUT /api/instances/id-coder/models'] = () => { throw back.fail(409, { code: 'model_id_taken', error: 'x', taken: [{ model_id: 'coder', instance_id: 'id-embed', label: 'embed' }] }); };
  fireEvent.input(screen.getByLabelText('coder 的模型标识'), { target: { value: 'coder' } });
  fireEvent.click(pick);
  expect(await screen.findByText('没存成：现在归 embed。统一端口还没开启，改好再点一次')).toBeTruthy();
  expect(screen.getByText('已添加')).toBeTruthy();
  expect(back.sent('PUT', '/api/forward')).toHaveLength(0);

  delete back.extra['PUT /api/instances/id-coder/models'];
  fireEvent.input(screen.getByLabelText('coder 的模型标识'), { target: { value: 'code' } });
  fireEvent.click(screen.getByRole('button', { name: '开启并挂上 2 个实例' }));
  expect(await screen.findByText('监听中')).toBeTruthy();
  expect(back.sent('PUT', '/api/forward')[0].body.config).toMatchObject({ enabled: true, listen: '100.64.0.10:8000' });
  expect(back.forward.models).toEqual([{ model_id: 'demo-9b', instance_id: 'id-chatbot' }, { model_id: 'code', instance_id: 'id-coder' }]);
  await waitFor(() => expect(document.activeElement?.textContent).toBe('监听中'));
});

it('没有实例时可以先开启', async () => {
  await open([], false);
  fireEvent.click(await screen.findByRole('button', { name: '先开启，稍后再添加标识' }));
  expect(await screen.findByText('还没有模型标识，添加以后才能从统一端口调用。')).toBeTruthy();
  expect(back.forward.config).toMatchObject({ enabled: true, listen: '127.0.0.1:8000' });
});

it('清单里添加、改名、换归属和去掉', async () => {
  await open();
  expect(await screen.findByText('2 个标识可调用，正在处理 2 个请求')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '添加标识' }));
  fireEvent.input(screen.getByLabelText('模型标识', { selector: 'input' }), { target: { value: 'CHAT' } });
  fireEvent.click(screen.getByRole('button', { name: '添加' }));
  expect(await screen.findByText('现在归 chatbot')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('生产实例'), { target: { value: 'id-coder' } });
  fireEvent.input(screen.getByLabelText('模型标识', { selector: 'input' }), { target: { value: 'gpt-4o' } });
  fireEvent.click(screen.getByRole('button', { name: '添加' }));
  await waitFor(() => expect(row('gpt-4o')).toBeTruthy());
  expect(back.sent('PUT', '/api/instances/id-coder/models')[0].body).toEqual({ model_ids: ['coder', 'gpt-4o'], base_model_ids: ['coder'] });

  await menu('gpt-4o', '改名');
  fireEvent.input(screen.getByLabelText('新的标识'), { target: { value: 'gpt' } });
  fireEvent.click(screen.getByRole('button', { name: '确认改名' }));
  await waitFor(() => expect(row('gpt')).toBeTruthy());

  await menu('chat', '换给别的实例');
  fireEvent.change(screen.getByLabelText('换给'), { target: { value: 'id-embed' } });
  expect(screen.getByText(/embed 没在运行，换过去后暂时不能调用/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '确认换给它' }));
  await waitFor(() => expect(within(row('chat')).getByText('embed')).toBeTruthy());
  expect(back.sent('PUT', '/api/instances/id-embed/models')[0].body).toEqual({ model_ids: ['chat'], base_model_ids: [], move: { chat: 'id-chatbot' } });

  await menu('gpt', '去掉');
  fireEvent.click(screen.getByRole('button', { name: '确认去掉' }));
  await waitFor(() => expect(row('gpt')).toBeNull());
  expect(back.forward.models.map(item => item.model_id).sort()).toEqual(['chat', 'coder']);
});

it('怎么调用：换标识时示例跟着换，不显示密钥', async () => {
  await open();
  await screen.findByText('监听中');
  fireEvent.click(screen.getByRole('button', { name: '怎么调用' }));
  const dialog = screen.getByRole('dialog', { name: '怎么调用' });
  expect(within(dialog).getByText('http://100.64.0.10:8000/v1')).toBeTruthy();
  expect(within(dialog).getByText(KEY)).toBeTruthy();
  fireEvent.change(within(dialog).getByLabelText('看哪个标识'), { target: { value: 'coder' } });
  expect(dialog.textContent).toContain('"model": "coder"');
  expect(dialog.textContent).toContain('Bearer <密钥>');
});

it('没添加的标识和版本不同都有提示，点添加会带上那个标识', async () => {
  await open();
  back.forward.outdated = true;
  back.forward.status!.unknown_models = [{ model: 'Chat-v2', at: 1 }];
  expect(await screen.findByText('Chat-v2', undefined, { timeout: 4500 })).toBeTruthy();
  expect(screen.getByText(/程序版本和网页不同/)).toBeTruthy();
  fireEvent.click(within(screen.getByText('Chat-v2').closest<HTMLElement>('.banner')!).getByRole('button', { name: '添加标识' }));
  await waitFor(() => expect((screen.getByLabelText('模型标识', { selector: 'input' }) as HTMLInputElement).value).toBe('Chat-v2'));
}, 8000);

it('设置：撞上实例的地址时给「接过这个地址」，关闭要再确认一次', async () => {
  await open();
  await screen.findByText('监听中');
  fireEvent.input(screen.getByLabelText('监听地址'), { target: { value: '100.64.0.10:8200' } });
  expect(await screen.findByText('8200 正由 chatbot 使用')).toBeTruthy();
  expect(onDirty).toHaveBeenLastCalledWith(true);
  back.extra['PUT /api/forward'] = () => { throw back.fail(409, { code: 'conflict', error: '和生产实例「chatbot」的直连地址冲突，请换一个地址' }); };
  fireEvent.click(screen.getByRole('button', { name: '应用配置' }));
  expect(await screen.findByText('和生产实例「chatbot」的直连地址冲突，请换一个地址')).toBeTruthy();
  delete back.extra['PUT /api/forward'];
  fireEvent.click(screen.getByRole('button', { name: '放弃' }));
  expect((screen.getByLabelText('监听地址') as HTMLInputElement).value).toBe('100.64.0.10:8000');

  fireEvent.click(screen.getByLabelText('启用统一端口'));
  fireEvent.click(screen.getByRole('button', { name: '应用配置' }));
  const dialog = await screen.findByRole('dialog', { name: '关闭统一端口？' });
  expect(dialog.textContent).toContain('会中断正在处理的 2 个请求');
  fireEvent.click(within(dialog).getByRole('button', { name: '确认关闭' }));
  expect(await screen.findByText('已停止', { selector: '.entry-head b' })).toBeTruthy();
  expect(back.forward.config.enabled).toBe(false);
});

it('读不到时保留没保存的内容，给重试', async () => {
  await open();
  await screen.findByText('监听中');
  fireEvent.input(screen.getByLabelText('监听地址'), { target: { value: '100.64.0.10:9000' } });
  back.extra['GET /api/forward'] = () => { throw back.fail(500, { code: 'x', error: '数据库忙' }); };
  expect(await screen.findByText('读取失败', undefined, { timeout: 9000 })).toBeTruthy();
  expect((screen.getByLabelText('监听地址') as HTMLInputElement).value).toBe('100.64.0.10:9000');
  delete back.extra['GET /api/forward'];
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByText('监听中')).toBeTruthy();
}, 12_000);

it('改名以后再加回原来的标识，两行各是各的；首次开启不列要证书的地址', async () => {
  await open();
  await waitFor(() => expect(row('chat')).toBeTruthy());
  await menu('chat', '改名');
  fireEvent.input(screen.getByLabelText('新的标识'), { target: { value: 'chat-v2' } });
  fireEvent.click(within(row('chat')).getByRole('button', { name: '确认改名' }));
  await waitFor(() => expect(row('chat-v2')).toBeTruthy());
  fireEvent.click(screen.getByRole('button', { name: '添加标识' }));
  fireEvent.input(document.querySelector('#entry-add-id')!, { target: { value: 'chat' } });
  fireEvent.click(screen.getByRole('button', { name: '添加' }));
  await waitFor(() => expect(row('chat')).toBeTruthy());
  const keys = [...document.querySelectorAll<HTMLElement>('.line-item[data-id]')].map(el => el.dataset.key);
  expect(new Set(keys).size).toBe(keys.length);

  cleanup();
  await open([instance('a', { ListenHost: '192.168.1.20' }), instance('b', { ListenHost: 'fd7a:115c:a1e0::1' })], false);
  fireEvent.click(await screen.findByLabelText(/让其他设备也能用/));
  await waitFor(() => expect([...document.querySelectorAll('#entry-host option')].map(item => item.textContent)).toEqual(['100.64.0.10:8000', '[fd7a:115c:a1e0::1]:8000']));
});

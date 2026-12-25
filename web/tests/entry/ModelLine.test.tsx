import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AdoptStep } from '../../src/api/types';
import { login, logout } from '../../src/auth/session';
import { InstanceDetailPage } from '../../src/pages/instances/InstanceDetailPage';
import { fakeBackend, instance } from './fakeForward';

const onNavigate = vi.fn();
let back: ReturnType<typeof fakeBackend>;
async function open(ids: string[] = ['chat'], patch = {}) {
  back = fakeBackend([instance('chatbot', { ListenHost: '100.64.0.10', ListenPort: 8200, APIKeyFile: '/etc/chatbot/api.key', ...patch }), instance('coder')]);
  back.extra['GET /api/frameworks'] = () => ({ frameworks: [] });
  back.extra['GET /api/telemetry/range'] = () => { throw back.fail(503, { code: 'x', error: '没有' }); };
  back.open();
  back.forward.models = [...ids.map(model_id => ({ model_id, instance_id: 'id-chatbot' })), { model_id: 'coder', instance_id: 'id-coder' }];
  await login('t');
  render(<InstanceDetailPage instanceId="id-chatbot" onNavigate={onNavigate} />);
  await screen.findByRole('heading', { name: 'chatbot' });
}
const line = () => document.querySelector<HTMLElement>('.model-block')!;

beforeEach(() => { localStorage.clear(); onNavigate.mockClear(); });
afterEach(async () => { cleanup(); try { await logout(); } catch { /* 假后端可能已经换掉 */ } vi.unstubAllGlobals(); localStorage.clear(); });

it('多于两个标识时先列两个，编辑后整组保存', async () => {
  await open(['chat', 'fast', 'agent', 'night']);
  fireEvent.click(await within(line()).findByRole('button', { name: '还有 2 个' }));
  expect(within(line()).getByRole('button', { name: '复制模型标识 night' })).toBeTruthy();
  fireEvent.click(within(line()).getByRole('button', { name: '编辑' }));
  const save = within(line()).getByRole('button', { name: '保存' }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  fireEvent.click(within(line()).getAllByRole('button', { name: '去掉' })[3]);
  expect(within(line()).getByText('原来的 night 将不能再用。')).toBeTruthy();
  fireEvent.click(within(line()).getByRole('button', { name: '添加标识' }));
  fireEvent.click(save);
  expect(within(line()).getByText('请填写，不要的就去掉这一行')).toBeTruthy();
  fireEvent.input(within(line()).getAllByLabelText('模型标识')[3], { target: { value: 'tools' } });
  fireEvent.click(save);
  expect(await screen.findByText('模型标识已保存，马上生效。')).toBeTruthy();
  expect(back.sent('PUT', '/api/instances/id-chatbot/models').at(-1)!.body).toEqual({ model_ids: ['chat', 'fast', 'agent', 'tools'], base_model_ids: ['chat', 'fast', 'agent', 'night'] });
});

it('把别人的标识换过来要再确认，途中归属变了就撤回', async () => {
  await open();
  fireEvent.click(await within(line()).findByRole('button', { name: '编辑' }));
  fireEvent.click(within(line()).getByRole('button', { name: '添加标识' }));
  fireEvent.input(within(line()).getAllByLabelText('模型标识')[1], { target: { value: 'CODER' } });
  expect(within(line()).getByText('现在归 coder')).toBeTruthy();
  fireEvent.click(within(line()).getByRole('button', { name: '换过来' }));
  const dialog = await screen.findByRole('dialog', { name: '把 coder 换给 chatbot？' });
  expect(dialog.textContent).toContain('下一个用 coder 的请求将由 chatbot 处理，coder 的其他标识不变。');
  const real = back.extra['PUT /api/instances/id-chatbot/models'];
  back.extra['PUT /api/instances/id-chatbot/models'] = () => { throw back.fail(409, { code: 'model_id_taken', error: 'x', taken: [{ model_id: 'coder', instance_id: 'id-x', label: 'vision' }] }); };
  fireEvent.click(within(dialog).getByRole('button', { name: '确认换过来' }));
  expect(await screen.findByText('没有换：coder 刚刚换给了 vision，请重新确认。')).toBeTruthy();
  if (real) back.extra['PUT /api/instances/id-chatbot/models'] = real; else delete back.extra['PUT /api/instances/id-chatbot/models'];
  fireEvent.click(within(line()).getByRole('button', { name: '换过来' }));
  fireEvent.click(within(await screen.findByRole('dialog', { name: '把 coder 换给 chatbot？' })).getByRole('button', { name: '确认换过来' }));
  expect(await screen.findByText('模型标识已保存，马上生效。')).toBeTruthy();
  // 大小写沿用原来的写法。
  expect(back.sent('PUT', '/api/instances/id-chatbot/models').at(-1)!.body).toEqual({ model_ids: ['chat', 'coder'], base_model_ids: ['chat'], move: { coder: 'id-coder' } });
});

it('接过地址：确认、四步进度、成功后点知道了就收起', async () => {
  await open([], { Args: [{ flag: '--alias', value: 'demo-9b' }] });
  await within(line()).findByText('没有挂到统一端口');
  const openMenu = async () => { fireEvent.click(screen.getByRole('button', { name: '更多操作' })); fireEvent.click(await screen.findByRole('menuitem', { name: /让统一端口接过这个地址/ })); };
  await openMenu();
  const dialog = await screen.findByRole('dialog', { name: '让统一端口接过这个地址' });
  expect((within(dialog).getByLabelText('模型标识') as HTMLInputElement).value).toBe('demo-9b');
  expect(dialog.textContent).toContain('统一端口原来的 100.64.0.10:8000 停用。');
  expect(dialog.textContent).toContain('沿用 /etc/chatbot/api.key');
  let refuse = true;
  back.extra['POST /api/forward/adopt'] = body => {
    if (refuse) { refuse = false; throw back.fail(400, { code: 'operation_failed', error: '运行中的启动命令和当前修订不符，请先重启生产实例' }); }
    back.forward.adopt = { instance_id: body.instance_id, listen: '100.64.0.10:8200', state: 'running', step: 'prepare', failed_step: '', error: '', started_at: 7, finished_at: 0 };
    return back.forward;
  };
  fireEvent.click(within(dialog).getByRole('button', { name: '重启并接过地址' }));
  expect(await screen.findByText('没有开始：运行中的启动命令和当前修订不符，请先重启生产实例')).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: '重启并接过地址' }));
  expect(await screen.findByText('第 1 步，共 4 步')).toBeTruthy();
  await waitFor(() => expect(document.activeElement?.textContent).toBe('chatbot 的 100.64.0.10:8200 交给统一端口'));

  const step = (name: AdoptStep) => { back.forward.adopt!.step = name; };
  step('restart');
  expect(await screen.findByText('第 2 步，共 4 步', undefined, { timeout: 2500 })).toBeTruthy();
  expect(screen.getByText('重启实例').closest('.step-node')!.getAttribute('aria-current')).toBe('step');
  Object.assign(back.list[0].instance.Config, { ListenHost: '127.0.0.1', ListenPort: 18004 });
  Object.assign(back.forward.adopt!, { state: 'done', step: 'verify', finished_at: 9 });
  expect(await screen.findByText('地址已接过，模型列表核对通过', undefined, { timeout: 2500 })).toBeTruthy();
  expect(await screen.findByText('请让机器人发一条消息。chatbot 的直连地址现在是 127.0.0.1:18004。')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '知道了' }));
  await waitFor(() => expect(screen.queryByText('地址已接过，模型列表核对通过')).toBeNull());
  expect(localStorage.getItem('llm-monitor.adopt-seen')).toBe('id-chatbot|7');
}, 12_000);

it('接过地址失败：先写正在退回，再写已恢复', async () => {
  await open();
  back.forward.adopt = { instance_id: 'id-chatbot', listen: '100.64.0.10:8200', state: 'running', step: 'rollback', failed_step: 'restart', error: '生产实例在新地址上没有启动成功，请看它的日志', started_at: 8, finished_at: 0 };
  expect(await screen.findByText('正在退回原地址', undefined, { timeout: 4500 })).toBeTruthy();
  expect(screen.getByText('重启实例').closest('.step-node')!.classList.contains('failed')).toBe(true);
  back.forward.adopt.state = 'rolled_back';
  expect(await screen.findByText('没有成功，已恢复原地址', undefined, { timeout: 2500 })).toBeTruthy();
}, 10_000);

it('端口被占时换个端口并启动，参数没生效时写明是哪几个', async () => {
  await open();
  await within(line()).findByRole('button', { name: '编辑' });
  Object.assign(back.list[0].status, { State: 'stopped' });
  fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '刷新状态' }));
  back.extra['POST /api/instances/id-chatbot/start'] = () => { throw back.fail(409, { code: 'port_in_use', error: '端口 8200 已被占用' }); };
  fireEvent.click(await screen.findByRole('button', { name: '启动' }));
  expect(await screen.findByText('启动失败，直连端口被占用')).toBeTruthy();
  back.extra['POST /api/instances/id-chatbot/port'] = () => {
    Object.assign(back.list[0].instance.Config, { ListenHost: '127.0.0.1', ListenPort: 18007 });
    Object.assign(back.list[0].status, { State: 'running', start_warning: '这次启动有 2 个参数没按设置生效：--spec-min-p、--vram-reserve-mib。实例正常运行。' });
    return back.list[0];
  };
  fireEvent.click(screen.getByRole('button', { name: '换个端口并启动' }));
  expect(await screen.findByText('已换到端口 18007，正在启动。')).toBeTruthy();
  expect(await screen.findByText(/2 个参数没按设置生效/)).toBeTruthy();
  expect(screen.getByText('只在本机可用')).toBeTruthy();
});

it('编辑时别处加了标识：换成最新的，不把它盖掉', async () => {
  await open();
  fireEvent.click(await within(line()).findByRole('button', { name: '编辑' }));
  fireEvent.input(within(line()).getByLabelText('模型标识'), { target: { value: 'talk' } });
  back.forward.models = [...back.forward.models, { model_id: 'new', instance_id: 'id-chatbot' }];
  const reads = () => back.sent('GET', '/api/forward').length, before = reads();
  document.dispatchEvent(new Event('visibilitychange'));
  await waitFor(() => expect(reads()).toBeGreaterThan(before));
  await new Promise(resolve => setTimeout(resolve, 20));
  fireEvent.click(within(line()).getByRole('button', { name: '保存' }));
  expect(await within(line()).findByText('模型标识刚在别处改过，已换成最新的，请核对后再保存。')).toBeTruthy();
  expect(within(line()).getAllByLabelText('模型标识').map(input => (input as HTMLInputElement).value)).toEqual(['chat', 'new']);
  expect(back.sent('PUT', '/api/instances/id-chatbot/models')).toHaveLength(0);
});

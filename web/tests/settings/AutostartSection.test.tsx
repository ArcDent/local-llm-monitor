import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api, ApiError } from '../../src/api/client';
import type { InstanceInfo } from '../../src/api/types';
import { useNotice } from '../../src/components/Notice';
import { AutostartSection } from '../../src/pages/settings/AutostartSection';

const item = (id: string, name: string, order: number, on: boolean) => ({
  instance: { ID: id, UnitName: `llm-${name}.service`, CurrentRevisionID: `rev-${id}`, DeletedAt: null, Config: { Name: name, Autostart: on, StartOrder: order } },
  status: { State: 'stopped' },
}) as unknown as InstanceInfo;

let list: InstanceInfo[];
const onDirty = vi.fn();
function Host() {
  const notice = useNotice();
  return <><AutostartSection active notice={notice} onDirty={onDirty} />{notice.node}</>;
}
beforeEach(() => {
  list = [item('b', 'writer', 2, true), item('a', 'chatbot', 1, true), item('c', 'coder', 3, false)];
  vi.spyOn(api, 'instances').mockImplementation(async () => ({ instances: list }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); onDirty.mockClear(); });

const names = () => screen.getAllByRole('group').map(row => row.getAttribute('aria-label'));

it('submits one instance when a switch is flipped and offers undo', async () => {
  const save = vi.spyOn(api, 'setAutostartOrder').mockResolvedValue({ ok: true } as never);
  render(<Host />);
  await screen.findByText('writer');
  expect(names()).toEqual(['chatbot', 'writer', 'coder']);
  fireEvent.click(screen.getByRole('switch', { name: 'writer 开机自启' }));
  await screen.findByText('writer 不再随本机启动。');
  expect(save.mock.calls).toEqual([[[{ InstanceID: 'b', BaseRevisionID: 'rev-b', Autostart: false, StartOrder: 2 }]]]);
  fireEvent.click(screen.getByRole('button', { name: '撤销' }));
  await waitFor(() => expect(save.mock.calls.at(-1)).toEqual([[{ InstanceID: 'b', BaseRevisionID: 'rev-b', Autostart: true, StartOrder: 2 }]]));
});

it('lists instances by their display name', async () => {
  list[0]!.instance.DisplayName = '写作 助手';
  render(<Host />);
  await screen.findByText('写作 助手');
  expect(names()).toEqual(['chatbot', '写作 助手', 'coder']);
  expect(screen.getByRole('switch', { name: '写作 助手 开机自启' })).toBeTruthy();
});

it('keeps a reordered draft until it is saved or discarded', async () => {
  const save = vi.spyOn(api, 'setAutostartOrder').mockResolvedValue({ ok: true } as never);
  render(<Host />);
  await screen.findByText('writer');
  expect(screen.queryByRole('button', { name: '保存顺序' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '下移 chatbot' }));
  expect(names()).toEqual(['writer', 'chatbot', 'coder']);
  expect(within(screen.getByRole('region', { name: '未保存的启动顺序' })).getByText('启动顺序已调整')).toBeTruthy();
  expect(onDirty).toHaveBeenLastCalledWith(true);
  fireEvent.click(screen.getByRole('button', { name: '放弃' }));
  expect(names()).toEqual(['chatbot', 'writer', 'coder']);
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '下移 chatbot' }));
  fireEvent.click(screen.getByRole('button', { name: '保存顺序' }));
  await screen.findByText('启动顺序已保存，下次开机生效。');
  expect(save).toHaveBeenLastCalledWith([
    { InstanceID: 'b', BaseRevisionID: 'rev-b', Autostart: true, StartOrder: 1 },
    { InstanceID: 'a', BaseRevisionID: 'rev-a', Autostart: true, StartOrder: 2 },
    { InstanceID: 'c', BaseRevisionID: 'rev-c', Autostart: false, StartOrder: 3 },
  ]);
});

it.each([
  ['revision_conflict', '配置已被其他操作更新，请刷新列表后重新调整顺序'],
  ['conflict', '当前有实例正在执行启停或顺序变更，请稍后重试'],
  ['manual_edit', '检测到服务定义文件存在手工修改，请先到对应实例详情页处理后再调整顺序'],
])('explains a 409 %s and clears it after reading the list again', async (code, message) => {
  vi.spyOn(api, 'setAutostartOrder').mockRejectedValue(new ApiError(409, { code, error: 'writer 的配置已被修改' }));
  render(<Host />);
  await screen.findByText('writer');
  fireEvent.click(screen.getByRole('switch', { name: 'writer 开机自启' }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain(message);
  expect(alert.textContent).toContain('writer 的配置已被修改');
  expect(screen.getByRole('switch', { name: 'writer 开机自启' }).getAttribute('aria-checked')).toBe('true');
  fireEvent.click(within(alert).getByRole('button', { name: '重新读取' }));
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
});

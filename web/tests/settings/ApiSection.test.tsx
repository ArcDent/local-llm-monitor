// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ApiAccess, ApiKey } from '../../src/api/types';
import { login, logout } from '../../src/auth/session';
import { hold } from '../../src/components/leaveGuard';
import { useNotice } from '../../src/components/Notice';
import { ApiSection } from '../../src/pages/settings/ApiSection';
import { domainProblem } from '../../src/pages/settings/apiAccess';

const SECRET = `llmon_newkey00_${'x'.repeat(43)}`, day = 86400000;
let access: ApiAccess, calls: { method: string; path: string; body?: any }[], fail: Record<string, () => Response | Promise<Response>>;
const key = (id: string, name: string, patch: Partial<ApiKey> = {}): ApiKey => ({ id, name, scope: 'read', domains: [], created_at: 1, last_used_at: 0, last_used_from: '', ...patch });
const sent = (method: string, end: string) => calls.filter(call => call.method === method && call.path.endsWith(end));
const refuse = (status: number, code: string, error: string) => () => Response.json({ code, error }, { status, headers: { 'X-Next-CSRF-Token': 'n' } });

function reply(method: string, path: string, body: any): unknown {
  if (path.endsWith('/auth/login')) return { scope: 'local', session_token: 's', csrf_token: 'c', expires_at: 2e12 };
  if (path.endsWith('/settings/api') && method === 'PUT') { access.config = body.config; access.listeners = body.config.enabled ? body.config.addresses.map((address: string) => ({ address, state: 'listening', reason: '' })) : []; }
  if (path.endsWith('/settings/api')) return access;
  if (method === 'POST') { const made = key('newkey00', body.name, { ...body, created_at: 9 }); access.keys = [...access.keys, made]; return { key: made, secret: SECRET }; }
  const id = path.split('/').at(-1)!;
  if (method === 'PUT') { Object.assign(access.keys.find(item => item.id === id)!, body); return { key: access.keys.find(item => item.id === id) }; }
  if (method === 'DELETE') access.keys = access.keys.filter(item => item.id !== id);
  return { ok: true };
}
function Page() { const notice = useNotice(); return <><ApiSection active notice={notice} onDirty={() => {}} />{notice.node}</>; }
async function open(patch: Partial<ApiAccess> = {}) {
  access = { machine_id: 'm1', config: { enabled: false, port: 8766, addresses: ['127.0.0.1'] }, listeners: [], keys: [],
    candidates: [{ address: '127.0.0.1', kind: 'local', device: 'lo' }, { address: '::1', kind: 'local', device: 'lo' }, { address: '192.168.1.20', kind: 'lan', device: 'eth0' }, { address: '100.64.0.10', kind: 'tailscale', device: 'tailscale0' }], ...patch };
  await login('t');
  render(<Page />);
}
const on = (keys: ApiKey[] = [], addresses = ['127.0.0.1']) => ({ config: { enabled: true, port: 8766, addresses }, listeners: addresses.map(address => ({ address, state: 'listening' as const, reason: '' })), keys });
const type = (label: string | RegExp, value: string) => fireEvent.input(screen.getByLabelText(label), { target: { value } });
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const modal = () => within(document.querySelector<HTMLElement>('.key-modal')!);

beforeEach(() => {
  localStorage.clear(); calls = []; fail = {};
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url, location.href).pathname, method = init?.method ?? 'GET', body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    return fail[`${method} ${path.replace('/api/settings/', '')}`]?.() ?? Response.json(structuredClone(reply(method, path, body)), { headers: { 'X-Next-CSRF-Token': 'n' } });
  }));
  vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn(async () => {}) } });
});
afterEach(async () => { cleanup(); try { await logout(); } catch { /* 假后端不管退出 */ } vi.unstubAllGlobals(); hold.value = null; });

it('第一次用：先存设置再建密钥，密钥只在弹窗里，关掉后不留', async () => {
  await open();
  await screen.findByRole('button', { name: '开启并新建' });
  expect(screen.queryByText('::1')).toBeNull();
  click('开启并新建');
  expect(await screen.findByText('请填写名称')).toBeTruthy();
  expect(sent('PUT', '/settings/api')).toHaveLength(0);
  type('名称', '备份脚本');
  click('开启并新建');
  await waitFor(() => expect(document.body.textContent).toContain(SECRET));
  expect(sent('PUT', '/settings/api')[0].body.config).toEqual({ enabled: true, port: 8766, addresses: ['127.0.0.1'] });
  expect(sent('POST', '/keys')[0].body).toEqual({ name: '备份脚本', scope: 'read', domains: [] });
  expect(document.querySelector('[data-key]')).toBeNull();
  expect(document.activeElement?.textContent).toBe('备份脚本');

  // 没复制过，先问一次；离开也由它来问。
  const go = vi.fn();
  hold.value!.ask(go);
  await modal().findByText('还没有复制密钥，关掉后再也看不到。');
  fireEvent.click(modal().getByRole('button', { name: '再看看' }));
  fireEvent.click(await modal().findByRole('button', { name: '复制密钥' }));
  await modal().findByText('已复制');
  fireEvent.click(modal().getByRole('button', { name: '完成' }));
  await waitFor(() => expect(document.querySelector('[data-key="newkey00"]')).toBeTruthy());
  expect(document.documentElement.innerHTML).not.toContain(SECRET);
  expect(go).not.toHaveBeenCalled();
  expect(hold.value).toBeNull();
});

it('给手机用：跟着换默认值，自己改过的不动', async () => {
  await open();
  fireEvent.click(await screen.findByLabelText(/给手机用/));
  expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('手机');
  const full = screen.getByRole('radio', { name: /^完全/ }) as HTMLInputElement;
  expect(full.checked).toBe(true);
  expect(full.closest('label')!.textContent).toContain('推荐');
  expect(screen.queryByText(/手机上就不能开启生产/)).toBeNull();
  // 只有一个 Tailscale 地址，预先勾上。
  expect((screen.getByLabelText(/^100\.64\.0\.10/) as HTMLInputElement).checked).toBe(true);
  type('名称', '我的');
  fireEvent.click(screen.getByLabelText(/给程序用/));
  expect(full.closest('label')!.textContent).not.toContain('推荐');
  expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('我的');
  expect((screen.getByRole('radio', { name: /^只读/ }) as HTMLInputElement).checked).toBe(true);
});

it('给手机用时选低一档：说明手机上做不了什么', async () => {
  await open();
  fireEvent.click(await screen.findByLabelText(/给手机用/));
  fireEvent.click(screen.getByRole('radio', { name: /^看和启停/ }));
  expect(await screen.findByText('选这一档，手机上就不能开启生产、改配置和管理模型。')).toBeTruthy();
});

it('设置存成、密钥没建成：换到清单，填过的和原因都留着', async () => {
  await open();
  await screen.findByRole('button', { name: '开启并新建' });
  type('名称', '备份');
  fail['POST api/keys'] = refuse(503, 'unavailable', '数据库正忙');
  click('开启并新建');
  expect(await screen.findByText('管理 API 已开启，但密钥没有建成：数据库正忙')).toBeTruthy();
  expect((screen.getByLabelText('名称') as HTMLInputElement).value).toBe('备份');
  expect(screen.getByText('监听中')).toBeTruthy();
});

it('地址都没监听上：先停下说明，仍然新建才建', async () => {
  await open();
  await screen.findByRole('button', { name: '开启并新建' });
  type('名称', '备份');
  fail['PUT api'] = () => { access.config = { enabled: true, port: 8766, addresses: ['127.0.0.1'] }; access.listeners = [{ address: '127.0.0.1', state: 'waiting', reason: '端口正在使用' }]; return Response.json(access, { headers: { 'X-Next-CSRF-Token': 'n' } }); };
  click('开启并新建');
  await screen.findByRole('button', { name: '仍然新建' });
  expect(screen.getByText('端口正在使用')).toBeTruthy();
  expect(sent('POST', '/keys')).toHaveLength(0);
  click('仍然新建');
  await waitFor(() => expect(sent('POST', '/keys')).toHaveLength(1));
  expect(sent('PUT', '/settings/api')).toHaveLength(1);
});

it('断网时不自动重发，写明先看清单', async () => {
  await open(on([key('a', '旧的')]));
  fireEvent.click(await screen.findByRole('button', { name: '新建管理密钥' }));
  type('名称', '新的');
  fail['POST api/keys'] = () => Promise.reject(new TypeError('断网'));
  click('新建');
  expect(await screen.findByText('没有收到结果，请先看密钥清单。如果「新的」已在列表里，吊销它再新建一把。')).toBeTruthy();
  expect(sent('POST', '/keys')).toHaveLength(1);
});

it('放弃时断网：确认清单里没有了才算吊销', async () => {
  await open(on());
  fireEvent.click(await screen.findByRole('button', { name: '新建管理密钥' }));
  type('名称', '甲');
  click('新建');
  await waitFor(() => expect(document.querySelector('.key-modal')).toBeTruthy());
  fireEvent.click(modal().getByRole('button', { name: '放弃这把密钥' }));
  expect(document.activeElement?.textContent).toBe('取消');
  fail['DELETE api/keys/newkey00'] = () => Promise.reject(new TypeError('断网'));
  fireEvent.click(modal().getByRole('button', { name: '确认吊销' }));
  expect(await modal().findByText('连不上服务，无法确认是否已吊销，请恢复连接后再试。')).toBeTruthy();
  // 其实已经吊销了，只是没收到回复。
  access.keys = [];
  fireEvent.click(modal().getByRole('button', { name: '确认吊销' }));
  await waitFor(() => expect(document.body.textContent).toContain('已吊销「甲」。'));
  expect(document.documentElement.innerHTML).not.toContain(SECRET);
});

it('清单：新的在上，编辑、发现已经不在、关闭前写明谁在用', async () => {
  await open(on([key('a', '备份', { created_at: 1, last_used_at: Date.now() - 120000, last_used_from: '127.0.0.1' }), key('b', '手机', { created_at: 2, scope: 'operate', domains: ['a.example.com', 'b.example.com'], last_used_at: Date.now() - 3 * day, last_used_from: '100.64.0.9' })]));
  await screen.findByText('管理密钥 2 把');
  const rows = [...document.querySelectorAll('[data-key]')].map(row => row.textContent!);
  expect(rows[0]).toContain('手机看和启停ba.example.com还有 1 个3 天前，来自 100.64.0.9');
  expect(rows[1]).toContain('只能在本机、Tailscale 和局域网用2 分钟前，来自本机或本机代理、隧道');

  const edit = async (name: string) => { click(`${name} 的更多操作`); fireEvent.click(await screen.findByRole('menuitem', { name: '编辑' })); };
  await edit('备份');
  await waitFor(() => expect((document.activeElement as HTMLInputElement).value).toBe('备份'));
  type('名称', '手机');
  click('保存更改');
  expect(await screen.findByText('已经有一把叫「手机」的密钥，换个名称才分得清')).toBeTruthy();
  type('名称', '夜间备份');
  click('保存更改');
  await waitFor(() => expect(screen.getByText('「夜间备份」已更新，马上生效。')).toBeTruthy());
  expect(sent('PUT', '/keys/a')[0].body).toEqual({ name: '夜间备份', scope: 'read', domains: [] });

  await edit('夜间备份');
  fail['PUT api/keys/a'] = refuse(404, 'not_found', 'x');
  click('保存更改');
  await waitFor(() => expect(document.querySelector('[data-key="a"]')).toBeNull());

  access.keys[0].last_used_at = Date.now();
  fireEvent.click(screen.getByLabelText('启用管理 API'));
  click('应用配置');
  const ask = await screen.findByRole('dialog', { name: '关闭管理 API？' });
  expect(ask.textContent).toContain('把管理密钥会保留，重新开启后可继续使用。');
  expect(sent('PUT', '/settings/api')).toHaveLength(0);
  fireEvent.click(within(ask).getByRole('button', { name: '确认关闭' }));
  expect(await screen.findByText('已关闭')).toBeTruthy();
});

it('编辑时别处改过这把密钥：换成最新的，不拿旧权限盖回去', async () => {
  await open(on([key('a', '备份', { scope: 'operate' })]));
  fireEvent.click(await screen.findByRole('button', { name: '备份 的更多操作' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '编辑' }));
  type('名称', '夜间备份');
  access.keys[0].scope = 'read';
  document.dispatchEvent(new Event('visibilitychange'));
  await waitFor(() => expect(document.querySelector('.key-top .badge')!.textContent).toBe('只读'));
  click('保存更改');
  expect(await screen.findByText('这把密钥刚在别处改过，已换成最新的内容，请核对后再保存。')).toBeTruthy();
  expect(sent('PUT', '/keys/a')).toHaveLength(0);
  type('名称', '夜间备份');
  click('保存更改');
  await waitFor(() => expect(sent('PUT', '/keys/a')[0].body).toEqual({ name: '夜间备份', scope: 'read', domains: [] }));
});

it('正在吊销时后退不换掉确认，没监听上时给配置好的地址', async () => {
  await open({ ...on([key('a', '旧的')], ['100.64.0.10']), listeners: [{ address: '100.64.0.10', state: 'waiting', reason: '网卡还没就绪' }] });
  fireEvent.click(await screen.findByRole('button', { name: '新建管理密钥' }));
  type('名称', '甲');
  click('新建');
  await waitFor(() => expect(document.querySelector('.key-modal')).toBeTruthy());
  expect(modal().getByText('http://100.64.0.10:8766/api/v1')).toBeTruthy();
  fireEvent.click(modal().getByRole('button', { name: '放弃这把密钥' }));
  let answer = (_: Response) => {};
  fail['DELETE api/keys/newkey00'] = () => new Promise(resolve => { answer = resolve; });
  fireEvent.click(modal().getByRole('button', { name: '确认吊销' }));
  const go = vi.fn();
  hold.value!.ask(go);
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(modal().getByRole('button', { name: '正在吊销' })).toBeTruthy();
  expect(go).not.toHaveBeenCalled();
  answer(refuse(503, 'unavailable', '数据库正忙')());
  expect(await modal().findByText('数据库正忙')).toBeTruthy();
});

it('域名写错时说清错在哪', () => {
  expect(['https://a.example.com', 'a.example.com/x', '*.example.com', '10.0.0.1', '[fd7a::1]', 'a.example.com:8443', 'localhost', 'a.example.com'].map(domainProblem)).toEqual([
    '只写域名，不要带 https://', '只写域名，不要带路径', '不支持通配符，一行写一个域名', '这里填域名，不填 IP 地址', '这里填域名，不填 IP 地址', '不要带端口，端口在「手机会收到的地址」里填', '这不是完整的域名，例如 llm.example.com', '']);
});

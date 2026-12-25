import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FrameworkVersion, StrataJob, StrataPrepared, StrataScan } from '../../src/api/types';
import { login, logout } from '../../src/auth/session';
import { LaunchPage } from '../../src/pages/launch/LaunchPage';
// 从 Strata 0.2.41 控制包导出的真实清单，只留四个系列。
import families from './strataModels.json';

const cap = { aliases: null, negated: null, enum_values: null, min: null, max: null, repeatable: false, common: true, protected: false, remote_editable: true, conflicts: null, hardware_req: null };
const version = (id: string, framework: string, extra: Partial<FrameworkVersion> = {}): FrameworkVersion => ({
  id, framework, binary_path: `/opt/${id}/bin`, lib_paths: null, binary_digest: id, version: '0.2.41', probe_status: 'ready', probe_error: '', created_at: 1, updated_at: 1, capabilities: {}, unknown_flags: null, ...extra,
});
const strataVersion = version('fw-strata', 'strata', { install_kind: 'bundle', install_root: '/opt/strata-0.2.41', capabilities: {
  '--max-context': { ...cap, canonical: '--max-context', value_type: 'int', description: '最大上下文长度', layer: 'engine', engines: ['strata', 'q36'] },
  '--expert-cache': { ...cap, canonical: '--expert-cache', value_type: 'int', description: '专家缓存', layer: 'engine', engines: ['strata'] },
  '--parallel': { ...cap, canonical: '--parallel', value_type: 'int', description: '并发数', layer: 'server' },
} });
const prepared = (extra: Partial<StrataPrepared> = {}): StrataPrepared => ({
  config_path: '/data/strata/install/strata-qwen36.json', name: 'qwen36', family: 'qwen36', model: 'UD-Q4_K_XL', title: 'Qwen3.6-35B-A3B UD-Q4_K_XL', custom: false,
  engine: 'q36', shape: '', context_flag: '--max-context', engine_ready: true, files_missing: false, prepared_at: 1, ...extra,
});
const job = (extra: Partial<StrataJob> = {}): StrataJob => ({
  id: 'job-1', version_id: 'fw-strata', family: 'qwen36', model: 'UD-Q4_K_XL', title: 'Qwen3.6-35B-A3B UD-Q4_K_XL', state: 'queued', step: 0, step_title: '', label: '', done_bytes: 0, total_bytes: 0,
  warnings: [], error: '', hint: '', config_path: '', created_at: 1, updated_at: 1, finished_at: 0, ...extra,
});
const gguf = { path: '/srv/models/qwen.gguf', name: 'qwen.gguf', format: 'gguf', role: 'model', size_bytes: 5e9 };

let ready: StrataPrepared[], jobs: StrataJob[], scan: StrataScan, versions: FrameworkVersion[], dirs: string[];
let handlers: Record<string, (body: any) => unknown>;
let sent: { key: string; body: any }[];

beforeEach(async () => {
  ready = []; jobs = []; sent = []; dirs = ['/srv/models'];
  scan = { builds: [], unsupported: [], problems: [] };
  versions = [version('fw-llama', 'llama.cpp'), strataVersion];
  handlers = {
    'POST /api/auth/login': () => ({ scope: 'local', session_token: 's', csrf_token: 'c', expires_at: 2e12 }),
    'POST /api/auth/logout': () => ({ ok: true }),
    'GET /api/frameworks/providers': () => ({ providers: [] }),
    'GET /api/frameworks': () => ({ frameworks: versions }),
    'GET /api/models/scan': () => ({ dirs, models: [gguf] }),
    'GET /api/strata/models': () => ({ families, prepared: ready }),
    'GET /api/strata/jobs': () => ({ jobs }),
    'POST /api/strata/scan': () => scan,
    'POST /api/strata/jobs': body => { jobs = [job({ family: body.family, model: body.model, title: body.label || `${body.family} ${body.model}` }), ...jobs]; return jobs[0]; },
    'POST /api/recommendations': () => ({ status: 422, body: { code: 'bad_request', error: '测试里不推荐' } }),
    'GET /api/host': () => ({ GPUs: [], Memory: {} }),
  };
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input, location.href), key = `${init?.method ?? 'GET'} ${url.pathname}`, body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ key, body });
    if (!handlers[key]) throw new Error(`Unhandled request: ${key}`);
    const out = await handlers[key](body) as { status?: number; body?: unknown };
    const failed = typeof out.status === 'number' && 'body' in out;
    return Response.json(failed ? out.body : out, { status: failed ? out.status : 200, headers: { 'X-Next-CSRF-Token': `c${sent.length}` } });
  }));
  history.replaceState(null, '', '/launch');
  await login('token');
});
afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  await logout().catch(() => undefined);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
afterAll(() => new Promise(resolve => setTimeout(resolve, 120)));

const card = (name: string) => [...document.querySelectorAll<HTMLElement>('.fw-card')].find(el => el.textContent!.startsWith(name))!;
const models = () => document.querySelector<HTMLSelectElement>('#launch-model-select')!;
const panel = () => screen.queryByRole('region', { name: '准备新模型' });
const posted = (key: string) => sent.filter(item => item.key === key).map(item => item.body);
const primary = () => [...document.querySelectorAll<HTMLElement>('.btn.primary')].map(el => el.textContent);
const loaded = () => waitFor(() => { expect(models().disabled).toBe(false); expect(sent.some(item => item.key === 'GET /api/strata/models')).toBe(true); });
async function openPanel() {
  render(<LaunchPage initialFramework="strata" prepare />);
  await waitFor(() => expect(panel()).toBeTruthy());
  return within(panel()!);
}

it('把准备好的模型和别的权重放在同一个下拉里，选中就换到 Strata', async () => {
  ready = [prepared(), prepared({ config_path: '/data/strata/install/gone.json', title: 'Glimmer Q8_0', files_missing: true })];
  render(<LaunchPage />);
  await loaded();
  await waitFor(() => expect([...models().querySelectorAll('optgroup')].map(el => el.label)).toEqual(['GGUF', 'Strata，已准备好']));
  expect(screen.queryByRole('button', { name: '准备新模型' })).toBeNull();
  const gone = [...models().options].find(item => item.textContent!.startsWith('Glimmer'))!;
  expect(gone.disabled).toBe(true);
  expect(gone.textContent).toBe('Glimmer Q8_0 · 权重文件不在了');
  fireEvent.change(models(), { target: { value: ready[0].config_path } });
  await waitFor(() => expect(card('Strata').getAttribute('aria-pressed')).toBe('true'));
  expect(models().value).toBe(ready[0].config_path);
  expect(document.querySelector('.model-foot')!.textContent).toContain('Qwen3.6-35B-A3B，用主引擎');
  expect(card('llama.cpp').textContent).toContain('要用 GGUF 权重');
  // 推荐和估算都拿模型配置的路径去算。
  await waitFor(() => expect(posted('POST /api/recommendations').at(-1)).toEqual({ framework_version_id: 'fw-strata', model_path: ready[0].config_path }));
});

it('换到 Strata 时换上准备好的模型，再换回去要重新选权重', async () => {
  ready = [prepared()];
  render(<LaunchPage />);
  await loaded();
  fireEvent.change(models(), { target: { value: gguf.path } });
  await waitFor(() => expect(card('Strata').textContent).toContain('要先准备模型'));
  fireEvent.click(card('Strata'));
  await waitFor(() => expect(models().value).toBe(ready[0].config_path));
  expect(screen.getByText('Strata 只能用准备过的模型，已换成 Qwen3.6-35B-A3B UD-Q4_K_XL。')).toBeTruthy();
  fireEvent.click(card('llama.cpp'));
  await waitFor(() => expect(models().value).toBe(''));
  expect(screen.getByText('llama.cpp 要用 GGUF 权重，请重新选一份模型权重。')).toBeTruthy();
  expect(panel()).toBeNull();
});

it('清单还没读完就换到 Strata，读完以后照样换上准备好的模型', async () => {
  let answer = (_: unknown) => {};
  handlers['GET /api/strata/models'] = () => new Promise(resolve => { answer = resolve; });
  render(<LaunchPage />);
  await loaded();
  fireEvent.change(models(), { target: { value: gguf.path } });
  await waitFor(() => expect(card('Strata').textContent).toContain('要先准备模型'));
  fireEvent.click(card('Strata'));
  expect(await screen.findByText('正在读取 Strata 的模型清单')).toBeTruthy();
  answer({ families, prepared: [prepared()] });
  await waitFor(() => expect(models().value).toBe(prepared().config_path));
  expect(panel()).toBeNull();
});

it('一个准备好的都没有时直接打开准备面板，页面上只有一个主按钮', async () => {
  render(<LaunchPage />);
  await loaded();
  fireEvent.click(card('Strata'));
  await waitFor(() => expect(panel()).toBeTruthy());
  await waitFor(() => expect(primary()).toEqual(['开始准备，下载 77.86 GiB']));
  fireEvent.click(screen.getByRole('button', { name: '收起' }));
  await waitFor(() => expect(primary()).toEqual(['开启生产']));
});

it('选系列和规格：先列推荐的几个，方向键换规格，提交的内容和选的一致', async () => {
  const at = await openPanel(), rows = () => at.getAllByRole('radio');
  fireEvent.change(at.getByLabelText('模型系列'), { target: { value: 'qwen4-35b-a3b' } });
  await waitFor(() => expect(rows()).toHaveLength(5));
  expect(rows()[0].getAttribute('aria-checked')).toBe('true');
  expect(rows()[0].textContent).toContain('最小，适合 12 到 16 GB 显卡');
  expect(panel()!.textContent).toContain('会先下载这个规格要用的引擎包。');
  fireEvent.click(at.getByRole('button', { name: '显示全部 9 个规格' }));
  await waitFor(() => expect(rows()).toHaveLength(9));
  fireEvent.keyDown(rows()[0], { key: 'ArrowDown' });
  await waitFor(() => expect(document.activeElement?.getAttribute('data-spec')).toBe('Balanced'));
  fireEvent.change(at.getByLabelText('上下文'), { target: { value: '32768' } });
  fireEvent.change(at.getByLabelText('下载来源'), { target: { value: 'hf-mirror' } });
  fireEvent.click(at.getByLabelText('带上看图部分'));
  fireEvent.click(at.getByRole('button', { name: /^开始准备/ }));
  await waitFor(() => expect(posted('POST /api/strata/jobs')).toEqual([{
    version_id: 'fw-strata', family: 'qwen4-35b-a3b', model: 'Balanced', target_dir: '/srv/models/strata', source_dir: '', label: '', context: 32768, vision: false, mirror: 'hf-mirror',
  }]));
  await waitFor(() => expect(panel()).toBeNull());
  expect(screen.getByRole('group', { name: 'qwen4-35b-a3b Balanced' }).textContent).toContain('等待前一个任务');
});

it('要从硬盘读的规格标较慢并写明读多少，放不下的不能开始', async () => {
  const at = await openPanel();
  fireEvent.change(at.getByLabelText('模型系列'), { target: { value: 'hy4-flash' } });
  const slow = await at.findByRole('radio', { name: /^SQ-96/ });
  expect(slow.textContent).toContain('较慢');
  expect(slow.textContent).toMatch(/另有 [\d.]+ GiB 边跑边从硬盘读，明显变慢/);
  // 同一系列里有的规格用主引擎，不该提示要下载引擎包。
  expect(panel()!.textContent).toContain('会先下载这个规格要用的引擎包');
  fireEvent.click(at.getAllByRole('radio').find(row => row.getAttribute('data-spec') === 'Q4_K_M_MTP_Q8_0')!);
  await waitFor(() => expect(panel()!.textContent).not.toContain('引擎包'));
  cleanup();
  handlers['GET /api/strata/models'] = () => ({ families: [{ ...families[1], models: [{ ...families[1].models[0], verdict: 'no' }] }], prepared: [] });
  const again = await openPanel();
  expect(again.getByRole<HTMLButtonElement>('button', { name: /^开始准备/ }).disabled).toBe(true);
  expect(panel()!.textContent).toContain('这台机器放不下这个规格');
});

it('没有登记模型目录时给出去登记的入口，不能开始', async () => {
  dirs = [];
  const go = vi.fn();
  render(<LaunchPage initialFramework="strata" prepare onNavigate={go} />);
  await waitFor(() => expect(panel()).toBeTruthy());
  const at = within(panel()!), official = within(at.getByRole('tabpanel'));
  expect(official.getByRole<HTMLButtonElement>('button', { name: /^开始准备/ }).disabled).toBe(true);
  fireEvent.click(official.getByRole('link', { name: '去登记模型目录' }));
  expect(go).toHaveBeenCalledWith('/settings#models');
});

it('本机权重：官方的传目录，微调的传文件和名称，不支持的只写原因', async () => {
  dirs = ['/srv/models', '/srv/models/sub'];
  const file = (path: string) => [{ name: path.split('/').at(-1)!, path, bytes: 2 ** 34, role: 'model', verified: 'size' }];
  scan = {
    builds: [
      { family: 'qwen36', model: 'UD-Q4_K_XL', title: '', custom: false, ready: false, download_bytes: 2 ** 30, files: file('/srv/models/sub/Qwen3.6.gguf'), missing: [] },
      { family: 'qwen36', model: 'Q8_0', title: '', custom: true, ready: true, download_bytes: 0, files: file('/srv/models/my-tune-00001-of-00002.gguf'), missing: [] },
    ],
    unsupported: [{ path: '/srv/models/nine-b.gguf', arch: 'qwen35', reason: 'Strata 不支持 qwen35 架构，请改用 llama.cpp' }], problems: [],
  };
  const at = await openPanel();
  fireEvent.click(at.getByRole('tab', { name: '用本机已有的权重' }));
  // 两个目录套在一起，同一个文件只列一次。
  await waitFor(() => expect(panel()!.querySelectorAll('.line-item')).toHaveLength(3));
  expect(posted('POST /api/strata/scan').map(body => body.path)).toEqual(dirs);
  expect(panel()!.textContent).toContain('还缺 1 GiB，准备时会下载');
  expect(panel()!.querySelectorAll('.line-item')[2].querySelector('button')).toBeNull();
  fireEvent.click(at.getByRole('button', { name: '用它准备 my-tune' }));
  await waitFor(() => expect(posted('POST /api/strata/jobs').at(-1)).toMatchObject({ family: 'qwen36', model: 'Q8_0', label: 'my-tune', source_dir: '/srv/models/my-tune-00001-of-00002.gguf', target_dir: '/srv/models/strata' }));
  await waitFor(() => expect(panel()).toBeNull());
  fireEvent.click(screen.getByRole('button', { name: '准备新模型' }));
  await waitFor(() => expect(panel()).toBeTruthy());
  fireEvent.click(within(panel()!).getByRole('tab', { name: '用本机已有的权重' }));
  fireEvent.click(await within(panel()!).findByRole('button', { name: '用它准备 Qwen3.6' }));
  await waitFor(() => expect(posted('POST /api/strata/jobs').at(-1)).toMatchObject({ model: 'UD-Q4_K_XL', label: '', source_dir: '/srv/models/sub' }));
});

it('任务走完后自动选中新模型，进度写清在做什么', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  jobs = [job({ state: 'preparing', step_title: 'downloading Qwen3.6-35B-A3B UD-Q4_K_XL (23 GB)', done_bytes: 2 ** 33, total_bytes: 2 ** 34 })];
  render(<LaunchPage initialFramework="strata" />);
  const row = await screen.findByRole('group', { name: 'Qwen3.6-35B-A3B UD-Q4_K_XL' });
  expect(row.textContent).toContain('8 GiB / 16 GiB，正在下载权重');
  // 已经有任务在跑，不再弹出准备面板。
  expect(panel()).toBeNull();
  jobs = [job({ state: 'preparing', step_title: 'writing the run settings' })];
  await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
  expect(row.textContent).toContain('正在生成模型配置');
  ready = [prepared()];
  jobs = [job({ state: 'done', config_path: ready[0].config_path, finished_at: 5 })];
  let answer = (_: unknown) => {};
  handlers['GET /api/strata/models'] = () => new Promise(resolve => { answer = resolve; });
  await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
  expect(row.textContent).toContain('已准备好');
  // 任务结束了，清单还没刷新，这时不能当成一个都没有。
  expect(panel()).toBeNull();
  answer({ families, prepared: ready });
  await waitFor(() => expect(models().value).toBe(ready[0].config_path));
});

it('失败、中断和取消的都能继续，以前准备好的收进一行', async () => {
  jobs = [
    job({ id: 'a', title: 'A', state: 'failed', error: '模型目录所在的磁盘空间不足。', hint: '请腾出磁盘空间', finished_at: 5 }),
    job({ id: 'b', title: 'B', state: 'interrupted' }), job({ id: 'c', title: 'C', state: 'done' }),
  ];
  handlers['POST /api/strata/jobs/b/retry'] = () => { jobs = jobs.map(item => (item.id === 'b' ? { ...item, state: 'queued' } : item)); return jobs[1]; };
  handlers['DELETE /api/strata/jobs/b'] = () => { jobs = jobs.map(item => (item.id === 'b' ? { ...item, state: 'cancelled' } : item)); return jobs[1]; };
  render(<LaunchPage initialFramework="strata" />);
  const failed = await screen.findByRole('group', { name: 'A' });
  expect(failed.textContent).toContain('准备失败');
  expect(failed.querySelector('.task-why')!.textContent).toBe('模型目录所在的磁盘空间不足。\n请腾出磁盘空间');
  expect(screen.queryByRole('group', { name: 'C' })).toBeNull();
  expect(screen.getByRole('button', { name: /以前准备的模型/ })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '继续准备 B' }));
  fireEvent.click(await screen.findByRole('button', { name: '取消 B' }));
  await waitFor(() => expect(screen.getByRole('group', { name: 'B' }).textContent).toContain('已取消，下载过的部分还在'));
  expect(screen.getByRole('button', { name: '继续准备 B' })).toBeTruthy();
});

it('提交不成时面板留着并写明原因', async () => {
  handlers['POST /api/strata/jobs'] = () => ({ status: 400, body: { code: 'bad_request', error: '所选规格不在清单里' } });
  const at = await openPanel();
  fireEvent.click(at.getByRole('button', { name: /^开始准备/ }));
  expect((await at.findByRole('alert')).textContent).toBe('所选规格不在清单里');
  expect(at.getByRole<HTMLButtonElement>('button', { name: /^开始准备/ }).disabled).toBe(false);
});

it('只列对所选模型的引擎有效的参数，留下来的无效参数写明原因', async () => {
  ready = [prepared(), prepared({ config_path: '/data/strata/install/main.json', title: 'Flash', family: 'qwen', engine: 'strata' })];
  render(<LaunchPage initialFramework="strata" initialModelPath={ready[1].config_path} />);
  await loaded();
  fireEvent.click(document.querySelector<HTMLElement>('[aria-controls="launch-args"]')!);
  const add = await waitFor(() => { const el = document.querySelector<HTMLSelectElement>('.arg-add select'); expect(el).toBeTruthy(); return el!; });
  const offered = () => [...add.options].map(item => item.value).filter(Boolean);
  expect(offered()).toEqual(['--expert-cache', '--max-context', '--parallel']);
  fireEvent.change(add, { target: { value: '--expert-cache' } });
  fireEvent.click(document.querySelector<HTMLElement>('.arg-add button')!);
  fireEvent.change(models(), { target: { value: ready[0].config_path } });
  await waitFor(() => expect(offered()).toEqual(['--max-context', '--parallel']));
  expect(document.querySelector('[data-arg-flag="--expert-cache"]')!.textContent).toContain('只对 Qwen3.8-Flash-Next 和 Qwen4 有效。');
});

it('没装 Strata 时不读它的接口', async () => {
  versions = [version('fw-llama', 'llama.cpp')];
  render(<LaunchPage />);
  await waitFor(() => expect(models().disabled).toBe(false));
  expect(sent.some(item => item.key.includes('/strata/'))).toBe(false);
  expect(card('Strata').textContent).toContain('没有可用版本');
});

it('不能在线准备的规格选不中，原因写在那一行，方向键也跳过', async () => {
  const why = '缺少官方摘要，下完没法核对。', [first, ...others] = structuredClone(families) as { id: string; models: { id: string; recommended: boolean; online?: boolean; online_reason?: string }[] }[];
  const off = first.models.find(item => item.recommended) ?? first.models[0];
  Object.assign(off, { online: false, online_reason: why });
  for (const item of others[0].models) Object.assign(item, { online: false, online_reason: why });
  handlers['GET /api/strata/models'] = () => ({ families: [first, ...others], prepared: ready });
  const box = await openPanel();
  fireEvent.change(box.getByLabelText('模型系列'), { target: { value: first.id } });
  const rows = () => box.getAllByRole('radio') as HTMLButtonElement[], bad = rows().find(el => el.dataset.spec === off.id)!;
  expect(bad.disabled).toBe(true);
  expect(bad.textContent).toContain('不能在线准备');
  expect(bad.textContent).toContain(why);
  const live = rows().filter(el => !el.disabled).map(el => el.dataset.spec);
  for (let i = 0; i < live.length; i++) {
    fireEvent.keyDown(box.getByRole('radiogroup'), { key: 'ArrowDown' });
    expect(rows().find(el => el.getAttribute('aria-checked') === 'true')!.dataset.spec).not.toBe(off.id);
  }
  // 整个系列都不能准备时一个都不选。
  fireEvent.change(box.getByLabelText('模型系列'), { target: { value: others[0].id } });
  expect(rows().every(el => el.getAttribute('aria-checked') === 'false')).toBe(true);
  expect((box.getByRole('button', { name: '开始准备' }) as HTMLButtonElement).disabled).toBe(true);
  expect(box.getByText('这个系列都不能在线准备，换一个系列，或者用本机已有的权重。')).toBeTruthy();
});

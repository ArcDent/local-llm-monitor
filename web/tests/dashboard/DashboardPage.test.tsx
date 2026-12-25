import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DashboardPage } from '../../src/pages/dashboard/DashboardPage';
import { topbarExtra } from '../../src/components/Topbar';
import { dashboardModel } from '../../src/pages/dashboard/model';
import { chartGroups } from '../../src/charts/catalog';
import { instanceColor, readAt, timeLabel } from '../../src/charts';
import { login } from '../../src/auth/session';
import type { MetricSeries, RangeResponse } from '../../src/api/types';

const GB = 2 ** 30;
const end = 1800000000000;
const start = end - 900000;
const states = ['running', 'starting', 'stopped', 'failed'];
const instances = ['chatbot', 'demo', 'assistant', 'writer'].map((Name, i) => ({
  instance: { ID: String(i), UnitName: `${Name}.service`, Config: {
    Name, ModelPath: `/models/q${i}.gguf`, FrameworkVersionID: 'fw', ListenHost: '127.0.0.1', ListenPort: 8200 + i,
    Args: [{ flag: '--ctx-size', value: '16384' }, { flag: '--api-key', value: 'never-display' }],
    APIKeyFile: '/private/secret', RestartPolicy: { HealthTimeoutSec: 120 }, Autostart: true,
  } },
  status: { State: states[i], Reason: i === 3 ? 'port unavailable' : '', TailLogs: '' },
}));
const Memory = { TotalBytes: 32 * GB, AvailableBytes: 18 * GB, CachedBytes: 6 * GB,
  SwapTotalBytes: 12 * GB, SwapUsedBytes: GB };
const host = { Ready: true, ProbedAt: '2026-12-14T03:00:00Z', Memory, HasAvailableNVIDIA: true, GPUs: [0, 1].map(Index => ({ Index, Name: `card${Index}`,
  Vendor: 'NVIDIA', TotalVRAMBytes: 12 * GB, UsedVRAMBytes: 6 * GB, TelemetrySupported: true })) };
const usage = { MeasuredBytes: 10 * GB, Weights: { Bytes: 7.125 * GB, Estimated: true },
  KV: { Bytes: 1.125 * GB, Estimated: true }, OtherOverheadBytes: 1.75 * GB };
const breakdown = { Memory, FreeMemoryBytes: 4 * GB, OtherMemoryBytes: 4 * GB, FreeVRAMBytes: 12 * GB,
  OtherVRAMBytes: 2 * GB, Instances: [{ InstanceID: '0', VRAM: usage, Memory: usage }] };
function series(Metric: string, values: (number | null)[], ObjectID = '0',
  ObjectType: MetricSeries['ObjectType'] = 'instance'): MetricSeries {
  return { ObjectType, ObjectID, Metric, Points: values.map((Value, i) => ({
    TS: end - 2000 * (values.length - i), Missing: Value === null, Value, Max: Value,
  })) };
}
const machine = [series('memory_used_bytes', [13 * GB, 14 * GB], 'host', 'host'),
  series('cpu_pct', [34, 28], 'host', 'host'), series('other_vram_bytes', [2 * GB], 'host', 'host'),
  ...['0', '1'].flatMap(id => ['utilization_pct', 'temperature_c', 'power_watts', 'vram_used_bytes']
    .map(metric => series(metric, metric === 'vram_used_bytes' ? [6 * GB] : [40, 60], id, 'gpu')))];
const history: RangeResponse = { StartTS: start, EndTS: end, StepMs: 2000, Latency: null, Requests: null,
  Series: [series('generation_throughput', [18, null, 22]), series('prompt_throughput', [19, 20]),
    series('generation_speed', [18, null]), series('requests_processing', [1]), series('requests_queued', [0]),
    series('kv_ratio', [0.49]), series('memory_bytes', [10 * GB]), series('vram_bytes', [10 * GB]),
    series('cpu_pct', [150]), series('generation_throughput', [12, null], '2'), ...machine] };
const alert = (kind: string, instance_id: string, text: string) => ({ id: `${kind}-${instance_id}`, kind, instance_id, instance_name: '', since: end - 40_000, text });
const alerts = (...list: object[]) => ({ checked_at: end, complete: true, alerts: list, recent: [] });
class Stream {
  static all: Stream[] = [];
  onmessage!: (event: MessageEvent) => void;
  onopen!: () => void;
  close = vi.fn();
  constructor(readonly url: string) { Stream.all.push(this); }
  emit(payload: unknown) { act(() => this.onmessage(new MessageEvent('message', { data: JSON.stringify(payload) }))); }
}
let responses: Record<string, unknown>;
const fetchMock = vi.fn(async (input: string) => {
  const url = new URL(input, location.href);
  const result = await responses[url.pathname];
  if (!result) throw Error(url.pathname);
  return Response.json(result, { headers: { 'X-Next-CSRF-Token': 'next' } });
});
beforeEach(async () => {
  responses = {
    '/api/auth/login': { scope: 'local', session_token: 'test-session', csrf_token: 'once', expires_at: end },
    '/api/auth/sse-ticket': { ticket: 'short' }, '/api/host': host, '/api/instances': { instances },
    '/api/frameworks': { frameworks: [{ id: 'fw', framework: 'llama.cpp', version: 'b123' }] },
    '/api/settings/dashboard-charts': { hidden: [] }, '/api/alerts': alerts(alert('failed', '3', 'port unavailable')),
    '/api/telemetry/range': history, '/api/telemetry/breakdown': breakdown,
  };
  vi.stubGlobal('fetch', fetchMock.mockClear());
  vi.stubGlobal('EventSource', Stream);
  Stream.all = [];
  await login('test-permanent');
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

/** 连接状态画在顶栏，这里只补一个装它的壳。 */
const Extra = () => <header>{topbarExtra.value}</header>;
const show = (onNavigate?: (path: string) => void) => render(<><Extra /><DashboardPage onNavigate={onNavigate} /></>);
const $ = <E extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<E>(selector)!;
const press = (name: string | RegExp, within_: HTMLElement = document.body) => fireEvent.click(within(within_).getByRole('button', { name }));
/** 表格画出来以后再等一帧，各处的监听才挂好。 */
async function ready() {
  await screen.findByRole('table', { name: '生产实例' });
  await act(() => new Promise<void>(resolve => { requestAnimationFrame(() => setTimeout(resolve)); }));
}
const row = (name: string) => within(screen.getByRole('table', { name: '生产实例' })).getByRole('link', { name: `打开 ${name} 的详情` }).closest<HTMLElement>('.inst')!;
const read = (name: string, column: 'ttft' | 'vram' | 'gen') => row(name).querySelector(`.n.${column}`)!.textContent;
const total = () => $('.now .big .num').textContent;
const status = () => $('.conn-state').textContent;
const cap = (kind: 'vram' | 'memory') => $(`.caps [data-kind="${kind}"]`);
const small = (id: string) => $(`.small-wrap[data-key="${id}"]`);
const open = (id: string) => { fireEvent.click(small(id).querySelector('.small')!); return $(`.main[data-key="${id}"]`); };
const key = (plot: HTMLElement, name: string) => within(plot).getByText(name).closest<HTMLElement>('.key')!;
const color = (el: HTMLElement) => el.style.getPropertyValue('--c');
const panel = () => document.getElementById('dash-panel');
/** 悬停弹出明细。jsdom 没有布局，浮层不会定位，只看内容。 */
async function detail(el: Element) {
  fireEvent.mouseOver(el);
  await waitFor(() => expect(el.getAttribute('aria-describedby')).toBe('dash-panel'));
  return panel()!;
}
const item = (label: string) => within(panel()!).getByText(label, { selector: 'dt' }).parentElement!;
async function ask(name: string, action: string) {
  press(`${action} ${name}`);
  await waitFor(() => expect(document.activeElement?.textContent).toBe('取消'));
}

function update(ts: number, value: number | null) {
  return { TS: ts, Metrics: [{ ObjectID: '0', ObjectType: 'instance', Metric: 'generation_throughput',
    Value: value, Missing: value === null }], Requests: null, Unavailable: null };
}

it('shows totals, capacity, one row per instance and twelve small charts around the first-token chart', async () => {
  show();
  await ready();
  expect(screen.getByRole('button', { name: '15 分钟' }).getAttribute('aria-pressed')).toBe('true');
  expect(total()).toBe('22');
  expect([...document.querySelectorAll('.figs .label')].map(e => e.textContent)).toEqual(['总生成吞吐', '提示处理吞吐', '处理中', '排队']);
  expect([...document.querySelectorAll('.figs .mid .num')].map(e => e.textContent)).toEqual(['20', '1', '0']);
  expect(cap('vram').textContent).toContain('12.0 / 24 GB');
  expect(cap('memory').textContent).toContain('14.0 / 32 GB');
  for (const [name, state] of [['chatbot', '运行中'], ['demo', '启动中'], ['assistant', '已停止'], ['writer', '启动失败，port unavailable']]) expect(row(name).textContent).toContain(state);
  expect(read('chatbot', 'gen')).toBe('22');
  expect(read('chatbot', 'vram')).toBe('10.0 GB');
  expect([...document.querySelectorAll('.main')].map(e => e.getAttribute('aria-label'))).toEqual(['首 token 延迟']);
  expect(document.querySelectorAll('.small')).toHaveLength(12);
  expect(small('kv_ratio').textContent).toContain('49%');
  const gpu = open('gpu');
  expect(gpu.textContent).toContain('card0');
  expect(gpu.textContent).toContain('card1');
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  expect(Stream.all[0].url).toContain(`since=${end - 1}`);

  await detail(within(row('chatbot')).getByRole('link'));
  for (const text of ['llama.cpp b123', 'q0.gguf', '127.0.0.1:8200', '开机自启', '上下文 16384']) expect(panel()!.textContent).toContain(text);
  expect(item('生成速度').textContent).toBe(`生成速度18 tok/s区间统计（平均生成速度）：${timeLabel(end - 4000, '15m')} 至 ${timeLabel(end - 2000, '15m')}`);
  // 推送来的原始采样和区间平均分开写明。
  Stream.all[0].emit({ TS: end + 2000, Metrics: [{ ObjectID: '0', ObjectType: 'instance', Metric: 'generation_speed', Missing: false, Value: 24 }] });
  expect(item('生成速度').textContent).toBe(`生成速度24 tok/s最近采样时间：${timeLabel(end + 2000, '15m')}`);
  expect(document.body.innerHTML).not.toMatch(/never-display|test-permanent|test-session|private\/secret/);
});

it('focuses with click or Enter, opens details from the name and keeps one color per instance', async () => {
  const navigate = vi.fn();
  show(navigate);
  await ready();
  const memory = open('memory'), own = color(row('chatbot'));
  expect(own).toBeTruthy();
  expect(color(key(memory, 'chatbot'))).toBe(own);
  expect(memory.querySelector('[data-series="0"] .curve')!.getAttribute('stroke')).toBe(own);
  expect(cap('vram').querySelector<HTMLElement>('.seg')!.style.background).toBe(own);

  fireEvent.keyDown(row('chatbot'), { key: 'Enter' });
  expect(row('chatbot').getAttribute('aria-selected')).toBe('true');
  expect(row('assistant').classList.contains('dim')).toBe(true);
  expect($('.figs').textContent).toContain('chatbot 占 22');
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(row('assistant').classList.contains('dim')).toBe(false);

  fireEvent.click(row('chatbot'));
  expect(row('chatbot').getAttribute('aria-selected')).toBe('true');
  fireEvent.click(within(row('chatbot')).getByRole('link'));
  expect(navigate).toHaveBeenCalledWith('/instances/0');
});

it('hides one curve without changing the stack height, and brings it back', async () => {
  show();
  await ready();
  const memory = open('memory'), top = () => memory.querySelector('.cap')!.getAttribute('d');
  const before = top(), own = color(row('chatbot'));
  press('隐藏 chatbot', memory);
  expect(memory.querySelector('[data-series="0"]')).toBeNull();
  expect(memory.querySelector('[data-series="other"]')).toBeTruthy();
  expect(top()).toBe(before);
  expect(key(memory, 'chatbot').classList.contains('off')).toBe(true);
  // 顶部的占用条是实测，不跟着图表筛选。
  expect(cap('memory').querySelectorAll('.seg')).toHaveLength(1);
  press('全部显示', memory);
  expect(memory.querySelector('[data-series="0"] .curve')!.getAttribute('stroke')).toBe(own);
});

it('keeps reading live while hovering, freezes only the charts when pinned, and returns to now', async () => {
  show();
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  const live = Stream.all[0];
  act(() => live.onopen());
  expect(status()).toBe('实时');
  fireEvent.mouseMove($('.mains'), { clientX: 559 });
  expect($('.cursor b').textContent).toBe(timeLabel(end - 2000, '15m'));
  live.emit(update(end + 2000, 50));
  expect(total()).toBe('50');
  fireEvent.mouseLeave($('.mains'));
  expect($('.cursor').textContent).toBe('');

  open('generation_speed');
  press('定格');
  expect($('.cursor').textContent).toBe(`定格于 ${timeLabel(end + 2000, '15m')}`);
  press('表格');
  const table = () => screen.getByRole('table', { name: '生成吞吐' }).textContent;
  live.emit(update(end + 4000, 62));
  expect(total()).toBe('62');
  expect(read('chatbot', 'gen')).toBe('62');
  expect(table()).toContain('50');
  expect(table()).not.toContain('62');
  fireEvent.keyDown(window, { key: 'ArrowLeft' });
  expect($('.cursor').textContent).toBe(`定格于 ${timeLabel(end - 2000, '15m')}`);
  // 先解除定格，再取消聚焦。
  fireEvent.click(row('chatbot'));
  fireEvent.keyDown(window, { key: 'Escape' });
  expect($('.cursor').textContent).toBe('');
  expect(row('chatbot').getAttribute('aria-selected')).toBe('true');
  expect(table()).toContain('62');
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(row('chatbot').getAttribute('aria-selected')).toBe('false');
});

it('offers a way back when something breaks while the charts are pinned', async () => {
  responses['/api/instances'] = { instances: instances.slice(0, 1) };
  vi.useFakeTimers({ shouldAdvanceTime: true });
  show();
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  press('定格');
  responses['/api/alerts'] = alerts(alert('failed', '0', 'CUDA OOM'));
  responses['/api/instances'] = { instances: [{ ...instances[0], status: { State: 'failed', Reason: 'CUDA OOM', TailLogs: '' } }] };
  Stream.all[0].emit(update(end + 16000, 5));
  await act(async () => { await vi.advanceTimersByTimeAsync(5100); });
  fireEvent.click(await screen.findByRole('button', { name: '现在：chatbot 启动失败，查看' }));
  expect(row('chatbot').getAttribute('aria-selected')).toBe('true');
  expect($('.cursor').textContent).toContain('定格于');
});

it('closes the live stream for every historical range and ignores samples that arrive late', async () => {
  show();
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  const live = Stream.all[0];
  live.emit(update(end + 6000, null));
  expect(total()).toBe('—');
  press('1 小时');
  await waitFor(() => expect(Stream.all).toHaveLength(2));
  expect(live.close).toHaveBeenCalledOnce();
  Stream.all[1].emit(update(end + 1000, 44));
  expect(total()).toBe('44');
  press('表格');
  responses['/api/telemetry/range'] = { ...history, Series: [...history.Series!, series('generation_throughput', [50, null], 'removed')] };
  for (const [name, range] of [['24 小时', '24h'], ['7 天', '7d'], ['30 天', '30d']]) {
    press(name);
    await waitFor(() => expect(status()).toBe('历史'));
    expect(fetchMock.mock.calls.some(([path]) => path.startsWith(`/api/telemetry/range?range=${range}&max_points=`))).toBe(true);
    await waitFor(() => expect(screen.getByRole('table', { name: '生成吞吐' }).textContent).toContain('removed'));
    expect(screen.getByRole('table', { name: '生成吞吐' }).textContent).toContain('assistant');
  }
  expect(Stream.all).toHaveLength(2);
  expect(Stream.all[1].close).toHaveBeenCalledOnce();
  Stream.all[1].emit(update(end + 2000, 80));
  expect(total()).toBe('22');
});

it('keeps the old charts while a range loads and never lets an earlier request overwrite a later one', async () => {
  const samples = (value: number) => ({ ...history, Series: [series('generation_throughput', [10, value])] });
  show();
  await ready();
  const plot = $('.main');
  let finish!: (data: RangeResponse) => void;
  responses['/api/telemetry/range'] = new Promise<RangeResponse>(resolve => { finish = resolve; });
  press('1 小时');
  await waitFor(() => expect(status()).toBe('正在读取看板'));
  expect($('.main')).toBe(plot);
  expect(total()).toBe('22');
  finish({ ...samples(5), StartTS: end - 3600000 });
  await waitFor(() => expect(total()).toBe('5'));
  expect($('.main')).toBe(plot);

  responses['/api/telemetry/range'] = new Promise<RangeResponse>(resolve => { finish = resolve; });
  press('24 小时');
  responses['/api/telemetry/range'] = samples(80);
  press('7 天');
  await waitFor(() => expect(total()).toBe('80'));
  await act(async () => { finish(samples(66)); });
  expect(total()).toBe('80');
});

it('keeps the range buttons and a retry when history cannot be read', async () => {
  show();
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  responses['/api/telemetry/range'] = Promise.reject(new Error('range failed'));
  press('1 小时');
  expect((await screen.findByRole('alert')).textContent).toContain('没能读到最近 1 小时的历史');
  expect(total()).toBe('22');
  responses['/api/telemetry/range'] = history;
  press('重试');
  await waitFor(() => expect(Stream.all).toHaveLength(2));
  expect(screen.queryByRole('alert')).toBeNull();
  Stream.all[1].emit(update(end + 2000, 77));
  expect(total()).toBe('77');
});

it('asks before stopping, says how many requests break, and applies the stop during a range change', async () => {
  show();
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  await ask('chatbot', '停止');
  expect(row('chatbot').textContent).toContain('停止会中断 1 个请求');
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(row('chatbot').textContent).toContain('运行中');
  expect(document.activeElement).toBe(within(row('chatbot')).getByRole('button', { name: '停止 chatbot' }));
  expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain('/api/instances/0/stop');

  let finish!: (data: RangeResponse) => void;
  responses['/api/telemetry/range'] = new Promise<RangeResponse>(resolve => { finish = resolve; });
  press('1 小时');
  await ask('chatbot', '停止');
  responses['/api/instances/0/stop'] = { ok: true };
  responses['/api/instances'] = { instances: [{ ...instances[0], status: { State: 'stopped' } }] };
  press('确认停止');
  await waitFor(() => expect(row('chatbot').textContent).toContain('已停止'));
  expect(fetchMock.mock.calls.map(([url]) => url)).toContain('/api/instances/0/stop');
  // 换范围时一起取的生产实例列表更早，不能盖掉停止后的状态。
  finish({ ...history, StartTS: end - 3600000 });
  await waitFor(() => expect(Stream.all).toHaveLength(2));
  expect(row('chatbot').textContent).toContain('已停止');
  expect(within(row('chatbot')).getByRole('button', { name: '启动 chatbot' })).toBeTruthy();
});

it('withdraws a confirmation when the instance changes, and asks again when more requests would break', async () => {
  show();
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  await ask('chatbot', '重启');
  Stream.all[0].emit({ TS: end + 2000, Metrics: [{ ObjectID: '0', ObjectType: 'instance', Metric: 'requests_processing', Missing: false, Value: 3 },
    { ObjectID: '0', ObjectType: 'instance', Metric: 'requests_queued', Missing: false, Value: 1 }] });
  expect(row('chatbot').textContent).toContain('请求变多了，重启会中断 4 个，请再核对');
  press('已核对');
  expect(row('chatbot').textContent).toContain('重启会中断 4 个请求');
  responses['/api/instances'] = { instances: [{ ...instances[0], instance: { ...instances[0].instance, CurrentRevisionID: 'r2' } }] };
  Stream.all[0].emit(update(end + 18000, 5));
  await waitFor(() => expect(row('chatbot').textContent).toContain('配置变了，刚才的确认已经取消'));
  await ask('chatbot', '重启');
  responses['/api/instances'] = { instances: [{ ...instances[0], status: { State: 'stopped' } }] };
  Stream.all[0].emit(update(end + 36000, 5));
  await waitFor(() => expect(row('chatbot').textContent).toContain('状态变了，刚才的确认已经取消'));
  expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain('/api/instances/0/restart');
});

it('keeps a failed action on its own row', async () => {
  show();
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  await ask('chatbot', '停止');
  press('确认停止');
  expect((await within(row('chatbot')).findByRole('alert')).textContent).toContain('无法连接服务端');
  expect(within(row('chatbot')).getByRole('button', { name: '停止 chatbot' }).hasAttribute('disabled')).toBe(false);
});

it('shows why an instance failed with its logs, a rollback to the last good revision and a link to its parameters', async () => {
  const navigate = vi.fn();
  const failed = { ...instances[3], instance: { ...instances[3].instance, CurrentRevisionID: 'r3', LastHealthyRevisionID: 'r2' }, status: { State: 'failed', Reason: 'port unavailable', TailLogs: 'bind: address already in use',
    OOMDiagnosis: { eviction: { instances: [{ name: 'chatbot' }] } } } };
  responses['/api/instances'] = { instances: [instances[0], failed] };
  show(navigate);
  await ready();
  const line = row('writer');
  expect(line.textContent).toContain('停掉 chatbot 可以腾出显存');
  expect(line.querySelector('pre')).toBeNull();
  press('看日志', line);
  expect(line.querySelector('pre')!.textContent).toBe('bind: address already in use');
  fireEvent.click(within(line).getByRole('link', { name: '改参数' }));
  expect(navigate).toHaveBeenCalledWith('/instances/3');
  await ask('writer', '回退');
  expect(line.textContent).toContain('回退到上次可用的配置并启动');
  responses['/api/instances/3/rollback'] = failed.instance;
  responses['/api/instances'] = { instances: [instances[0], { ...failed, status: { State: 'running' } }] };
  press('确认回退');
  await waitFor(() => expect(row('writer').textContent).toContain('运行中'));
  const call = fetchMock.mock.calls.find(([url]) => url === '/api/instances/3/rollback') as unknown as [string, RequestInit];
  expect(JSON.parse(call[1].body as string)).toEqual({ last_healthy: true });
});

it('balances rounded estimates against measured memory and VRAM in the detail panel', async () => {
  show();
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  for (const kind of ['vram', 'memory'] as const) {
    await detail(cap(kind).querySelector('.cap-head')!);
    await within(panel()!).findByText('空闲');
    const own = item('chatbot'), split = own.querySelector('.sub-line')!.textContent!;
    expect(color(own)).toBe(color(row('chatbot')));
    expect(split.match(/≈/g)).toHaveLength(2);
    expect(split.match(/[\d.]+/g)!.reduce((sum, n) => sum + Number(n), 0)).toBeCloseTo(10, 8);
    expect(own.querySelector('dd')!.textContent).toBe('10 GB');
    for (const name of ['模型权重', 'KV 缓存', '其他开销', '其他进程', '空闲']) expect(panel()!.textContent).toContain(name);
    if (kind === 'memory') for (const text of ['可用', '系统缓存', 'swap', '1 / 12 GB']) expect(panel()!.textContent).toContain(text);
  }
  // 弹出明细时读数照常更新。
  Stream.all[0].emit(update(end + 2000, 37));
  expect(total()).toBe('37');
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(panel()).toBeNull();
});

it('keeps one detail panel, moves it between readings and leaves it open while the pointer is inside', async () => {
  show();
  await ready();
  const [sum, prompt] = document.querySelectorAll('.figs [data-tip]');
  await detail(sum);
  expect(panel()!.textContent).toContain('chatbot');
  expect(panel()!.textContent).toContain('22');
  await detail(prompt);
  expect(document.querySelectorAll('.panel')).toHaveLength(1);
  expect(panel()!.textContent).toContain('20');
  expect(panel()!.querySelector('a, button')).toBeNull();
  vi.useFakeTimers();
  fireEvent.mouseOver(document.body);
  act(() => { vi.advanceTimersByTime(60); });
  fireEvent.mouseOver(panel()!);
  act(() => { vi.advanceTimersByTime(300); });
  expect(panel()).toBeTruthy();
  fireEvent.mouseOver(document.body);
  act(() => { vi.advanceTimersByTime(130); });
  expect(panel()).toBeNull();
});

it('never writes ≈0 when weights and KV cannot be estimated', async () => {
  const unestimated = { MeasuredBytes: 10 * GB, Weights: { Bytes: 0, Estimated: false }, KV: { Bytes: 0, Estimated: false }, OtherOverheadBytes: 10 * GB };
  responses['/api/telemetry/breakdown'] = { ...breakdown, Instances: [{ InstanceID: '0', VRAM: unestimated, Memory: unestimated }] };
  show();
  await ready();
  await detail(cap('vram').querySelector('.cap-head')!);
  await within(panel()!).findByText('空闲');
  expect(item('chatbot').textContent).toContain('估算不可用 · 其他开销 10');
  expect(item('chatbot').textContent).not.toContain('≈0');
});

it('keeps machine readings without instances and offers launch and takeover', async () => {
  responses['/api/instances'] = { instances: [] };
  responses['/api/frameworks'] = { frameworks: null };
  responses['/api/host'] = { ...host, GPUs: null, HasAvailableNVIDIA: false };
  responses['/api/telemetry/range'] = { ...history, Series: machine };
  show();
  const launch = await screen.findByRole('link', { name: '开启生产' });
  expect(launch.getAttribute('href')).toBe('/launch');
  expect(launch.classList.contains('primary')).toBe(true);
  expect(screen.getByRole('link', { name: /接管/ }).getAttribute('href')).toBe('/takeover');
  expect(cap('vram').textContent).toBe('显存不可用');
  expect(cap('memory').textContent).toContain('14.0 / 32 GB');
  expect(document.querySelector('.stream, .main, .small')).toBeNull();
});

it('never plots GPU zeros without NVIDIA', async () => {
  responses['/api/host'] = { ...host, GPUs: null, HasAvailableNVIDIA: false };
  show();
  await ready();
  for (const id of ['vram', 'gpu', 'power', 'temp']) {
    expect(small(id).querySelector('.v')!.textContent).toBe('—');
    const plot = open(id);
    expect(plot.textContent).toContain('最近 15 分钟没有数据');
    expect(within(plot).queryByRole('img')).toBeNull();
  }
  expect(within(open('memory')).getByRole('img')).toBeTruthy();
});

it('names deleted instances in the charts without listing them as rows', async () => {
  responses['/api/instances/archive-id'] = { instance: { ID: 'archive-id', Config: { Name: 'archived-model' }, DeletedAt: end - 2000 } };
  responses['/api/telemetry/range'] = { ...history, Series: [series('generation_throughput', [10, null], 'archive-id')] };
  show();
  await ready();
  press('表格');
  expect(screen.getByRole('table', { name: '生成吞吐' }).textContent).toContain('archived-model');
  expect(screen.getByRole('table', { name: '生产实例' }).textContent).not.toContain('archived-model');
});

it('shows the display name in rows, actions and charts, and keeps the service name out', async () => {
  const [first, ...rest] = instances, service = first!.instance.Config.Name;
  responses['/api/instances'] = { instances: [{ ...first!, instance: { ...first!.instance, DisplayName: '日常 聊天' } }, ...rest] };
  show();
  await ready();
  press('表格');
  const rows = screen.getByRole('table', { name: '生产实例' });
  expect(within(rows).getByRole('link', { name: '打开 日常 聊天 的详情' }).textContent).toBe('日常 聊天');
  expect(within(rows).getByRole('button', { name: '停止 日常 聊天' })).toBeTruthy();
  expect(screen.getByRole('table', { name: '生成吞吐' }).textContent).toContain('日常 聊天');
  expect(document.body.textContent).not.toContain(service);
});

it('refreshes starting instances and marks a partly missing total instead of calling it idle', async () => {
  responses['/api/telemetry/range'] = { ...history, Series: [series('generation_throughput', [0]), series('generation_throughput', [null], '1'),
    ...['prompt_throughput', 'requests_processing', 'requests_queued'].map(metric => series(metric, [0]))] };
  responses['/api/instances'] = { instances: instances.slice(0, 2) };
  show();
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  expect(total()).toBe('0');
  expect($('.now .aside').textContent).toBe('空闲');
  responses['/api/instances'] = { instances: [instances[0], { ...instances[1], status: { State: 'running' } }] };
  const event = update(end + 16000, 0);
  event.Metrics.push({ ...event.Metrics[0], ObjectID: '1', Value: null, Missing: true });
  Stream.all[0].emit(event);
  await waitFor(() => expect(row('demo').textContent).toContain('运行中'));
  expect($('.now .aside').textContent).toBe('tok/s1/2 个生产实例有数据');
});

it('marks current first-token latency unavailable while keeping earlier requests on the chart', async () => {
  responses['/api/telemetry/range'] = { ...history, LatencyUnavailable: { '0': true }, Requests: [{
    InstanceID: '0', InvocationID: 'inv-1', TaskID: 1, FinishedTS: end - 10000,
    TTFTMs: 128, ITLMs: 14, EvalMs: 320, TTFTNoQueue: false, PromptTokens: 40, PredictedTokens: 20,
  }] };
  show();
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  const notice = /chatbot 的延迟日志暂时读不出来/;
  expect(read('chatbot', 'ttft')).toBe('—');
  const dots = $('.main[data-key="ttft"]').querySelectorAll<SVGElement>('.pt');
  expect(dots).toHaveLength(1);
  expect(dots[0].style.getPropertyValue('--c')).toBe(color(row('chatbot')));
  expect(screen.getByText(notice)).toBeTruthy();
  await detail(dots[0]);
  expect(panel()!.textContent).toContain('128 ms');
  expect(item('生成 token').textContent).toContain('20');

  Stream.all[0].emit({ ...update(end + 2000, 11), LatencyUnavailable: { '0': true } });
  Stream.all[0].emit(update(end + 4000, 12));
  Stream.all[0].emit({ ...update(end + 6000, 13), LatencyUnavailable: null });
  expect(read('chatbot', 'ttft')).toBe('—');
  Stream.all[0].emit({ ...update(end + 8000, 14), LatencyUnavailable: {} });
  expect(read('chatbot', 'ttft')).toBe('128 ms');
  expect(screen.queryByText(notice)).toBeNull();
});

it('restores only the instances missing from the next latency snapshot', async () => {
  responses['/api/instances'] = { instances: instances.slice(0, 2).map(entry => ({ ...entry, status: { State: 'running' } })) };
  responses['/api/telemetry/range'] = { ...history, Requests: ['0', '1'].map(InstanceID => ({ InstanceID, FinishedTS: end - 1000, TTFTMs: 123, ITLMs: 14 })) };
  show();
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  Stream.all[0].emit({ ...update(end + 2000, 10), LatencyUnavailable: { '0': true, '1': true } });
  expect([read('chatbot', 'ttft'), read('demo', 'ttft')]).toEqual(['—', '—']);
  Stream.all[0].emit({ ...update(end + 4000, 12), LatencyUnavailable: { '1': true } });
  expect([read('chatbot', 'ttft'), read('demo', 'ttft')]).toEqual(['123 ms', '—']);
  expect(screen.getByText(/^demo 的延迟日志/)).toBeTruthy();
});

it('retries the host snapshot until it is ready and then fills in the capacity', async () => {
  vi.useFakeTimers();
  let hostCalls = 0;
  const unready = { Ready: false, ProbedAt: '0001-01-01T00:00:00Z', Memory: { TotalBytes: 0, AvailableBytes: 0, CachedBytes: 0, SwapTotalBytes: 0, SwapUsedBytes: 0 }, HasAvailableNVIDIA: false, GPUs: null };
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const url = new URL(input, location.href);
    if (url.pathname === '/api/host') return Response.json(++hostCalls < 3 ? unready : host);
    const result = responses[url.pathname];
    if (!result) throw Error(url.pathname);
    return Response.json(result, { headers: { 'X-Next-CSRF-Token': 'next' } });
  }));
  const { unmount } = show();
  await vi.waitFor(() => expect($('.caps')).toBeTruthy());
  expect(hostCalls).toBe(1);
  expect(cap('vram').textContent).toContain('不可用');
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(hostCalls).toBe(2);
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(hostCalls).toBe(3);
  await vi.waitFor(() => expect(cap('vram').textContent).toContain('/ 24 GB'));
  await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
  expect(hostCalls).toBe(3);
  unmount();
});

const speed = async (name: string) => { await detail(within(row(name)).getByRole('link')); return item('生成速度').textContent!; };

it('uses only the latest completed request in the window, then waits for the first valid result', async () => {
  const request = { InstanceID: '0', FinishedTS: end - 6000, PredictedTokens: 32, EvalMs: 400 };
  responses['/api/telemetry/range'] = { ...history, Series: [series('generation_speed', [null, null]), series('requests_processing', [1])], Requests: [
    { ...request, FinishedTS: start - 1 }, { ...request, FinishedTS: end - 8000, EvalMs: 100 }, request,
    { ...request, FinishedTS: end - 5000, EvalMs: 0 }, { ...request, FinishedTS: end - 4000, PredictedTokens: 0 },
    { ...request, FinishedTS: end - 3000, EvalMs: null }, { ...request, FinishedTS: end - 2000, InstanceID: '1' },
  ] };
  show();
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  expect(await speed('chatbot')).toMatch(/^生成速度80 tok\/s来自最近完成请求/);
  const processing = (ts: number, Value: number) => ({ TS: ts, Metrics: [{ ObjectID: '0', ObjectType: 'instance', Metric: 'requests_processing', Missing: false, Value }] });
  Stream.all[0].emit(processing(end + 900000, 1));
  expect(item('生成速度').textContent).toBe('生成速度等待请求完成');
  Stream.all[0].emit(processing(end + 902000, 0));
  expect(item('生成速度').textContent).toBe('生成速度当前没有生成请求');
});

it('labels averaged speed by its interval, raw samples by their time, and long ranges never as live requests', async () => {
  show();
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  const bucket = series('generation_speed', [42]);
  bucket.Points[0].TS = end - 6000;
  responses['/api/telemetry/range'] = { ...history, StartTS: end - 3600000, StepMs: 6000, Series: [bucket] };
  press('1 小时');
  await waitFor(() => expect(Stream.all).toHaveLength(2));
  const interval = `生成速度42 tok/s区间统计（平均生成速度）：${timeLabel(end - 6000, '1h')} 至 ${timeLabel(end, '1h')}`;
  expect(await speed('chatbot')).toBe(interval);
  Stream.all[1].emit(update(end + 2000, 5));
  expect(item('生成速度').textContent).toBe(interval);
  Stream.all[1].emit({ TS: end + 4000, Metrics: [{ ObjectID: '0', ObjectType: 'instance', Metric: 'generation_speed', Missing: false, Value: 47 }] });
  expect(item('生成速度').textContent).toBe(`生成速度47 tok/s最近采样时间：${timeLabel(end + 4000, '1h')}`);

  responses['/api/telemetry/range'] = { ...history, StepMs: 60000, Series: [series('requests_processing', [.5])] };
  press('24 小时');
  await waitFor(() => expect(item('生成速度').textContent).toBe('生成速度当前没有生成请求'));
  const week = end - 7 * 86400 * 1000;
  responses['/api/telemetry/range'] = { ...history, StartTS: week, StepMs: 600000, Series: [], LastRequestSpeed: {
    '0': { tokens_per_sec: 46.5, finished_ts: end - 3 * 86400 * 1000, predicted_tokens: 93, eval_ms: 2000 },
  } };
  press('7 天');
  await waitFor(() => expect(item('生成速度').textContent).toMatch(/^生成速度47 tok\/s来自最近完成请求/));
  responses['/api/telemetry/range'] = { ...history, StartTS: week, StepMs: 600000, Series: [], LastRequestSpeed: {
    '0': { tokens_per_sec: 30, finished_ts: week - 1000, predicted_tokens: 60, eval_ms: 2000 },
  } };
  press('30 天');
  await waitFor(() => expect(item('生成速度').textContent).toBe('生成速度当前没有生成请求'));
});

it('leaves out hidden charts and the latency notice, and points to settings when all are hidden', async () => {
  responses['/api/settings/dashboard-charts'] = { hidden: ['ttft', 'itl', 'generation_throughput'] };
  responses['/api/telemetry/range'] = { ...history, LatencyUnavailable: { '0': true } };
  const first = show();
  await waitFor(() => expect(document.querySelectorAll('.small')).toHaveLength(10));
  for (const id of ['ttft', 'itl', 'generation_speed']) expect(small(id)).toBeNull();
  expect(document.querySelector('.main')).toBeNull();
  expect(screen.queryByText(/延迟日志/)).toBeNull();
  // 主带和顶部读数不受图表开关影响。
  expect($('.stream')).toBeTruthy();
  expect(total()).toBe('22');
  first.unmount();
  responses['/api/settings/dashboard-charts'] = { hidden: chartGroups.flatMap(group => group.charts.map(chart => chart.id)) };
  const navigate = vi.fn();
  show(navigate);
  fireEvent.click(await screen.findByRole('link', { name: '前往设置页' }));
  expect(document.querySelector('.main, .small')).toBeNull();
  expect(row('chatbot')).toBeTruthy();
  expect(navigate).toHaveBeenCalledWith('/settings#charts');
});

it('still renders all charts when the chart preference service fails', async () => {
  delete responses['/api/settings/dashboard-charts'];
  show();
  await ready();
  expect(document.querySelectorAll('.small, .main')).toHaveLength(13);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('swaps the last big chart, compares at most three and applies a preset', async () => {
  show();
  await ready();
  const mains = () => [...document.querySelectorAll<HTMLElement>('.main')].map(e => e.dataset.key);
  open('kv_ratio');
  expect(mains()).toEqual(['kv_ratio']);
  press('把显存加进大图对比');
  press('把内存加进大图对比');
  expect(mains()).toEqual(['kv_ratio', 'vram', 'memory']);
  expect(screen.queryByRole('button', { name: /加进大图对比/ })).toBeNull();
  open('cpu');
  expect(mains()).toEqual(['kv_ratio', 'vram', 'cpu']);
  press('把显存收回小图');
  expect(mains()).toEqual(['kv_ratio', 'cpu']);
  press('等得久');
  expect(mains()).toContain('ttft');
  press('等得久');
  expect(mains()).toEqual(['ttft']);
});

const speeds = () => open('generation_speed');
it('keeps the same instance color when a longer range adds an earlier archived ID with the same preferred slot', async () => {
  show();
  await ready();
  const before = color(row('chatbot'));
  const earlier = Array.from({ length: 100 }, (_, i) => `!archive-${i}`).find(id => instanceColor(id) === before)!;
  responses['/api/telemetry/range'] = { ...history, Series: [...history.Series!, series('generation_speed', [40], earlier)] };
  press('7 天');
  await waitFor(() => expect(status()).toBe('历史'));
  const plot = speeds();
  expect(color(row('chatbot'))).toBe(before);
  expect(color(key(plot, earlier))).not.toBe(before);
  press(`隐藏 ${earlier}`, plot);
  expect(color(row('chatbot'))).toBe(before);
});

it('assigns distinct colors to six GPUs and to a resource instance outside the snapshot', async () => {
  const cards = Array.from({ length: 6 }, (_, Index) => ({ ...host.GPUs[0], Index }));
  responses['/api/host'] = { ...host, GPUs: cards };
  responses['/api/telemetry/range'] = { ...history, Series: cards.map(g => series('utilization_pct', [30, 32], String(g.Index), 'gpu')) };
  const extra = Array.from({ length: 100 }, (_, i) => `extra-${i}`).find(id => instanceColor(id) === instanceColor('0'))!;
  responses['/api/telemetry/breakdown'] = { ...breakdown, Instances: [...breakdown.Instances, { ...breakdown.Instances[0], InstanceID: extra }] };
  show();
  await ready();
  const strokes = [...open('gpu').querySelectorAll('.curve')].map(path => path.getAttribute('stroke'));
  expect(new Set(strokes).size).toBe(6);
  await detail(cap('memory').querySelector('.cap-head')!);
  await within(panel()!).findByText(extra);
  expect(color(item(extra))).toBeTruthy();
  expect([...document.querySelectorAll<HTMLElement>('.inst')].map(color)).not.toContain(color(item(extra)));
});

it('remembers a displaced historical color after a shorter range drops that instance', async () => {
  show();
  await ready();
  const switchRange = async (name: string, ids: string[]) => {
    responses['/api/telemetry/range'] = { ...history, Series: ids.map(id => series('generation_speed', [10], id)) };
    press(name);
    await waitFor(() => expect(status()).not.toBe('正在读取看板'));
  };
  const first = 'archived-2', second = 'archived-5';
  expect(instanceColor(first)).toBe(instanceColor(second));
  await switchRange('30 天', [first, second]);
  const plot = speeds(), remembered = color(key(plot, second));
  expect(remembered).not.toBe(color(key(plot, first)));
  await switchRange('7 天', [second]);
  expect(color(key(plot, second))).toBe(remembered);
  await switchRange('15 分钟', []);
  expect(within(plot).queryByText(second)).toBeNull();
  await switchRange('7 天', [second]);
  expect(color(key(plot, second))).toBe(remembered);
});

it('says when data stopped, blocks actions, reconnects and names the most urgent thing in the tab title', async () => {
  const { unmount } = show();
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  const live = Stream.all[0];
  vi.useFakeTimers();
  act(() => live.onopen());
  expect(document.title).toBe('writer 启动失败 · local-llm-monitor');
  live.emit(update(end + 2000, 31));
  await act(async () => { await vi.advanceTimersByTimeAsync(9000); });
  live.emit(update(end + 4000, 32));
  await act(async () => { await vi.advanceTimersByTimeAsync(9000); });
  expect(status()).toBe('实时');
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(status()).toBe(`数据停在 ${timeLabel(end + 4000, '15m')}`);
  expect(document.title).toBe('已断开 · local-llm-monitor');
  expect(within(row('chatbot')).getByRole('button', { name: '停止 chatbot' }).hasAttribute('disabled')).toBe(true);
  vi.useRealTimers();
  press('重新连接');
  await waitFor(() => expect(Stream.all).toHaveLength(2));
  act(() => Stream.all[1].onopen());
  expect(status()).toBe('实时');
  expect(within(row('chatbot')).getByRole('button', { name: '停止 chatbot' }).hasAttribute('disabled')).toBe(false);
  unmount();
  expect(topbarExtra.value).toBeNull();
});

it('shows the alerts judged by the server, most urgent first, and drops them once the state no longer matches', async () => {
  const queue = alert('queue', '0', '3 个请求正在排队，已持续 32 秒'), slow = alert('slow', '0', '首 token 延迟现在是 4.0 秒，是平时的 13.3 倍');
  responses['/api/instances'] = { instances: instances.slice(0, 1) };
  responses['/api/alerts'] = alerts(queue, slow);
  show();
  await ready();
  await waitFor(() => expect(row('chatbot').textContent).toContain('3 个请求正在排队，已持续 32 秒'));
  expect($('.mid.hot').textContent).toContain('排队');
  expect(document.title).toBe('chatbot 在排队 · local-llm-monitor');
  cleanup();
  responses['/api/alerts'] = alerts(slow);
  show();
  await ready();
  await waitFor(() => expect(row('chatbot').textContent).toContain('首 token 延迟现在是 4.0 秒，是平时的 13.3 倍'));
  cleanup();
  responses['/api/instances'] = { instances: [{ ...instances[0], status: { ...instances[0].status, State: 'stopped' } }] };
  responses['/api/alerts'] = alerts(queue);
  show();
  await ready();
  expect(row('chatbot').textContent).not.toContain('正在排队');
  cleanup();
  responses['/api/alerts'] = alerts(alert('exited', '0', '生产实例自己退出了，请查看日志'));
  show();
  await ready();
  await waitFor(() => expect(row('chatbot').textContent).toContain('生产实例自己退出了'));
  expect(document.title).toBe('chatbot 自己退出了 · local-llm-monitor');
});

it('reads the alerts again every five seconds and keeps the last ones when a read fails', async () => {
  const queue = alert('queue', '0', '3 个请求正在排队，已持续 32 秒');
  responses['/api/instances'] = { instances: instances.slice(0, 1) };
  responses['/api/alerts'] = alerts();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  show();
  await ready();
  expect(row('chatbot').textContent).not.toContain('正在排队');
  responses['/api/alerts'] = alerts(queue);
  await act(async () => { await vi.advanceTimersByTimeAsync(5100); });
  expect(row('chatbot').textContent).toContain('正在排队');
  responses['/api/alerts'] = undefined;
  await act(async () => { await vi.advanceTimersByTimeAsync(5100); });
  expect(row('chatbot').textContent).toContain('正在排队');
  responses['/api/alerts'] = alerts();
  await act(async () => { await vi.advanceTimersByTimeAsync(5100); });
  expect(row('chatbot').textContent).not.toContain('正在排队');
});

it('handles GPUScope all_unmonitored, unavailable without boot-snapshot fallback, and scope-changed indicator', async () => {
  const off = { state: 'all_unmonitored', monitored_count: 0, total_count: 2, monitored_vram_bytes: 0 };
  responses['/api/host'] = { ...host, GPUs: host.GPUs.map(g => ({ ...g, monitored: false })), gpu_scope: off };
  responses['/api/telemetry/range'] = { ...history, GPUScope: off };
  const first = show();
  await ready();
  expect(cap('vram').textContent).toBe('显存已关闭全部显卡监控');
  await detail(cap('vram').querySelector('.cap-head')!);
  expect(panel()!.textContent).toContain('已关闭全部显卡监控');
  expect(panel()!.textContent).not.toContain('0 GB');
  first.unmount();

  // 采集失败时不能拿启动时的显存快照顶替。
  const lost = { state: 'unavailable', monitored_count: 2, total_count: 2, monitored_vram_bytes: 24 * GB };
  responses['/api/host'] = { ...host, gpu_scope: lost };
  responses['/api/telemetry/range'] = { ...history, Series: history.Series!.filter(s => s.Metric !== 'vram_used_bytes'), GPUScope: lost, GPUScopeChangedAt: end - 30000 };
  show();
  await ready();
  expect(cap('vram').textContent).toBe('显存暂不可用监控范围已变更');
});

it('auto-refreshes host GPUs on live SSE GPUScope transitions for disabling one GPU and re-enabling from all_unmonitored', async () => {
  const dualScope = { state: 'ok', monitored_count: 2, total_count: 2, monitored_vram_bytes: 24 * GB, scope_changed_at: start };
  responses['/api/host'] = {
    ...host,
    GPUs: host.GPUs.map(g => ({ ...g, monitored: true })),
    gpu_scope: dualScope,
  };
  responses['/api/telemetry/range'] = { ...history, GPUScope: dualScope };

  show();
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  const vramTile = () => cap('vram');
  expect(vramTile().textContent).toContain('12');
  expect(vramTile().textContent).toContain('24');
  const gpu = open('gpu');
  expect(gpu.textContent).toContain('card0');
  expect(gpu.textContent).toContain('card1');

  // 1. Disable card1 while live dashboard stays open: SSE emits GPUScope(monitored_count=1) + GPU 0 samples.
  const oneCardScope = { state: 'ok', monitored_count: 1, total_count: 2, monitored_vram_bytes: 12 * GB, scope_changed_at: end + 2000 };
  responses['/api/host'] = {
    ...host,
    GPUs: [
      { ...host.GPUs[0], monitored: true },
      { ...host.GPUs[1], monitored: false },
    ],
    gpu_scope: oneCardScope,
  };
  Stream.all[0].emit({
    TS: end + 2000,
    Metrics: [
      { ObjectType: 'gpu', ObjectID: '0', Metric: 'vram_used_bytes', Value: 5 * GB, Missing: false },
      { ObjectType: 'gpu', ObjectID: '0', Metric: 'utilization_pct', Value: 55, Missing: false },
    ],
    Requests: null,
    Unavailable: null,
    GPUScope: oneCardScope,
  });

  await waitFor(() => expect(vramTile().textContent).toContain('5.0'));
  expect(vramTile().textContent).toContain('/ 12');
  expect(gpu.textContent).toContain('card0');
  expect(gpu.textContent).not.toContain('card1');
  expect(fetchMock.mock.calls.filter(([url]) => url === '/api/host')).toHaveLength(2);

  // 2. Disable all GPUs via GPUScope-only SSE event (no metrics).
  const noneScope = { state: 'all_unmonitored', monitored_count: 0, total_count: 2, monitored_vram_bytes: 0, scope_changed_at: end + 4000 };
  responses['/api/host'] = {
    ...host,
    GPUs: host.GPUs.map(g => ({ ...g, monitored: false })),
    gpu_scope: noneScope,
  };
  Stream.all[0].emit({
    TS: end + 4000,
    Metrics: null,
    Requests: null,
    Unavailable: null,
    GPUScope: noneScope,
  });
  await waitFor(() => expect(vramTile().textContent).toContain('已关闭全部显卡监控'));
  await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url === '/api/host')).toHaveLength(3));
  expect(within(gpu).queryByRole('img')).toBeNull();

  // 3. Re-enable card0 while live dashboard stays open.
  const reEnabledScope = { state: 'ok', monitored_count: 1, total_count: 2, monitored_vram_bytes: 12 * GB, scope_changed_at: end + 6000 };
  responses['/api/host'] = {
    ...host,
    GPUs: [
      { ...host.GPUs[0], monitored: true },
      { ...host.GPUs[1], monitored: false },
    ],
    gpu_scope: reEnabledScope,
  };
  Stream.all[0].emit({
    TS: end + 6000,
    Metrics: [
      { ObjectType: 'gpu', ObjectID: '0', Metric: 'vram_used_bytes', Value: 4 * GB, Missing: false },
      { ObjectType: 'gpu', ObjectID: '0', Metric: 'utilization_pct', Value: 42, Missing: false },
    ],
    Requests: null,
    Unavailable: null,
    GPUScope: reEnabledScope,
  });

  await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url === '/api/host')).toHaveLength(4));
  await waitFor(() => {
    expect(vramTile().textContent).toContain('4.0');
    expect(vramTile().textContent).toContain('/ 12');
  });
  expect(gpu.textContent).toContain('card0');
  expect(within(gpu).getByRole('img')).toBeTruthy();
});

it('tells disconnected and unavailable apart from failed, blocks their actions, and follows live disconnects and recovery', async () => {
  const lost = 'systemd 连接断开，正在重连：EOF', unknown = '状态查询超时';
  const entry = (i: number, State: string, Reason = '') => ({ ...instances[i], status: { State, Reason, TailLogs: '' } });
  responses['/api/instances'] = { instances: [instances[0], entry(1, 'disconnected', lost), entry(2, 'unavailable', unknown), instances[3]] };
  show();
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  expect(row('demo').textContent).toContain(`连接断开，${lost}`);
  expect(row('demo').classList.contains('bad')).toBe(false);
  for (const action of ['重启', '停止']) expect(within(row('demo')).getByRole('button', { name: `${action} demo` }).hasAttribute('disabled')).toBe(true);
  expect(row('assistant').textContent).toContain(`不可用，${unknown}`);
  expect(within(row('assistant')).queryByRole('button')).toBeNull();

  // 推送说断开了就马上去取一次，不等下一轮。
  responses['/api/instances'] = { instances: [entry(0, 'disconnected', lost), entry(1, 'disconnected', lost)] };
  Stream.all[0].emit({ TS: end + 2000, Metrics: null, Requests: null, Unavailable: { '0': lost, '1': lost } });
  await waitFor(() => expect(row('chatbot').textContent).toContain(`连接断开，${lost}`));
  responses['/api/instances'] = { instances: [instances[0], entry(1, 'running')] };
  Stream.all[0].emit({ ...update(end + 4000, 25) });
  await waitFor(() => expect(row('chatbot').textContent).toContain('运行中'));
  expect(row('demo').textContent).toContain('运行中');
});

it('breaks GPU and VRAM curves at every timestamp in GPUScopeChanges including live SSE scope changes', async () => {
  const mkPoints = (values: number[]) => values.map((Value, i) => ({
    TS: end - 2000 * (values.length - i),
    Missing: false,
    Value,
    Max: Value,
  }));
  const gpuUtilSeries: MetricSeries = {
    ObjectType: 'gpu',
    ObjectID: '0',
    Metric: 'utilization_pct',
    Points: mkPoints([20, 25, 40, 45, 70, 75]),
  };
  const gpuVramSeries: MetricSeries = {
    ObjectType: 'gpu',
    ObjectID: '0',
    Metric: 'vram_used_bytes',
    Points: mkPoints([4 * GB, 4 * GB, 6 * GB, 6 * GB, 8 * GB, 8 * GB]),
  };
  const instVramSeries: MetricSeries = {
    ObjectType: 'instance',
    ObjectID: '0',
    Metric: 'vram_bytes',
    Points: mkPoints([3 * GB, 3 * GB, 5 * GB, 5 * GB, 7 * GB, 7 * GB]),
  };
  const otherVramSeries: MetricSeries = {
    ObjectType: 'host',
    ObjectID: 'host',
    Metric: 'other_vram_bytes',
    Points: mkPoints([GB, GB, GB, GB, GB, GB]),
  };
  // Buckets are left-aligned [TS, TS + 2000):
  // [end-12000, end-10000), [end-10000, end-8000), [end-8000, end-6000), [end-6000, end-4000), [end-4000, end-2000), [end-2000, end)
  // Switches inside [end-8000, end-6000) and [end-4000, end-2000) break before end-8000 and end-4000 into [20,25], [40,45], [70,75].
  const firstBreak = end - 7000;
  const secondBreak = end - 3000;
  const scope = { state: 'ok' as const, monitored_count: 1, supported_monitored_count: 1, total_count: 2, monitored_vram_bytes: 12 * GB, scope_changed_at: secondBreak };
  responses['/api/host'] = {
    ...host,
    GPUs: [{ ...host.GPUs[0], monitored: true }, { ...host.GPUs[1], monitored: false }],
    gpu_scope: scope,
  };
  responses['/api/telemetry/range'] = {
    ...history,
    GPUScope: scope,
    GPUScopeChangedAt: secondBreak,
    GPUScopeChanges: [firstBreak, secondBreak],
    Series: [
      series('generation_throughput', [18, 22]),
      series('memory_used_bytes', [13 * GB, 14 * GB], 'host', 'host'),
      gpuUtilSeries,
      gpuVramSeries,
      instVramSeries,
      otherVramSeries,
    ],
  };

  show();
  await waitFor(() => expect(Stream.all).toHaveLength(1));

  const segmentLengths = (d: string | null) =>
    (d ?? '').split('M').filter(Boolean).map(seg => 1 + (seg.match(/L/g) ?? []).length);
  const closeCount = (d: string | null) => (d?.match(/Z/g) ?? []).length;

  open('gpu');
  press('把显存加进大图对比');
  // Two intra-bucket switches split both GPU utilization and stacked VRAM into 3 equal 2-point segments.
  const gpuLine = () => $('.main[data-key="gpu"] [data-series="0"] .curve')!.getAttribute('d');
  const vramLine = () => $('.main[data-key="vram"] [data-series="0"] .curve')!.getAttribute('d');
  const vramArea = () => $('.main[data-key="vram"] [data-series="0"] .band')!.getAttribute('d');
  expect(segmentLengths(gpuLine())).toEqual([2, 2, 2]);
  expect(segmentLengths(vramLine())).toEqual([2, 2, 2]);
  expect(closeCount(vramArea())).toBe(3);

  // Live SSE sample arrives within maxGap (2500ms <= 3000ms) after last bucket, so only the new scope switch breaks the curve into 4 segments.
  const thirdBreak = end + 200;
  Stream.all[0].emit({
    TS: end + 500,
    Metrics: [
      { ObjectType: 'gpu', ObjectID: '0', Metric: 'utilization_pct', Value: 50, Missing: false },
      { ObjectType: 'gpu', ObjectID: '0', Metric: 'vram_used_bytes', Value: 6 * GB, Missing: false },
      { ObjectType: 'instance', ObjectID: '0', Metric: 'vram_bytes', Value: 5 * GB, Missing: false },
      { ObjectType: 'host', ObjectID: 'host', Metric: 'other_vram_bytes', Value: GB, Missing: false },
    ],
    Requests: null,
    Unavailable: null,
    GPUScope: { ...scope, scope_changed_at: thirdBreak },
  });
  Stream.all[0].emit({
    TS: end + 2500,
    Metrics: [
      { ObjectType: 'gpu', ObjectID: '0', Metric: 'utilization_pct', Value: 55, Missing: false },
      { ObjectType: 'gpu', ObjectID: '0', Metric: 'vram_used_bytes', Value: 6 * GB, Missing: false },
      { ObjectType: 'instance', ObjectID: '0', Metric: 'vram_bytes', Value: 5 * GB, Missing: false },
      { ObjectType: 'host', ObjectID: 'host', Metric: 'other_vram_bytes', Value: GB, Missing: false },
    ],
    Requests: null,
    Unavailable: null,
  });

  await waitFor(() => expect(segmentLengths(gpuLine())).toEqual([2, 2, 2, 2]));
  expect(segmentLengths(vramLine())).toEqual([2, 2, 2, 2]);
  expect(closeCount(vramArea())).toBe(4);
});

it('breaks left-aligned history buckets before the switched bucket including the last bucket, enforces half-open [StartTS, EndTS), and keeps SSE transitions distinct', () => {
  const mkModel = (opts: {
    endTS: number;
    initialEndTS?: number;
    points: { TS: number; Value: number }[];
    scopeChanges: number[];
    scopeChangedAt?: number;
  }) => dashboardModel({
    range: '15m',
    initialEndTS: opts.initialEndTS ?? opts.endTS,
    history: {
      StartTS: 1,
      EndTS: opts.endTS,
      StepMs: 2000,
      Latency: null,
      Requests: null,
      GPUScope: {
        state: 'ok',
        monitored_count: 1,
        supported_monitored_count: 1,
        total_count: 2,
        monitored_vram_bytes: 12 * GB,
        scope_changed_at: opts.scopeChangedAt,
      },
      GPUScopeChangedAt: opts.scopeChangedAt,
      GPUScopeChanges: opts.scopeChanges,
      Series: [{
        ObjectType: 'gpu',
        ObjectID: '0',
        Metric: 'utilization_pct',
        Points: opts.points.map(p => ({ TS: p.TS, Value: p.Value, Max: p.Value, Missing: false })),
      }],
    },
    instances: [],
    names: new Map(),
    frameworks: [],
    host: {
      ...host,
      GPUs: [{ ...host.GPUs[0], monitored: true }],
    } as never,
  });

  const splitSegments = (points: { ts: number; value: number | null }[]) => {
    const segs: number[][] = [[]];
    for (const p of points) {
      if (p.value === null) segs.push([]);
      else segs[segs.length - 1].push(p.ts);
    }
    return segs.filter(seg => seg.length > 0);
  };

  // 1. Canonical bucket example: StartTS=1, StepMs=2000, buckets 1(old), 2001(old), 4001(new), 6001(new), change at 5000.
  const midBucketModel = mkModel({
    endTS: 8001,
    points: [
      { TS: 1, Value: 10 },
      { TS: 2001, Value: 12 },
      { TS: 4001, Value: 40 },
      { TS: 6001, Value: 45 },
    ],
    scopeChanges: [5000],
  });
  const midSeries = midBucketModel.gpu('utilization_pct')[0];
  expect(splitSegments(midSeries.points)).toEqual([[1, 2001], [4001, 6001]]);
  // Points stay strictly sorted so readAt binary search resolves bucket 4001 accurately.
  for (let i = 1; i < midSeries.points.length; i++) {
    expect(midSeries.points[i].ts).toBeGreaterThan(midSeries.points[i - 1].ts);
  }
  expect(readAt(midSeries, 4001)).toEqual([{ ts: 4001, value: 40 }]);

  // 2. Switch inside the last bucket [6001, 8001) at 6500 still breaks between 4001 and 6001.
  const lastBucketModel = mkModel({
    endTS: 8001,
    points: [
      { TS: 1, Value: 10 },
      { TS: 2001, Value: 12 },
      { TS: 4001, Value: 14 },
      { TS: 6001, Value: 60 },
    ],
    scopeChanges: [6500],
  });
  expect(splitSegments(lastBucketModel.gpu('utilization_pct')[0].points)).toEqual([[1, 2001, 4001], [6001]]);

  // 3. Partial trailing bucket [6001, 7000) followed by live SSE point at 7500 with switch at 7200 breaks between 6001 and 7500.
  const sseAfterPartialBucket = mkModel({
    endTS: 7501,
    initialEndTS: 7000,
    points: [
      { TS: 1, Value: 10 },
      { TS: 2001, Value: 12 },
      { TS: 4001, Value: 14 },
      { TS: 6001, Value: 16 },
      { TS: 7500, Value: 50 },
    ],
    scopeChanges: [7200],
  });
  expect(splitSegments(sseAfterPartialBucket.gpu('utilization_pct')[0].points)).toEqual([[1, 2001, 4001, 6001], [7500]]);

  // 4. Half-open [StartTS, EndTS): a change timestamp equal to EndTS (8001) is outside the window.
  const exactEndModel = mkModel({
    endTS: 8001,
    points: [
      { TS: 1, Value: 10 },
      { TS: 2001, Value: 12 },
      { TS: 4001, Value: 14 },
      { TS: 6001, Value: 16 },
    ],
    scopeChanges: [8001],
    scopeChangedAt: 8001,
  });
  expect(exactEndModel.gpuScopeChanges).toEqual([]);
  expect(exactEndModel.gpuScopeChangedInWindow).toBe(false);
  expect(splitSegments(exactEndModel.gpu('utilization_pct')[0].points)).toEqual([[1, 2001, 4001, 6001]]);
});

it('displays VRAM usage on mixed NVIDIA + unsupported AMD hosts using supported_monitored_count', async () => {
  const mixedScope = {
    state: 'ok' as const,
    monitored_count: 2,
    supported_monitored_count: 1,
    total_count: 2,
    monitored_vram_bytes: 12 * GB,
  };
  responses['/api/host'] = {
    ...host,
    HasAvailableNVIDIA: true,
    GPUs: [
      { ...host.GPUs[0], Index: 0, Vendor: 'NVIDIA', Name: 'RTX 4080', StableID: 'GPU-nv-0', TelemetrySupported: true, monitored: true, TotalVRAMBytes: 12 * GB },
      {
        Index: 1,
        Vendor: 'AMD',
        Name: 'Radeon iGPU',
        DriverVersion: '',
        ComputeCap: '',
        TotalVRAMBytes: 0,
        UsedVRAMBytes: 0,
        FreeVRAMBytes: 0,
        UtilizationPct: null,
        PowerWatts: null,
        TempC: null,
        TelemetrySupported: false,
        UnsupportedReason: 'AMD 显卡的数据采集将在后续版本支持',
        Processes: null,
        StableID: 'pci-0000:08:00.0',
        monitored: true,
      },
    ],
    gpu_scope: mixedScope,
  };
  responses['/api/telemetry/range'] = {
    ...history,
    GPUScope: mixedScope,
    Series: [
      series('generation_throughput', [18, 22]),
      series('memory_used_bytes', [13 * GB, 14 * GB], 'host', 'host'),
      series('utilization_pct', [40, 55], 'GPU-nv-0', 'gpu'),
      series('vram_used_bytes', [5 * GB], 'GPU-nv-0', 'gpu'),
      series('vram_bytes', [4 * GB], '0', 'instance'),
      series('other_vram_bytes', [GB], 'host', 'host'),
    ],
  };

  show();
  await ready();
  expect(cap('vram').textContent).toContain('5.0 / 12 GB');
});

it('matches per-GPU curves strictly by StableID when present and ignores unmatched legacy index series', async () => {
  const stableGPUs = [
    { ...host.GPUs[0], Index: 0, Name: 'RTX 4090 A', StableID: 'GPU-uuid-alpha', monitored: true },
    { ...host.GPUs[1], Index: 1, Name: 'RTX 4090 B', StableID: 'GPU-uuid-beta', monitored: true },
  ];
  responses['/api/host'] = {
    ...host,
    GPUs: stableGPUs,
    gpu_scope: { state: 'ok', monitored_count: 2, total_count: 2, monitored_vram_bytes: 24 * GB },
  };
  responses['/api/telemetry/range'] = {
    ...history,
    GPUScope: { state: 'ok', monitored_count: 2, total_count: 2, monitored_vram_bytes: 24 * GB },
    Series: [
      series('generation_throughput', [18, 22]),
      series('memory_used_bytes', [13 * GB, 14 * GB], 'host', 'host'),
      // Valid StableID series for card 0 only:
      series('utilization_pct', [30, 50], 'GPU-uuid-alpha', 'gpu'),
      series('vram_used_bytes', [5 * GB], 'GPU-uuid-alpha', 'gpu'),
      // Legacy index series must NOT be attached to StableID-bearing cards:
      series('utilization_pct', [88, 92], '0', 'gpu'),
      series('utilization_pct', [77, 81], '1', 'gpu'),
      series('vram_used_bytes', [9 * GB], '1', 'gpu'),
    ],
  };

  show();
  await ready();

  const gpuRegion = open('gpu');
  expect(gpuRegion.textContent).toContain('GPU 0 · RTX 4090 A');
  expect(gpuRegion.textContent).not.toContain('RTX 4090 B');
  expect(gpuRegion.querySelector('[data-series="GPU-uuid-alpha"] path.curve')?.getAttribute('stroke')).toBeTruthy();
  expect(gpuRegion.querySelector('[data-series="0"]')).toBeNull();
  expect(gpuRegion.querySelector('[data-series="1"]')).toBeNull();

  // Only 1 of 2 monitored GPUs has a matched StableID vram_used_bytes series, so legacy index '1' must not complete the total.
  expect(cap('vram').textContent).toBe('显存不可用');

  // When both cards report by StableID, both curves render with distinct colors and VRAM sums accurately.
  responses['/api/telemetry/range'] = {
    ...(responses['/api/telemetry/range'] as RangeResponse),
    Series: [
      ...(responses['/api/telemetry/range'] as RangeResponse).Series!,
      series('utilization_pct', [45, 65], 'GPU-uuid-beta', 'gpu'),
      series('vram_used_bytes', [7 * GB], 'GPU-uuid-beta', 'gpu'),
    ],
  };
  fireEvent.click(screen.getByRole('button', { name: '1 小时' }));
  await waitFor(() => expect(gpuRegion.textContent).toContain('GPU 1 · RTX 4090 B'));
  const strokeA = gpuRegion.querySelector('[data-series="GPU-uuid-alpha"] path.curve')!.getAttribute('stroke');
  const strokeB = gpuRegion.querySelector('[data-series="GPU-uuid-beta"] path.curve')!.getAttribute('stroke');
  expect(strokeA).toBeTruthy();
  expect(strokeB).toBeTruthy();
  expect(strokeA).not.toBe(strokeB);
  expect(cap('vram').textContent).toContain('12.0 / 24 GB');
});

it('annotates mixed-framework KV cache scopes, vLLM step-based ITL, overflow lower bounds via SSE Latency, and Python launch arguments with a stop while starting', async () => {
  const mixedFrameworks = [
    { id: 'fw-llama', framework: 'llama.cpp', version: 'b13302' },
    { id: 'fw-vllm', framework: 'vllm', version: '0.29.0' },
    { id: 'fw-sglang', framework: 'sglang', version: '1.0.0' },
  ];
  const mixedInstances = [
    {
      ...instances[0],
      instance: {
        ...instances[0].instance,
        ID: 'inst-llama',
        Config: {
          ...instances[0].instance.Config,
          Name: 'llama-chat',
          FrameworkVersionID: 'fw-llama',
        },
      },
      status: { State: 'running', Reason: '', TailLogs: '' },
    },
    {
      ...instances[1],
      instance: {
        ...instances[1].instance,
        ID: 'inst-vllm',
        Config: {
          ...instances[1].instance.Config,
          Name: 'vllm-coder',
          FrameworkVersionID: 'fw-vllm',
          Args: [
            { flag: '--max-model-len', value: '32768' },
            { flag: '--tensor-parallel-size', value: '2' },
          ],
        },
      },
      status: { State: 'running', Reason: '', TailLogs: '' },
    },
    {
      ...instances[2],
      instance: {
        ...instances[2].instance,
        ID: 'inst-sg',
        Config: {
          ...instances[2].instance.Config,
          Name: 'sglang-boot',
          FrameworkVersionID: 'fw-sglang',
          Args: [
            { flag: '--context-length', value: '65536' },
            { flag: '--tp-size', value: '4' },
          ],
        },
      },
      status: { State: 'starting', Reason: '', TailLogs: '' },
    },
  ];
  responses['/api/frameworks'] = { frameworks: mixedFrameworks };
  responses['/api/instances'] = { instances: mixedInstances };
  responses['/api/telemetry/range'] = {
    ...history,
    Series: [
      series('generation_throughput', [20], 'inst-llama'),
      series('generation_throughput', [30], 'inst-vllm'),
      series('kv_ratio', [0.4], 'inst-llama'),
      series('kv_ratio', [0.65], 'inst-vllm'),
      ...machine,
    ],
    Latency: [
      {
        InstanceID: 'inst-vllm',
        TS: end - 60000,
        TTFTP50: 150,
        TTFTP95: 10000,
        ITLP50: 18,
        ITLP95: 500,
        TTFTNoQueue: false,
        TTFTP95LowerBound: true,
        ITLP95LowerBound: true,
      },
    ],
  };

  show();
  await waitFor(() => expect(Stream.all).toHaveLength(1));

  // 两种推理框架的 KV 缓存口径不同，图例和说明都要写清。
  const kv = open('kv_ratio');
  expect(key(kv, 'llama-chat').textContent).toContain('含提示缓存');
  expect(key(kv, 'vllm-coder').textContent).toContain('仅活跃请求');
  expect(kv.querySelector('.scope-note')?.textContent).toContain('口径差异');
  const itl = open('itl');
  expect(itl.querySelector('.scope-note')?.textContent).toContain('按解码步统计');
  expect(key(itl, 'vllm-coder').textContent).toContain('按步统计');

  Stream.all[0].emit({ TS: end + 2000, Metrics: null, Requests: null, Unavailable: null, Latency: [{
    InstanceID: 'inst-vllm', TS: end, TTFTP50: 160, TTFTP95: 12000, ITLP50: 20, ITLP95: 750, TTFTNoQueue: false, TTFTP95LowerBound: true, ITLP95LowerBound: true,
  }] });
  press('表格');
  const table = screen.getByRole('table', { name: 'token 间隔' }).textContent;
  for (const text of ['≥500', '≥750', '按步统计']) expect(table).toContain(text);

  await detail(within(row('vllm-coder')).getByRole('link'));
  expect(item('启动参数').textContent).toContain('上下文 32768 · 张量并行 2');
  await detail(within(row('sglang-boot')).getByRole('link'));
  expect(item('启动参数').textContent).toContain('上下文 65536 · 张量并行 4');

  // 还在加载时也能停止，这时没有请求会中断。
  await ask('sglang-boot', '停止');
  responses['/api/instances/inst-sg/stop'] = { ok: true };
  responses['/api/instances'] = { instances: mixedInstances.map(i => i.instance.ID === 'inst-sg' ? { ...i, status: { State: 'stopped', Reason: '', TailLogs: '' } } : i) };
  press('确认停止');
  await waitFor(() => expect(row('sglang-boot').textContent).toContain('已停止'));
});

it('does not prematurely cut GPU/VRAM curves on preference edit before a new sample cut exists in GPUScopeChanges', () => {
  const model = dashboardModel({
    range: '15m',
    initialEndTS: 8001,
    history: {
      StartTS: 1,
      EndTS: 8001,
      StepMs: 2000,
      Latency: null,
      Requests: null,
      GPUScope: {
        state: 'ok',
        monitored_count: 1,
        supported_monitored_count: 1,
        total_count: 2,
        monitored_vram_bytes: 12 * GB,
        prefs_changed_at: 6500,
        scope_changed_at: 0,
      },
      GPUScopeChangedAt: 0,
      GPUScopeChanges: [],
      Series: [{
        ObjectType: 'gpu',
        ObjectID: '0',
        Metric: 'utilization_pct',
        Points: [
          { TS: 1, Value: 10, Max: 10, Missing: false },
          { TS: 2001, Value: 12, Max: 12, Missing: false },
          { TS: 4001, Value: 14, Max: 14, Missing: false },
          { TS: 6001, Value: 16, Max: 16, Missing: false },
        ],
      }],
    },
    instances: [],
    names: new Map(),
    frameworks: [],
    host: {
      ...host,
      GPUs: [{ ...host.GPUs[0], monitored: true }],
      gpu_scope: {
        state: 'ok',
        monitored_count: 1,
        total_count: 2,
        monitored_vram_bytes: 12 * GB,
        prefs_changed_at: 6500,
        scope_changed_at: 6500,
      },
    } as never,
  });

  expect(model.gpuScopeChanges).toEqual([]);
  expect(model.gpuScopeChangedInWindow).toBe(false);
  expect(model.gpu('utilization_pct')[0].points.every(p => p.value !== null)).toBe(true);
});

it('starts asynchronously, polls until it is running, and keeps an immediate failure on the row', async () => {
  const stopped = { ...instances[2], status: { State: 'stopped', Reason: '', TailLogs: '' } }, as = (State: string, Reason = '') => ({ instances: [{ ...stopped, status: { State, Reason, TailLogs: '' } }] });
  responses['/api/instances'] = { instances: [stopped] };
  responses['/api/instances/2/start'] = { State: 'starting', Reason: '', TailLogs: '' };
  show();
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  vi.useFakeTimers();
  const click = (name: string) => act(async () => { press(name); await vi.advanceTimersByTimeAsync(0); });
  responses['/api/instances'] = as('starting');
  await click('启动 assistant');
  expect(fetchMock.mock.calls.map(([url]) => url)).toContain('/api/instances/2/start?async=1');
  expect(row('assistant').textContent).toContain('启动中');
  responses['/api/instances'] = as('running');
  // 途中一直有推送，也不能把下一次查询往后推。
  for (let i = 1; i <= 4; i++) {
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    Stream.all[0].emit(update(end + i * 500, 1));
  }
  expect(row('assistant').textContent).toContain('运行中');

  responses['/api/instances/2/stop'] = { ok: true };
  responses['/api/instances'] = { instances: [stopped] };
  await click('停止 assistant');
  await click('确认停止');
  responses['/api/instances/2/start'] = { State: 'failed', Reason: 'CUDA OOM during startup', TailLogs: '' };
  responses['/api/instances'] = as('failed', 'CUDA OOM during startup');
  await click('启动 assistant');
  expect(within(row('assistant')).getByRole('alert').textContent).toContain('CUDA OOM during startup');
  expect(row('assistant').classList.contains('bad')).toBe(true);
});

it('omits missing running-instance VRAM segments and includes their capacity in other', async () => {
  const twoRunning = instances.map((item, index) => index < 2 ? { ...item, status: { ...item.status, State: 'running' } } : item);
  responses['/api/instances'] = { instances: twoRunning };
  responses['/api/telemetry/range'] = { ...history, Series: history.Series?.filter(s => !(s.ObjectType === 'instance' && s.ObjectID === '1' && s.Metric === 'vram_bytes')) };
  show();
  await ready();
  expect(cap('vram').textContent).toContain('1/2 有数据');
  expect(cap('vram').querySelectorAll('.seg')).toHaveLength(1);
  expect([...cap('vram').querySelectorAll('.seg')].map(el => el.getAttribute('aria-label'))).toEqual(['chatbot，10.0 GB']);
  expect(cap('vram').textContent).not.toContain('demo');
  expect(cap('vram').textContent).toContain('12.0 / 24 GB');
});

it('keeps missing running instances in 24-hour coverage while excluding stopped instances', async () => {
  const state = instances.map((item, index) => ({ ...item, status: { ...item.status, State: index < 2 ? 'running' : 'stopped' } }));
  responses['/api/instances'] = { instances: state };
  show();
  await ready();
  press('24 小时');
  await waitFor(() => expect(screen.getByRole('button', { name: '24 小时' }).getAttribute('aria-pressed')).toBe('true'));
  expect($('.now .big .aside').textContent).toContain('1/2 个生产实例有数据');
});

it('keeps chart-title and point details pinned while total details stay live', async () => {
  responses['/api/telemetry/range'] = { ...history, Latency: [{ InstanceID: '0', TS: end - 2000, TTFTP50: 120, TTFTP95: 180, ITLP50: 20, ITLP95: 35, TTFTNoQueue: false }] };
  show();
  await ready();
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  press('定格');
  Stream.all[0]!.emit(update(end + 2000, 50));
  expect(total()).toBe('50');

  const title = await detail(document.querySelector('[data-tip="metric"][data-id="generation_throughput"]')!);
  expect(title.textContent).toContain('22');
  expect(title.textContent).toContain('定格于');

  const point = await detail(document.querySelector('[data-tip="point"][data-metric="ttft"]')!);
  expect(point.textContent).toContain('120');
  expect(point.textContent).toContain('定格于');

  const summary = await detail(document.querySelector('.now .big[data-tip="total"]')!);
  expect(summary.textContent).toContain('50');
});

it('fills the capacity bar up to what is used when a reading is missing', async () => {
  const twoRunning = instances.map((item, index) => index < 2 ? { ...item, status: { ...item.status, State: 'running' } } : item);
  responses['/api/instances'] = { instances: twoRunning };
  // 「其他」的读数和已用总量对不上时，以已用总量为准：12 GB 里 chatbot 占 10，剩下 2。
  const series = history.Series!.filter(s => !(s.ObjectType === 'instance' && s.ObjectID === '1' && s.Metric === 'vram_bytes'));
  responses['/api/telemetry/range'] = { ...history, Series: series.map(s => s.Metric === 'other_vram_bytes' ? { ...s, Points: s.Points.map(p => ({ ...p, Value: 6 * 1024 ** 3 })) } : s) };
  show();
  await ready();
  const grow = (el: Element | null) => Number((el as HTMLElement).style.flexGrow);
  expect(grow(cap('vram').querySelector('.seg')) + grow(cap('vram').querySelector('.other'))).toBeCloseTo(12, 1);
});

it('scales segments back to what is used when averaged readings add up to more', async () => {
  const series = history.Series!.map(s => s.ObjectType === 'instance' && s.ObjectID === '0' && s.Metric === 'vram_bytes' ? { ...s, Points: s.Points.map(p => ({ ...p, Value: 20 * 1024 ** 3 })) } : s);
  responses['/api/telemetry/range'] = { ...history, Series: series };
  show();
  await ready();
  const grow = (el: Element) => Number((el as HTMLElement).style.flexGrow);
  expect([...cap('vram').querySelectorAll('.seg, .other')].reduce((sum, el) => sum + grow(el), 0)).toBeCloseTo(12, 1);
  expect(cap('vram').querySelector('.seg')!.getAttribute('aria-label')).toBe('chatbot，20.0 GB');
});

it('does not count a stopped instance as part of the total', async () => {
  responses['/api/instances'] = { instances: instances.map((item, index) => ({ ...item, status: { ...item.status, State: index ? 'stopped' : 'running' } })) };
  const own = history.Series!.find(s => s.ObjectType === 'instance' && s.ObjectID === '0' && s.Metric === 'generation_throughput')!;
  responses['/api/telemetry/range'] = { ...history, Series: [...history.Series!.filter(s => !(s.ObjectID === '1' && s.Metric === 'generation_throughput')), { ...own, ObjectID: '1', Points: own.Points.map(p => ({ ...p, Value: 987 })) }] };
  show();
  await ready();
  press('24 小时');
  await waitFor(() => expect(screen.getByRole('button', { name: '24 小时' }).getAttribute('aria-pressed')).toBe('true'));
  fireEvent.click(document.querySelectorAll('.inst')[1]!);
  await waitFor(() => expect($('.now .big .aside').textContent).toContain('占'));
  expect($('.now .big .aside').textContent).not.toContain('987');
});

it('names a pinned point the way its chart does after a rename', async () => {
  responses['/api/telemetry/range'] = { ...history, Latency: [{ InstanceID: '0', TS: end - 2000, TTFTP50: 120, TTFTP95: 180, ITLP50: 20, ITLP95: 35, TTFTNoQueue: false }] };
  show();
  await ready();
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  press('定格');
  const name = (await detail(document.querySelector('[data-tip="point"][data-metric="ttft"]')!)).textContent!;
  responses['/api/instances'] = { instances: instances.map((item, index) => index ? item : { ...item, instance: { ...item.instance, DisplayName: '改过的名字' } }) };
  Stream.all[0]!.emit(update(end + 16000, 50));
  await waitFor(() => expect($('.inst').textContent).toContain('改过的名字'));
  expect((await detail(document.querySelector('[data-tip="point"][data-metric="ttft"]')!)).textContent).toBe(name);
});

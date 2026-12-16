import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DashboardPage } from '../../src/pages/dashboard/DashboardPage';
import { chartGroups } from '../../src/charts/catalog';
import { instanceColor, timeLabel } from '../../src/charts';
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
    '/api/settings/dashboard-charts': { hidden: [] },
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
const region = (name: string) => screen.getByRole('region', { name });
const table = () => screen.getByRole('table', { name: '生产实例' });
const row = (name: string) => within(table()).getByText(name).closest('tr')!;

it('renders five unit-bearing cards, real instance data, load ratios and separate GPU curves in D order', async () => {
  const { container } = render(<DashboardPage />);
  await screen.findByText('总生成吞吐 tok/s');
  expect(screen.getByRole('button', { name: '15 分钟' }).getAttribute('aria-pressed')).toBe('true');
  expect([...container.querySelectorAll('.hero h3')].map(e => e.textContent)).toEqual([
    '总生成吞吐 tok/s', '提示处理吞吐 tok/s', '处理中 / 排队 个', '显存 GB', '内存 GB',
  ]);
  expect(container.querySelector('.hero')?.textContent).toContain('22');
  expect([...container.querySelectorAll('h2')].map(e => e.textContent)).toEqual(['吞吐', '负载', '延迟', '资源']);
  for (const state of ['运行中', '启动中', '已停止', '失败']) expect(within(table()).getByText(state)).toBeTruthy();
  for (const text of ['llama.cpp b123', 'q0.gguf', '127.0.0.1:8200']) expect(row('chatbot').textContent).toContain(text);
  expect(row('chatbot').querySelectorAll('.spark')).toHaveLength(0);
  expect(row('chatbot').querySelector('[data-metric="generation_throughput"]')?.textContent).toBe('22');
  expect(row('chatbot').querySelector('[data-metric="prompt_throughput"]')?.textContent).toBe('20');
  const speed = row('chatbot').querySelector('[data-metric="generation_speed"]')!;
  expect(speed.textContent).toBe('18');
  expect(speed.getAttribute('title')).toBe(`区间统计（平均生成速度）：${timeLabel(end - 4000, '15m')} 至 ${timeLabel(end - 2000, '15m')}`);
  expect(container.querySelectorAll('.end-label')).toHaveLength(0);
  expect(region('生成吞吐').querySelector('.legend')?.textContent).toContain('chatbot');
  expect(region('GPU 利用率').textContent).toContain('card0');
  expect(region('GPU 利用率').textContent).toContain('card1');
  fireEvent.click(within(region('KV 缓存占用')).getByRole('button'));
  expect(within(region('KV 缓存占用')).getByRole('table').textContent).toContain('49');
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  expect(Stream.all[0].url).toContain(`since=${end - 1}`);
  // Live SSE sample after initialEndTS is labeled as raw sample, distinct from initial 15m 2s bucket.
  Stream.all[0].emit({ TS: end + 2000, Metrics: [
    { ObjectID: '0', ObjectType: 'instance', Metric: 'generation_speed', Missing: false, Value: 24 },
  ] });
  expect(speed.textContent).toBe('24');
  expect(speed.getAttribute('title')).toBe(`最近采样时间：${timeLabel(end + 2000, '15m')}`);
});

it('focuses by click or keyboard without expanding rows, keeps failure reasons inline, and exposes quick control popover', async () => {
  const navigate = vi.fn();
  const { container } = render(<DashboardPage onNavigate={navigate} />);
  await screen.findByText('总生成吞吐 tok/s');
  const curve = (id: string) => region('生成吞吐').querySelector(`[data-series="${id}"]`)!;
  const stroke = curve('0').querySelector('path')!.getAttribute('stroke');
  expect(row('chatbot').querySelector<HTMLElement>('.key')?.style.color).toBe(stroke);
  expect(screen.getByRole('button', { name: 'chatbot' }).querySelector<HTMLElement>('.key')?.style.color).toBe(stroke);
  expect(region('生成吞吐').querySelector<HTMLElement>('.legend .key')?.style.color).toBe(stroke);
  expect(region('内存').querySelector('.stack-fill')?.getAttribute('fill')).toBe(stroke);
  expect(region('显存').querySelector('.stack-fill')?.getAttribute('fill')).toBe(stroke);
  expect(container.querySelector('.hero .memory rect')?.getAttribute('fill')).toBe(stroke);

  // Failed instance reason is visible inline directly in the row without clicking or hovering.
  expect(within(row('writer')).getByText(/port unavailable/)).toBeTruthy();

  // Clicking or pressing Enter on a row only focuses/highlights the curve and does not insert an expanded <tr>.
  fireEvent.keyDown(row('chatbot'), { key: 'Enter' });
  expect(table().querySelector('tr.expanded')).toBeNull();
  expect(curve('2').classList.contains('dim')).toBe(true);
  expect(curve('0').classList.contains('dim')).toBe(false);
  expect(container.innerHTML).not.toMatch(/never-display|test-permanent|test-session|private\/secret/);

  // Escape clears curve focus.
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(curve('2').classList.contains('dim')).toBe(false);

  // Filtering hides assistant curve while keeping chatbot color stable.
  fireEvent.click(screen.getByRole('button', { name: 'assistant' }));
  expect(curve('2')).toBeNull();
  expect(curve('0').querySelector('path')!.getAttribute('stroke')).toBe(stroke);

  // Quick-control popover opens via row action trigger without freezing sampling.
  fireEvent.click(within(row('chatbot')).getByRole('button', { name: 'chatbot 快捷控制' }));
  const quickDialog = await screen.findByRole('dialog', { name: 'chatbot 快捷控制' });
  expect(quickDialog.textContent).toContain('上下文 16384');
  expect(quickDialog.textContent).toContain('开机自启');
  expect(quickDialog.innerHTML).not.toMatch(/never-display|test-permanent|test-session|private\/secret/);
  expect(within(quickDialog).getByRole('button', { name: '重启' })).toBeTruthy();

  fireEvent.click(within(quickDialog).getByRole('link', { name: '详情' }));
  expect(navigate).toHaveBeenCalledWith('/instances/0');

  fireEvent.click(within(row('chatbot')).getByRole('button', { name: 'chatbot 快捷控制' }));
  const quickDialog2 = await screen.findByRole('dialog', { name: 'chatbot 快捷控制' });
  responses['/api/instances/0/stop'] = { ok: true };
  responses['/api/instances'] = { instances: [{ ...instances[0], status: { State: 'stopped' } }] };
  fireEvent.click(within(quickDialog2).getByRole('button', { name: '停止' }));
  await within(quickDialog2).findByRole('button', { name: '启动' });
  expect(fetchMock.mock.calls.map(([url]) => url)).toContain('/api/instances/0/stop');
  expect(row('chatbot').textContent).toContain('已停止');
});

function update(ts: number, value: number | null) {
  return { TS: ts, Metrics: [{ ObjectID: '0', ObjectType: 'instance', Metric: 'generation_throughput',
    Value: value, Missing: value === null }], Requests: null, Unavailable: null };
}
const total = () => screen.getByText('总生成吞吐 tok/s').parentElement!.querySelector('.big')!.textContent;

it('keeps live samples while hovering, catches up on leave, and closes tickets for all historical ranges', async () => {
  render(<DashboardPage />);
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  const live = Stream.all[0];
  act(() => live.onopen());
  const plot = within(region('生成吞吐')).getByRole('img');
  fireEvent.mouseMove(plot, { clientX: 230 });
  expect(screen.getByRole('status').textContent).toBe('已暂停');
  live.emit(update(end + 2000, 50));
  live.emit(update(end + 4000, 62));
  expect(total()).toBe('22');
  fireEvent.mouseLeave(plot);
  expect(total()).toBe('62');
  expect(screen.getByRole('status').textContent).toBe('实时');
  fireEvent.click(within(region('生成吞吐')).getByRole('button'));
  expect(region('生成吞吐').textContent).toContain('50');
  live.emit(update(end + 6000, null));
  expect(total()).toBe('不可用');
  fireEvent.click(screen.getByRole('button', { name: '1 小时' }));
  await waitFor(() => expect(Stream.all).toHaveLength(2));
  expect(live.close).toHaveBeenCalledOnce();
  Stream.all[1].emit(update(end + 1000, 44));
  expect(total()).toBe('44');
  responses['/api/telemetry/range'] = { ...history, Series: [...history.Series!, series('generation_throughput', [50, null], 'removed')] };
  for (const [name, range] of [['24 小时', '24h'], ['7 天', '7d'], ['30 天', '30d']]) {
    fireEvent.click(screen.getByRole('button', { name }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('历史'));
    expect(fetchMock.mock.calls.some(([path]) => path.startsWith(`/api/telemetry/range?range=${range}&max_points=`))).toBe(true);
    expect(region('生成吞吐').textContent).toContain('assistant');
    expect(region('生成吞吐').textContent).toContain('removed');
  }
  expect(Stream.all).toHaveLength(2);
  expect(Stream.all[1].close).toHaveBeenCalledOnce();
  Stream.all[1].emit(update(end + 2000, 80));
  expect(total()).toBe('22');
});

it('keeps the same plot mounted during a range change, morphs its curve and ignores late ranges', async () => {
  const samples = (value: number) => ({ ...history, Series: [series('generation_throughput', [10, value])] });
  responses['/api/telemetry/range'] = samples(22);
  render(<DashboardPage />);
  await screen.findByText('总生成吞吐 tok/s');
  const plot = () => within(region('生成吞吐')).getByRole('img');
  const original = plot();
  const path = original.querySelector('path.ln')!;
  const before = path.getAttribute('d');
  vi.spyOn(original.parentElement!, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 560, 164));
  vi.useFakeTimers();
  let finish!: (data: RangeResponse) => void;
  responses['/api/telemetry/range'] = new Promise<RangeResponse>(resolve => { finish = resolve; });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '1 小时' })); });
  expect(plot()).toBe(original);
  expect(path.getAttribute('d')).toBe(before);
  await act(async () => {
    finish({ ...samples(5), StartTS: end - 3600000 });
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(total()).toBe('5');
  expect(plot().querySelector('path.ln')).toBe(path);
  expect(path.getAttribute('d')).toContain('C');
  await act(async () => { await vi.advanceTimersByTimeAsync(260); });
  expect(path.getAttribute('d')).not.toContain('C');
  expect(path.getAttribute('d')).not.toBe(before);

  responses['/api/telemetry/range'] = new Promise<RangeResponse>(resolve => { finish = resolve; });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '24 小时' })); });
  responses['/api/telemetry/range'] = samples(80);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '7 天' })); });
  await act(async () => { finish(samples(66)); await vi.advanceTimersByTimeAsync(0); });
  expect(total()).toBe('80');
  expect(plot()).toBe(original);
});

it('applies a stop during a range change immediately and ignores the range request’s older instance list', async () => {
  render(<DashboardPage />);
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  let finish!: (data: RangeResponse) => void;
  responses['/api/telemetry/range'] = new Promise<RangeResponse>(resolve => { finish = resolve; });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '1 小时' })); });
  fireEvent.click(within(row('chatbot')).getByRole('button', { name: 'chatbot 快捷控制' }));
  const quickDialog = await screen.findByRole('dialog', { name: 'chatbot 快捷控制' });
  responses['/api/instances/0/stop'] = { ok: true };
  responses['/api/instances'] = { instances: [{ ...instances[0], status: { State: 'stopped' } }] };
  fireEvent.click(within(quickDialog).getByRole('button', { name: '停止' }));
  await waitFor(() => expect(row('chatbot').textContent).toContain('已停止'));
  finish({ ...history, StartTS: end - 3600000 });
  await waitFor(() => expect(Stream.all).toHaveLength(2));
  expect(row('chatbot').textContent).toContain('已停止');
  expect(within(quickDialog).getByRole('button', { name: '启动' })).toBeTruthy();
});

it('resumes live updates after hovering the old plot while loading an empty range', async () => {
  render(<DashboardPage />);
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  let finish!: (data: RangeResponse) => void;
  responses['/api/telemetry/range'] = new Promise<RangeResponse>(resolve => { finish = resolve; });
  fireEvent.click(screen.getByRole('button', { name: '1 小时' }));
  fireEvent.mouseMove(within(region('生成吞吐')).getByRole('img'), { clientX: 230 });
  finish({ ...history, StartTS: end - 3600000, Series: [] });
  await waitFor(() => expect(Stream.all).toHaveLength(2));
  expect(within(region('生成吞吐')).queryByRole('img')).toBeNull();
  act(() => Stream.all[1].onopen());
  expect(screen.getByRole('status').textContent).toBe('实时');
  Stream.all[1].emit(update(end + 2000, 44));
  expect(total()).toBe('44');
});

it('clears the resource hover pause when a range fails to load', async () => {
  const { container } = render(<DashboardPage />);
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  let fail!: () => void;
  responses['/api/telemetry/range'] = new Promise((_, reject) => { fail = () => reject(new Error('range failed')); });
  fireEvent.click(screen.getByRole('button', { name: '1 小时' }));
  fireEvent.mouseEnter(container.querySelector('.hero .memory')!);
  await screen.findByRole('tooltip');
  fail();
  await screen.findByRole('alert');
  expect(screen.getByRole('status').textContent).not.toBe('已暂停');
  responses['/api/telemetry/range'] = history;
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(Stream.all).toHaveLength(2));
  expect(screen.queryByRole('tooltip')).toBeNull();
  Stream.all[1].emit(update(end + 2000, 77));
  expect(total()).toBe('77');
});

it('pauses on resource cards and balances even rounded estimates against measured memory and VRAM', async () => {
  render(<DashboardPage />);
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  for (const kind of ['显存', '内存']) {
    const card = within(screen.getByText('总生成吞吐 tok/s').closest<HTMLElement>('.hero')!).getByText(`${kind} GB`).closest('section')!;
    fireEvent.mouseEnter(card);
    const pop = await screen.findByRole('tooltip');
    const row = (await within(pop).findByText('chatbot', { selector: 'li span' })).closest('li')!;
    expect(row.querySelector<HTMLElement>('.key')?.style.color).toBe(pop.querySelector('rect')?.getAttribute('fill'));
    expect(row.querySelector<HTMLElement>('.key')?.style.color).toBe(
      screen.getByRole('button', { name: 'chatbot' }).querySelector<HTMLElement>('.key')?.style.color);
    const pieces = [...row.querySelectorAll('em')].map(el => el.textContent!);
    expect(pieces.slice(0, 2).every(s => s.startsWith('≈'))).toBe(true);
    expect(pieces.reduce((sum, n) => sum + parseFloat(n.replace('≈', '')), 0)).toBeCloseTo(10, 8);
    expect(row.querySelector('b')!.textContent).toBe('10 GB');
    for (const name of ['其他开销', '模型权重', 'KV 缓存', '其他进程', '空闲']) expect(pop.textContent).toContain(name);
    if (kind === '内存') {
      for (const text of ['可用', '系统缓存', 'swap', '1 / 12 GB']) expect(pop.textContent).toContain(text);
    } else {
      expect(pop.textContent).toContain('12 GB');
      Stream.all[0].emit(update(end + 2000, 37));
      expect(total()).toBe('22');
    }
    expect(screen.getByRole('status').textContent).toBe('已暂停');
    fireEvent.mouseLeave(card);
    await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
    expect(total()).toBe('37');
  }
});

it('keeps the hover bridge to the resource breakdown with reduced motion', async () => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)' }));
  const { container } = render(<DashboardPage />);
  await screen.findByText('总生成吞吐 tok/s');
  const card = container.querySelector('.hero .memory')!;
  fireEvent.mouseEnter(card);
  const pop = await screen.findByRole('tooltip');
  vi.useFakeTimers();
  fireEvent.mouseLeave(card);
  act(() => { vi.advanceTimersByTime(50); });
  expect(screen.getByRole('tooltip')).toBe(pop);
  fireEvent.mouseEnter(pop);
  act(() => { vi.advanceTimersByTime(100); });
  expect(screen.getByRole('tooltip')).toBe(pop);
  fireEvent.mouseLeave(pop);
  act(() => { vi.advanceTimersByTime(85); });
  expect(screen.queryByRole('tooltip')).toBeNull();
});

it('keeps whole-machine readings without instances, offers takeover and never plots GPU zeros without NVIDIA', async () => {
  responses['/api/instances'] = { instances: [] };
  responses['/api/frameworks'] = { frameworks: null };
  responses['/api/host'] = { ...host, GPUs: null, HasAvailableNVIDIA: false };
  responses['/api/telemetry/range'] = { ...history, Series: machine };
  const { container } = render(<DashboardPage />);
  await screen.findByText('总生成吞吐 tok/s');
  expect(screen.getByRole('link', { name: /接管/ }).getAttribute('href')).toBe('/takeover');
  const cards = container.querySelectorAll('.hero .tile');
  expect(cards[3].textContent).toBe('显存 GB不可用');
  expect(cards[4].textContent).toContain('14');
  for (const title of ['显存', 'GPU 利用率', '功耗', '温度']) {
    expect(region(title).textContent).toContain('不可用');
    expect(within(region(title)).queryByRole('img')).toBeNull();
  }
  expect(within(region('内存')).getByRole('img')).toBeTruthy();
  expect(within(region('CPU 占用')).getByRole('img')).toBeTruthy();
});

it('resolves deleted instance names from detail without adding them back to the managed list', async () => {
  responses['/api/instances/archive-id'] = { instance: { ID: 'archive-id', Config: { Name: 'archived-model' }, DeletedAt: end - 2000 } };
  responses['/api/telemetry/range'] = { ...history, Series: [series('generation_throughput', [10, null], 'archive-id')] };
  render(<DashboardPage />);
  await screen.findByText('总生成吞吐 tok/s');
  expect(region('生成吞吐').textContent).toContain('archived-model');
  expect(table().textContent).not.toContain('archived-model');
});

it('unfreezes when the active plot is replaced by a table or a new time range', async () => {
  render(<DashboardPage />);
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  act(() => Stream.all[0].onopen());
  const chart = within(region('生成吞吐'));
  fireEvent.mouseMove(chart.getByRole('img'), { clientX: 240 });
  fireEvent.click(chart.getByRole('button'));
  expect(screen.getByRole('status').textContent).toBe('实时');
  fireEvent.mouseMove(within(region('提示处理吞吐')).getByRole('img'), { clientX: 280 });
  fireEvent.click(screen.getByRole('button', { name: '1 小时' }));
  await waitFor(() => expect(Stream.all).toHaveLength(2));
  Stream.all[1].emit(update(end + 2000, 50));
  expect(total()).toBe('50');
});

it('refreshes starting instances while live and never reports partial missing throughput as idle zero', async () => {
  responses['/api/telemetry/range'] = { ...history, Series: [series('generation_throughput', [0]),
    series('generation_throughput', [null], '1')] };
  responses['/api/instances'] = { instances: instances.slice(0, 2) };
  render(<DashboardPage />);
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  expect(total()).toBe('0');
  responses['/api/instances'] = { instances: [instances[0], { ...instances[1], status: { State: 'running' } }] };
  const event = update(end + 16000, 0);
  event.Metrics.push({ ...event.Metrics[0], ObjectID: '1', Value: null, Missing: true });
  Stream.all[0].emit(event);
  await waitFor(() => expect(row('demo').textContent).toContain('运行中'));
  expect(total()).toBe('不可用');
});

it('renders numeric throughput without table sparklines and syncs crosshairs across plots on hover', async () => {
  const { container } = render(<DashboardPage />);
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  expect(table().querySelectorAll('.spark')).toHaveLength(0);
  const plot = within(region('生成吞吐')).getByRole('img');
  fireEvent.mouseMove(plot, { clientX: 230 });
  expect(screen.getByRole('status').textContent).toBe('已暂停');
  expect(container.querySelectorAll('.chart .crosshair').length).toBeGreaterThan(1);
  Stream.all[0].emit(update(end + 2000, 26));
  expect(total()).toBe('22');
  fireEvent.mouseLeave(plot);
  expect(total()).toBe('26');
});

it('marks current TTFT unavailable when LatencyUnavailable is set while keeping historical scatter and latency notice', async () => {
  responses['/api/telemetry/range'] = {
    ...history,
    Requests: [{
      InstanceID: '0', InvocationID: 'inv-1', TaskID: 1, FinishedTS: end - 10000,
      TTFTMs: 128, ITLMs: 14, EvalMs: 320, TTFTNoQueue: false, PromptTokens: 40, PredictedTokens: 20,
    }],
    LatencyUnavailable: { '0': true },
  };
  render(<DashboardPage />);
  await waitFor(() => expect(Stream.all).toHaveLength(1));

  expect(row('chatbot').querySelector('[data-metric="ttft"]')?.textContent).toBe('不可用');
  expect(region('首 token 延迟').querySelectorAll('circle.request')).toHaveLength(1);
  for (const title of ['首 token 延迟', 'token 间隔']) {
    expect(region(title).querySelector('circle.request')?.getAttribute('stroke')).toBe(
      row('chatbot').querySelector<HTMLElement>('.key')?.style.color);
  }
  expect(row('chatbot').querySelector('[data-metric="generation_speed"]')?.textContent).toBe('18');
  expect(screen.getByText(/当前延迟日志暂不可解析（chatbot）/)).toBeTruthy();

  Stream.all[0].emit({ ...update(end + 2000, 11), LatencyUnavailable: { '0': true } });
  Stream.all[0].emit(update(end + 4000, 12));
  Stream.all[0].emit({ ...update(end + 6000, 13), LatencyUnavailable: null });
  expect(row('chatbot').querySelector('[data-metric="ttft"]')?.textContent).toBe('不可用');
  Stream.all[0].emit({ ...update(end + 8000, 14), LatencyUnavailable: {} });
  expect(row('chatbot').querySelector('[data-metric="ttft"]')?.textContent).toBe('128');
  expect(screen.queryByText(/当前延迟日志暂不可解析/)).toBeNull();
});

it('restores only the instances missing from the next latency snapshot', async () => {
  responses['/api/instances'] = { instances: instances.slice(0, 2).map(item => ({ ...item, status: { State: 'running' } })) };
  responses['/api/telemetry/range'] = { ...history, Requests: ['0', '1'].map(InstanceID => ({
    InstanceID, FinishedTS: end - 1000, TTFTMs: 123, ITLMs: 14,
  })) };
  render(<DashboardPage />);
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  const latency = (name: string) => row(name).querySelector('[data-metric="ttft"]')?.textContent;
  Stream.all[0].emit({ ...update(end + 2000, 10), LatencyUnavailable: { '0': true, '1': true } });
  expect(latency('chatbot')).toBe('不可用');
  expect(latency('demo')).toBe('不可用');
  Stream.all[0].emit({ ...update(end + 4000, 12), LatencyUnavailable: { '1': true } });
  expect(latency('chatbot')).toBe('123');
  expect(latency('demo')).toBe('不可用');
  expect(screen.getByText(/当前延迟日志暂不可解析（demo）/)).toBeTruthy();
});

it('automatically retries api.host when initial HostSnapshot is unready and updates dashboard hardware capacity', async () => {
  vi.useFakeTimers();
  let hostCalls = 0;
  const unreadyHost = {
    Ready: false,
    ProbedAt: '0001-01-01T00:00:00Z',
    Memory: { TotalBytes: 0, AvailableBytes: 0, CachedBytes: 0, SwapTotalBytes: 0, SwapUsedBytes: 0 },
    HasAvailableNVIDIA: false,
    GPUs: null,
  };
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const url = new URL(input, location.href);
    if (url.pathname === '/api/host') {
      hostCalls++;
      return Response.json(hostCalls < 3 ? unreadyHost : host);
    }
    const result = responses[url.pathname];
    if (!result) throw Error(url.pathname);
    return Response.json(result, { headers: { 'X-Next-CSRF-Token': 'next' } });
  }));

  const { container, unmount } = render(<DashboardPage />);
  await vi.waitFor(() => expect(screen.getByText('总生成吞吐 tok/s')).toBeTruthy());
  expect(hostCalls).toBe(1);
  expect(container.querySelectorAll('.hero .tile')[3].textContent).toContain('不可用');

  // First retry at 1.5s is still unready.
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(hostCalls).toBe(2);

  // Second retry at 3.0s returns ready host snapshot and stops polling.
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  expect(hostCalls).toBe(3);
  await vi.waitFor(() => expect(container.querySelectorAll('.hero .tile')[3].textContent).toContain('24'));

  // No further retries once Ready.
  await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
  expect(hostCalls).toBe(3);
  unmount();
});

it('displays estimate-unavailable breakdown without misleading ≈0 when Weights and KV are unestimated', async () => {
  const unestimated = {
    MeasuredBytes: 10 * GB,
    Weights: { Bytes: 0, Estimated: false },
    KV: { Bytes: 0, Estimated: false },
    OtherOverheadBytes: 10 * GB,
  };
  responses['/api/telemetry/breakdown'] = {
    ...breakdown,
    Instances: [{ InstanceID: '0', VRAM: unestimated, Memory: unestimated }],
  };
  render(<DashboardPage />);
  await waitFor(() => expect(Stream.all).toHaveLength(1));

  const card = within(screen.getByText('总生成吞吐 tok/s').closest<HTMLElement>('.hero')!).getByText('显存 GB').closest('section')!;
  fireEvent.mouseEnter(card);
  const pop = await screen.findByRole('tooltip');
  const itemRow = (await within(pop).findByText('chatbot', { selector: 'li span' })).closest('li')!;
  expect(itemRow.textContent).toContain('估算不可用');
  expect(itemRow.textContent).toContain('其他开销 10');
  expect(itemRow.textContent).not.toContain('≈0');
});

it('keeps measured resource segments when filtering instance lines and dims other segments on focus', async () => {
  const { container } = render(<DashboardPage />);
  await screen.findByText('总生成吞吐 tok/s');
  const bar = container.querySelector('.hero .memory .segbar')!;
  expect(bar.querySelectorAll('rect')).toHaveLength(2);
  fireEvent.click(row('chatbot'));
  expect(bar.querySelectorAll('.dim')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'chatbot' }));
  expect(bar.querySelectorAll('rect')).toHaveLength(2);
  expect(bar.querySelector('rect')?.getAttribute('width')).toBe('31.25%');
  expect(region('内存').textContent).not.toContain('chatbot');
});


it('uses only the latest completed request in the window, then waits for the first valid result', async () => {
  const request = { InstanceID: '0', FinishedTS: end - 6000, PredictedTokens: 32, EvalMs: 400 };
  responses['/api/telemetry/range'] = { ...history,
    Series: [series('generation_speed', [null, null]), series('requests_processing', [1])],
    Requests: [
      { ...request, FinishedTS: start - 1 }, { ...request, FinishedTS: end - 8000, EvalMs: 100 }, request,
      { ...request, FinishedTS: end - 5000, EvalMs: 0 }, { ...request, FinishedTS: end - 4000, PredictedTokens: 0 },
      { ...request, FinishedTS: end - 3000, EvalMs: null }, { ...request, FinishedTS: end - 2000, InstanceID: '1' },
    ],
  };
  render(<DashboardPage />);
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  const speed = () => row('chatbot').querySelector<HTMLElement>('[data-metric="generation_speed"]')!;
  expect(speed().textContent).toBe('80');
  expect(speed().getAttribute('title')).toContain('来自最近完成请求');
  const processing = (ts: number, Value: number) => ({ TS: ts, Metrics: [
    { ObjectID: '0', ObjectType: 'instance', Metric: 'requests_processing', Missing: false, Value },
  ] });
  Stream.all[0].emit(processing(end + 900000, 1));
  expect(speed().textContent).toBe('等待请求完成');
  expect(speed().title).toBe('');
  Stream.all[0].emit(processing(end + 902000, 0));
  expect(speed().textContent).toBe('不可用');
});

it('distinguishes the initial 1h speed interval from subsequent raw samples', async () => {
  render(<DashboardPage />);
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  const bucket = series('generation_speed', [42]);
  bucket.Points[0].TS = end - 6000;
  responses['/api/telemetry/range'] = { ...history, StartTS: end - 3600000, StepMs: 6000, Series: [bucket] };
  fireEvent.click(screen.getByRole('button', { name: '1 小时' }));
  await waitFor(() => expect(Stream.all).toHaveLength(2));
  const speed = () => row('chatbot').querySelector<HTMLElement>('[data-metric="generation_speed"]')!;
  const interval = `区间统计（平均生成速度）：${timeLabel(end - 6000, '1h')} 至 ${timeLabel(end, '1h')}`;
  expect(speed().title).toBe(interval);
  Stream.all[1].emit(update(end + 2000, 5));
  expect(speed().title).toBe(interval);
  Stream.all[1].emit({ TS: end + 4000, Metrics: [
    { ObjectID: '0', ObjectType: 'instance', Metric: 'generation_speed', Missing: false, Value: 47 },
  ] });
  expect(speed().textContent).toBe('47');
  expect(speed().title).toBe(`最近采样时间：${timeLabel(end + 4000, '1h')}`);
});

it('labels historical speed averages by interval and never treats processing averages as live requests', async () => {
  render(<DashboardPage />);
  await screen.findByText('总生成吞吐 tok/s');
  const speed = () => row('chatbot').querySelector<HTMLElement>('[data-metric="generation_speed"]')!;
  responses['/api/telemetry/range'] = { ...history, StepMs: 60000, Series: [series('requests_processing', [.5])] };
  fireEvent.click(screen.getByRole('button', { name: '24 小时' }));
  await waitFor(() => expect(speed().textContent).toBe('不可用'));
  const bucket = series('generation_speed', [42]);
  bucket.Points[0].TS = end - 120000;
  responses['/api/telemetry/range'] = { ...history, StepMs: 60000, Series: [bucket] };
  fireEvent.click(screen.getByRole('button', { name: '7 天' }));
  await waitFor(() => expect(speed().textContent).toBe('42'));
  expect(speed().title).toContain('区间统计');
  expect(speed().title).toContain('平均生成速度');
  expect(speed().title).toContain(timeLabel(end - 120000, '7d'));
  expect(speed().title).toContain(timeLabel(end - 60000, '7d'));
  expect(speed().title).not.toContain('采样时间');
});

it('omits empty chart groups and latency alerts, and offers settings when all charts are hidden', async () => {
  responses['/api/settings/dashboard-charts'] = { hidden: ['ttft', 'itl', 'generation_throughput'] };
  responses['/api/telemetry/range'] = { ...history, LatencyUnavailable: { '0': true } };
  const first = render(<DashboardPage />);
  await screen.findByRole('region', { name: '提示处理吞吐' });
  expect(first.container.querySelectorAll('.grid')).toHaveLength(3);
  expect(screen.queryByRole('heading', { name: '延迟' })).toBeNull();
  expect(screen.queryByText(/当前延迟日志暂不可解析/)).toBeNull();
  expect(screen.queryByRole('region', { name: '生成吞吐' })).toBeNull();
  first.unmount();
  const hidden = chartGroups.flatMap(group => group.charts.map(chart => chart.id));
  responses['/api/settings/dashboard-charts'] = { hidden };
  const onNavigate = vi.fn();
  const second = render(<DashboardPage onNavigate={onNavigate} />);
  const link = await screen.findByRole('link', { name: '前往设置页' });
  expect(second.container.querySelectorAll('.grid, h2')).toHaveLength(0);
  expect(table().textContent).toContain('chatbot');
  fireEvent.click(link);
  expect(onNavigate).toHaveBeenCalledWith('/settings');
});

it('still renders all charts when the chart preference service fails', async () => {
  delete responses['/api/settings/dashboard-charts'];
  const { container } = render(<DashboardPage />);
  await screen.findByRole('region', { name: '温度' });
  expect(container.querySelectorAll('.grid .chart-card')).toHaveLength(13);
  expect(screen.queryByRole('alert')).toBeNull();
});


it('keeps the same instance color when a longer range adds an earlier archived ID with the same preferred slot', async () => {
  render(<DashboardPage />);
  await screen.findByRole('table', { name: '生产实例' });
  const dot = () => row('chatbot').querySelector<HTMLElement>('.key')!.style.color;
  const before = dot();
  const earlier = Array.from({ length: 100 }, (_, i) => `!archive-${i}`).find(id => instanceColor(id) === before)!;
  responses['/api/telemetry/range'] = { ...history, Series: [...history.Series!, series('generation_throughput', [40], earlier)] };
  fireEvent.click(screen.getByRole('button', { name: '7 天' }));
  const chip = await screen.findByRole('button', { name: earlier });
  expect(dot()).toBe(before);
  expect(chip.querySelector<HTMLElement>('.key')!.style.color).not.toBe(before);
  fireEvent.click(chip);
  expect(dot()).toBe(before);
});

it('assigns distinct colors to six GPUs and to a resource instance outside the snapshot', async () => {
  const cards = Array.from({ length: 6 }, (_, Index) => ({ ...host.GPUs[0], Index }));
  responses['/api/host'] = { ...host, GPUs: cards };
  responses['/api/telemetry/range'] = { ...history, Series: cards.map(g => series('utilization_pct', [30, 32], String(g.Index), 'gpu')) };
  const extra = Array.from({ length: 100 }, (_, i) => `extra-${i}`).find(id => instanceColor(id) === instanceColor('0'))!;
  responses['/api/telemetry/breakdown'] = { ...breakdown, Instances: [
    ...breakdown.Instances, { ...breakdown.Instances[0], InstanceID: extra },
  ] };
  const { container } = render(<DashboardPage />);
  await screen.findByText('总生成吞吐 tok/s');
  const strokes = [...region('GPU 利用率').querySelectorAll('path.ln')].map(path => path.getAttribute('stroke'));
  expect(new Set(strokes).size).toBe(6);
  fireEvent.mouseEnter(container.querySelector('.hero .memory')!);
  const pop = await screen.findByRole('tooltip');
  const item = (await within(pop).findByText(extra, { selector: 'li span' })).closest('li')!;
  const extraColor = item.querySelector<HTMLElement>('.key')!.style.color;
  const colors = [...container.querySelectorAll<HTMLElement>('.chip .key')].map(key => key.style.color);
  expect(extraColor).toBeTruthy();
  expect(colors).not.toContain(extraColor);
});

it('remembers a displaced historical color after a shorter range drops that instance', async () => {
  render(<DashboardPage />);
  await screen.findByText('总生成吞吐 tok/s');
  const switchRange = async (name: string, ids: string[]) => {
    responses['/api/telemetry/range'] = { ...history, Series: ids.map(id => series('generation_throughput', [10], id)) };
    fireEvent.click(screen.getByRole('button', { name }));
    await waitFor(() => expect(screen.getByRole('status').textContent).not.toBe('正在读取看板'));
  };
  const color = (name: string) => screen.getByRole('button', { name }).querySelector<HTMLElement>('.key')!.style.color;
  const first = 'archived-2', second = 'archived-5';
  expect(instanceColor(first)).toBe(instanceColor(second));
  await switchRange('30 天', [first, second]);
  const remembered = color(second);
  expect(remembered).not.toBe(color(first));
  await switchRange('7 天', [second]);
  expect(color(second)).toBe(remembered);
  await switchRange('15 分钟', []);
  expect(screen.queryByRole('button', { name: second })).toBeNull();
  await switchRange('7 天', [second]);
  expect(color(second)).toBe(remembered);
});

it('decouples status capsule manual pause from non-freezing action dialogs and view-freezing hero tooltips', async () => {
  const { container } = render(<DashboardPage />);
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  const live = Stream.all[0];
  act(() => live.onopen());

  // Opening a non-freezing action dialog (status capsule or quick control) does NOT pause live SSE updates.
  const pillBtn = screen.getByRole('status').closest('button')!;
  fireEvent.click(pillBtn);
  const statusDialog = await screen.findByRole('dialog', { name: '看板连接与刷新状态' });
  expect(screen.getByRole('status').textContent).toBe('实时');
  live.emit(update(end + 2000, 31));
  expect(total()).toBe('31');

  // Clicking manual pause freezes the snapshot.
  fireEvent.click(within(statusDialog).getByRole('button', { name: '手动暂停' }));
  expect(screen.getByRole('status').textContent).toBe('已暂停');
  live.emit(update(end + 4000, 48));
  expect(total()).toBe('31');

  // Closing the status dialog keeps manual pause active.
  fireEvent.click(pillBtn);
  expect(screen.queryByRole('dialog', { name: '看板连接与刷新状态' })).toBeNull();
  expect(screen.getByRole('status').textContent).toBe('已暂停');
  expect(total()).toBe('31');

  // Opening and leaving a view-freezing hero tooltip MUST NOT release manual pause.
  const memCard = container.querySelector('.hero .memory')!;
  fireEvent.mouseEnter(memCard);
  await screen.findByRole('tooltip');
  fireEvent.mouseLeave(memCard);
  await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());
  expect(screen.getByRole('status').textContent).toBe('已暂停');
  expect(total()).toBe('31');

  // Resuming live via status capsule catches up immediately.
  fireEvent.click(pillBtn);
  const statusDialog2 = await screen.findByRole('dialog', { name: '看板连接与刷新状态' });
  fireEvent.click(within(statusDialog2).getByRole('button', { name: '恢复实时' }));
  expect(screen.getByRole('status').textContent).toBe('实时');
  expect(total()).toBe('48');

  // Reconnect button re-establishes the SSE stream.
  fireEvent.click(within(statusDialog2).getByRole('button', { name: '重新连接' }));
  await waitFor(() => expect(Stream.all).toHaveLength(2));
});

it('shares one morphing tooltip across all five top hero cards with per-instance throughput and request splits', async () => {
  const navigate = vi.fn();
  const { container } = render(<DashboardPage onNavigate={navigate} />);
  await screen.findByText('总生成吞吐 tok/s');

  const tiles = [...container.querySelectorAll<HTMLElement>('.hero .tile')];
  expect(tiles).toHaveLength(5);

  // 1. Generation throughput card
  fireEvent.mouseEnter(tiles[0]);
  const tip = await screen.findByRole('tooltip');
  expect(tip.textContent).toContain('chatbot');
  expect(tip.textContent).toContain('22 tok/s');
  expect(within(tip).queryAllByRole('link')).toHaveLength(0);
  expect(screen.getAllByRole('tooltip')).toHaveLength(1);

  // 2. Prompt throughput card handoff reuses the single tooltip
  fireEvent.mouseEnter(tiles[1]);
  expect(screen.getAllByRole('tooltip')).toHaveLength(1);
  expect(screen.getByRole('tooltip').textContent).toContain('20 tok/s');
  expect(within(screen.getByRole('tooltip')).queryAllByRole('link')).toHaveLength(0);

  // 3. Requests card handoff (read-only tooltip with no interactive links)
  fireEvent.mouseEnter(tiles[2]);
  expect(screen.getAllByRole('tooltip')).toHaveLength(1);
  expect(screen.getByRole('tooltip').textContent).toContain('1 / 0');
  expect(screen.getByRole('tooltip').textContent).toContain('chatbot');
  expect(within(screen.getByRole('tooltip')).queryAllByRole('link')).toHaveLength(0);
  expect(navigate).not.toHaveBeenCalled();

  // 4. VRAM card handoff
  fireEvent.mouseEnter(tiles[3]);
  expect(screen.getAllByRole('tooltip')).toHaveLength(1);
  await within(screen.getByRole('tooltip')).findByText('10 GB');
});

it('handles GPUScope all_unmonitored, unavailable without boot-snapshot fallback, and scope-changed indicator', async () => {
  // Case 1: all_unmonitored -> shows explicit label instead of fake 0 GB.
  responses['/api/host'] = {
    ...host,
    GPUs: host.GPUs.map(g => ({ ...g, monitored: false })),
    gpu_scope: { state: 'all_unmonitored', monitored_count: 0, total_count: 2, monitored_vram_bytes: 0 },
  };
  responses['/api/telemetry/range'] = {
    ...history,
    GPUScope: { state: 'all_unmonitored', monitored_count: 0, total_count: 2, monitored_vram_bytes: 0 },
  };
  const first = render(<DashboardPage />);
  await screen.findByText('总生成吞吐 tok/s');
  const vramCard1 = first.container.querySelectorAll<HTMLElement>('.hero .tile')[3];
  expect(vramCard1.textContent).toContain('已关闭全部显卡监控');
  expect(vramCard1.textContent).not.toContain('0 GB');
  fireEvent.mouseEnter(vramCard1);
  const tip1 = await screen.findByRole('tooltip');
  expect(tip1.textContent).toContain('已关闭全部显卡监控');
  expect(tip1.textContent).not.toContain('0 GB');
  first.unmount();

  // Case 2: unavailable with boot host.GPUs UsedVRAMBytes=6GB -> MUST NOT fall back to boot snapshot!
  responses['/api/host'] = {
    ...host,
    gpu_scope: { state: 'unavailable', monitored_count: 2, total_count: 2, monitored_vram_bytes: 24 * GB },
  };
  responses['/api/telemetry/range'] = {
    ...history,
    Series: history.Series!.filter(s => s.Metric !== 'vram_used_bytes'),
    GPUScope: { state: 'unavailable', monitored_count: 2, total_count: 2, monitored_vram_bytes: 24 * GB },
    GPUScopeChangedAt: end - 30000,
  };
  const second = render(<DashboardPage />);
  await screen.findByText('总生成吞吐 tok/s');
  const vramCard2 = second.container.querySelectorAll<HTMLElement>('.hero .tile')[3];
  expect(vramCard2.textContent).toContain('暂不可用');
  expect(vramCard2.textContent).not.toContain('12');
  expect(vramCard2.textContent).toContain('监控范围已变更');
  second.unmount();
});

it('falls back to LastRequestSpeed on long ranges within [StartTS, EndTS) and ignores out-of-window entries', async () => {
  const weekStart = end - 7 * 86400 * 1000;
  responses['/api/telemetry/range'] = {
    ...history,
    StartTS: weekStart,
    EndTS: end,
    StepMs: 600000,
    Series: [],
    Requests: null,
    LastRequestSpeed: {
      '0': { tokens_per_sec: 46.5, finished_ts: end - 3 * 86400 * 1000, predicted_tokens: 93, eval_ms: 2000 },
      '1': { tokens_per_sec: 30, finished_ts: weekStart - 1000, predicted_tokens: 60, eval_ms: 2000 },
    },
  };
  render(<DashboardPage />);
  await screen.findByText('总生成吞吐 tok/s');
  fireEvent.click(screen.getByRole('button', { name: '7 天' }));

  const speed0 = () => row('chatbot').querySelector<HTMLElement>('[data-metric="generation_speed"]')!;
  await waitFor(() => expect(speed0().textContent).toBe('46.5'));
  expect(speed0().title).toContain('来自最近完成请求');
  const speed1 = row('demo').querySelector<HTMLElement>('[data-metric="generation_speed"]')!;
  expect(speed1.textContent).toBe('不可用');
});

it('auto-refreshes host GPUs on live SSE GPUScope transitions for disabling one GPU and re-enabling from all_unmonitored', async () => {
  const dualScope = { state: 'ok', monitored_count: 2, total_count: 2, monitored_vram_bytes: 24 * GB, scope_changed_at: start };
  responses['/api/host'] = {
    ...host,
    GPUs: host.GPUs.map(g => ({ ...g, monitored: true })),
    gpu_scope: dualScope,
  };
  responses['/api/telemetry/range'] = { ...history, GPUScope: dualScope };

  const { container } = render(<DashboardPage />);
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  const vramTile = () => container.querySelectorAll<HTMLElement>('.hero .tile')[3];
  expect(vramTile().textContent).toContain('12');
  expect(vramTile().textContent).toContain('24');
  expect(region('GPU 利用率').textContent).toContain('card0');
  expect(region('GPU 利用率').textContent).toContain('card1');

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

  await waitFor(() => expect(vramTile().textContent).toContain('5'));
  expect(vramTile().textContent).toContain('/ 12');
  expect(region('GPU 利用率').textContent).toContain('card0');
  expect(region('GPU 利用率').textContent).not.toContain('card1');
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
  expect(within(region('GPU 利用率')).queryByRole('img')).toBeNull();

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
    expect(vramTile().textContent).toContain('4');
    expect(vramTile().textContent).toContain('/ 12');
  });
  expect(region('GPU 利用率').textContent).toContain('card0');
  expect(within(region('GPU 利用率')).getByRole('img')).toBeTruthy();
});

it('keeps instance quick-control dialog open when moving pointer from quick action button back into the same row', async () => {
  render(<DashboardPage />);
  await screen.findByText('总生成吞吐 tok/s');

  const chatbotRow = row('chatbot');
  const quickBtn = within(chatbotRow).getByRole('button', { name: 'chatbot 快捷控制' });
  const statusCell = chatbotRow.querySelectorAll('td')[1]!;

  vi.useFakeTimers();
  fireEvent.mouseEnter(chatbotRow);
  fireEvent.mouseEnter(quickBtn);
  const dialog = screen.getByRole('dialog', { name: 'chatbot 快捷控制' });
  expect(dialog).toBeTruthy();

  // Sliding pointer from the quick button back onto another cell in the same <tr> must NOT schedule close.
  const pointerLeaveToRow = new MouseEvent('pointerleave', { bubbles: false, cancelable: true, relatedTarget: statusCell });
  Object.defineProperty(pointerLeaveToRow, 'pointerType', { value: 'mouse' });
  fireEvent(quickBtn, pointerLeaveToRow);
  fireEvent.mouseLeave(quickBtn, { relatedTarget: statusCell });
  act(() => { vi.advanceTimersByTime(200); });
  expect(screen.getByRole('dialog', { name: 'chatbot 快捷控制' })).toBe(dialog);

  // Leaving the row completely closes the dialog after the hover bridge delay.
  fireEvent.mouseLeave(chatbotRow, { relatedTarget: document.body });
  act(() => { vi.advanceTimersByTime(150); });
  expect(screen.queryByRole('dialog', { name: 'chatbot 快捷控制' })).toBeNull();
});

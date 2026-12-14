import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DashboardPage } from '../../src/pages/dashboard/DashboardPage';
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
  const result = responses[url.pathname];
  if (!result) throw Error(url.pathname);
  return Response.json(result, { headers: { 'X-Next-CSRF-Token': 'next' } });
});
beforeEach(async () => {
  responses = {
    '/api/auth/login': { scope: 'local', session_token: 'test-session', csrf_token: 'once', expires_at: end },
    '/api/auth/sse-ticket': { ticket: 'short' }, '/api/host': host, '/api/instances': { instances },
    '/api/frameworks': { frameworks: [{ id: 'fw', framework: 'llama.cpp', version: 'b123' }] },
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
  expect(row('chatbot').querySelector('[data-metric="generation_speed"]')?.textContent).toBe('不可用');
  expect(container.querySelectorAll('.end-label')).toHaveLength(0);
  expect(region('生成吞吐').querySelector('.legend')?.textContent).toContain('chatbot');
  expect(region('GPU 利用率').textContent).toContain('card0');
  expect(region('GPU 利用率').textContent).toContain('card1');
  fireEvent.click(within(region('KV 缓存占用')).getByRole('button'));
  expect(within(region('KV 缓存占用')).getByRole('table').textContent).toContain('49');
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  expect(Stream.all[0].url).toContain(`since=${end - 1}`);
});

it('focuses by click or keyboard, exposes safe details and actions, and keeps colors through filtering', async () => {
  const navigate = vi.fn();
  const { container } = render(<DashboardPage onNavigate={navigate} />);
  await screen.findByText('总生成吞吐 tok/s');
  const curve = (id: string) => region('生成吞吐').querySelector(`[data-series="${id}"]`)!;
  const stroke = curve('0').querySelector('path')!.getAttribute('stroke');
  fireEvent.click(row('writer'));
  expect(screen.getByText('port unavailable')).toBeTruthy();
  fireEvent.click(row('writer'));
  expect(screen.queryByText('port unavailable')).toBeNull();
  fireEvent.keyDown(row('chatbot'), { key: 'Enter' });
  expect(screen.getByText('上下文 16384')).toBeTruthy();
  expect(curve('2').classList.contains('dim')).toBe(true);
  expect(curve('0').classList.contains('dim')).toBe(false);
  expect(container.innerHTML).not.toMatch(/never-display|test-permanent|test-session|private\/secret/);
  fireEvent.click(screen.getByRole('link', { name: '详情' }));
  expect(navigate).toHaveBeenCalledWith('/instances/0');
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(curve('2').classList.contains('dim')).toBe(false);
  expect(screen.queryByText('上下文 16384')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'assistant' }));
  expect(curve('2')).toBeNull();
  expect(curve('0').querySelector('path')!.getAttribute('stroke')).toBe(stroke);
  fireEvent.click(row('chatbot'));
  responses['/api/instances/0/stop'] = { ok: true };
  responses['/api/instances'] = { instances: [{ ...instances[0], status: { State: 'stopped' } }] };
  fireEvent.click(screen.getByRole('button', { name: '停止' }));
  await screen.findByRole('button', { name: '启动' });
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
    await screen.findByText('总生成吞吐 tok/s');
    expect(screen.getByRole('status').textContent).toBe('历史');
    expect(fetchMock.mock.calls.some(([path]) => path.startsWith(`/api/telemetry/range?range=${range}&max_points=`))).toBe(true);
    expect(region('生成吞吐').textContent).toContain('assistant');
    expect(region('生成吞吐').textContent).toContain('removed');
  }
  expect(Stream.all).toHaveLength(2);
  expect(Stream.all[1].close).toHaveBeenCalledOnce();
  Stream.all[1].emit(update(end + 2000, 80));
  expect(total()).toBe('22');
});

it('pauses on resource cards and balances even rounded estimates against measured memory and VRAM', async () => {
  render(<DashboardPage />);
  await waitFor(() => expect(Stream.all).toHaveLength(1));
  for (const kind of ['显存', '内存']) {
    const card = within(screen.getByText('总生成吞吐 tok/s').closest<HTMLElement>('.hero')!).getByText(`${kind} GB`).closest('section')!;
    fireEvent.mouseEnter(card);
    const pop = await screen.findByRole('tooltip');
    const row = (await within(pop).findByText('chatbot', { selector: 'li span' })).closest('li')!;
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
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(total()).toBe('37');
  }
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
  expect(screen.getByText(/当前延迟日志暂不可解析（chatbot）/)).toBeTruthy();

  // Live SSE event clearing LatencyUnavailable restores latest TTFT display, and re-enabling marks unavailable again.
  Stream.all[0].emit({ TS: end + 2000, Metrics: null, Requests: null, Unavailable: null, LatencyUnavailable: { '0': false } });
  await waitFor(() => expect(row('chatbot').querySelector('[data-metric="ttft"]')?.textContent).toBe('128'));
  Stream.all[0].emit({ TS: end + 4000, Metrics: null, Requests: null, Unavailable: null, LatencyUnavailable: { '0': true } });
  await waitFor(() => expect(row('chatbot').querySelector('[data-metric="ttft"]')?.textContent).toBe('不可用'));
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

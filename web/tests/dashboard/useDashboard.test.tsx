import { act, cleanup, render, screen, waitFor } from '@testing-library/preact';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { InstanceInfo, RangeResponse, TimeRange } from '../../src/api/types';
import { login } from '../../src/auth/session';
import { useDashboard } from '../../src/pages/dashboard/useDashboard';

const end = 1800000000000;
const start = end - 900000;

function makeInstance(state: InstanceInfo['status']['State']): InstanceInfo {
  return {
    instance: {
      ID: 'inst-0',
      UnitName: 'llm-chatbot.service',
      Config: {
        Name: 'chatbot',
        FrameworkVersionID: 'fw-1',
        ModelPath: '/models/q0.gguf',
        CompanionPaths: null,
        ListenHost: '127.0.0.1',
        ListenPort: 8200,
        APIKeyFile: '',
        Args: null,
        Env: null,
        WorkingDir: '',
        RestartPolicy: {
          RestartSec: 3,
          StartLimitIntervalSec: 300,
          StartLimitBurst: 5,
          TimeoutStopSec: 30,
          HealthTimeoutSec: 120,
          UMask: '0027',
        },
        Autostart: true,
        StartOrder: 1,
        Source: 'manual',
        OriginalUnitName: '',
      },
      CurrentRevisionID: 'rev-1',
      LastHealthyRevisionID: 'rev-1',
      LastUnitRev: 1,
      LastUnitSHA256: 'sha',
      NextStartBlockedReason: '',
      DeletedAt: null,
      CreatedAt: start,
      UpdatedAt: start,
    },
    status: {
      State: state,
      Reason: '',
      TailLogs: '',
      CrashLoop: false,
      Name: 'llm-chatbot.service',
      ActiveState: state === 'running' ? 'active' : 'inactive',
      SubState: state,
      ControlGroup: '',
      InvocationID: 'inv-1',
      FragmentPath: '',
      UnitFileState: 'enabled',
      MainPID: state === 'running' ? 1234 : 0,
      NRestarts: 0,
      TimeoutStopUSec: 30000000,
      DropInPaths: null,
      ExecStart: null,
    },
  };
}

class MockStream {
  static all: MockStream[] = [];
  onmessage!: (event: MessageEvent) => void;
  onopen!: () => void;
  close = vi.fn();
  constructor(readonly url: string) { MockStream.all.push(this); }
  emit(payload: unknown) {
    act(() => this.onmessage(new MessageEvent('message', { data: JSON.stringify(payload) })));
  }
}

const baseHistory: RangeResponse = {
  StartTS: start,
  EndTS: end,
  StepMs: 2000,
  Series: [],
  Requests: null,
  Latency: null,
};

const baseHost = {
  Ready: true,
  ProbedAt: '2026-12-14T03:00:00Z',
  Memory: { TotalBytes: 32 * 2 ** 30, AvailableBytes: 18 * 2 ** 30, CachedBytes: 0, SwapTotalBytes: 0, SwapUsedBytes: 0 },
  HasAvailableNVIDIA: false,
  GPUs: null,
};

let customInstancesHandler: (() => Promise<Response> | Response) | null = null;
let customRangeHandler: ((url: URL) => Promise<Response> | Response) | null = null;
let customHostHandler: (() => Promise<Response> | Response) | null = null;

function metricEvent(ts: number) {
  return {
    TS: ts,
    Metrics: [{ ObjectID: 'inst-0', ObjectType: 'instance', Metric: 'generation_throughput', Value: 12, Missing: false }],
    Requests: null,
    Unavailable: null,
  };
}

const fetchMock = vi.fn(async (input: string) => {
  const url = new URL(input, location.href);
  if (url.pathname === '/api/auth/login') {
    return Response.json({ scope: 'local', session_token: 'sess', csrf_token: 'csrf-0', expires_at: end + 60000 });
  }
  if (url.pathname === '/api/auth/sse-ticket') {
    return Response.json({ ticket: 'tkt' });
  }
  if (url.pathname === '/api/settings/dashboard-charts') {
    return Response.json({ hidden: [] });
  }
  if (url.pathname === '/api/frameworks') {
    return Response.json({ frameworks: [] });
  }
  if (url.pathname === '/api/host') {
    if (customHostHandler) return customHostHandler();
    return Response.json(baseHost);
  }
  if (url.pathname === '/api/telemetry/range') {
    if (customRangeHandler) return customRangeHandler(url);
    return Response.json(baseHistory);
  }
  if (url.pathname === '/api/instances') {
    if (customInstancesHandler) return customInstancesHandler();
    return Response.json({ instances: [makeInstance('running')] });
  }
  throw new Error(`Unhandled path: ${url.pathname}`);
});

let latestRefresh: (() => Promise<void>) | null = null;

function Harness({ range }: { range: TimeRange }) {
  const { data, refreshInstances } = useDashboard(range);
  latestRefresh = refreshInstances;
  const state = data.value?.instances[0]?.status.State ?? 'none';
  const hostRev = data.value?.host.prefs_revision ?? 0;
  const scopeChanges = JSON.stringify(data.value?.history.GPUScopeChanges ?? null);
  const gpuScope = JSON.stringify(data.value?.history.GPUScope ?? null);
  const latencyJson = JSON.stringify(data.value?.history.Latency ?? null);
  return <>
    <div data-testid="state">{state}</div>
    <div data-testid="host-rev">{hostRev}</div>
    <div data-testid="scope-changes">{scopeChanges}</div>
    <div data-testid="gpu-scope">{gpuScope}</div>
    <div data-testid="latency">{latencyJson}</div>
  </>;
}

beforeEach(async () => {
  MockStream.all = [];
  customInstancesHandler = null;
  customRangeHandler = null;
  customHostHandler = null;
  latestRefresh = null;
  vi.stubGlobal('fetch', fetchMock.mockClear());
  vi.stubGlobal('EventSource', MockStream);
  await login('local-secret');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it('discards a late periodic refresh failure and late stale success after a newer manual refresh succeeds', async () => {
  render(<Harness range="15m" />);
  await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('running'));
  await waitFor(() => expect(MockStream.all).toHaveLength(1));

  // Periodic refresh #1 hangs...
  let rejectPeriodic!: (err: Error) => void;
  let callNum = 0;
  customInstancesHandler = () => {
    callNum++;
    if (callNum === 1) {
      return new Promise<Response>((_, reject) => { rejectPeriodic = reject; });
    }
    return Response.json({ instances: [makeInstance('stopped')] });
  };

  // Emit an SSE event >= 15s later to trigger periodic refresh #1.
  MockStream.all[0].emit(metricEvent(end + 16000));
  await waitFor(() => expect(callNum).toBe(1));

  // Manual refresh #2 runs (e.g. after user clicks stop) and succeeds with 'stopped'.
  await act(async () => { await latestRefresh!(); });
  expect(screen.getByTestId('state').textContent).toBe('stopped');

  // Now earlier periodic refresh #1 finally times out and rejects.
  await act(async () => {
    rejectPeriodic(new TypeError('network timeout'));
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  expect(screen.getByTestId('state').textContent).toBe('stopped');

  // Also test late stale success: periodic refresh #3 hangs, manual #4 succeeds with 'running', then #3 resolves with 'stopped'.
  let resolvePeriodic!: (res: Response) => void;
  callNum = 0;
  customInstancesHandler = () => {
    callNum++;
    if (callNum === 1) {
      return new Promise<Response>(resolve => { resolvePeriodic = resolve; });
    }
    return Response.json({ instances: [makeInstance('running')] });
  };

  MockStream.all[0].emit(metricEvent(end + 32000));
  await waitFor(() => expect(callNum).toBe(1));

  await act(async () => { await latestRefresh!(); });
  expect(screen.getByTestId('state').textContent).toBe('running');

  await act(async () => {
    resolvePeriodic(Response.json({ instances: [makeInstance('stopped')] }));
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  expect(screen.getByTestId('state').textContent).toBe('running');
});

it('marks instances unavailable when the latest periodic refresh fails, and drops failures from a previous range generation', async () => {
  const { rerender } = render(<Harness range="15m" />);
  await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('running'));
  await waitFor(() => expect(MockStream.all).toHaveLength(1));

  // Latest periodic refresh fails with no newer request -> becomes 'unavailable'.
  customInstancesHandler = () => Promise.reject(new TypeError('offline'));
  MockStream.all[0].emit(metricEvent(end + 16000));
  await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('unavailable'));

  // Recover via manual refresh.
  customInstancesHandler = () => Response.json({ instances: [makeInstance('running')] });
  await act(async () => { await latestRefresh!(); });
  expect(screen.getByTestId('state').textContent).toBe('running');

  // Trigger a periodic refresh in range '15m' that hangs, then switch range to '1h'.
  let rejectOldRangeRefresh!: (err: Error) => void;
  let oldTriggered = false;
  customInstancesHandler = () => {
    if (!oldTriggered) {
      oldTriggered = true;
      return new Promise<Response>((_, reject) => { rejectOldRangeRefresh = reject; });
    }
    return Response.json({ instances: [makeInstance('stopped')] });
  };
  MockStream.all[0].emit(metricEvent(end + 32000));
  await waitFor(() => expect(oldTriggered).toBe(true));

  rerender(<Harness range="1h" />);
  await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('stopped'));

  // Rejecting the stale '15m' refresh must NOT overwrite the '1h' state.
  await act(async () => {
    rejectOldRangeRefresh(new TypeError('old range timeout'));
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  expect(screen.getByTestId('state').textContent).toBe('stopped');
});

it('prevents an earlier in-flight refresh success from overwriting state after a newer refresh fails', async () => {
  render(<Harness range="15m" />);
  await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('running'));
  await waitFor(() => expect(MockStream.all).toHaveLength(1));

  // Case 1: earlier manual refresh #1 hangs; newer periodic refresh #2 fails -> 'unavailable'; late #1 success MUST NOT overwrite 'unavailable'.
  let resolveEarlierManual!: (res: Response) => void;
  let callNum = 0;
  customInstancesHandler = () => {
    callNum++;
    if (callNum === 1) {
      return new Promise<Response>(resolve => { resolveEarlierManual = resolve; });
    }
    return Promise.reject(new TypeError('periodic failed'));
  };

  let manualPromise!: Promise<void>;
  act(() => { manualPromise = latestRefresh!(); });
  await waitFor(() => expect(callNum).toBe(1));

  MockStream.all[0].emit(metricEvent(end + 16000));
  await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('unavailable'));

  await act(async () => {
    resolveEarlierManual(Response.json({ instances: [makeInstance('running')] }));
    await manualPromise;
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  expect(screen.getByTestId('state').textContent).toBe('unavailable');

  // Recover to 'running'.
  customInstancesHandler = () => Response.json({ instances: [makeInstance('running')] });
  await act(async () => { await latestRefresh!(); });
  expect(screen.getByTestId('state').textContent).toBe('running');

  // Case 2: earlier periodic refresh #3 hangs; newer manual refresh #4 fails; late #3 success with stale 'stopped' MUST NOT overwrite 'running'.
  let resolveEarlierPeriodic!: (res: Response) => void;
  callNum = 0;
  customInstancesHandler = () => {
    callNum++;
    if (callNum === 1) {
      return new Promise<Response>(resolve => { resolveEarlierPeriodic = resolve; });
    }
    return Promise.reject(new TypeError('manual failed'));
  };

  MockStream.all[0].emit(metricEvent(end + 32000));
  await waitFor(() => expect(callNum).toBe(1));

  await act(async () => {
    await expect(latestRefresh!()).rejects.toThrow();
  });
  expect(screen.getByTestId('state').textContent).toBe('running');

  await act(async () => {
    resolveEarlierPeriodic(Response.json({ instances: [makeInstance('stopped')] }));
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  expect(screen.getByTestId('state').textContent).toBe('running');
});

it('coalesces overlapping GPUScope SSE updates and re-fetches host once more after in-flight host refresh finishes', async () => {
  render(<Harness range="15m" />);
  await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('running'));
  await waitFor(() => expect(MockStream.all).toHaveLength(1));

  let resolveFirstHost!: (res: Response) => void;
  let hostCalls = 0;
  customHostHandler = () => {
    hostCalls++;
    if (hostCalls === 1) {
      return new Promise<Response>(resolve => { resolveFirstHost = resolve; });
    }
    return Response.json({ ...baseHost, prefs_revision: 5 });
  };

  // First scope change triggers host refresh #1 (in flight).
  MockStream.all[0].emit({
    TS: end + 2000,
    Metrics: null,
    Requests: null,
    Unavailable: null,
    GPUScope: { state: 'ok', monitored_count: 1, total_count: 2, monitored_vram_bytes: 12 * 2 ** 30, scope_changed_at: end + 2000 },
  });
  await waitFor(() => expect(hostCalls).toBe(1));

  // Second scope change arrives while #1 is still in flight -> queues one follow-up fetch.
  MockStream.all[0].emit({
    TS: end + 4000,
    Metrics: null,
    Requests: null,
    Unavailable: null,
    GPUScope: { state: 'all_unmonitored', monitored_count: 0, total_count: 2, monitored_vram_bytes: 0, scope_changed_at: end + 4000 },
  });
  expect(hostCalls).toBe(1);

  await act(async () => {
    resolveFirstHost(Response.json({ ...baseHost, prefs_revision: 4 }));
    await new Promise(resolve => setTimeout(resolve, 0));
  });

  await waitFor(() => expect(hostCalls).toBe(2));
  await waitFor(() => expect(screen.getByTestId('host-rev').textContent).toBe('5'));
});

it('triggers throttled instance refreshes promptly on SSE Unavailable disconnect and recovery transitions', async () => {
  let instancesCalls = 0;
  let currentState: InstanceInfo['status']['State'] = 'running';
  customInstancesHandler = () => {
    instancesCalls++;
    return Response.json({
      instances: [{
        ...makeInstance(currentState),
        status: {
          ...makeInstance(currentState).status,
          Reason: currentState === 'disconnected' ? 'systemd 连接断开，正在重连：EOF' : '',
        },
      }],
    });
  };

  render(<Harness range="15m" />);
  await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('running'));
  await waitFor(() => expect(MockStream.all).toHaveLength(1));
  expect(instancesCalls).toBe(1);

  // Disconnect transition only 2s later triggers immediate refresh (does not wait 15s).
  currentState = 'disconnected';
  MockStream.all[0].emit({
    TS: end + 2000,
    Metrics: null,
    Requests: null,
    Unavailable: { 'inst-0': 'systemd 连接断开，正在重连：EOF' },
  });
  await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('disconnected'));
  expect(instancesCalls).toBe(2);

  // Subsequent event still in disconnected state does not trigger redundant refreshes.
  MockStream.all[0].emit({
    TS: end + 4000,
    Metrics: null,
    Requests: null,
    Unavailable: { 'inst-0': 'systemd 连接断开，正在重连：connection refused' },
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(instancesCalls).toBe(2);

  // Recovery clears Unavailable and triggers immediate refresh back to running.
  currentState = 'running';
  MockStream.all[0].emit(metricEvent(end + 6000));
  await waitFor(() => expect(screen.getByTestId('state').textContent).toBe('running'));
  expect(instancesCalls).toBe(3);

  // Rapid sub-second flap is throttled until the cooldown timer fires.
  vi.useFakeTimers();
  currentState = 'disconnected';
  MockStream.all[0].emit({
    TS: end + 6200,
    Metrics: null,
    Requests: null,
    Unavailable: { 'inst-0': 'systemd 连接断开，正在重连：EOF' },
  });
  expect(instancesCalls).toBe(3);
  await act(async () => { await vi.advanceTimersByTimeAsync(900); });
  expect(instancesCalls).toBe(4);
  expect(screen.getByTestId('state').textContent).toBe('disconnected');
  vi.useRealTimers();
});

it('merges live SSE scope_changed_at into GPUScopeChanges, deduplicates, and prunes points before window start', async () => {
  customRangeHandler = () => Response.json({
    ...baseHistory,
    GPUScopeChangedAt: end - 30000,
    GPUScopeChanges: [start + 5000, end - 30000],
  });

  render(<Harness range="15m" />);
  await waitFor(() => expect(MockStream.all).toHaveLength(1));
  expect(JSON.parse(screen.getByTestId('scope-changes').textContent!)).toEqual([start + 5000, end - 30000]);

  // First live switch appends to GPUScopeChanges.
  MockStream.all[0].emit({
    TS: end + 2000,
    Metrics: null,
    Requests: null,
    Unavailable: null,
    GPUScope: { state: 'ok', monitored_count: 1, total_count: 2, monitored_vram_bytes: 12 * 2 ** 30, scope_changed_at: end + 2000 },
  });
  expect(JSON.parse(screen.getByTestId('scope-changes').textContent!)).toEqual([start + 5000, end - 30000, end + 2000]);

  // Duplicate scope_changed_at does not produce duplicates.
  MockStream.all[0].emit({
    TS: end + 4000,
    Metrics: null,
    Requests: null,
    Unavailable: null,
    GPUScope: { state: 'ok', monitored_count: 1, total_count: 2, monitored_vram_bytes: 12 * 2 ** 30, scope_changed_at: end + 2000 },
  });
  expect(JSON.parse(screen.getByTestId('scope-changes').textContent!)).toEqual([start + 5000, end - 30000, end + 2000]);

  // Rolling window advancing past start + 5000 prunes the expired switch while keeping newer ones.
  MockStream.all[0].emit({
    TS: end + 10000,
    Metrics: null,
    Requests: null,
    Unavailable: null,
    GPUScope: { state: 'ok', monitored_count: 2, total_count: 2, monitored_vram_bytes: 24 * 2 ** 30, scope_changed_at: end + 10000 },
  });
  expect(JSON.parse(screen.getByTestId('scope-changes').textContent!)).toEqual([end - 30000, end + 2000, end + 10000]);

  // Half-open [StartTS, EndTS): scope_changed_at equal to new EndTS (TS + 1) is excluded.
  MockStream.all[0].emit({
    TS: end + 12000,
    Metrics: null,
    Requests: null,
    Unavailable: null,
    GPUScope: { state: 'ok', monitored_count: 2, total_count: 2, monitored_vram_bytes: 24 * 2 ** 30, scope_changed_at: end + 12001 },
  });
  expect(JSON.parse(screen.getByTestId('scope-changes').textContent!)).toEqual([end - 30000, end + 2000, end + 10000]);
});

it('merges SSE event.Latency by (InstanceID, TS), replaces duplicate timestamps, keeps sorted order, and prunes expired points', async () => {
  customRangeHandler = () => Response.json({
    ...baseHistory,
    Latency: [
      { InstanceID: 'inst-b', TS: start + 2000, TTFTP50: 40, TTFTP95: 90, ITLP50: 10, ITLP95: 25, TTFTNoQueue: false },
      { InstanceID: 'inst-a', TS: end - 60000, TTFTP50: 50, TTFTP95: 120, ITLP50: 12, ITLP95: 30, TTFTNoQueue: false },
    ],
  });

  render(<Harness range="15m" />);
  await waitFor(() => expect(MockStream.all).toHaveLength(1));

  // Event without Latency preserves existing points.
  MockStream.all[0].emit(metricEvent(end + 1000));
  expect(JSON.parse(screen.getByTestId('latency').textContent!)).toHaveLength(2);

  // Event replaces existing (inst-a, end - 60000) and appends newer point for inst-b; rolling window prunes start + 2000.
  MockStream.all[0].emit({
    TS: end + 5000,
    Metrics: null,
    Requests: null,
    Unavailable: null,
    Latency: [
      { InstanceID: 'inst-b', TS: end, TTFTP50: 60, TTFTP95: 5000, ITLP50: 15, ITLP95: 400, TTFTNoQueue: false, TTFTP95LowerBound: true, ITLP95LowerBound: true },
      { InstanceID: 'inst-a', TS: end - 60000, TTFTP50: 55, TTFTP95: 130, ITLP50: 11, ITLP95: 28, TTFTNoQueue: false },
      { InstanceID: 'inst-a', TS: start, TTFTP50: 10, TTFTP95: 20, ITLP50: 5, ITLP95: 8, TTFTNoQueue: false }, // expired (< new start)
    ],
  });

  const merged = JSON.parse(screen.getByTestId('latency').textContent!) as { InstanceID: string; TS: number; TTFTP50: number; ITLP95LowerBound?: boolean }[];
  expect(merged.map(p => [p.InstanceID, p.TS, p.TTFTP50, p.ITLP95LowerBound ?? false])).toEqual([
    ['inst-a', end - 60000, 55, false],
    ['inst-b', end, 60, true],
  ]);
});

it('preserves valid GPUScope state when SSE/backfill emits empty state and merges only non-empty scope_changed_at', async () => {
  const validScope = {
    state: 'ok' as const,
    monitored_count: 2,
    supported_monitored_count: 2,
    total_count: 2,
    monitored_vram_bytes: 24 * 2 ** 30,
    scope_changed_at: start + 1000,
  };
  customRangeHandler = () => Response.json({
    ...baseHistory,
    GPUScope: validScope,
    GPUScopeChanges: [start + 1000],
    GPUScopeChangedAt: start + 1000,
  });

  let hostCalls = 0;
  customHostHandler = () => {
    hostCalls++;
    return Response.json({ ...baseHost, gpu_scope: validScope });
  };

  render(<Harness range="15m" />);
  await waitFor(() => expect(MockStream.all).toHaveLength(1));
  expect(hostCalls).toBe(1);

  // Backfill event with empty GPUScope.state and no scope_changed_at must NOT overwrite valid state or trigger host refetch.
  MockStream.all[0].emit({
    TS: end + 2000,
    Metrics: null,
    Requests: null,
    Unavailable: null,
    GPUScope: { state: '', monitored_count: 0, total_count: 0, monitored_vram_bytes: 0 },
  });
  expect(JSON.parse(screen.getByTestId('gpu-scope').textContent!)).toEqual(validScope);
  expect(hostCalls).toBe(1);

  // Backfill event with empty GPUScope.state + non-empty scope_changed_at preserves state/cards and only merges scope_changed_at.
  MockStream.all[0].emit({
    TS: end + 4000,
    Metrics: null,
    Requests: null,
    Unavailable: null,
    GPUScope: { state: '', monitored_count: 0, total_count: 0, monitored_vram_bytes: 0, scope_changed_at: end + 4000 },
  });
  expect(JSON.parse(screen.getByTestId('gpu-scope').textContent!)).toEqual({
    ...validScope,
    scope_changed_at: end + 4000,
  });
  expect(JSON.parse(screen.getByTestId('scope-changes').textContent!)).toContain(end + 4000);
  await waitFor(() => expect(hostCalls).toBe(2));

  // Backfill event carrying only GPUScopeChangedAt also preserves state/cards and records the cut timestamp.
  MockStream.all[0].emit({
    TS: end + 6000,
    Metrics: null,
    Requests: null,
    Unavailable: null,
    GPUScopeChangedAt: end + 6000,
  });
  expect(JSON.parse(screen.getByTestId('gpu-scope').textContent!)).toEqual({
    ...validScope,
    scope_changed_at: end + 6000,
  });
  expect(JSON.parse(screen.getByTestId('scope-changes').textContent!)).toContain(end + 6000);
});

it('deduplicates and aligns live SSE native latency points to natural minute boundaries so same-minute points never double', async () => {
  customRangeHandler = () => Response.json({
    ...baseHistory,
    Latency: [
      { InstanceID: 'inst-a', TS: end - 60000, TTFTP50: 40, TTFTP95: 90, ITLP50: 10, ITLP95: 20, TTFTNoQueue: false },
    ],
  });

  render(<Harness range="15m" />);
  await waitFor(() => expect(MockStream.all).toHaveLength(1));

  // SSE pushes an updated point 24s into the same minute (end - 60000 + 24000) -> overwrites existing minute point without duplication.
  MockStream.all[0].emit({
    TS: end + 2000,
    Metrics: null,
    Requests: null,
    Unavailable: null,
    Latency: [
      { InstanceID: 'inst-a', TS: end - 60000 + 24000, TTFTP50: 52, TTFTP95: 110, ITLP50: 12, ITLP95: 24, TTFTNoQueue: false },
      { InstanceID: 'inst-a', TS: end + 15000, TTFTP50: 60, TTFTP95: 130, ITLP50: 14, ITLP95: 28, TTFTNoQueue: false },
    ],
  });

  const merged = JSON.parse(screen.getByTestId('latency').textContent!) as { InstanceID: string; TS: number; TTFTP50: number }[];
  expect(merged.map(p => [p.InstanceID, p.TS, p.TTFTP50])).toEqual([
    ['inst-a', end - 60000, 52],
    ['inst-a', end, 60],
  ]);
});

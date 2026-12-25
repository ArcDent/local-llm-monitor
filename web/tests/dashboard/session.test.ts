import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const auth = { scope: 'remote', expires_at: 2100000000000, csrf_token: 'c1' };
const loggedIn = { ...auth, session_token: 'session-1' };
const json = (data: unknown, status = 200, next?: string) => Response.json(data, {
  status, headers: next ? { 'X-Next-CSRF-Token': next } : {},
});
const fetchMock = vi.fn<typeof fetch>();
const headers = (i: number) => new Headers(fetchMock.mock.calls[i][1]?.headers);

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal('fetch', fetchMock.mockReset());
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  history.replaceState(null, '', '/');
});

it('removes a login code before the response, stores only the session and restores it at this origin', async () => {
  history.replaceState(null, '', '/dashboard?x=1#code=a%2Bb');
  const replace = vi.spyOn(history, 'replaceState');
  const getCookie = vi.spyOn(Document.prototype, 'cookie', 'get');
  const setCookie = vi.spyOn(Document.prototype, 'cookie', 'set');
  fetchMock.mockImplementationOnce(async () => {
    expect(replace).toHaveBeenCalledWith(null, '', '/dashboard?x=1');
    return json({ ...loggedIn, scope: 'local' });
  });
  const login = await import('../../src/auth/session');
  await login.sessionReady;
  expect(login.session.value?.scope).toBe('local');
  expect(fetchMock).toHaveBeenCalledWith('/api/auth/login', expect.objectContaining({
    method: 'POST', body: '{"code":"a+b"}', credentials: 'omit', redirect: 'error',
  }));
  expect(localStorage.key(0)).toContain(location.origin);
  expect(localStorage.getItem(localStorage.key(0)!)).toBe('session-1');
  vi.resetModules();
  fetchMock.mockResolvedValueOnce(json(auth));
  const restored = await import('../../src/auth/session');
  await restored.sessionReady;
  expect(fetchMock.mock.calls[1][0]).toBe('/api/auth/me');
  expect(headers(1).get('Authorization')).toBe('Bearer session-1');
  expect(restored.session.value?.scope).toBe('remote');
  expect(getCookie).not.toHaveBeenCalled();
  expect(setCookie).not.toHaveBeenCalled();
});

it('serializes one-use tokens across writes, including conflicts, and signs out on 401', async () => {
  const { api } = await import('../../src/api/client');
  const { session } = await import('../../src/auth/session');
  const conflict = { code: 'conflict', owner: 'job3', error: 'busy' };
  const edit = { code: 'manual_edit', error: 'edited', manual_edit: { BodyMismatch: true }, diff: '-old' };
  fetchMock.mockResolvedValueOnce(json(loggedIn)).mockResolvedValueOnce(json(conflict, 409, 'c2'))
    .mockResolvedValueOnce(json(edit, 409, 'c3')).mockResolvedValueOnce(json({ ok: true }, 200, 'c4'))
    .mockResolvedValueOnce(json({ error: 'expired', code: 'unauthorized' }, 401));
  await api.login('only-at-login');
  expect(fetchMock.mock.calls[0][1]?.body).toBe('{"token":"only-at-login"}');
  expect(JSON.stringify(localStorage)).not.toContain('only-at-login');
  const [start, rollback, stop] = await Promise.allSettled([
    api.start('x+y'), api.rollback('x+y', { last_healthy: true }), api.stop('x+y'),
  ]);
  expect(start).toMatchObject({ reason: { status: 409, code: 'conflict', detail: conflict } });
  expect(rollback).toMatchObject({ reason: { detail: edit } });
  expect(stop.status).toBe('fulfilled');
  expect(fetchMock.mock.calls[1][0]).toBe('/api/instances/x%2By/start');
  for (const i of [1, 2, 3]) {
    expect(headers(i).get('Authorization')).toBe('Bearer session-1');
    expect(headers(i).get('X-CSRF-Token')).toBe(`c${i}`);
  }
  await expect(api.instances()).rejects.toMatchObject({ status: 401 });
  expect(session.value).toBeNull();
  expect(localStorage.length).toBe(0);
});

it('recovers a lost CSRF response via me and the protected csrf endpoint, never replaying a failed write', async () => {
  const { api } = await import('../../src/api/client');
  fetchMock.mockResolvedValueOnce(json(loggedIn)).mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce(json({ ...auth, csrf_token: 'seed' }))
    .mockResolvedValueOnce(json({ csrf_token: 'c2' }, 200, 'c2'))
    .mockResolvedValueOnce(json({ code: 'csrf', error: 'expired' }, 403))
    .mockResolvedValueOnce(json({ ...auth, csrf_token: 'seed2' }))
    .mockResolvedValueOnce(json({ csrf_token: 'c3' }, 200, 'c3'))
    .mockResolvedValueOnce(json({ ok: true }));
  await api.login('manual');
  await expect(api.restart('a')).rejects.toThrow('offline');
  await api.stop('a');
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    '/api/auth/login', '/api/instances/a/restart', '/api/auth/me', '/api/auth/csrf',
    '/api/instances/a/stop', '/api/auth/me', '/api/auth/csrf', '/api/instances/a/stop',
  ]);
  expect([3, 4, 6, 7].map(i => headers(i).get('X-CSRF-Token'))).toEqual(['seed', 'c2', 'seed2', 'c3']);
});

it('counts the limit from the click, covers the token renewal and never sends a write that already timed out in the queue', async () => {
  const { api } = await import('../../src/api/client');
  fetchMock.mockResolvedValueOnce(json(loggedIn));
  await api.login('manual');
  let release = (_: Response) => {};
  const hang = (_: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_, no) => init?.signal?.addEventListener('abort', () => no(init.signal!.reason)));
  fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { release = resolve; }));
  const limit = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort(new DOMException('timed out', 'TimeoutError')));
  vi.useFakeTimers();
  const slow = api.restart('a'), key = api.createApiKey({ name: 'x', scope: 'read', domains: [] }), said = expect(key).rejects.toMatchObject({ status: 0 });
  await vi.advanceTimersByTimeAsync(15000);
  await said;
  release(json({ ok: true }));
  await slow;
  await vi.advanceTimersByTimeAsync(0);
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/auth/login', '/api/instances/a/restart']);

  // 上一次断网后要先补领凭证，补领也算在时限里。
  vi.useRealTimers();
  fetchMock.mockRejectedValueOnce(new TypeError('offline')).mockImplementation(hang);
  await expect(api.revokeApiKey('k')).rejects.toMatchObject({ status: 0 });
  limit.mockImplementation(ms => { expect(ms).toBeLessThanOrEqual(15000); const c = new AbortController(); setTimeout(() => c.abort(new DOMException('timed out', 'TimeoutError')), 20); return c.signal; });
  await expect(api.revokeApiKey('k')).rejects.toMatchObject({ status: 0 });
  expect(fetchMock.mock.calls.at(-1)![0]).toBe('/api/auth/me');
  limit.mockRestore();
});

it('replaces single-use tickets with backoff and deduplicates overlapping samples and completed requests', async () => {
  const { connectTelemetryStream, login } = await import('../../src/auth/session');
  fetchMock.mockResolvedValueOnce(json(loggedIn))
    .mockResolvedValueOnce(json({ ticket: 'one/+' })).mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce(json({ ticket: 'two' })).mockResolvedValueOnce(json({ code: 'unauthorized', error: 'expired' }, 401));
  await login('permanent');
  vi.useFakeTimers();
  const sources: Source[] = [];
  class Source {
    constructor(readonly url: string) { sources.push(this); }
    onmessage!: (event: MessageEvent) => void;
    onerror!: () => void;
    onopen!: () => void;
    close = vi.fn();
    emit(value: unknown) { this.onmessage(new MessageEvent('message', { data: JSON.stringify(value) })); }
  }
  vi.stubGlobal('EventSource', Source);
  const receive = vi.fn(), status = vi.fn();
  const disconnect = connectTelemetryStream(100, receive, status);
  await vi.advanceTimersByTimeAsync(0);
  expect(fetchMock.mock.calls[1][0]).toBe('/api/auth/sse-ticket');
  expect(headers(1).get('Authorization')).toBe('Bearer session-1');
  const first = sources[0];
  expect(first.url).toBe('/api/events?ticket=one%2F%2B&since=100');
  first.onopen();
  const request = { InstanceID: 'a', InvocationID: 'i', TaskID: 1, FinishedTS: 140 };
  const batch = { TS: 150, Metrics: [{ Metric: 'cpu_pct' }], Requests: [request], Unavailable: null };
  first.emit(batch);
  first.onerror();
  expect(first.close).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(2999);
  expect(sources).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  const next = sources[1];
  expect(next.url).toBe('/api/events?ticket=two&since=150');
  next.onopen();
  next.emit(batch);
  next.emit({ ...batch, TS: 160, Requests: [request, { ...request, TaskID: 2 }] });
  expect(receive).toHaveBeenCalledTimes(2);
  expect(receive.mock.calls[1][0].Requests).toEqual([{ ...request, TaskID: 2 }]);
  next.emit({ ...batch, TS: 170, Metrics: null, Requests: [{ ...request, TaskID: 3, FinishedTS: 170 }] });
  next.emit({ ...batch, TS: 170, Requests: null });
  expect(receive.mock.calls.at(-1)?.[0].Metrics).toEqual(batch.Metrics);
  expect(receive).toHaveBeenCalledTimes(4);
  const scopeOnly = {
    TS: 180,
    Metrics: null,
    Requests: null,
    Unavailable: null,
    GPUScope: { state: 'all_unmonitored', monitored_count: 0, total_count: 2, monitored_vram_bytes: 0, scope_changed_at: 180 },
  };
  next.emit(scopeOnly);
  expect(receive).toHaveBeenCalledTimes(5);
  expect(receive.mock.calls.at(-1)?.[0].GPUScope).toEqual(scopeOnly.GPUScope);
  next.onerror();
  await vi.advanceTimersByTimeAsync(30000);
  expect(fetchMock).toHaveBeenCalledTimes(5);
  expect(status).toHaveBeenLastCalledWith('closed');
  disconnect();
});

it('keeps Go field casing and sends only the allowed chapter 8 operation bodies', async () => {
  const { api } = await import('../../src/api/client');
  const { session } = await import('../../src/auth/session');
  const range = { Series: null, StepMs: 60000, Latency: null, Requests: null, StartTS: 1, EndTS: 2 };
  fetchMock.mockResolvedValueOnce(json({ ...loggedIn, scope: 'local' })).mockResolvedValueOnce(json(range))
    .mockImplementation(async () => json({ ok: true }, 200, `next${fetchMock.mock.calls.length}`));
  await api.login('manual');
  expect(await api.range('7d', 505)).toEqual(range);
  await api.registerFramework('/bin/test', ['/lib']);
  await api.refreshFramework('v1');
  await api.refreshFramework('v2', false);
  await api.deleteFramework('v1');
  await api.setAutostartOrder([{ InstanceID: 'i', BaseRevisionID: 'rev-i', Autostart: true, StartOrder: 2 }]);
  await api.createProposal('llm.service');
  await api.switchService({ proposal_id: 'p' });
  await api.restore('job');
  await api.resetToken('remote');
  await api.logout();
  expect(fetchMock.mock.calls.slice(1).map(([url, init]) => [init?.method, url, init?.body])).toEqual([
    ['GET', '/api/telemetry/range?range=7d&max_points=505', undefined],
    ['POST', '/api/frameworks', '{"binary_path":"/bin/test","lib_paths":["/lib"]}'],
    ['POST', '/api/frameworks/v1/refresh?force=1', undefined],
    ['POST', '/api/frameworks/v2/refresh', undefined],
    ['DELETE', '/api/frameworks/v1', undefined],
    ['PUT', '/api/instances/autostart-order', '{"items":[{"InstanceID":"i","BaseRevisionID":"rev-i","Autostart":true,"StartOrder":2}]}'],
    ['POST', '/api/takeover/proposals', '{"unit_name":"llm.service"}'],
    ['POST', '/api/takeover/switch', '{"proposal_id":"p"}'],
    ['POST', '/api/takeover/restore/job', undefined],
    ['POST', '/api/settings/tokens/remote/reset', undefined],
    ['POST', '/api/auth/logout', undefined],
  ]);
  expect(session.value).toBeNull();
});

it('preserves network details and HTTP status for non-JSON and empty errors', async () => {
  const { api } = await import('../../src/api/client');
  fetchMock.mockResolvedValueOnce(json(loggedIn)).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce(new Response('Bad gateway', { status: 502 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  await api.login('manual');
  await expect(api.frameworks()).rejects.toMatchObject({ status: 0, code: 'network_error',
    message: expect.stringMatching(/无法连接服务端.*Failed to fetch/) });
  await expect(api.frameworks()).rejects.toMatchObject({ status: 502, code: 'http_error', message: 'HTTP 502 Bad gateway' });
  await expect(api.frameworks()).rejects.toMatchObject({ status: 503, code: 'http_error', message: 'HTTP 503' });
});

it('keeps the page while a one-time key is still on screen, then goes back to login', async () => {
  const { api } = await import('../../src/api/client');
  const { session } = await import('../../src/auth/session');
  const { hold } = await import('../../src/components/leaveGuard');
  fetchMock.mockResolvedValueOnce(json(loggedIn));
  fetchMock.mockImplementation(async () => json({ code: 'unauthorized', error: '请重新登录' }, 401));
  await api.login('manual');
  hold.value = { ask: () => {} };
  await expect(api.frameworks()).rejects.toMatchObject({ status: 401 });
  await expect(api.frameworks()).rejects.toMatchObject({ status: 401 });
  expect(session.value).not.toBeNull();
  hold.value = null;
  expect(session.value).toBeNull();
});

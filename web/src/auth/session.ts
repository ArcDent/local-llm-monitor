import { signal } from '@preact/signals';
import type { ApiFailure, AuthInfo, LoginResponse, SessionInfo, TelemetryEvent, TelemetryRequest, Ticket } from '../api/types';
import { hold } from '../components/leaveGuard';
import { t } from '../i18n';

const storageKey = `llm-monitor.session:${location.origin}`;
let bearer = localStorage.getItem(storageKey);
let csrfToken: string | null = null;
export const session = signal<SessionInfo | null>(null);

export class ApiError extends Error {
  constructor(readonly status: number, readonly detail: ApiFailure) {
    super(detail.error);
  }
  get code() { return this.detail.code; }
}

function clearSession() {
  if (localStorage.getItem(storageKey) === bearer) localStorage.removeItem(storageKey);
  bearer = csrfToken = null;
  session.value = null;
}

let expiring = false;
/** 只显示一次的密钥还没复制走时，等弹窗关掉再回到登录。 */
function expireSession() {
  if (!hold.peek()) return clearSession();
  if (expiring) return;
  expiring = true;
  const token = bearer;
  const off = hold.subscribe(held => {
    if (held) return;
    expiring = false;
    off();
    if (token === bearer) clearSession();
  });
}

function networkError(err: unknown) {
  const detail = err instanceof Error && err.message ? `：${err.message}` : '';
  return new ApiError(0, { code: 'network_error', error: t('networkError') + detail });
}

async function send<T>(path: string, method: string, body?: unknown, csrf?: string, limitMS?: number): Promise<T> {
  const token = bearer;
  const headers = new Headers();
  if (path !== 'auth/login') {
    if (!token) throw new ApiError(401, { code: 'unauthorized', error: t('unauthorized') });
    headers.set('Authorization', `Bearer ${token}`);
  }
  if (csrf) headers.set('X-CSRF-Token', csrf);
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  const signal = limitMS ? AbortSignal.timeout(limitMS) : undefined;
  let res: Response;
  try {
    res = await fetch(`/api/${path}`, {
      method, headers, body: JSON.stringify(body), credentials: 'omit', mode: 'same-origin', redirect: 'error', signal,
    });
  } catch (err) {
    throw networkError(err);
  }
  if (token === bearer) {
    if (res.status === 401) expireSession();
    else if (csrf) csrfToken = res.headers.get('X-Next-CSRF-Token');
  }
  if (!res.ok) {
    const fallback = res.clone();
    let failure: ApiFailure;
    try {
      failure = await res.json();
    } catch {
      const text = (await fallback.text().catch(() => '')).trim().slice(0, 180);
      failure = { code: 'http_error', error: `HTTP ${res.status} ${text || res.statusText}`.trim() };
    }
    throw new ApiError(res.status, failure);
  }
  try {
    return await res.json();
  } catch (err) {
    if (err instanceof TypeError || signal?.aborted) throw networkError(err);
    throw new ApiError(res.status, { code: 'http_error', error: `HTTP ${res.status} ${t('invalidResponse')}` });
  }
}

function accept({ scope, expires_at, csrf_token }: AuthInfo) {
  csrfToken = csrf_token;
  session.value = { scope, expires_at };
  return session.value;
}

async function exchange(input: { token: string } | { code: string }) {
  const result = await send<LoginResponse>('auth/login', 'POST', input);
  bearer = result.session_token;
  localStorage.setItem(storageKey, bearer);
  return accept(result);
}

export const login = (token: string) => exchange({ token });
export async function me() {
  const token = bearer;
  const result = await send<AuthInfo>('auth/me', 'GET');
  if (token === bearer) accept(result);
  return result;
}

async function initialize() {
  const code = new URLSearchParams(location.hash.slice(1)).get('code');
  if (code !== null) {
    history.replaceState(null, '', location.pathname + location.search);
    return exchange({ code });
  }
  if (bearer) await me();
  return session.value;
}

export const sessionReady = initialize().catch(() => null);

export const get = <T>(path: string, limitMS?: number) => send<T>(path, 'GET', undefined, undefined, limitMS);
// The Go handler also consumes a token on POST /auth/csrf. GET /auth/me supplies its seed.
async function renew(token: string, limitMS?: number) {
  const seed = await get<AuthInfo>('auth/me', limitMS);
  requireCurrent(token);
  const next = await send<{ csrf_token: string }>('auth/csrf', 'POST', undefined, seed.csrf_token, limitMS);
  requireCurrent(token);
  csrfToken = next.csrf_token;
}

function requireCurrent(token: string | null): asserts token is string {
  if (!token || token !== bearer) throw new ApiError(401, { code: 'unauthorized', error: t('unauthorized') });
}

let pending = Promise.resolve();
/** limitMS 是从点下算起最多等多久，到时按断网处理，服务端可能已经做完。还没轮到就到时的不再发。 */
export function write<T>(path: string, method: 'POST' | 'PUT' | 'DELETE' = 'POST', body?: unknown, limitMS?: number) {
  const token = bearer, end = limitMS ? Date.now() + limitMS : 0;
  const left = () => (end ? Math.max(1, end - Date.now()) : undefined);
  let begun = false, late = false;
  const task = pending.then(async () => {
    if (late) throw networkError(null);
    begun = true;
    requireCurrent(token);
    if (!csrfToken) await renew(token, left());
    const submit = () => {
      requireCurrent(token);
      const csrf = csrfToken!;
      csrfToken = null;
      return send<T>(path, method, body, csrf, left());
    };
    try {
      return await submit();
    } catch (err) {
      // Only this rejection is guaranteed to precede the operation.
      if (!(err instanceof ApiError && err.status === 403 && err.code === 'csrf')) throw err;
      await renew(token, left());
      return submit();
    }
  });
  pending = task.then(() => {}, () => {});
  if (!limitMS) return task;
  return Promise.race([task, new Promise<never>((_, no) => window.setTimeout(() => {
    if (begun) return;
    late = true;
    no(networkError(null));
  }, limitMS))]);
}

export const sseTicket = () => send<Ticket>('auth/sse-ticket', 'POST');
export type StreamStatus = 'connecting' | 'live' | 'reconnecting' | 'closed';

// Backfill timestamps are completion times; live events carry the batch time instead.
export function requestKey(r: TelemetryRequest) {
  return JSON.stringify([r.InstanceID, r.InvocationID, r.TaskID, r.FinishedTS]);
}

export function connectTelemetryStream(sinceTS: number, onEvent: (event: TelemetryEvent) => void,
  onStatus: (state: StreamStatus) => void): () => void {
  let lastTS = sinceTS, lastMetricTS = sinceTS, delay = 1000, closed = false;
  let timer: number | undefined, source: EventSource | undefined;
  const seen = new Map<string, number>();
  const token = bearer;
  const stop = () => {
    if (closed) return;
    closed = true;
    window.clearTimeout(timer);
    source?.close();
    unsubscribe();
    onStatus('closed');
  };
  const unsubscribe = session.subscribe(() => { if (token !== bearer) stop(); });

  function retry() {
    if (closed) return;
    source?.close();
    source = undefined;
    onStatus('reconnecting');
    timer = window.setTimeout(open, delay);
    delay = Math.min(30000, delay * 2);
  }
  async function open() {
    try {
      const { ticket } = await sseTicket();
      if (closed) return;
      const query = new URLSearchParams({ ticket, since: String(lastTS) });
      const stream = source = new EventSource(`/api/events?${query}`);
      stream.onopen = () => {
        if (closed || source !== stream) return;
        delay = 1000;
        onStatus('live');
      };
      stream.onerror = () => { if (source === stream) retry(); };
      stream.onmessage = message => {
        if (closed || source !== stream) return;
        const ev: TelemetryEvent = JSON.parse(message.data);
        if (ev.TS <= lastMetricTS) ev.Metrics = ev.Unavailable = null;
        else if (ev.Metrics?.length) lastMetricTS = ev.TS;
        lastTS = Math.max(lastTS, ev.TS);
        for (const [key, ts] of seen) {
          if (ts >= lastTS - 3600000) break;
          seen.delete(key);
        }
        ev.Requests = ev.Requests?.filter(r => {
          const key = requestKey(r);
          if (seen.has(key)) return false;
          seen.set(key, lastTS);
          return true;
        }) ?? null;
        if (ev.Metrics?.length || ev.Requests?.length || ev.Latency?.length || Object.keys(ev.Unavailable ?? {}).length || Object.keys(ev.LatencyUnavailable ?? {}).length || Boolean(ev.GPUScope) || Boolean(ev.GPUScopeChangedAt)) onEvent(ev);
      };
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) stop();
      else retry();
    }
  }
  onStatus('connecting');
  void open();
  return stop;
}

export const csrf = () => write<{ csrf_token: string }>('auth/csrf');
export async function logout() {
  const token = bearer;
  const result = await write<{ ok: true }>('auth/logout');
  if (token === bearer) clearSession();
  return result;
}
/** 退出请求失败时只清除这个浏览器里的会话，服务端的旧会话要等到期或重置令牌才失效。 */
export const forgetSession = () => clearSession();
export async function resetToken(scope: SessionInfo['scope']) {
  const token = bearer;
  const result = await write<{ ok: true }>(`settings/tokens/${scope}/reset`);
  if (token === bearer && session.value?.scope === scope) clearSession();
  return result;
}

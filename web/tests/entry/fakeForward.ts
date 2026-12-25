import { vi } from 'vitest';
import type { ForwardInfo, InstanceConfig, InstanceDetail, InstanceInfo } from '../../src/api/types';

/** 带状态的假后端，规则照接口约定：标识全机唯一，换归属要写对现在归谁。 */
export const KEY = '/home/dev/.config/local-llm-monitor/secrets/forward.key';

export function instance(id: string, patch: Partial<InstanceConfig> = {}, state: InstanceInfo['status']['State'] = 'running'): InstanceInfo {
  const config: InstanceConfig = {
    Name: id, FrameworkVersionID: 'fw-1', ModelPath: `/srv/models/${id}.gguf`, CompanionPaths: null, ListenHost: '127.0.0.1', ListenPort: 18000, APIKeyFile: '', Args: null, Env: null, WorkingDir: '',
    RestartPolicy: { RestartSec: 15, StartLimitIntervalSec: 945, StartLimitBurst: 3, TimeoutStopSec: 60, HealthTimeoutSec: 180, UMask: '0077' }, Autostart: false, StartOrder: 0, Source: 'manual', OriginalUnitName: '', ...patch,
  } as InstanceConfig;
  return {
    instance: { ID: `id-${id}`, UnitName: `llm-${id}.service`, Config: config, CurrentRevisionID: 'rev-1', LastHealthyRevisionID: 'rev-1', LastUnitRev: 1, LastUnitSHA256: '', NextStartBlockedReason: '', DeletedAt: null, CreatedAt: 1, UpdatedAt: 1, DisplayName: '' } as InstanceInfo['instance'],
    status: { State: state, Reason: '', TailLogs: '', CrashLoop: false, Name: '', ActiveState: '', SubState: '', ControlGroup: '', InvocationID: 'inv-1', FragmentPath: '', UnitFileState: '', MainPID: 1, NRestarts: 0, TimeoutStopUSec: 0, DropInPaths: null, ExecStart: null },
  };
}

export function fakeBackend(list: InstanceInfo[]) {
  const forward: ForwardInfo = {
    config: { enabled: false, listen: '', tls_cert: '', tls_key: '', key_file: '' }, default_key_file: KEY, suggested_listen: '127.0.0.1:8000', service: 'stopped', service_reason: '',
    status: null, applied: false, outdated: false, models: [], adopt: null,
  };
  const calls: { method: string; path: string; body?: any }[] = [];
  const extra: Record<string, (body: any) => unknown> = {};
  /** 开着时按实例状态给出每个标识能不能调用。 */
  function refresh() {
    const { config } = forward;
    forward.service = config.enabled ? 'running' : 'stopped';
    forward.applied = config.enabled;
    forward.status = config.enabled ? { version: 'v1', revision: 1, listen: config.listen, state: 'listening', reason: '', active: 2, unknown_models: forward.status?.unknown_models ?? [],
      targets: list.map(({ instance: { ID }, status }) => ({ instance_id: ID, state: status.State === 'running' ? 'ready' : 'stopped', model: '', reason: '' })) } : null;
  }
  const open = (listen = '100.64.0.10:8000') => { Object.assign(forward.config, { enabled: true, listen, key_file: KEY }); refresh(); };
  const fail = (status: number, body: object) => Object.assign(new Error('fail'), { status, body });
  function handle(method: string, path: string, body: any): unknown {
    const own = extra[`${method} ${path}`];
    if (own) return own(body);
    if (path === '/api/auth/login') return { scope: 'local', session_token: 's', csrf_token: 'c', expires_at: 2e12 };
    if (path === '/api/auth/logout') return { ok: true };
    if (path === '/api/forward' && method === 'GET') return forward;
    if (path === '/api/forward' && method === 'PUT') { Object.assign(forward.config, body.config, { key_file: body.config.key_file || KEY }); refresh(); return forward; }
    if (path === '/api/instances') return { instances: list };
    if (path === '/api/settings/remote') return { config: { enabled: true, listen: '100.64.0.10:8765', allowed_hosts: null, tls_cert: '', tls_key: '' }, status: 'listening' };
    const [, id, what] = /^\/api\/instances\/([^/]+)(?:\/(.+))?$/.exec(path) ?? [], item = list.find(({ instance }) => instance.ID === id);
    if (item && !what && method === 'GET') return { ...item, revisions: [] } satisfies InstanceDetail;
    if (item && what === 'command-preview') return { command: '/opt/llama-server' };
    if (item && what === 'models') {
      const taken = (body.model_ids as string[]).flatMap(model => forward.models.filter(old => old.model_id.toLowerCase() === model.toLowerCase() && old.instance_id !== id && body.move?.[old.model_id] !== old.instance_id));
      if (taken.length) throw fail(409, { code: 'model_id_taken', error: '模型标识已被其他生产实例使用', taken: taken.map(old => ({ ...old, label: old.instance_id.slice(3) })) });
      forward.models = [...forward.models.filter(old => old.instance_id !== id && !body.model_ids.some((model: string) => model.toLowerCase() === old.model_id.toLowerCase())), ...body.model_ids.map((model_id: string) => ({ model_id, instance_id: id! }))];
      return { model_ids: body.model_ids };
    }
    throw fail(404, { code: 'not_found', error: `没有 ${method} ${path}` });
  }
  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    const { pathname } = new URL(input, location.href), method = init?.method ?? 'GET', body = init?.body ? JSON.parse(String(init.body)) : undefined, headers = { 'X-Next-CSRF-Token': 'next' };
    calls.push({ method, path: pathname, body });
    try { return Response.json(structuredClone(handle(method, pathname, body)), { headers }); }
    catch (err) { const { status = 500, body: detail = { code: 'x', error: String(err) } } = err as { status?: number; body?: object }; return Response.json(detail, { status, headers }); }
  });
  vi.stubGlobal('fetch', fetchMock);
  const sent = (method: string, path: string) => calls.filter(call => call.method === method && call.path === path);
  return { forward, list, calls, extra, open, refresh, sent, fail };
}

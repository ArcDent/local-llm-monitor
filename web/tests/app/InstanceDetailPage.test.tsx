import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FrameworkVersion, InstanceDetail, InstanceInfo, OOMDiagnosis } from '../../src/api/types';
import { login } from '../../src/auth/session';
import { InstanceDetailPage } from '../../src/pages/instances/InstanceDetailPage';

const framework: FrameworkVersion = {
  id: 'fw-b12977',
  framework: 'llama.cpp',
  binary_path: '/opt/llama-b12977/llama-server',
  lib_paths: ['/usr/local/cuda/lib64'],
  binary_digest: 'digest-1',
  version: 'b12977',
  capabilities: {
    '--ctx-size': {
      canonical: '--ctx-size',
      aliases: ['-c'],
      negated: null,
      value_type: 'int',
      enum_values: null,
      min: 1,
      max: null,
      repeatable: false,
      protected: false,
      remote_editable: true,
      conflicts: null,
      hardware_req: null,
      description: '上下文长度（由框架提供）',
    },
    '--parallel': {
      canonical: '--parallel',
      aliases: ['-np'],
      negated: null,
      value_type: 'int',
      enum_values: null,
      min: -1,
      max: null,
      repeatable: false,
      protected: false,
      remote_editable: true,
      conflicts: null,
      hardware_req: null,
      description: '并行推理槽数，-1 表示自动选择',
    },
    '--n-gpu-layers': {
      canonical: '--n-gpu-layers',
      aliases: ['-ngl'],
      negated: null,
      value_type: 'string',
      enum_values: null,
      min: null,
      max: null,
      repeatable: false,
      protected: false,
      remote_editable: true,
      conflicts: null,
      hardware_req: null,
      description: '卸载到 GPU 的层数',
    },
    '--flash-attn': {
      canonical: '--flash-attn',
      aliases: ['-fa'],
      negated: null,
      value_type: 'enum',
      enum_values: ['on', 'off', 'auto'],
      min: null,
      max: null,
      repeatable: false,
      protected: false,
      remote_editable: true,
      conflicts: null,
      hardware_req: null,
      description: 'Flash Attention 模式',
    },
    '--cache-type-k': {
      canonical: '--cache-type-k',
      aliases: ['-ctk'],
      negated: null,
      value_type: 'enum',
      enum_values: ['f16', 'q8_0', 'q4_0'],
      min: null,
      max: null,
      repeatable: false,
      protected: false,
      remote_editable: true,
      conflicts: null,
      hardware_req: null,
      description: 'KV 缓存中 K 的数据类型',
    },
    '--cache-type-v': {
      canonical: '--cache-type-v',
      aliases: ['-ctv'],
      negated: null,
      value_type: 'enum',
      enum_values: ['f16', 'q8_0', 'q4_0'],
      min: null,
      max: null,
      repeatable: false,
      protected: false,
      remote_editable: true,
      conflicts: null,
      hardware_req: null,
      description: 'KV 缓存中 V 的数据类型',
    },
    '-ot': {
      canonical: '--override-tensor',
      aliases: ['-ot'],
      negated: null,
      value_type: 'string',
      enum_values: null,
      min: null,
      max: null,
      repeatable: true,
      protected: false,
      remote_editable: true,
      conflicts: null,
      hardware_req: null,
      description: 'override tensor',
    },
    '--log-file': {
      canonical: '--log-file',
      aliases: null,
      negated: null,
      value_type: 'path',
      enum_values: null,
      min: null,
      max: null,
      repeatable: false,
      protected: false,
      remote_editable: false,
      conflicts: null,
      hardware_req: null,
      description: '日志输出文件路径',
    },
    '--port': {
      canonical: '--port',
      aliases: null,
      negated: null,
      value_type: 'int',
      enum_values: null,
      min: 1,
      max: 65535,
      repeatable: false,
      protected: true,
      remote_editable: false,
      conflicts: null,
      hardware_req: null,
      description: 'listen port',
    },
  },
  unknown_flags: [
    { flag: '--mystery-flag', remote_editable: false, description: 'Use custom experimental weights' },
  ],
  probe_status: 'ready',
  probe_error: '',
  created_at: 1800000000000,
  updated_at: 1800000000000,
};

function makeDetail(overrides?: Partial<InstanceDetail>): InstanceDetail {
  const baseConfig = {
    Name: 'chatbot',
    FrameworkVersionID: 'fw-b12977',
    ModelPath: '/models/chatbot.gguf',
    CompanionPaths: ['/models/mmproj.gguf'],
    ListenHost: '127.0.0.1',
    ListenPort: 8200,
    APIKeyFile: '/etc/chatbot/api.key',
    Args: [
      { flag: '--ctx-size', value: '16384' },
      { flag: '--log-file', value: '/tmp/chatbot.log' },
      { flag: '--mystery-flag', value: '42' },
    ],
    Env: [{ Key: 'CUDA_VISIBLE_DEVICES', Value: '0' }],
    WorkingDir: '/srv/chatbot',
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
    Source: 'takeover',
    OriginalUnitName: 'llama-chatbot.service',
  };
  return {
    instance: {
      ID: 'inst-1',
      UnitName: 'llm-chatbot.service',
      Config: baseConfig,
      CurrentRevisionID: 'rev-2',
      LastHealthyRevisionID: 'rev-1',
      LastUnitRev: 2,
      LastUnitSHA256: 'sha-2',
      NextStartBlockedReason: '',
      DeletedAt: null,
      CreatedAt: 1800000000000,
      UpdatedAt: 1800000010000,
    },
    status: {
      State: 'running',
      Reason: '',
      TailLogs: '',
      CrashLoop: false,
      Name: 'llm-chatbot.service',
      ActiveState: 'active',
      SubState: 'running',
      ControlGroup: '/user.slice/llm-chatbot.service',
      InvocationID: 'inv-2',
      FragmentPath: '/home/u/.config/systemd/user/llm-chatbot.service',
      UnitFileState: 'enabled',
      MainPID: 2001,
      NRestarts: 0,
      TimeoutStopUSec: 30000000,
      DropInPaths: null,
      ExecStart: null,
    },
    revisions: [
      {
        ID: 'rev-1',
        InstanceID: 'inst-1',
        RevNum: 1,
        Summary: '接管原服务',
        Config: baseConfig,
        StartSucceeded: true,
        CreatedAt: 1800000000000,
      },
      {
        ID: 'rev-2',
        InstanceID: 'inst-1',
        RevNum: 2,
        Summary: '调大上下文',
        Config: baseConfig,
        StartSucceeded: false,
        CreatedAt: 1800000010000,
      },
    ],
    ...overrides,
  };
}

const secondInstance: InstanceInfo = {
  instance: {
    ...makeDetail().instance,
    ID: 'inst-2',
    CurrentRevisionID: 'rev-writer',
    UnitName: 'llm-writer.service',
    Config: {
      ...makeDetail().instance.Config,
      Name: 'writer',
      ListenPort: 8201,
      Autostart: true,
      StartOrder: 2,
      OriginalUnitName: '',
    },
  },
  status: makeDetail().status,
};

type HandlerResult = { status?: number; body: unknown };
type Handler = (req: { method: string; path: string; body?: unknown }) => HandlerResult | unknown;
let handlers: Record<string, Handler>;
let requests: { method: string; path: string; search: string; body?: unknown }[];

const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
  const url = new URL(input, location.href);
  const method = init?.method ?? 'GET';
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  requests.push({ method, path: url.pathname, search: url.search, body });
  const fn = handlers[`${method} ${url.pathname}`];
  if (!fn) throw new Error(`Unhandled request: ${method} ${url.pathname}`);
  const out = await fn({ method, path: url.pathname, body });
  const res = typeof out === 'object' && out !== null && 'body' in out && 'status' in out
    ? (out as HandlerResult)
    : { status: 200, body: out };
  return Response.json(res.body, {
    status: res.status ?? 200,
    headers: { 'X-Next-CSRF-Token': `csrf-${requests.length}` },
  });
});

let currentDetail: InstanceDetail;

beforeEach(async () => {
  requests = [];
  currentDetail = makeDetail();
  handlers = {
    'POST /api/auth/login': () => ({ scope: 'local', session_token: 'sess-local', csrf_token: 'csrf-0', expires_at: 2000000000000 }),
    'GET /api/instances/inst-1': () => currentDetail,
    'GET /api/instances/inst-1/command-preview': () => ({
      command: '/opt/llama-b12977/llama-server --model /models/chatbot.gguf --host 127.0.0.1 --port 8200 --api-key-file /etc/chatbot/api.key',
    }),
    'GET /api/frameworks': () => ({ frameworks: [framework] }),
    'GET /api/instances': () => ({
      instances: [{ instance: currentDetail.instance, status: currentDetail.status }, secondInstance],
    }),
    'GET /api/telemetry/range': () => ({ StartTS: 0, EndTS: 900_000, StepMs: 1000, Series: null, Requests: null, Latency: null }),
  };
  vi.stubGlobal('fetch', fetchMock.mockClear());
  await login('local-token');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

afterAll(() => new Promise(resolve => setTimeout(resolve, 120)));

/** 点开一行摘要。 */
function openFold(name: string | RegExp) {
  const button = screen.getByRole('button', { name });
  if (button.getAttribute('aria-expanded') !== 'true') fireEvent.click(button);
}
const openArgs = () => openFold(/^其他参数/);
const context = () => screen.getByLabelText(/^上下文/) as HTMLInputElement;
const editContext = (value: string) => fireEvent.input(context(), { target: { value } });
const statusText = (container: Element) => container.querySelector('.page-head .status-mark')?.textContent;
/** 重启和停止先问一次再执行。 */
function confirmOp(name: '重启' | '停止') {
  fireEvent.click(screen.getByRole('button', { name }));
  fireEvent.click(screen.getByRole('button', { name: `确认${name}` }));
}
async function pickMore(name: RegExp) {
  const button = screen.getByRole('button', { name: '更多操作' }) as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
  fireEvent.click(screen.getByRole('menuitem', { name }));
}
const saveOnly = () => fireEvent.click(screen.getByRole('button', { name: '只保存' }));

it('handles lifecycle controls, crash loop & failure logs, command preview, and one-click rollback to last healthy revision', async () => {
  currentDetail = makeDetail({
    instance: { ...makeDetail().instance, NextStartBlockedReason: '参数 --old-flag 已被移除' },
    status: {
      ...makeDetail().status,
      State: 'failed',
      CrashLoop: true,
      NRestarts: 5,
      Reason: 'health check timed out',
      TailLogs: 'err: failed to load tensor\nexit status 1',
    },
  });
  handlers['POST /api/instances/inst-1/restart'] = () => {
    currentDetail = { ...currentDetail, status: { ...currentDetail.status, State: 'running', CrashLoop: false } };
    return currentDetail.status;
  };
  handlers['POST /api/instances/inst-1/stop'] = () => {
    currentDetail = { ...currentDetail, status: { ...currentDetail.status, State: 'stopped' } };
    return { ok: true };
  };
  handlers['POST /api/instances/inst-1/start'] = () => {
    currentDetail = { ...currentDetail, status: { ...currentDetail.status, State: 'running' } };
    return currentDetail.status;
  };
  handlers['POST /api/instances/inst-1/rollback'] = () => {
    currentDetail = makeDetail();
    return currentDetail.instance;
  };

  render(<InstanceDetailPage instanceId="inst-1" />);
  const failure = await screen.findByRole('region', { name: '启动失败的原因' });
  expect(failure.textContent).toContain('health check timed out');
  expect(failure.textContent).toContain('已重启 5 次，systemd 不再自动拉起');
  expect(failure.textContent).toContain('下次启动会被拦下：参数 --old-flag 已被移除');
  expect(failure.textContent).toContain('failed to load tensor');
  openFold(/^启动命令/);
  expect(screen.getByText(/--api-key-file \/etc\/chatbot\/api\.key/)).toBeTruthy();

  // 回退并启动前先看对照再确认。
  fireEvent.click(screen.getByRole('button', { name: '回退到修订 #1 并启动' }));
  const dialog = await screen.findByRole('dialog', { name: '回退到最近启动成功的修订' });
  expect(requests.some(r => r.path === '/api/instances/inst-1/rollback')).toBe(false);
  fireEvent.click(within(dialog).getByRole('button', { name: '回退并启动' }));
  await screen.findByText('已回退并启动，当前是修订 #2。');
  const rbReq = requests.find(r => r.method === 'POST' && r.path === '/api/instances/inst-1/rollback');
  expect(rbReq?.body).toEqual({ last_healthy: true });

  // 停止和重启都要确认，取消后不发请求，焦点回到原来的按钮。
  fireEvent.click(screen.getByRole('button', { name: '停止' }));
  expect(screen.getByText('会中断正在进行的推理请求')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(requests.some(r => r.path === '/api/instances/inst-1/stop')).toBe(false);
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '停止' }));
  confirmOp('停止');
  await waitFor(() => expect(requests.some(r => r.path === '/api/instances/inst-1/stop')).toBe(true));
  fireEvent.click(await screen.findByRole('button', { name: '启动' }));
  await waitFor(() => expect(requests.some(r => r.path === '/api/instances/inst-1/start')).toBe(true));
  await screen.findByRole('button', { name: '重启' });
  confirmOp('重启');
  await waitFor(() => expect(requests.some(r => r.path === '/api/instances/inst-1/restart')).toBe(true));
});

it('applies a template, lists what changed in the save bar, keeps the rest collapsed, and saves with base_revision_id', async () => {
  handlers['PUT /api/instances/inst-1'] = ({ body }) => {
    const payload = body as { config: InstanceDetail['instance']['Config']; base_revision_id?: string };
    currentDetail = {
      ...currentDetail,
      instance: { ...currentDetail.instance, Config: payload.config, CurrentRevisionID: 'rev-3' },
      revisions: [...currentDetail.revisions!, { ...currentDetail.revisions![1], ID: 'rev-3', RevNum: 3, Config: payload.config }],
    };
    return currentDetail.instance;
  };

  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });

  const templates = screen.getByRole('group', { name: '套用模板' });
  expect(within(templates).getAllByRole('button').map(button => button.textContent)).toEqual(['低延迟', '长上下文', '多槽并行']);
  // 没有改动就没有保存按钮。
  expect(screen.queryByRole('region', { name: '未保存的参数' })).toBeNull();

  // 其他参数平时收成一行，写明有认不出的参数。
  const toggle = screen.getByRole('button', { name: /^其他参数/ });
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(toggle.textContent).toContain('1 项未知');
  expect(screen.queryByLabelText('参数名')).toBeNull();
  expect(screen.queryByLabelText(/模型权重路径/)).toBeNull();
  fireEvent.click(toggle);
  const rows = [...document.querySelectorAll<HTMLElement>('[data-arg-flag]')];
  // 上下文已经单独摆出来，这里不重复。
  expect(rows.map(row => row.dataset.argFlag)).toEqual(['--log-file', '--mystery-flag']);
  expect(rows[0].textContent).toContain('日志输出文件');
  expect(rows[1].textContent).toContain('Use custom experimental weights');
  expect(document.body.textContent).not.toContain('仅本机可改');

  const longContext = within(templates).getByRole('button', { name: '长上下文' });
  fireEvent.click(longContext);
  expect(longContext.getAttribute('aria-pressed')).toBe('true');
  expect(context().value).toBe('65536');
  const bar = screen.getByRole('region', { name: '未保存的参数' });
  expect(bar.textContent).toContain('上下文 16384 → 65536');
  expect(bar.textContent).toContain('另外 2 项');

  saveOnly();
  expect((await screen.findAllByText('修订 #3 已保存，重启后生效。')).length).toBeGreaterThan(0);

  const saveReq = requests.find(r => r.method === 'PUT' && r.path === '/api/instances/inst-1');
  const saved = saveReq?.body as { base_revision_id?: string; config: { Args: { flag: string; value: string }[] } };
  expect(saved.base_revision_id).toBe('rev-2');
  expect(saved.config.Args).toEqual(expect.arrayContaining([
    { flag: '--ctx-size', value: '65536' },
    { flag: '--parallel', value: '1' },
    { flag: '--flash-attn', value: 'on' },
    { flag: '--cache-type-k', value: 'q8_0' },
    { flag: '--cache-type-v', value: 'q8_0' },
  ]));

  openFold(/^模型权重/);
  expect(screen.getByLabelText(/模型权重路径/)).toBeTruthy();
});

it('uses a published short flag and preserves an existing supported alias when applying a template', async () => {
  const caps = framework.capabilities!;
  handlers['GET /api/frameworks'] = () => ({ frameworks: [{ ...framework, capabilities: {
    '-c': caps['--ctx-size'], '--parallel': caps['--parallel'], '-np': caps['--parallel'],
  } }] });
  currentDetail.instance.Config.Args = [{ flag: '--ctx-size', value: '8192' }, { flag: '-np', value: '1' }];
  handlers['PUT /api/instances/inst-1'] = () => currentDetail.instance;
  render(<InstanceDetailPage instanceId="inst-1" />);
  fireEvent.click(await screen.findByRole('button', { name: '多槽并行' }));
  expect(screen.getByText('这个版本不支持 --n-gpu-layers、--flash-attn，已跳过')).toBeTruthy();
  saveOnly();
  await screen.findByText(/^修订 #\d+ 已保存/);
  expect(requests.find(r => r.method === 'PUT')?.body).toMatchObject({ config: { Args: [
    { flag: '-c', value: '16384' }, { flag: '-np', value: '4' },
  ] } });
});

it('disables unsupported instance parameters, prompts deletion for existing unsupported rows, and supports dual-value --control-vector-layer-range', async () => {
  const unsupportedReasons = {
    '--api-prefix': '自定义接口前缀',
    '--ssl-key-file': 'HTTPS',
    '--ssl-cert-file': 'HTTPS',
  };
  const capabilities: NonNullable<FrameworkVersion['capabilities']> = {
    ...Object.fromEntries(Object.keys(unsupportedReasons).map(flag => [flag, {
      ...framework.capabilities!['--log-file'], canonical: flag, common: true,
    }])),
    '--control-vector-layer-range': {
      ...framework.capabilities!['--ctx-size'],
      canonical: '--control-vector-layer-range',
      aliases: null,
      value_type: 'int',
      arity: 2,
      ordered: true,
      common: true,
      description: '控制向量生效的层范围',
    },
  };
  currentDetail = makeDetail();
  currentDetail.instance.Config.Args = [
    { flag: '--api-prefix', value: '/v1' },
    { flag: '--ctx-size', value: '16384' },
  ];
  handlers['GET /api/frameworks'] = () => ({ frameworks: [{ ...framework, capabilities }] });
  handlers['PUT /api/instances/inst-1'] = ({ body }) => {
    const payload = body as { config: InstanceDetail['instance']['Config'] };
    currentDetail = { ...currentDetail, instance: { ...currentDetail.instance, Config: payload.config } };
    return currentDetail.instance;
  };

  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });

  openArgs();
  const select = screen.getByLabelText('参数名') as HTMLSelectElement;
  for (const [flag, reason] of Object.entries(unsupportedReasons)) {
    const option = [...select.options].find(item => item.value === flag)!;
    expect(option.disabled).toBe(true);
    expect(option.textContent).toContain(reason);
  }

  // Existing unsupported row displays inline deletion prompt and disables value editing while keeping delete active.
  const apiPrefixRow = screen.getByText('--api-prefix').closest('.arg-row')! as HTMLElement;
  expect(apiPrefixRow.textContent).toContain('暂不支持');
  expect(apiPrefixRow.textContent).toContain('请删除此参数后再保存');
  expect((within(apiPrefixRow).getByLabelText('--api-prefix 参数值') as HTMLInputElement).disabled).toBe(true);
  fireEvent.click(within(apiPrefixRow).getByRole('button', { name: '删除' }));
  expect(screen.queryByLabelText('--api-prefix 参数值')).toBeNull();

  // --control-vector-layer-range is enabled and renders dual numeric inputs with ordered validation.
  const pairOption = [...select.options].find(item => item.value === '--control-vector-layer-range')!;
  expect(pairOption.disabled).toBe(false);
  fireEvent.change(select, { target: { value: '--control-vector-layer-range' } });
  const startInput = screen.getByLabelText('起始层号') as HTMLInputElement;
  const endInput = screen.getByLabelText('结束层号') as HTMLInputElement;
  fireEvent.input(startInput, { target: { value: '18' } });
  fireEvent.input(endInput, { target: { value: '2' } });
  fireEvent.click(screen.getByRole('button', { name: '添加参数' }));
  expect(screen.getByRole('alert').textContent).toContain('起始值不能大于结束值');

  fireEvent.input(startInput, { target: { value: '2' } });
  fireEvent.input(endInput, { target: { value: '18' } });
  fireEvent.click(screen.getByRole('button', { name: '添加参数' }));

  const pairRow = screen.getByText('--control-vector-layer-range', { selector: 'code' }).closest('.arg-row')! as HTMLElement;
  expect((within(pairRow).getByLabelText('--control-vector-layer-range 起始层号') as HTMLInputElement).value).toBe('2');
  expect((within(pairRow).getByLabelText('--control-vector-layer-range 结束层号') as HTMLInputElement).value).toBe('18');

  // Edit existing dual row and save.
  fireEvent.input(within(pairRow).getByLabelText('--control-vector-layer-range 结束层号'), { target: { value: '24' } });
  saveOnly();
  await screen.findByText(/^修订 #\d+ 已保存/);
  await waitFor(() => expect(screen.queryByRole('region', { name: '未保存的参数' })).toBeNull());
  const saved = requests.find(r => r.method === 'PUT' && r.path === '/api/instances/inst-1')?.body as {
    config: { Args: { flag: string; value?: string; values?: string[] }[] };
  };
  expect(saved.config.Args).toEqual(expect.arrayContaining([
    { flag: '--control-vector-layer-range', value: '', values: ['2', '24'] },
  ]));
});

it('preserves lifecycle action errors across post-action refresh and handles 409 revision_conflict with refresh prompt', async () => {
  handlers['POST /api/instances/inst-1/restart'] = () => ({
    status: 400,
    body: { code: 'operation_failed', error: '重启失败：端口 8200 被其他进程占用' },
  });
  handlers['PUT /api/instances/inst-1'] = () => ({
    status: 409,
    body: { code: 'revision_conflict', error: '实例配置已在其他页面更新，请刷新后重试' },
  });

  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });

  // Lifecycle failure triggers refresh (GET detail) yet keeps the error banner visible.
  const detailCallsBefore = requests.filter(r => r.method === 'GET' && r.path === '/api/instances/inst-1').length;
  confirmOp('重启');
  await waitFor(() => expect(
    requests.filter(r => r.method === 'GET' && r.path === '/api/instances/inst-1').length,
  ).toBeGreaterThan(detailCallsBefore));
  await screen.findByText('重启失败：端口 8200 被其他进程占用');

  // 冲突时草稿还在，载入最新配置后才放弃。
  editContext('24576');
  saveOnly();
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('配置已在其他地方更新'));
  expect(context().value).toBe('24576');
  expect(screen.getByRole('button', { name: '只保存' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: '载入最新配置' }));
  await waitFor(() => expect(context().value).toBe('16384'));
  expect(screen.queryByRole('alert')).toBeNull();
});

it('keeps the draft when another revision arrives, blocks saving, and never overwrites it silently', async () => {
  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });
  editContext('24576');
  currentDetail = makeDetail({ instance: { ...makeDetail().instance, CurrentRevisionID: 'rev-3',
    Config: { ...makeDetail().instance.Config, Args: [{ flag: '--ctx-size', value: '8192' }] } } });
  await pickMore(/刷新状态/);
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('你没保存的改动还在');
  expect(context().value).toBe('24576');
  expect(screen.getByRole('button', { name: '保存并重启' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(within(alert).getByRole('button', { name: '载入最新配置' }));
  await waitFor(() => expect(context().value).toBe('8192'));
});

it('says saved without a revision number when the detail cannot be read back', async () => {
  handlers['PUT /api/instances/inst-1'] = ({ body }) => {
    const { config } = body as { config: InstanceDetail['instance']['Config'] };
    handlers['GET /api/instances/inst-1'] = () => ({ status: 503, body: { code: 'unavailable', error: '读取失败' } });
    return { ...currentDetail.instance, Config: config, CurrentRevisionID: 'rev-3' };
  };
  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });
  editContext('24576');
  saveOnly();
  await screen.findByText('已保存，刷新状态失败');
  expect(document.body.textContent).not.toContain('修订 #0');
  expect(context().value).toBe('24576');
  // 草稿已经对上新修订，接着改不会被当成别处改过。
  editContext('32768');
  expect(screen.queryByText('配置已在其他地方更新')).toBeNull();
});

it('saves and restarts after one confirmation, and says the config was saved when only the restart failed', async () => {
  handlers['PUT /api/instances/inst-1'] = ({ body }) => {
    const { config } = body as { config: InstanceDetail['instance']['Config'] };
    currentDetail = { ...currentDetail, instance: { ...currentDetail.instance, Config: config, CurrentRevisionID: 'rev-3' },
      revisions: [...currentDetail.revisions!, { ...currentDetail.revisions![1], ID: 'rev-3', RevNum: 3, Config: config }] };
    return currentDetail.instance;
  };
  handlers['POST /api/instances/inst-1/restart'] = () => ({ status: 400, body: { code: 'operation_failed', error: '端口被占用' } });
  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });
  editContext('24576');
  fireEvent.click(screen.getByRole('button', { name: '保存并重启' }));
  expect(requests.some(r => r.method === 'PUT')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '确认保存并重启' }));
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('配置已保存为修订 #3，但重启没有成功：端口被占用'));
  // 还在用旧配置跑，提示重启后生效。
  expect(screen.getByText('修订 #3 已保存，重启后生效。')).toBeTruthy();
  handlers['POST /api/instances/inst-1/restart'] = () => {
    currentDetail = { ...currentDetail, instance: { ...currentDetail.instance, LastHealthyRevisionID: 'rev-3' } };
    return currentDetail.status;
  };
  fireEvent.click(screen.getByRole('button', { name: '立即重启以应用' }));
  fireEvent.click(screen.getByRole('button', { name: '确认重启' }));
  await screen.findByText('已重启 chatbot。');
  await waitFor(() => expect(screen.queryByText('修订 #3 已保存，重启后生效。')).toBeNull());
});

it('shows recent throughput with three readings only when there is history, and copies the config into a new launch', async () => {
  const point = (TS: number, Value: number | null) => ({ TS, Value, Max: Value, Missing: Value === null });
  const first = render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });
  expect(screen.queryByRole('region', { name: '最近 15 分钟' })).toBeNull();
  first.unmount();
  handlers['GET /api/telemetry/range'] = () => ({ StartTS: 0, EndTS: 900_000, StepMs: 1000,
    Series: [
      { ObjectType: 'instance', ObjectID: 'inst-1', Metric: 'generation_throughput', Points: [point(1000, 20), point(500_000, 40), point(800_000, null)] },
      { ObjectType: 'instance', ObjectID: 'inst-1', Metric: 'generation_speed', Points: [point(500_000, 42.4)] },
      { ObjectType: 'instance', ObjectID: 'inst-2', Metric: 'generation_throughput', Points: [point(1000, 900)] },
    ], Requests: null,
    Latency: [{ InstanceID: 'inst-1', TS: 500_000, TTFTP50: 1280, TTFTP95: 2000, ITLP50: null, ITLP95: null, TTFTNoQueue: false }] });
  const onNavigate = vi.fn();
  render(<InstanceDetailPage instanceId="inst-1" onNavigate={onNavigate} />);
  const recent = await screen.findByRole('region', { name: '最近 15 分钟' });
  expect([...recent.querySelectorAll('dd')].map(el => el.textContent)).toEqual(['30 tok/s', '42.4 tok/s', '1.28 秒']);
  await pickMore(/用这份配置再开一个/);
  expect(onNavigate).toHaveBeenCalledWith('/launch?copy=inst-1');
});

it('supports repeatable args ordering, prevents duplicate non-repeatable args, and saves config with summary', async () => {
  handlers['PUT /api/instances/inst-1'] = ({ body }) => {
    const payload = body as { config: InstanceDetail['instance']['Config'] };
    currentDetail = {
      ...currentDetail,
      instance: { ...currentDetail.instance, Config: payload.config },
    };
    return currentDetail.instance;
  };

  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });

  openArgs();

  const flagSelect = screen.getByLabelText('参数名') as HTMLSelectElement;
  const valInput = screen.getByLabelText('参数值') as HTMLInputElement;
  const addBtn = screen.getByRole('button', { name: '添加参数' });

  // Attempt duplicate non-repeatable --ctx-size.
  fireEvent.change(flagSelect, { target: { value: '--ctx-size' } });
  fireEvent.input(valInput, { target: { value: '32768' } });
  fireEvent.click(addBtn);
  expect(screen.getByRole('alert').textContent).toContain('--ctx-size');
  expect(screen.getByRole('alert').textContent).toContain('不可重复');

  // Add two repeatable -ot entries.
  fireEvent.change(flagSelect, { target: { value: '-ot' } });
  fireEvent.input(valInput, { target: { value: 'blk.0=CPU' } });
  fireEvent.click(addBtn);

  fireEvent.input(valInput, { target: { value: 'blk.1=CPU' } });
  fireEvent.click(addBtn);

  // Move second -ot above first -ot.
  const otRows = screen.getAllByText('-ot')
    .map(el => el.closest('.arg-row'))
    .filter((el): el is HTMLElement => el !== null);
  expect(otRows).toHaveLength(2);
  fireEvent.click(within(otRows[1]).getByRole('button', { name: '上移' }));

  fireEvent.input(screen.getByLabelText('变更说明'), { target: { value: '添加 MoE 分层规则' } });
  saveOnly();
  await screen.findByText(/^修订 #\d+ 已保存/);

  const saveReq = requests.find(r => r.method === 'PUT' && r.path === '/api/instances/inst-1');
  const saved = saveReq?.body as { base_revision_id?: string; config: { Args: { flag: string; value: string }[] }; summary: string };
  expect(saved.base_revision_id).toBe('rev-2');
  expect(saved.summary).toBe('添加 MoE 分层规则');
  const otSaved = saved.config.Args.filter(a => a.flag === '-ot').map(a => a.value);
  expect(otSaved).toEqual(['blk.1=CPU', 'blk.0=CPU']);
});

it('allows remote editing, with common flags first, searchable advanced and unknown flags, and protected fields separate', async () => {
  handlers['POST /api/auth/login'] = () => ({
    scope: 'remote', session_token: 'sess-remote', csrf_token: 'csrf-r0', expires_at: 2000000000000,
  });
  handlers['GET /api/frameworks'] = () => ({ frameworks: [{ ...framework, capabilities: {
    ...framework.capabilities, '--ctx-size': { ...framework.capabilities!['--ctx-size'], common: true },
  }, unknown_flags: [...framework.unknown_flags!, { flag: '--extra', description: 'Read a custom directory' }] }] });
  handlers['PUT /api/instances/inst-1'] = () => currentDetail.instance;
  await login('remote-token');
  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });
  expect(screen.queryByText(/仅本机可改|仅限本机/)).toBeNull();
  openArgs();
  openFold(/^模型权重/);
  openFold(/^直连地址/);
  openFold(/^其他(?!参数)/);
  for (const label of [/模型权重路径/, /监听地址/, /工作目录/, '变量名 1', /^上下文/, '--log-file 参数值', '--mystery-flag 参数值']) {
    expect((screen.getByLabelText(label) as HTMLInputElement).disabled).toBe(false);
  }
  fireEvent.input(screen.getByLabelText('--log-file 参数值'), { target: { value: '/tmp/changed.log' } });
  const select = screen.getByLabelText('参数名') as HTMLSelectElement;
  const flags = () => [...select.options].map(o => o.value);
  expect(flags()).toEqual(['', '--ctx-size']);
  fireEvent.click(screen.getByRole('button', { name: '展开其他已知参数（7）' }));
  expect(flags()).toEqual(expect.arrayContaining(['-ot', '--log-file']));
  expect(flags()).not.toContain('--port');
  expect(flags()).not.toContain('--mystery-flag');
  fireEvent.click(screen.getByRole('button', { name: '展开未知参数（2）' }));
  expect(flags()).toContain('--mystery-flag');
  fireEvent.click(screen.getByRole('button', { name: '收起未知参数（2）' }));
  fireEvent.input(screen.getByRole('searchbox'), { target: { value: 'CUSTOM DIR' } });
  expect(flags()).toEqual(['', '--extra']);
  fireEvent.change(select, { target: { value: '--extra' } });
  expect(screen.getByText('Read a custom directory')).toBeTruthy();
  fireEvent.input(screen.getByLabelText('参数值'), { target: { value: '/models/new' } });
  fireEvent.click(screen.getByRole('button', { name: '添加参数' }));
  saveOnly();
  await screen.findByText(/^修订 #\d+ 已保存/);
  const saved = requests.find(r => r.method === 'PUT')?.body as { config: { Args: unknown[] } };
  expect(saved.config.Args).toEqual(expect.arrayContaining([
    { flag: '--log-file', value: '/tmp/changed.log' }, { flag: '--extra', value: '/models/new' },
  ]));
});

it('shows 409 manual_edit diff modal with both main-file and drop-in diffs and supports abandon and force_overwrite', async () => {
  let rejectOnce = true;
  handlers['PUT /api/instances/inst-1'] = ({ body }) => {
    const payload = body as { force_overwrite?: boolean };
    if (rejectOnce && !payload.force_overwrite) {
      return {
        status: 409,
        body: {
          code: 'manual_edit',
          error: '服务定义已被手工修改',
          manual_edit: {
            BodyMismatch: true,
            RecordMismatch: true,
            DropInPaths: ['/home/u/.config/systemd/user/llm-chatbot.service.d/override.conf'],
            Diff: '--- drop-in/override.conf\n+[Service]\n+Environment=FOO=bar',
          },
          diff: '--- current\n+++ expected\n-ExecStart=/old\n+ExecStart=/new',
        },
      };
    }
    return currentDetail.instance;
  };
  handlers['POST /api/instances/inst-1/rollback'] = () => currentDetail.instance;

  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });

  // Trigger save -> 409 manual_edit modal displays BOTH main file diff and drop-in override diff.
  editContext('24576');
  saveOnly();
  const dialog = await screen.findByRole('dialog', { name: '服务定义在别处被改过' });
  expect(dialog.textContent).toContain('主服务定义文件与工具生成的正文不一致');
  expect(dialog.textContent).toContain('可能被恢复成了旧版文件');
  expect(dialog.textContent).toContain('override.conf');
  expect(dialog.textContent).toContain('主服务文件差异');
  expect(dialog.textContent).toContain('+ExecStart=/new');
  expect(dialog.textContent).toContain('drop-in 覆盖文件差异');
  expect(dialog.textContent).toContain('+Environment=FOO=bar');

  // Abandon closes modal without retrying.
  fireEvent.click(within(dialog).getByRole('button', { name: '取消，保留草稿' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(context().value).toBe('24576');
  expect(requests.filter(r => r.method === 'PUT' && r.path === '/api/instances/inst-1')).toHaveLength(1);

  // Trigger again and click Overwrite & Continue -> retries with force_overwrite: true.
  saveOnly();
  const dialog2 = await screen.findByRole('dialog', { name: '服务定义在别处被改过' });
  rejectOnce = false;
  fireEvent.click(within(dialog2).getByRole('button', { name: '覆盖外部修改并继续' }));
  await screen.findByText(/^修订 #\d+ 已保存/);

  const putCalls = requests.filter(r => r.method === 'PUT' && r.path === '/api/instances/inst-1');
  expect((putCalls.at(-1)?.body as { force_overwrite?: boolean }).force_overwrite).toBe(true);

  // Rollback to historical revision #1.
  const row = within(screen.getByRole('region', { name: '修订历史' })).getByRole('group', { name: '修订 #1' });
  fireEvent.click(within(row).getByRole('button', { name: '回退到此修订' }));
  // 对照就在这一行下面，确认后才提交。
  expect(row.textContent).toContain('和当前配置没有差别');
  expect(requests.some(r => r.path === '/api/instances/inst-1/rollback')).toBe(false);
  fireEvent.click(within(row).getByRole('button', { name: '确认回退到此修订' }));
  await waitFor(() => expect(requests.some(r => r.path === '/api/instances/inst-1/rollback')).toBe(true));
  const rbReq = requests.find(r => r.method === 'POST' && r.path === '/api/instances/inst-1/rollback');
  expect(rbReq?.body).toEqual({ revision_id: 'rev-1' });
});

it('uses ModalFrame focus trapping, Escape dismissal, and inert closing on delete confirmation', async () => {
  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });

  const deleteTrigger = screen.getByRole('button', { name: '更多操作' }) as HTMLButtonElement;
  await pickMore(/删除生产实例/);

  const dialog = await screen.findByRole('dialog', { name: '删除生产实例' });
  const cancelBtn = within(dialog).getByRole('button', { name: '取消' });
  const confirmBtn = within(dialog).getByRole('button', { name: '确认删除生产实例' });
  expect(document.activeElement).toBe(cancelBtn);

  fireEvent.keyDown(cancelBtn, { key: 'Tab' });
  expect(document.activeElement).toBe(confirmBtn);
  fireEvent.keyDown(confirmBtn, { key: 'Tab' });
  expect(document.activeElement).toBe(within(dialog).getByRole('link', { name: '先去接管页恢复原服务' }));
  cancelBtn.focus();

  fireEvent.keyDown(cancelBtn, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(deleteTrigger);
  expect(requests.some(r => r.method === 'DELETE')).toBe(false);

  // Closing with animation marks backdrop inert and ignores clicks on confirm button.
  await pickMore(/删除生产实例/);
  const dialog2 = await screen.findByRole('dialog', { name: '删除生产实例' });
  const backdrop = dialog2.parentElement!;
  vi.spyOn(backdrop, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 600));
  const confirm2 = within(dialog2).getByRole('button', { name: '确认删除生产实例' });
  fireEvent.click(within(dialog2).getByRole('button', { name: '取消' }));
  expect(backdrop.getAttribute('aria-hidden')).toBe('true');
  expect(backdrop.hasAttribute('inert')).toBe(true);
  fireEvent.click(confirm2);
  expect(requests.some(r => r.method === 'DELETE')).toBe(false);
});

it('links to the shared autostart order and requires confirmation with data-preservation notice before deleting', async () => {
  handlers['DELETE /api/instances/inst-1'] = () => ({ ok: true });
  const onNavigate = vi.fn();

  render(<InstanceDetailPage instanceId="inst-1" onNavigate={onNavigate} />);
  await screen.findByRole('heading', { name: 'chatbot' });
  expect(screen.getByText('第 1 位启动')).toBeTruthy();
  fireEvent.click(screen.getByRole('link', { name: '调整' }));
  expect(onNavigate).toHaveBeenCalledWith('/settings?instance=inst-1#autostart');

  await pickMore(/删除生产实例/);
  const delDialog = await screen.findByRole('dialog', { name: '删除生产实例' });
  expect(delDialog.textContent).toContain('模型权重和历史监控数据保留');
  // 接管来的实例要先提醒恢复的事。
  expect(delDialog.textContent).toContain('删除不会恢复原服务 llama-chatbot.service');

  fireEvent.click(within(delDialog).getByRole('button', { name: '确认删除生产实例' }));
  await waitFor(() => expect(onNavigate).toHaveBeenCalledWith('/'));
  expect(requests.some(r => r.method === 'DELETE' && r.path === '/api/instances/inst-1')).toBe(true);
});

it('shows editable known flags first and replaces obsolete descriptions in legacy framework records', async () => {
  handlers['GET /api/frameworks'] = () => ({ frameworks: [{ ...framework,
    unknown_flags: [{ flag: '--mystery-flag', description: '工具不了解此参数的含义，禁止远程修改' }],
  }] });
  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });
  openArgs();
  const select = screen.getByLabelText('参数名') as HTMLSelectElement;
  const flags = () => [...select.options].map(o => o.value);
  expect(flags()).toEqual(expect.arrayContaining(['--ctx-size', '--log-file']));
  expect(flags()).not.toContain('--port');
  expect(flags()).not.toContain('--mystery-flag');
  expect(screen.getByText(/刷新探测.*更新参数分类/)).toBeTruthy();
  expect(screen.getByText('暂未获取参数说明，请点击刷新探测获取')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '展开未知参数（1）' }));
  expect(flags()).toContain('--mystery-flag');
  fireEvent.change(select, { target: { value: '--mystery-flag' } });
  expect(screen.queryByText(/禁止远程修改/)).toBeNull();
});

it('shows warning badge and banner for disconnected systemd status, disables lifecycle actions, keeps refresh enabled, and does not confuse with failed', async () => {
  const reason = 'systemd 连接断开，正在重连：EOF';
  currentDetail = makeDetail({
    status: {
      ...makeDetail().status,
      State: 'disconnected',
      Reason: reason,
      TailLogs: '',
      CrashLoop: false,
    },
  });

  const { container } = render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });

  const mark = container.querySelector('.page-head .status-mark')!;
  expect(mark.textContent).toBe('连接断开');
  expect(mark.querySelector('.status-dot.warn')).toBeTruthy();

  const banner = container.querySelector('.banner.warn');
  expect(banner?.textContent).toContain('连接断开');
  expect(banner?.textContent).toContain(reason);

  // Must not confuse disconnected status with instance failure logs.
  expect(screen.queryByRole('region', { name: '启动失败的原因' })).toBeNull();

  // 状态不明时不给启停按钮，只能刷新。
  for (const name of ['启动', '停止', '重启']) expect(screen.queryByRole('button', { name })).toBeNull();
  const refreshBtn = screen.getByRole('button', { name: '刷新状态' });
  await waitFor(() => expect(refreshBtn.hasAttribute('disabled')).toBe(false));
  // 改了参数只能先保存，不能顺便重启。
  editContext('24576');
  expect(screen.getByRole('button', { name: '只保存' }).classList.contains('primary')).toBe(true);
  expect(screen.queryByRole('button', { name: /保存并/ })).toBeNull();

  // Refreshing after reconnect restores normal running controls.
  currentDetail = makeDetail();
  fireEvent.click(refreshBtn);
  await waitFor(() => expect(statusText(container)).toBe('运行中'));
  expect(screen.getByRole('button', { name: '停止' }).hasAttribute('disabled')).toBe(false);
  expect(screen.getByRole('button', { name: '重启' }).hasAttribute('disabled')).toBe(false);
});

it('polls starting instance every 2s, preserves unsaved draft, allows stopping mid-startup, and cleans up timer', async () => {
  currentDetail = makeDetail({
    status: { ...makeDetail().status, State: 'starting', ActiveState: 'activating', SubState: 'start' },
  });
  let detailCalls = 0;
  handlers['GET /api/instances/inst-1'] = () => {
    detailCalls++;
    return { ...currentDetail, instance: { ...currentDetail.instance, Config: { ...currentDetail.instance.Config } } };
  };
  handlers['POST /api/instances/inst-1/stop'] = () => {
    currentDetail = makeDetail({
      status: { ...makeDetail().status, State: 'stopped', ActiveState: 'inactive', SubState: 'dead' },
    });
    return { ok: true };
  };

  vi.useFakeTimers();
  const { container, unmount } = render(<InstanceDetailPage instanceId="inst-1" />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(statusText(container)).toBe('启动中');
  expect(detailCalls).toBe(1);

  // Open advanced config and edit an unsaved field while starting.
  openFold(/^模型权重/);
  const modelInput = screen.getByLabelText(/模型权重路径/) as HTMLInputElement;
  fireEvent.input(modelInput, { target: { value: '/models/unsaved-edit.gguf' } });

  // After 2s, poll runs without wiping unsaved ArgsEditor draft.
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(detailCalls).toBe(2);
  expect(modelInput.value).toBe('/models/unsaved-edit.gguf');

  // Stop button is enabled during starting and stops polling once state leaves starting.
  const stopBtn = screen.getByRole('button', { name: '停止' });
  expect(stopBtn.hasAttribute('disabled')).toBe(false);
  await act(async () => {
    fireEvent.click(stopBtn);
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(requests.some(r => r.method === 'POST' && r.path === '/api/instances/inst-1/stop')).toBe(true);
  expect(statusText(container)).toBe('已停止');

  const callsAfterStop = detailCalls;
  await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
  expect(detailCalls).toBe(callsAfterStop);
  unmount();
  vi.useRealTimers();
});

it('renames in place, applies at once, and undoes without touching the draft or the service', async () => {
  const saved: unknown[] = [];
  handlers['PUT /api/instances/inst-1/display-name'] = ({ body }) => {
    const { display_name } = body as { display_name: string };
    saved.push(display_name);
    if (display_name === '写作') return { status: 409, body: { code: 'conflict', error: '已经有生产实例显示为「写作」，请换一个名称' } };
    currentDetail = { ...currentDetail, instance: { ...currentDetail.instance, DisplayName: display_name === 'chatbot' ? '' : display_name } };
    return currentDetail.instance;
  };
  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });
  openArgs();
  const heading = () => screen.getByRole('heading', { level: 1 }).textContent;
  const open = () => { fireEvent.click(screen.getByRole('button', { name: '修改显示名称' })); return screen.getByLabelText('显示名称') as HTMLInputElement; };
  const submit = (value: string) => { const input = screen.getByLabelText('显示名称'); fireEvent.input(input, { target: { value } }); fireEvent.submit(input.closest('form')!); };

  // Escape 取消，焦点回到铅笔。
  const input = open();
  expect(input.value).toBe('chatbot');
  expect(document.activeElement).toBe(input);
  fireEvent.input(input, { target: { value: '不要保存' } });
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(heading()).toBe('chatbot');
  expect(document.activeElement).toBe(screen.getByRole('button', { name: '修改显示名称' }));

  // 没改就不发请求，太长时说明原因。
  open(); submit(' chatbot ');
  await screen.findByRole('heading', { name: 'chatbot' });
  open(); submit('长'.repeat(41));
  expect(screen.getByRole('alert').textContent).toBe('最长 40 个字，现在有 41 个。');
  expect(saved).toEqual([]);

  // 服务端拒绝时保留输入。
  submit('写作');
  await screen.findByText('已经有生产实例显示为「写作」，请换一个名称');
  expect((screen.getByLabelText('显示名称') as HTMLInputElement).value).toBe('写作');

  submit('  日常 聊天 ');
  await screen.findByText('已改名为「日常 聊天」。');
  expect(heading()).toBe('日常 聊天');
  expect(screen.getByText('llm-chatbot.service')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '只保存' })).toBeNull();
  await pickMore(/删除生产实例/);
  const dialog = await screen.findByRole('dialog', { name: '删除生产实例' });
  expect(dialog.textContent).toContain('删除生产实例 日常 聊天？');
  expect(dialog.textContent).toContain('对应的服务是 llm-chatbot.service。');
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  fireEvent.click(screen.getByRole('button', { name: '撤销' }));
  await screen.findByText('已恢复成 chatbot。');
  expect(heading()).toBe('chatbot');

  // 清空等于恢复服务名，已经是服务名就不用再存。
  open(); submit('临时');
  await screen.findByText('已改名为「临时」。');
  open(); submit('  ');
  await screen.findByText('已恢复成 chatbot。');
  expect(saved).toEqual(['写作', '日常 聊天', '', '临时', '']);
  expect(requests.filter(r => r.method !== 'GET' && !r.path.endsWith('/display-name') && !r.path.startsWith('/api/auth'))).toEqual([]);
});

it('displays four-framework metric scope summaries, hides llama templates for Python frameworks, adapts companions, and blocks Python HTTPS/root-path flags', async () => {
  // 1. llama.cpp instance shows KV cache scope including reusable prompt cache.
  const first = render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });
  const scope = () => { fireEvent.click(screen.getByRole('button', { name: '指标口径' })); return screen.getByRole('dialog', { name: '指标口径' }).textContent; };
  const llama = scope();
  expect(llama).toContain('包含留在槽里供复用的提示缓存');
  expect(llama).not.toContain('按解码步统计');
  first.unmount();

  // 2. vLLM instance shows active-only KV cache scope + step-based token interval scope, hides llama presets & empty companions, and blocks --ssl-keyfile/--ssl-certfile/--root-path.
  const vllmFw: FrameworkVersion = {
    ...framework,
    id: 'fw-vllm',
    framework: 'vllm',
    version: '0.29.0',
    capabilities: {
      '--max-model-len': { ...framework.capabilities!['--ctx-size'], canonical: '--max-model-len', common: true, description: '最大上下文' },
      '--ssl-keyfile': { ...framework.capabilities!['--log-file'], canonical: '--ssl-keyfile', common: true, description: 'SSL key' },
      '--ssl-certfile': { ...framework.capabilities!['--log-file'], canonical: '--ssl-certfile', common: true, description: 'SSL cert' },
      '--root-path': { ...framework.capabilities!['--log-file'], canonical: '--root-path', common: true, description: 'Root path' },
    },
    unknown_flags: null,
  };
  currentDetail = makeDetail({
    instance: {
      ...makeDetail().instance,
      Config: {
        ...makeDetail().instance.Config,
        FrameworkVersionID: 'fw-vllm',
        CompanionPaths: null,
        Args: [{ flag: '--max-model-len', value: '32768' }],
      },
    },
  });
  handlers['GET /api/frameworks'] = () => ({ frameworks: [vllmFw] });

  const second = render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });
  const vllm = scope();
  expect(vllm).toContain('仅统计活跃请求占用，不含可淘汰提示缓存');
  expect(vllm).toContain('按解码步统计，开启投机解码时一步可能产出多个 token');
  expect(screen.queryByRole('group', { name: '套用模板' })).toBeNull();

  openFold(/^模型权重/);
  expect(screen.queryByLabelText(/配套权重/)).toBeNull();
  openArgs();
  const select = screen.getByLabelText('参数名') as HTMLSelectElement;
  for (const flag of ['--ssl-keyfile', '--ssl-certfile', '--root-path']) {
    const opt = [...select.options].find(o => o.value === flag)!;
    expect(opt.disabled).toBe(true);
  }
  second.unmount();

  // 3. KTransformers shows single-path --kt-weight-path companion input and active-only KV cache scope.
  const ktFw: FrameworkVersion = { ...vllmFw, id: 'fw-kt', framework: 'ktransformers', version: '0.7.2' };
  currentDetail = makeDetail({
    instance: {
      ...makeDetail().instance,
      Config: {
        ...makeDetail().instance.Config,
        FrameworkVersionID: 'fw-kt',
        CompanionPaths: ['/models/kt-experts.gguf'],
        Args: [],
      },
    },
  });
  handlers['GET /api/frameworks'] = () => ({ frameworks: [ktFw] });

  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });
  const kt = scope();
  expect(kt).toContain('仅统计活跃请求占用，不含可淘汰提示缓存');
  expect(kt).not.toContain('按解码步统计');
  openFold(/^模型权重/);
  const ktComp = screen.getByLabelText('专家权重目录（--kt-weight-path）') as HTMLInputElement;
  expect(ktComp.tagName).toBe('INPUT');
  expect(ktComp.value).toBe('/models/kt-experts.gguf');
});

it('fetches startup OOM diagnosis on failed instance, displays evidence and eviction link, and backfills suggested changes into ArgsEditor', async () => {
  const onNavigate = vi.fn();
  const GiB = 1024 ** 3;
  const oomDiag: OOMDiagnosis = {
    kind: 'ram_oom',
    summary: '进程因系统内存耗尽被内核 OOM 终止',
    evidence: 'memory.events oom_kill incremented by 1',
    oom_kill_delta: 1,
    invocation_id: 'inv-fail-1',
    suggested_changes: [
      { flag: '--ctx-size', action: 'set', old_value: '16384', new_value: '8192', reason: '减小上下文长度降低内存占用' },
      { flag: '--log-file', action: 'remove', old_value: '/tmp/chatbot.log', reason: '移除非必要参数' },
      { flag: '--n-gpu-layers', action: 'set', new_value: '48', reason: '提高显存卸载比例释放内存' },
    ],
    eviction: {
      target_tier: 'speed',
      instances: [
        { instance_id: 'inst-2', name: 'writer', reclaim_vram_bytes: 0, reclaim_ram_bytes: 12 * GiB },
      ],
      reclaim_vram_bytes: 0,
      reclaim_ram_bytes: 12 * GiB,
      can_fit_after: true,
      summary: '停用 writer 可释放约 12 GiB 内存',
    },
  };

  currentDetail = makeDetail({
    status: {
      ...makeDetail().status,
      State: 'failed',
      InvocationID: 'inv-fail-1',
      Reason: 'oom-kill',
      TailLogs: 'Killed',
    },
  });
  handlers['GET /api/instances/inst-1/oom-diagnosis'] = () => oomDiag;
  handlers['PUT /api/instances/inst-1'] = ({ body }) => {
    const payload = body as { config: InstanceDetail['instance']['Config'] };
    currentDetail = { ...currentDetail, instance: { ...currentDetail.instance, Config: payload.config } };
    return currentDetail.instance;
  };

  render(<InstanceDetailPage instanceId="inst-1" onNavigate={onNavigate} />);
  const oomSection = await screen.findByRole('region', { name: '启动失败的原因' });
  await within(oomSection).findByText('启动失败，内存不足');
  expect(oomSection.textContent).toContain('内核因内存不足终止了进程 1 次');
  expect(oomSection.textContent).toContain('memory.events oom_kill incremented by 1');
  expect(within(oomSection).queryByRole('button', { name: /停止|停用/ })).toBeNull();

  // 只给链接，在新标签页打开，不替人停止。
  const evict = within(oomSection).getByRole('link', { name: '打开 writer 的详情' });
  expect(evict.getAttribute('href')).toBe('/instances/inst-2');
  expect(evict.getAttribute('target')).toBe('_blank');
  expect(onNavigate).not.toHaveBeenCalled();

  // 填进表单以后还要自己核对和保存。
  expect(screen.getByRole('button', { name: /^其他参数/ }).getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(within(oomSection).getByRole('button', { name: '应用建议参数' }));
  expect(screen.getByRole('button', { name: /^其他参数/ }).getAttribute('aria-expanded')).toBe('true');
  expect(oomSection.textContent).toContain('还没有保存');
  expect(context().value).toBe('8192');
  expect(screen.queryByLabelText('--log-file 参数值')).toBeNull();
  expect((screen.getByLabelText('--n-gpu-layers 参数值') as HTMLInputElement).value).toBe('48');

  // Saving persists the backfilled args.
  saveOnly();
  await screen.findByText(/^修订 #\d+ 已保存/);
  const saved = requests.find(r => r.method === 'PUT' && r.path === '/api/instances/inst-1')?.body as {
    config: { Args: { flag: string; value?: string }[] };
  };
  expect(saved.config.Args).toEqual(expect.arrayContaining([
    { flag: '--ctx-size', value: '8192' },
    { flag: '--n-gpu-layers', value: '48' },
  ]));
  expect(saved.config.Args.some(a => a.flag === '--log-file')).toBe(false);
});

it('uses inline status.OOMDiagnosis without redundant fetch and shows backfill notice on Python frameworks where presets are hidden', async () => {
  const vllmFw: FrameworkVersion = {
    ...framework,
    id: 'fw-vllm',
    framework: 'vllm',
    version: '0.29.0',
    capabilities: {
      '--gpu-memory-utilization': {
        ...framework.capabilities!['--ctx-size'],
        canonical: '--gpu-memory-utilization',
        aliases: null,
        value_type: 'float',
        common: true,
        description: '显存占用上限比例',
      },
    },
    unknown_flags: null,
  };
  const inlineDiag: OOMDiagnosis = {
    kind: 'mlock_failed',
    summary: '系统锁页内存上限不足',
    evidence: 'mlock failed: Cannot allocate memory',
    oom_kill_delta: 0,
    invocation_id: 'inv-vllm-fail',
    suggested_changes: [
      { flag: '--gpu-memory-utilization', action: 'set', old_value: '0.92', new_value: '0.80', reason: '降低显存上限比例' },
    ],
  };

  currentDetail = makeDetail({
    instance: {
      ...makeDetail().instance,
      Config: {
        ...makeDetail().instance.Config,
        FrameworkVersionID: 'fw-vllm',
        CompanionPaths: null,
        Args: [{ flag: '--gpu-memory-utilization', value: '0.92' }],
      },
    },
    status: {
      ...makeDetail().status,
      State: 'failed',
      InvocationID: 'inv-vllm-fail',
      Reason: 'mlock failed',
      OOMDiagnosis: inlineDiag,
    },
  });
  handlers['GET /api/frameworks'] = () => ({ frameworks: [vllmFw] });

  render(<InstanceDetailPage instanceId="inst-1" />);
  const oomSection = await screen.findByRole('region', { name: '启动失败的原因' });
  expect(oomSection.textContent).toContain('启动失败，内存锁页失败');
  expect(requests.some(r => r.path === '/api/instances/inst-1/oom-diagnosis')).toBe(false);

  fireEvent.click(within(oomSection).getByRole('button', { name: '应用建议参数' }));
  expect((screen.getByLabelText('--gpu-memory-utilization 参数值') as HTMLInputElement).value).toBe('0.80');
  expect(oomSection.textContent).toContain('建议参数已经填到表单里，还没有保存');
  expect(screen.getByRole('region', { name: '未保存的参数' }).textContent).toContain('--gpu-memory-utilization 0.92 → 0.80');
});

it('uses async=1 on start button, enters starting polling immediately, and displays immediate failed status + diagnosis', async () => {
  currentDetail = makeDetail({
    status: { ...makeDetail().status, State: 'stopped', ActiveState: 'inactive', SubState: 'dead' },
  });
  let detailCalls = 0;
  handlers['GET /api/instances/inst-1'] = () => {
    detailCalls++;
    return currentDetail;
  };
  handlers['POST /api/instances/inst-1/start'] = () => {
    const nextStatus = { ...currentDetail.status, State: 'starting' as const, ActiveState: 'activating', SubState: 'start' };
    currentDetail = { ...currentDetail, status: nextStatus };
    return nextStatus;
  };

  vi.useFakeTimers();
  const { container, unmount } = render(<InstanceDetailPage instanceId="inst-1" />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(statusText(container)).toBe('已停止');

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '启动' }));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(requests.some(r => r.method === 'POST' && r.path === '/api/instances/inst-1/start' && r.search === '?async=1')).toBe(true);
  expect(statusText(container)).toBe('启动中');

  // 2s poll observes transition from starting -> running.
  const callsBeforePoll = detailCalls;
  currentDetail = makeDetail({ status: { ...makeDetail().status, State: 'running' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(detailCalls).toBe(callsBeforePoll + 1);
  expect(statusText(container)).toBe('运行中');
  unmount();
  vi.useRealTimers();

  // Immediate failed response from start?async=1 renders failure and inline OOM diagnosis immediately.
  currentDetail = makeDetail({
    status: { ...makeDetail().status, State: 'stopped', ActiveState: 'inactive', SubState: 'dead' },
  });
  handlers['POST /api/instances/inst-1/start'] = () => ({
    ...currentDetail.status,
    State: 'failed',
    Reason: 'out of memory during launch',
    TailLogs: 'CUDA out of memory',
    InvocationID: 'inv-fast-fail',
    OOMDiagnosis: {
      kind: 'vram_oom',
      summary: '显存不足以加载模型',
      evidence: 'CUDA out of memory',
      oom_kill_delta: 0,
      invocation_id: 'inv-fast-fail',
      suggested_changes: [],
    },
  });

  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });
  fireEvent.click(screen.getByRole('button', { name: '启动' }));
  const failure = await screen.findByRole('region', { name: '启动失败的原因' });
  await within(failure).findByText('显存不足以加载模型');
  expect(failure.textContent).toContain('out of memory during launch');
});

it('tolerates commandPreview, frameworks, and instances auxiliary request failures so broken instances remain inspectable and editable', async () => {
  currentDetail = makeDetail({
    status: {
      ...makeDetail().status,
      State: 'failed',
      Reason: 'invalid parameter',
      TailLogs: 'unknown flag: --broken-flag',
    },
  });
  handlers['GET /api/instances/inst-1/command-preview'] = () => ({
    status: 400,
    body: { code: 'invalid_argument', error: '无法生成启动命令：参数无效' },
  });
  handlers['GET /api/frameworks'] = () => ({
    status: 500,
    body: { code: 'internal_error', error: '框架探测列表暂不可用' },
  });
  handlers['GET /api/instances'] = () => ({
    status: 500,
    body: { code: 'internal_error', error: '实例列表读取超时' },
  });

  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });

  // Core instance details, failure logs, controls, and ArgsEditor remain fully accessible.
  expect(screen.getByText(/unknown flag: --broken-flag/)).toBeTruthy();
  expect(screen.getByRole('button', { name: '停止' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '回退到修订 #1 并启动' })).toBeTruthy();

  // Auxiliary errors appear as localized warnings without blocking the page.
  openFold(/^启动命令/);
  expect(screen.getByText(/无法生成启动命令：参数无效/)).toBeTruthy();
  expect(screen.getByText(/框架探测列表暂不可用/)).toBeTruthy();
  expect(screen.getByText(/实例列表读取超时/)).toBeTruthy();

  expect(context().value).toBe('16384');
  openArgs();
  expect(screen.getByLabelText('--log-file 参数值')).toBeTruthy();
});

it('preserves unsaved ArgsEditor draft when polling updates UpdatedAt upon async startup completion', async () => {
  currentDetail = makeDetail({
    status: { ...makeDetail().status, State: 'starting', ActiveState: 'activating', SubState: 'start' },
  });
  let pollNum = 0;
  handlers['GET /api/instances/inst-1'] = () => {
    pollNum++;
    if (pollNum === 1) return currentDetail;
    // Startup completes: UpdatedAt advances and Config is a fresh object, while ID and CurrentRevisionID are unchanged.
    return {
      ...currentDetail,
      instance: {
        ...currentDetail.instance,
        UpdatedAt: currentDetail.instance.UpdatedAt + 5000,
        LastHealthyRevisionID: currentDetail.instance.CurrentRevisionID,
        Config: { ...currentDetail.instance.Config },
      },
      status: { ...currentDetail.status, State: 'running', ActiveState: 'active', SubState: 'running' },
    };
  };

  vi.useFakeTimers();
  const { container, unmount } = render(<InstanceDetailPage instanceId="inst-1" />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(statusText(container)).toBe('启动中');

  const ctxInput = context();
  fireEvent.input(ctxInput, { target: { value: '24576' } });
  expect(ctxInput.value).toBe('24576');

  // Poll fires after 2s -> instance becomes running with newer UpdatedAt, yet unsaved edit 24576 is preserved!
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(statusText(container)).toBe('运行中');
  expect(context().value).toBe('24576');

  unmount();
  vi.useRealTimers();
});

it('keeps polling with 2s->4s->6s backoff across disconnected/unavailable/errors and resumes after concurrent manual refresh', async () => {
  currentDetail = makeDetail({
    status: { ...makeDetail().status, State: 'starting', ActiveState: 'activating', SubState: 'start' },
  });
  let detailCalls = 0;
  let throwNext = false;
  let deferNextPoll = false;
  let resolveDeferredPoll: ((d: InstanceDetail) => void) | null = null;

  handlers['GET /api/instances/inst-1'] = () => {
    detailCalls++;
    if (throwNext) {
      throwNext = false;
      throw new TypeError('temporary network failure');
    }
    if (deferNextPoll) {
      deferNextPoll = false;
      return new Promise<InstanceDetail>(resolve => { resolveDeferredPoll = resolve; });
    }
    return currentDetail;
  };

  vi.useFakeTimers();
  const { container, unmount } = render(<InstanceDetailPage instanceId="inst-1" />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(detailCalls).toBe(1);
  expect(statusText(container)).toBe('启动中');

  // Concurrent manual refresh while an in-flight starting poll is pending must NOT permanently stop polling.
  deferNextPoll = true;
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(detailCalls).toBe(2);
  expect(resolveDeferredPoll).not.toBeNull();

  // Trigger manual refresh (increments detailSeq) while poll #2 is still in flight; loadAll returns starting.
  fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
  await act(async () => {
    fireEvent.click(screen.getByRole('menuitem', { name: '刷新状态' }));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(detailCalls).toBe(3);

  // Settle stale in-flight poll #2 after manual refresh completed.
  await act(async () => {
    resolveDeferredPoll?.(currentDetail);
    await Promise.resolve();
  });

  // Next 2s poll still fires cleanly and observes transition to disconnected.
  currentDetail = makeDetail({
    status: { ...makeDetail().status, State: 'disconnected', Reason: 'systemd 重连中' },
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(detailCalls).toBe(4);
  expect(statusText(container)).toBe('连接断开');

  // Degraded backoff sequence: 2s -> 4s -> 6s (capped at 6s).
  currentDetail = makeDetail({
    status: { ...makeDetail().status, State: 'unavailable', Reason: '状态查询暂不可用' },
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(1999); });
  expect(detailCalls).toBe(4);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(detailCalls).toBe(5);
  expect(statusText(container)).toBe('不可用');

  // Second degraded interval is 4s (hits transient network error, continues backing off to 6s cap).
  throwNext = true;
  await act(async () => { await vi.advanceTimersByTimeAsync(3999); });
  expect(detailCalls).toBe(5);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(detailCalls).toBe(6);

  // Third degraded interval is capped at 6s -> returns starting, resetting interval back to 2s.
  currentDetail = makeDetail({
    status: { ...makeDetail().status, State: 'starting', ActiveState: 'activating', SubState: 'start' },
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(5999); });
  expect(detailCalls).toBe(6);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(detailCalls).toBe(7);
  expect(statusText(container)).toBe('启动中');

  // Back in starting: polls again after 2s and settles into running.
  currentDetail = makeDetail({
    status: { ...makeDetail().status, State: 'running', ActiveState: 'active', SubState: 'running' },
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(detailCalls).toBe(8);
  expect(statusText(container)).toBe('运行中');

  // Stops polling once running.
  await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
  expect(detailCalls).toBe(8);

  unmount();
  vi.useRealTimers();
});

it('R3-M6: binds manual_edit overwrite confirmation to original baseRevisionId so concurrent polling revision updates trigger 409 revision_conflict instead of silent overwrite', async () => {
  currentDetail = makeDetail({
    status: { ...makeDetail().status, State: 'starting', ActiveState: 'activating', SubState: 'start' },
  });
  const putPayloads: { base_revision_id?: string; force_overwrite?: boolean }[] = [];

  handlers['PUT /api/instances/inst-1'] = ({ body }) => {
    const payload = body as { base_revision_id?: string; force_overwrite?: boolean };
    putPayloads.push(payload);
    if (!payload.force_overwrite) {
      return {
        status: 409,
        body: {
          code: 'manual_edit',
          error: '服务定义已被手工修改',
          manual_edit: {
            BodyMismatch: true,
            RecordMismatch: false,
            DropInPaths: null,
            Diff: '',
          },
          diff: '--- current\n+++ expected\n-ExecStart=/old\n+ExecStart=/new',
        },
      };
    }
    if (payload.base_revision_id !== currentDetail.instance.CurrentRevisionID) {
      return {
        status: 409,
        body: { code: 'revision_conflict', error: '实例配置已在其他页面更新，请刷新后重试' },
      };
    }
    return currentDetail.instance;
  };

  vi.useFakeTimers();
  const { unmount } = render(<InstanceDetailPage instanceId="inst-1" />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });

  // Edit --ctx-size on rev-2 and save -> 409 manual_edit opens confirmation modal.
  editContext('24576');
  await act(async () => {
    saveOnly();
    await vi.advanceTimersByTimeAsync(0);
  });

  const dialog = screen.getByRole('dialog', { name: '服务定义在别处被改过' });
  expect(putPayloads).toHaveLength(1);
  expect(putPayloads[0]).toMatchObject({ base_revision_id: 'rev-2' });

  // While confirmation modal is open, another client saves rev-3 and background poll refreshes detail to rev-3.
  currentDetail = makeDetail({
    instance: {
      ...currentDetail.instance,
      CurrentRevisionID: 'rev-3',
      Config: {
        ...currentDetail.instance.Config,
        Args: [{ flag: '--ctx-size', value: '32768' }],
      },
    },
    status: { ...currentDetail.status, State: 'starting', ActiveState: 'activating', SubState: 'start' },
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });

  // Confirming overwrite MUST reuse original base_revision_id: rev-2 (not polled rev-3), letting backend reject with 409 revision_conflict.
  await act(async () => {
    fireEvent.click(within(dialog).getByRole('button', { name: '覆盖外部修改并继续' }));
    await vi.advanceTimersByTimeAsync(0);
  });

  expect(putPayloads).toHaveLength(2);
  expect(putPayloads[1]).toMatchObject({
    base_revision_id: 'rev-2',
    force_overwrite: true,
  });
  expect(screen.queryByRole('dialog')).toBeNull();
  const alert = screen.getByRole('alert');
  expect(alert.textContent).toContain('配置已在其他地方更新');
  expect(context().value).toBe('24576');
  expect(within(alert).getByRole('button', { name: '载入最新配置' })).toBeTruthy();

  unmount();
  vi.useRealTimers();
});

it('ignores a detail read started before rename and clears its loading state', async () => {
  const old = makeDetail();
  let holdRead = false;
  let releaseRead!: (detail: InstanceDetail) => void;
  handlers['GET /api/instances/inst-1'] = () => {
    if (holdRead) {
      holdRead = false;
      return new Promise(resolve => { releaseRead = resolve; });
    }
    return currentDetail;
  };
  handlers['PUT /api/instances/inst-1/display-name'] = ({ body }) => {
    const { display_name } = body as { display_name: string };
    currentDetail = { ...currentDetail, instance: { ...currentDetail.instance, DisplayName: display_name } };
    return currentDetail.instance;
  };
  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });
  holdRead = true;
  await pickMore(/刷新状态/);
  await waitFor(() => expect(releaseRead).toBeTypeOf('function'));

  fireEvent.click(screen.getByRole('button', { name: '修改显示名称' }));
  const input = screen.getByLabelText('显示名称');
  fireEvent.input(input, { target: { value: '新名称' } });
  fireEvent.submit(input.closest('form')!);
  await screen.findByRole('heading', { name: '新名称' });
  await waitFor(() => expect(screen.getByRole('button', { name: '更多操作' }).hasAttribute("disabled")).toBe(false));

  await act(async () => { releaseRead(old); });
  await screen.findByText('已改名为「新名称」。');
  expect(screen.getByRole('heading', { name: '新名称' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
  expect((await screen.findByRole('menuitem', { name: '刷新状态' })).hasAttribute('disabled')).toBe(false);
});

it.each([
  ['stop', async () => { fireEvent.click(screen.getByRole('button', { name: '停止' })); return screen.getByRole('button', { name: '确认停止' }); }, '状态变了'],
  ['restart', async () => { fireEvent.click(screen.getByRole('button', { name: '重启' })); return screen.getByRole('button', { name: '确认重启' }); }, '状态变了'],
  ['save and restart', async () => {
    editContext('24576');
    fireEvent.click(screen.getByRole('button', { name: '保存并重启' }));
    return screen.getByRole('button', { name: '确认保存并重启' });
  }, '配置变了'],
  ['rollback and start', async () => {
    fireEvent.click(screen.getByRole('button', { name: '回退到修订 #1 并启动' }));
    return within(await screen.findByRole('dialog', { name: '回退到最近启动成功的修订' })).getByRole('button', { name: '回退并启动' });
  }, '配置变了'],
  ['revision rollback', async () => {
    const row = within(screen.getByRole('region', { name: '修订历史' })).getByRole('group', { name: '修订 #1' });
    fireEvent.click(within(row).getByRole('button', { name: '回退到此修订' }));
    return within(row).getByRole('button', { name: '确认回退到此修订' });
  }, '状态变了'],
  ['delete', async () => {
    await pickMore(/删除生产实例/);
    return within(await screen.findByRole('dialog', { name: '删除生产实例' })).getByRole('button', { name: '确认删除生产实例' });
  }, '状态变了'],
] as const)('%s confirmation is cancelled when the latest instance state or revision changed', async (kind, open, expected) => {
  if (kind === 'rollback and start') currentDetail = makeDetail({ status: { ...makeDetail().status, State: 'failed' } });
  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });
  const confirm = await open();
  if (kind === 'save and restart' || kind === 'rollback and start') {
    currentDetail = { ...currentDetail, instance: { ...currentDetail.instance, CurrentRevisionID: 'rev-new' } };
  } else {
    currentDetail = { ...currentDetail, status: { ...currentDetail.status, State: 'stopped' } };
  }
  fireEvent.click(confirm);
  await screen.findByText(`${expected}，刚才的确认已经取消`);
  // 撤回后确认按钮收起，没保存的参数还在。
  await waitFor(() => expect(confirm.isConnected && !confirm.closest('[inert]')).toBe(false));
  if (kind === 'save and restart') {
    expect(context().value).toBe('24576');
    expect(screen.getByText('配置已在其他地方更新')).toBeTruthy();
  }
  const operation = kind === 'stop' ? '/stop' : kind === 'restart' ? '/restart' : kind === 'save and restart' ? '/inst-1' : kind.includes('rollback') ? '/rollback' : '/inst-1';
  const method = kind === 'delete' ? 'DELETE' : kind === 'save and restart' ? 'PUT' : 'POST';
  expect(requests.some(req => req.path.endsWith(operation) && req.method === method)).toBe(false);
});

it('reopens a withdrawn revision comparison and runs it once nothing changes', async () => {
  handlers['POST /api/instances/inst-1/rollback'] = () => currentDetail.instance;
  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });
  const row = within(within(screen.getByRole('region', { name: '修订历史' })).getByRole('group', { name: '修订 #1' }));
  fireEvent.click(row.getByRole('button', { name: '回退到此修订' }));
  const confirm = row.getByRole('button', { name: '确认回退到此修订' });
  confirm.focus();
  currentDetail = { ...currentDetail, status: { ...currentDetail.status, State: 'stopped' } };
  fireEvent.click(confirm);
  await screen.findByText('状态变了，刚才的确认已经取消');
  await waitFor(() => expect(document.activeElement).toBe(row.getByRole('button', { name: '回退到此修订' })));
  fireEvent.click(row.getByRole('button', { name: '回退到此修订' }));
  fireEvent.click(row.getByRole('button', { name: '确认回退到此修订' }));
  await waitFor(() => expect(requests.filter(req => req.method === 'POST' && req.path.endsWith('/rollback'))).toHaveLength(1));
});

it('says nothing about a confirmation that was already cancelled', async () => {
  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });
  fireEvent.click(screen.getByRole('button', { name: '停止' }));
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  currentDetail = { ...currentDetail, status: { ...currentDetail.status, State: 'stopped' } };
  await pickMore(/刷新状态/);
  await screen.findByRole('button', { name: '启动' });
  expect(document.body.textContent).not.toContain('刚才的确认已经取消');
});

/** 让点确认后的那次核对停住，返回放行它的函数。之后的读取照常返回最新情况。 */
function holdCheck() {
  const stale = currentDetail;
  let release!: () => void;
  handlers['GET /api/instances/inst-1'] = () => {
    handlers['GET /api/instances/inst-1'] = () => currentDetail;
    return new Promise(resolve => { release = () => resolve(stale); });
  };
  return async () => { await act(async () => { release(); }); };
}

it('drops a delete confirmation when polling sees a new state before the check returns', async () => {
  currentDetail = makeDetail({ status: { ...makeDetail().status, State: 'starting' } });
  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });
  await pickMore(/删除生产实例/);
  const release = holdCheck();
  fireEvent.click(within(await screen.findByRole('dialog', { name: '删除生产实例' })).getByRole('button', { name: '确认删除生产实例' }));
  currentDetail = { ...currentDetail, status: { ...currentDetail.status, State: 'running' } };
  await screen.findByText('状态变了，刚才的确认已经取消', {}, { timeout: 3500 });
  await release();
  expect(requests.some(req => req.method === 'DELETE')).toBe(false);
  // 迟到的旧响应也不能把按钮一直锁着。
  expect(screen.getByRole('button', { name: '停止' }).hasAttribute('disabled')).toBe(false);
});

it('drops a confirmation cancelled with Escape while the check is still running', async () => {
  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });
  await pickMore(/删除生产实例/);
  const release = holdCheck();
  fireEvent.click(within(await screen.findByRole('dialog', { name: '删除生产实例' })).getByRole('button', { name: '确认删除生产实例' }));
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '删除生产实例' })).toBeNull());
  await release();
  expect(requests.some(req => req.method === 'DELETE')).toBe(false);
  // 接着打开的另一个确认不受影响。
  fireEvent.click(screen.getByRole('button', { name: '停止' }));
  fireEvent.click(screen.getByRole('button', { name: '确认停止' }));
  await waitFor(() => expect(requests.filter(req => req.method === 'POST' && req.path.endsWith('/stop'))).toHaveLength(1));
});

it('does not let a late check through between seeing a new state and withdrawing', async () => {
  currentDetail = makeDetail({ status: { ...makeDetail().status, State: 'starting' } });
  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });
  await pickMore(/删除生产实例/);
  const release = holdCheck();
  fireEvent.click(within(await screen.findByRole('dialog', { name: '删除生产实例' })).getByRole('button', { name: '确认删除生产实例' }));
  currentDetail = { ...currentDetail, status: { ...currentDetail.status, State: 'running' } };
  // 页面刚换成新状态就放行，这时撤回提示还没出来。
  await new Promise<void>(resolve => {
    const watch = new MutationObserver(() => {
      if (!document.querySelector('.status-mark')?.textContent?.includes('运行中')) return;
      watch.disconnect();
      expect(document.body.textContent).not.toContain('刚才的确认已经取消');
      void release().then(resolve);
    });
    watch.observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  await screen.findByText('状态变了，刚才的确认已经取消');
  expect(requests.some(req => req.method === 'DELETE')).toBe(false);
});

it('drops a revision rollback cancelled with Escape while the check is still running', async () => {
  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });
  const row = within(within(screen.getByRole('region', { name: '修订历史' })).getByRole('group', { name: '修订 #1' }));
  fireEvent.click(row.getByRole('button', { name: '回退到此修订' }));
  await waitFor(() => expect(requests.filter(req => req.method === 'GET' && req.path.endsWith('/inst-1')).length).toBeGreaterThan(1));
  const release = holdCheck(), confirm = row.getByRole('button', { name: '确认回退到此修订' });
  confirm.focus();
  fireEvent.click(confirm);
  await act(async () => {});
  fireEvent.keyDown(confirm, { key: 'Escape' });
  await release();
  expect(requests.some(req => req.method === 'POST' && req.path.endsWith('/rollback'))).toBe(false);
  expect(row.getByRole('button', { name: '回退到此修订' })).toBeTruthy();
});

it('still takes the latest configuration when start is pressed while it loads', async () => {
  currentDetail = makeDetail({ status: { ...makeDetail().status, State: 'stopped' } });
  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });
  const preview = Object.keys(handlers).find(key => key.startsWith('GET /api/instances/inst-1/') && key.includes('command'))!;
  let release!: () => void;
  handlers[preview] = () => new Promise(resolve => { release = () => resolve({ command: '最新的启动命令' }); });
  await pickMore(/刷新状态/);
  await waitFor(() => expect(release).toBeTypeOf('function'));
  handlers['POST /api/instances/inst-1/start'] = () => {
    currentDetail = { ...currentDetail, status: { ...currentDetail.status, State: 'starting' } };
    return currentDetail.status;
  };
  fireEvent.click(screen.getByRole('button', { name: '启动' }));
  await screen.findByText('启动中');
  await act(async () => { release(); });
  await waitFor(() => expect(document.body.textContent).toContain('最新的启动命令'));
  expect(screen.getByText('启动中')).toBeTruthy();
});

it('runs a confirmed operation once when confirm is pressed again during the check', async () => {
  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });
  fireEvent.click(screen.getByRole('button', { name: '停止' }));
  const release = holdCheck(), confirm = screen.getByRole('button', { name: '确认停止' });
  fireEvent.click(confirm);
  await act(async () => {});
  fireEvent.click(confirm);
  await release();
  await waitFor(() => expect(requests.filter(req => req.method === 'POST' && req.path.endsWith('/stop'))).toHaveLength(1));
});

it('withdraws rollback-and-start when the last healthy revision is no longer the one shown', async () => {
  currentDetail = makeDetail({ status: { ...makeDetail().status, State: 'failed' } });
  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });
  fireEvent.click(screen.getByRole('button', { name: '回退到修订 #1 并启动' }));
  const confirm = within(await screen.findByRole('dialog', { name: '回退到最近启动成功的修订' })).getByRole('button', { name: '回退并启动' });
  currentDetail = { ...currentDetail, instance: { ...currentDetail.instance, LastHealthyRevisionID: currentDetail.instance.CurrentRevisionID } };
  fireEvent.click(confirm);
  await screen.findByText('配置变了，刚才的确认已经取消');
  expect(requests.some(req => req.method === 'POST' && req.path.endsWith('/rollback'))).toBe(false);
});

it.each([true, false])('checks again before overwriting an external edit during rollback (changed: %s)', async changed => {
  currentDetail = makeDetail({ status: { ...makeDetail().status, State: 'failed' } });
  handlers['POST /api/instances/inst-1/rollback'] = ({ body }) => (body as { force_overwrite?: boolean }).force_overwrite ? currentDetail.instance
    : { status: 409, body: { code: 'manual_edit', error: '服务定义被改过', diff: '-a\n+b' } };
  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });
  fireEvent.click(screen.getByRole('button', { name: '回退到修订 #1 并启动' }));
  fireEvent.click(within(await screen.findByRole('dialog', { name: '回退到最近启动成功的修订' })).getByRole('button', { name: '回退并启动' }));
  const dialog = await screen.findByRole('dialog', { name: '服务定义在别处被改过' });
  if (changed) currentDetail = { ...currentDetail, instance: { ...currentDetail.instance, LastHealthyRevisionID: 'rev-other' } };
  fireEvent.click([...dialog.querySelectorAll('button')].at(-1)!);
  const forced = () => requests.filter(req => req.path.endsWith('/rollback') && (req.body as { force_overwrite?: boolean })?.force_overwrite).length;
  if (!changed) { await waitFor(() => expect(forced()).toBe(1)); return; }
  await screen.findByText('配置变了，刚才的确认已经取消');
  await waitFor(() => expect(screen.queryByRole('dialog', { name: '服务定义在别处被改过' })).toBeNull());
  expect(forced()).toBe(0);
});

it('keeps the starting state when a read sent before start finishes later', async () => {
  currentDetail = makeDetail({ status: { ...makeDetail().status, State: 'stopped' } });
  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });
  const preview = Object.keys(handlers).find(key => key.startsWith('GET /api/instances/inst-1/') && key.includes('command'))!, answer = handlers[preview]!;
  let release!: () => void;
  handlers[preview] = req => new Promise(resolve => { release = () => { handlers[preview] = answer; resolve(answer(req)); }; });
  await pickMore(/刷新状态/);
  await waitFor(() => expect(release).toBeTypeOf('function'));
  handlers['POST /api/instances/inst-1/start'] = () => {
    currentDetail = { ...currentDetail, status: { ...currentDetail.status, State: 'starting' } };
    return currentDetail.status;
  };
  fireEvent.click(screen.getByRole('button', { name: '启动' }));
  await screen.findByText('启动中');
  await act(async () => { release(); });
  expect(screen.getByText('启动中')).toBeTruthy();
  currentDetail = { ...currentDetail, status: { ...currentDetail.status, State: 'running' } };
  await screen.findByText('运行中', {}, { timeout: 3500 });
});

it('does not execute a confirmed operation when the latest detail read fails', async () => {
  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });
  fireEvent.click(screen.getByRole('button', { name: '停止' }));
  handlers['GET /api/instances/inst-1'] = () => ({ status: 503, body: { code: 'unavailable', error: '最新状态暂时读不到' } });
  fireEvent.click(screen.getByRole('button', { name: '确认停止' }));
  await screen.findByText('最新状态暂时读不到');
  expect(requests.some(req => req.method === 'POST' && req.path.endsWith('/stop'))).toBe(false);
});

const LIBS_MOVED = '框架版本的运行库路径已变化，重新保存配置后才能启动';
const resaveButton = () => screen.queryByRole('button', { name: '重新保存配置' }) as HTMLButtonElement | null;
const op = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const solids = (container: Element) => [...container.querySelectorAll<HTMLButtonElement>('.btn.primary:not(:disabled)')].map(b => b.textContent);
/** 下次启动会被拦下，原样重存就能解除。 */
function needsResave(state: 'running' | 'stopped' | 'failed', action: InstanceDetail['next_start_action'] = 'resave') {
  const base = makeDetail();
  currentDetail = {
    ...base, next_start_action: action,
    instance: { ...base.instance, NextStartBlockedReason: LIBS_MOVED },
    status: { ...base.status, State: state, ...(state === 'failed' ? { Reason: '进程退出，退出码 127' } : {}) },
  };
  handlers['PUT /api/instances/inst-1'] = () => {
    const { next_start_action: _, ...rest } = currentDetail;
    currentDetail = {
      ...rest,
      instance: { ...rest.instance, CurrentRevisionID: 'rev-3', NextStartBlockedReason: '' },
      revisions: [...rest.revisions!, { ...rest.revisions![1], ID: 'rev-3', RevNum: 3, Summary: '重新保存配置' }],
    };
    return currentDetail.instance;
  };
}

it('resaves the unchanged configuration from the blocked banner, then hands the main button to start', async () => {
  needsResave('stopped');
  const { container } = render(<InstanceDetailPage instanceId="inst-1" />);
  await waitFor(() => expect(resaveButton()).toBeTruthy());
  expect(screen.getByText(LIBS_MOVED)).toBeTruthy();
  expect(op('启动').disabled).toBe(true);
  expect(solids(container)).toEqual(['重新保存配置']);

  resaveButton()!.focus();
  fireEvent.click(resaveButton()!);
  const saving = op('保存中');
  expect([saving.disabled, saving.getAttribute('aria-disabled')]).toEqual([false, 'true']);
  fireEvent.click(saving);
  await screen.findByText('修订 #3 已保存，下次启动时生效。');
  const writes = requests.filter(r => r.method === 'PUT');
  expect(writes).toHaveLength(1);
  expect(writes[0].body).toMatchObject({ base_revision_id: 'rev-2', summary: '重新保存配置', config: { Args: makeDetail().instance.Config.Args } });
  await waitFor(() => expect(solids(container)).toEqual(['启动']));
  expect(document.activeElement).toBe(op('启动'));
  await waitFor(() => expect(screen.queryByText(LIBS_MOVED)).toBeNull());
});

it.each(['edit', 'needs_review'])('gives no resave button when something else must be sorted out first: %s', async why => {
  needsResave('stopped', why === 'edit' ? 'edit' : 'resave');
  currentDetail.status.needs_review = why === 'needs_review';
  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByText(LIBS_MOVED);
  expect(resaveButton()).toBeNull();
  expect(op('启动').disabled).toBe(false);
});

it('keeps restart waiting for the resave and swaps the button for a note while editing', async () => {
  needsResave('running');
  const { container } = render(<InstanceDetailPage instanceId="inst-1" />);
  await waitFor(() => expect(resaveButton()).toBeTruthy());
  expect(op('重启').disabled).toBe(true);
  expect(solids(container)).toEqual([]);
  editContext('8192');
  expect(resaveButton()).toBeNull();
  expect(screen.getByText('保存下面的改动时会一起更新。')).toBeTruthy();
  fireEvent.click(op('放弃'));
  fireEvent.click(resaveButton()!);
  await screen.findByText('修订 #3 已保存，重启后生效。');
  await waitFor(() => expect(op('重启').disabled).toBe(false));
});

it('puts the resave button beside rollback in the failure panel', async () => {
  needsResave('failed');
  handlers['GET /api/instances/inst-1/oom-diagnosis'] = () => ({ kind: 'none' });
  const { container } = render(<InstanceDetailPage instanceId="inst-1" />);
  await waitFor(() => expect(resaveButton()).toBeTruthy());
  expect(solids(container)).toEqual(['回退到修订 #1 并启动']);
  expect(resaveButton()!.closest('.row')!.textContent).toContain('回退到修订 #1 并启动');
  expect(screen.getByText(`下次启动会被拦下：${LIBS_MOVED}`)).toBeTruthy();
});

it('keeps the resave button and focus when saving fails', async () => {
  needsResave('stopped');
  handlers['PUT /api/instances/inst-1'] = () => ({ status: 500, body: { error: '写入服务定义失败，磁盘已满' } });
  render(<InstanceDetailPage instanceId="inst-1" />);
  await waitFor(() => expect(resaveButton()).toBeTruthy());
  resaveButton()!.focus();
  fireEvent.click(resaveButton()!);
  await screen.findByText('没存成：写入服务定义失败，磁盘已满');
  expect(document.activeElement).toBe(resaveButton());
  expect(resaveButton()!.getAttribute('aria-disabled')).toBe('false');
  expect(op('启动').disabled).toBe(true);
});

/** 一个开关的两种写法。 */
function withLogSwitch(flag: string) {
  const def = { ...framework.capabilities!['--log-file'], canonical: '--log-prefix', negated: ['--no-log-prefix'], value_type: 'bool' as const, common: true };
  handlers['GET /api/frameworks'] = () => ({ frameworks: [{ ...framework, capabilities: { ...framework.capabilities, '--log-file': { ...framework.capabilities!['--log-file'], common: true }, '--log-prefix': def, '--no-log-prefix': def } }] });
  currentDetail.instance.Config.Args = [{ flag, value: '' }];
}
const rowOf = (flag: string) => screen.getByText(flag, { selector: 'code' }).closest('.arg-row') as HTMLElement;

it('treats swapping a switch for its off spelling as a change, so a resave cannot carry it along', async () => {
  needsResave('stopped');
  withLogSwitch('--no-log-prefix');
  render(<InstanceDetailPage instanceId="inst-1" />);
  await waitFor(() => expect(resaveButton()).toBeTruthy());
  openArgs();
  fireEvent.click(within(rowOf('--no-log-prefix')).getByRole('button', { name: '删除' }));
  fireEvent.change(screen.getByLabelText('参数名'), { target: { value: '--log-prefix' } });
  fireEvent.click(op('添加参数'));
  expect(screen.getByRole('region', { name: '未保存的参数' }).textContent).toContain('--log-prefix 已关闭 → 已开启');
  expect(resaveButton()).toBeNull();
});

it('asks about a parameter that was filled in but not added before resaving', async () => {
  needsResave('stopped');
  withLogSwitch('--log-prefix');
  render(<InstanceDetailPage instanceId="inst-1" />);
  await waitFor(() => expect(resaveButton()).toBeTruthy());
  openArgs();
  fireEvent.change(screen.getByLabelText('参数名'), { target: { value: '--log-file' } });
  fireEvent.input(screen.getByLabelText('参数值'), { target: { value: '/tmp/new.log' } });
  fireEvent.click(resaveButton()!);
  expect(await screen.findByRole('heading', { name: '有一个参数还没加入' })).toBeTruthy();
  expect(requests.filter(r => r.method === 'PUT')).toHaveLength(0);
  fireEvent.click(op('不加，继续提交'));
  await screen.findByText('修订 #3 已保存，下次启动时生效。');
  expect(requests.find(r => r.method === 'PUT')!.body).toMatchObject({ config: { Args: [{ flag: '--log-prefix', value: '' }] } });
});

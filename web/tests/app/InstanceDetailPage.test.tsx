import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FrameworkVersion, InstanceDetail, InstanceInfo } from '../../src/api/types';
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
let requests: { method: string; path: string; body?: unknown }[];

const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
  const url = new URL(input, location.href);
  const method = init?.method ?? 'GET';
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  requests.push({ method, path: url.pathname, body });
  const fn = handlers[`${method} ${url.pathname}`];
  if (!fn) throw new Error(`Unhandled request: ${method} ${url.pathname}`);
  const out = fn({ method, path: url.pathname, body });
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
  await screen.findByText('参数 --old-flag 已被移除');
  expect(screen.getAllByText('反复崩溃').length).toBeGreaterThan(0);
  expect(screen.getByText(/已重启 5 次/)).toBeTruthy();
  expect(screen.getByText(/failed to load tensor/)).toBeTruthy();
  expect(screen.getByText(/--api-key-file \/etc\/chatbot\/api\.key/)).toBeTruthy();

  // One-click rollback to last healthy revision.
  fireEvent.click(screen.getByRole('button', { name: '一键回退到上一个启动成功的修订' }));
  await screen.findByText('已回退到上一个启动成功的修订并重新启动');
  const rbReq = requests.find(r => r.method === 'POST' && r.path === '/api/instances/inst-1/rollback');
  expect(rbReq?.body).toEqual({ last_healthy: true });

  // Stop -> Start -> Restart lifecycle sequence.
  fireEvent.click(screen.getByRole('button', { name: '停止' }));
  await waitFor(() => expect(requests.some(r => r.path === '/api/instances/inst-1/stop')).toBe(true));
  fireEvent.click(screen.getByRole('button', { name: '启动' }));
  await waitFor(() => expect(requests.some(r => r.path === '/api/instances/inst-1/start')).toBe(true));
  fireEvent.click(screen.getByRole('button', { name: '重启' }));
  await waitFor(() => expect(requests.some(r => r.path === '/api/instances/inst-1/restart')).toBe(true));
});

it('shows three presets and collapsed server-provided descriptions, keeps advanced config collapsed, and saves preset with base_revision_id', async () => {
  handlers['PUT /api/instances/inst-1'] = ({ body }) => {
    const payload = body as { config: InstanceDetail['instance']['Config']; base_revision_id?: string };
    currentDetail = {
      ...currentDetail,
      instance: { ...currentDetail.instance, Config: payload.config, CurrentRevisionID: 'rev-3' },
    };
    return currentDetail.instance;
  };

  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });

  // Three presets visible by default.
  const presetsGroup = screen.getByRole('group', { name: '推荐预设' });
  expect(within(presetsGroup).getByRole('button', { name: /速度优先/ })).toBeTruthy();
  expect(within(presetsGroup).getByRole('button', { name: /多并发/ })).toBeTruthy();
  const longCtxBtn = within(presetsGroup).getByRole('button', { name: /长上下文/ });
  expect(longCtxBtn).toBeTruthy();

  const summarySection = screen.getByLabelText('当前参数清单');
  const toggle = within(summarySection).getByRole('button', { name: /当前参数清单/ });
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(toggle.textContent).toContain('3 项参数');
  expect(toggle.textContent).toContain('1 项未知');
  expect(summarySection.querySelector('.param-summary-list')).toBeNull();
  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(summarySection.querySelectorAll('[data-summary-flag]')).toHaveLength(3);
  expect(summarySection.textContent).toContain('--ctx-size');
  expect(summarySection.textContent).toContain('上下文长度（由框架提供）');
  expect(summarySection.textContent).toContain('--log-file');
  expect(summarySection.textContent).toContain('日志输出文件');
  expect(summarySection.textContent).not.toContain('仅本机可改');
  expect(summarySection.textContent).toContain('--mystery-flag');
  expect(summarySection.textContent).toContain('Use custom experimental weights');

  // Advanced config is collapsed by default.
  const advToggle = screen.getByRole('button', { name: '高级配置' });
  expect(advToggle.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByLabelText('参数名')).toBeNull();
  expect(screen.queryByLabelText(/模型路径/)).toBeNull();

  // Apply Long Context preset and save directly without opening advanced config.
  fireEvent.click(longCtxBtn);
  expect(longCtxBtn.getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByText(/已应用「长上下文」预设/)).toBeTruthy();
  expect(summarySection.textContent).toContain('65536');
  expect(summarySection.textContent).toContain('q8_0');

  fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
  await screen.findByText('配置已保存并生成新修订');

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

  // Expanding advanced config reveals base fields and fine-grained editor.
  fireEvent.click(screen.getByRole('button', { name: '高级配置' }));
  const collapseBtn = screen.getByRole('button', { name: '收起高级配置' });
  expect(collapseBtn.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByLabelText('参数名')).toBeTruthy();
  expect(screen.getByLabelText(/模型路径/)).toBeTruthy();
});

it('uses a published short flag and preserves an existing supported alias when applying a preset', async () => {
  const caps = framework.capabilities!;
  handlers['GET /api/frameworks'] = () => ({ frameworks: [{ ...framework, capabilities: {
    '-c': caps['--ctx-size'], '--parallel': caps['--parallel'], '-np': caps['--parallel'],
  } }] });
  currentDetail.instance.Config.Args = [{ flag: '--ctx-size', value: '8192' }, { flag: '-np', value: '1' }];
  handlers['PUT /api/instances/inst-1'] = () => currentDetail.instance;
  render(<InstanceDetailPage instanceId="inst-1" />);
  fireEvent.click(await screen.findByRole('button', { name: /多并发/ }));
  fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
  await screen.findByText('配置已保存并生成新修订');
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

  // Presets static gray hint is moved into accessible ? HelpTip dialog.
  expect(screen.queryByText(/按使用场景一键应用推荐参数组合/)).toBeNull();
  const presetsHelp = screen.getByRole('button', { name: '推荐档位说明' });
  fireEvent.click(presetsHelp);
  expect(screen.getByRole('dialog', { name: '推荐档位说明' }).textContent).toContain('自动跳过当前框架不支持的参数');
  fireEvent.keyDown(presetsHelp, { key: 'Escape' });

  fireEvent.click(screen.getByRole('button', { name: '高级配置' }));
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
  fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
  await screen.findByText('配置已保存并生成新修订');
  await waitFor(() => expect(screen.getByRole('button', { name: '保存配置' }).hasAttribute('disabled')).toBe(false));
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
  fireEvent.click(screen.getByRole('button', { name: '重启' }));
  await waitFor(() => expect(
    requests.filter(r => r.method === 'GET' && r.path === '/api/instances/inst-1').length,
  ).toBeGreaterThan(detailCallsBefore));
  expect(screen.getByRole('alert').textContent).toContain('重启失败：端口 8200 被其他进程占用');

  // Save returning 409 revision_conflict shows clear conflict error and refresh guidance.
  fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('实例配置已在其他页面更新');
  expect(alert.textContent).toContain('刷新');
  expect(within(alert).getByRole('button', { name: '刷新' })).toBeTruthy();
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

  fireEvent.click(screen.getByRole('button', { name: '高级配置' }));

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

  fireEvent.input(screen.getByLabelText('改动说明'), { target: { value: '添加 MoE 分层规则' } });
  fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
  await screen.findByText('配置已保存并生成新修订');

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
  const orderSection = await screen.findByRole('region', { name: '开机自启与启动顺序' });
  expect(screen.queryByText(/仅本机可改|仅限本机/)).toBeNull();
  expect(within(orderSection).getByRole('button', { name: '保存开机顺序' }).hasAttribute('disabled')).toBe(false);
  expect((within(orderSection).getByLabelText('chatbot 开机自启') as HTMLInputElement).disabled).toBe(false);
  expect(within(orderSection).getAllByRole('button', { name: '下移' })[0].hasAttribute('disabled')).toBe(false);
  expect(screen.getByRole('button', { name: '删除实例' }).hasAttribute('disabled')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '高级配置' }));
  for (const label of [/模型路径/, /监听地址/, /工作目录/, '变量名 1', '--ctx-size 参数值', '--log-file 参数值', '--mystery-flag 参数值']) {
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
  fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
  await screen.findByText('配置已保存并生成新修订');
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
  fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
  const dialog = await screen.findByRole('dialog', { name: '检测到服务定义被手工修改' });
  expect(dialog.textContent).toContain('主服务定义文件与工具生成的正文不一致');
  expect(dialog.textContent).toContain('可能被恢复成了旧版文件');
  expect(dialog.textContent).toContain('override.conf');
  expect(dialog.textContent).toContain('主服务文件差异');
  expect(dialog.textContent).toContain('+ExecStart=/new');
  expect(dialog.textContent).toContain('drop-in 覆盖文件差异');
  expect(dialog.textContent).toContain('+Environment=FOO=bar');

  // Abandon closes modal without retrying.
  fireEvent.click(within(dialog).getByRole('button', { name: '放弃' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(requests.filter(r => r.method === 'PUT' && r.path === '/api/instances/inst-1')).toHaveLength(1);

  // Trigger again and click Overwrite & Continue -> retries with force_overwrite: true.
  fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
  const dialog2 = await screen.findByRole('dialog', { name: '检测到服务定义被手工修改' });
  rejectOnce = false;
  fireEvent.click(within(dialog2).getByRole('button', { name: '覆盖并继续' }));
  await screen.findByText('配置已保存并生成新修订');

  const putCalls = requests.filter(r => r.method === 'PUT' && r.path === '/api/instances/inst-1');
  expect((putCalls.at(-1)?.body as { force_overwrite?: boolean }).force_overwrite).toBe(true);

  // Rollback to historical revision #1.
  const revSection = screen.getByRole('region', { name: '历史配置修订' });
  const rev1Row = within(revSection).getByText('#1').closest('tr')!;
  fireEvent.click(within(rev1Row).getByRole('button', { name: '回退到此修订' }));
  await screen.findByText(/已回退到此修订并保存配置/);
  const rbReq = requests.find(r => r.method === 'POST' && r.path === '/api/instances/inst-1/rollback');
  expect(rbReq?.body).toEqual({ revision_id: 'rev-1' });
});

it('distinguishes 409 revision_conflict, conflict, and manual_edit messages in autostart order and clears stale errors on refresh', async () => {
  let code = 'revision_conflict';
  let error = 'writer 的配置已被修改';
  handlers['PUT /api/instances/autostart-order'] = () => ({ status: 409, body: { code, error } });

  render(<InstanceDetailPage instanceId="inst-1" />);
  const orderSection = await screen.findByRole('region', { name: '开机自启与启动顺序' });
  const saveOrderBtn = within(orderSection).getByRole('button', { name: '保存开机顺序' });

  fireEvent.click(saveOrderBtn);
  const revAlert = await within(orderSection).findByRole('alert');
  expect(revAlert.textContent).toContain('配置已被其他操作更新，请刷新列表后重新调整顺序');
  expect(revAlert.textContent).toContain('writer 的配置已被修改');

  code = 'conflict';
  error = 'instance busy';
  fireEvent.click(saveOrderBtn);
  await waitFor(() => expect(within(orderSection).getByRole('alert').textContent).toContain('当前有实例正在执行启停或顺序变更，请稍后重试'));

  code = 'manual_edit';
  error = 'unit edited manually';
  fireEvent.click(saveOrderBtn);
  await waitFor(() => expect(within(orderSection).getByRole('alert').textContent).toContain('检测到服务定义文件存在手工修改，请先到对应实例详情页处理后再调整顺序'));

  // Refreshing the instance list clears the stale conflict banner inside AutostartOrderCard.
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  await waitFor(() => expect(within(orderSection).queryByRole('alert')).toBeNull());
});

it('uses ModalFrame focus trapping, Escape dismissal, and inert closing on delete confirmation and moves static hints into HelpTip', async () => {
  render(<InstanceDetailPage instanceId="inst-1" />);
  await screen.findByRole('heading', { name: 'chatbot' });

  // Static gray hints must not clutter the page inline; they live inside accessible HelpTip triggers.
  expect(screen.queryByText(/后序自启实例会等待前序自启实例加载就绪/)).toBeNull();
  expect(screen.queryByText(/删除实例会停止并移除 systemd 服务定义文件/)).toBeNull();
  expect(screen.queryByText(/此预览与实际写入的启动命令一致/)).toBeNull();

  const orderHelp = screen.getByRole('button', { name: '开机自启顺序说明' });
  fireEvent.focus(orderHelp);
  expect(screen.getByRole('tooltip').textContent).toContain('后序自启实例会等待前序自启实例加载就绪');
  fireEvent.keyDown(orderHelp, { key: 'Escape' });
  expect(screen.queryByRole('tooltip')).toBeNull();

  const delHelp = screen.getByRole('button', { name: '删除实例说明' });
  fireEvent.click(delHelp);
  expect(screen.getByRole('tooltip').textContent).toContain('保留模型权重文件和全部历史监控数据');
  fireEvent.keyDown(delHelp, { key: 'Escape' });

  // Delete confirmation uses ModalFrame: focuses cancel, traps Tab, closes on Escape restoring focus, and sets inert on closing.
  const deleteTrigger = screen.getByRole('button', { name: '删除实例' });
  deleteTrigger.focus();
  fireEvent.click(deleteTrigger);

  const dialog = await screen.findByRole('dialog', { name: '确认删除生产实例' });
  const cancelBtn = within(dialog).getByRole('button', { name: '取消' });
  const confirmBtn = within(dialog).getByRole('button', { name: '确认删除' });
  expect(document.activeElement).toBe(cancelBtn);

  fireEvent.keyDown(cancelBtn, { key: 'Tab', shiftKey: true });
  expect(document.activeElement).toBe(confirmBtn);
  fireEvent.keyDown(confirmBtn, { key: 'Tab' });
  expect(document.activeElement).toBe(cancelBtn);

  fireEvent.keyDown(cancelBtn, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(deleteTrigger);
  expect(requests.some(r => r.method === 'DELETE')).toBe(false);

  // Closing with animation marks backdrop inert and ignores clicks on confirm button.
  fireEvent.click(deleteTrigger);
  const dialog2 = await screen.findByRole('dialog', { name: '确认删除生产实例' });
  const backdrop = dialog2.parentElement!;
  vi.spyOn(backdrop, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 600));
  const confirm2 = within(dialog2).getByRole('button', { name: '确认删除' });
  fireEvent.click(within(dialog2).getByRole('button', { name: '取消' }));
  expect(backdrop.getAttribute('aria-hidden')).toBe('true');
  expect(backdrop.hasAttribute('inert')).toBe(true);
  fireEvent.click(confirm2);
  expect(requests.some(r => r.method === 'DELETE')).toBe(false);
});

it('updates autostart order and requires double confirmation with data-preservation notice before deleting', async () => {
  handlers['PUT /api/instances/autostart-order'] = () => ({ ok: true });
  handlers['DELETE /api/instances/inst-1'] = () => ({ ok: true });
  const onNavigate = vi.fn();

  render(<InstanceDetailPage instanceId="inst-1" onNavigate={onNavigate} />);
  const orderSection = await screen.findByRole('region', { name: '开机自启与启动顺序' });

  // Move chatbot down and disable writer's autostart.
  const chatbotRow = within(orderSection).getByText('chatbot').closest('tr')!;
  fireEvent.click(within(chatbotRow).getByRole('button', { name: '下移' }));
  fireEvent.click(within(orderSection).getByLabelText('writer 开机自启'));
  fireEvent.click(within(orderSection).getByRole('button', { name: '保存开机顺序' }));
  await screen.findByText('开机自启与顺序已更新');

  const orderReq = requests.find(r => r.method === 'PUT' && r.path === '/api/instances/autostart-order');
  expect(orderReq?.body).toEqual({
    items: [
      { InstanceID: 'inst-2', BaseRevisionID: 'rev-writer', Autostart: false, StartOrder: 1 },
      { InstanceID: 'inst-1', BaseRevisionID: 'rev-2', Autostart: true, StartOrder: 2 },
    ],
  });

  // Delete instance with double confirmation.
  fireEvent.click(screen.getByRole('button', { name: '删除实例' }));
  const delDialog = await screen.findByRole('dialog', { name: '确认删除生产实例' });
  expect(delDialog.textContent).toContain('保留模型权重文件和所有历史监控数据');

  fireEvent.click(within(delDialog).getByRole('button', { name: '确认删除' }));
  await waitFor(() => expect(onNavigate).toHaveBeenCalledWith('/'));
  expect(requests.some(r => r.method === 'DELETE' && r.path === '/api/instances/inst-1')).toBe(true);
});

it('shows editable known flags first and replaces obsolete descriptions in legacy framework records', async () => {
  handlers['GET /api/frameworks'] = () => ({ frameworks: [{ ...framework,
    unknown_flags: [{ flag: '--mystery-flag', description: '工具不了解此参数的含义，禁止远程修改' }],
  }] });
  render(<InstanceDetailPage instanceId="inst-1" />);
  fireEvent.click(await screen.findByRole('button', { name: '高级配置' }));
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

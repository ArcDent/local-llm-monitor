import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import type {
  EstimateResponse,
  FrameworkProvider,
  FrameworkVersion,
  InstanceConfig,
  InstanceDetail,
  InstanceInfo,
  ModelScanResponse,
  OOMDiagnosis,
  RecommendationResponse,
} from '../../src/api/types';
import { login, logout } from '../../src/auth/session';
import { isVersionLessThan, needsKeyLogWarning } from '../../src/pages/instances/frameworkMeta';
import { LaunchPage } from '../../src/pages/launch/LaunchPage';
import { defaultRestartPolicy } from '../../src/pages/instances/frameworkMeta';
import { resolveFitBadge } from '../../src/pages/launch/fit';

const providers: FrameworkProvider[] = [
  {
    id: 'llama.cpp',
    name: 'llama.cpp',
    install_kind: 'binary',
    supports_instances: true,
    uv_available: false,
    uv_path: '',
    python_available: false,
    python_version: '',
    unavailable_reason: '',
  },
  {
    id: 'sglang',
    name: 'SGLang',
    install_kind: 'venv',
    supports_instances: true,
    uv_available: true,
    uv_path: '/usr/bin/uv',
    python_available: true,
    python_version: '3.12.4',
    unavailable_reason: '',
  },
  {
    id: 'ktransformers',
    name: 'KTransformers',
    install_kind: 'venv',
    supports_instances: true,
    uv_available: true,
    uv_path: '/usr/bin/uv',
    python_available: true,
    python_version: '3.12.4',
    unavailable_reason: '',
  },
  {
    id: 'vllm',
    name: 'vLLM',
    install_kind: 'venv',
    supports_instances: true,
    uv_available: true,
    uv_path: '/usr/bin/uv',
    python_available: true,
    python_version: '3.12.4',
    unavailable_reason: '',
  },
];

const baseCap = {
  aliases: null,
  negated: null,
  enum_values: null,
  min: null,
  max: null,
  repeatable: false,
  common: true,
  protected: false,
  remote_editable: true,
  conflicts: null,
  hardware_req: null,
};

const sampleFrameworks: FrameworkVersion[] = [
  {
    id: 'fw-llama',
    framework: 'llama.cpp',
    binary_path: '/opt/llama/llama-server',
    lib_paths: null,
    binary_digest: 'd-llama',
    version: 'b13302',
    install_kind: 'binary',
    probe_status: 'ready',
    probe_error: '',
    created_at: 1800000000000,
    updated_at: 1800000000000,
    capabilities: {
      '--ctx-size': { ...baseCap, canonical: '--ctx-size', value_type: 'int', description: '上下文长度' },
      '--port': { ...baseCap, canonical: '--port', value_type: 'int', protected: true, description: '监听端口' },
      '--api-prefix': { ...baseCap, canonical: '--api-prefix', value_type: 'string', description: 'API 前缀' },
      '--ssl-key-file': { ...baseCap, canonical: '--ssl-key-file', value_type: 'path', description: 'SSL 私钥' },
      '--control-vector-layer-range': {
        ...baseCap,
        canonical: '--control-vector-layer-range',
        value_type: 'int',
        arity: 2,
        ordered: true,
        description: '控制向量层范围',
      },
      '-ot': { ...baseCap, canonical: '--override-tensor', value_type: 'string', repeatable: true, description: '覆盖张量' },
    },
    unknown_flags: null,
  },
  {
    id: 'fw-llama-broken',
    framework: 'llama.cpp',
    binary_path: '/opt/llama-bad/llama-server',
    lib_paths: null,
    binary_digest: 'd-bad',
    version: 'b10000',
    install_kind: 'binary',
    probe_status: 'failed',
    probe_error: 'libcuda missing',
    created_at: 1800000000000,
    updated_at: 1800000000000,
    capabilities: null,
    unknown_flags: null,
  },
  {
    id: 'fw-sglang-old',
    framework: 'sglang',
    binary_path: '/data/frameworks/sglang-0.5.2/bin/python',
    install_root: '/data/frameworks/sglang-0.5.2',
    lib_paths: null,
    binary_digest: 'd-sg-old',
    version: '0.5.2',
    install_kind: 'venv',
    probe_status: 'ready',
    probe_error: '',
    created_at: 1800000000000,
    updated_at: 1800000000000,
    capabilities: {
      '--context-length': { ...baseCap, canonical: '--context-length', value_type: 'int', description: '上下文长度' },
      '--tp-size': { ...baseCap, canonical: '--tp-size', value_type: 'int', description: '张量并行度' },
      '--ssl-certfile': { ...baseCap, canonical: '--ssl-certfile', value_type: 'path', description: 'SSL 证书' },
      '--root-path': { ...baseCap, canonical: '--root-path', value_type: 'string', description: '根路径' },
    },
    unknown_flags: null,
  },
  {
    id: 'fw-sglang-new',
    framework: 'sglang',
    binary_path: '/data/frameworks/sglang-1.0.0/bin/python',
    install_root: '/data/frameworks/sglang-1.0.0',
    lib_paths: null,
    binary_digest: 'd-sg-new',
    version: '1.0.0',
    install_kind: 'venv',
    probe_status: 'ready',
    probe_error: '',
    created_at: 1800000000000,
    updated_at: 1800000000000,
    capabilities: {
      '--context-length': { ...baseCap, canonical: '--context-length', value_type: 'int', description: '上下文长度' },
    },
    unknown_flags: null,
  },
  {
    id: 'fw-kt',
    framework: 'ktransformers',
    binary_path: '/data/frameworks/kt-0.7.2/bin/python',
    install_root: '/data/frameworks/kt-0.7.2',
    lib_paths: null,
    binary_digest: 'd-kt',
    version: '0.7.2',
    install_kind: 'venv',
    probe_status: 'ready',
    probe_error: '',
    created_at: 1800000000000,
    updated_at: 1800000000000,
    capabilities: {
      '--kt-method': { ...baseCap, canonical: '--kt-method', value_type: 'string', description: '量化计算方法' },
      '--kt-weight-path': { ...baseCap, canonical: '--kt-weight-path', value_type: 'path', protected: true, description: '专家权重' },
    },
    unknown_flags: null,
  },
  {
    id: 'fw-vllm-old',
    framework: 'vllm',
    binary_path: '/data/frameworks/vllm-0.28.5/bin/vllm',
    install_root: '/data/frameworks/vllm-0.28.5',
    lib_paths: null,
    binary_digest: 'd-vllm-old',
    version: '0.28.5',
    install_kind: 'venv',
    probe_status: 'ready',
    probe_error: '',
    created_at: 1800000000000,
    updated_at: 1800000000000,
    capabilities: {
      '--max-model-len': { ...baseCap, canonical: '--max-model-len', value_type: 'int', description: '最大上下文长度' },
      '--tensor-parallel-size': { ...baseCap, canonical: '--tensor-parallel-size', value_type: 'int', description: '张量并行度' },
      '--ssl-keyfile': { ...baseCap, canonical: '--ssl-keyfile', value_type: 'path', description: 'SSL 私钥' },
      '--root-path': { ...baseCap, canonical: '--root-path', value_type: 'string', description: '根路径' },
    },
    unknown_flags: null,
  },
  {
    id: 'fw-vllm-new',
    framework: 'vllm',
    binary_path: '/data/frameworks/vllm-0.29.0/bin/vllm',
    install_root: '/data/frameworks/vllm-0.29.0',
    lib_paths: null,
    binary_digest: 'd-vllm-new',
    version: '0.29.0',
    install_kind: 'venv',
    probe_status: 'ready',
    probe_error: '',
    created_at: 1800000000000,
    updated_at: 1800000000000,
    capabilities: {
      '--max-model-len': { ...baseCap, canonical: '--max-model-len', value_type: 'int', description: '最大上下文长度' },
    },
    unknown_flags: null,
  },
];

function makeInstanceInfo(config: InstanceConfig, state: InstanceInfo['status']['State'], extra?: Partial<InstanceInfo['status']>): InstanceInfo {
  return {
    instance: {
      ID: 'inst-new',
      UnitName: `llm-${config.Name}.service`,
      // 端口写 0 时由服务端分配。
      Config: config.ListenPort ? config : { ...config, ListenPort: 18000 },
      CurrentRevisionID: 'rev-1',
      LastHealthyRevisionID: state === 'running' ? 'rev-1' : '',
      LastUnitRev: 1,
      LastUnitSHA256: 'sha-1',
      NextStartBlockedReason: '',
      DeletedAt: null,
      CreatedAt: 1800000000000,
      UpdatedAt: 1800000000000,
    },
    status: {
      State: state,
      Reason: '',
      TailLogs: '',
      CrashLoop: false,
      Name: `llm-${config.Name}.service`,
      ActiveState: state === 'starting' ? 'activating' : state === 'running' ? 'active' : 'inactive',
      SubState: state === 'starting' ? 'start' : state === 'running' ? 'running' : 'dead',
      ControlGroup: '',
      InvocationID: 'inv-1',
      FragmentPath: '',
      UnitFileState: 'disabled',
      MainPID: state === 'running' ? 4242 : 0,
      NRestarts: 0,
      TimeoutStopUSec: 60000000,
      DropInPaths: null,
      ExecStart: null,
      ...extra,
    },
  };
}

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

beforeEach(async () => {
  requests = [];
  handlers = {
    'POST /api/auth/login': () => ({ scope: 'local', session_token: 'sess-local', csrf_token: 'csrf-0', expires_at: 2000000000000 }),
    'POST /api/auth/logout': () => ({ ok: true }),
    'GET /api/frameworks/providers': () => ({ providers }),
    'GET /api/frameworks': () => ({ frameworks: sampleFrameworks }),
    'GET /api/forward': () => ({ config: { enabled: false, listen: '', tls_cert: '', tls_key: '', key_file: '' }, default_key_file: '', suggested_listen: '127.0.0.1:8000', service: 'stopped', service_reason: '', status: null, applied: false, outdated: false, models: [], adopt: null }),
  };
  vi.stubGlobal('fetch', fetchMock.mockClear());
  history.replaceState(null, '', '/launch');
  await login('local-token');
});

afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  try {
    await logout();
  } catch {
    // Already signed out.
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  history.replaceState(null, '', '/');
});

afterAll(() => new Promise(resolve => setTimeout(resolve, 120)));

/** 把收起的几行都点开。换框架后多出来的一行也用它。 */
function openFolds() {
  for (const button of document.querySelectorAll<HTMLElement>('.launch .fold-btn[aria-expanded="false"]')) fireEvent.click(button);
}
/** 等框架版本和模型目录读完，再把收起的几行点开。 */
async function openForm() {
  await waitFor(() => {
    expect(document.querySelector('.fw-card-meta')?.textContent?.trim()).toBeTruthy();
    expect(document.querySelector('#launch-model-path, #launch-model-select:not(:disabled)')).toBeTruthy();
  });
  openFolds();
}
/** 直连地址默认自动选端口，要自己填时先取消。 */
function ownPort() {
  const auto = screen.getByLabelText('自动选一个端口，只在本机可用') as HTMLInputElement;
  if (auto.checked) fireEvent.click(auto);
  return screen.getByLabelText('监听端口') as HTMLInputElement;
}
const pickedVersion = () => document.querySelector<HTMLSelectElement>('#launch-framework-version')!;
/** 点整行采用一档，手改过参数时再确认覆盖。 */
function adopt(row: HTMLElement) {
  fireEvent.click(row);
  const confirm = screen.queryByRole('button', { name: '覆盖并采用' });
  if (confirm) fireEvent.click(confirm);
}
/** 换框架或版本会去掉手改过的参数时，确认去掉。 */
function confirmDrop() {
  const dialog = screen.queryByRole('dialog', { name: '去掉手改过的参数？' });
  if (dialog) fireEvent.click(within(dialog).getByRole('button', { name: /^换/ }));
}
const submitButton = () => screen.getByRole('button', { name: /^(开启生产|另开一个生产实例)$/ });
const rail = () => screen.getByRole('complementary', { name: '核对并提交' });
/** 提交区现在有没有估算数字。 */
const estimateText = () => rail().querySelector('.rail-val')!.textContent;
const estimateShown = () => estimateText() !== '—';
/** 某一折叠行展开后的内容。 */
const foldBody = (id: string) => document.getElementById(`launch-${id}`)!;
const envGroup = () => screen.getByRole('group', { name: '环境变量' });

it('switches four frameworks with default restart policies, companion fields, incompatible arg reset, and manual window override', async () => {
  render(<LaunchPage />);
  await openForm();
  // 只有一个可用版本时不出现版本下拉，探测失败的 b10000 不算。
  expect(pickedVersion()).toBeNull();
  expect(screen.getByRole('button', { name: /llama\.cpp/ }).textContent).toBe('llama.cppb13302');

  const healthInput = screen.getByLabelText('健康检查超时（秒）') as HTMLInputElement;
  const intervalInput = screen.getByLabelText('重启限流窗口（秒）') as HTMLInputElement;
  const burstInput = screen.getByLabelText('窗口内最大启动次数（含首次启动）') as HTMLInputElement;
  const umaskInput = screen.getByLabelText('UMask') as HTMLInputElement;

  // llama.cpp defaults: 180s health, 60s stop, 15s restart, 3 burst -> 3 * (180+60+15+60) = 945, umask 0077
  expect(healthInput.value).toBe('180');
  expect(intervalInput.value).toBe('945');
  expect(burstInput.value).toBe('3');
  expect(umaskInput.value).toBe('0077');

  // llama.cpp shows mmproj companion textarea; add a llama-only arg and protected/unsupported checks.
  const llamaComp = screen.getByLabelText(/多模态投影文件/) as HTMLTextAreaElement;
  fireEvent.input(llamaComp, { target: { value: '/models/mmproj.gguf' } });

  const argSelect = screen.getByLabelText('参数名') as HTMLSelectElement;
  const argOptions = () => [...argSelect.options].map(o => o.value);
  expect(argOptions()).not.toContain('--port'); // protected hidden
  expect([...argSelect.options].find(o => o.value === '--api-prefix')?.disabled).toBe(true);
  expect([...argSelect.options].find(o => o.value === '--ssl-key-file')?.disabled).toBe(true);

  fireEvent.change(argSelect, { target: { value: '--ctx-size' } });
  fireEvent.input(screen.getByLabelText('参数值'), { target: { value: '16384' } });
  fireEvent.click(screen.getByRole('button', { name: '添加参数' }));
  expect(screen.getByText('--ctx-size', { selector: 'code' })).toBeTruthy();

  // Switch to SGLang: health 600, interval 2205, companion hidden, incompatible --ctx-size reset.
  fireEvent.click(screen.getByRole('button', { name: /SGLang/ }));
  confirmDrop();
  openFolds();
  expect(healthInput.value).toBe('600');
  expect(intervalInput.value).toBe('2205');
  expect(screen.queryByLabelText(/配套权重/)).toBeNull();
  expect(screen.queryByText('--ctx-size', { selector: 'code' })).toBeNull();
  expect([...argSelect.options].find(o => o.value === '--ssl-certfile')?.disabled).toBe(true);
  expect([...argSelect.options].find(o => o.value === '--root-path')?.disabled).toBe(true);

  // Switch to KTransformers: health 1200, interval 4005, single-path --kt-weight-path input shown.
  fireEvent.click(screen.getByRole('button', { name: /KTransformers/ }));
  confirmDrop();
  openFolds();
  expect(healthInput.value).toBe('1200');
  expect(intervalInput.value).toBe('4005');
  const ktComp = screen.getByLabelText(/专家权重目录/) as HTMLInputElement;
  expect(ktComp.tagName).toBe('INPUT');
  expect(document.getElementById(ktComp.getAttribute('aria-describedby')!)!.textContent).toContain('--kt-method');
  fireEvent.input(ktComp, { target: { value: '/models/kt-experts.gguf' } });
  expect(argOptions()).not.toContain('--kt-weight-path'); // protected hidden

  // Switch to vLLM: health 600, interval 2205, companion hidden & cleared.
  fireEvent.click(screen.getByRole('button', { name: /vLLM/ }));
  confirmDrop();
  openFolds();
  expect(healthInput.value).toBe('600');
  expect(intervalInput.value).toBe('2205');
  expect(screen.queryByLabelText(/配套权重/)).toBeNull();
  expect([...argSelect.options].find(o => o.value === '--ssl-keyfile')?.disabled).toBe(true);
  expect([...argSelect.options].find(o => o.value === '--root-path')?.disabled).toBe(true);

  // Auto-recompute interval when changing burst, then respect manual interval edit.
  fireEvent.input(burstInput, { target: { value: '4' } });
  expect(intervalInput.value).toBe('2940'); // 4 * (600 + 60 + 15 + 60)
  fireEvent.input(intervalInput, { target: { value: '5000' } });
  fireEvent.input(burstInput, { target: { value: '5' } });
  expect(intervalInput.value).toBe('5000');

  // Switch back to KTransformers: companion was cleared when leaving KTransformers; manual interval preserved.
  fireEvent.click(screen.getByRole('button', { name: /KTransformers/ }));
  confirmDrop();
  openFolds();
  expect((screen.getByLabelText(/专家权重目录/) as HTMLInputElement).value).toBe('');
  expect(intervalInput.value).toBe('5000');
});

it('shows API key log-level warning only for affected versions and handles empty ready-version frameworks + query preselection', async () => {
  const onNavigate = vi.fn();
  handlers['GET /api/frameworks'] = () => ({
    frameworks: sampleFrameworks.filter(fw => fw.framework !== 'ktransformers'),
  });

  render(<LaunchPage initialFramework="sglang" initialVersionId="fw-sglang-old" onNavigate={onNavigate} />);
  await openForm();
  const versionSelect = pickedVersion();
  expect(versionSelect.value).toBe('fw-sglang-old');

  const keyInput = screen.getByLabelText('API 密钥文件') as HTMLInputElement;
  expect(screen.queryByText(/日志级别会调到 warning/)).toBeNull();

  // SGLang 0.5.2 (< 1.0.0) with API key file -> shows warning banner.
  fireEvent.input(keyInput, { target: { value: '/etc/keys/sg.key' } });
  expect(screen.getByText(/日志级别会调到 warning/)).toBeTruthy();

  // Switching to SGLang 1.0.0 (>= 1.0.0) clears warning.
  fireEvent.change(versionSelect, { target: { value: 'fw-sglang-new' } });
  confirmDrop();
  expect(screen.queryByText(/日志级别会调到 warning/)).toBeNull();

  // vLLM 0.28.5 (< 0.29.0) -> shows warning; vLLM 0.29.0 -> clears warning.
  fireEvent.click(screen.getByRole('button', { name: /vLLM/ }));
  confirmDrop();
  openFolds();
  expect(screen.getByText(/日志级别会调到 warning/)).toBeTruthy();
  fireEvent.change(pickedVersion(), { target: { value: 'fw-vllm-new' } });
  expect(screen.queryByText(/日志级别会调到 warning/)).toBeNull();

  // llama.cpp never shows the Python temp --config warning.
  fireEvent.click(screen.getByRole('button', { name: /llama\.cpp/ }));
  confirmDrop();
  openFolds();
  expect(screen.queryByText(/日志级别会调到 warning/)).toBeNull();

  // KTransformers has no ready versions -> shows empty state and navigation to /frameworks.
  fireEvent.click(screen.getByRole('button', { name: /KTransformers/ }));
  confirmDrop();
  openFolds();
  expect(screen.getByText(/还没有可用版本/)).toBeTruthy();
  expect(submitButton().hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('link', { name: '前往框架版本页' }));
  expect(onNavigate).toHaveBeenCalledWith('/frameworks');
});

it('shows API key log-level warning for KTransformers, previews launch command, and handles preview failure gracefully', async () => {
  let failPreview = true;
  handlers['POST /api/instances/preview'] = () => {
    if (failPreview) {
      return { status: 400, body: { code: 'invalid_argument', error: '模型权重路径不能为空' } };
    }
    return {
      command: '/data/frameworks/kt-0.7.2/bin/python -m sglang.launch_server --model-path /models/DeepSeek --kt-weight-path /models/kt.gguf',
      log_level_warning: true,
    };
  };

  render(<LaunchPage initialFramework="ktransformers" initialVersionId="fw-kt" />);
  await openForm();

  fireEvent.input(screen.getByLabelText('API 密钥文件'), { target: { value: '/etc/keys/kt.key' } });
  expect(screen.getByText(/日志级别会调到 warning/)).toBeTruthy();

  // Preview error is shown without blocking the form.
  fireEvent.click(screen.getByRole('button', { name: '预览启动命令' }));
  await screen.findByText('模型权重路径不能为空');

  failPreview = false;
  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'kt-deepseek' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/models/DeepSeek' } });
  fireEvent.input(screen.getByLabelText(/专家权重目录/), { target: { value: '/models/kt.gguf' } });
  fireEvent.click(screen.getByRole('button', { name: '预览启动命令' }));
  await screen.findByText(/--kt-weight-path \/models\/kt\.gguf/);
});

it('submits once, polls starting status every 2s, allows stopping mid-load, and cleans up polling on unmount', async () => {
  const onNavigate = vi.fn();
  let instanceDetailState: InstanceDetail | null = null;
  let detailCalls = 0;

  handlers['POST /api/instances'] = ({ body }) => {
    const req = body as { config: InstanceConfig; summary?: string };
    const created = makeInstanceInfo(req.config, 'starting', { ActiveState: 'activating', SubState: 'start-pre' });
    instanceDetailState = { ...created, revisions: [] };
    return created;
  };
  handlers['GET /api/instances/inst-new'] = () => {
    detailCalls++;
    return instanceDetailState!;
  };
  handlers['POST /api/instances/inst-new/stop'] = () => {
    instanceDetailState = {
      ...instanceDetailState!,
      status: { ...instanceDetailState!.status, State: 'stopped', ActiveState: 'inactive', SubState: 'dead' },
    };
    return { ok: true };
  };

  render(<LaunchPage initialFramework="vllm" initialVersionId="fw-vllm-new" onNavigate={onNavigate} />);
  await openForm();

  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'vllm-qwen' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/models/Qwen3-32B' } });

  vi.useFakeTimers();
  await act(async () => {
    fireEvent.click(submitButton());
    await vi.advanceTimersByTimeAsync(0);
  });

  const postCall = requests.find(r => r.method === 'POST' && r.path === '/api/instances');
  expect(postCall?.body).toMatchObject({
    summary: '开启生产',
    model_ids: ['vllm-qwen'],
    config: {
      Name: 'vllm-qwen',
      FrameworkVersionID: 'fw-vllm-new',
      ModelPath: '/models/Qwen3-32B',
      CompanionPaths: null,
      ListenHost: '127.0.0.1',
      ListenPort: 0,
      Autostart: false,
      RestartPolicy: { HealthTimeoutSec: 600, TimeoutStopSec: 60, RestartSec: 15, StartLimitBurst: 3, StartLimitIntervalSec: 2205, UMask: '0077' },
    },
  });

  expect(screen.getByText(/正在加载$/)).toBeTruthy();
  expect(screen.getByText(/activating \/ start-pre/)).toBeTruthy();

  // First 2s poll updates systemd substate while still starting.
  instanceDetailState = {
    ...instanceDetailState!,
    status: { ...instanceDetailState!.status, ActiveState: 'activating', SubState: 'start' },
  };
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(detailCalls).toBe(1);
  expect(screen.getByText(/activating \/ start/)).toBeTruthy();

  // User clicks stop loading -> stops instance, refreshes status, and halts polling.
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '停止加载' }));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(requests.some(r => r.method === 'POST' && r.path === '/api/instances/inst-new/stop')).toBe(true);
  expect(screen.getByText(/已停止加载/)).toBeTruthy();

  const callsAfterStop = detailCalls;
  await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
  expect(detailCalls).toBe(callsAfterStop);
});

it('shows fast-failed retained instance with logs, detail link, restart action, and preserves form on 409 validation error', async () => {
  const onNavigate = vi.fn();
  let attempt = 0;

  handlers['POST /api/instances'] = ({ body }) => {
    attempt++;
    const req = body as { config: InstanceConfig };
    if (attempt === 1) {
      return { status: 409, body: { code: 'port_in_use', error: '端口 8000 已被占用' } };
    }
    return makeInstanceInfo(req.config, 'failed', {
      Reason: 'CUDA out of memory',
      TailLogs: 'RuntimeError: CUDA out of memory\nexit status 1',
    });
  };
  handlers['POST /api/instances/inst-new/start'] = () => ({
    ...makeInstanceInfo({} as InstanceConfig, 'running').status,
  });

  render(<LaunchPage initialFramework="sglang" initialVersionId="fw-sglang-new" onNavigate={onNavigate} />);
  await openForm();

  const nameInput = screen.getByLabelText('生产实例名称') as HTMLInputElement;
  const modelInput = screen.getByLabelText('模型权重路径') as HTMLInputElement;
  const portInput = ownPort();

  fireEvent.input(nameInput, { target: { value: 'sg-chat' } });
  fireEvent.input(modelInput, { target: { value: '/models/Qwen3-32B' } });

  // 409 conflict preserves form inputs so user can adjust port and retry.
  fireEvent.click(submitButton());
  await screen.findByText('端口 8000 已被占用');
  expect(nameInput.value).toBe('sg-chat');
  expect(modelInput.value).toBe('/models/Qwen3-32B');

  // Change port and resubmit -> fast failure returns 200 with retained failed instance.
  fireEvent.input(portInput, { target: { value: '8100' } });
  fireEvent.click(submitButton());
  await screen.findByText(/已经创建，配置保留在本机/);
  expect(screen.getByText('CUDA out of memory')).toBeTruthy();
  expect(screen.getByText(/RuntimeError: CUDA out of memory/)).toBeTruthy();

  fireEvent.click(screen.getByRole('link', { name: '打开详情' }));
  expect(onNavigate).toHaveBeenCalledWith('/instances/inst-new');

  // Restart button transitions to running banner.
  fireEvent.click(screen.getByRole('button', { name: '重新启动' }));
  await screen.findByText(/已经可以用了/);
  fireEvent.click(screen.getByRole('link', { name: '查看看板' }));
  expect(onNavigate).toHaveBeenCalledWith('/');
});

it('cleans up active starting poll timer when LaunchPage unmounts', async () => {
  let detailCalls = 0;
  handlers['POST /api/instances'] = ({ body }) => {
    const req = body as { config: InstanceConfig };
    return makeInstanceInfo(req.config, 'starting');
  };
  handlers['GET /api/instances/inst-new'] = () => {
    detailCalls++;
    return { ...makeInstanceInfo({ Name: 'x' } as InstanceConfig, 'starting'), revisions: [] };
  };

  const { unmount } = render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await openForm();

  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'llama-test' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/models/a.gguf' } });

  vi.useFakeTimers();
  await act(async () => {
    fireEvent.click(submitButton());
    await vi.advanceTimersByTimeAsync(0);
  });

  unmount();
  await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
  expect(detailCalls).toBe(0);
});

it('supports dual-value and repeatable args, env vars, and polling transition from starting to running', async () => {
  let polls = 0;
  let submittedConfig: InstanceConfig | null = null;
  handlers['POST /api/instances'] = ({ body }) => {
    submittedConfig = (body as { config: InstanceConfig }).config;
    return makeInstanceInfo(submittedConfig, 'starting');
  };
  handlers['GET /api/instances/inst-new'] = () => {
    polls++;
    return { ...makeInstanceInfo(submittedConfig!, 'running'), revisions: [] };
  };

  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await openForm();

  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'llama-moe' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/models/moe.gguf' } });

  const argSelect = screen.getByLabelText('参数名') as HTMLSelectElement;
  fireEvent.change(argSelect, { target: { value: '--control-vector-layer-range' } });
  fireEvent.input(screen.getByLabelText('起始层号'), { target: { value: '4' } });
  fireEvent.input(screen.getByLabelText('结束层号'), { target: { value: '12' } });
  fireEvent.click(screen.getByRole('button', { name: '添加参数' }));

  fireEvent.change(argSelect, { target: { value: '-ot' } });
  fireEvent.input(screen.getByLabelText('参数值'), { target: { value: 'blk.0=CPU' } });
  fireEvent.click(screen.getByRole('button', { name: '添加参数' }));
  fireEvent.input(screen.getByLabelText('参数值'), { target: { value: 'blk.1=CPU' } });
  fireEvent.click(screen.getByRole('button', { name: '添加参数' }));

  fireEvent.click(screen.getByRole('button', { name: '添加环境变量' }));
  fireEvent.input(screen.getByLabelText('变量名 1'), { target: { value: 'CUDA_VISIBLE_DEVICES' } });
  fireEvent.input(screen.getByLabelText('变量值 1'), { target: { value: '0' } });

  vi.useFakeTimers();
  await act(async () => {
    fireEvent.click(submitButton());
    await vi.advanceTimersByTimeAsync(0);
  });

  expect(submittedConfig).toMatchObject({
    Args: [
      { flag: '--control-vector-layer-range', value: '', values: ['4', '12'] },
      { flag: '-ot', value: 'blk.0=CPU' },
      { flag: '-ot', value: 'blk.1=CPU' },
    ],
    Env: [{ Key: 'CUDA_VISIBLE_DEVICES', Value: '0' }],
  });

  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(polls).toBe(1);
  expect(screen.getByText(/已经可以用了/)).toBeTruthy();

  // Polling stops once running.
  await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
  expect(polls).toBe(1);
});

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

function makeSampleRecommendation(overrides?: Partial<RecommendationResponse>): RecommendationResponse {
  return {
    snapshot_ts: 1800000099000,
    snapshot_stale: false,
    is_wsl2: false,
    framework: 'llama.cpp',
    framework_version_id: 'fw-llama',
    eligible: true,
    unmanaged_vram_bytes: 0,
    model: {
      format: 'gguf',
      architecture: 'qwen3moe',
      unknown_architecture: false,
      confidence: 'high',
      is_moe: true,
      layer_count: 48,
      expert_count: 128,
      experts_used: 8,
      attention_kind: 'GQA',
      max_context_length: 131072,
      non_expert_bytes: 4 * GiB,
      routed_expert_bytes: 16 * GiB,
      vision_bytes: 512 * MiB,
      companion_bytes: 512 * MiB,
      total_weight_bytes: 21 * GiB,
    },
    tiers: [
      {
        id: 'speed',
        label: '速度优先',
        available: true,
        fit: true,
        confidence: 'high',
        context_length: 8192,
        concurrency: 1,
        kv_dtype: 'f16',
        args: [
          { flag: '--ctx-size', value: '8192' },
          { flag: '--port', value: '9999' }, // protected: must be ignored on adoption
        ],
        env: [{ Key: 'CUDA_VISIBLE_DEVICES', Value: '0' }],
        selected_gpu_ids: ['GPU-0'],
        usage: {
          vram_total_bytes: 18 * GiB,
          vram_weights_bytes: 15 * GiB,
          vram_kv_bytes: 1 * GiB,
          vram_overhead_bytes: 1 * GiB,
          vram_margin_bytes: 1 * GiB,
          ram_total_bytes: 12 * GiB,
          ram_weights_bytes: 6 * GiB,
          ram_pinned_bytes: 2 * GiB,
          ram_kv_bytes: 0,
          ram_overhead_bytes: 1 * GiB,
          ram_margin_bytes: 3 * GiB,
        },
        per_gpu: [
          {
            stable_id: 'GPU-0',
            index: 0,
            name: 'RTX 5090',
            total_vram_bytes: 32 * GiB,
            free_vram_bytes: 28 * GiB,
            needed_vram_bytes: 18 * GiB,
            deficit_bytes: 0,
          },
        ],
        calibration_applied: true,
        calibration_samples: 4,
        calibration_delta_vram_bytes: 256 * MiB,
        calibration_delta_ram_bytes: -128 * MiB,
        source: 'llama-fit-params',
      },
      {
        id: 'long_context',
        label: '长上下文',
        available: true,
        fit: true,
        confidence: 'medium',
        context_length: 65536,
        concurrency: 1,
        kv_dtype: 'q8_0',
        args: [{ flag: '--ctx-size', value: '65536' }],
        usage: {
          vram_total_bytes: 22 * GiB,
          vram_weights_bytes: 15 * GiB,
          vram_kv_bytes: 4 * GiB,
          vram_overhead_bytes: 2 * GiB,
          vram_margin_bytes: 1 * GiB,
          ram_total_bytes: 10 * GiB,
          ram_weights_bytes: 6 * GiB,
          ram_pinned_bytes: 0,
          ram_kv_bytes: 0,
          ram_overhead_bytes: 1 * GiB,
          ram_margin_bytes: 3 * GiB,
        },
        per_gpu: [
          {
            stable_id: 'GPU-0',
            index: 0,
            name: 'RTX 5090',
            total_vram_bytes: 32 * GiB,
            free_vram_bytes: 28 * GiB,
            needed_vram_bytes: 22 * GiB,
            deficit_bytes: 0,
          },
        ],
        calibration_applied: false,
        calibration_samples: 2,
        source: 'tensor',
      },
      {
        id: 'concurrent',
        label: '多并发',
        available: false,
        fit: false,
        confidence: 'low',
        unavailable_reason: '当前显存不足以支撑 4 路并发',
        context_length: 4096,
        concurrency: 4,
        args: [],
        usage: {
          vram_total_bytes: 36 * GiB,
          vram_weights_bytes: 20 * GiB,
          vram_kv_bytes: 12 * GiB,
          vram_overhead_bytes: 2 * GiB,
          vram_margin_bytes: 2 * GiB,
          ram_total_bytes: 8 * GiB,
          ram_weights_bytes: 4 * GiB,
          ram_pinned_bytes: 0,
          ram_kv_bytes: 0,
          ram_overhead_bytes: 1 * GiB,
          ram_margin_bytes: 3 * GiB,
        },
        calibration_applied: false,
        calibration_samples: 0,
        source: 'tensor',
      },
    ],
    ...overrides,
  };
}

function makeSampleEstimate(overrides?: Partial<EstimateResponse>): EstimateResponse {
  return {
    snapshot_ts: 1800000105000,
    snapshot_stale: false,
    is_wsl2: false,
    fit: true,
    confidence: 'high',
    usage: {
      vram_total_bytes: 19 * GiB,
      vram_weights_bytes: 15 * GiB,
      vram_kv_bytes: 2 * GiB,
      vram_overhead_bytes: 1 * GiB,
      vram_margin_bytes: 1 * GiB,
      ram_total_bytes: 12 * GiB,
      ram_weights_bytes: 6 * GiB,
      ram_pinned_bytes: 2 * GiB,
      ram_kv_bytes: 0,
      ram_overhead_bytes: 1 * GiB,
      ram_margin_bytes: 3 * GiB,
    },
    per_gpu: [
      {
        stable_id: 'GPU-0',
        index: 0,
        name: 'RTX 5090',
        total_vram_bytes: 32 * GiB,
        free_vram_bytes: 26 * GiB,
        needed_vram_bytes: 19 * GiB,
        deficit_bytes: 0,
      },
    ],
    unmanaged_vram_bytes: 0,
    calibration_applied: true,
    calibration_samples: 4,
    ...overrides,
  };
}

it('supports scanned model/companion dropdowns with manual editing, missing-shard warning, and empty-dirs settings link', async () => {
  const onNavigate = vi.fn();
  const scanPayload: ModelScanResponse = {
    dirs: ['/srv/models'],
    truncated: false,
    models: [
      {
        path: '/srv/models/qwen3.gguf',
        dir: '/srv/models',
        name: 'qwen3.gguf',
        format: 'gguf',
        role: 'model',
        size_bytes: 20 * GiB,
        shard_count: 1,
      },
      {
        path: '/srv/models/broken-model.gguf',
        dir: '/srv/models',
        name: 'broken-model.gguf',
        format: 'gguf',
        role: 'model',
        size_bytes: 10 * GiB,
        shard_count: 4,
        missing_shards: ['broken-00003-of-00004.gguf'],
      },
      {
        path: '/srv/models/mmproj.gguf',
        dir: '/srv/models',
        name: 'mmproj.gguf',
        format: 'gguf',
        role: 'mmproj',
        size_bytes: 500 * MiB,
        shard_count: 1,
      },
      {
        path: '/srv/models/Qwen3-HF',
        dir: '/srv/models',
        name: 'Qwen3-HF',
        format: 'hf',
        role: 'model',
        size_bytes: 64 * GiB,
        shard_count: 8,
      },
    ],
  };
  handlers['GET /api/models/scan'] = () => scanPayload;
  handlers['POST /api/recommendations'] = () => makeSampleRecommendation();

  const first = render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" onNavigate={onNavigate} />);
  await openForm();
  const modelSelect = screen.getByLabelText('选择模型权重') as HTMLSelectElement;
  const groups = [...modelSelect.querySelectorAll('optgroup')].map(el => el.label);
  expect(groups).toEqual(['GGUF', 'Hugging Face']);

  // Select broken GGUF -> populates input and shows missing shards warning.
  fireEvent.change(modelSelect, { target: { value: '/srv/models/broken-model.gguf' } });
  expect(modelSelect.value).toBe('/srv/models/broken-model.gguf');
  expect(screen.getByText(/broken-00003-of-00004\.gguf/)).toBeTruthy();
  // 选了列表里的就不再摆一个输入框，末项才露出来。
  expect(screen.queryByLabelText('模型权重路径')).toBeNull();
  fireEvent.change(modelSelect, { target: { value: [...modelSelect.options].at(-1)!.value } });
  const modelInput = screen.getByLabelText('模型权重路径') as HTMLInputElement;
  expect(modelInput.value).toBe('/srv/models/broken-model.gguf');

  // Manual override works freely after dropdown selection.
  fireEvent.input(modelInput, { target: { value: '/custom/hand-typed.gguf' } });
  expect(modelInput.value).toBe('/custom/hand-typed.gguf');

  // llama.cpp mmproj quick-select appends to textarea without colliding with companion label.
  const mmprojSelect = screen.getByLabelText('从扫描结果添加') as HTMLSelectElement;
  fireEvent.change(mmprojSelect, { target: { value: '/srv/models/mmproj.gguf' } });
  expect((screen.getByLabelText(/多模态投影文件/) as HTMLTextAreaElement).value).toBe('/srv/models/mmproj.gguf');

  // Switch to KTransformers -> HF preferred, expert weight directory quick-select populates directory paths (never .gguf files).
  fireEvent.click(screen.getByRole('button', { name: /KTransformers/ }));
  confirmDrop();
  openFolds();
  const ktGroups = [...screen.getByLabelText('选择模型权重').querySelectorAll('optgroup')].map(el => el.label);
  expect(ktGroups).toEqual(['Hugging Face', 'GGUF']);
  const ktSelect = screen.getByLabelText('从扫描结果选择') as HTMLSelectElement;
  const ktOptionValues = [...ktSelect.options].map(o => o.value).filter(Boolean);
  expect(ktOptionValues).toEqual(['/srv/models', '/srv/models/Qwen3-HF']);
  expect(ktOptionValues.every(v => !v.endsWith('.gguf'))).toBe(true);
  fireEvent.change(ktSelect, { target: { value: '/srv/models' } });
  const ktInput = screen.getByLabelText(/专家权重目录/) as HTMLInputElement;
  expect(ktInput.value).toBe('/srv/models');
  expect(document.getElementById(ktInput.getAttribute('aria-describedby')!)!.textContent).toContain('不使用单文件');
  first.unmount();

  // When no model dirs are registered, show lightweight link to /settings.
  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" onNavigate={onNavigate} />);
  const settingsLink = await screen.findByRole('link', { name: '去登记模型目录' });
  fireEvent.click(settingsLink);
  expect(onNavigate).toHaveBeenCalledWith('/settings#models');
});

it('renders three-tier recommendations with tensor accounting, calibration, one-click adoption without overwriting protected fields, and 300ms debounced live estimate', async () => {
  let recCalls = 0;
  let estCalls = 0;
  let lastEstBody: unknown;
  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = () => {
    recCalls++;
    return makeSampleRecommendation();
  };
  handlers['POST /api/recommendations/estimate'] = ({ body }) => {
    estCalls++;
    lastEstBody = body;
    return makeSampleEstimate({
      fit: false,
      per_gpu: [
        {
          stable_id: 'GPU-0',
          index: 0,
          name: 'RTX 5090',
          total_vram_bytes: 32 * GiB,
          free_vram_bytes: 20 * GiB,
          needed_vram_bytes: 24 * GiB,
          deficit_bytes: 4 * GiB,
        },
      ],
    });
  };

  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await openForm();

  vi.useFakeTimers();
  const portInput = ownPort();
  fireEvent.input(portInput, { target: { value: '8123' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });

  // 400ms debounce triggers POST /api/recommendations.
  await act(async () => { await vi.advanceTimersByTimeAsync(399); });
  expect(recCalls).toBe(0);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(recCalls).toBe(1);

  const recSection = screen.getByRole('region', { name: '推荐配置' });
  expect(screen.getByText('qwen3moe')).toBeTruthy();
  expect(screen.getByText('MoE，每次激活 8/128 个专家')).toBeTruthy();
  expect(recSection.textContent).toContain('框架自带估算，已校准 4 次');
  expect(recSection.textContent).toContain('当前显存不足以支撑 4 路并发');
  // 还没采用档位时，提交区不借用档位的数字。
  expect(estimateShown()).toBe(false);

  const speedCard = recSection.querySelector('[data-tier-id="speed"]') as HTMLElement;
  expect(within(speedCard).getByText('放得下')).toBeTruthy();
  const concurrentCard = recSection.querySelector('[data-tier-id="concurrent"]') as HTMLElement;
  expect(within(concurrentCard).getByText('不可用')).toBeTruthy();
  // 算不了的写明，不显示成 0 GiB。
  expect(within(concurrentCard).getAllByText('无法估算')).toHaveLength(2);
  expect(concurrentCard.hasAttribute('disabled')).toBe(true);
  // 没校准过的不直接说放得下。
  const longCard = recSection.querySelector('[data-tier-id="long_context"]') as HTMLElement;
  expect(within(longCard).getByText('要再核对')).toBeTruthy();

  // Adopt speed tier -> applies --ctx-size 8192 and CUDA_VISIBLE_DEVICES=0, ignores protected --port 9999.
  adopt(speedCard);
  expect(speedCard.getAttribute('aria-pressed')).toBe('true');
  expect(rail().querySelector('.rail-val')!.textContent).toBe('18.00GiB');
  fireEvent.click(within(rail()).getByRole('button', { name: '占用明细' }));
  expect(rail().textContent).toContain('按实测修正：显存 +256 MiB，内存 -128 MiB');
  expect(rail().textContent).toContain('其中锁页内存约 2.00 GiB');
  expect(portInput.value).toBe('8123');
  expect(screen.getByText('--ctx-size', { selector: 'code' })).toBeTruthy();
  expect((screen.getByLabelText('--ctx-size 参数值') as HTMLInputElement).value).toBe('8192');
  expect(screen.queryByText('--port', { selector: 'code' })).toBeNull();
  expect((screen.getByLabelText('变量名 1') as HTMLInputElement).value).toBe('CUDA_VISIBLE_DEVICES');
  expect((screen.getByLabelText('变量值 1') as HTMLInputElement).value).toBe('0');

  // Rapid manual tweaks within 300ms coalesce into a single POST /api/recommendations/estimate.
  fireEvent.input(screen.getByLabelText('--ctx-size 参数值'), { target: { value: '16384' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(150); });
  fireEvent.input(screen.getByLabelText('--ctx-size 参数值'), { target: { value: '32768' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(299); });
  expect(estCalls).toBe(0);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(estCalls).toBe(1);
  expect(lastEstBody).toMatchObject({
    framework_version_id: 'fw-llama',
    model_path: '/srv/models/qwen3.gguf',
    args: [{ flag: '--ctx-size', value: '32768' }],
    env: [{ Key: 'CUDA_VISIBLE_DEVICES', Value: '0' }],
  });
  expect(rail().textContent).toContain('还差 4.00 GiB');
  expect(rail().textContent).toContain('放不下');
  // 手改过参数以后，再采用档位要先确认。
  expect(speedCard.textContent).toContain('当前参数和这一档不同');
  fireEvent.click(speedCard);
  expect(screen.getByText('采用「速度优先」会覆盖手改过的启动参数，直连地址和密钥文件不变。')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect((screen.getByLabelText('--ctx-size 参数值') as HTMLInputElement).value).toBe('32768');
});

it('never marks WSL2, stale snapshot, or unknown architecture as fit and displays ineligible reason', async () => {
  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = () => makeSampleRecommendation({
    is_wsl2: true,
    snapshot_stale: true,
    eligible: false,
    ineligible_reason: 'KTransformers 仅支持 MoE 模型且需要 AVX2 指令集',
    model: {
      ...makeSampleRecommendation().model,
      unknown_architecture: true,
      confidence: 'low',
    },
  });

  render(<LaunchPage initialFramework="ktransformers" initialVersionId="fw-kt" />);
  await openForm();

  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/mystery' } });
  fireEvent.click(screen.getByRole('button', { name: '重新计算' }));

  const recSection = await screen.findByRole('region', { name: '推荐配置' });
  await within(recSection).findByText(/KTransformers 仅支持 MoE 模型/);
  expect(recSection.textContent).toContain('WSL2');
  expect(recSection.textContent).toContain('空闲显存的读数已经过期');
  expect(recSection.textContent).toContain('认不出模型架构');

  const speedCard = recSection.querySelector('[data-tier-id="speed"]') as HTMLElement;
  expect(within(speedCard).getByText('要再核对')).toBeTruthy();
  expect(within(speedCard).queryByText('放得下')).toBeNull();
});

it('displays minimal eviction suggestion and unmanaged VRAM notice without ever triggering automatic stop', async () => {
  const onNavigate = vi.fn();
  let recCalls = 0;
  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = () => {
    recCalls++;
    const base = makeSampleRecommendation();
    return {
      ...base,
      unmanaged_vram_bytes: 3 * GiB,
      tiers: [
        {
          ...base.tiers[0],
          fit: false,
          eviction: {
            target_tier: 'speed',
            instances: [
              {
                instance_id: 'inst-other',
                name: 'writer-70b',
                reclaim_vram_bytes: 14 * GiB,
                reclaim_ram_bytes: 4 * GiB,
              },
            ],
            reclaim_vram_bytes: 14 * GiB,
            reclaim_ram_bytes: 4 * GiB,
            can_fit_after: true,
            summary: '停用 writer-70b 后可满足速度优先档位显存需求',
          },
        },
      ],
    };
  };

  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" onNavigate={onNavigate} />);
  await openForm();

  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/big.gguf' } });
  fireEvent.click(screen.getByRole('button', { name: '重新计算' }));

  const evictionRegion = await screen.findByRole('group', { name: '腾出资源' });
  expect(evictionRegion.textContent).toContain('不归这里管理的进程占着 3.00 GiB 显存');
  expect(evictionRegion.textContent).toContain('停掉 writer-70b 可以腾出 14.00 GiB 显存、4.00 GiB 内存');
  expect(within(evictionRegion).getByText('腾出后放得下')).toBeTruthy();

  // Must never offer a stop button or call POST /stop automatically.
  expect(within(evictionRegion).queryByRole('button')).toBeNull();
  const open = within(evictionRegion).getByRole('link', { name: '打开 writer-70b 的详情' });
  expect(open.getAttribute('href')).toBe('/instances/inst-other');
  expect(open.getAttribute('target')).toBe('_blank');
  expect(onNavigate).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: '重新计算' }));
  await waitFor(() => expect(recCalls).toBe(2));
  expect(requests.some(r => r.path.endsWith('/stop'))).toBe(false);
});

it('sends snapshot baseline on submit, handles 409 resource_changed warning, and allows recalculate or ignore_resource_warning submit', async () => {
  let recCalls = 0;
  let createCalls = 0;
  const createBodies: unknown[] = [];

  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = () => {
    recCalls++;
    return makeSampleRecommendation();
  };
  handlers['POST /api/instances'] = ({ body }) => {
    createCalls++;
    createBodies.push(body);
    const req = body as { config: InstanceConfig; ignore_resource_warning?: boolean };
    if (!req.ignore_resource_warning) {
      return {
        status: 409,
        body: {
          code: 'resource_changed',
          error: '提交前本机空闲显存减少超过 5%',
          resource_change: {
            previous_free_vram_bytes: 28 * GiB,
            current_free_vram_bytes: 20 * GiB,
            delta_bytes: -8 * GiB,
            estimate: makeSampleEstimate({ fit: false }),
          },
        },
      };
    }
    return makeInstanceInfo(req.config, 'running');
  };

  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await openForm();

  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'qwen-prod' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });
  fireEvent.click(screen.getByRole('button', { name: '重新计算' }));
  await screen.findByText('qwen3moe');

  // First submit carries expected_snapshot_ts and expected_free_vram_bytes -> 409 resource_changed.
  fireEvent.click(submitButton());
  await screen.findByText(/^空闲显存(少了|和估算时)/);
  expect(createCalls).toBe(1);
  expect(createBodies[0]).toMatchObject({
    expected_snapshot_ts: 1800000099000,
    expected_free_vram_bytes: 28 * GiB,
  });
  expect(screen.getByText('空闲显存少了 8.00 GiB')).toBeTruthy();
  expect(screen.getByText('估算时空闲 28.00 GiB，现在 20.00 GiB。')).toBeTruthy();
  // 已经放不下时，先推荐重新计算。
  expect(screen.getByRole('button', { name: '重新计算推荐' }).classList.contains('primary')).toBe(true);
  expect(screen.getByRole('button', { name: '按现在的显存继续开启' }).classList.contains('primary')).toBe(false);

  // Clicking recalculate refreshes recommendations.
  fireEvent.click(screen.getByRole('button', { name: '重新计算推荐' }));
  await screen.findByText('qwen3moe');
  expect(recCalls).toBe(2);

  // Trigger 409 again and proceed with ignore_resource_warning: true.
  fireEvent.click(submitButton());
  await screen.findByText(/^空闲显存(少了|和估算时)/);
  fireEvent.click(screen.getByRole('button', { name: '按现在的显存继续开启' }));
  await screen.findByText(/已经可以用了/);
  expect(createBodies.at(-1)).toMatchObject({ ignore_resource_warning: true });
});

it('displays startup OOM diagnosis on failed launch and backfills suggested set/remove arg changes into form', async () => {
  const oomDiag: OOMDiagnosis = {
    kind: 'vram_oom',
    summary: '启动时分配 KV 缓存超出单卡可用显存',
    evidence: 'ggml_backend_cuda_buffer_type_alloc_buffer: out of memory',
    oom_kill_delta: 0,
    invocation_id: 'inv-oom',
    suggested_changes: [
      { flag: '--ctx-size', action: 'set', old_value: '32768', new_value: '16384', reason: '减半上下文长度以释放显存' },
      { flag: '-ot', action: 'remove', old_value: 'blk.0=CUDA', reason: '移除固定显存绑定规则' },
    ],
  };

  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = () => makeSampleRecommendation();
  handlers['POST /api/recommendations/estimate'] = () => makeSampleEstimate();
  handlers['POST /api/instances'] = ({ body }) => {
    const req = body as { config: InstanceConfig };
    return makeInstanceInfo(req.config, 'failed', {
      InvocationID: 'inv-oom',
      Reason: 'CUDA out of memory',
      TailLogs: 'out of memory',
    });
  };
  handlers['GET /api/instances/inst-new/oom-diagnosis'] = () => oomDiag;

  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await openForm();

  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'oom-test' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });

  const argSelect = screen.getByLabelText('参数名') as HTMLSelectElement;
  fireEvent.change(argSelect, { target: { value: '--ctx-size' } });
  fireEvent.input(screen.getByLabelText('参数值'), { target: { value: '32768' } });
  fireEvent.click(screen.getByRole('button', { name: '添加参数' }));
  fireEvent.change(argSelect, { target: { value: '-ot' } });
  fireEvent.input(screen.getByLabelText('参数值'), { target: { value: 'blk.0=CUDA' } });
  fireEvent.click(screen.getByRole('button', { name: '添加参数' }));

  fireEvent.click(submitButton());
  const oomSection = await screen.findByRole('region', { name: '启动失败的原因' });
  await within(oomSection).findByText('启动失败，显存不足');
  expect(oomSection.textContent).toContain('启动时分配 KV 缓存超出单卡可用显存');
  expect(oomSection.textContent).toContain('out of memory');

  fireEvent.click(within(oomSection).getByRole('button', { name: '应用建议参数' }));
  expect(screen.getByText('建议参数已经填到表单里，还没有保存。')).toBeTruthy();
  expect((screen.getByLabelText('--ctx-size 参数值') as HTMLInputElement).value).toBe('16384');
  expect(screen.queryByLabelText('-ot 参数值')).toBeNull();
});

it('ignores out-of-order recommendation responses so stale results never overwrite newer model recommendations', async () => {
  let resolveSlow: ((res: RecommendationResponse) => void) | undefined;
  let slowSettled = false;
  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = ({ body }) => {
    const req = body as { model_path: string };
    if (req.model_path === '/srv/models/old.gguf') {
      return new Promise<RecommendationResponse>(resolve => {
        resolveSlow = res => {
          slowSettled = true;
          resolve(res);
        };
      });
    }
    return makeSampleRecommendation({
      model: { ...makeSampleRecommendation().model, architecture: 'new_arch_v2' },
    });
  };

  try {
    render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
    await openForm();

    const modelInput = screen.getByLabelText('模型权重路径');
    fireEvent.input(modelInput, { target: { value: '/srv/models/old.gguf' } });
    fireEvent.click(screen.getByRole('button', { name: '重新计算' }));
    await waitFor(() => expect(resolveSlow).toBeDefined());

    // Switch to newer model before old response settles; stale sequence is invalidated immediately.
    fireEvent.input(modelInput, { target: { value: '/srv/models/new.gguf' } });
    fireEvent.click(screen.getByRole('button', { name: '重新计算' }));

    // Late arrival from old model must be discarded while newer model response lands cleanly.
    await act(async () => {
      resolveSlow?.(makeSampleRecommendation({
        model: { ...makeSampleRecommendation().model, architecture: 'stale_old_arch' },
      }));
      await Promise.resolve();
    });

    await screen.findByText('new_arch_v2');
    expect(screen.queryByText('stale_old_arch')).toBeNull();
  } finally {
    if (!slowSettled) resolveSlow?.(makeSampleRecommendation());
  }
});

it('defaults --metrics for new llama.cpp drafts when supported, filters on unsupported versions, and lets users remove or adopt overrides', async () => {
  const llamaWithMetrics: FrameworkVersion = {
    ...sampleFrameworks[0],
    id: 'fw-llama-metrics',
    version: 'b13310',
    capabilities: {
      ...sampleFrameworks[0].capabilities,
      '--metrics': { ...baseCap, canonical: '--metrics', value_type: 'bool', description: '启用 Prometheus 指标端点' },
    },
  };
  const llamaNoMetrics: FrameworkVersion = {
    ...sampleFrameworks[0],
    id: 'fw-llama-no-metrics',
    version: 'b12000',
  };
  handlers['GET /api/frameworks'] = () => ({ frameworks: [llamaWithMetrics, llamaNoMetrics, ...sampleFrameworks.slice(1)] });
  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = () => makeSampleRecommendation({ framework_version_id: 'fw-llama-metrics' });

  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama-metrics" />);
  await openForm();
  const versionSelect = pickedVersion();
  expect(versionSelect.value).toBe('fw-llama-metrics');
  expect(screen.getByText('--metrics', { selector: 'code' })).toBeTruthy();

  // Switching to a llama.cpp version without --metrics filters it out automatically.
  fireEvent.change(versionSelect, { target: { value: 'fw-llama-no-metrics' } });
  confirmDrop();
  expect(screen.queryByText('--metrics', { selector: 'code' })).toBeNull();

  // Switching back to the version with --metrics restores default on untouched draft.
  fireEvent.change(versionSelect, { target: { value: 'fw-llama-metrics' } });
  confirmDrop();
  expect(screen.getByText('--metrics', { selector: 'code' })).toBeTruthy();

  // User manually removes --metrics -> stays removed across version switches.
  const metricsRow = screen.getByText('--metrics', { selector: 'code' }).closest('.arg-row') as HTMLElement;
  fireEvent.click(within(metricsRow).getByRole('button', { name: '删除' }));
  expect(screen.queryByText('--metrics', { selector: 'code' })).toBeNull();
  fireEvent.change(versionSelect, { target: { value: 'fw-llama-no-metrics' } });
  confirmDrop();
  fireEvent.change(versionSelect, { target: { value: 'fw-llama-metrics' } });
  confirmDrop();
  expect(screen.queryByText('--metrics', { selector: 'code' })).toBeNull();

  // Adopting a recommendation tier overrides args cleanly.
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });
  fireEvent.click(screen.getByRole('button', { name: '重新计算' }));
  const recSection = await screen.findByRole('region', { name: '推荐配置' });
  const speedCard = await waitFor(() => {
    const el = recSection.querySelector('[data-tier-id="speed"]');
    expect(el).toBeTruthy();
    return el as HTMLElement;
  });
  adopt(speedCard);
  expect(screen.getByText('--ctx-size', { selector: 'code' })).toBeTruthy();
  expect(screen.queryByText('--metrics', { selector: 'code' })).toBeNull();
});

it('filters compatible args strictly by probed capabilities keys and unknown_flags without expanding unpublished aliases or negated flags', async () => {
  const fwA: FrameworkVersion = {
    ...sampleFrameworks[0],
    id: 'fw-llama-a',
    version: 'b13301',
    capabilities: {
      '--ctx-size': { ...baseCap, canonical: '--ctx-size', aliases: ['-c'], negated: ['--no-ctx'], value_type: 'int', description: 'ctx' },
      '-c': { ...baseCap, canonical: '--ctx-size', aliases: ['-c'], value_type: 'int', description: 'ctx short' },
      '--no-mmap': { ...baseCap, canonical: '--mmap', negated: ['--no-mmap'], value_type: 'bool', description: 'disable mmap' },
      '--mmap': { ...baseCap, canonical: '--mmap', negated: ['--no-mmap'], value_type: 'bool', description: 'enable mmap' },
    },
    unknown_flags: [{ flag: '--custom-keep', remote_editable: true, description: 'custom' }],
  };
  const fwB: FrameworkVersion = {
    ...sampleFrameworks[0],
    id: 'fw-llama-b',
    version: 'b13302',
    capabilities: {
      // Only publishes --ctx-size and --mmap; does NOT publish -c or --no-mmap!
      '--ctx-size': { ...baseCap, canonical: '--ctx-size', aliases: ['-c'], value_type: 'int', description: 'ctx' },
      '--mmap': { ...baseCap, canonical: '--mmap', negated: ['--no-mmap'], value_type: 'bool', description: 'enable mmap' },
    },
    unknown_flags: [{ flag: '--custom-keep', remote_editable: true, description: 'custom' }],
  };
  handlers['GET /api/frameworks'] = () => ({ frameworks: [fwA, fwB] });

  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama-a" />);
  await openForm();
  const versionSelect = pickedVersion();

  const argSelect = screen.getByLabelText('参数名') as HTMLSelectElement;
  fireEvent.change(argSelect, { target: { value: '-c' } });
  fireEvent.input(screen.getByLabelText('参数值'), { target: { value: '8192' } });
  fireEvent.click(screen.getByRole('button', { name: '添加参数' }));

  fireEvent.change(argSelect, { target: { value: '--no-mmap' } });
  fireEvent.click(screen.getByRole('button', { name: '添加参数' }));

  fireEvent.click(screen.getByRole('button', { name: /展开未知参数/ }));
  fireEvent.change(argSelect, { target: { value: '--custom-keep' } });
  fireEvent.input(screen.getByLabelText('参数值'), { target: { value: '1' } });
  fireEvent.click(screen.getByRole('button', { name: '添加参数' }));

  expect(screen.getByText('-c', { selector: 'code' })).toBeTruthy();
  expect(screen.getByText('--no-mmap', { selector: 'code' })).toBeTruthy();
  expect(screen.getByText('--custom-keep', { selector: 'code' })).toBeTruthy();

  // Switch to fw-llama-b: unpublished -c and --no-mmap are dropped, while unknown_flags --custom-keep is preserved.
  fireEvent.change(versionSelect, { target: { value: 'fw-llama-b' } });
  confirmDrop();
  expect(screen.queryByText('-c', { selector: 'code' })).toBeNull();
  expect(screen.queryByText('--no-mmap', { selector: 'code' })).toBeNull();
  expect(screen.getByText('--custom-keep', { selector: 'code' })).toBeTruthy();
});

it('invalidates command preview immediately on form edits, discards out-of-order preview responses, and clears old preview on failure', async () => {
  let resolveFirst!: (res: { command: string }) => void;
  let previewCall = 0;
  handlers['POST /api/instances/preview'] = () => {
    previewCall++;
    if (previewCall === 1) {
      return new Promise<{ command: string }>(resolve => { resolveFirst = resolve; });
    }
    if (previewCall === 2) {
      return { command: '/opt/llama/llama-server --port 8111 --model /models/ok.gguf' };
    }
    return { status: 400, body: { code: 'invalid_argument', error: '端口范围非法' } };
  };

  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await openForm();

  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/models/ok.gguf' } });
  fireEvent.click(screen.getByRole('button', { name: '预览启动命令' }));
  await waitFor(() => expect(resolveFirst).toBeDefined());

  // Editing port invalidates in-flight preview #1 immediately.
  fireEvent.input(ownPort(), { target: { value: '8111' } });
  await act(async () => {
    resolveFirst({ command: '/opt/llama/llama-server --port 8000 --stale' });
    await Promise.resolve();
  });
  expect(screen.queryByText(/--stale/)).toBeNull();

  // Request preview #2 succeeds.
  fireEvent.click(screen.getByRole('button', { name: '预览启动命令' }));
  await screen.findByText(/--port 8111/);

  // Editing any field clears old preview #2 immediately.
  fireEvent.input(screen.getByLabelText('工作目录'), { target: { value: '/srv/work' } });
  expect(screen.queryByText(/--port 8111/)).toBeNull();

  // Failed preview #3 shows error and leaves no stale preview behind.
  fireEvent.click(screen.getByRole('button', { name: '预览启动命令' }));
  await screen.findByText('端口范围非法');
  expect(screen.queryByText(/--port 8111/)).toBeNull();
});

it('resumes polling via pollRestartNonce after stop failure and renders disconnected/unavailable states with backoff retry', async () => {
  let currentStatus: InstanceInfo['status'] = makeInstanceInfo(
    { Name: 'poll-test' } as InstanceConfig,
    'starting',
    { ActiveState: 'activating', SubState: 'start' },
  ).status;
  let detailCalls = 0;

  handlers['POST /api/instances'] = ({ body }) => {
    const req = body as { config: InstanceConfig };
    const info = makeInstanceInfo(req.config, 'starting');
    currentStatus = info.status;
    return info;
  };
  handlers['GET /api/instances/inst-new'] = () => {
    detailCalls++;
    return {
      instance: makeInstanceInfo({ Name: 'poll-test' } as InstanceConfig, currentStatus.State).instance,
      status: currentStatus,
      revisions: [],
    };
  };
  handlers['POST /api/instances/inst-new/stop'] = () => ({
    status: 500,
    body: { code: 'operation_failed', error: '停止请求超时' },
  });

  render(<LaunchPage initialFramework="vllm" initialVersionId="fw-vllm-new" />);
  await openForm();

  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'poll-test' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/models/Qwen3-32B' } });

  vi.useFakeTimers();
  await act(async () => {
    fireEvent.click(submitButton());
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(screen.getByText(/正在加载$/)).toBeTruthy();

  // Stop fails while instance is still starting -> reconciles state and reliably resumes polling!
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '停止加载' }));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(screen.getByText('停止请求超时')).toBeTruthy();
  const callsAfterFailedStop = detailCalls;

  // Transition to disconnected on next 2s poll -> must NOT render as stopped!
  currentStatus = {
    ...currentStatus,
    State: 'disconnected',
    Reason: 'systemd 连接断开，正在重连：EOF',
  };
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(detailCalls).toBe(callsAfterFailedStop + 1);
  expect(screen.getByText('systemd 连接断开，正在重连')).toBeTruthy();
  expect(screen.queryByText(/已停止加载/)).toBeNull();

  // Backoff retry continues while disconnected/unavailable and transitions to unavailable then running.
  currentStatus = {
    ...currentStatus,
    State: 'unavailable',
    Reason: '状态查询暂不可用',
  };
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(screen.getByText('暂时读不到生产实例的状态，正在重试')).toBeTruthy();
  expect(screen.queryByText(/已停止加载/)).toBeNull();

  // Next poll recovers to running after backoff interval.
  currentStatus = {
    ...currentStatus,
    State: 'running',
    Reason: '',
  };
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  expect(screen.getByText(/已经可以用了/)).toBeTruthy();
});

it('handles conservative isVersionLessThan for empty/unparseable/PEP 440 versions and resets LaunchPage on query prop changes with loadMetadata seq guard', async () => {
  expect(isVersionLessThan('', [1, 0, 0])).toBe(true);
  expect(isVersionLessThan('   ', [1, 0, 0])).toBe(true);
  expect(isVersionLessThan('unknown-dev-build', [1, 0, 0])).toBe(true);
  expect(isVersionLessThan('1.0', [1, 0, 0])).toBe(true);
  expect(isVersionLessThan('1.0.0rc1', [1, 0, 0])).toBe(true);
  expect(isVersionLessThan('0.29.0.dev1', [0, 29, 0])).toBe(true);
  expect(isVersionLessThan('1.0.0.post1', [1, 0, 0])).toBe(false);
  expect(isVersionLessThan('1.0.0', [1, 0, 0])).toBe(false);
  expect(needsKeyLogWarning('sglang', { version: '1.0.0rc1' })).toBe(true);
  expect(needsKeyLogWarning('vllm', { version: '0.29.0.dev1' })).toBe(true);
  expect(needsKeyLogWarning('vllm', { version: '' })).toBe(true);

  let resolveSlowMeta!: (res: { frameworks: FrameworkVersion[] }) => void;
  let metaCalls = 0;
  handlers['GET /api/frameworks'] = () => {
    metaCalls++;
    if (metaCalls === 1) {
      return new Promise<{ frameworks: FrameworkVersion[] }>(resolve => { resolveSlowMeta = resolve; });
    }
    return { frameworks: sampleFrameworks };
  };

  const { rerender } = render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await waitFor(() => expect(resolveSlowMeta).toBeDefined());

  // Switch query props before slow initial loadMetadata completes; stale response must be ignored.
  rerender(<LaunchPage initialFramework="vllm" initialVersionId="fw-vllm-new" />);
  await openForm();
  const versionSelect = pickedVersion();
  expect(versionSelect.value).toBe('fw-vllm-new');

  await act(async () => {
    resolveSlowMeta({ frameworks: sampleFrameworks });
    await Promise.resolve();
  });
  expect((screen.getByLabelText('框架版本') as HTMLSelectElement).value).toBe('fw-vllm-new');
});

it('sends working_dir and expected_per_gpu_free, and displays snapshot_stale warning instead of 0 B on 409 resource_changed', async () => {
  const recBodies: unknown[] = [];
  const estBodies: unknown[] = [];
  const createBodies: unknown[] = [];

  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = ({ body }) => {
    recBodies.push(body);
    return makeSampleRecommendation();
  };
  handlers['POST /api/recommendations/estimate'] = ({ body }) => {
    estBodies.push(body);
    return makeSampleEstimate();
  };
  handlers['POST /api/instances'] = ({ body }) => {
    createBodies.push(body);
    return {
      status: 409,
      body: {
        code: 'resource_changed',
        error: '实时显卡快照已过期',
        resource_change: {
          previous_free_vram_bytes: 28 * GiB,
          current_free_vram_bytes: 0,
          delta_bytes: -28 * GiB,
          snapshot_stale: true,
        },
      },
    };
  };

  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await openForm();

  vi.useFakeTimers();
  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'wd-test' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });
  fireEvent.input(screen.getByLabelText('工作目录'), { target: { value: '/srv/runtime-wd' } });

  await act(async () => { await vi.advanceTimersByTimeAsync(400); });
  expect(recBodies.at(-1)).toMatchObject({ working_dir: '/srv/runtime-wd' });

  const speedCard = screen.getByRole('region', { name: '推荐配置' })
    .querySelector('[data-tier-id="speed"]') as HTMLElement;
  adopt(speedCard);
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(estBodies.at(-1)).toMatchObject({ working_dir: '/srv/runtime-wd' });

  await act(async () => {
    fireEvent.click(submitButton());
    await vi.advanceTimersByTimeAsync(0);
  });

  expect(createBodies[0]).toMatchObject({
    expected_per_gpu_free: { 'GPU-0': 26 * GiB },
  });
  expect(screen.getByText('显卡读数已过期或暂时读不到，请重新计算后再确认。')).toBeTruthy();
  expect(screen.queryByText(/现在空闲 0 B/)).toBeNull();
});

it('clears stale recommendations/estimates/baseline immediately on input changes, recommend failure, and in-flight arg edits during 300ms debounce', async () => {
  let failRecommend = false;
  let resolveSlowEst!: (res: EstimateResponse) => void;
  let estCall = 0;

  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = () => {
    if (failRecommend) {
      return { status: 400, body: { code: 'invalid_argument', error: '模型权重不可读' } };
    }
    return makeSampleRecommendation();
  };
  handlers['POST /api/recommendations/estimate'] = () => {
    estCall++;
    if (estCall === 1) {
      return new Promise<EstimateResponse>(resolve => { resolveSlowEst = resolve; });
    }
    return makeSampleEstimate({
      usage: { ...makeSampleEstimate().usage, vram_total_bytes: 25 * GiB },
    });
  };

  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await openForm();

  vi.useFakeTimers();
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/first.gguf' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });
  expect(screen.getByText('qwen3moe')).toBeTruthy();

  const speedCard = screen.getByRole('region', { name: '推荐配置' })
    .querySelector('[data-tier-id="speed"]') as HTMLElement;
  adopt(speedCard);

  // Let estimate #1 fire and stay in flight.
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(resolveSlowEst).toBeDefined();

  // Edit --ctx-size -> estimateSeqRef MUST increment immediately (before 300ms debounce!), discarding slow estimate #1.
  fireEvent.input(screen.getByLabelText('--ctx-size 参数值'), { target: { value: '16384' } });
  await act(async () => {
    resolveSlowEst(makeSampleEstimate({
      usage: { ...makeSampleEstimate().usage, vram_total_bytes: 11 * GiB },
    }));
    await vi.advanceTimersByTimeAsync(100);
  });
  expect(estimateShown()).toBe(false);

  // After remaining 200ms, estimate #2 fires and renders 25.00 GiB.
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(estimateText()).toBe('25.00GiB');

  // Changing model path immediately clears old recommendation and estimate BEFORE debounce completes.
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/second.gguf' } });
  expect(screen.queryByText('qwen3moe')).toBeNull();
  expect(estimateShown()).toBe(false);

  // Recommend failure clears recommendation, selected tier, estimate, and baseline.
  failRecommend = true;
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });
  expect(screen.getByText('模型权重不可读')).toBeTruthy();
  expect(screen.queryByText('qwen3moe')).toBeNull();
  expect(document.querySelector('.tier-row')).toBeNull();
});

it('supports save-and-retry with base_revision_id and async=1 after OOM backfill on a failed created instance', async () => {
  const oomDiag: OOMDiagnosis = {
    kind: 'vram_oom',
    summary: '显存不足以容纳上下文',
    evidence: 'out of memory',
    oom_kill_delta: 0,
    invocation_id: 'inv-oom-retry',
    suggested_changes: [
      { flag: '--ctx-size', action: 'set', old_value: '32768', new_value: '16384', reason: '减小上下文长度' },
    ],
  };

  let createdInst: InstanceInfo | null = null;
  let savedPutBody: unknown;
  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = () => makeSampleRecommendation();
  handlers['POST /api/recommendations/estimate'] = () => makeSampleEstimate();
  handlers['POST /api/instances'] = ({ body }) => {
    const req = body as { config: InstanceConfig };
    createdInst = makeInstanceInfo(req.config, 'failed', {
      InvocationID: 'inv-oom-retry',
      Reason: 'CUDA OOM',
      OOMDiagnosis: oomDiag,
    });
    return createdInst;
  };
  handlers['PUT /api/instances/inst-new'] = ({ body }) => {
    savedPutBody = body;
    const req = body as { config: InstanceConfig };
    createdInst = {
      ...createdInst!,
      instance: {
        ...createdInst!.instance,
        Config: req.config,
        CurrentRevisionID: 'rev-2',
      },
    };
    return createdInst.instance;
  };
  handlers['POST /api/instances/inst-new/start'] = () => ({
    ...createdInst!.status,
    State: 'starting',
    ActiveState: 'activating',
    SubState: 'start',
    Reason: '',
    OOMDiagnosis: undefined,
  });
  handlers['GET /api/instances/inst-new'] = () => ({
    instance: createdInst!.instance,
    status: { ...createdInst!.status, State: 'running', ActiveState: 'active', SubState: 'running', Reason: '' },
    revisions: [],
  });

  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await openForm();

  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'oom-retry' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });
  fireEvent.change(screen.getByLabelText('参数名'), { target: { value: '--ctx-size' } });
  fireEvent.input(screen.getByLabelText('参数值'), { target: { value: '32768' } });
  fireEvent.click(screen.getByRole('button', { name: '添加参数' }));

  vi.useFakeTimers();
  await act(async () => {
    fireEvent.click(submitButton());
    await vi.advanceTimersByTimeAsync(0);
  });
  const oomSection = screen.getByRole('region', { name: '启动失败的原因' });
  expect(screen.getByRole('button', { name: '重新启动' })).toBeTruthy();

  // One-click OOM backfill replaces raw restart button with "保存修改并重试".
  fireEvent.click(within(oomSection).getByRole('button', { name: '应用建议参数' }));
  expect(screen.queryByRole('button', { name: '重新启动' })).toBeNull();
  const saveRetryBtn = screen.getByRole('button', { name: '保存修改并重试' });
  expect(screen.getByRole('link', { name: '打开详情' })).toBeTruthy();

  await act(async () => {
    fireEvent.click(saveRetryBtn);
    await vi.advanceTimersByTimeAsync(0);
  });

  expect(savedPutBody).toMatchObject({
    base_revision_id: 'rev-1',
    summary: '按启动失败的诊断调整参数',
    config: {
      Args: [{ flag: '--ctx-size', value: '16384' }],
    },
  });
  expect(requests.some(r => r.method === 'POST' && r.path === '/api/instances/inst-new/start' && r.search === '?async=1')).toBe(true);
  expect(screen.getByText(/正在加载$/)).toBeTruthy();

  // Polling resumes and observes transition to running.
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  expect(screen.getByText(/已经可以用了/)).toBeTruthy();
});

it('maps estimator source to Chinese, prioritizes low-confidence manual-check badge over not-fit, and auto-expires snapshot after 6000ms', async () => {
  expect(resolveFitBadge({ available: false, fit: false, isWsl2: true, snapshotStale: true, unknownArchitecture: true, confidence: 'low' })).toEqual({
    label: '不可用',
    cls: 'bad',
  });
  expect(resolveFitBadge({ available: true, fit: false, isWsl2: false, snapshotStale: false, unknownArchitecture: false, confidence: 'low' })).toEqual({
    label: '要再核对',
    cls: 'warn',
  });
  expect(resolveFitBadge({ available: true, fit: false, isWsl2: true, snapshotStale: false, unknownArchitecture: false, confidence: 'high' })).toEqual({
    label: '要再核对',
    cls: 'warn',
  });
  expect(resolveFitBadge({ available: true, fit: false, isWsl2: false, snapshotStale: false, unknownArchitecture: false, confidence: 'high' })).toEqual({
    label: '放不下',
    cls: 'bad',
  });
  expect(resolveFitBadge({ available: true, fit: true, isWsl2: false, snapshotStale: false, unknownArchitecture: false, confidence: 'high' })).toEqual({
    label: '放得下',
    cls: 'good',
  });

  vi.useFakeTimers();
  const baseNow = 1_800_000_000_000;
  vi.setSystemTime(baseNow);

  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = () => {
    const sample = makeSampleRecommendation({ snapshot_ts: baseNow });
    return {
      ...sample,
      tiers: [
        { ...sample.tiers[0], source: 'estimator' },
        { ...sample.tiers[1], fit: false, confidence: 'low', source: 'estimator' },
      ],
    };
  };

  const { unmount } = render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  openFolds();

  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });

  const recSection = screen.getByRole('region', { name: '推荐配置' });
  // Never displays raw English "estimator".
  expect(recSection.textContent).not.toContain('estimator');
  expect(recSection.textContent).toContain('张量估算');

  const speedCard = recSection.querySelector('[data-tier-id="speed"]') as HTMLElement;
  const longCtxCard = recSection.querySelector('[data-tier-id="long_context"]') as HTMLElement;
  expect(within(speedCard).getByText('放得下')).toBeTruthy();
  // Low confidence with fit=false renders "需人工核对" (warning) instead of misleading "显存或内存不足".
  expect(within(longCtxCard).getByText('要再核对')).toBeTruthy();
  expect(within(longCtxCard).queryByText('放不下')).toBeNull();

  // At 5599ms from snapshot_ts (400 + 5599 = 5999ms), speed card is still fresh.
  await act(async () => { await vi.advanceTimersByTimeAsync(5599); });
  expect(within(speedCard).getByText('放得下')).toBeTruthy();

  // At 6000ms from snapshot_ts, timer flips card to stale "需人工核对" with refresh prompt.
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(within(speedCard).getByText('要再核对')).toBeTruthy();
  expect(within(speedCard).queryByText('放得下')).toBeNull();
  expect(recSection.textContent).toContain('空闲显存的读数已经过期');
  expect(within(recSection).getByRole('button', { name: '重新计算' })).toBeTruthy();

  unmount();
});

it('RR-F7: freezes save-and-retry on 409 revision_conflict without silently updating draft base revision until user explicitly reloads latest config', async () => {
  let serverInstance: InstanceInfo | null = null;
  const putPayloads: { base_revision_id?: string; config: InstanceConfig }[] = [];

  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = () => makeSampleRecommendation();
  handlers['POST /api/recommendations/estimate'] = () => makeSampleEstimate();
  handlers['POST /api/instances'] = ({ body }) => {
    const req = body as { config: InstanceConfig };
    serverInstance = makeInstanceInfo(req.config, 'failed', { Reason: 'VRAM OOM' });
    return serverInstance;
  };
  handlers['PUT /api/instances/inst-new'] = ({ body }) => {
    const req = body as { base_revision_id?: string; config: InstanceConfig };
    putPayloads.push(req);
    if (req.base_revision_id !== serverInstance!.instance.CurrentRevisionID) {
      return {
        status: 409,
        body: { code: 'revision_conflict', error: '实例配置已被其他页面更新' },
      };
    }
    serverInstance = {
      ...serverInstance!,
      instance: {
        ...serverInstance!.instance,
        Config: req.config,
        CurrentRevisionID: 'rev-3',
      },
    };
    return serverInstance.instance;
  };
  handlers['GET /api/instances/inst-new'] = () => ({
    instance: serverInstance!.instance,
    status: serverInstance!.status,
    revisions: [],
  });
  handlers['POST /api/instances/inst-new/start'] = () => ({
    ...serverInstance!.status,
    State: 'running',
    Reason: '',
  });

  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await openForm();

  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'rev-guard' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });
  fireEvent.change(screen.getByLabelText('参数名'), { target: { value: '--ctx-size' } });
  fireEvent.input(screen.getByLabelText('参数值'), { target: { value: '32768' } });
  fireEvent.click(screen.getByRole('button', { name: '添加参数' }));

  fireEvent.click(submitButton());
  await screen.findByText(/已经创建，配置保留在本机/);

  // Another page updates the instance to rev-2 with --ctx-size=12288.
  serverInstance = {
    ...serverInstance!,
    instance: {
      ...serverInstance!.instance,
      CurrentRevisionID: 'rev-2',
      Config: {
        ...serverInstance!.instance.Config,
        Args: [{ flag: '--ctx-size', value: '12288' }],
      },
    },
  };

  // User edits draft locally to 16384 and clicks save-and-retry -> hits 409 revision_conflict with base_revision_id: rev-1.
  fireEvent.input(screen.getByLabelText('--ctx-size 参数值'), { target: { value: '16384' } });
  const saveRetryBtn = screen.getByRole('button', { name: '保存修改并重试' }) as HTMLButtonElement;
  fireEvent.click(saveRetryBtn);

  const alert = await screen.findByText('配置已在其他地方更新');
  expect(alert).toBeTruthy();
  expect(putPayloads).toHaveLength(1);
  expect(putPayloads[0].base_revision_id).toBe('rev-1');

  // Button stays frozen and local draft is NOT silently overwritten or rebased onto rev-2.
  expect(saveRetryBtn.disabled).toBe(true);
  expect((screen.getByLabelText('--ctx-size 参数值') as HTMLInputElement).value).toBe('16384');
  fireEvent.click(saveRetryBtn);
  expect(putPayloads).toHaveLength(1);

  // User explicitly clicks "重新载入最新配置" -> loads rev-2 config (12288) and rebases draftBaseRevisionId to rev-2.
  fireEvent.click(screen.getByRole('button', { name: '载入最新配置' }));
  await waitFor(() => expect((screen.getByLabelText('--ctx-size 参数值') as HTMLInputElement).value).toBe('12288'));
  expect(screen.queryByText('配置已在其他地方更新')).toBeNull();

  // Edit after reload -> save-and-retry is unfrozen and submits base_revision_id: rev-2.
  fireEvent.input(screen.getByLabelText('--ctx-size 参数值'), { target: { value: '8192' } });
  const unfrozenSaveBtn = screen.getByRole('button', { name: '保存修改并重试' }) as HTMLButtonElement;
  expect(unfrozenSaveBtn.disabled).toBe(false);
  fireEvent.click(unfrozenSaveBtn);
  await screen.findByText(/已经可以用了/);

  expect(putPayloads).toHaveLength(2);
  expect(putPayloads[1].base_revision_id).toBe('rev-2');
  expect(putPayloads[1].config.Args).toEqual([{ flag: '--ctx-size', value: '8192' }]);
});

it('RR-F8 & RR-F9: sends ordered expected_selected_gpu_ids and handles un-baselined/reordered 409 resource_changed estimate confirmation flow', async () => {
  const createBodies: unknown[] = [];
  let failOnce = true;

  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = () => {
    const base = makeSampleRecommendation();
    return {
      ...base,
      tiers: [
        {
          ...base.tiers[0],
          selected_gpu_ids: ['GPU-1', 'GPU-0'],
          per_gpu: [
            {
              stable_id: 'GPU-1',
              index: 1,
              name: 'RTX 5090 #1',
              total_vram_bytes: 32 * GiB,
              free_vram_bytes: 28 * GiB,
              needed_vram_bytes: 12 * GiB,
              deficit_bytes: 0,
            },
            {
              stable_id: 'GPU-0',
              index: 0,
              name: 'RTX 5090 #0',
              total_vram_bytes: 32 * GiB,
              free_vram_bytes: 24 * GiB,
              needed_vram_bytes: 10 * GiB,
              deficit_bytes: 0,
            },
          ],
        },
      ],
    };
  };
  handlers['POST /api/recommendations/estimate'] = () => makeSampleEstimate({
    per_gpu: [
      {
        stable_id: 'GPU-2',
        index: 2,
        name: 'RTX 5090 #2',
        total_vram_bytes: 32 * GiB,
        free_vram_bytes: 25 * GiB,
        needed_vram_bytes: 14 * GiB,
        deficit_bytes: 0,
      },
      {
        stable_id: 'GPU-1',
        index: 1,
        name: 'RTX 5090 #1',
        total_vram_bytes: 32 * GiB,
        free_vram_bytes: 20 * GiB,
        needed_vram_bytes: 0,
        deficit_bytes: 0,
      },
      {
        stable_id: 'GPU-0',
        index: 0,
        name: 'RTX 5090 #0',
        total_vram_bytes: 32 * GiB,
        free_vram_bytes: 22 * GiB,
        needed_vram_bytes: 8 * GiB,
        deficit_bytes: 0,
      },
    ],
  });
  handlers['POST /api/instances'] = ({ body }) => {
    createBodies.push(body);
    const req = body as { config: InstanceConfig; ignore_resource_warning?: boolean };
    if (failOnce && !req.ignore_resource_warning) {
      failOnce = false;
      return {
        status: 409,
        body: {
          code: 'resource_changed',
          error: '首次提交未携带资源基准，已按实时显存重算，请确认后继续',
          resource_change: {
            previous_free_vram_bytes: 0,
            current_free_vram_bytes: 22 * GiB,
            delta_bytes: 0,
            estimate: makeSampleEstimate({
              fit: false,
              per_gpu: [
                {
                  stable_id: 'GPU-1',
                  index: 1,
                  name: 'RTX 5090 #1',
                  total_vram_bytes: 32 * GiB,
                  free_vram_bytes: 22 * GiB,
                  needed_vram_bytes: 26 * GiB,
                  deficit_bytes: 4 * GiB,
                },
              ],
            }),
          },
        },
      };
    }
    return makeInstanceInfo(req.config, 'running');
  };

  // Part 1: Un-baselined first submit receives 409 resource_changed with fresh estimate and confirms cleanly.
  const first = render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await openForm();

  vi.useFakeTimers();
  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'no-base-check' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });
  // Submit immediately before 400ms recommend debounce runs -> no expected_* baseline attached.
  await act(async () => {
    fireEvent.click(submitButton());
    await vi.advanceTimersByTimeAsync(0);
  });

  expect(createBodies[0]).not.toHaveProperty('expected_snapshot_ts');
  expect(screen.getByText('首次提交未携带资源基准，已按实时显存重算，请确认后继续')).toBeTruthy();
  expect(screen.getByText('现在空闲 22.00 GiB。')).toBeTruthy();
  expect(screen.queryByText(/估算时空闲 0 B/)).toBeNull();
  expect(estimateShown()).toBe(true);

  // Confirming ignore_resource_warning sends updated baseline's expected_selected_gpu_ids + ignore_resource_warning: true.
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '按现在的显存继续开启' }));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(createBodies[1]).toMatchObject({
    expected_selected_gpu_ids: ['GPU-1'],
    ignore_resource_warning: true,
  });
  expect(screen.getByText(/已经可以用了/)).toBeTruthy();
  first.unmount();

  // Part 2: Adopted multi-GPU tier preserves tier.selected_gpu_ids order, then estimate preserves needed_vram_bytes > 0 order.
  createBodies.length = 0;
  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  openFolds();

  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'multi-gpu-order' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });

  const speedCard = screen.getByRole('region', { name: '推荐配置' })
    .querySelector('[data-tier-id="speed"]') as HTMLElement;
  adopt(speedCard);

  // Before 300ms estimate completes, adopted tier baseline already preserves ['GPU-1', 'GPU-0'].
  // After tweaking arg and waiting 300ms for estimate, baseline preserves needed>0 order ['GPU-2', 'GPU-0'] (excluding GPU-1 with needed=0).
  fireEvent.input(screen.getByLabelText('--ctx-size 参数值'), { target: { value: '16384' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });

  await act(async () => {
    fireEvent.click(submitButton());
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(createBodies[0]).toMatchObject({
    expected_selected_gpu_ids: ['GPU-2', 'GPU-0'],
  });
});

it('RR-F20: builds deduplicated directory-only KTransformers companion candidates excluding mmproj and never populates .gguf file paths', async () => {
  handlers['GET /api/models/scan'] = () => ({
    dirs: ['/srv/models'],
    truncated: false,
    models: [
      { path: '/srv/models/kt-dir/part-1.gguf', dir: '/srv/models', name: 'part-1.gguf', format: 'gguf', role: 'model', size_bytes: 10 * GiB, shard_count: 2 },
      { path: '/srv/models/kt-dir/part-2.gguf', dir: '/srv/models', name: 'part-2.gguf', format: 'gguf', role: 'companion', size_bytes: 10 * GiB, shard_count: 2 },
      { path: '/srv/models/vision-only/mmproj-f16.gguf', dir: '/srv/models', name: 'mmproj-f16.gguf', format: 'gguf', role: 'mmproj', size_bytes: 512 * MiB, shard_count: 1 },
      { path: '/srv/models/DeepSeek-HF', dir: '/srv/models', name: 'DeepSeek-HF', format: 'hf', role: 'model', size_bytes: 60 * GiB, shard_count: 16 },
    ],
  });

  render(<LaunchPage initialFramework="ktransformers" initialVersionId="fw-kt" />);
  await openForm();
  const ktSelect = screen.getByLabelText('从扫描结果选择') as HTMLSelectElement;
  const optionValues = [...ktSelect.options].map(o => o.value).filter(Boolean);
  expect(optionValues).toEqual(['/srv/models/kt-dir', '/srv/models/DeepSeek-HF']);
  expect(optionValues.some(v => v.includes('vision-only') || v.endsWith('.gguf'))).toBe(false);

  fireEvent.change(ktSelect, { target: { value: '/srv/models/kt-dir' } });
  expect((screen.getByLabelText(/专家权重目录/) as HTMLInputElement).value).toBe('/srv/models/kt-dir');

  fireEvent.change(ktSelect, { target: { value: '/srv/models/DeepSeek-HF' } });
  expect((screen.getByLabelText(/专家权重目录/) as HTMLInputElement).value).toBe('/srv/models/DeepSeek-HF');
});

it('RR-F26: immediately clears mismatched estimate/baseline/resourceWarning on arg or env edit, clears on estimate failure, and binds ignore-warning to draftKey', async () => {
  let failEstimate = false;
  const createBodies: unknown[] = [];

  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = () => makeSampleRecommendation();
  handlers['POST /api/recommendations/estimate'] = () => {
    if (failEstimate) {
      return { status: 400, body: { code: 'invalid_argument', error: '估算参数非法' } };
    }
    return makeSampleEstimate({ fit: true });
  };
  handlers['POST /api/instances'] = ({ body }) => {
    createBodies.push(body);
    return {
      status: 409,
      body: {
        code: 'resource_changed',
        error: '显存不足以容纳当前草稿',
        resource_change: {
          previous_free_vram_bytes: 26 * GiB,
          current_free_vram_bytes: 16 * GiB,
          delta_bytes: -10 * GiB,
          estimate: makeSampleEstimate({ fit: false }),
        },
      },
    };
  };

  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await openForm();

  vi.useFakeTimers();
  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'draft-key-test' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });

  const recSection = screen.getByRole('region', { name: '推荐配置' });
  const speedCard = recSection.querySelector('[data-tier-id="speed"]') as HTMLElement;
  adopt(speedCard);
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });

  expect(within(rail()).getByText('放得下')).toBeTruthy();

  // Trigger 409 resource_changed on current draft -> warning & ignore-warning button appear.
  await act(async () => {
    fireEvent.click(submitButton());
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(screen.getByRole('button', { name: '按现在的显存继续开启' })).toBeTruthy();
  expect(createBodies[0]).toMatchObject({ expected_free_vram_bytes: 26 * GiB });

  // Edit --ctx-size -> IMMEDIATELY clears old estimate, old baseline, and bound 409 resourceWarning BEFORE 300ms debounce fires!
  fireEvent.input(screen.getByLabelText('--ctx-size 参数值'), { target: { value: '65536' } });
  expect(estimateShown()).toBe(false);
  expect(screen.queryByRole('button', { name: '按现在的显存继续开启' })).toBeNull();

  // If estimate fails, old estimate & baseline stay cleared (never falls back to stale "可放下").
  failEstimate = true;
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(screen.getByText('估算参数非法')).toBeTruthy();
  expect(within(rail()).queryByText('放得下')).toBeNull();

  // Submitting now does NOT send stale expected_free_vram_bytes from the prior draft.
  await act(async () => {
    fireEvent.click(submitButton());
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(createBodies.at(-1)).not.toHaveProperty('expected_free_vram_bytes');

  // Editing an env var also immediately clears the bound 409 resourceWarning and estimate.
  expect(screen.getByRole('button', { name: '按现在的显存继续开启' })).toBeTruthy();
  fireEvent.input(screen.getByLabelText('变量值 1'), { target: { value: '0,1' } });
  expect(screen.queryByRole('button', { name: '按现在的显存继续开启' })).toBeNull();
  expect(estimateShown()).toBe(false);
});

it('RR-F27: refreshes active draft estimate on stale recalculate and prevents runRecommend from overwriting custom draft snapshotBaseline', async () => {
  vi.useFakeTimers();
  const baseNow = 1_800_000_000_000;
  vi.setSystemTime(baseNow);

  let recCalls = 0;
  let estCalls = 0;
  let resolveSlowRec: ((res: RecommendationResponse) => void) | undefined;
  let slowRecSettled = false;
  const createBodies: unknown[] = [];

  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = () => {
    recCalls++;
    if (recCalls === 1) {
      return makeSampleRecommendation({ snapshot_ts: baseNow });
    }
    // Second recommend resolves slowly AFTER estimate with different GPU-0 & 28 GiB -> must NOT overwrite draft baseline!
    return new Promise<RecommendationResponse>(resolve => {
      resolveSlowRec = res => {
        slowRecSettled = true;
        resolve(res);
      };
    });
  };
  handlers['POST /api/recommendations/estimate'] = () => {
    estCalls++;
    const ts = estCalls === 1 ? baseNow : baseNow + 6500;
    const free = estCalls === 1 ? 18 * GiB : 19 * GiB;
    return makeSampleEstimate({
      snapshot_ts: ts,
      per_gpu: [
        {
          stable_id: 'GPU-1',
          index: 1,
          name: 'RTX 5090 #1',
          total_vram_bytes: 32 * GiB,
          free_vram_bytes: free,
          needed_vram_bytes: 14 * GiB,
          deficit_bytes: 0,
        },
      ],
    });
  };
  handlers['POST /api/instances'] = ({ body }) => {
    createBodies.push(body);
    return makeInstanceInfo((body as { config: InstanceConfig }).config, 'running');
  };

  try {
    render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    openFolds();

    fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'draft-refresh' } });
    fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(recCalls).toBe(1);

    const recSection = screen.getByRole('region', { name: '推荐配置' });
    const speedCard = recSection.querySelector('[data-tier-id="speed"]') as HTMLElement;
    adopt(speedCard);
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(estCalls).toBe(1);

    // Advance past 6s stale threshold -> stale warning and "重新计算" appear.
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    const refreshBtn = within(recSection).getByRole('button', { name: '重新计算' });

    // Clicking "重新计算" immediately recalculates the custom draft estimate first (estCalls: 1 -> 2), then recommend!
    await act(async () => {
      fireEvent.click(refreshBtn);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(estCalls).toBe(2);
    expect(recCalls).toBe(2);
    expect(resolveSlowRec).not.toBeNull();

    // Even after slower runRecommend settles with GPU-0 / 28 GiB, draft baseline stays GPU-1 / 19 GiB!
    await act(async () => {
      resolveSlowRec?.(makeSampleRecommendation({ snapshot_ts: baseNow + 6500 }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(recSection.textContent).not.toContain('空闲显存的读数已经过期');

    await act(async () => {
      fireEvent.click(submitButton());
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(createBodies[0]).toMatchObject({
      expected_snapshot_ts: baseNow + 6500,
      expected_free_vram_bytes: 19 * GiB,
      expected_per_gpu_free: { 'GPU-1': 19 * GiB },
      expected_selected_gpu_ids: ['GPU-1'],
    });
  } finally {
    if (!slowRecSettled) resolveSlowRec?.(makeSampleRecommendation({ snapshot_ts: baseNow + 6500 }));
  }
});

it('RR-F28: sends explicit empty array Env: [] (not null) when clearing last env var on save-and-retry and syncs with backend response', async () => {
  let createdInst: InstanceInfo | null = null;
  let putBody: { config: InstanceConfig } | null = null;

  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = () => makeSampleRecommendation();
  handlers['POST /api/recommendations/estimate'] = () => makeSampleEstimate();
  handlers['POST /api/instances'] = ({ body }) => {
    const req = body as { config: InstanceConfig };
    createdInst = makeInstanceInfo(req.config, 'failed', { Reason: 'bad CUDA_VISIBLE_DEVICES' });
    return createdInst;
  };
  handlers['PUT /api/instances/inst-new'] = ({ body }) => {
    putBody = body as { config: InstanceConfig };
    createdInst = {
      ...createdInst!,
      instance: {
        ...createdInst!.instance,
        CurrentRevisionID: 'rev-2',
        Config: { ...putBody.config, Env: putBody.config.Env ?? [] },
      },
    };
    return createdInst.instance;
  };
  handlers['POST /api/instances/inst-new/start'] = () => ({
    ...createdInst!.status,
    State: 'running',
    Reason: '',
  });

  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await openForm();

  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'env-clear-retry' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });
  fireEvent.click(screen.getByRole('button', { name: '添加环境变量' }));
  fireEvent.input(screen.getByLabelText('变量名 1'), { target: { value: 'CUDA_VISIBLE_DEVICES' } });
  fireEvent.input(screen.getByLabelText('变量值 1'), { target: { value: '0' } });

  fireEvent.click(submitButton());
  await screen.findByText(/已经创建，配置保留在本机/);

  // Remove the last environment variable row and click "保存修改并重试".
  const envSection = envGroup();
  fireEvent.click(within(envSection).getByRole('button', { name: '删除第 1 个环境变量' }));

  fireEvent.click(screen.getByRole('button', { name: '保存修改并重试' }));
  await screen.findByText(/已经可以用了/);

  expect(putBody).not.toBeNull();
  expect(Array.isArray(putBody!.config.Env)).toBe(true);
  expect(putBody!.config.Env).toEqual([]);
  expect(within(envSection).queryByLabelText('变量名 1')).toBeNull();
});

it('RR-Seat2-F11: discards out-of-order model scans and keeps active recommendations when companion dropdown re-selects existing path', async () => {
  let scanCall = 0;
  let resolveSlowInitialScan!: (res: ModelScanResponse) => void;
  let recCalls = 0;

  handlers['GET /api/models/scan'] = () => {
    scanCall++;
    if (scanCall === 1) {
      return new Promise<ModelScanResponse>(resolve => { resolveSlowInitialScan = resolve; });
    }
    return {
      dirs: ['/srv/models'],
      truncated: false,
      models: [
        { path: '/srv/models/fresh.gguf', dir: '/srv/models', name: 'fresh.gguf', format: 'gguf', role: 'model', size_bytes: 16 * GiB, shard_count: 1 },
        { path: '/srv/models/mmproj-a.gguf', dir: '/srv/models', name: 'mmproj-a.gguf', format: 'gguf', role: 'mmproj', size_bytes: 512 * MiB, shard_count: 1 },
        { path: '/srv/models/fresh-hf', dir: '/srv/models', name: 'fresh-hf', format: 'hf', role: 'model', size_bytes: 60 * GiB, shard_count: 4 },
        { path: '/srv/models/kt-dir/exp.gguf', dir: '/srv/models', name: 'exp.gguf', format: 'gguf', role: 'companion', size_bytes: 12 * GiB, shard_count: 1 },
      ],
    };
  };
  handlers['POST /api/recommendations'] = () => {
    recCalls++;
    return makeSampleRecommendation();
  };

  const { rerender } = render(<LaunchPage initialFramework="vllm" initialVersionId="fw-vllm-new" />);
  await waitFor(() => expect(resolveSlowInitialScan).toBeDefined());

  // Trigger a second scan while scan #1 is still in flight; scan #2 resolves first with fresh.gguf.
  rerender(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await openForm();
  expect(screen.getByLabelText('从扫描结果添加')).toBeTruthy();
  expect(screen.getByLabelText('选择模型权重').textContent).toContain('fresh.gguf');

  // Late response from stale scan #1 must be discarded by scanSeqRef and never overwrite fresh.gguf.
  await act(async () => {
    resolveSlowInitialScan({
      dirs: ['/srv/models'],
      truncated: false,
      models: [
        { path: '/srv/models/stale-old.gguf', dir: '/srv/models', name: 'stale-old.gguf', format: 'gguf', role: 'model', size_bytes: 10 * GiB, shard_count: 1 },
      ],
    });
    await Promise.resolve();
  });
  const modelSelectText = screen.getByLabelText('选择模型权重').textContent ?? '';
  expect(modelSelectText).toContain('fresh.gguf');
  expect(modelSelectText).not.toContain('stale-old.gguf');

  fireEvent.change(screen.getByLabelText('选择模型权重'), { target: { value: '/srv/models/fresh.gguf' } });
  const mmprojSelect = screen.getByLabelText('从扫描结果添加') as HTMLSelectElement;
  fireEvent.change(mmprojSelect, { target: { value: '/srv/models/mmproj-a.gguf' } });
  fireEvent.click(screen.getByRole('button', { name: '重新计算' }));
  await screen.findByText('qwen3moe');
  expect(recCalls).toBe(1);

  // Re-selecting the already-present mmproj path MUST NOT clear active recommendation or trigger re-recommend.
  fireEvent.change(mmprojSelect, { target: { value: '/srv/models/mmproj-a.gguf' } });
  expect(screen.getByText('qwen3moe')).toBeTruthy();
  expect(recCalls).toBe(1);

  // Switch to KTransformers, pick /srv/models/kt-dir, compute recommendation, then re-select /srv/models/kt-dir -> recommendation stays intact!
  fireEvent.click(screen.getByRole('button', { name: /KTransformers/ }));
  confirmDrop();
  openFolds();
  // KTransformers 装不了 GGUF 权重，原来选的会清掉，要重新选一份。
  const modelSelect = screen.getByLabelText('选择模型权重') as HTMLSelectElement;
  expect(modelSelect.value).toBe('');
  fireEvent.change(modelSelect, { target: { value: '/srv/models/fresh-hf' } });
  const ktSelect = screen.getByLabelText('从扫描结果选择') as HTMLSelectElement;
  fireEvent.change(ktSelect, { target: { value: '/srv/models/kt-dir' } });
  fireEvent.click(screen.getByRole('button', { name: '重新计算' }));
  await screen.findByText('qwen3moe');
  expect(recCalls).toBe(2);

  fireEvent.change(ktSelect, { target: { value: '/srv/models/kt-dir' } });
  expect(screen.getByText('qwen3moe')).toBeTruthy();
  expect(recCalls).toBe(2);
});

it('R3-M10: omits tier selected_gpu_ids from recommendation baseline before adoption and preserves 409 recomputed baseline without re-running recommend', async () => {
  vi.useFakeTimers();
  let recCalls = 0;
  let createCalls = 0;
  const createBodies: Record<string, unknown>[] = [];

  const multiGpuRec = (): RecommendationResponse => {
    const base = makeSampleRecommendation({ snapshot_ts: 1800000100000 });
    return {
      ...base,
      tiers: [
        {
          ...base.tiers[0],
          selected_gpu_ids: ['GPU-0'],
          per_gpu: [
            {
              stable_id: 'GPU-0',
              index: 0,
              name: 'RTX 5090 #0',
              total_vram_bytes: 32 * GiB,
              free_vram_bytes: 28 * GiB,
              needed_vram_bytes: 18 * GiB,
              deficit_bytes: 0,
            },
            {
              stable_id: 'GPU-1',
              index: 1,
              name: 'RTX 5090 #1',
              total_vram_bytes: 32 * GiB,
              free_vram_bytes: 24 * GiB,
              needed_vram_bytes: 0,
              deficit_bytes: 0,
            },
          ],
        },
        base.tiers[1],
      ],
    };
  };

  const recomputedEstimate = makeSampleEstimate({
    snapshot_ts: 1800000200000,
    fit: true,
    selected_gpu_ids: ['GPU-0', 'GPU-1'],
    per_gpu: [
      {
        stable_id: 'GPU-0',
        index: 0,
        name: 'RTX 5090 #0',
        total_vram_bytes: 32 * GiB,
        free_vram_bytes: 20 * GiB,
        needed_vram_bytes: 12 * GiB,
        deficit_bytes: 0,
      },
      {
        stable_id: 'GPU-1',
        index: 1,
        name: 'RTX 5090 #1',
        total_vram_bytes: 32 * GiB,
        free_vram_bytes: 22 * GiB,
        needed_vram_bytes: 10 * GiB,
        deficit_bytes: 0,
      },
    ],
  });

  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = () => {
    recCalls++;
    return multiGpuRec();
  };
  handlers['POST /api/instances'] = ({ body }) => {
    createCalls++;
    const req = body as Record<string, unknown> & { config: InstanceConfig };
    createBodies.push(req);
    if (createCalls === 1) {
      return {
        status: 409,
        body: {
          code: 'resource_changed',
          error: '提交前本机空闲显存减少超过 5%',
          resource_change: {
            previous_free_vram_bytes: 52 * GiB,
            current_free_vram_bytes: 42 * GiB,
            delta_bytes: -10 * GiB,
            estimate: recomputedEstimate,
          },
        },
      };
    }
    return makeInstanceInfo(req.config, 'running');
  };

  // Part 1: Wait for recommendation, submit without adopting any tier -> no expected_selected_gpu_ids;
  // after 409 recomputed, submitting false -> true -> false does NOT rerun recommend or clobber recomputed baseline.
  const first = render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  openFolds();

  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'multi-gpu-direct' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });
  expect(recCalls).toBe(1);

  await act(async () => {
    fireEvent.click(submitButton());
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(createCalls).toBe(1);
  expect(createBodies[0]).toMatchObject({
    expected_snapshot_ts: 1800000100000,
    expected_free_vram_bytes: 52 * GiB,
    expected_per_gpu_free: { 'GPU-0': 28 * GiB, 'GPU-1': 24 * GiB },
  });
  expect(createBodies[0]).not.toHaveProperty('expected_selected_gpu_ids');

  // Advance past 400ms recommend debounce after 409 -> must NOT re-run recommend or overwrite recomputed baseline.
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(recCalls).toBe(1);

  // 409 之后要明确选一种：按现在的显存继续时，带的是重算后的 snapshot and selected_gpu_ids ['GPU-0', 'GPU-1'] and succeeds cleanly.
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '按现在的显存继续开启' }));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(createCalls).toBe(2);
  expect(createBodies[1]).toMatchObject({
    expected_snapshot_ts: 1800000200000,
    expected_free_vram_bytes: 42 * GiB,
    expected_per_gpu_free: { 'GPU-0': 20 * GiB, 'GPU-1': 22 * GiB },
    expected_selected_gpu_ids: ['GPU-0', 'GPU-1'],
  });
  expect(screen.getByText(/已经可以用了/)).toBeTruthy();
  first.unmount();

  // Part 2: Even if 409 arrives before initial 400ms recommend, a subsequent recommend settling must NOT overwrite recomputed baseline.
  recCalls = 0;
  createCalls = 0;
  createBodies.length = 0;
  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  openFolds();

  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'early-409-keep' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });
  await act(async () => {
    fireEvent.click(submitButton());
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(createCalls).toBe(1);

  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  expect(recCalls).toBe(1);

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '按现在的显存继续开启' }));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(createBodies[1]).toMatchObject({
    expected_snapshot_ts: 1800000200000,
    expected_selected_gpu_ids: ['GPU-0', 'GPU-1'],
  });
});

it('R3-M9: keeps draftEstimateActive when changing model, companion, or working dir with custom args/env and resets on framework switch', async () => {
  vi.useFakeTimers();
  const estBodies: Record<string, unknown>[] = [];
  const createBodies: Record<string, unknown>[] = [];
  let recCalls = 0;

  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = () => {
    recCalls++;
    return makeSampleRecommendation({ snapshot_ts: 1800000100000 + recCalls * 1000 });
  };
  handlers['POST /api/recommendations/estimate'] = ({ body }) => {
    const req = body as Record<string, unknown>;
    estBodies.push(req);
    return makeSampleEstimate({
      snapshot_ts: 1800000500000 + estBodies.length * 1000,
      selected_gpu_ids: ['GPU-1'],
      per_gpu: [
        {
          stable_id: 'GPU-1',
          index: 1,
          name: 'RTX 5090 #1',
          total_vram_bytes: 32 * GiB,
          free_vram_bytes: 21 * GiB,
          needed_vram_bytes: 15 * GiB,
          deficit_bytes: 0,
        },
      ],
    });
  };
  handlers['POST /api/instances'] = ({ body }) => {
    const req = body as Record<string, unknown> & { config: InstanceConfig };
    createBodies.push(req);
    return makeInstanceInfo(req.config, 'running');
  };

  const first = render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  openFolds();

  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'custom-draft-switch' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/model-a.gguf' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });
  expect(recCalls).toBe(1);

  // Adopt speed tier and tweak env to GPU 1.
  const speedCard = screen.getByRole('region', { name: '推荐配置' })
    .querySelector('[data-tier-id="speed"]') as HTMLElement;
  adopt(speedCard);
  fireEvent.input(screen.getByLabelText('变量值 1'), { target: { value: '1' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(estBodies).toHaveLength(1);

  // Change model weight path -> old estimate clears, draftEstimateActive stays true, 300ms estimate runs for model-b with retained args/env.
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/model-b.gguf' } });
  expect(estimateShown()).toBe(false);
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(estBodies).toHaveLength(2);
  expect(estBodies[1]).toMatchObject({
    model_path: '/srv/models/model-b.gguf',
    args: [{ flag: '--ctx-size', value: '8192' }],
    env: [{ Key: 'CUDA_VISIBLE_DEVICES', Value: '1' }],
  });

  // 400ms recommend finishes after estimate -> must NOT overwrite GPU-1 draft baseline.
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(recCalls).toBe(2);

  // Change companion path and working dir -> both trigger debounced draft estimates with retained args/env.
  fireEvent.input(screen.getByLabelText(/多模态投影文件/), { target: { value: '/srv/models/mmproj.gguf' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(estBodies).toHaveLength(3);
  expect(estBodies[2]).toMatchObject({
    model_path: '/srv/models/model-b.gguf',
    companion_paths: ['/srv/models/mmproj.gguf'],
    args: [{ flag: '--ctx-size', value: '8192' }],
    env: [{ Key: 'CUDA_VISIBLE_DEVICES', Value: '1' }],
  });

  fireEvent.input(screen.getByLabelText('工作目录'), { target: { value: '/srv/work-b' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });
  expect(estBodies).toHaveLength(4);
  expect(estBodies[3]).toMatchObject({
    model_path: '/srv/models/model-b.gguf',
    companion_paths: ['/srv/models/mmproj.gguf'],
    working_dir: '/srv/work-b',
    args: [{ flag: '--ctx-size', value: '8192' }],
    env: [{ Key: 'CUDA_VISIBLE_DEVICES', Value: '1' }],
  });

  // 「重新计算」把当前草稿也重算一遍，不只重算三档推荐。
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '重新计算' }));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(estBodies).toHaveLength(5);

  // Submitting uses the latest draft estimate baseline (GPU-1), never the three-tier recommendation baseline (GPU-0).
  await act(async () => {
    fireEvent.click(submitButton());
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(createBodies[0]).toMatchObject({
    expected_snapshot_ts: 1800000505000,
    expected_free_vram_bytes: 21 * GiB,
    expected_per_gpu_free: { 'GPU-1': 21 * GiB },
    expected_selected_gpu_ids: ['GPU-1'],
  });
  first.unmount();

  // Part 2: Switching framework after adopting a tier clears incompatible args and tier env and resets draftEstimateActive.
  const estCountBeforeSwitch = estBodies.length;
  const second = render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  openFolds();

  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/model-c.gguf' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });
  const speedCard2 = screen.getByRole('region', { name: '推荐配置' })
    .querySelector('[data-tier-id="speed"]') as HTMLElement;
  adopt(speedCard2);
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(estBodies).toHaveLength(estCountBeforeSwitch + 1);

  fireEvent.click(screen.getByRole('button', { name: /SGLang/ }));
  confirmDrop();
  openFolds();
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });
  // Framework switch cleared --ctx-size and tier CUDA_VISIBLE_DEVICES -> draftEstimateActive reset to false, no extra estimate call.
  expect(estBodies).toHaveLength(estCountBeforeSwitch + 1);
  second.unmount();
});

it('R3-M4: preserves non-form server fields (StartOrder, Documentation, Source, OriginalUnitName) on reload and save-and-retry while honoring cleared Description', async () => {
  let serverInstance: InstanceInfo | null = null;
  const putPayloads: { base_revision_id?: string; config: InstanceConfig }[] = [];

  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = () => makeSampleRecommendation();
  handlers['POST /api/recommendations/estimate'] = () => makeSampleEstimate();
  handlers['POST /api/instances'] = ({ body }) => {
    const req = body as { config: InstanceConfig };
    serverInstance = makeInstanceInfo(req.config, 'failed', { Reason: 'VRAM OOM' });
    return serverInstance;
  };
  handlers['PUT /api/instances/inst-new'] = ({ body }) => {
    const req = body as { base_revision_id?: string; config: InstanceConfig };
    putPayloads.push(req);
    if (req.base_revision_id !== serverInstance!.instance.CurrentRevisionID) {
      return {
        status: 409,
        body: { code: 'revision_conflict', error: '实例配置已被其他页面更新' },
      };
    }
    serverInstance = {
      ...serverInstance!,
      instance: {
        ...serverInstance!.instance,
        Config: req.config,
        CurrentRevisionID: 'rev-3',
      },
    };
    return serverInstance.instance;
  };
  handlers['GET /api/instances/inst-new'] = () => ({
    instance: serverInstance!.instance,
    status: serverInstance!.status,
    revisions: [],
  });
  handlers['POST /api/instances/inst-new/start'] = () => ({
    ...serverInstance!.status,
    State: 'running',
    Reason: '',
  });

  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await openForm();

  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'preserve-server-fields' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });
  fireEvent.change(screen.getByLabelText('参数名'), { target: { value: '--ctx-size' } });
  fireEvent.input(screen.getByLabelText('参数值'), { target: { value: '32768' } });
  fireEvent.click(screen.getByRole('button', { name: '添加参数' }));

  fireEvent.click(submitButton());
  await screen.findByText(/已经创建，配置保留在本机/);

  // Another page updates StartOrder, Documentation, Source, OriginalUnitName, Description, and Args to rev-2.
  serverInstance = {
    ...serverInstance!,
    instance: {
      ...serverInstance!.instance,
      CurrentRevisionID: 'rev-2',
      Config: {
        ...serverInstance!.instance.Config,
        StartOrder: 7,
        Documentation: ['https://docs.example/runbook', 'man:llama-server(1)'],
        Source: 'takeover',
        OriginalUnitName: 'legacy-qwen.service',
        Description: '其他页面填写的描述',
        Args: [{ flag: '--ctx-size', value: '12288' }],
      },
    },
  };

  // Trigger revision conflict and reload latest config.
  fireEvent.input(screen.getByLabelText('--ctx-size 参数值'), { target: { value: '16384' } });
  fireEvent.click(screen.getByRole('button', { name: '保存修改并重试' }));
  await screen.findByText('配置已在其他地方更新');

  fireEvent.click(screen.getByRole('button', { name: '载入最新配置' }));
  await waitFor(() => expect((screen.getByLabelText('--ctx-size 参数值') as HTMLInputElement).value).toBe('12288'));
  const descInput = screen.getByLabelText('描述') as HTMLInputElement;
  expect(descInput.value).toBe('其他页面填写的描述');

  // Edit --ctx-size and explicitly clear Description, then save and retry.
  fireEvent.input(screen.getByLabelText('--ctx-size 参数值'), { target: { value: '8192' } });
  fireEvent.input(descInput, { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: '保存修改并重试' }));
  await screen.findByText(/已经可以用了/);

  expect(putPayloads).toHaveLength(2);
  expect(putPayloads[1].base_revision_id).toBe('rev-2');
  expect(putPayloads[1].config).toMatchObject({
    StartOrder: 7,
    Documentation: ['https://docs.example/runbook', 'man:llama-server(1)'],
    Source: 'takeover',
    OriginalUnitName: 'legacy-qwen.service',
    Args: [{ flag: '--ctx-size', value: '8192' }],
  });
  expect(putPayloads[1].config.Description).toBeUndefined();
});

it('R3-M5: syncs server-persisted --metrics into form after createInstance so retry keeps it unless user explicitly removes it', async () => {
  const llamaWithMetrics: FrameworkVersion = {
    ...sampleFrameworks[0],
    id: 'fw-llama-metrics',
    version: 'b13310',
    capabilities: {
      ...sampleFrameworks[0].capabilities,
      '--metrics': { ...baseCap, canonical: '--metrics', value_type: 'bool', description: '启用 Prometheus 指标端点' },
    },
  };
  const oomDiag: OOMDiagnosis = {
    kind: 'vram_oom',
    summary: '显存不足以容纳上下文',
    evidence: 'out of memory',
    oom_kill_delta: 0,
    invocation_id: 'inv-metrics-fail',
    suggested_changes: [
      { flag: '--ctx-size', action: 'set', old_value: '8192', new_value: '4096', reason: '减小上下文长度' },
    ],
  };

  let createdInst: InstanceInfo | null = null;
  let putCount = 0;
  const putConfigs: InstanceConfig[] = [];

  handlers['GET /api/frameworks'] = () => ({ frameworks: [llamaWithMetrics, ...sampleFrameworks.slice(1)] });
  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = () => makeSampleRecommendation({ framework_version_id: 'fw-llama-metrics' });
  handlers['POST /api/recommendations/estimate'] = () => makeSampleEstimate();
  handlers['POST /api/instances'] = ({ body }) => {
    const req = body as { config: InstanceConfig };
    // Simulate backend auto-appending --metrics when tier args omitted it.
    const persistedConfig: InstanceConfig = {
      ...req.config,
      Args: [...(req.config.Args ?? []), { flag: '--metrics', value: '' }],
    };
    createdInst = makeInstanceInfo(persistedConfig, 'failed', {
      InvocationID: 'inv-metrics-fail',
      Reason: 'CUDA OOM',
      OOMDiagnosis: oomDiag,
    });
    return createdInst;
  };
  handlers['PUT /api/instances/inst-new'] = ({ body }) => {
    putCount++;
    const req = body as { config: InstanceConfig };
    putConfigs.push(req.config);
    createdInst = {
      ...createdInst!,
      instance: {
        ...createdInst!.instance,
        CurrentRevisionID: `rev-${putCount + 1}`,
        Config: req.config,
      },
    };
    return createdInst.instance;
  };
  handlers['POST /api/instances/inst-new/start'] = () => ({
    ...createdInst!.status,
    State: putCount === 1 ? 'failed' : 'running',
    Reason: putCount === 1 ? 'still failed' : '',
  });

  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama-metrics" />);
  await openForm();

  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'metrics-sync-test' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });
  fireEvent.click(screen.getByRole('button', { name: '重新计算' }));
  await screen.findByText('qwen3moe');

  // Adopt speed tier -> tier args only contain --ctx-size 8192 (no --metrics).
  const speedCard = screen.getByRole('region', { name: '推荐配置' })
    .querySelector('[data-tier-id="speed"]') as HTMLElement;
  adopt(speedCard);
  expect(screen.queryByText('--metrics', { selector: 'code' })).toBeNull();

  // First submit creates instance; backend appends --metrics and returns failed status.
  fireEvent.click(submitButton());
  await screen.findByText(/已经创建，配置保留在本机/);

  // Form synced with backend-persisted --metrics, recommendation panel stays intact, and draft is NOT marked dirty.
  expect(screen.getByText('--metrics', { selector: 'code' })).toBeTruthy();
  expect(screen.getByText('qwen3moe')).toBeTruthy();
  expect(screen.getByRole('button', { name: '重新启动' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '保存修改并重试' })).toBeNull();

  // Apply OOM suggestion (only touches --ctx-size -> 4096) and save-and-retry -> --metrics is preserved!
  const oomSection = await screen.findByRole('region', { name: '启动失败的原因' });
  fireEvent.click(await within(oomSection).findByRole('button', { name: '应用建议参数' }));
  fireEvent.click(screen.getByRole('button', { name: '保存修改并重试' }));
  await screen.findByText('still failed');
  expect(putConfigs).toHaveLength(1);
  expect(putConfigs[0].Args).toEqual([
    { flag: '--ctx-size', value: '4096' },
    { flag: '--metrics', value: '' },
  ]);

  // If user explicitly removes --metrics and retries again, user choice is respected.
  const metricsRow = screen.getByText('--metrics', { selector: 'code' }).closest('.arg-row') as HTMLElement;
  fireEvent.click(within(metricsRow).getByRole('button', { name: '删除' }));
  fireEvent.click(screen.getByRole('button', { name: '保存修改并重试' }));
  await screen.findByText(/已经可以用了/);
  expect(putConfigs).toHaveLength(2);
  expect(putConfigs[1].Args).toEqual([{ flag: '--ctx-size', value: '4096' }]);
});

it('R4-M9: disables conflicting form controls during save-and-retry/reload and discards stale write responses via writeActionSeqRef + createdIdRef', async () => {
  const oomDiag: OOMDiagnosis = {
    kind: 'vram_oom',
    summary: '显存不足以容纳上下文',
    evidence: 'out of memory',
    oom_kill_delta: 0,
    invocation_id: 'inv-m9',
    suggested_changes: [
      { flag: '--ctx-size', action: 'set', old_value: '32768', new_value: '8192', reason: '减小上下文' },
    ],
  };

  let createdInst: InstanceInfo | null = null;
  let postCount = 0;
  let previewCount = 0;
  let startCount = 0;
  let resolveDeferredPut: ((inst: InstanceInfo['instance']) => void) | undefined;
  let putSettled = true;
  let resolveDeferredGet: ((detail: InstanceDetail) => void) | undefined;
  let getSettled = true;
  let putMode: 'defer' | 'conflict' = 'defer';
  let getMode: 'normal' | 'defer' = 'normal';

  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = () => makeSampleRecommendation();
  handlers['POST /api/recommendations/estimate'] = () => makeSampleEstimate();
  handlers['POST /api/instances/preview'] = () => {
    previewCount++;
    return { command: '/opt/llama/llama-server' };
  };
  handlers['POST /api/instances'] = ({ body }) => {
    postCount++;
    const req = body as { config: InstanceConfig };
    if (postCount === 1) {
      createdInst = makeInstanceInfo(req.config, 'failed', {
        InvocationID: 'inv-m9',
        Reason: 'CUDA OOM',
        OOMDiagnosis: oomDiag,
      });
      return createdInst;
    }
    // Second creation returns a brand new instance ID and running state with server-synced args.
    const secondConfig: InstanceConfig = {
      ...req.config,
      Name: 'second-inst',
      Args: [{ flag: '--ctx-size', value: '4096' }],
    };
    return {
      ...makeInstanceInfo(secondConfig, 'running'),
      instance: {
        ...makeInstanceInfo(secondConfig, 'running').instance,
        ID: 'inst-second',
        CurrentRevisionID: 'rev-s1',
      },
    };
  };
  handlers['PUT /api/instances/inst-new'] = ({ body }) => {
    if (putMode === 'conflict') {
      return { status: 409, body: { code: 'revision_conflict', error: '实例配置已被其他页面更新' } };
    }
    const req = body as { config: InstanceConfig };
    putSettled = false;
    return new Promise<InstanceInfo['instance']>(resolve => {
      resolveDeferredPut = inst => {
        putSettled = true;
        resolve(inst ?? {
          ...createdInst!.instance,
          CurrentRevisionID: 'rev-2',
          Config: req.config,
        });
      };
    });
  };
  handlers['POST /api/instances/inst-new/start'] = () => {
    startCount++;
    return { ...createdInst!.status, State: 'failed', Reason: 'still failed' };
  };
  handlers['GET /api/instances/inst-new'] = () => {
    if (getMode === 'defer') {
      getSettled = false;
      return new Promise<InstanceDetail>(resolve => {
        resolveDeferredGet = detail => {
          getSettled = true;
          resolve(detail);
        };
      });
    }
    return { instance: createdInst!.instance, status: createdInst!.status, revisions: [] };
  };

  try {
    const first = render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
    await openForm();

    fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'first-inst' } });
    fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });
    fireEvent.click(screen.getByRole('button', { name: '重新计算' }));
    await screen.findByText('qwen3moe');

    fireEvent.change(screen.getByLabelText('参数名'), { target: { value: '--ctx-size' } });
    fireEvent.input(screen.getByLabelText('参数值'), { target: { value: '32768' } });
    fireEvent.click(screen.getByRole('button', { name: '添加参数' }));
    fireEvent.click(screen.getByRole('button', { name: '添加环境变量' }));
    fireEvent.input(screen.getByLabelText('变量名 1'), { target: { value: 'CUDA_VISIBLE_DEVICES' } });
    fireEvent.input(screen.getByLabelText('变量值 1'), { target: { value: '0' } });

    fireEvent.click(submitButton());
    await screen.findByText(/已经创建，配置保留在本机/);
    expect(postCount).toBe(1);

    ownPort();
    // Edit --ctx-size to trigger "保存修改并重试" and start a deferred PUT.
    fireEvent.input(screen.getByLabelText('--ctx-size 参数值'), { target: { value: '16384' } });
    fireEvent.click(screen.getByRole('button', { name: '保存修改并重试' }));
    await waitFor(() => expect(resolveDeferredPut).toBeDefined());

    // While savingAndRetrying is active, formBusy disables conflicting controls and ignores programmatic writes.
    const nameInput = screen.getByLabelText('生产实例名称') as HTMLInputElement;
    const modelInput = screen.getByLabelText('模型权重路径') as HTMLInputElement;
    const portInput = ownPort();
    const ctxInput = screen.getByLabelText('--ctx-size 参数值') as HTMLInputElement;
    const envValInput = screen.getByLabelText('变量值 1') as HTMLInputElement;
    const submitBtn = submitButton() as HTMLButtonElement;
    const previewBtn = screen.getByRole('button', { name: '预览启动命令' }) as HTMLButtonElement;
    const addEnvBtn = screen.getByRole('button', { name: '添加环境变量' }) as HTMLButtonElement;
    const argsSection = foldBody('args');
    const removeArgBtn = within(within(argsSection).getByText('--ctx-size', { selector: 'code' }).closest('.arg-row') as HTMLElement)
      .getByRole('button', { name: '删除' }) as HTMLButtonElement;
    const removeEnvBtn = within(envGroup())
      .getByRole('button', { name: '删除第 1 个环境变量' }) as HTMLButtonElement;
    const oomApplyBtn = within(screen.getByRole('region', { name: '启动失败的原因' }))
      .getByRole('button', { name: '应用建议参数' }) as HTMLButtonElement;
    const speedAdoptBtn = screen.getByRole('region', { name: '推荐配置' }).querySelector('[data-tier-id="speed"]') as HTMLButtonElement;

    expect(nameInput.disabled).toBe(true);
    expect(modelInput.disabled).toBe(true);
    expect(portInput.disabled).toBe(true);
    expect(ctxInput.disabled).toBe(true);
    expect(envValInput.disabled).toBe(true);
    expect(removeArgBtn.disabled).toBe(true);
    expect(removeEnvBtn.disabled).toBe(true);
    expect(submitBtn.disabled).toBe(true);
    expect(previewBtn.disabled).toBe(true);
    expect(addEnvBtn.disabled).toBe(true);
    expect(oomApplyBtn.disabled).toBe(true);
    expect(speedAdoptBtn.disabled).toBe(true);

    // Programmatic events dispatched while formBusy is true must not mutate Preact state or fire requests.
    fireEvent.input(nameInput, { target: { value: 'mutated-during-save' } });
    fireEvent.input(ctxInput, { target: { value: '9999' } });
    fireEvent.input(envValInput, { target: { value: '1' } });
    fireEvent.click(removeArgBtn);
    fireEvent.click(removeEnvBtn);
    fireEvent.click(addEnvBtn);
    fireEvent.click(oomApplyBtn);
    fireEvent.click(speedAdoptBtn);
    fireEvent.click(previewBtn);
    fireEvent.click(submitBtn);
    expect(within(argsSection).getByText('--ctx-size', { selector: 'code' })).toBeTruthy();
    expect(screen.getByLabelText('变量名 1')).toBeTruthy();
    expect(screen.queryByLabelText('变量名 2')).toBeNull();
    expect(screen.queryByText('建议参数已经填到表单里，还没有保存。')).toBeNull();
    expect(speedAdoptBtn.getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByRole('button', { name: '覆盖并采用' })).toBeNull();
    expect(previewCount).toBe(0);
    expect(postCount).toBe(1);

    // Settle first save-and-retry, then trigger revision_conflict + deferred reload to verify formBusy during reload.
    await act(async () => {
      resolveDeferredPut?.({
        ...createdInst!.instance,
        CurrentRevisionID: 'rev-2',
        Config: { ...createdInst!.instance.Config, Args: [{ flag: '--ctx-size', value: '16384' }] },
      });
      await Promise.resolve();
    });
    await screen.findByText('still failed');
    expect(startCount).toBe(1);

    putMode = 'conflict';
    fireEvent.input(screen.getByLabelText('--ctx-size 参数值'), { target: { value: '12288' } });
    fireEvent.click(screen.getByRole('button', { name: '保存修改并重试' }));
    await screen.findByText('配置已在其他地方更新');

    getMode = 'defer';
    fireEvent.click(screen.getByRole('button', { name: '载入最新配置' }));
    await waitFor(() => expect(resolveDeferredGet).toBeDefined());

    expect((screen.getByLabelText('生产实例名称') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText('--ctx-size 参数值') as HTMLInputElement).disabled).toBe(true);
    expect((submitButton() as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '预览启动命令' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'mutated-during-reload' } });
    fireEvent.click(submitButton());
    expect(postCount).toBe(1);

    await act(async () => {
      resolveDeferredGet?.({
        instance: {
          ...createdInst!.instance,
          CurrentRevisionID: 'rev-3',
          Config: { ...createdInst!.instance.Config, Args: [{ flag: '--ctx-size', value: '10240' }] },
        },
        status: createdInst!.status,
        revisions: [],
      });
      await Promise.resolve();
    });
    await waitFor(() => expect((screen.getByLabelText('--ctx-size 参数值') as HTMLInputElement).value).toBe('10240'));
    expect((screen.getByLabelText('生产实例名称') as HTMLInputElement).value).toBe('first-inst');

    // Same-tick race #1: save-and-retry PUT (seq N) is superseded by submitLaunch POST (seq N+1);
    // settling PUT must be ignored by writeActionSeqRef (never applying stale config or calling start),
    // and queued POST completes cleanly with inst-second.
    resolveDeferredPut = undefined;
    putMode = 'defer';
    const startCountBeforeRace = startCount;
    fireEvent.input(screen.getByLabelText('--ctx-size 参数值'), { target: { value: '20480' } });
    const saveBtnBeforeRace = screen.getByRole('button', { name: '保存修改并重试' }) as HTMLButtonElement;
    const submitBtnBeforeRace = submitButton() as HTMLButtonElement;
    act(() => {
      saveBtnBeforeRace.click();
      submitBtnBeforeRace.click();
    });
    await waitFor(() => expect(resolveDeferredPut).toBeDefined());

    await act(async () => {
      resolveDeferredPut?.({
        ...createdInst!.instance,
        CurrentRevisionID: 'rev-stale',
        Config: {
          ...createdInst!.instance.Config,
          Name: 'stale-first',
          Args: [{ flag: '--ctx-size', value: '99999' }],
        },
      });
      await Promise.resolve();
    });

    await screen.findByText(/已经可以用了/);
    expect(startCount).toBe(startCountBeforeRace);
    expect((screen.getByLabelText('生产实例名称') as HTMLInputElement).value).toBe('second-inst');
    expect((screen.getByLabelText('--ctx-size 参数值') as HTMLInputElement).value).toBe('4096');

    // Same-tick race #2: reload GET (bypasses CSRF write queue) vs submitLaunch POST creating inst-second;
    // POST settles first switching createdIdRef to inst-second, then late GET from inst-new MUST be ignored.
    first.unmount();
    postCount = 0;
    resolveDeferredGet = undefined;
    putMode = 'conflict';
    getMode = 'defer';
    const { rerender } = render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
    await openForm();

    fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'reload-race' } });
    fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });
    fireEvent.click(submitButton());
    await screen.findByText(/已经创建，配置保留在本机/);

    fireEvent.input(ownPort(), { target: { value: '8005' } });
    fireEvent.click(screen.getByRole('button', { name: '保存修改并重试' }));
    await screen.findByText('配置已在其他地方更新');

    const reloadBtnBeforeRace = screen.getByRole('button', { name: '载入最新配置' }) as HTMLButtonElement;
    const createBtnBeforeRace = submitButton() as HTMLButtonElement;
    act(() => {
      reloadBtnBeforeRace.click();
      createBtnBeforeRace.click();
    });

    // POST /api/instances succeeds immediately while GET /api/instances/inst-new is still in flight.
    await screen.findByText(/已经可以用了/);
    expect(resolveDeferredGet).toBeDefined();
    expect((screen.getByLabelText('生产实例名称') as HTMLInputElement).value).toBe('second-inst');

    // Late reload GET from inst-new settles after inst-second is active -> ignored by seq + createdIdRef!
    await act(async () => {
      resolveDeferredGet?.({
        instance: {
          ...createdInst!.instance,
          CurrentRevisionID: 'rev-stale-reload',
          Config: {
            ...createdInst!.instance.Config,
            Name: 'stale-reloaded-name',
            FrameworkVersionID: 'fw-llama',
          },
        },
        status: createdInst!.status,
        revisions: [],
      });
      await Promise.resolve();
    });
    expect((screen.getByLabelText('生产实例名称') as HTMLInputElement).value).toBe('second-inst');
    expect(screen.getByText(/已经可以用了/)).toBeTruthy();

    // Route-query rerender also invalidates any in-flight write action seq cleanly.
    rerender(<LaunchPage initialFramework="vllm" initialVersionId="fw-vllm-new" />);
    await waitFor(() => expect(pickedVersion()?.value).toBe('fw-vllm-new'));
  } finally {
    const fallback = createdInst as InstanceInfo | null;
    if (!putSettled && fallback) {
      resolveDeferredPut?.(fallback.instance);
    }
    if (!getSettled && fallback) {
      resolveDeferredGet?.({ instance: fallback.instance, status: fallback.status, revisions: [] });
    }
  }
});

it('R4-M10: keeps revision conflict banner and reload button visible and clickable after OOM backfill or submit validation clears statusError', async () => {
  const oomDiag: OOMDiagnosis = {
    kind: 'vram_oom',
    summary: '启动时显存不足',
    evidence: 'out of memory',
    oom_kill_delta: 0,
    invocation_id: 'inv-m10',
    suggested_changes: [
      { flag: '--ctx-size', action: 'set', old_value: '32768', new_value: '16384', reason: '减小上下文长度' },
    ],
  };

  let serverInstance: InstanceInfo | null = null;
  let failReloadOnce = true;

  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = () => makeSampleRecommendation();
  handlers['POST /api/recommendations/estimate'] = () => makeSampleEstimate();
  handlers['POST /api/instances'] = ({ body }) => {
    const req = body as { config: InstanceConfig };
    serverInstance = makeInstanceInfo(req.config, 'failed', {
      InvocationID: 'inv-m10',
      Reason: 'CUDA OOM',
      OOMDiagnosis: oomDiag,
    });
    return serverInstance;
  };
  handlers['PUT /api/instances/inst-new'] = () => ({
    status: 409,
    body: { code: 'revision_conflict', error: '实例配置已被其他页面更新' },
  });
  handlers['GET /api/instances/inst-new'] = () => {
    if (failReloadOnce) {
      failReloadOnce = false;
      return { status: 500, body: { code: 'operation_failed', error: '临时网络异常' } };
    }
    return {
      instance: serverInstance!.instance,
      status: serverInstance!.status,
      revisions: [],
    };
  };

  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await openForm();

  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'm10-conflict' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });
  fireEvent.change(screen.getByLabelText('参数名'), { target: { value: '--ctx-size' } });
  fireEvent.input(screen.getByLabelText('参数值'), { target: { value: '32768' } });
  fireEvent.click(screen.getByRole('button', { name: '添加参数' }));

  fireEvent.click(submitButton());
  await screen.findByText(/已经创建，配置保留在本机/);

  // Another page updates server to rev-2 with --ctx-size 12288.
  serverInstance = {
    ...serverInstance!,
    instance: {
      ...serverInstance!.instance,
      CurrentRevisionID: 'rev-2',
      Config: { ...serverInstance!.instance.Config, Args: [{ flag: '--ctx-size', value: '12288' }] },
    },
  };

  // Trigger 409 revision_conflict -> single conflict banner + reload button appear, save-and-retry stays disabled.
  fireEvent.input(screen.getByLabelText('--ctx-size 参数值'), { target: { value: '24576' } });
  fireEvent.click(screen.getByRole('button', { name: '保存修改并重试' }));
  await screen.findByText('配置已在其他地方更新');
  expect(screen.getAllByText('配置已在其他地方更新')).toHaveLength(1);
  expect((screen.getByRole('button', { name: '保存修改并重试' }) as HTMLButtonElement).disabled).toBe(true);

  // Applying OOM suggestions clears statusError -> conflict banner & reload button MUST remain visible and enabled.
  const oomSection = screen.getByRole('region', { name: '启动失败的原因' });
  fireEvent.click(within(oomSection).getByRole('button', { name: '应用建议参数' }));
  expect(screen.getByText('建议参数已经填到表单里，还没有保存。')).toBeTruthy();
  expect(screen.getAllByText('配置已在其他地方更新')).toHaveLength(1);
  expect((screen.getByRole('button', { name: '载入最新配置' }) as HTMLButtonElement).disabled).toBe(false);

  // Triggering a form validation error on submit also clears statusError -> conflict banner & reload button stay visible.
  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: '' } });
  fireEvent.click(submitButton());
  expect(screen.getByText('请填写生产实例名称')).toBeTruthy();
  expect(screen.getAllByText('配置已在其他地方更新')).toHaveLength(1);
  expect((screen.getByRole('button', { name: '载入最新配置' }) as HTMLButtonElement).disabled).toBe(false);

  // Failed reload shows statusError alongside the conflict banner without hiding the reload button.
  fireEvent.click(screen.getByRole('button', { name: '载入最新配置' }));
  await screen.findByText('临时网络异常');
  expect(screen.getAllByText('配置已在其他地方更新')).toHaveLength(1);
  expect((screen.getByRole('button', { name: '载入最新配置' }) as HTMLButtonElement).disabled).toBe(false);

  // Successful reload loads rev-2 config (12288) and clears the revision conflict banner.
  fireEvent.click(screen.getByRole('button', { name: '载入最新配置' }));
  await waitFor(() => expect((screen.getByLabelText('--ctx-size 参数值') as HTMLInputElement).value).toBe('12288'));
  expect((screen.getByLabelText('生产实例名称') as HTMLInputElement).value).toBe('m10-conflict');
  expect(screen.queryByText('配置已在其他地方更新')).toBeNull();
  expect(screen.queryByRole('button', { name: '载入最新配置' })).toBeNull();
});

it('R4-M11: preserves submitted secrets in form after create/save redaction without false dirty state and blocks [已隐藏] on new create while allowing save-and-retry', async () => {
  const llamaWithToken: FrameworkVersion = {
    ...sampleFrameworks[0],
    id: 'fw-llama-token',
    capabilities: {
      ...sampleFrameworks[0].capabilities,
      '--hf-token': { ...baseCap, canonical: '--hf-token', value_type: 'string', description: 'Hugging Face 访问令牌' },
    },
  };

  const redactConfig = (cfg: InstanceConfig): InstanceConfig => ({
    ...cfg,
    Args: (cfg.Args ?? []).map(a => (a.flag === '--hf-token' ? { flag: a.flag, value: '[已隐藏]' } : a)),
    Env: (cfg.Env ?? []).map(p => (p.Key === 'HF_TOKEN' ? { Key: p.Key, Value: '[已隐藏]' } : p)),
  });

  const postConfigs: InstanceConfig[] = [];
  const putConfigs: InstanceConfig[] = [];
  let createdInst: InstanceInfo | null = null;
  let putShouldConflict = false;
  let startCall = 0;

  handlers['GET /api/frameworks'] = () => ({ frameworks: [llamaWithToken, ...sampleFrameworks.slice(1)] });
  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = () => makeSampleRecommendation({ framework_version_id: 'fw-llama-token' });
  handlers['POST /api/recommendations/estimate'] = () => makeSampleEstimate();
  handlers['POST /api/instances'] = ({ body }) => {
    const req = body as { config: InstanceConfig };
    postConfigs.push(req.config);
    const info = makeInstanceInfo(redactConfig(req.config), postConfigs.length === 1 ? 'failed' : 'running', {
      Reason: postConfigs.length === 1 ? 'initial fail' : '',
    });
    if (postConfigs.length === 1) {
      createdInst = info;
    }
    return info;
  };
  handlers['PUT /api/instances/inst-new'] = ({ body }) => {
    const req = body as { config: InstanceConfig };
    if (putShouldConflict) {
      return { status: 409, body: { code: 'revision_conflict', error: '实例配置已被其他页面更新' } };
    }
    putConfigs.push(req.config);
    createdInst = {
      ...createdInst!,
      instance: {
        ...createdInst!.instance,
        CurrentRevisionID: `rev-${putConfigs.length + 1}`,
        Config: redactConfig(req.config),
      },
    };
    return createdInst.instance;
  };
  handlers['POST /api/instances/inst-new/start'] = () => {
    startCall++;
    return {
      ...createdInst!.status,
      State: 'failed',
      Reason: `retry fail ${startCall}`,
    };
  };
  handlers['GET /api/instances/inst-new'] = () => ({
    instance: {
      ...createdInst!.instance,
      CurrentRevisionID: 'rev-server-masked',
      Config: {
        ...createdInst!.instance.Config,
        Args: [
          { flag: '--hf-token', value: '[已隐藏]' },
          { flag: '--ctx-size', value: '12288' },
        ],
        Env: [{ Key: 'HF_TOKEN', Value: '[已隐藏]' }],
      },
    },
    status: createdInst!.status,
    revisions: [],
  });

  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama-token" />);
  await openForm();

  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'secret-one' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });

  const argSelect = screen.getByLabelText('参数名') as HTMLSelectElement;
  fireEvent.change(argSelect, { target: { value: '--hf-token' } });
  fireEvent.input(screen.getByLabelText('参数值'), { target: { value: 'hf_arg_real_123' } });
  fireEvent.click(screen.getByRole('button', { name: '添加参数' }));
  fireEvent.change(argSelect, { target: { value: '--ctx-size' } });
  fireEvent.input(screen.getByLabelText('参数值'), { target: { value: '32768' } });
  fireEvent.click(screen.getByRole('button', { name: '添加参数' }));

  fireEvent.click(screen.getByRole('button', { name: '添加环境变量' }));
  fireEvent.input(screen.getByLabelText('变量名 1'), { target: { value: 'HF_TOKEN' } });
  fireEvent.input(screen.getByLabelText('变量值 1'), { target: { value: 'hf_env_real_456' } });

  // 1. First create returns redacted "[已隐藏]", but form retains submitted real values and is NOT falsely marked dirty.
  fireEvent.click(submitButton());
  await screen.findByText(/已经创建，配置保留在本机/);
  expect((screen.getByLabelText('--hf-token 参数值') as HTMLInputElement).value).toBe('hf_arg_real_123');
  expect((screen.getByLabelText('变量值 1') as HTMLInputElement).value).toBe('hf_env_real_456');
  expect(screen.getByRole('button', { name: '重新启动' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '保存修改并重试' })).toBeNull();

  // 2. Save-and-retry also restores submitted real values after backend redacts response, without false dirty state.
  fireEvent.input(screen.getByLabelText('--ctx-size 参数值'), { target: { value: '16384' } });
  fireEvent.click(screen.getByRole('button', { name: '保存修改并重试' }));
  await screen.findByText('retry fail 1');
  expect(putConfigs[0].Args).toEqual([
    { flag: '--hf-token', value: 'hf_arg_real_123' },
    { flag: '--ctx-size', value: '16384' },
  ]);
  expect(putConfigs[0].Env).toEqual([{ Key: 'HF_TOKEN', Value: 'hf_env_real_456' }]);
  expect((screen.getByLabelText('--hf-token 参数值') as HTMLInputElement).value).toBe('hf_arg_real_123');
  expect((screen.getByLabelText('变量值 1') as HTMLInputElement).value).toBe('hf_env_real_456');
  expect(screen.queryByRole('button', { name: '保存修改并重试' })).toBeNull();

  // 3. Reloading latest config from server pulls "[已隐藏]" into the form.
  putShouldConflict = true;
  fireEvent.input(screen.getByLabelText('--ctx-size 参数值'), { target: { value: '10240' } });
  fireEvent.click(screen.getByRole('button', { name: '保存修改并重试' }));
  await screen.findByText('配置已在其他地方更新');
  fireEvent.click(screen.getByRole('button', { name: '载入最新配置' }));
  await waitFor(() => expect((screen.getByLabelText('--ctx-size 参数值') as HTMLInputElement).value).toBe('12288'));
  expect((screen.getByLabelText('--hf-token 参数值') as HTMLInputElement).value).toBe('[已隐藏]');
  expect((screen.getByLabelText('变量值 1') as HTMLInputElement).value).toBe('[已隐藏]');

  // 4. Existing instance save-and-retry STILL allows sending "[已隐藏]" so backend restoreMasked* can recover it.
  putShouldConflict = false;
  fireEvent.input(screen.getByLabelText('--ctx-size 参数值'), { target: { value: '8192' } });
  fireEvent.click(screen.getByRole('button', { name: '保存修改并重试' }));
  await screen.findByText('retry fail 2');
  expect(putConfigs[1].Args).toEqual([
    { flag: '--hf-token', value: '[已隐藏]' },
    { flag: '--ctx-size', value: '8192' },
  ]);
  expect(putConfigs[1].Env).toEqual([{ Key: 'HF_TOKEN', Value: '[已隐藏]' }]);

  // 5. Second line of defense: creating a NEW instance with "[已隐藏]" in args or env is blocked before POST!
  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'secret-two' } });
  fireEvent.input(ownPort(), { target: { value: '8002' } });
  fireEvent.click(submitButton());
  expect(postConfigs).toHaveLength(1);
  expect(screen.getByText(/--hf-token.*\[已隐藏\]/)).toBeTruthy();

  // Removing masked --hf-token still blocks on masked HF_TOKEN env var.
  const tokenRow = screen.getByText('--hf-token', { selector: 'code' }).closest('.arg-row') as HTMLElement;
  fireEvent.click(within(tokenRow).getByRole('button', { name: '删除' }));
  fireEvent.click(submitButton());
  expect(postConfigs).toHaveLength(1);
  expect(screen.getByText(/HF_TOKEN.*\[已隐藏\]/)).toBeTruthy();

  // Refilling HF_TOKEN with a real value lets new creation succeed with the real value.
  fireEvent.input(screen.getByLabelText('变量值 1'), { target: { value: 'hf_second_real_789' } });
  fireEvent.click(submitButton());
  await screen.findByText(/已经可以用了/);
  expect(postConfigs).toHaveLength(2);
  expect(postConfigs[1].Env).toEqual([{ Key: 'HF_TOKEN', Value: 'hf_second_real_789' }]);
});

it('R4-M12: preserves 409 recomputed baseline and active/in-flight draft estimate when runRecommend fails', async () => {
  vi.useFakeTimers();
  const createBodies: Record<string, unknown>[] = [];
  let failRecommend = true;
  let createCalls = 0;

  const recomputedEstimate = makeSampleEstimate({
    snapshot_ts: 1800000300000,
    fit: false,
    selected_gpu_ids: ['GPU-1'],
    usage: { ...makeSampleEstimate().usage, vram_total_bytes: 23 * GiB },
    per_gpu: [
      {
        stable_id: 'GPU-1',
        index: 1,
        name: 'RTX 5090 #1',
        total_vram_bytes: 32 * GiB,
        free_vram_bytes: 20 * GiB,
        needed_vram_bytes: 23 * GiB,
        deficit_bytes: 3 * GiB,
      },
    ],
  });

  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = () => {
    if (failRecommend) {
      return { status: 500, body: { code: 'operation_failed', error: '推荐服务暂不可用' } };
    }
    return makeSampleRecommendation();
  };
  handlers['POST /api/instances'] = ({ body }) => {
    createCalls++;
    const req = body as Record<string, unknown> & { config: InstanceConfig };
    createBodies.push(req);
    if (createCalls === 1) {
      return {
        status: 409,
        body: {
          code: 'resource_changed',
          error: '首次提交未携带资源基准，已按实时显存重算',
          resource_change: {
            previous_free_vram_bytes: 0,
            current_free_vram_bytes: 20 * GiB,
            delta_bytes: 0,
            estimate: recomputedEstimate,
          },
        },
      };
    }
    return makeInstanceInfo(req.config, 'running');
  };

  // Part 1: 409 recomputed baseline + resourceWarning survive a failing auto-recommend.
  const first = render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  openFolds();

  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'r4-m12-409' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });
  await act(async () => {
    fireEvent.click(submitButton());
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(screen.getByRole('button', { name: '按现在的显存继续开启' })).toBeTruthy();

  // At 400ms, auto runRecommend fails -> recError shows, but 409 resourceWarning, estimate, and baseline MUST stay intact.
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });
  expect(screen.getByText('推荐服务暂不可用')).toBeTruthy();
  expect(screen.getByRole('button', { name: '按现在的显存继续开启' })).toBeTruthy();
  expect(estimateText()).toBe('23.00GiB');

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '按现在的显存继续开启' }));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(createBodies[1]).toMatchObject({
    expected_snapshot_ts: 1800000300000,
    expected_free_vram_bytes: 20 * GiB,
    expected_per_gpu_free: { 'GPU-1': 20 * GiB },
    expected_selected_gpu_ids: ['GPU-1'],
    ignore_resource_warning: true,
  });
  first.unmount();

  // Part 2: Failing runRecommend must NOT cancel an in-flight independent draft estimate (estimateSeqRef untouched).
  let resolveSlowRecommend: ((res: HandlerResult) => void) | undefined;
  let slowRecSettled = true;
  let recMode: 'ok' | 'defer-fail' = 'ok';
  let estCall = 0;
  createBodies.length = 0;
  handlers['POST /api/recommendations'] = () => {
    if (recMode === 'defer-fail') {
      slowRecSettled = false;
      return new Promise<HandlerResult>(resolve => {
        resolveSlowRecommend = res => {
          slowRecSettled = true;
          resolve(res);
        };
      });
    }
    return makeSampleRecommendation();
  };
  handlers['POST /api/recommendations/estimate'] = () => {
    estCall++;
    if (estCall === 1) {
      return makeSampleEstimate();
    }
    return makeSampleEstimate({
      snapshot_ts: 1800000400000,
      usage: { ...makeSampleEstimate().usage, vram_total_bytes: 21 * GiB },
      selected_gpu_ids: ['GPU-1'],
      per_gpu: [
        {
          stable_id: 'GPU-1',
          index: 1,
          name: 'RTX 5090 #1',
          total_vram_bytes: 32 * GiB,
          free_vram_bytes: 19 * GiB,
          needed_vram_bytes: 21 * GiB,
          deficit_bytes: 2 * GiB,
        },
      ],
    });
  };
  handlers['POST /api/instances'] = ({ body }) => {
    const req = body as Record<string, unknown> & { config: InstanceConfig };
    createBodies.push(req);
    return makeInstanceInfo(req.config, 'running');
  };

  try {
    render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    openFolds();

    fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'r4-m12-inflight' } });
    fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/first.gguf' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });

    const speedCard = screen.getByRole('region', { name: '推荐配置' })
      .querySelector('[data-tier-id="speed"]') as HTMLElement;
    adopt(speedCard);
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(estCall).toBe(1);

    // Switch model at t=0 (recommend at 400ms, estimate at 300ms), then tweak --ctx-size at t=200ms
    // so estimate resets to t=500ms while slow recommend fires first at t=400ms!
    recMode = 'defer-fail';
    fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/second.gguf' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    fireEvent.input(screen.getByLabelText('--ctx-size 参数值'), { target: { value: '16384' } });

    // At t=400ms, runRecommend starts and stays pending; at t=500ms, runEstimate starts (captures estimateSeqRef).
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(resolveSlowRecommend).toBeDefined();
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });

    // Now runRecommend fails -> catch sees keepDraftBaseline === true, so it does NOT bump estimateSeqRef;
    // the already-started runEstimate completes right after and renders 21.00 GiB with GPU-1 baseline!
    await act(async () => {
      resolveSlowRecommend?.({ status: 500, body: { code: 'operation_failed', error: '推荐服务暂不可用' } });
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(screen.getByText('推荐服务暂不可用')).toBeTruthy();
    expect(estCall).toBe(2);
    expect(estimateText()).toBe('21.00GiB');

    await act(async () => {
      fireEvent.click(submitButton());
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(createBodies[0]).toMatchObject({
      expected_snapshot_ts: 1800000400000,
      expected_free_vram_bytes: 19 * GiB,
      expected_per_gpu_free: { 'GPU-1': 19 * GiB },
      expected_selected_gpu_ids: ['GPU-1'],
    });
  } finally {
    if (!slowRecSettled) {
      resolveSlowRecommend?.({ status: 200, body: makeSampleRecommendation() });
    }
  }
});

it('R4-L3: restores draftEstimateActive after reloading custom config on revision conflict so model or companion switch auto-runs estimate and updates baseline', async () => {
  vi.useFakeTimers();
  let serverInstance: InstanceInfo | null = null;
  const estBodies: Record<string, unknown>[] = [];
  const createBodies: Record<string, unknown>[] = [];

  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = () => makeSampleRecommendation({ snapshot_ts: 1800000100000 });
  handlers['POST /api/recommendations/estimate'] = ({ body }) => {
    estBodies.push(body as Record<string, unknown>);
    return makeSampleEstimate({
      snapshot_ts: 1800000600000 + estBodies.length * 1000,
      selected_gpu_ids: ['GPU-1'],
      per_gpu: [
        {
          stable_id: 'GPU-1',
          index: 1,
          name: 'RTX 5090 #1',
          total_vram_bytes: 32 * GiB,
          free_vram_bytes: 17 * GiB,
          needed_vram_bytes: 15 * GiB,
          deficit_bytes: 0,
        },
      ],
    });
  };
  handlers['POST /api/instances'] = ({ body }) => {
    const req = body as Record<string, unknown> & { config: InstanceConfig };
    createBodies.push(req);
    if (createBodies.length === 1) {
      serverInstance = makeInstanceInfo(req.config, 'failed', { Reason: 'VRAM OOM' });
      return serverInstance;
    }
    return makeInstanceInfo(req.config, 'running');
  };
  handlers['PUT /api/instances/inst-new'] = () => ({
    status: 409,
    body: { code: 'revision_conflict', error: '实例配置已被其他页面更新' },
  });
  handlers['GET /api/instances/inst-new'] = () => ({
    instance: serverInstance!.instance,
    status: serverInstance!.status,
    revisions: [],
  });

  // Part 1: Reloading a custom config (non-empty args/env) keeps draftEstimateActive true so switching model or companion auto-estimates.
  const first = render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  openFolds();

  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'l3-custom' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/model-a.gguf' } });
  fireEvent.change(screen.getByLabelText('参数名'), { target: { value: '--ctx-size' } });
  fireEvent.input(screen.getByLabelText('参数值'), { target: { value: '32768' } });
  fireEvent.click(screen.getByRole('button', { name: '添加参数' }));
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });

  await act(async () => {
    fireEvent.click(submitButton());
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(screen.getByText(/已经创建，配置保留在本机/)).toBeTruthy();

  // Another page updates server config to rev-2 with custom args and env.
  serverInstance = {
    ...serverInstance!,
    instance: {
      ...serverInstance!.instance,
      CurrentRevisionID: 'rev-2',
      Config: {
        ...serverInstance!.instance.Config,
        Args: [{ flag: '--ctx-size', value: '12288' }],
        Env: [{ Key: 'CUDA_VISIBLE_DEVICES', Value: '1' }],
      },
    },
  };

  fireEvent.input(screen.getByLabelText('--ctx-size 参数值'), { target: { value: '16384' } });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '保存修改并重试' }));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(screen.getByText('配置已在其他地方更新')).toBeTruthy();

  const estBeforeReload = estBodies.length;
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '载入最新配置' }));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect((screen.getByLabelText('--ctx-size 参数值') as HTMLInputElement).value).toBe('12288');

  // Directly switch main model weight without editing args/env -> 300ms estimate auto-triggers with reloaded custom args/env.
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/model-b.gguf' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(estBodies.length).toBe(estBeforeReload + 1);
  expect(estBodies.at(-1)).toMatchObject({
    model_path: '/srv/models/model-b.gguf',
    args: [{ flag: '--ctx-size', value: '12288' }],
    env: [{ Key: 'CUDA_VISIBLE_DEVICES', Value: '1' }],
  });

  // Directly switch companion weight -> 300ms estimate auto-triggers again and updates submission baseline.
  fireEvent.input(screen.getByLabelText(/多模态投影文件/), { target: { value: '/srv/models/mmproj-b.gguf' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });
  expect(estBodies.length).toBe(estBeforeReload + 2);
  expect(estBodies.at(-1)).toMatchObject({
    model_path: '/srv/models/model-b.gguf',
    companion_paths: ['/srv/models/mmproj-b.gguf'],
    args: [{ flag: '--ctx-size', value: '12288' }],
    env: [{ Key: 'CUDA_VISIBLE_DEVICES', Value: '1' }],
  });

  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'l3-custom-next' } });
  await act(async () => {
    fireEvent.click(submitButton());
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(createBodies.at(-1)).toMatchObject({
    expected_free_vram_bytes: 17 * GiB,
    expected_per_gpu_free: { 'GPU-1': 17 * GiB },
    expected_selected_gpu_ids: ['GPU-1'],
  });
  first.unmount();

  // Part 2: Reloading an empty-args & empty-env server config disables draftEstimateActive so switching model does NOT call estimate.
  createBodies.length = 0;
  estBodies.length = 0;
  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  openFolds();

  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'l3-empty' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/model-a.gguf' } });
  fireEvent.change(screen.getByLabelText('参数名'), { target: { value: '--ctx-size' } });
  fireEvent.input(screen.getByLabelText('参数值'), { target: { value: '8192' } });
  fireEvent.click(screen.getByRole('button', { name: '添加参数' }));
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });

  await act(async () => {
    fireEvent.click(submitButton());
    await vi.advanceTimersByTimeAsync(0);
  });

  serverInstance = {
    ...serverInstance!,
    instance: {
      ...serverInstance!.instance,
      CurrentRevisionID: 'rev-empty',
      Config: {
        ...serverInstance!.instance.Config,
        Args: [],
        Env: [],
      },
    },
  };

  fireEvent.input(screen.getByLabelText('--ctx-size 参数值'), { target: { value: '4096' } });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '保存修改并重试' }));
    await vi.advanceTimersByTimeAsync(0);
  });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '载入最新配置' }));
    await vi.advanceTimersByTimeAsync(0);
  });

  const estCountAfterEmptyReload = estBodies.length;
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/model-c.gguf' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });
  expect(estBodies.length).toBe(estCountAfterEmptyReload);
});

it('R4-F7: preserves resource_changed warning without estimate when subsequent auto-recommend fails', async () => {
  vi.useFakeTimers();
  let recommendCalls = 0;

  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/recommendations'] = () => {
    recommendCalls++;
    return { status: 400, body: { code: 'bad_request', error: '模型格式不支持' } };
  };
  handlers['POST /api/instances'] = () => ({
    status: 409,
    body: {
      code: 'resource_changed',
      error: '无法解析模型权重或完成资源复检，请核对后再确认开启生产',
      resource_change: {
        previous_free_vram_bytes: 0,
        current_free_vram_bytes: 0,
        delta_bytes: 0,
      },
    },
  });

  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  openFolds();

  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'unparsed-model' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/custom-unparsed.gguf' } });

  // Submit unmodified draft before auto-recommend fires and receive a 409 resource_changed without estimate.
  await act(async () => {
    fireEvent.click(submitButton());
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(screen.getByText('无法解析模型权重或完成资源复检，请核对后再确认开启生产')).toBeTruthy();
  expect(screen.getByRole('button', { name: '按现在的显存继续开启' })).toBeTruthy();

  // At 400ms, auto-recommend fires and fails -> warning & confirm button must stay visible for this draft.
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });
  expect(recommendCalls).toBe(1);
  expect(screen.getByText('模型格式不支持')).toBeTruthy();
  expect(screen.getByText('无法解析模型权重或完成资源复检，请核对后再确认开启生产')).toBeTruthy();
  expect(screen.getByRole('button', { name: '按现在的显存继续开启' })).toBeTruthy();

  // Also cover edited draft: tweak an arg, submit before 300ms estimate fires, get 409 without estimate,
  // then both auto-estimate and auto-recommend fail -> warning & confirm button still remain visible.
  let estimateCalls = 0;
  handlers['POST /api/recommendations/estimate'] = () => {
    estimateCalls++;
    return { status: 400, body: { code: 'bad_request', error: '无法解析自定义估算模型' } };
  };
  fireEvent.change(screen.getByLabelText('参数名'), { target: { value: '--ctx-size' } });
  fireEvent.input(screen.getByLabelText('参数值'), { target: { value: '8192' } });
  fireEvent.click(screen.getByRole('button', { name: '添加参数' }));

  await act(async () => {
    fireEvent.click(submitButton());
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(screen.getByText('无法解析模型权重或完成资源复检，请核对后再确认开启生产')).toBeTruthy();
  expect(screen.getByRole('button', { name: '按现在的显存继续开启' })).toBeTruthy();

  await act(async () => { await vi.advanceTimersByTimeAsync(400); });
  expect(estimateCalls).toBe(1);
  expect(screen.getByText('无法解析自定义估算模型')).toBeTruthy();
  expect(screen.getByText('无法解析模型权重或完成资源复检，请核对后再确认开启生产')).toBeTruthy();
  expect(screen.getByRole('button', { name: '按现在的显存继续开启' })).toBeTruthy();
});

it('copies another instance without its key file, suggests a free name, lets the tool pick the port, and keeps the copied args', async () => {
  const source = makeInstanceInfo({
    Name: 'coder', Description: '', FrameworkVersionID: 'fw-llama', ModelPath: '/srv/models/qwen3.gguf', CompanionPaths: null, WorkingDir: '', ListenHost: '127.0.0.1', ListenPort: 8001,
    APIKeyFile: '/etc/llm/coder.key', Autostart: true, Args: [{ flag: '--ctx-size', value: '8192' }], Env: null, RestartPolicy: defaultRestartPolicy('llama.cpp'),
  } as InstanceConfig, 'running');
  const other = makeInstanceInfo({ ...source.instance.Config, Name: 'coder-2', ListenPort: 8002 }, 'running');
  let createBody: { config: InstanceConfig } | undefined;
  handlers['GET /api/instances/inst-new'] = () => ({ ...source, revisions: [] });
  handlers['GET /api/instances'] = () => ({ instances: [source, other] });
  handlers['POST /api/instances'] = ({ body }) => { createBody = body as { config: InstanceConfig }; return makeInstanceInfo(createBody.config, 'running'); };
  render(<LaunchPage copyFrom="inst-new" />);
  await screen.findByText('已带入 coder 的推理框架、模型权重和启动参数');
  openFolds();
  expect((screen.getByLabelText('生产实例名称') as HTMLInputElement).value).toBe('coder-3');
  expect((screen.getByLabelText('自动选一个端口，只在本机可用') as HTMLInputElement).checked).toBe(true);
  expect((screen.getByLabelText('API 密钥文件') as HTMLInputElement).value).toBe('');
  fireEvent.click(submitButton());
  await screen.findByText(/已经可以用了/);
  expect(createBody!.config).toMatchObject({ Name: 'coder-3', ListenHost: '127.0.0.1', ListenPort: 0, ModelPath: '/srv/models/qwen3.gguf', APIKeyFile: '', Autostart: false, Args: [{ flag: '--ctx-size', value: '8192' }] });
});

it('picks a framework that can load the weights passed from the model directory', async () => {
  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  const first = render(<LaunchPage initialModelPath="/srv/models/Qwen3-HF" />);
  await openForm();
  expect(document.querySelector('.fw-card[aria-pressed="true"]')?.textContent).not.toContain('llama.cpp');
  expect((screen.getByLabelText('模型权重路径') as HTMLInputElement).value).toBe('/srv/models/Qwen3-HF');
  first.unmount();
  render(<LaunchPage initialModelPath="/srv/models/qwen3.GGUF" />);
  await openForm();
  expect(document.querySelector('.fw-card[aria-pressed="true"]')?.textContent).toContain('llama.cpp');
});

it('asks before dropping hand-edited args on a framework switch, and before submitting with an arg that was never added', async () => {
  const creates: { config: InstanceConfig }[] = [];
  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/instances'] = ({ body }) => { creates.push(body as { config: InstanceConfig }); return makeInstanceInfo(creates.at(-1)!.config, 'running'); };
  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await openForm();
  fireEvent.change(screen.getByLabelText('参数名'), { target: { value: '--ctx-size' } });
  fireEvent.input(screen.getByLabelText('参数值'), { target: { value: '16384' } });
  fireEvent.click(screen.getByRole('button', { name: '添加参数' }));

  fireEvent.click(screen.getByRole('button', { name: /vLLM/ }));
  const drop = screen.getByRole('dialog', { name: '去掉手改过的参数？' });
  expect(drop.textContent).toContain('--ctx-size');
  fireEvent.click(within(drop).getByRole('button', { name: '取消' }));
  expect(screen.getByRole('button', { name: /llama\.cpp/ }).getAttribute('aria-pressed')).toBe('true');
  expect((screen.getByLabelText('--ctx-size 参数值') as HTMLInputElement).value).toBe('16384');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'pending-arg' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });
  fireEvent.change(screen.getByLabelText('参数名'), { target: { value: '--control-vector-layer-range' } });
  fireEvent.click(submitButton());
  const ask = screen.getByRole('dialog', { name: '有一个参数还没加入' });
  expect(ask.textContent).toContain('--control-vector-layer-range');
  expect(creates).toHaveLength(0);
  fireEvent.click(within(ask).getByRole('button', { name: '不加，继续提交' }));
  await screen.findByText(/已经可以用了/);
  expect(creates[0].config.Args).toEqual([{ flag: '--ctx-size', value: '16384' }]);
});

it('opens the folded row and focuses the field that failed validation', async () => {
  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await openForm();
  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'bad-port' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });
  fireEvent.input(ownPort(), { target: { value: '70000' } });
  const toggle = document.querySelector<HTMLElement>('[aria-controls="launch-access"]')!;
  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(submitButton());
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByText('监听端口要在 1 到 65535 之间')).toBeTruthy();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('监听端口')));
});

/** 显存和内存的实时读数。给出的空闲值单位是 GiB，读不到时间戳就用现在。 */
const liveHost = (free: number, available = 64, extra = {}) => ({
  Ready: true, ProbedAt: '', live_updated_at: Date.now(), live_stale: false, HasAvailableNVIDIA: true, GPUStatusNote: '',
  Memory: { TotalBytes: 128 * GiB, AvailableBytes: available * GiB, CachedBytes: 0, SwapTotalBytes: 0, SwapUsedBytes: 0 },
  GPUs: [{ Index: 0, StableID: 'GPU-0', Name: 'RTX 5090', Vendor: 'NVIDIA', TelemetrySupported: true, TotalVRAMBytes: 32 * GiB, UsedVRAMBytes: 0, FreeVRAMBytes: free * GiB }], ...extra,
});
const calls = (path: string) => requests.filter(r => r.method === 'POST' && r.path === path).length;
/** 选好模型、等三档算完，再采用「速度优先」。 */
async function adoptSpeed(free = () => 28) {
  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  // 估算和推荐看到的空闲显存与实时读数一致，单位 GiB。
  const cards = (perGpu: EstimateResponse['per_gpu']) => perGpu?.map(card => ({ ...card, free_vram_bytes: free() * GiB }));
  handlers['POST /api/recommendations'] = () => {
    const sample = makeSampleRecommendation({ snapshot_ts: Date.now() });
    return { ...sample, tiers: sample.tiers.map(tier => ({ ...tier, per_gpu: cards(tier.per_gpu) })) };
  };
  handlers['POST /api/recommendations/estimate'] = () => { const sample = makeSampleEstimate({ snapshot_ts: Date.now() }); return { ...sample, per_gpu: cards(sample.per_gpu) }; };
  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await openForm();
  vi.useFakeTimers();
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/q.gguf' } });
  await act(async () => { await vi.advanceTimersByTimeAsync(500); });
  const speed = () => document.querySelector<HTMLElement>('[data-tier-id="speed"]')!;
  adopt(speed());
  await act(async () => { await vi.advanceTimersByTimeAsync(400); });
  return speed;
}
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

it('keeps a verdict fresh while live readings stay the same, without running the recommendation again', async () => {
  handlers['GET /api/host'] = () => liveHost(28);
  const speed = await adoptSpeed();
  const [recommended, estimated] = [calls('/api/recommendations'), calls('/api/recommendations/estimate')];
  await pass(30_000);
  expect(speed().textContent).toContain('放得下');
  expect([calls('/api/recommendations'), calls('/api/recommendations/estimate')]).toEqual([recommended, estimated]);

  handlers['POST /api/instances'] = () => [500, { code: 'x', error: '停在这里' }];
  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'fresh' } });
  await act(async () => { fireEvent.click(submitButton()); await vi.advanceTimersByTimeAsync(0); });
  const body = requests.find(r => r.method === 'POST' && r.path === '/api/instances')!.body as { expected_snapshot_ts: number };
  expect(Date.now() - body.expected_snapshot_ts).toBeLessThan(6000);
});

it('recomputes only when free VRAM really changed, and runs the recommendation at most every 15 seconds', async () => {
  let free = 28;
  handlers['GET /api/host'] = () => liveHost(free);
  await adoptSpeed(() => free);
  const recommended = calls('/api/recommendations'), estimated = calls('/api/recommendations/estimate');
  free = 20;
  await pass(3100);
  await pass(100);
  expect([calls('/api/recommendations'), calls('/api/recommendations/estimate')]).toEqual([recommended + 1, estimated + 1]);
  free = 12;
  await pass(6000);
  expect([calls('/api/recommendations'), calls('/api/recommendations/estimate')]).toEqual([recommended + 1, estimated + 2]);
  await pass(12_000);
  expect(calls('/api/recommendations')).toBe(recommended + 2);
});

it('lets the verdict expire when live readings are missing or too old to trust', async () => {
  handlers['GET /api/host'] = () => liveHost(28, 64, { live_stale: true });
  const speed = await adoptSpeed();
  const recommended = calls('/api/recommendations');
  await pass(9000);
  expect(speed().textContent).toContain('要再核对');
  expect(calls('/api/recommendations')).toBe(recommended);
});

it('stops presenting a tier as adopted once a recompute changed what it contains, and keeps the tiers when that recompute fails', async () => {
  let free = 28, broken = false;
  handlers['GET /api/host'] = () => liveHost(free);
  await adoptSpeed(() => free);
  const recommend = handlers['POST /api/recommendations'];
  handlers['POST /api/recommendations'] = req => {
    if (broken) throw new Error('llama-fit-params 超时');
    const next = recommend(req) as RecommendationResponse;
    return { ...next, tiers: next.tiers.map(tier => (tier.id === 'speed' ? { ...tier, args: [{ flag: '--ctx-size', value: '4096' }] } : tier)) };
  };
  const speed = () => document.querySelector('[data-tier-id="speed"]')!;
  expect(speed().textContent).not.toContain('当前参数和这一档不同');
  free = 20;
  await pass(3100);
  await pass(100);
  expect(speed().textContent).toContain('当前参数和这一档不同');

  const before = calls('/api/recommendations');
  broken = true;
  free = 12;
  for (let i = 0; i < 6; i++) await pass(3100);
  expect(calls('/api/recommendations')).toBe(before + 1);
  await pass(7000);
  expect(document.querySelectorAll('.tier-row')).toHaveLength(3);
  expect(screen.queryByText('llama-fit-params 超时')).toBeNull();
  expect(speed().textContent).toContain('要再核对');
});

const forwardWith = (models: { model_id: string; instance_id: string }[]) => ({
  config: { enabled: true, listen: '127.0.0.1:8000', tls_cert: '', tls_key: '', key_file: '' }, default_key_file: '', suggested_listen: '127.0.0.1:8000', service: 'running', service_reason: '', status: null, applied: true, outdated: false, models, adopt: null,
});

it('模型标识跟着服务名变，被占时先留空，跑起来以后换过来', async () => {
  const owner = makeInstanceInfo({ Name: 'chatbot' } as InstanceConfig, 'running');
  owner.instance.ID = 'inst-old';
  let created: { config: InstanceConfig; model_ids: string[] } | undefined, moved: unknown;
  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['GET /api/forward'] = () => forwardWith([{ model_id: 'chat', instance_id: 'inst-old' }]);
  handlers['GET /api/instances'] = () => ({ instances: [owner] });
  handlers['POST /api/instances'] = ({ body }) => { created = body as typeof created; return makeInstanceInfo(created!.config, 'running'); };
  handlers['PUT /api/instances/inst-new/models'] = ({ body }) => { moved = body; return { model_ids: ['chat'] }; };
  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await openForm();
  const id = () => screen.getByLabelText('模型标识，选填') as HTMLInputElement;
  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'chat' } });
  expect(id().value).toBe('chat');
  expect(await screen.findByText('现在归 chatbot，先留空，启动成功后可以换过来。')).toBeTruthy();
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });
  fireEvent.click(submitButton());
  expect(created).toBeUndefined();
  fireEvent.click(screen.getByRole('button', { name: '留空' }));
  expect(id().value).toBe('');
  expect(screen.getByText('只能用直连地址调用，之后随时能加。')).toBeTruthy();
  fireEvent.click(submitButton());
  await screen.findByText(/已经可以用了/);
  expect(created!.model_ids).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: '把 chat 换过来' }));
  fireEvent.click(within(await screen.findByRole('dialog', { name: '把 chat 换给 chat？' })).getByRole('button', { name: '确认换过来' }));
  await waitFor(() => expect(moved).toEqual({ model_ids: ['chat'], base_model_ids: [], move: { chat: 'inst-old' } }));
  await waitFor(() => expect(screen.queryByRole('button', { name: '把 chat 换过来' })).toBeNull());
});

it('刚开启就发现端口被占时，在原处换个端口再启动', async () => {
  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/instances'] = ({ body }) => makeInstanceInfo((body as { config: InstanceConfig }).config, 'failed', { port_in_use: true });
  handlers['POST /api/instances/inst-new/port'] = () => makeInstanceInfo({ Name: 'one', FrameworkVersionID: 'fw-llama', ModelPath: '/srv/models/qwen3.gguf', ListenHost: '127.0.0.1', ListenPort: 18001, RestartPolicy: defaultRestartPolicy('llama.cpp') } as InstanceConfig, 'running');
  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await openForm();
  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'one' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });
  fireEvent.click(submitButton());
  expect(await screen.findByText('18000 正被别的进程使用。换端口会存成新修订，从统一端口调用的不受影响。')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '换个端口并启动' }));
  expect(await screen.findByText('127.0.0.1:18001')).toBeTruthy();
});

it('启动失败后另开一个：重新分端口，标识跟新服务名走，换端口不冲掉没存的改动', async () => {
  const sent: { config: InstanceConfig; model_ids: string[] }[] = [];
  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/instances'] = ({ body }) => { sent.push(body as typeof sent[0]); return makeInstanceInfo({ ...sent.at(-1)!.config, ListenPort: 18000 }, 'failed', { port_in_use: true }); };
  handlers['POST /api/instances/inst-new/port'] = () => makeInstanceInfo({ ...sent.at(-1)!.config, ListenPort: 18001 }, 'failed', { port_in_use: true });
  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await openForm();
  const name = () => screen.getByLabelText('生产实例名称') as HTMLInputElement;
  fireEvent.input(name(), { target: { value: 'one' } });
  fireEvent.input(screen.getByLabelText('模型标识，选填'), { target: { value: 'custom' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });
  fireEvent.click(submitButton());
  await screen.findByRole('button', { name: '换个端口并启动' });
  expect(sent[0]).toMatchObject({ config: { ListenHost: '127.0.0.1', ListenPort: 0 }, model_ids: ['custom'] });

  fireEvent.input(name(), { target: { value: 'two' } });
  fireEvent.click(screen.getByRole('button', { name: '换个端口并启动' }));
  await screen.findByText(/^18001 正被别的进程使用/);
  expect(name().value).toBe('two');
  fireEvent.click(screen.getByRole('button', { name: '另开一个生产实例' }));
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1]).toMatchObject({ config: { Name: 'two', ListenHost: '127.0.0.1', ListenPort: 0 }, model_ids: ['two'] });
});

it('手填地址启动失败后改回自动选端口，就不再用原来的地址', async () => {
  let saved: InstanceConfig | undefined;
  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });
  handlers['POST /api/instances'] = ({ body }) => makeInstanceInfo((body as { config: InstanceConfig }).config, 'failed');
  handlers['PUT /api/instances/inst-new'] = ({ body }) => { saved = (body as { config: InstanceConfig }).config; return makeInstanceInfo({ ...saved, ListenPort: 18005 }, 'starting').instance; };
  handlers['POST /api/instances/inst-new/start'] = () => makeInstanceInfo(saved!, 'starting').status;
  render(<LaunchPage initialFramework="llama.cpp" initialVersionId="fw-llama" />);
  await openForm();
  fireEvent.input(screen.getByLabelText('生产实例名称'), { target: { value: 'one' } });
  fireEvent.input(screen.getByLabelText('模型权重路径'), { target: { value: '/srv/models/qwen3.gguf' } });
  const auto = () => screen.getByLabelText('自动选一个端口，只在本机可用');
  fireEvent.click(auto());
  fireEvent.input(screen.getByLabelText('监听地址'), { target: { value: '192.168.1.3' } });
  fireEvent.input(screen.getByLabelText('监听端口'), { target: { value: '8201' } });
  fireEvent.click(submitButton());
  await screen.findByRole('button', { name: '另开一个生产实例' });
  fireEvent.click(auto());
  fireEvent.click(await screen.findByRole('button', { name: '保存修改并重试' }));
  await waitFor(() => expect(saved).toMatchObject({ ListenHost: '127.0.0.1', ListenPort: 0 }));
});

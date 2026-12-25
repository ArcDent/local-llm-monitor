import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FrameworkProvider, FrameworkVersion, HostSnapshot, RefreshDiff, RemoteStatus } from '../../src/api/types';
import { login, logout, session } from '../../src/auth/session';
import { hiddenCharts, saveChartPreferences } from '../../src/charts/preferences';
import { App } from '../../src/App';
import { hold } from '../../src/components/leaveGuard';
import { FrameworksPage } from '../../src/pages/frameworks/FrameworksPage';
import { applyGpuPrefsToHost, SettingsPage } from '../../src/pages/settings/SettingsPage';

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

const sampleFramework: FrameworkVersion = {
  id: 'fw-1',
  framework: 'llama.cpp',
  binary_path: '/opt/llama-b12977/llama-server',
  lib_paths: ['/usr/local/cuda/lib64'],
  binary_digest: 'sha-1',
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
      common: true,
      description: '上下文长度',
    },
  },
  unknown_flags: [
    { flag: '--experimental-foo', remote_editable: false, description: 'Experimental option from help' },
  ],
  probe_status: 'ready',
  probe_error: '',
  created_at: 1800000000000,
  updated_at: 1800000000000,
};

const nvidiaHost: HostSnapshot = {
  ProbedAt: '2026-12-14T03:00:00Z',
  CPU: {
    Model: 'Intel Core i9-13900H',
    PhysicalCores: 14,
    LogicalThreads: 20,
    PCores: 6,
    ECores: 8,
    AVX2: true,
    AVX512: false,
    AMX: false,
    NUMANodes: 1,
  },
  Memory: {
    TotalBytes: 62 * GiB,
    AvailableBytes: 40 * GiB,
    CachedBytes: 10 * GiB,
    SwapTotalBytes: 39 * GiB,
    SwapUsedBytes: 2 * GiB,
  },
  GPUs: [
    {
      Index: 0,
      Vendor: 'NVIDIA',
      Name: 'RTX 4080 Laptop',
      DriverVersion: '615.78',
      ComputeCap: '8.9',
      TotalVRAMBytes: 12 * GiB,
      UsedVRAMBytes: 8 * GiB,
      FreeVRAMBytes: 4 * GiB,
      UtilizationPct: 35,
      PowerWatts: 62,
      TempC: 58,
      TelemetrySupported: true,
      UnsupportedReason: '',
      Processes: [
        { PID: 1001, Name: 'llama-server', Type: 'C', UsedVRAMBytes: 7 * GiB },
        { PID: 1002, Name: 'gnome-shell', Type: 'G', UsedVRAMBytes: 350 * MiB },
      ],
    },
  ],
  HasAvailableNVIDIA: true,
  GPUStatusNote: '',
  System: {
    Distro: 'Fedora Linux 42',
    Kernel: '6.14.0',
    SystemdUserAvailable: true,
    LingerEnabled: true,
    IsWSL2: false,
    Warnings: null,
  },
};

const degradedHost: HostSnapshot = {
  ...nvidiaHost,
  ProbedAt: '2026-12-14T03:05:00Z',
  HasAvailableNVIDIA: false,
  GPUStatusNote: '没有检测到可用的 NVIDIA 显卡，显存和 GPU 相关数据不可用',
  GPUs: [
    {
      Index: 0,
      Vendor: 'AMD',
      Name: 'Radeon RX 7900 XTX',
      DriverVersion: '',
      ComputeCap: '',
      TotalVRAMBytes: 0,
      UsedVRAMBytes: 0,
      FreeVRAMBytes: 0,
      UtilizationPct: null,
      PowerWatts: null,
      TempC: null,
      TelemetrySupported: false,
      UnsupportedReason: 'AMD 显卡的数据采集将在后续版本支持，显存和 GPU 相关数据不可用',
      Processes: null,
    },
  ],
  System: {
    Distro: 'Ubuntu 24.04',
    Kernel: '5.15.167-microsoft-standard-WSL2',
    SystemdUserAvailable: true,
    LingerEnabled: false,
    IsWSL2: true,
    Warnings: [
      'linger 未开启，注销后用户服务会停止；运行 loginctl enable-linger dev 开启',
      'WSL2 暂不支持逐进程显存和 GPU 利用率，这两项数据不可用，完整支持将在后续版本补齐',
    ],
  },
};

const baseRemote: RemoteStatus = {
  status: 'disabled',
  config: {
    enabled: false,
    listen: '100.64.0.10:8765',
    allowed_hosts: ['arc.tailnet.ts.net'],
    tls_cert: '',
    tls_key: '',
  },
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
  const out = await fn({ method, path: url.pathname, body });
  const res = typeof out === 'object' && out !== null && 'body' in out && 'status' in out
    ? (out as HandlerResult)
    : { status: 200, body: out };
  return Response.json(res.body, {
    status: res.status ?? 200,
    headers: { 'X-Next-CSRF-Token': `csrf-${requests.length}` },
  });
});

class FakeEventSource {
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  close = vi.fn();
  constructor(readonly url: string) {}
}

const defaultProviders: FrameworkProvider[] = [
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

beforeEach(() => {
  requests = [];
  handlers = {
    'POST /api/auth/login': ({ body }) => {
      const tok = (body as { token?: string })?.token;
      if (tok === 'bad-token') {
        return { status: 401, body: { code: 'unauthorized', error: '令牌无效' } };
      }
      const scope = tok === 'remote-token' ? 'remote' : 'local';
      return { scope, session_token: `sess-${scope}`, csrf_token: 'csrf-0', expires_at: 2000000000000 };
    },
    'POST /api/auth/logout': () => ({ ok: true }),
    'POST /api/auth/sse-ticket': () => ({ ticket: 'sse-1', expires_at: 2000000000000 }),
    'GET /api/frameworks': () => ({ frameworks: [sampleFramework] }),
    'GET /api/frameworks/providers': () => ({ providers: defaultProviders }),
    'GET /api/frameworks/dir': () => ({ dir: '/data/frameworks', default_dir: '/data/frameworks', is_custom: false }),
    'GET /api/frameworks/downloads': () => ({ jobs: [] }),
    'GET /api/settings/dashboard-charts': () => ({ hidden: [] }),
    'GET /api/host': () => nvidiaHost,
    'GET /api/settings/remote': () => baseRemote,
    'GET /api/instances': () => ({ instances: [] }),
    'GET /api/takeover/services': () => ({ services: [] }),
    'GET /api/takeover/jobs': () => ({ jobs: [] }),
    'GET /api/telemetry/range': () => ({ StartTS: 1, EndTS: 2, StepMs: 2000, Series: null, Requests: null, Latency: null }),
    'GET /api/telemetry/breakdown': () => ({
      Memory: nvidiaHost.Memory,
      FreeMemoryBytes: 10 * GiB,
      OtherMemoryBytes: 2 * GiB,
      FreeVRAMBytes: 4 * GiB,
      OtherVRAMBytes: 1 * GiB,
      Instances: null,
    }),
  };
  vi.stubGlobal('fetch', fetchMock.mockClear());
  vi.stubGlobal('EventSource', FakeEventSource);
  history.replaceState(null, '', '/');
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

const versionRow = (name: string) => screen.findByRole('group', { name });
/** 从某个版本的更多菜单里选一项。 */
async function pick(name: string, item: RegExp) {
  const button = within(await versionRow(name)).getByRole('button', { name: `${name} 的更多操作` });
  await waitFor(() => expect(button.hasAttribute('disabled')).toBe(false));
  fireEvent.click(button);
  fireEvent.click(screen.getByRole('menuitem', { name: item }));
}
/** 打开「获取新版本」面板并换到某个标签。 */
function acquire(tab?: string) {
  const open = screen.queryByRole('button', { name: '获取新版本' });
  if (open) fireEvent.click(open);
  if (tab) fireEvent.click(screen.getByRole('tab', { name: tab }));
  return within(screen.getByRole('region', { name: '获取新版本' }));
}

const openSection = (name: string) => fireEvent.click(within(screen.getByRole('navigation', { name: '设置分区' })).getByRole('link', { name }));
/** 展开一张显卡的详情，返回这一行。 */
async function openGpu(label: string) {
  const row = await screen.findByRole('group', { name: label });
  fireEvent.click(within(row).getByRole('button', { name: /^展开/ }));
  return row;
}

it('manages framework registration errors, unknown flags, refresh diff with affected instances, and in-use delete rejection', async () => {
  await login('local-token');
  let registerAttempt = 0;
  handlers['POST /api/frameworks'] = ({ body }) => {
    registerAttempt++;
    const payload = body as { binary_path: string; lib_paths: string[] };
    if (registerAttempt === 1) {
      return {
        status: 400,
        body: { code: 'operation_failed', error: 'error while loading shared libraries: libcuda.so.1: cannot open shared object file' },
      };
    }
    return {
      ...sampleFramework,
      id: 'fw-2',
      version: 'b13000',
      binary_path: payload.binary_path,
      lib_paths: payload.lib_paths,
    };
  };
  handlers['POST /api/frameworks/fw-1/refresh'] = (): RefreshDiff => ({
    changed: true,
    version: { ...sampleFramework, version: 'b12999' },
    added_flags: ['--new-fit'],
    removed_flags: ['--old-cache'],
    affected_instances: ['chatbot'],
  });
  handlers['DELETE /api/frameworks/fw-1'] = () => ({
    status: 400,
    body: { code: 'operation_failed', error: '框架版本仍被实例使用，不能删除：chatbot' },
  });

  render(<FrameworksPage />);
  await pick('llama.cpp b12977', /查看参数目录/);
  expect(screen.getByText('上下文长度')).toBeTruthy();
  expect(screen.queryByText('--experimental-foo')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '展开未知参数（1）' }));
  expect(screen.getByText('--experimental-foo')).toBeTruthy();
  expect(screen.getByText('未知参数')).toBeTruthy();
  expect(screen.getByText(/Experimental option from help/)).toBeTruthy();

  // First register fails due to missing shared library -> shows stderr + lib path hint.
  const panel = acquire('手工登记');
  fireEvent.input(panel.getByLabelText('程序路径'), { target: { value: '/opt/llama-b13000/llama-server' } });
  fireEvent.click(panel.getByRole('button', { name: '登记' }));
  await screen.findByText(/libcuda\.so\.1/);
  expect(screen.getByText(/附加动态库目录」再试/)).toBeTruthy();

  // Retry with lib_paths succeeds.
  fireEvent.input(panel.getByLabelText(/附加动态库目录/), { target: { value: '/usr/local/cuda/lib64, /opt/lib' } });
  fireEvent.click(panel.getByRole('button', { name: '登记' }));
  await screen.findByText('已登记 llama.cpp b13000。');
  const regCalls = requests.filter(r => r.method === 'POST' && r.path === '/api/frameworks');
  expect(regCalls[1].body).toEqual({
    binary_path: '/opt/llama-b13000/llama-server',
    lib_paths: ['/usr/local/cuda/lib64', '/opt/lib'],
  });

  // Refresh probe displays added/removed flags and affected instances warning.
  await waitFor(() => expect(requests.filter(r => r.method === 'GET' && r.path === '/api/frameworks').length).toBeGreaterThan(1));
  await pick('llama.cpp b12977', /刷新探测/);
  await screen.findByText('--new-fit');
  expect(screen.getByText('--old-cache')).toBeTruthy();
  expect(fetchMock.mock.calls.some(([path]) => path === '/api/frameworks/fw-1/refresh?force=1')).toBe(true);
  expect(screen.getByText('chatbot')).toBeTruthy();
  expect(screen.getByText(/下次启动前要先改，正在运行的不受影响/)).toBeTruthy();

  // Deleting asks once more; an in-use framework displays the backend rejection listing instances.
  await pick('llama.cpp b12977', /删除登记/);
  expect(screen.getByText('只移除登记，本机文件保留')).toBeTruthy();
  expect(document.activeElement?.textContent).toBe('取消');
  expect(requests.some(r => r.method === 'DELETE')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '确认删除登记' }));
  await screen.findByText('框架版本仍被实例使用，不能删除：chatbot');
});

it('reloads a failed probe and clears its previous diff without losing the error', async () => {
  await login('local-token');
  handlers['POST /api/frameworks/fw-1/refresh'] = () => ({ version: sampleFramework, changed: true, added_flags: ['--added'] });
  render(<FrameworksPage />);
  await pick('llama.cpp b12977', /刷新探测/);
  await screen.findByText('--added');
  handlers['POST /api/frameworks/fw-1/refresh'] = () => ({ status: 400, body: { code: 'probe_failed', error: '无法读取帮助信息' } });
  handlers['GET /api/frameworks'] = () => ({ frameworks: [{ ...sampleFramework, probe_status: 'failed', probe_error: '程序不可用' }] });
  await pick('llama.cpp b12977', /刷新探测/);
  await screen.findByText('探测失败');
  expect(screen.getByText('程序不可用')).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('无法读取帮助信息');
  expect(screen.queryByText('--added')).toBeNull();
});

it('keeps framework actions available remotely and searches hidden parameter groups by name or description', async () => {
  await login('remote-token');
  handlers['GET /api/frameworks'] = () => ({ frameworks: [{ ...sampleFramework, capabilities: {
    ...sampleFramework.capabilities,
    '--port': { ...sampleFramework.capabilities!['--ctx-size'], canonical: '--port', common: false, protected: true, description: '监听端口' },
  } }] });
  render(<FrameworksPage />);
  const row = await versionRow('llama.cpp b12977');
  expect(screen.queryByText(/仅限本机操作|仅本机可改/)).toBeNull();
  expect((acquire('手工登记').getByLabelText('程序路径') as HTMLInputElement).disabled).toBe(false);
  fireEvent.click(within(row).getByRole('button', { name: /更多操作/ }));
  expect(screen.getAllByRole('menuitem').map(item => item.hasAttribute('disabled'))).toEqual([false, false, false]);
  fireEvent.click(screen.getByRole('menuitem', { name: /查看参数目录/ }));
  expect(screen.queryByText('--port')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '展开其他已知参数（1）' }));
  expect(screen.getByText('受保护专用字段')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '收起其他已知参数（1）' }));
  const search = screen.getByRole('searchbox');
  fireEvent.input(search, { target: { value: '端口' } });
  expect(screen.getByText('--port')).toBeTruthy();
  expect(screen.queryByText('--ctx-size')).toBeNull();
  fireEvent.input(search, { target: { value: 'EXPERIMENTAL' } });
  expect(screen.getByText(/Experimental option from help/)).toBeTruthy();
  fireEvent.input(search, { target: { value: '' } });
  expect(screen.queryByText('--port')).toBeNull();
  expect(screen.queryByText('--experimental-foo')).toBeNull();
});

it('displays CPU, memory, NVIDIA processes, and updates on reprobe to no-NVIDIA, AMD, WSL2, and linger warnings', async () => {
  await login('local-token');
  handlers['POST /api/host/reprobe'] = () => degradedHost;

  render(<SettingsPage />);
  await screen.findByText(/Intel Core i9-13900H · 14 核 20 线程/);
  fireEvent.click(screen.getByRole('button', { name: '详情' }));
  expect(screen.getByText('6 性能核 / 8 能效核')).toBeTruthy();
  expect(screen.getByText(/AVX2 支持 · AVX-512 不支持/)).toBeTruthy();
  expect(screen.getByText(/不含 swap/)).toBeTruthy();
  const gpu = await openGpu('GPU 0 RTX 4080 Laptop');
  expect(within(gpu).getByText('llama-server')).toBeTruthy();
  expect(within(gpu).getByText('gnome-shell')).toBeTruthy();
  expect(within(gpu).getByText('计算进程')).toBeTruthy();
  expect(within(gpu).getByText('图形进程')).toBeTruthy();

  // Trigger manual reprobe -> degraded host snapshot.
  fireEvent.click(screen.getByRole('button', { name: '重新探测' }));
  await screen.findByText(/没有检测到可用的 NVIDIA 显卡/);
  expect(screen.getByText(/其他功能照常使用/)).toBeTruthy();
  expect(screen.getByText('Radeon RX 7900 XTX')).toBeTruthy();
  expect(screen.getByText(/AMD 显卡的数据采集将在后续版本支持/)).toBeTruthy();
  expect(screen.getByText(/WSL2 暂不支持逐进程显存和 GPU 利用率/)).toBeTruthy();
  expect(screen.getByText(/linger 未开启/)).toBeTruthy();
});

it('handles remote access config errors and local token reset without displaying any secret token', async () => {
  await login('local-token');
  handlers['POST /api/settings/remote'] = ({ body }) => {
    const cfg = body as RemoteStatus['config'];
    if (cfg.listen.startsWith('192.168.') && !cfg.tls_cert) {
      return { status: 400, body: { code: 'tls_required', error: '这个地址的流量不加密，需要先配 TLS 证书' } };
    }
    return { status: 'listening', config: cfg };
  };
  handlers['POST /api/settings/tokens/remote/reset'] = () => ({ ok: true });

  const { container } = render(<SettingsPage />);
  await screen.findByDisplayValue('100.64.0.10:8765');

  // Duplicate session identity badge is removed from SettingsPage header (carried by topbar capsule).
  expect(screen.queryByText(/当前会话身份/)).toBeNull();
  expect(screen.queryByRole('region', { name: '会话身份与权限边界' })).toBeNull();

  // 恢复命令收在「断开后怎么恢复」里，不铺在页面上。
  expect(container.textContent).not.toContain('local-llm-monitor remote enable');
  openSection('远程访问');
  const helpBtn = screen.getByRole('button', { name: '断开后怎么恢复' });
  fireEvent.click(helpBtn);
  const help = await screen.findByRole('dialog', { name: '断开后怎么恢复' });
  expect(help.textContent).toContain('local-llm-monitor open');
  expect(help.textContent).toContain('local-llm-monitor remote enable');
  expect(help.textContent).not.toContain('密钥文件');
  fireEvent.click(helpBtn);
  const tokens = screen.getByRole('region', { name: '访问令牌' });
  expect(tokens.textContent).toContain('local-llm-monitor open');
  expect(tokens.textContent).toContain('local-llm-monitor remote reset-token');
  expect(tokens.textContent).not.toContain('密钥文件');
  // 没有改动时没有保存按钮。
  expect(screen.queryByRole('button', { name: '应用配置' })).toBeNull();

  // Enable LAN listen without TLS -> shows tls_required error.
  fireEvent.click(screen.getByLabelText('允许从其他设备打开'));
  fireEvent.input(screen.getByLabelText('监听地址'), { target: { value: '192.168.1.10:8765' } });
  expect(screen.getByRole('region', { name: '未保存的远程访问配置' }).textContent).toContain('开关、监听地址');
  fireEvent.click(screen.getByRole('button', { name: '应用配置' }));
  await screen.findByText('这个地址的流量不加密，需要先配 TLS 证书');

  // Switch to Tailscale address -> saves cleanly.
  fireEvent.input(screen.getByLabelText('监听地址'), { target: { value: '100.64.0.10:8765' } });
  fireEvent.click(screen.getByRole('button', { name: '应用配置' }));
  await screen.findByText('远程访问配置已保存。');
  expect(screen.queryByRole('button', { name: '应用配置' })).toBeNull();
  expect(screen.getByText(/监听中/)).toBeTruthy();

  // Reset remote token with confirmation and verify CLI guidance & no token secret displayed.
  fireEvent.click(screen.getByRole('button', { name: '重置远程访问令牌' }));
  const dialog = await screen.findByRole('dialog', { name: '确认重置远程访问令牌' });
  expect(dialog.textContent).toContain('新令牌不会在网页中展示');
  expect(dialog.textContent).toContain('local-llm-monitor remote reset-token');
  expect(dialog.textContent).not.toContain('密钥文件');
  fireEvent.click(within(dialog).getByRole('button', { name: '确认重置' }));
  await screen.findByText(/远程访问令牌已重置/);
  expect(requests.some(r => r.method === 'POST' && r.path === '/api/settings/tokens/remote/reset')).toBe(true);
  expect(container.textContent).not.toContain('local-token');
  expect(container.textContent).not.toContain('sess-local');
});

it('confirms remote listener changes or disabling access, and never repeats a disconnected write', async () => {
  await login('remote-token');
  handlers['GET /api/settings/remote'] = () => ({ status: 'listening', config: { ...baseRemote.config, enabled: true } });
  handlers['POST /api/settings/remote'] = () => { throw new TypeError('Failed to fetch'); };
  render(<SettingsPage />);
  await screen.findByText(/监听中/);
  expect(screen.queryByText(/当前会话身份/)).toBeNull();
  expect(screen.queryByRole('region', { name: '会话身份与权限边界' })).toBeNull();
  expect(screen.queryByText(/仅限本机/)).toBeNull();
  openSection('远程访问');
  for (const name of ['重置本机访问令牌', '重置远程访问令牌']) {
    expect(screen.getByRole('button', { name }).hasAttribute('disabled')).toBe(false);
  }
  const writes = () => requests.filter(r => r.method === 'POST' && r.path === '/api/settings/remote');
  const save = () => fireEvent.click(screen.getByRole('button', { name: '应用配置' }));
  const enabled = screen.getByLabelText('允许从其他设备打开') as HTMLInputElement;
  const listen = screen.getByLabelText('监听地址') as HTMLInputElement;
  expect(enabled.disabled || listen.disabled).toBe(false);
  fireEvent.click(enabled);
  save();
  const dialog = await screen.findByRole('dialog');
  expect(dialog.textContent).toContain('关闭远程访问');
  expect(dialog.textContent).toContain('local-llm-monitor remote enable');
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  fireEvent.click(enabled);
  fireEvent.input(listen, { target: { value: '100.64.0.10:8766' } });
  save();
  const changed = await screen.findByRole('dialog');
  expect(changed.textContent).toContain('当前远程连接可能断开');
  expect(changed.textContent).toContain('100.64.0.10:8766');
  expect(writes()).toHaveLength(0);
  fireEvent.click(within(changed).getByRole('button', { name: '应用配置' }));
  await screen.findByText(/配置可能已生效，连接已断开，请按新地址重新连接核实/);
  expect(screen.getByRole('alert').textContent).toContain('local-llm-monitor open');
  expect(screen.getByRole('alert').textContent).toContain('--allowed-host <主机名>');
  expect(writes()).toHaveLength(1);
  expect(writes()[0].body).toMatchObject({ enabled: true, listen: '100.64.0.10:8766' });
});

it('skips unchanged remote settings including reordered, mixed-case or repeated hosts', async () => {
  await login('remote-token');
  handlers['GET /api/settings/remote'] = () => ({ ...baseRemote, config: {
    ...baseRemote.config, allowed_hosts: ['z.example', 'a.example'],
  } });
  render(<SettingsPage />);
  await screen.findByDisplayValue(baseRemote.config.listen);
  openSection('远程访问');
  const hosts = screen.getByLabelText(/允许的 Host/);
  fireEvent.input(hosts, { target: { value: 'a.example' } });
  expect(screen.getByRole('button', { name: '应用配置' })).toBeTruthy();
  fireEvent.input(hosts, { target: { value: ' A.example , z.example\n  \n a.example ' } });
  expect(screen.queryByRole('button', { name: '应用配置' })).toBeNull();
  await act(async () => { fireEvent.submit(hosts.closest('form')!); });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(requests.filter(r => r.method === 'POST' && r.path === '/api/settings/remote')).toHaveLength(0);
});

it('never opens the remote settings and token confirmations together', async () => {
  await login('remote-token');
  render(<SettingsPage section="remote" />);
  await screen.findByDisplayValue(baseRemote.config.listen);
  fireEvent.click(screen.getByLabelText('允许从其他设备打开'));
  const reset = screen.getByRole('button', { name: '重置远程访问令牌', hidden: true });
  const save = screen.getByRole('button', { name: '应用配置', hidden: true });
  fireEvent.click(save);
  fireEvent.click(reset);
  expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('确认修改远程访问配置');
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  fireEvent.click(reset);
  fireEvent.submit(save.closest('form')!);
  expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('确认重置远程访问令牌');
});

it.each(['allowed-hosts', 'tls-cert', 'tls-key'])('confirms remote %s changes even at the same address', async field => {
  await login('remote-token');
  handlers['GET /api/settings/remote'] = () => ({ status: 'listening', config: {
    ...baseRemote.config, enabled: true, tls_cert: '/tls/cert', tls_key: '/tls/key',
  } });
  const { container } = render(<SettingsPage section="remote" />);
  await screen.findByText(/监听中/);
  fireEvent.input(container.querySelector(`#remote-${field}`)!, { target: { value: field === 'allowed-hosts' ? 'new.example' : '/tls/new' } });
  fireEvent.click(screen.getByRole('button', { name: '应用配置' }));
  const dialog = screen.getByRole('dialog');
  expect(dialog.textContent).toContain('local-llm-monitor open');
  expect(dialog.textContent).toContain('local-llm-monitor remote enable --listen <IP:端口>');
  expect(dialog.textContent).toContain('--allowed-host <主机名>');
  expect(dialog.textContent).toMatch(/--tls-cert.*--tls-key/);
  expect(requests.some(r => r.method === 'POST' && r.path === '/api/settings/remote')).toBe(false);
});

it('focuses cancel, cycles Tab inside the confirmation, and returns focus on Escape or cancel', async () => {
  await login('remote-token');
  render(<SettingsPage section="remote" />);
  await screen.findByDisplayValue(baseRemote.config.listen);
  const reset = screen.getByRole('button', { name: '重置远程访问令牌' });
  reset.focus();
  fireEvent.click(reset);
  const dialog = within(screen.getByRole('dialog'));
  const cancel = dialog.getByRole('button', { name: '取消' });
  const confirm = dialog.getByRole('button', { name: '确认重置' });
  expect(document.activeElement).toBe(cancel);
  fireEvent.keyDown(cancel, { key: 'Tab', shiftKey: true });
  expect(document.activeElement).toBe(confirm);
  fireEvent.keyDown(confirm, { key: 'Tab' });
  expect(document.activeElement).toBe(cancel);
  reset.focus();
  expect(document.activeElement).toBe(cancel);
  fireEvent.keyDown(cancel, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(reset);
  fireEvent.click(reset);
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(document.activeElement).toBe(reset);
  expect(requests.some(r => r.path.endsWith('/reset'))).toBe(false);
});

it('makes the closing confirmation inert and ignores clicks on the cancelled action', async () => {
  await login('remote-token');
  render(<SettingsPage section="remote" />);
  await screen.findByDisplayValue(baseRemote.config.listen);
  fireEvent.input(screen.getByLabelText('监听地址'), { target: { value: '100.64.0.10:8766' } });
  fireEvent.click(screen.getByRole('button', { name: '应用配置' }));
  const dialog = screen.getByRole('dialog');
  const backdrop = dialog.parentElement!;
  // jsdom 没有动画接口，补一个才会走收起的过程。
  Object.defineProperty(Element.prototype, 'animate', { configurable: true, value: () => ({ cancel() {}, finish() {}, finished: Promise.resolve() }) });
  const confirm = within(dialog).getByRole('button', { name: '应用配置' });
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  expect(confirm.isConnected).toBe(true);
  expect(backdrop.getAttribute('aria-hidden')).toBe('true');
  expect(backdrop.hasAttribute('inert')).toBe(true);
  expect(backdrop.inert).toBe(true);
  await act(async () => { fireEvent.click(confirm); });
  delete (Element.prototype as Partial<Element>).animate;
  expect(requests.some(r => r.method === 'POST' && r.path === '/api/settings/remote')).toBe(false);
});

it('warns a remote user before resetting their own token, then clears the session without displaying a replacement', async () => {
  await login('remote-token');
  handlers['POST /api/settings/tokens/remote/reset'] = () => ({ ok: true });
  render(<SettingsPage section="tokens" />);
  fireEvent.click(screen.getByRole('button', { name: '重置远程访问令牌' }));
  const modal = await screen.findByRole('dialog');
  expect(modal.textContent).toContain('立即断开当前远程会话');
  expect(modal.textContent).toContain('local-llm-monitor remote reset-token');
  expect(requests.some(r => r.path.endsWith('/reset'))).toBe(false);
  fireEvent.click(within(modal).getByRole('button', { name: '确认重置' }));
  await waitFor(() => expect(session.value).toBeNull());
  expect(requests.filter(r => r.path.endsWith('/reset'))).toHaveLength(1);
  expect(localStorage.length).toBe(0);
});

it('saves the grouped chart selection and restores the default by sending an empty hidden list', async () => {
  await login('remote-token');
  handlers['GET /api/settings/dashboard-charts'] = () => ({ hidden: ['ttft'] });
  handlers['PUT /api/settings/dashboard-charts'] = ({ body }) => body;
  render(<SettingsPage />);
  openSection('看板显示');
  const card = within(screen.getByRole('region', { name: '看板显示' }));
  const latency = await card.findByRole('group', { name: '延迟' });
  expect(card.getAllByRole('group')).toHaveLength(4);
  expect(card.getAllByRole('switch')).toHaveLength(13);
  expect(within(latency).getByRole('switch', { name: '显示首 token 延迟' }).getAttribute('aria-checked')).toBe('false');
  // 拨动即生效，提示条可以撤销。
  fireEvent.click(within(latency).getByRole('switch', { name: '显示token 间隔' }));
  await screen.findByText('看板不再显示token 间隔。');
  fireEvent.click(screen.getByRole('button', { name: '撤销' }));
  await screen.findByText('图表设置已保存');
  expect(within(latency).getByRole('switch', { name: '显示token 间隔' }).getAttribute('aria-checked')).toBe('true');
  fireEvent.click(card.getByRole('button', { name: '全部显示' }));
  await screen.findByText('全部图表都会显示。');
  expect(card.getAllByRole('switch', { checked: true })).toHaveLength(13);
  expect(card.queryByRole('button', { name: '全部显示' })).toBeNull();
  expect(requests.filter(r => r.method === 'PUT').map(r => r.body)).toEqual([{ hidden: ['ttft', 'itl'] }, { hidden: ['ttft'] }, { hidden: [] }]);
});

it('reads chart settings once after a lost save response without retrying the write', async () => {
  await login('local-token');
  let finishRead!: (value: { hidden: string[] }) => void;
  handlers['PUT /api/settings/dashboard-charts'] = () => { throw new TypeError('Lost response'); };
  handlers['GET /api/settings/dashboard-charts'] = () => new Promise(resolve => { finishRead = resolve; });
  await expect(saveChartPreferences(['ttft'])).rejects.toMatchObject({ status: 0 });
  expect(hiddenCharts.value).toEqual([]);
  expect(requests.filter(r => r.path === '/api/settings/dashboard-charts').map(r => r.method)).toEqual(['PUT', 'GET']);
  finishRead({ hidden: ['ttft'] });
  await waitFor(() => expect(hiddenCharts.value).toEqual(['ttft']));
});

it('rolls back a rejected chart selection without a reconciliation request', async () => {
  await login('local-token');
  handlers['PUT /api/settings/dashboard-charts'] = () => ({ status: 400, body: { error: '图表无效' } });
  await expect(saveChartPreferences(['ttft'])).rejects.toMatchObject({ status: 400 });
  expect(hiddenCharts.value).toEqual([]);
  expect(requests.filter(r => r.path === '/api/settings/dashboard-charts').map(r => r.method)).toEqual(['PUT']);
});

it('keeps the chart selection when returning to the dashboard before the save finishes', async () => {
  await login('local-token');
  let resolveOld!: () => void, finishSave!: () => void;
  const staleRead = new Promise<void>(resolve => { resolveOld = resolve; });
  const saving = new Promise<void>(resolve => { finishSave = resolve; });
  let reads = 0;
  handlers['GET /api/settings/dashboard-charts'] = async () => {
    if (++reads === 1) await staleRead;
    return { hidden: [] };
  };
  handlers['PUT /api/settings/dashboard-charts'] = async ({ body }) => { await saving; return body; };
  handlers['GET /api/instances'] = () => ({ instances: [{ instance: { ID: 'i1', Config: { Name: 'chatbot', FrameworkVersionID: 'fw-1', ModelPath: '/models/q.gguf' } }, status: { State: 'stopped' } }] });
  render(<App />);
  const speed = () => document.querySelector('.small-wrap[data-key="generation_speed"]');
  await waitFor(() => expect(speed()).toBeTruthy());
  fireEvent.click(screen.getByRole('link', { name: '本机与设置' }));
  await screen.findByRole('heading', { name: '本机与设置' });
  openSection('看板显示');
  fireEvent.click(await screen.findByRole('switch', { name: '显示生成吞吐' }));
  fireEvent.click(screen.getByRole('link', { name: '看板' }));
  await waitFor(() => expect(document.querySelector('.small-wrap[data-key="prompt_throughput"]')).toBeTruthy());
  vi.useFakeTimers();
  await act(async () => { resolveOld(); await vi.advanceTimersByTimeAsync(0); });
  expect(speed()).toBeNull();
  await act(async () => { finishSave(); await vi.advanceTimersByTimeAsync(0); });
  expect(requests.filter(r => r.method === 'PUT').map(r => r.body)).toEqual([{ hidden: ['generation_throughput'] }]);
  expect(speed()).toBeNull();
  expect(reads).toBe(2);
});

it('handles App login, top-bar navigation, theme selection, logout, and never touches document.cookie', async () => {
  const getCookie = vi.spyOn(Document.prototype, 'cookie', 'get');
  const setCookie = vi.spyOn(Document.prototype, 'cookie', 'set');

  const { container } = render(<App />);
  await screen.findByText('登录管理界面');
  expect(container.textContent).toContain('local-llm-monitor');
  expect(container.textContent).toContain('local-llm-monitor open');

  // Wrong token shows error.
  fireEvent.input(screen.getByLabelText('访问令牌'), { target: { value: 'bad-token' } });
  fireEvent.click(screen.getByRole('button', { name: '登录' }));
  await screen.findByText('令牌无效');

  // Valid token signs in and opens dashboard inside app shell.
  fireEvent.input(screen.getByLabelText('访问令牌'), { target: { value: 'local-token' } });
  fireEvent.click(screen.getByRole('button', { name: '登录' }));
  const nav = await screen.findByRole('navigation', { name: '主导航' });
  expect(container.textContent).toContain('local-llm-monitor');
  expect(screen.getByRole('button', { name: '本机会话菜单' })).toBeTruthy();
  const route = () => container.querySelector('.route-content')?.getAttribute('data-route');
  expect(route()).toBe('dashboard');
  expect([...within(nav).getAllByRole('link')].map(el => el.getAttribute('href'))).toEqual([
    '/', '/launch', '/takeover', '/frameworks', '/settings',
  ]);
  fireEvent.click(within(nav).getByRole('link', { name: '开启生产' }));
  await screen.findByRole('heading', { name: '开启生产' });
  expect(window.location.pathname).toBe('/launch');
  expect(route()).toBe('launch');
  expect(within(nav).getByRole('link', { name: '开启生产' }).getAttribute('aria-current')).toBe('page');

  fireEvent.click(within(nav).getByRole('link', { name: '接管' }));
  await screen.findByRole('heading', { name: '接管' });
  expect(window.location.pathname).toBe('/takeover');
  expect(route()).toBe('takeover');

  fireEvent.click(within(nav).getByRole('link', { name: '框架版本' }));
  await screen.findByRole('heading', { name: '框架版本' });
  expect(window.location.pathname).toBe('/frameworks');

  fireEvent.click(within(nav).getByRole('link', { name: '本机与设置' }));
  await screen.findByRole('heading', { name: '本机与设置' });
  expect(window.location.pathname).toBe('/settings');

  fireEvent.click(within(nav).getByRole('link', { name: '看板' }));
  expect(route()).toBe('dashboard');
  history.pushState(null, '', '/instances/inst-1');
  fireEvent(window, new PopStateEvent('popstate'));
  expect(route()).toBe('detail');
  // 详情属于看板，但不算停在看板上。
  expect(within(nav).queryByRole('link', { current: 'page' })).toBeNull();
  expect(within(nav).getByRole('link', { name: '看板' }).getAttribute('data-section-active')).toBe('true');
  fireEvent.click(within(nav).getByRole('link', { name: '看板' }));
  expect(route()).toBe('dashboard');

  // Logout returns to login screen.
  fireEvent.click(screen.getByRole('button', { name: '本机会话菜单' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '退出登录' }));
  await screen.findByText('登录管理界面');
  expect(requests.some(r => r.method === 'POST' && r.path === '/api/auth/logout')).toBe(true);

  expect(getCookie).not.toHaveBeenCalled();
  expect(setCookie).not.toHaveBeenCalled();
});

it('shows the registered-list failure instead of an empty list, and retries independently of registration', async () => {
  await login('local-token');
  handlers['GET /api/frameworks'] = () => { throw new TypeError('Failed to fetch'); };
  render(<FrameworksPage />);
  const registered = within(screen.getByRole('region', { name: '已登记的框架版本' }));
  expect(registered.getByText('正在加载数据')).toBeTruthy();
  expect(screen.queryByText(/本机还没有登记框架版本/)).toBeNull();
  const alert = await registered.findByRole('alert');
  expect(alert.textContent).toContain('无法连接服务端');
  expect(alert.textContent).toContain('Failed to fetch');
  expect(screen.queryByText(/本机还没有登记框架版本/)).toBeNull();
  const panel = acquire('手工登记');
  fireEvent.input(panel.getByLabelText('程序路径'), { target: { value: '/opt/llama-server' } });
  handlers['GET /api/frameworks'] = () => ({ frameworks: [] });
  fireEvent.click(registered.getByRole('button', { name: '重试' }));
  await screen.findByText(/本机还没有登记框架版本/);
  expect(registered.queryByRole('alert')).toBeNull();
  // 一个版本都没有时面板保持打开，填到一半的内容还在。
  expect((panel.getByLabelText('程序路径') as HTMLInputElement).value).toBe('/opt/llama-server');
});

it('refreshes the framework list on scan and matches different symlinks by real path', async () => {
  await login('local-token');
  handlers['GET /api/frameworks'] = () => ({ frameworks: [] });
  render(<FrameworksPage />);
  await screen.findByText(/本机还没有登记框架版本/);
  const real_path = '/data/llama-server';
  handlers['GET /api/frameworks'] = () => ({ frameworks: [{ ...sampleFramework, real_path }] });
  handlers['GET /api/frameworks/discover'] = () => ({ candidates: [
    { binary_path: '/usr/bin/llama-server', real_path, sources: ['path'], registered: false },
  ] });
  fireEvent.click(acquire('扫描本机').getByRole('button', { name: /扫描$/ }));
  await screen.findByText('/usr/bin/llama-server');
  expect(screen.getByText('已登记 b12977')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '登记' })).toBeNull();
});

it('keeps the scan registration when the registered framework list is unavailable', async () => {
  await login('local-token');
  handlers['GET /api/frameworks'] = () => { throw new TypeError('List unavailable'); };
  handlers['GET /api/frameworks/discover'] = () => ({ candidates: [
    { binary_path: '/usr/bin/llama-server', real_path: '/data/llama-server', sources: ['path'],
      registered: true, registered_id: 'fw-1', registered_version: 'b12977' },
  ] });
  render(<FrameworksPage />);
  await screen.findByText(/List unavailable/);
  fireEvent.click(acquire('扫描本机').getByRole('button', { name: /扫描$/ }));
  await screen.findByText('/usr/bin/llama-server');
  expect(screen.getByText('已登记 b12977')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '登记' })).toBeNull();
});

it('changes and resets the framework directory, scans without registering, then retries just the failed candidate', async () => {
  await login('remote-token');
  handlers['PUT /api/frameworks/dir'] = ({ body }) => {
    const { dir } = body as { dir: string };
    return { dir: dir || '/data/frameworks', default_dir: '/data/frameworks', is_custom: !!dir };
  };
  handlers['GET /api/frameworks/discover'] = () => ({ truncated: true, candidates: [
    { binary_path: '/opt/test/llama-server', real_path: '/opt/test/llama-server', sources: ['running', 'path'],
      lib_paths: ['/opt/test/lib'], registered: false },
    { binary_path: '/usr/bin/llama-server', real_path: sampleFramework.binary_path, sources: ['common_dir', 'framework_dir'],
      lib_paths: null, registered: true, registered_version: 'b12977' },
  ] });
  handlers['POST /api/frameworks'] = () => ({ status: 400, body: { code: 'probe_failed', error: '找不到 libcuda.so' } });
  render(<FrameworksPage />);
  acquire();
  fireEvent.click(await screen.findByRole('button', { name: /安装到.*\/data\/frameworks/ }));
  const input = screen.getByLabelText('框架目录') as HTMLInputElement;
  expect(input.value).toBe('/data/frameworks');
  expect(screen.getByRole('button', { name: '保存目录' }).hasAttribute('disabled')).toBe(true);
  fireEvent.input(input, { target: { value: '/opt/new' } });
  fireEvent.click(screen.getByRole('button', { name: '保存目录' }));
  fireEvent.click(await screen.findByRole('button', { name: /安装到.*\/opt\/new/ }));
  fireEvent.click(screen.getByRole('button', { name: '恢复默认' }));
  await screen.findByRole('button', { name: /安装到.*\/data\/frameworks/ });
  expect(requests.filter(r => r.method === 'PUT').map(r => r.body)).toEqual([{ dir: '/opt/new' }, { dir: '' }]);
  fireEvent.click(acquire('扫描本机').getByRole('button', { name: /扫描$/ }));
  await screen.findByText(/下面只是一部分/);
  expect(screen.getByText('运行中进程、PATH')).toBeTruthy();
  expect(screen.getByText('已登记 b12977')).toBeTruthy();
  const registerCalls = () => requests.filter(r => r.method === 'POST' && r.path === '/api/frameworks');
  expect(registerCalls()).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: '登记' }));
  await screen.findByText('找不到 libcuda.so');
  expect(registerCalls()[0].body).toEqual({ binary_path: '/opt/test/llama-server', lib_paths: ['/opt/test/lib'] });
  const added = { ...sampleFramework, id: 'fw-2', binary_path: '/opt/test/llama-server', version: 'b13001' };
  handlers['POST /api/frameworks'] = () => added;
  handlers['GET /api/frameworks'] = () => ({ frameworks: [sampleFramework, added] });
  fireEvent.input(screen.getByLabelText(/补上动态库目录/), { target: { value: '/opt/test/lib\n/usr/lib/cuda' } });
  fireEvent.click(screen.getByRole('button', { name: '重试登记' }));
  await screen.findByText('已登记 b13001');
  expect(registerCalls()[1].body).toEqual({ binary_path: '/opt/test/llama-server', lib_paths: ['/opt/test/lib', '/usr/lib/cuda'] });
  expect(requests.filter(r => r.method === 'GET' && r.path === '/api/frameworks')).toHaveLength(3);
  handlers['DELETE /api/frameworks/fw-1'] = () => ({ ok: true });
  handlers['GET /api/frameworks'] = () => ({ frameworks: [added] });
  await pick('llama.cpp b12977', /删除登记/);
  fireEvent.click(screen.getByRole('button', { name: '确认删除登记' }));
  await screen.findByRole('button', { name: '登记' });
  expect(screen.queryByText('已登记 b12977')).toBeNull();
  expect(screen.getByText('已登记 b13001')).toBeTruthy();
});

const download = {
  id: 'job/1', tag: 'b13001', asset_id: 32, asset_name: 'linux-cuda.zip', companion_asset_name: 'cudart.zip',
  target_dir: '/data/frameworks/b13001', state: 'downloading', stage_detail: '正在下载配套运行库',
  downloaded_bytes: 3 * MiB, total_bytes: 5 * MiB, main_sha256_ok: true, companion_sha256_ok: false,
};

it('reconciles a download completed on entry after the first framework list arrives, only once', async () => {
  await login('local-token');
  const added = { ...sampleFramework, id: 'fw-new', version: download.tag };
  let finishList!: (value: { frameworks: FrameworkVersion[] }) => void;
  const firstList = new Promise(resolve => { finishList = resolve; });
  let reads = 0;
  handlers['GET /api/frameworks'] = () => ++reads === 1 ? firstList : { frameworks: [sampleFramework, added] };
  handlers['GET /api/frameworks/downloads'] = () => ({
    jobs: [
      { ...download, state: 'done', framework_version_id: added.id, finished_at: Date.now() },
      { ...download, id: 'old', state: 'done', framework_version_id: 'deleted', finished_at: 1 },
      { ...download, id: 'known', state: 'done', framework_version_id: sampleFramework.id, finished_at: Date.now() },
    ],
    removed_version_ids: ['deleted'],
  });
  render(<FrameworksPage />);
  // 打开页面前就结束的任务收成一行。
  await screen.findByRole('button', { name: /以前的安装任务.*3 个/ });
  expect(reads).toBe(1);
  finishList({ frameworks: [sampleFramework] });
  await versionRow('llama.cpp b13001');
  const polls = () => requests.filter(r => r.path === '/api/frameworks/downloads').length;
  fireEvent(document, new Event('visibilitychange'));
  await waitFor(() => expect(polls()).toBe(2));
  expect(reads).toBe(2);
});

it('ignores a pending poll when cancellation also returns done for the same job', async () => {
  await login('local-token');
  handlers['GET /api/frameworks/downloads'] = () => ({ jobs: [download] });
  const done = { ...download, state: 'done', framework_version_id: 'fw-new', stage_detail: '取消前已登记' };
  handlers['DELETE /api/frameworks/downloads/job%2F1'] = () => done;
  vi.useFakeTimers();
  render(<FrameworksPage />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  let finishPoll!: () => void;
  handlers['GET /api/frameworks/downloads'] = () => new Promise(resolve => {
    finishPoll = () => resolve({ jobs: [{ ...done, stage_detail: '旧轮询结果' }] });
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '取消 llama.cpp b13001' }));
    finishPoll();
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(screen.getByText(/取消前已登记/)).toBeTruthy();
  expect(screen.queryByText(/旧轮询结果/)).toBeNull();
  handlers['GET /api/frameworks/downloads'] = () => ({ jobs: [done] });
  await act(async () => {
    fireEvent(document, new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(requests.filter(r => r.path === '/api/frameworks')).toHaveLength(2);
});

it('selects a recommended pair, blocks unavailable downloads and polls every 1.5 seconds until registration', async () => {
  await login('remote-token');
  const assets = [
    { id: 14, name: 'no-digest.zip', size: 1024, total_size: 1024, installable: false, unavailable_reason: '缺少官方摘要' },
    { id: 15, name: 'cpu.zip', size: 1024, total_size: 1024, installable: true },
    { id: 32, name: download.asset_name, size: 2 * MiB, backend: 'CUDA', recommended: true,
      recommend_reason: '匹配本机显卡', installable: true, total_size: 5 * MiB,
      companion_asset: { id: 33, name: download.companion_asset_name, size: 3 * MiB } },
  ];
  handlers['GET /api/frameworks/releases'] = () => ({ releases: [
    { tag: 'b13001', name: 'Preview', prerelease: true, assets }, { tag: 'b12999', assets: [] },
  ] });
  handlers['POST /api/frameworks/downloads'] = () => download;
  render(<FrameworksPage />);
  await versionRow('llama.cpp b12977');
  expect(fetchMock.mock.calls.some(([path]) => path === '/api/frameworks/releases')).toBe(false);
  // 面板一打开就读取可用版本，默认选好推荐的那个。
  acquire();
  const hint = await screen.findByText(/匹配本机显卡/);
  expect(screen.getByRole('option', { name: 'b13001 · 预发布' })).toBeTruthy();
  const select = screen.getByLabelText('下载包') as HTMLSelectElement;
  expect(select.value).toBe('32');
  expect(hint.textContent).toBe('匹配本机显卡，linux-cuda.zip 2 MiB，配套 cudart.zip 3 MiB，合计 5 MiB');
  const submit = screen.getByRole('button', { name: '安装 b13001' });
  fireEvent.change(select, { target: { value: '14' } });
  await screen.findByText('缺少官方摘要');
  expect(submit.hasAttribute('disabled')).toBe(true);
  fireEvent.change(select, { target: { value: '32' } });
  fireEvent.click(screen.getByRole('button', { name: '重新读取版本' }));
  await waitFor(() => expect(submit.hasAttribute('disabled')).toBe(false));
  expect(fetchMock.mock.calls.some(([path]) => path === '/api/frameworks/releases?refresh=1')).toBe(true);
  vi.useFakeTimers();
  await act(async () => { fireEvent.click(submit); await vi.advanceTimersByTimeAsync(0); });
  expect(requests.find(r => r.method === 'POST' && r.path === '/api/frameworks/downloads')?.body).toEqual({ tag: 'b13001', asset_id: 32 });
  const task = screen.getByRole('group', { name: 'llama.cpp b13001' });
  expect(task.textContent).toContain('3 MiB / 5 MiB，正在下载配套运行库');
  expect(within(task).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('60');
  const polls = () => requests.filter(r => r.method === 'GET' && r.path === '/api/frameworks/downloads');
  handlers['GET /api/frameworks/downloads'] = () => ({ jobs: [{ ...download, state: 'done', stage_detail: '',
    downloaded_bytes: 5 * MiB, companion_sha256_ok: true }] });
  handlers['GET /api/frameworks'] = () => ({ frameworks: [{ ...sampleFramework, id: 'fw-9', version: 'b13002' }] });
  await act(async () => { await vi.advanceTimersByTimeAsync(1499); });
  expect(polls()).toHaveLength(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(screen.getByRole('group', { name: 'llama.cpp b13002' })).toBeTruthy();
  expect(task.textContent).toContain('已装好并登记，SHA-256 校验通过');
  expect(within(task).queryByRole('progressbar')).toBeNull();
  expect(screen.queryByRole('button', { name: '取消 llama.cpp b13001' })).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(4500); });
  expect(polls()).toHaveLength(2);
});

it('resumes recent downloads on entry, shows job errors, and cancels by escaped job ID', async () => {
  await login('local-token');
  handlers['GET /api/frameworks/downloads'] = () => ({ jobs: [download, {
    ...download, id: 'job2', state: 'failed', stage_detail: '', error: '配套包摘要不符',
  }] });
  handlers['DELETE /api/frameworks/downloads/job%2F1'] = () => ({ ...download, state: 'cancelled', stage_detail: '' });
  render(<FrameworksPage />);
  await screen.findByText('配套包摘要不符');
  expect(screen.getByText('安装失败')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '取消 llama.cpp b13001' }));
  await screen.findByText('已取消');
  expect(screen.queryByRole('button', { name: '取消 llama.cpp b13001' })).toBeNull();
  expect(requests.filter(r => r.method === 'DELETE').map(r => r.path)).toEqual(['/api/frameworks/downloads/job%2F1']);
});

const ktJob = { ...download, framework: 'ktransformers', tag: '0.7.3', asset_name: '', companion_asset_name: '', downloaded_bytes: 0, total_bytes: 0, source_summary: 'official' };
const progress = { stage: 'download', done: 60, left: 3, left_bytes: 2099 * MiB, idle_minutes: 0, elapsed_minutes: 24, limit_minutes: 60 };
const taskNames = () => [...document.querySelectorAll('.task-band > .task-item')].map(el => el.getAttribute('aria-label'));

it('folds a failure once the same package is installed again and names the package source', async () => {
  await login('local-token');
  const failed = { ...ktJob, state: 'failed', stage_detail: '安装失败', created_at: 1 };
  handlers['GET /api/frameworks/downloads'] = () => ({ jobs: [
    { ...ktJob, id: 'again', state: 'installing', progress, created_at: 5 },
    { ...ktJob, id: 'tuna', tag: '0.7.2', state: 'installing', progress, source_summary: 'tuna', created_at: 4 },
    { ...ktJob, id: 'custom', tag: '0.7.1', state: 'installing', progress, source_summary: 'https://index.example.org', created_at: 3 },
    { ...download, id: 'cpu', asset_name: 'llama-b13001-bin-ubuntu-x64.tar.gz', state: 'done', stage_detail: '', created_at: 2 },
    { ...failed, id: 'old', error: '旧的失败' },
    { ...failed, id: 'dirty', error: '残留没清理完', cleanup_pending: true },
    { ...failed, id: 'alone', tag: '0.7.0', error: '没重装过' },
    { ...download, id: 'cuda', state: 'failed', stage_detail: '', error: '安装包不同', created_at: 1 },
  ] });
  render(<FrameworksPage />);
  const fold = await screen.findByRole('button', { name: /以前的安装任务.*2 个/ });
  expect(screen.queryByText('旧的失败')).toBeNull();
  for (const kept of ['残留没清理完', '没重装过', '安装包不同']) expect(screen.getByText(kept)).toBeTruthy();
  expect(screen.getByText(/残留目录还没清理完/)).toBeTruthy();
  for (const [tag, source] of [['0.7.3', '官方源'], ['0.7.2', '清华镜像'], ['0.7.1', 'https://index.example.org']]) {
    expect(screen.getAllByRole('group', { name: `KTransformers ${tag}` })[0].querySelector('.task-src')?.textContent).toBe(source);
  }
  expect(document.body.textContent).not.toMatch(/official|tuna|github/);
  fireEvent.click(fold);
  expect(await screen.findByText('旧的失败')).toBeTruthy();
});

it('writes each install stage, the two reminders and the failure time', async () => {
  await login('local-token');
  const at = (state: string, more = {}) => ({ ...ktJob, state, stage_detail: '后端的句子', ...more });
  let job: Record<string, unknown> = at('queued');
  handlers['GET /api/frameworks/downloads'] = () => ({ jobs: [job] });
  render(<FrameworksPage />);
  const row = await screen.findByRole('group', { name: 'KTransformers 0.7.3' });
  const read = async (next: Record<string, unknown>) => {
    job = next;
    fireEvent(document, new Event('visibilitychange'));
    const reads = requests.length;
    await waitFor(() => expect(requests.length).toBeGreaterThan(reads - 1));
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    return { line: row.querySelector('.task-line')!.textContent, source: row.querySelector('.task-src')?.textContent, hints: [...row.querySelectorAll('.task-hints span')].map(el => el.textContent) };
  };
  expect(row.querySelector('.task-line')?.textContent).toBe('等待安装');
  expect(await read(at('installing', { progress: { ...progress, stage: 'venv' } }))).toEqual({ line: '正在创建虚拟环境', source: undefined, hints: [] });
  expect(await read(at('installing', { progress: { ...progress, stage: 'resolve' } }))).toEqual({ line: '正在解析依赖', source: '官方源', hints: [] });
  expect(await read(at('installing', { progress: { ...progress, idle_minutes: 2, elapsed_minutes: 49 } })))
    .toEqual({ line: '下载中，已下完 60 个包，还有 3 个没下完，共约 2.0 GiB', source: '官方源', hints: [] });
  expect([...row.querySelectorAll('.task-line b')].map(el => el.textContent)).toEqual(['3', '2.0 GiB']);
  expect((await read(at('installing', { progress: { ...progress, left: 1, left_bytes: 567.4 * MiB, idle_minutes: 3, elapsed_minutes: 50 } }))))
    .toEqual({ line: '下载中，已下完 60 个包，还有 1 个没下完，共约 567 MiB', source: '官方源', hints: ['上一个包在 3 分钟前下完', '已用 50 分钟，满 60 分钟会停止'] });
  expect((await read(at('installing', { progress: { ...progress, done: 0, left: 50, idle_minutes: 9 } }))).hints).toEqual([]);
  expect((await read(at('installing', { progress: { ...progress, done: 63, left: 0, left_bytes: 0 } }))).line).toBe('下载中，已下完 63 个包');
  expect(await read(at('installing', { progress: { ...progress, stage: 'install', done: 0, left: 0 } }))).toEqual({ line: '正在安装到虚拟环境', source: undefined, hints: [] });
  expect((await read(at('registering'))).line).toBe('正在探测并登记框架版本');
  const finished = new Date(2026, 11, 22, 23, 48, 56).getTime();
  expect((await read(at('failed', { error: '缺少 remote_pdb', finished_at: finished, cleanup_pending: true }))).line).toBe(`安装失败${new Date(finished).toLocaleString('zh-CN', { hour12: false })}`);
  expect([...row.querySelectorAll('.task-tip, .task-why')].map(el => el.className)).toEqual(['task-tip warn-fg', 'task-why']);
  // 只在任务刚失败时播报一次，进度数字和旧的失败都不播报。
  const live = document.querySelector('.task-band > [aria-live]')!, spoken = live.firstElementChild;
  expect(live.textContent).toBe('KTransformers 0.7.3 安装失败');
  await read(at('failed', { error: '缺少 remote_pdb' }));
  expect(live.firstElementChild).toBe(spoken);
  // 重装又失败，文字一样也要换节点，读屏软件才会再念一次。
  await read(at('installing', { id: 'again', progress }));
  await read(at('failed', { id: 'again', error: '又失败了' }));
  expect(live.textContent).toBe('KTransformers 0.7.3 安装失败');
  expect(live.firstElementChild).not.toBe(spoken);
});

it('cancels tasks independently, keeps their order and brings back the failure a cancelled retry had folded', async () => {
  await login('local-token');
  const list = [
    { ...ktJob, id: 'retry', state: 'installing', progress, created_at: 3 },
    { ...ktJob, id: 'other', framework: 'vllm', tag: '0.35.0', state: 'installing', progress, created_at: 2 },
    { ...ktJob, id: 'old', state: 'failed', error: '旧的失败', created_at: 1 },
  ];
  handlers['GET /api/frameworks/downloads'] = () => ({ jobs: list });
  let finish!: (job: unknown) => void, refuse!: (reply: unknown) => void;
  handlers['DELETE /api/frameworks/downloads/retry'] = () => new Promise(resolve => { finish = resolve; });
  handlers['DELETE /api/frameworks/downloads/other'] = () => new Promise(resolve => { refuse = resolve; });
  render(<FrameworksPage />);
  const stop = await screen.findByRole('button', { name: '取消 KTransformers 0.7.3' }), other = screen.getByRole('button', { name: '取消 vLLM 0.35.0' });
  expect(taskNames()).toEqual(['KTransformers 0.7.3', 'vLLM 0.35.0']);
  stop.focus();
  fireEvent.click(stop);
  fireEvent.click(stop);
  expect(screen.getByText('正在取消')).toBeTruthy();
  expect([stop, other].map(el => el.getAttribute('aria-disabled'))).toEqual(['true', 'false']);
  expect(document.activeElement).toBe(stop);
  // 写操作按顺序发，第二个取消要等第一个返回，但两行各记各的状态。
  fireEvent.click(other);
  await waitFor(() => expect(finish).toBeTruthy());
  list[0] = { ...list[0], state: 'cancelled' };
  await act(async () => { finish(list[0]); });
  await screen.findByText('旧的失败');
  expect(taskNames()).toEqual(['KTransformers 0.7.3', 'vLLM 0.35.0', 'KTransformers 0.7.3']);
  expect(document.activeElement?.textContent).toBe('已取消');
  expect(other.getAttribute('aria-disabled')).toBe('true');
  await waitFor(() => expect(refuse).toBeTruthy());
  await act(async () => { refuse({ status: 500, body: { code: 'operation_failed', error: '取消没成功' } }); });
  await screen.findByText('取消没成功');
  expect(other.getAttribute('aria-disabled')).toBe('false');
  expect(screen.queryByRole('button', { name: /以前的安装任务/ })).toBeNull();
  expect(requests.filter(r => r.method === 'DELETE').map(r => r.path)).toEqual(['/api/frameworks/downloads/retry', '/api/frameworks/downloads/other']);
});

it('reads back a lost download response without resubmitting and finds newly registered jobs on refresh', async () => {
  await login('local-token');
  handlers['GET /api/frameworks/releases'] = () => ({ releases: [{ tag: download.tag, assets: [
    { id: download.asset_id, name: download.asset_name, size: MiB, total_size: MiB, installable: true },
  ] }] });
  handlers['POST /api/frameworks/downloads'] = () => {
    handlers['GET /api/frameworks/downloads'] = () => ({ jobs: [download] });
    throw new TypeError('Failed to fetch');
  };
  render(<FrameworksPage />);
  await versionRow('llama.cpp b12977');
  acquire();
  fireEvent.click(await screen.findByRole('button', { name: '安装 b13001' }));
  await screen.findByText(/正在下载配套运行库/);
  expect(screen.getByRole('button', { name: '取消 llama.cpp b13001' })).toBeTruthy();
  expect(requests.filter(r => r.path === '/api/frameworks/downloads').map(r => r.method)).toEqual(['GET', 'POST', 'GET']);
  handlers['GET /api/frameworks/downloads'] = () => ({ jobs: [{ ...download, id: 'new', state: 'done' }] });
  handlers['GET /api/frameworks'] = () => ({ frameworks: [{ ...sampleFramework, id: 'fw-9', version: 'b13002' }] });
  fireEvent(document, new Event('visibilitychange'));
  await versionRow('llama.cpp b13002');
});

it('shows known flags first and replaces obsolete remote restrictions in legacy framework records', async () => {
  await login('remote-token');
  handlers['GET /api/frameworks'] = () => ({ frameworks: [{ ...sampleFramework,
    capabilities: { '--ctx-size': { ...sampleFramework.capabilities!['--ctx-size'], common: false } },
    unknown_flags: [{ flag: '--legacy', description: '工具不了解此参数的含义，禁止远程修改' }],
  }] });
  render(<FrameworksPage />);
  await pick('llama.cpp b12977', /查看参数目录/);
  expect(screen.getByText('--ctx-size')).toBeTruthy();
  expect(screen.getByText(/刷新探测.*更新参数分类/)).toBeTruthy();
  expect(screen.queryByText('--legacy')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '展开未知参数（1）' }));
  expect(screen.getByText(/暂未获取参数说明，请点击刷新探测获取/)).toBeTruthy();
  expect(screen.queryByText(/禁止远程修改/)).toBeNull();
});

it('rebinds the navigation glider and recomputes its position after logout and login', async () => {
  let left = 20;
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return this.matches('a[aria-current="page"]') ? new DOMRect(left, 4, 60, 30) : new DOMRect(0, 0, 500, 40);
  });
  const observers = new Map<Element, () => void>();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private sync: () => void) {}
    observe(el: Element) { observers.set(el, this.sync); }
    disconnect() { for (const [el, sync] of observers) if (sync === this.sync) observers.delete(el); }
  });
  history.replaceState(null, '', '/takeover');
  render(<App />);
  async function signIn() {
    fireEvent.input(await screen.findByLabelText('访问令牌'), { target: { value: 'local-token' } });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    const nav = await screen.findByRole('navigation', { name: '主导航' });
    expect(nav.querySelector<HTMLElement>('.flow-glider')!.style.transform).toBe(`translateX(${left.toFixed(2)}px)`);
    expect(observers.has(nav)).toBe(true);
    return nav;
  }
  const first = await signIn();
  fireEvent.click(screen.getByRole('button', { name: '本机会话菜单' }));
  fireEvent.click(screen.getByRole('menuitem', { name: '退出登录' }));
  await screen.findByText('登录管理界面');
  expect(observers.has(first)).toBe(false);
  const nav = await signIn();
  const glider = nav.querySelector<HTMLElement>('.flow-glider')!;
  left = 85;
  observers.get(nav)!();
  expect(glider.style.transform).toBe('translateX(85.00px)');
  expect(glider.style.width).toBe('60px');
});

it('manages per-GPU cards, process filtering without altering VRAM, single-card note/monitor saves, managed actions, and live_stale disabling', async () => {
  await login('local-token');
  const navigate = vi.fn();
  const gpu0 = {
    ...nvidiaHost.GPUs![0],
    StableID: 'GPU-uuid-0',
    StableIDSource: 'uuid',
    PCIBusID: '0000:01:00.0',
    note: '',
    monitored: true,
    process_filter: 'all' as const,
    Processes: [
      { PID: 1001, Name: 'llama-server', Type: 'C', UsedVRAMBytes: 7 * GiB, instance_id: 'inst-1', instance_name: 'chatbot', instance_state: 'running' },
      { PID: 1002, Name: 'gnome-shell', Type: 'G', UsedVRAMBytes: 350 * MiB },
    ],
    managed_instances: [
      { id: 'inst-1', name: 'chatbot', state: 'running' },
      { id: 'inst-1', name: 'chatbot', state: 'running' },
    ],
  };
  const gpu1 = {
    ...nvidiaHost.GPUs![0],
    Index: 1,
    Name: 'RTX 4090 Secondary',
    StableID: 'GPU-uuid-1',
    StableIDSource: 'uuid',
    monitored: false,
    note: '备用卡',
    process_filter: 'all' as const,
    Processes: [],
    managed_instances: [],
  };
  let hostState: HostSnapshot = {
    ...nvidiaHost,
    GPUs: [gpu0, gpu1],
    live_stale: false,
    prefs_revision: 1,
  };
  let rev = 1;
  handlers['GET /api/host'] = () => hostState;
  handlers['PUT /api/settings/gpus'] = ({ body }) => {
    const req = body as { stable_id: string; note?: string; monitored?: boolean; process_filter?: 'all' | 'compute_managed' | 'hide_graphics' };
    rev++;
    hostState = {
      ...hostState,
      prefs_revision: rev,
      GPUs: hostState.GPUs!.map(g => g.StableID === req.stable_id ? {
        ...g,
        ...(req.note !== undefined ? { note: req.note } : {}),
        ...(req.monitored !== undefined ? { monitored: req.monitored } : {}),
        ...(req.process_filter !== undefined ? { process_filter: req.process_filter } : {}),
      } : g),
    };
    const updated = hostState.GPUs!.find(g => g.StableID === req.stable_id)!;
    return {
      revision: rev,
      changed_at: 1800000005000,
      items: {
        [req.stable_id]: {
          note: updated.note ?? '',
          monitored: updated.monitored !== false,
          process_filter: updated.process_filter ?? 'all',
        },
      },
    };
  };
  handlers['POST /api/instances/inst-1/restart'] = () => ({ State: 'running' });

  render(<SettingsPage onNavigate={navigate} />);
  const gpu = await openGpu('GPU 0 RTX 4080 Laptop');
  const other = screen.getByRole('group', { name: 'GPU 1 RTX 4090 Secondary' });

  // 关掉监控的显卡照样列出，备注代替型号显示。
  expect(within(other).getByRole('switch', { name: '监控 GPU 1' }).getAttribute('aria-checked')).toBe('false');
  expect(other.textContent).toContain('备用卡');
  expect(screen.getByText('正在监控 1 / 2 张')).toBeTruthy();

  expect(within(gpu).getByText('8.0 / 12.0 GiB')).toBeTruthy();
  expect(within(gpu).getByText('gnome-shell')).toBeTruthy();
  expect(within(gpu).getAllByRole('button', { name: '重启 chatbot' })).toHaveLength(1); // deduplicated managed_instances

  // Filter out graphics processes -> gnome-shell hidden, VRAM unchanged, persisted via PUT /api/settings/gpus.
  fireEvent.change(within(gpu).getByLabelText('占用显存的进程'), { target: { value: 'hide_graphics' } });
  await waitFor(() => expect(within(gpu).queryByText('gnome-shell')).toBeNull());
  expect(within(gpu).getByText('llama-server')).toBeTruthy();
  expect(within(gpu).getByText('8.0 / 12.0 GiB')).toBeTruthy();
  expect(requests.find(r => r.method === 'PUT' && r.path === '/api/settings/gpus')?.body).toEqual({
    stable_id: 'GPU-uuid-0',
    process_filter: 'hide_graphics',
  });

  // Save single-card note. The button only exists while there is a change.
  expect(within(gpu).queryByRole('button', { name: '保存备注' })).toBeNull();
  fireEvent.input(within(gpu).getByLabelText('备注'), { target: { value: '主推理卡' } });
  fireEvent.click(within(gpu).getByRole('button', { name: '保存备注' }));
  await screen.findByText('GPU 0 的备注已保存。');
  expect(gpu.querySelector('.gpu-id')!.textContent).toContain('主推理卡');
  expect(requests.filter(r => r.method === 'PUT' && r.path === '/api/settings/gpus').at(-1)?.body).toEqual({
    stable_id: 'GPU-uuid-0',
    note: '主推理卡',
  });

  // Toggle monitoring off -> takes effect at once, stays undoable and keeps the row visible.
  fireEvent.click(within(gpu).getByRole('switch', { name: '监控 GPU 0' }));
  await screen.findByText('已停止监控 GPU 0，不影响推理框架使用它。');
  expect(within(gpu).getByRole('switch').getAttribute('aria-checked')).toBe('false');
  expect(requests.filter(r => r.method === 'PUT').at(-1)?.body).toEqual({ stable_id: 'GPU-uuid-0', monitored: false });
  fireEvent.click(screen.getByRole('button', { name: '撤销' }));
  await waitFor(() => expect(requests.filter(r => r.method === 'PUT').at(-1)?.body).toEqual({ stable_id: 'GPU-uuid-0', monitored: true }));

  // Managed instance restart & details navigation.
  // 重启会中断推理请求，先问一句。取消后焦点回到原来的按钮，确认后才真的发出去。
  fireEvent.click(within(gpu).getByRole('button', { name: '重启 chatbot' }));
  expect(document.activeElement?.textContent).toBe('取消');
  expect(gpu.textContent).toContain('会中断正在进行的推理请求');
  fireEvent.click(within(gpu).getByRole('button', { name: '取消' }));
  await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBe('重启 chatbot'));
  expect(requests.some(r => r.path === '/api/instances/inst-1/restart')).toBe(false);
  fireEvent.click(within(gpu).getByRole('button', { name: '重启 chatbot' }));
  fireEvent.click(within(gpu).getByRole('button', { name: '确认重启' }));
  await waitFor(() => expect(requests.some(r => r.path === '/api/instances/inst-1/restart')).toBe(true));
  fireEvent.click(within(gpu).getAllByRole('link', { name: 'chatbot' })[0]);
  expect(navigate).toHaveBeenCalledWith('/instances/inst-1');

  // When host.live_stale is true, VRAM shows unavailable instead of fake 0.0 GiB, process list shows stale notice, and quick actions are disabled.
  hostState = {
    ...hostState,
    live_stale: true,
    GPUs: hostState.GPUs!.map(g => ({ ...g, UsedVRAMBytes: 0, Processes: null })),
  };
  fireEvent.change(within(gpu).getByLabelText('占用显存的进程'), { target: { value: 'all' } });
  await screen.findByText(/显卡超过 6 秒没有新数据/);
  expect(within(gpu).getByText('显卡数据过期了，先不显示进程。')).toBeTruthy();
  expect(within(gpu).queryByText('没有进程占用这张卡。')).toBeNull();
  expect(gpu.textContent).toContain('暂不可用 / 12.0 GiB');
  expect(gpu.textContent).not.toContain('0.0 /');
  expect(within(gpu).getByRole('button', { name: '停止 chatbot' }).hasAttribute('disabled')).toBe(true);
  expect(within(gpu).getByRole('button', { name: '重启 chatbot' }).hasAttribute('disabled')).toBe(true);
});

it('keeps the session menu short and offers a local-only sign-out when the request fails', async () => {
  await login('local-token');
  render(<App />);
  const button = await screen.findByRole('button', { name: '本机会话菜单' });
  fireEvent.click(button);
  const menu = await screen.findByRole('menu', { name: '本机会话菜单' });
  expect(menu.textContent).toContain('只在本机访问');
  expect(within(menu).getAllByRole('menuitem').map(item => item.textContent)).toEqual(['远程访问设置', '退出登录']);
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.queryByRole('menu')).toBeNull();
  expect(document.activeElement).toBe(button);

  handlers['POST /api/auth/logout'] = () => { throw new TypeError('Failed to fetch'); };
  fireEvent.click(button);
  fireEvent.click(screen.getByRole('menuitem', { name: '退出登录' }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('旧会话可能仍然有效');
  expect(session.value).not.toBeNull();
  fireEvent.click(within(alert).getByRole('menuitem', { name: '只清除这个浏览器' }));
  await screen.findByText('登录管理界面');
  expect(session.value).toBeNull();
  expect(localStorage.length).toBe(0);
});

it('cycles the appearance button through the visible opposite, the match, and back to following the system', async () => {
  render(<App />);
  await screen.findByText('登录管理界面');
  const button = () => screen.getByRole('button', { name: /^外观/ });
  expect(button().getAttribute('aria-label')).toBe('外观：跟随系统，点按换成深色');
  fireEvent.click(button());
  expect(document.documentElement.dataset.theme).toBe('dark');
  fireEvent.click(button());
  expect(document.documentElement.dataset.theme).toBe('light');
  fireEvent.click(button());
  expect(button().getAttribute('aria-label')).toBe('外观：跟随系统，点按换成深色');
});

it('asks before leaving a page with unsaved changes and stays put on cancel', async () => {
  await login('local-token');
  history.replaceState(null, '', '/settings#remote');
  render(<App />);
  await screen.findByDisplayValue(baseRemote.config.listen);
  fireEvent.input(screen.getByLabelText('监听地址'), { target: { value: '100.64.0.10:9000' } });
  fireEvent.click(screen.getByRole('link', { name: '看板' }));
  const dialog = await screen.findByRole('dialog', { name: '离开当前页面？' });
  fireEvent.click(within(dialog).getByRole('button', { name: '继续编辑' }));
  expect(location.pathname).toBe('/settings');
  expect((screen.getByLabelText('监听地址') as HTMLInputElement).value).toBe('100.64.0.10:9000');
  fireEvent.click(screen.getByRole('link', { name: '看板' }));
  fireEvent.click(within(await screen.findByRole('dialog', { name: '离开当前页面？' })).getByRole('button', { name: '放弃修改并离开' }));
  await waitFor(() => expect(location.pathname).toBe('/'));
});

it('asks the one-time secret first and still protects unsaved drafts afterwards, including on sign-out', async () => {
  await login('local-token');
  history.replaceState(null, '', '/settings#remote');
  render(<App />);
  await screen.findByDisplayValue(baseRemote.config.listen);
  fireEvent.input(screen.getByLabelText('监听地址'), { target: { value: '100.64.0.10:9000' } });
  const ask = vi.fn();
  act(() => { hold.value = { ask }; });
  fireEvent.click(screen.getByRole('link', { name: '看板' }));
  expect(ask).toHaveBeenCalledTimes(1);
  expect(location.pathname).toBe('/settings');
  act(() => { hold.value = null; ask.mock.calls[0][0](); });
  fireEvent.click(within(await screen.findByRole('dialog', { name: '离开当前页面？' })).getByRole('button', { name: '继续编辑' }));
  act(() => { hold.value = { ask }; });
  fireEvent.click(screen.getByRole('button', { name: /会话菜单$/ }));
  fireEvent.click(await screen.findByRole('menuitem', { name: '退出登录' }));
  expect(ask).toHaveBeenCalledTimes(2);
  expect(session.value).toBeTruthy();
  act(() => { hold.value = null; });
});

it('supports four-framework downloads, missing uv blocking, custom HTTPS index risk confirmation, and hides empty recent downloads', async () => {
  await login('local-token');
  handlers['GET /api/frameworks/providers'] = () => ({
    providers: defaultProviders.map(p => p.id === 'sglang'
      ? { ...p, uv_available: false, unavailable_reason: 'PATH 中未找到 uv' }
      : p),
  });
  handlers['GET /api/frameworks/releases'] = ({ path }) => {
    void path;
    return {
      framework: 'ktransformers',
      cached: false,
      fetched_at: 1800000000000,
      index_presets: [
        { id: 'official', name: '官方 PyPI', url: 'https://pypi.org/simple' },
        { id: 'tuna', name: '清华 TUNA 镜像', url: 'https://pypi.tuna.tsinghua.edu.cn/simple' },
      ],
      releases: [
        {
          tag: '0.8.0',
          name: '0.8.0',
          prerelease: false,
          published_at: '',
          html_url: '',
          assets: [],
          installable: false,
          unavailable_reason: '当前本机 CUDA 12.8 不兼容仅支持 CUDA 13 的预编译包',
          components: { 'sglang-kt': '0.8.0', 'kt-kernel': '0.8.0' },
        },
        {
          tag: '0.7.2',
          name: '0.7.2',
          prerelease: false,
          published_at: '',
          html_url: '',
          assets: [],
          installable: true,
          recommended: true,
          components: { 'sglang-kt': '0.7.2', 'kt-kernel': '0.7.2' },
          wheel_summary: '匹配 cp312 + CUDA 12.8',
        },
      ],
    };
  };
  handlers['POST /api/frameworks/downloads'] = () => ({
    ...download,
    id: 'kt-job-1',
    framework: 'ktransformers',
    tag: '0.7.2',
    asset_id: 0,
    asset_name: '',
    companion_asset_name: '',
    total_bytes: 0,
    downloaded_bytes: 0,
    state: 'installing',
    stage_detail: '正在下载',
    progress: { ...progress, left_bytes: 0 },
    source_summary: 'https://mirror.example',
    cleanup_pending: true,
  });

  render(<FrameworksPage />);
  await versionRow('llama.cpp b12977');

  // Empty task list takes no space; the scan notes only show inside the scan tab.
  expect(screen.queryByRole('region', { name: '安装任务' })).toBeNull();
  const panel = acquire();
  const region = screen.getByRole('region', { name: '获取新版本' });

  // Switch download framework to SGLang (uv_available: false) -> shows uv guide without mentioning pip or obsolete hosting restriction.
  const dlFrameworkSelect = region.querySelector<HTMLSelectElement>('#fw-download-framework')!;
  fireEvent.change(dlFrameworkSelect, { target: { value: 'sglang' } });
  expect(region.textContent).not.toContain('仅版本管理，暂不支持托管生产实例');
  expect(region.textContent).toContain('本机没有可用的 uv');
  expect(region.textContent).not.toMatch(/\bpip\b/i);
  await panel.findByText(/匹配 cp312/);
  expect(panel.getByRole('button', { name: '安装 0.7.2' }).hasAttribute('disabled')).toBe(true);

  // Switch to KTransformers (uv_available: true): its own releases are read right away.
  fireEvent.change(dlFrameworkSelect, { target: { value: 'ktransformers' } });
  await panel.findByText(/sglang-kt 0\.7\.2/);
  expect(fetchMock.mock.calls.some(([path]) => path === '/api/frameworks/releases?framework=ktransformers')).toBe(true);
  expect(region.textContent).toContain('匹配 cp312 + CUDA 12.8');

  // Selecting incompatible release 0.8.0 shows reason and disables submit.
  fireEvent.change(panel.getByLabelText('版本'), { target: { value: '0.8.0' } });
  expect(region.textContent).toContain('CUDA 12.8 不兼容');
  expect(panel.getByRole('button', { name: '安装 0.8.0' }).hasAttribute('disabled')).toBe(true);

  // Switch back to 0.7.2 and select custom HTTPS index -> persistent risk warning + checkbox required.
  fireEvent.change(panel.getByLabelText('版本'), { target: { value: '0.7.2' } });
  fireEvent.change(panel.getByLabelText('Python 包来源'), { target: { value: 'custom' } });
  expect(region.textContent).toContain('自定义地址没有官方校验');
  const installBtn = panel.getByRole('button', { name: '安装 0.7.2' });
  const confirm = panel.getByLabelText(/我已核对这个地址/) as HTMLInputElement;
  expect(installBtn.hasAttribute('disabled')).toBe(true);
  fireEvent.input(panel.getByLabelText('自定义 HTTPS 索引地址'), { target: { value: 'https://user:pass@mirror.example/simple' } });
  fireEvent.click(confirm);
  expect(installBtn.hasAttribute('disabled')).toBe(true);
  // 地址一改就要重新确认。
  fireEvent.input(panel.getByLabelText('自定义 HTTPS 索引地址'), { target: { value: 'https://mirror.example/simple' } });
  expect(confirm.checked).toBe(false);
  expect(installBtn.hasAttribute('disabled')).toBe(true);
  fireEvent.click(confirm);
  expect(installBtn.hasAttribute('disabled')).toBe(false);

  fireEvent.click(installBtn);
  const task = await screen.findByRole('group', { name: 'KTransformers 0.7.2' });
  expect(task.textContent).toContain('下载中，已下完 60 个包');
  expect(task.textContent).toContain('残留目录还没清理完');
  expect(task.textContent).toContain('https://mirror.example');
  // 不知道总量时不画进度条。
  expect(within(task).queryByRole('progressbar')).toBeNull();
  expect(requests.find(r => r.method === 'POST' && r.path === '/api/frameworks/downloads')?.body).toEqual({
    framework: 'ktransformers',
    version: '0.7.2',
    index_preset: 'custom',
    custom_index_url: 'https://mirror.example/simple',
    confirm_custom_index: true,
  });

  // Manual registration switches to install_root for Python frameworks without obsolete hosting restriction.
  acquire('手工登记');
  const regForm = within(screen.getByRole('form', { name: '手工登记框架版本' }));
  fireEvent.change(regForm.getByLabelText('推理框架'), { target: { value: 'vllm' } });
  handlers['POST /api/frameworks'] = ({ body }) => ({
    ...sampleFramework,
    id: 'fw-vllm-1',
    framework: 'vllm',
    version: '0.8.2',
    install_kind: 'venv',
    install_root: (body as { install_root: string }).install_root,
    binary_path: '/opt/vllm-venv/bin/vllm',
    components: { vllm: '0.8.2' },
    known_count: 142,
  });
  fireEvent.input(regForm.getByLabelText('虚拟环境目录'), { target: { value: '/opt/vllm-venv' } });
  fireEvent.click(regForm.getByRole('button', { name: '登记' }));
  await screen.findByText('已登记 vLLM 0.8.2。');
  expect(requests.find(r => r.method === 'POST' && r.path === '/api/frameworks')?.body).toEqual({
    framework: 'vllm',
    install_root: '/opt/vllm-venv',
  });
});

it('merges scanned registration locally when post-register list reload fails, reconciles completed repairs without local clock, and previews param counts', async () => {
  await login('local-token');
  // 1. Parameter count badge quick-peek using known_count + jump to full table.
  const fwWithCount: FrameworkVersion = {
    ...sampleFramework,
    known_count: 88,
    probe_status: 'failed',
    updated_at: 1000,
  };
  let listCalls = 0;
  handlers['GET /api/frameworks'] = () => {
    listCalls++;
    if (listCalls === 1) return { frameworks: [fwWithCount] };
    if (listCalls === 2) return { frameworks: [{ ...fwWithCount, probe_status: 'ready', updated_at: 2000 }] };
    throw new TypeError('Reload list failed');
  };
  // Server finished_at=2000 is far behind browser Date.now(), yet same-ID repair with state='completed' must reconcile!
  handlers['GET /api/frameworks/downloads'] = () => ({
    jobs: [{ ...download, id: 'repair-1', state: 'completed', framework_version_id: 'fw-1', finished_at: 2000 }],
  });
  handlers['GET /api/frameworks/discover'] = () => ({
    truncated: false,
    candidates: [
      { framework: 'llama.cpp', install_kind: 'binary', binary_path: '/opt/new/llama-server', real_path: '/opt/new/llama-server',
        sources: ['path'], lib_paths: null, registered: false, registered_id: '', registered_version: '', running_pids: null },
    ],
  });
  handlers['POST /api/frameworks'] = () => ({
    ...sampleFramework,
    id: 'fw-scan-new',
    version: 'b13302',
    binary_path: '/opt/new/llama-server',
    real_path: '/opt/new/llama-server',
  });

  render(<FrameworksPage />);
  // Clock-independent reconciliation refreshes list once -> probe status becomes ready!
  const row = await versionRow('llama.cpp b12977');
  await waitFor(() => expect(listCalls).toBe(2));
  await waitFor(() => expect(within(row).queryByText('探测失败')).toBeNull());

  // The menu names how many parameters are known; the badge opens the directory with the unknown ones already listed.
  fireEvent.click(within(row).getByRole('button', { name: /更多操作/ }));
  expect(screen.getByRole('menuitem', { name: /查看参数目录/ }).textContent).toContain('88 项');
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  fireEvent.click(within(row).getByRole('button', { name: '1 项未知参数' }));
  expect(within(row).getByText('--experimental-foo')).toBeTruthy();
  expect(within(row).getByText('--ctx-size')).toBeTruthy();
  expect(within(row).getByRole('searchbox')).toBeTruthy();

  // When download jobs endpoint fails, the task section shows the error and a retry.
  handlers['GET /api/frameworks/downloads'] = () => { throw new TypeError('Downloads unavailable'); };
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText(/Downloads unavailable/);
  expect(within(screen.getByRole('region', { name: '安装任务' })).getByRole('button', { name: '重新读取' })).toBeTruthy();

  // Scan and register candidate -> POST succeeds, subsequent GET /api/frameworks fails -> candidate still shows 已登记 b13302 + error banner!
  const panel = acquire('扫描本机');
  fireEvent.click(panel.getByRole('button', { name: '开始扫描' }));
  await panel.findByText('/opt/new/llama-server');
  fireEvent.click(panel.getByRole('button', { name: '登记' }));
  await panel.findByText('已登记 b13302');
  expect(await versionRow('llama.cpp b13302')).toBeTruthy();
  expect(within(screen.getByRole('region', { name: '已登记的框架版本' })).getByRole('alert').textContent).toContain('Reload list failed');
});

it('polls host every 4s while visible, pauses when hidden, marks GPU controls stale after 6s without fresh data, and keeps saved note if follow-up host fetch fails', async () => {
  await login('local-token');
  let visibilityState: DocumentVisibilityState = 'visible';
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => visibilityState,
  });

  const gpu0 = {
    ...nvidiaHost.GPUs![0],
    TotalVRAMBytes: 24 * GiB,
    UsedVRAMBytes: 8 * GiB,
    StableID: 'GPU-uuid-0',
    StableIDSource: 'uuid',
    note: '旧备注',
    monitored: true,
    process_filter: 'all' as const,
    managed_instances: [{ id: 'inst-1', name: 'chatbot', state: 'running' }],
  };
  let hostFail = false;
  let hostCalls = 0;
  handlers['GET /api/host'] = () => {
    hostCalls++;
    if (hostFail) throw new TypeError('host poll timeout');
    return { ...nvidiaHost, GPUs: [gpu0], live_stale: false, prefs_revision: 3 };
  };
  handlers['PUT /api/settings/gpus'] = ({ body }) => {
    const req = body as { stable_id: string; note?: string; monitored?: boolean; process_filter?: 'all' | 'compute_managed' | 'hide_graphics' };
    return {
      revision: 4,
      changed_at: 1800000009000,
      items: {
        [req.stable_id]: {
          note: req.note ?? gpu0.note,
          monitored: req.monitored ?? true,
          process_filter: req.process_filter ?? 'all',
        },
      },
    };
  };

  vi.useFakeTimers();
  const { unmount } = render(<SettingsPage />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  const gpu = screen.getByRole('group', { name: 'GPU 0 RTX 4080 Laptop' });
  expect(hostCalls).toBe(1);

  fireEvent.click(within(gpu).getByRole('button', { name: '展开 GPU 0 的详情' }));
  expect(within(gpu).getByText('8.0 / 24.0 GiB')).toBeTruthy();
  expect(within(gpu).getByRole('button', { name: '停止 chatbot' }).hasAttribute('disabled')).toBe(false);

  // 4s visible poll runs silently and keeps controls fresh.
  await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
  expect(hostCalls).toBe(2);
  expect(within(gpu).getByRole('button', { name: '停止 chatbot' }).hasAttribute('disabled')).toBe(false);

  // Hiding the tab stops background polling.
  visibilityState = 'hidden';
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
  expect(hostCalls).toBe(2);

  // Returning to visible resumes polling and refreshes immediately.
  visibilityState = 'visible';
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(hostCalls).toBe(3);
  expect(within(gpu).getByRole('button', { name: '停止 chatbot' }).hasAttribute('disabled')).toBe(false);

  // Subsequent host polls fail -> static CPU info stays visible, and after 6s without a fresh snapshot GPU live controls expire.
  hostFail = true;
  await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
  expect(screen.getByText(/Intel Core i9-13900H/)).toBeTruthy();
  expect(screen.getByText(/显卡超过 6 秒没有新数据/)).toBeTruthy();
  expect(within(gpu).getByText('显卡数据过期了，先不显示进程。')).toBeTruthy();
  expect(within(gpu).queryByText('没有进程占用这张卡。')).toBeNull();
  expect(gpu.textContent).toContain('暂不可用 / 24.0 GiB');
  expect(gpu.textContent).not.toContain('0.0 /');
  expect(within(gpu).getByRole('button', { name: '停止 chatbot' }).hasAttribute('disabled')).toBe(true);
  expect(within(gpu).getByRole('button', { name: '重启 chatbot' }).hasAttribute('disabled')).toBe(true);

  // Saving a note while follow-up GET /api/host fails still retains the new note without reverting to the old note.
  const noteInput = within(gpu).getByLabelText('备注') as HTMLInputElement;
  fireEvent.input(noteInput, { target: { value: '主推理卡' } });
  await act(async () => {
    fireEvent.click(within(gpu).getByRole('button', { name: '保存备注' }));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(gpu.querySelector('.gpu-id')!.textContent).toContain('主推理卡');
  expect(noteInput.value).toBe('主推理卡');

  unmount();
  delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState;
});

it('keeps each GPU row open on its own and its note input next in tab order', async () => {
  await login('local-token');
  // Compile-time check for FrameworkVersion.removed_env_vars map contract.
  const fwWithRemovedEnv: FrameworkVersion = { ...sampleFramework, removed_env_vars: { LD_PRELOAD: '/tmp/hook.so' } };
  expect(fwWithRemovedEnv.removed_env_vars?.LD_PRELOAD).toBe('/tmp/hook.so');

  const gpu0 = {
    ...nvidiaHost.GPUs![0],
    StableID: 'GPU-uuid-0',
    StableIDSource: 'uuid',
    note: '卡0',
    monitored: true,
    process_filter: 'all' as const,
  };
  const gpu1 = {
    ...nvidiaHost.GPUs![0],
    Index: 1,
    Name: 'RTX 4090 Secondary',
    StableID: 'GPU-uuid-1',
    StableIDSource: 'uuid',
    note: '卡1',
    monitored: true,
    process_filter: 'all' as const,
  };
  handlers['GET /api/host'] = () => ({ ...nvidiaHost, GPUs: [gpu0, gpu1], live_stale: false, prefs_revision: 1 });

  render(<SettingsPage />);
  const gpu = await openGpu('GPU 0 RTX 4080 Laptop');
  await openGpu('GPU 1 RTX 4090 Secondary');
  // 展开第二张不会收起第一张，备注输入框排在本行的开关后面，不用跨过另一张卡。
  expect(within(gpu).getByRole('button', { name: '收起 GPU 0 的详情' }).getAttribute('aria-expanded')).toBe('true');
  const stops = [...document.querySelectorAll<HTMLElement>('.gpu-list button, .gpu-list input, .gpu-list select')];
  const note = within(gpu).getByLabelText('备注');
  expect(stops.indexOf(note)).toBe(stops.indexOf(within(gpu).getByRole('switch')) + 1);
});

it('skips redundant initial framework reload via removed_version_ids and reconciles newly completed jobs regardless of browser clock skew', async () => {
  await login('local-token');
  const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(2_000_000_000_000);
  try {
    let frameworkReads = 0;
    handlers['GET /api/frameworks'] = () => {
      frameworkReads++;
      return { frameworks: [sampleFramework] };
    };
    // Completed historical job whose ID is confirmed removed by server skips reload even if finished_at is ahead of browser clock.
    handlers['GET /api/frameworks/downloads'] = () => ({
      jobs: [
        { ...download, id: 'deleted-hist', state: 'done', framework_version_id: 'fw-deleted', finished_at: 2_000_000_060_000 },
      ],
      removed_version_ids: ['fw-deleted'],
    });

    const first = render(<FrameworksPage />);
    await versionRow('llama.cpp b12977');
    await screen.findByRole('button', { name: /以前的安装任务/ });
    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => expect(requests.filter(r => r.path === '/api/frameworks/downloads')).toHaveLength(2));
    expect(frameworkReads).toBe(1);
    first.unmount();

    // Newly completed job missing from initial list and NOT in removed_version_ids reconciles once even when browser clock is far ahead of server finished_at.
    let freshReads = 0;
    const freshFw: FrameworkVersion = { ...sampleFramework, id: 'fw-fresh', version: 'b13123', updated_at: 1_700_000_000_000 };
    handlers['GET /api/frameworks'] = () => {
      freshReads++;
      return { frameworks: freshReads === 1 ? [sampleFramework] : [sampleFramework, freshFw] };
    };
    handlers['GET /api/frameworks/downloads'] = () => ({
      jobs: [
        { ...download, id: 'fresh-skew', state: 'done', framework_version_id: freshFw.id, finished_at: 1_700_000_000_000 },
      ],
      removed_version_ids: ['fw-deleted'],
    });

    const second = render(<FrameworksPage />);
    await versionRow('llama.cpp b13123');
    expect(freshReads).toBe(2);
    second.unmount();

    // Existing ready framework whose updated_at lags behind a completed job still triggers reconciliation once.
    let staleReads = 0;
    const staleFw: FrameworkVersion = { ...sampleFramework, probe_status: 'ready', updated_at: 1000 };
    handlers['GET /api/frameworks'] = () => {
      staleReads++;
      return {
        frameworks: [staleReads === 1 ? staleFw : { ...staleFw, version: 'b13001', updated_at: 2000 }],
      };
    };
    handlers['GET /api/frameworks/downloads'] = () => ({
      jobs: [
        { ...download, id: 'stale-existing', state: 'completed', framework_version_id: staleFw.id, finished_at: 2000 },
      ],
      removed_version_ids: [],
    });

    render(<FrameworksPage />);
    await versionRow('llama.cpp b13001');
    expect(staleReads).toBe(2);
  } finally {
    nowSpy.mockRestore();
  }
});

it('distinguishes invalid per-process VRAM (UsedVRAMValid=false) from genuine 0 MiB in HardwareSection', async () => {
  await login('local-token');
  const gpu0 = {
    ...nvidiaHost.GPUs![0],
    StableID: 'GPU-uuid-0',
    StableIDSource: 'uuid',
    monitored: true,
    Processes: [
      { PID: 2001, Name: 'wsl-worker', Type: 'C', UsedVRAMBytes: 0, UsedVRAMValid: false },
      { PID: 2002, Name: 'idle-ctx', Type: 'C', UsedVRAMBytes: 0, UsedVRAMValid: true },
      { PID: 2003, Name: 'normal-worker', Type: 'C', UsedVRAMBytes: 512 * MiB },
    ],
  };
  handlers['GET /api/host'] = () => ({ ...nvidiaHost, GPUs: [gpu0], live_stale: false, prefs_revision: 1 });

  render(<SettingsPage />);
  const gpu = await openGpu('GPU 0 RTX 4080 Laptop');

  const rowOf = (name: string) => within(gpu).getByText(name).closest<HTMLElement>('.proc-row')!;
  expect(rowOf('wsl-worker').lastElementChild!.textContent).toBe('不可用');
  expect(rowOf('wsl-worker').textContent).not.toContain('0 MiB');
  expect(rowOf('idle-ctx').lastElementChild!.textContent).toBe('0 MiB');
  expect(rowOf('normal-worker').lastElementChild!.textContent).toBe('512 MiB');
});

it('renders disconnected managed instance status with warning badge and disables instance controls in HardwareSection', async () => {
  await login('local-token');
  const gpu0 = {
    ...nvidiaHost.GPUs![0],
    StableID: 'GPU-uuid-0',
    StableIDSource: 'uuid',
    monitored: true,
    managed_instances: [{ id: 'inst-1', name: 'chatbot', state: 'disconnected' }],
  };
  handlers['GET /api/host'] = () => ({ ...nvidiaHost, GPUs: [gpu0], live_stale: false, prefs_revision: 1 });

  render(<SettingsPage />);
  const gpu = await openGpu('GPU 0 RTX 4080 Laptop');
  expect(within(gpu).getByText('连接断开').querySelector('.status-dot.warn')).toBeTruthy();
  expect(within(gpu).getByRole('button', { name: '启动 chatbot' }).hasAttribute('disabled')).toBe(true);
  expect(within(gpu).getByRole('button', { name: '重启 chatbot' }).hasAttribute('disabled')).toBe(true);
});

it('runs initial removed_version_ids batch reconciliation on manual refresh after initial downloads fetch fails', async () => {
  await login('local-token');
  let frameworkReads = 0;
  let downloadsCalls = 0;
  const freshFw: FrameworkVersion = { ...sampleFramework, id: 'fw-after-fail', version: 'b13400', updated_at: 1800000005000 };

  handlers['GET /api/frameworks'] = () => {
    frameworkReads++;
    return { frameworks: frameworkReads === 1 ? [sampleFramework] : [sampleFramework, freshFw] };
  };
  handlers['GET /api/frameworks/downloads'] = () => {
    downloadsCalls++;
    if (downloadsCalls === 1) {
      throw new TypeError('Downloads endpoint temporarily unavailable');
    }
    return {
      jobs: [
        { ...download, id: 'removed-only', state: 'done', framework_version_id: 'fw-deleted', finished_at: 1800000001000 },
        { ...download, id: 'fresh-1', state: 'done', framework_version_id: freshFw.id, finished_at: 1800000005000 },
        { ...download, id: 'fresh-2', state: 'done', framework_version_id: freshFw.id, finished_at: 1800000006000 },
      ],
      removed_version_ids: ['fw-deleted'],
    };
  };

  const first = render(<FrameworksPage />);
  await screen.findByText(/Downloads endpoint temporarily unavailable/);
  expect(frameworkReads).toBe(1);

  // Manual refresh after initial failure executes batch reconciliation once (not once per done job).
  fireEvent(document, new Event('visibilitychange'));
  await versionRow('llama.cpp b13400');
  expect(frameworkReads).toBe(2);
  first.unmount();

  // Case 2: initial fetch fails, manual refresh returns ONLY a job in removed_version_ids -> skips redundant reload.
  let removedOnlyFrameworkReads = 0;
  let removedOnlyDownloadsCalls = 0;
  handlers['GET /api/frameworks'] = () => {
    removedOnlyFrameworkReads++;
    return { frameworks: [sampleFramework] };
  };
  handlers['GET /api/frameworks/downloads'] = () => {
    removedOnlyDownloadsCalls++;
    if (removedOnlyDownloadsCalls === 1) {
      throw new TypeError('Initial failure');
    }
    return {
      jobs: [
        { ...download, id: 'removed-only-2', state: 'done', framework_version_id: 'fw-removed', finished_at: 1800000001000 },
      ],
      removed_version_ids: ['fw-removed'],
    };
  };

  render(<FrameworksPage />);
  await screen.findByText(/Initial failure/);
  fireEvent.click(screen.getByRole('button', { name: '重新读取' }));
  await screen.findByRole('button', { name: /以前的安装任务/ });
  expect(screen.queryByText(/Initial failure/)).toBeNull();
  expect(removedOnlyFrameworkReads).toBe(1);
});

it('resets LaunchPage form state when switching /launch query parameters on the same route in App', async () => {
  await login('local-token');
  const vllmFw: FrameworkVersion = {
    ...sampleFramework,
    id: 'fw-vllm',
    framework: 'vllm',
    version: '0.29.0',
    install_kind: 'venv',
    install_root: '/data/frameworks/vllm',
    binary_path: '/data/frameworks/vllm/bin/vllm',
    capabilities: {
      '--max-model-len': { ...sampleFramework.capabilities!['--ctx-size'], canonical: '--max-model-len', description: '最大上下文' },
    },
    unknown_flags: null,
  };
  handlers['GET /api/frameworks'] = () => ({ frameworks: [sampleFramework, vllmFw] });
  handlers['GET /api/models/scan'] = () => ({ dirs: [], models: [], truncated: false });

  history.replaceState(null, '', '/launch?framework=llama.cpp&version=fw-1');
  render(<App />);
  /** 等框架版本读完，再把收起的几行点开。 */
  const openFolds = async (version: string) => {
    await waitFor(() => expect(document.querySelector('.fw-card[aria-pressed="true"]')?.textContent).toContain(version));
    for (const button of document.querySelectorAll('.launch .fold-btn[aria-expanded="false"]')) fireEvent.click(button);
  };
  await openFolds(sampleFramework.version);

  fireEvent.input(screen.getByLabelText('多模态投影文件（--mmproj）'), { target: { value: '/models/mmproj.gguf' } });
  fireEvent.change(screen.getByLabelText('参数名'), { target: { value: '--ctx-size' } });
  fireEvent.input(screen.getByLabelText('参数值'), { target: { value: '16384' } });
  fireEvent.click(screen.getByRole('button', { name: '添加参数' }));
  expect(screen.getByText('--ctx-size', { selector: 'code' })).toBeTruthy();

  // Navigate to same /launch route with different framework/version query params via popstate.
  history.pushState(null, '', '/launch?framework=vllm&version=fw-vllm');
  fireEvent(window, new PopStateEvent('popstate'));

  await openFolds('0.29.0');
  expect(screen.queryByText('--ctx-size', { selector: 'code' })).toBeNull();
  expect(screen.queryByLabelText('多模态投影文件（--mmproj）')).toBeNull();
});

it('applyGpuPrefsToHost only patches strictly lagging host revisions, preserves scope_changed_at, and maintains prefs_changed_at and supported_monitored_count', () => {
  const baseHost: HostSnapshot = {
    ...nvidiaHost,
    prefs_revision: 3,
    GPUs: [
      {
        ...nvidiaHost.GPUs![0],
        StableID: 'GPU-nv-0',
        TotalVRAMBytes: 24 * GiB,
        Vendor: 'NVIDIA',
        TelemetrySupported: true,
        note: '旧备注',
        monitored: true,
        process_filter: 'all',
      },
      {
        ...nvidiaHost.GPUs![0],
        Index: 1,
        StableID: 'GPU-amd-1',
        Name: 'Radeon RX 7900 XTX',
        Vendor: 'AMD',
        TotalVRAMBytes: 24 * GiB,
        TelemetrySupported: false,
        note: '',
        monitored: true,
        process_filter: 'all',
      },
    ],
    gpu_scope: {
      state: 'ok',
      monitored_count: 2,
      supported_monitored_count: 1,
      total_count: 2,
      monitored_vram_bytes: 24 * GiB,
      prefs_changed_at: 1800000001000,
      scope_changed_at: 1800000000500,
    },
  };

  // Equal or newer backend prefs_revision must NOT be overwritten by local prefs patch.
  const equalPrefs = {
    revision: 3,
    changed_at: 1800000009999,
    items: {
      'GPU-nv-0': { note: '本地旧补丁', monitored: false, process_filter: 'hide_graphics' as const },
    },
  };
  expect(applyGpuPrefsToHost(baseHost, equalPrefs)).toBe(baseHost);

  const olderPrefs = { ...equalPrefs, revision: 2 };
  expect(applyGpuPrefsToHost(baseHost, olderPrefs)).toBe(baseHost);

  // Strictly lagging backend prefs_revision (< prefs.revision) applies patch while keeping original scope_changed_at,
  // writing prefs_changed_at, and computing supported_monitored_count accurately across mixed NVIDIA + AMD GPUs.
  const newerPrefs = {
    revision: 4,
    changed_at: 1800000008000,
    items: {
      'GPU-nv-0': { note: '主推理卡', monitored: true, process_filter: 'compute_managed' as const },
      'GPU-amd-1': { note: '集显', monitored: false, process_filter: 'all' as const },
    },
  };
  const merged = applyGpuPrefsToHost(baseHost, newerPrefs);
  expect(merged.prefs_revision).toBe(4);
  expect(merged.GPUs?.[0].note).toBe('主推理卡');
  expect(merged.GPUs?.[1].monitored).toBe(false);
  expect(merged.gpu_scope).toEqual({
    state: 'ok',
    monitored_count: 1,
    supported_monitored_count: 1,
    total_count: 2,
    monitored_vram_bytes: 24 * GiB,
    prefs_changed_at: 1800000008000,
    scope_changed_at: 1800000000500,
  });

  // Turning off all GPUs switches state to all_unmonitored with supported_monitored_count=0 while still keeping original scope_changed_at.
  const allOff = applyGpuPrefsToHost(baseHost, {
    revision: 5,
    changed_at: 1800000009000,
    items: {
      'GPU-nv-0': { note: '关闭监控', monitored: false, process_filter: 'all' },
      'GPU-amd-1': { note: '', monitored: false, process_filter: 'all' },
    },
  });
  expect(allOff.gpu_scope).toEqual({
    state: 'all_unmonitored',
    monitored_count: 0,
    supported_monitored_count: 0,
    total_count: 2,
    monitored_vram_bytes: 0,
    prefs_changed_at: 1800000009000,
    scope_changed_at: 1800000000500,
  });
});

it('asks before stopping a starting GPU-managed instance and cancels if its revision changed', async () => {
  await login('local-token');
  let gpu = {
    ...nvidiaHost.GPUs![0]!,
    StableID: 'GPU-uuid-0', StableIDSource: 'uuid' as const, PCIBusID: '0000:01:00.0',
    note: '', monitored: true, process_filter: 'all' as const,
    managed_instances: [{ id: 'inst-1', name: 'chatbot', state: 'starting', revision_id: 'rev-1' }],
  };
  let hostState: HostSnapshot = { ...nvidiaHost, GPUs: [gpu], live_stale: false, prefs_revision: 1 };
  handlers['GET /api/host'] = () => hostState;
  handlers['PUT /api/settings/gpus'] = () => ({ revision: 2, changed_at: 1800000005000, items: {
    'GPU-uuid-0': { note: '', monitored: false, process_filter: 'all' },
  } });
  handlers['POST /api/instances/inst-1/stop'] = () => ({ ok: true });
  render(<SettingsPage />);
  const row = await openGpu('GPU 0 RTX 4080 Laptop');
  fireEvent.click(within(row).getByRole('button', { name: '停止 chatbot' }));
  expect(screen.getByRole('button', { name: '确认停止' })).toBeTruthy();
  expect(requests.some(req => req.method === 'POST' && req.path.endsWith('/stop'))).toBe(false);

  gpu = { ...gpu, managed_instances: [{ ...gpu.managed_instances[0]!, revision_id: 'rev-2' }] };
  hostState = { ...hostState, GPUs: [gpu] };
  fireEvent.click(within(row).getByRole('switch', { name: '监控 GPU 0' }));
  await screen.findByText('配置变了，刚才的确认已经取消');
  await waitFor(() => expect(document.activeElement).toBe(within(row).getByRole('button', { name: '停止 chatbot' })));
  expect(screen.queryByRole('button', { name: '确认停止' })).toBeNull();
  expect(requests.some(req => req.method === 'POST' && req.path.endsWith('/stop'))).toBe(false);
});

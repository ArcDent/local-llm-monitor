import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FrameworkVersion, HostSnapshot, RefreshDiff, RemoteStatus } from '../../src/api/types';
import { login, logout, session } from '../../src/auth/session';
import { hiddenCharts, saveChartPreferences } from '../../src/charts/preferences';
import { App } from '../../src/App';
import { FrameworksPage } from '../../src/pages/frameworks/FrameworksPage';
import { SettingsPage } from '../../src/pages/settings/SettingsPage';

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
  await screen.findByText('llama.cpp b12977');

  fireEvent.click(screen.getByRole('button', { name: '查看参数' }));
  expect(screen.getByText('上下文长度')).toBeTruthy();
  expect(screen.queryByText('--experimental-foo')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '展开未知参数（1）' }));
  expect(screen.getByText('--experimental-foo')).toBeTruthy();
  expect(screen.getByText('未知参数')).toBeTruthy();
  expect(screen.getByText('Experimental option from help')).toBeTruthy();

  // First register fails due to missing shared library -> shows stderr + lib path hint.
  fireEvent.input(screen.getByLabelText('程序路径（llama-server）'), { target: { value: '/opt/llama-b13000/llama-server' } });
  fireEvent.click(screen.getByRole('button', { name: '登记框架版本' }));
  await screen.findByText(/libcuda\.so\.1/);
  expect(screen.getByText(/补充对应目录后重试/)).toBeTruthy();

  // Retry with lib_paths succeeds.
  fireEvent.input(screen.getByLabelText(/运行库目录路径/), { target: { value: '/usr/local/cuda/lib64, /opt/lib' } });
  fireEvent.click(screen.getByRole('button', { name: '登记框架版本' }));
  await screen.findByText('框架版本已登记：llama.cpp b13000');
  const regCalls = requests.filter(r => r.method === 'POST' && r.path === '/api/frameworks');
  expect(regCalls[1].body).toEqual({
    binary_path: '/opt/llama-b13000/llama-server',
    lib_paths: ['/usr/local/cuda/lib64', '/opt/lib'],
  });

  // Refresh probe displays added/removed flags and affected instances warning.
  fireEvent.click(await screen.findByRole('button', { name: '刷新探测' }));
  await screen.findByText('--new-fit');
  expect(screen.getByText('--old-cache')).toBeTruthy();
  expect(fetchMock.mock.calls.some(([path]) => path === '/api/frameworks/fw-1/refresh?force=1')).toBe(true);
  expect(screen.getByText('chatbot')).toBeTruthy();
  expect(screen.getByText(/下次启动或重启将被阻止[\s\S]*正在运行的进程不受影响/)).toBeTruthy();

  // Delete in-use framework displays backend rejection listing instances.
  fireEvent.click(await screen.findByRole('button', { name: '删除登记' }));
  await screen.findByText('框架版本仍被实例使用，不能删除：chatbot');
});

it('reloads a failed probe and clears its previous diff without losing the error', async () => {
  await login('local-token');
  handlers['POST /api/frameworks/fw-1/refresh'] = () => ({ version: sampleFramework, changed: true, added_flags: ['--added'] });
  render(<FrameworksPage />);
  fireEvent.click(await screen.findByRole('button', { name: '刷新探测' }));
  await screen.findByText('--added');
  handlers['POST /api/frameworks/fw-1/refresh'] = () => ({ status: 400, body: { code: 'probe_failed', error: '无法读取帮助信息' } });
  handlers['GET /api/frameworks'] = () => ({ frameworks: [{ ...sampleFramework, probe_status: 'failed', probe_error: '程序不可用' }] });
  fireEvent.click(await screen.findByRole('button', { name: '刷新探测' }));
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
  await screen.findByText('llama.cpp b12977');
  expect(screen.queryByText(/仅限本机操作|仅本机可改/)).toBeNull();
  expect((screen.getByLabelText('程序路径（llama-server）') as HTMLInputElement).disabled).toBe(false);
  for (const name of ['登记框架版本', '刷新探测', '删除登记']) {
    expect(screen.getByRole('button', { name }).hasAttribute('disabled')).toBe(false);
  }
  fireEvent.click(screen.getByRole('button', { name: '查看参数' }));
  expect(screen.queryByText('--port')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '展开其他已知参数（1）' }));
  expect(screen.getByText('受保护专用字段')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '收起其他已知参数（1）' }));
  const search = screen.getByRole('searchbox');
  fireEvent.input(search, { target: { value: '端口' } });
  expect(screen.getByText('--port')).toBeTruthy();
  expect(screen.queryByText('--ctx-size')).toBeNull();
  fireEvent.input(search, { target: { value: 'EXPERIMENTAL' } });
  expect(screen.getByText('Experimental option from help')).toBeTruthy();
  fireEvent.input(search, { target: { value: '' } });
  expect(screen.queryByText('--port')).toBeNull();
  expect(screen.queryByText('--experimental-foo')).toBeNull();
});

it('displays CPU, memory, NVIDIA processes, and updates on reprobe to no-NVIDIA, AMD, WSL2, and linger warnings', async () => {
  await login('local-token');
  handlers['POST /api/host/reprobe'] = () => degradedHost;

  render(<SettingsPage />);
  await screen.findByText('Intel Core i9-13900H');
  expect(screen.getByText('14 核 / 20 线程')).toBeTruthy();
  expect(screen.getByText('6 性能核 / 8 能效核')).toBeTruthy();
  expect(screen.getByText('AVX2: 支持')).toBeTruthy();
  expect(screen.getByText('AVX-512: 不支持')).toBeTruthy();
  expect(screen.getByText(/不含 swap/)).toBeTruthy();
  expect(screen.getByText('RTX 4080 Laptop')).toBeTruthy();
  expect(screen.getByText('llama-server')).toBeTruthy();
  expect(screen.getByText('gnome-shell')).toBeTruthy();
  expect(screen.getByText('计算 (C)')).toBeTruthy();
  expect(screen.getByText('图形 (G)')).toBeTruthy();

  // Trigger manual reprobe -> degraded host snapshot.
  fireEvent.click(screen.getByRole('button', { name: '重新检测' }));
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

  // Compact session identity badge in page header; no verbose two-column permissions card.
  expect(screen.getByText('当前会话身份：本机')).toBeTruthy();
  expect(screen.queryByRole('region', { name: '会话身份与权限边界' })).toBeNull();

  // Guidance points to local terminal CLI commands and never tells users to read token from key file.
  expect(container.textContent).toContain('local-llm-monitor open');
  expect(container.textContent).toContain('local-llm-monitor remote enable');
  expect(container.textContent).toContain('local-llm-monitor remote reset-token');
  expect(container.textContent).not.toContain('密钥文件');

  // Enable LAN listen without TLS -> shows tls_required error.
  fireEvent.click(screen.getByLabelText('启用远程访问'));
  fireEvent.input(screen.getByLabelText('监听地址与端口'), { target: { value: '192.168.1.10:8765' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await screen.findByText('这个地址的流量不加密，需要先配 TLS 证书');

  // Switch to Tailscale address -> saves cleanly.
  fireEvent.input(screen.getByLabelText('监听地址与端口'), { target: { value: '100.64.0.10:8765' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await screen.findByText('远程访问配置已保存');
  expect(screen.getByText(/监听中/)).toBeTruthy();

  // Reset remote token with confirmation and verify CLI guidance & no token secret displayed.
  fireEvent.click(screen.getByRole('button', { name: '重置远程访问令牌' }));
  const dialog = await screen.findByRole('dialog', { name: '确认重置远程访问令牌' });
  expect(dialog.textContent).toContain('新令牌不会在网页中展示');
  expect(dialog.textContent).toContain('local-llm-monitor remote reset-token');
  expect(dialog.textContent).not.toContain('密钥文件');
  fireEvent.click(within(dialog).getByRole('button', { name: '确认' }));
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
  expect(screen.getByText('当前会话身份：远程')).toBeTruthy();
  expect(screen.queryByRole('region', { name: '会话身份与权限边界' })).toBeNull();
  expect(screen.queryByText(/仅限本机/)).toBeNull();
  for (const name of ['保存', '重置本机访问令牌', '重置远程访问令牌']) {
    expect(screen.getByRole('button', { name }).hasAttribute('disabled')).toBe(false);
  }
  const writes = () => requests.filter(r => r.method === 'POST' && r.path === '/api/settings/remote');
  const save = screen.getByRole('button', { name: '保存' });
  const enabled = screen.getByLabelText('启用远程访问') as HTMLInputElement;
  const listen = screen.getByLabelText('监听地址与端口') as HTMLInputElement;
  expect(enabled.disabled || listen.disabled).toBe(false);
  fireEvent.click(enabled);
  fireEvent.click(save);
  const dialog = await screen.findByRole('dialog');
  expect(dialog.textContent).toContain('关闭远程访问');
  expect(dialog.textContent).toContain('local-llm-monitor remote enable');
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  fireEvent.click(enabled);
  fireEvent.input(listen, { target: { value: '100.64.0.10:8766' } });
  fireEvent.click(save);
  const changed = await screen.findByRole('dialog');
  expect(changed.textContent).toContain('当前远程连接可能断开');
  expect(changed.textContent).toContain('100.64.0.10:8766');
  expect(writes()).toHaveLength(0);
  fireEvent.click(within(changed).getByRole('button', { name: '确认' }));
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
  const save = screen.getByRole('button', { name: '保存' });
  fireEvent.click(save);
  expect(screen.getByText('配置未发生变化')).toBeTruthy();
  fireEvent.input(screen.getByLabelText(/允许访问的主机名/), { target: { value: ' A.example , z.example\n  \n a.example ' } });
  await act(async () => { fireEvent.click(save); });
  expect(screen.getByText('配置未发生变化')).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(requests.filter(r => r.method === 'POST' && r.path === '/api/settings/remote')).toHaveLength(0);
});

it('never opens the remote settings and token confirmations together', async () => {
  await login('remote-token');
  render(<SettingsPage />);
  await screen.findByDisplayValue(baseRemote.config.listen);
  fireEvent.click(screen.getByLabelText('启用远程访问'));
  const reset = screen.getByRole('button', { name: '重置远程访问令牌' });
  const save = screen.getByRole('button', { name: '保存' });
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
  const { container } = render(<SettingsPage />);
  await screen.findByText(/监听中/);
  fireEvent.input(container.querySelector(`#remote-${field}`)!, { target: { value: field === 'allowed-hosts' ? 'new.example' : '/tls/new' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  const dialog = screen.getByRole('dialog');
  expect(dialog.textContent).toContain('local-llm-monitor open');
  expect(dialog.textContent).toContain('local-llm-monitor remote enable --listen <IP:端口>');
  expect(dialog.textContent).toContain('--allowed-host <主机名>');
  expect(dialog.textContent).toMatch(/--tls-cert.*--tls-key/);
  expect(requests.some(r => r.method === 'POST' && r.path === '/api/settings/remote')).toBe(false);
});

it('focuses cancel, cycles Tab inside the confirmation, and returns focus on Escape or cancel', async () => {
  await login('remote-token');
  render(<SettingsPage />);
  await screen.findByDisplayValue(baseRemote.config.listen);
  const reset = screen.getByRole('button', { name: '重置远程访问令牌' });
  reset.focus();
  fireEvent.click(reset);
  const dialog = within(screen.getByRole('dialog'));
  const cancel = dialog.getByRole('button', { name: '取消' });
  const confirm = dialog.getByRole('button', { name: '确认' });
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
  render(<SettingsPage />);
  await screen.findByDisplayValue(baseRemote.config.listen);
  fireEvent.input(screen.getByLabelText('监听地址与端口'), { target: { value: '100.64.0.10:8766' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  const dialog = screen.getByRole('dialog');
  const backdrop = dialog.parentElement!;
  vi.spyOn(backdrop, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 600));
  const confirm = within(dialog).getByRole('button', { name: '确认' });
  fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  expect(confirm.isConnected).toBe(true);
  expect(backdrop.getAttribute('aria-hidden')).toBe('true');
  expect(backdrop.hasAttribute('inert')).toBe(true);
  expect(backdrop.inert).toBe(true);
  await act(async () => { fireEvent.click(confirm); });
  expect(requests.some(r => r.method === 'POST' && r.path === '/api/settings/remote')).toBe(false);
});

it('warns a remote user before resetting their own token, then clears the session without displaying a replacement', async () => {
  await login('remote-token');
  handlers['POST /api/settings/tokens/remote/reset'] = () => ({ ok: true });
  render(<SettingsPage />);
  fireEvent.click(screen.getByRole('button', { name: '重置远程访问令牌' }));
  const modal = await screen.findByRole('dialog');
  expect(modal.textContent).toContain('立即断开当前远程会话');
  expect(modal.textContent).toContain('local-llm-monitor remote reset-token');
  expect(requests.some(r => r.path.endsWith('/reset'))).toBe(false);
  fireEvent.click(within(modal).getByRole('button', { name: '确认' }));
  await waitFor(() => expect(session.value).toBeNull());
  expect(requests.filter(r => r.path.endsWith('/reset'))).toHaveLength(1);
  expect(localStorage.length).toBe(0);
});

it('saves the grouped chart selection and restores the default by sending an empty hidden list', async () => {
  await login('remote-token');
  handlers['GET /api/settings/dashboard-charts'] = () => ({ hidden: ['ttft'] });
  handlers['PUT /api/settings/dashboard-charts'] = ({ body }) => body;
  render(<SettingsPage />);
  const card = within(screen.getByRole('region', { name: '首页图表显示' }));
  const latency = await card.findByRole('group', { name: '延迟' });
  expect(card.getAllByRole('group')).toHaveLength(4);
  expect(card.getAllByRole('checkbox')).toHaveLength(13);
  expect((within(latency).getByLabelText('首 token 延迟') as HTMLInputElement).checked).toBe(false);
  fireEvent.click(within(latency).getByLabelText('token 间隔'));
  fireEvent.click(card.getByRole('button', { name: '保存图表设置' }));
  await card.findByText('图表设置已保存');
  fireEvent.click(card.getByRole('button', { name: '全选 / 恢复默认' }));
  expect(card.getAllByRole('checkbox', { checked: true })).toHaveLength(13);
  fireEvent.click(card.getByRole('button', { name: '保存图表设置' }));
  await card.findByText('图表设置已保存');
  expect(requests.filter(r => r.method === 'PUT').map(r => r.body)).toEqual([{ hidden: ['ttft', 'itl'] }, { hidden: [] }]);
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
  render(<App />);
  await screen.findByRole('region', { name: '生成吞吐' });
  fireEvent.click(screen.getByRole('link', { name: '本机与设置' }));
  fireEvent.click(await screen.findByLabelText('生成吞吐'));
  fireEvent.click(screen.getByRole('button', { name: '保存图表设置' }));
  fireEvent.click(screen.getByRole('link', { name: '看板' }));
  await screen.findByRole('region', { name: '提示处理吞吐' });
  vi.useFakeTimers();
  await act(async () => { resolveOld(); await vi.advanceTimersByTimeAsync(0); });
  expect(screen.queryByRole('region', { name: '生成吞吐' })).toBeNull();
  await act(async () => { finishSave(); await vi.advanceTimersByTimeAsync(0); });
  expect(requests.filter(r => r.method === 'PUT').map(r => r.body)).toEqual([{ hidden: ['generation_throughput'] }]);
  expect(screen.queryByRole('region', { name: '生成吞吐' })).toBeNull();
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
  expect(screen.getByText('本机')).toBeTruthy();

  const transition = () => container.querySelector('.view-pane')?.getAttribute('data-transition');
  expect(transition()).toBe('fade');
  fireEvent.click(within(nav).getByRole('link', { name: '接管' }));
  await screen.findByRole('heading', { name: '接管本机服务' });
  expect(window.location.pathname).toBe('/takeover');
  expect(transition()).toBe('slide-left');

  fireEvent.click(within(nav).getByRole('link', { name: '框架版本' }));
  await screen.findByRole('heading', { name: '框架版本管理' });
  expect(window.location.pathname).toBe('/frameworks');

  fireEvent.click(within(nav).getByRole('link', { name: '本机与设置' }));
  await screen.findByRole('heading', { name: '本机硬件与远程访问设置' });
  expect(window.location.pathname).toBe('/settings');

  fireEvent.click(within(nav).getByRole('link', { name: '看板' }));
  expect(transition()).toBe('slide-right');
  history.pushState(null, '', '/instances/inst-1');
  fireEvent(window, new PopStateEvent('popstate'));
  expect(transition()).toBe('drill-in');
  fireEvent.click(within(nav).getByRole('link', { name: '看板' }));
  expect(transition()).toBe('drill-out');

  // Logout returns to login screen.
  fireEvent.click(screen.getByRole('button', { name: '退出登录' }));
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
  expect(registered.queryByText('尚未登记任何框架版本')).toBeNull();
  const alert = await registered.findByRole('alert');
  expect(alert.textContent).toContain('无法连接服务端');
  expect(alert.textContent).toContain('Failed to fetch');
  expect(registered.queryByText('尚未登记任何框架版本')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '登记框架版本' }));
  expect(screen.getByText('请填写程序路径')).toBeTruthy();
  handlers['GET /api/frameworks'] = () => ({ frameworks: [] });
  fireEvent.click(registered.getByRole('button', { name: '重试' }));
  await registered.findByText('尚未登记任何框架版本');
  expect(registered.queryByRole('alert')).toBeNull();
  expect(screen.getByText('请填写程序路径')).toBeTruthy();
});

it('refreshes the framework list on scan and matches different symlinks by real path', async () => {
  await login('local-token');
  handlers['GET /api/frameworks'] = () => ({ frameworks: [] });
  render(<FrameworksPage />);
  await screen.findByText('尚未登记任何框架版本');
  const real_path = '/data/llama-server';
  handlers['GET /api/frameworks'] = () => ({ frameworks: [{ ...sampleFramework, real_path }] });
  handlers['GET /api/frameworks/discover'] = () => ({ candidates: [
    { binary_path: '/usr/bin/llama-server', real_path, sources: ['path'], registered: false },
  ] });
  fireEvent.click(screen.getByRole('button', { name: '扫描本机已有框架' }));
  await screen.findByText('/usr/bin/llama-server');
  expect(screen.getByText('已登记 b12977')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '一键登记' })).toBeNull();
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
  fireEvent.click(screen.getByRole('button', { name: '扫描本机已有框架' }));
  await screen.findByText('/usr/bin/llama-server');
  expect(screen.getByText('已登记 b12977')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '一键登记' })).toBeNull();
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
  const input = await screen.findByLabelText('当前框架目录') as HTMLInputElement;
  expect(input.value).toBe('/data/frameworks');
  fireEvent.input(input, { target: { value: '/opt/new' } });
  fireEvent.click(screen.getByRole('button', { name: '保存框架目录' }));
  await screen.findByText('自定义目录');
  fireEvent.click(screen.getByRole('button', { name: '恢复默认' }));
  await waitFor(() => expect(input.value).toBe('/data/frameworks'));
  expect(requests.filter(r => r.method === 'PUT').map(r => r.body)).toEqual([{ dir: '/opt/new' }, { dir: '' }]);
  fireEvent.click(screen.getByRole('button', { name: '扫描本机已有框架' }));
  await screen.findByText(/仅展示部分结果/);
  expect(screen.getByText('运行中进程')).toBeTruthy();
  expect(screen.getByText('PATH')).toBeTruthy();
  expect(screen.getByText('已登记 b12977')).toBeTruthy();
  const registerCalls = () => requests.filter(r => r.method === 'POST' && r.path === '/api/frameworks');
  expect(registerCalls()).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: '一键登记' }));
  await screen.findByText('找不到 libcuda.so');
  expect(registerCalls()[0].body).toEqual({ binary_path: '/opt/test/llama-server', lib_paths: ['/opt/test/lib'] });
  const added = { ...sampleFramework, id: 'fw-2', binary_path: '/opt/test/llama-server', version: 'b13001' };
  handlers['POST /api/frameworks'] = () => added;
  handlers['GET /api/frameworks'] = () => ({ frameworks: [sampleFramework, added] });
  fireEvent.input(screen.getByLabelText(/补填运行库路径/), { target: { value: '/opt/test/lib\n/usr/lib/cuda' } });
  fireEvent.click(screen.getByRole('button', { name: '重试登记' }));
  await screen.findByText('已登记 b13001');
  expect(registerCalls()[1].body).toEqual({ binary_path: '/opt/test/llama-server', lib_paths: ['/opt/test/lib', '/usr/lib/cuda'] });
  expect(requests.filter(r => r.method === 'GET' && r.path === '/api/frameworks')).toHaveLength(3);
  handlers['DELETE /api/frameworks/fw-1'] = () => ({ ok: true });
  handlers['GET /api/frameworks'] = () => ({ frameworks: [added] });
  fireEvent.click(within(screen.getByText('llama.cpp b12977').closest('tr')!).getByRole('button', { name: '删除登记' }));
  await screen.findByRole('button', { name: '一键登记' });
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
  handlers['GET /api/frameworks/downloads'] = () => ({ jobs: [
    { ...download, state: 'done', framework_version_id: added.id, finished_at: Date.now() },
    { ...download, id: 'old', state: 'done', framework_version_id: 'deleted', finished_at: 1 },
    { ...download, id: 'known', state: 'done', framework_version_id: sampleFramework.id, finished_at: Date.now() },
  ] });
  render(<FrameworksPage />);
  await screen.findAllByText('已完成登记');
  expect(reads).toBe(1);
  finishList({ frameworks: [sampleFramework] });
  await screen.findByText('llama.cpp b13001');
  const refresh = screen.getByRole('button', { name: '刷新任务' });
  fireEvent.click(refresh);
  await waitFor(() => expect(refresh.hasAttribute('disabled')).toBe(false));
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
    fireEvent.click(screen.getByRole('button', { name: '取消下载' }));
    finishPoll();
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(screen.getByText('取消前已登记')).toBeTruthy();
  expect(screen.queryByText('旧轮询结果')).toBeNull();
  handlers['GET /api/frameworks/downloads'] = () => ({ jobs: [done] });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: '刷新任务' }));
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
  await screen.findByText('llama.cpp b12977');
  fireEvent.click(screen.getByRole('button', { name: '拉取可用版本' }));
  await screen.findByText('匹配本机显卡');
  expect(screen.getByText('预发布')).toBeTruthy();
  const select = screen.getByLabelText('下载包') as HTMLSelectElement;
  expect(select.value).toBe('32');
  expect(screen.getByText('linux-cuda.zip').parentElement?.textContent).toContain('2 MiB');
  expect(screen.getByText('cudart.zip').parentElement?.textContent).toContain('3 MiB');
  expect(screen.getByText('合计下载大小：5 MiB')).toBeTruthy();
  fireEvent.change(select, { target: { value: '14' } });
  expect(screen.getByText('缺少官方摘要')).toBeTruthy();
  const submit = screen.getByRole('button', { name: '下载并校验登记' });
  expect(submit.hasAttribute('disabled')).toBe(true);
  fireEvent.change(select, { target: { value: '32' } });
  fireEvent.click(screen.getByRole('button', { name: '刷新版本列表' }));
  await waitFor(() => expect(submit.hasAttribute('disabled')).toBe(false));
  expect(fetchMock.mock.calls.some(([path]) => path === '/api/frameworks/releases?refresh=1')).toBe(true);
  vi.useFakeTimers();
  await act(async () => { fireEvent.click(submit); await vi.advanceTimersByTimeAsync(0); });
  expect(requests.find(r => r.method === 'POST' && r.path === '/api/frameworks/downloads')?.body).toEqual({ tag: 'b13001', asset_id: 32 });
  expect(screen.getByText('正在下载配套运行库')).toBeTruthy();
  expect(screen.getByText('主包 SHA-256 已通过')).toBeTruthy();
  expect(screen.getByText('配套 cudart 包 SHA-256 待校验')).toBeTruthy();
  expect((screen.getByRole('progressbar') as HTMLProgressElement).position).toBeCloseTo(.6);
  const polls = () => requests.filter(r => r.method === 'GET' && r.path === '/api/frameworks/downloads');
  handlers['GET /api/frameworks/downloads'] = () => ({ jobs: [{ ...download, state: 'done', stage_detail: '',
    downloaded_bytes: 5 * MiB, companion_sha256_ok: true }] });
  handlers['GET /api/frameworks'] = () => ({ frameworks: [{ ...sampleFramework, version: 'b13001' }] });
  await act(async () => { await vi.advanceTimersByTimeAsync(1499); });
  expect(polls()).toHaveLength(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(screen.getByText('llama.cpp b13001')).toBeTruthy();
  expect(screen.getByText('配套 cudart 包 SHA-256 已通过')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '取消下载' })).toBeNull();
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
  fireEvent.click(screen.getByRole('button', { name: '取消下载' }));
  await screen.findByText('已取消');
  expect(screen.queryByRole('button', { name: '取消下载' })).toBeNull();
  expect(requests.filter(r => r.method === 'DELETE').map(r => r.path)).toEqual(['/api/frameworks/downloads/job%2F1']);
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
  await screen.findByText('llama.cpp b12977');
  fireEvent.click(screen.getByRole('button', { name: '拉取可用版本' }));
  fireEvent.click(await screen.findByRole('button', { name: '下载并校验登记' }));
  await screen.findByText('正在下载配套运行库');
  expect(screen.getByRole('button', { name: '取消下载' })).toBeTruthy();
  expect(requests.filter(r => r.path === '/api/frameworks/downloads').map(r => r.method)).toEqual(['GET', 'POST', 'GET']);
  handlers['GET /api/frameworks/downloads'] = () => ({ jobs: [{ ...download, id: 'new', state: 'done' }] });
  handlers['GET /api/frameworks'] = () => ({ frameworks: [{ ...sampleFramework, version: download.tag }] });
  fireEvent.click(screen.getByRole('button', { name: '刷新任务' }));
  await screen.findByText('llama.cpp b13001');
});

it('shows known flags first and replaces obsolete remote restrictions in legacy framework records', async () => {
  await login('remote-token');
  handlers['GET /api/frameworks'] = () => ({ frameworks: [{ ...sampleFramework,
    capabilities: { '--ctx-size': { ...sampleFramework.capabilities!['--ctx-size'], common: false } },
    unknown_flags: [{ flag: '--legacy', description: '工具不了解此参数的含义，禁止远程修改' }],
  }] });
  render(<FrameworksPage />);
  fireEvent.click(await screen.findByRole('button', { name: '查看参数' }));
  expect(screen.getByText('--ctx-size')).toBeTruthy();
  expect(screen.getByText(/刷新探测.*更新参数分类/)).toBeTruthy();
  expect(screen.queryByText('--legacy')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '展开未知参数（1）' }));
  expect(screen.getByText('暂未获取参数说明，请点击刷新探测获取')).toBeTruthy();
  expect(screen.queryByText(/禁止远程修改/)).toBeNull();
});

it('rebinds the navigation glider and recomputes its position after logout and login', async () => {
  let left = 20;
  vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(() => left);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(60);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(30);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 40));
  const observers = new Map<Element, () => void>();
  vi.stubGlobal('ResizeObserver', class {
    constructor(private sync: () => void) {}
    observe(el: Element) { observers.set(el, this.sync); }
    disconnect() { for (const [el, sync] of observers) if (sync === this.sync) observers.delete(el); }
  });
  history.replaceState(null, '', '/settings');
  render(<App />);
  async function signIn() {
    fireEvent.input(await screen.findByLabelText('访问令牌'), { target: { value: 'local-token' } });
    fireEvent.click(screen.getByRole('button', { name: '登录' }));
    const nav = await screen.findByRole('navigation');
    await new Promise<number>(resolve => window.requestAnimationFrame(resolve));
    expect(nav.querySelector('.nav-glider.is-ready')).toBeTruthy();
    expect(observers.has(nav)).toBe(true);
    return nav;
  }
  const first = await signIn();
  fireEvent.click(screen.getByRole('button', { name: '退出登录' }));
  await screen.findByText('登录管理界面');
  expect(observers.has(first)).toBe(false);
  const nav = await signIn();
  const glider = nav.querySelector<HTMLElement>('.nav-glider')!;
  left = 85;
  observers.get(nav)!();
  expect(glider.style.getPropertyValue('--glider-x')).toBe('85px');
  left = 125;
  fireEvent(window, new Event('resize'));
  expect(glider.style.getPropertyValue('--glider-x')).toBe('125px');
});

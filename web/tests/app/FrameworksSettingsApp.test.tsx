import { cleanup, fireEvent, render, screen, within } from '@testing-library/preact';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FrameworkVersion, HostSnapshot, RefreshDiff, RemoteStatus } from '../../src/api/types';
import { login, logout } from '../../src/auth/session';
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
      description: 'context size',
    },
  },
  unknown_flags: [
    { flag: '--experimental-foo', remote_editable: false, description: '工具不了解此参数的含义，禁止远程修改' },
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
  const out = fn({ method, path: url.pathname, body });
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

  // Expand params and check unknown flag badge.
  fireEvent.click(screen.getByRole('button', { name: '查看参数' }));
  expect(screen.getByText('--experimental-foo')).toBeTruthy();
  expect(screen.getByText('未知参数 · 仅本机可改')).toBeTruthy();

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
  fireEvent.click(screen.getByRole('button', { name: '刷新探测' }));
  await screen.findByText('--new-fit');
  expect(screen.getByText('--old-cache')).toBeTruthy();
  expect(screen.getByText('chatbot')).toBeTruthy();
  expect(screen.getByText(/下次启动或重启将被阻止[\s\S]*正在运行的进程不受影响/)).toBeTruthy();

  // Delete in-use framework displays backend rejection listing instances.
  fireEvent.click(screen.getByRole('button', { name: '删除登记' }));
  await screen.findByText('框架版本仍被实例使用，不能删除：chatbot');
});

it('disables framework write actions and shows read-only banner in remote sessions', async () => {
  await login('remote-token');
  render(<FrameworksPage />);
  await screen.findByText('llama.cpp b12977');
  expect(screen.getByText(/仅限本机操作/)).toBeTruthy();

  expect((screen.getByLabelText('程序路径（llama-server）') as HTMLInputElement).disabled).toBe(true);
  expect(screen.getByRole('button', { name: '登记框架版本' }).hasAttribute('disabled')).toBe(true);
  expect(screen.getByRole('button', { name: '刷新探测' }).hasAttribute('disabled')).toBe(true);
  expect(screen.getByRole('button', { name: '删除登记' }).hasAttribute('disabled')).toBe(true);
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
  await screen.findByText('远程访问配置');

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

it('renders SettingsPage remote config and token reset as read-only in remote sessions', async () => {
  await login('remote-token');
  render(<SettingsPage />);
  await screen.findByText(/仅限本机会话操作/);

  expect(screen.getByText('当前会话身份：远程')).toBeTruthy();
  expect(screen.queryByRole('region', { name: '会话身份与权限边界' })).toBeNull();

  expect((screen.getByLabelText('启用远程访问') as HTMLInputElement).disabled).toBe(true);
  expect((screen.getByLabelText('监听地址与端口') as HTMLInputElement).disabled).toBe(true);
  expect(screen.getByRole('button', { name: '保存' }).hasAttribute('disabled')).toBe(true);
  expect(screen.getByRole('button', { name: '重置本机访问令牌' }).hasAttribute('disabled')).toBe(true);
  expect(screen.getByRole('button', { name: '重置远程访问令牌' }).hasAttribute('disabled')).toBe(true);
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

  // Navigate to takeover, frameworks, settings, and back to dashboard.
  fireEvent.click(within(nav).getByRole('link', { name: '接管' }));
  await screen.findByRole('heading', { name: '接管本机服务' });
  expect(window.location.pathname).toBe('/takeover');

  fireEvent.click(within(nav).getByRole('link', { name: '框架版本' }));
  await screen.findByRole('heading', { name: '框架版本管理' });
  expect(window.location.pathname).toBe('/frameworks');

  fireEvent.click(within(nav).getByRole('link', { name: '本机与设置' }));
  await screen.findByRole('heading', { name: '本机硬件与远程访问设置' });
  expect(window.location.pathname).toBe('/settings');

  // Logout returns to login screen.
  fireEvent.click(screen.getByRole('button', { name: '退出登录' }));
  await screen.findByText('登录管理界面');
  expect(requests.some(r => r.method === 'POST' && r.path === '/api/auth/logout')).toBe(true);

  expect(getCookie).not.toHaveBeenCalled();
  expect(setCookie).not.toHaveBeenCalled();
});

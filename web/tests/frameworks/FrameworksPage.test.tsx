import { cleanup, fireEvent, render, screen, within } from '@testing-library/preact';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FrameworkProvider, FrameworkVersion } from '../../src/api/types';
import { login, logout } from '../../src/auth/session';
import { FrameworksPage } from '../../src/pages/frameworks/FrameworksPage';

const allProviders: FrameworkProvider[] = [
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

const fourFrameworks: FrameworkVersion[] = [
  {
    id: 'fw-llama',
    framework: 'llama.cpp',
    binary_path: '/opt/llama/llama-server',
    lib_paths: null,
    binary_digest: 'd1',
    version: 'b13302',
    install_kind: 'binary',
    capabilities: null,
    unknown_flags: null,
    probe_status: 'ready',
    probe_error: '',
    created_at: 1800000000000,
    updated_at: 1800000000000,
  },
  {
    id: 'fw-sglang',
    framework: 'sglang',
    binary_path: '/data/frameworks/sglang/bin/python',
    install_root: '/data/frameworks/sglang',
    lib_paths: null,
    binary_digest: 'd2',
    version: '1.0.0',
    install_kind: 'venv',
    capabilities: null,
    unknown_flags: null,
    probe_status: 'ready',
    probe_error: '',
    created_at: 1800000000000,
    updated_at: 1800000000000,
  },
  {
    id: 'fw-kt',
    framework: 'ktransformers',
    binary_path: '/data/frameworks/kt/bin/python',
    install_root: '/data/frameworks/kt',
    lib_paths: null,
    binary_digest: 'd3',
    version: '0.7.2',
    install_kind: 'venv',
    capabilities: null,
    unknown_flags: null,
    probe_status: 'ready',
    probe_error: '',
    created_at: 1800000000000,
    updated_at: 1800000000000,
  },
  {
    id: 'fw-vllm',
    framework: 'vllm',
    binary_path: '/data/frameworks/vllm/bin/vllm',
    install_root: '/data/frameworks/vllm',
    lib_paths: null,
    binary_digest: 'd4',
    version: '0.29.0',
    install_kind: 'venv',
    capabilities: null,
    unknown_flags: null,
    probe_status: 'ready',
    probe_error: '',
    created_at: 1800000000000,
    updated_at: 1800000000000,
  },
  {
    id: 'fw-vllm-failed',
    framework: 'vllm',
    binary_path: '/data/frameworks/vllm-bad/bin/vllm',
    install_root: '/data/frameworks/vllm-bad',
    lib_paths: null,
    binary_digest: 'd5',
    version: '0.27.0',
    install_kind: 'venv',
    capabilities: null,
    unknown_flags: null,
    probe_status: 'failed',
    probe_error: 'probe failed',
    created_at: 1800000000000,
    updated_at: 1800000000000,
  },
];

beforeEach(async () => {
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const url = new URL(input, location.href);
    if (url.pathname === '/api/auth/login') {
      return Response.json({ scope: 'local', session_token: 'sess', csrf_token: 'csrf-0', expires_at: 2000000000000 });
    }
    if (url.pathname === '/api/auth/logout') return Response.json({ ok: true });
    if (url.pathname === '/api/frameworks/providers') return Response.json({ providers: allProviders });
    if (url.pathname === '/api/frameworks') return Response.json({ frameworks: fourFrameworks });
    if (url.pathname === '/api/frameworks/dir') return Response.json({ dir: '/data/frameworks', default_dir: '/data/frameworks', is_custom: false });
    if (url.pathname === '/api/frameworks/downloads') return Response.json({ jobs: [] });
    throw new Error(`Unhandled path: ${url.pathname}`);
  }));
  await login('local-token');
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
});

it('removes hosting restriction notices and shows launch action for all four ready frameworks', async () => {
  const onNavigate = vi.fn();
  const { container } = render(<FrameworksPage onNavigate={onNavigate} />);

  await screen.findByRole('group', { name: 'vLLM 0.29.0' });

  // 按框架分组，每组一个标题。
  expect(screen.getAllByRole('heading', { level: 2 }).map(el => el.textContent)).toEqual(['llama.cpp', 'SGLang', 'KTransformers', 'vLLM']);

  // Restriction notice must not appear anywhere for all four frameworks, in the list or in the install and register forms.
  expect(container.textContent).not.toContain('暂不支持托管生产实例');
  for (const select of screen.getAllByLabelText('推理框架')) for (const id of ['llama.cpp', 'sglang', 'ktransformers', 'vllm']) {
    fireEvent.change(select, { target: { value: id } });
    expect(container.textContent).not.toContain('暂不支持托管生产实例');
  }

  // Every ready version has an "开启生产" link pointing to /launch?framework=...&version=...
  const expected: [string, string][] = [
    ['llama.cpp b13302', '/launch?framework=llama.cpp&version=fw-llama'],
    ['SGLang 1.0.0', '/launch?framework=sglang&version=fw-sglang'],
    ['KTransformers 0.7.2', '/launch?framework=ktransformers&version=fw-kt'],
    ['vLLM 0.29.0', '/launch?framework=vllm&version=fw-vllm'],
  ];

  for (const [label, href] of expected) {
    const launchLink = within(screen.getByRole('group', { name: label })).getByRole('link', { name: '开启生产' });
    expect(launchLink.getAttribute('href')).toBe(href);
    fireEvent.click(launchLink);
    expect(onNavigate).toHaveBeenCalledWith(href);
  }

  // Failed framework version does not offer "开启生产".
  const failedRow = screen.getByRole('group', { name: 'vLLM 0.27.0' });
  expect(within(failedRow).getByText('探测失败')).toBeTruthy();
  expect(within(failedRow).queryByRole('link', { name: '开启生产' })).toBeNull();
});

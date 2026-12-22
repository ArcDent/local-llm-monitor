import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ModelScanResponse } from '../../src/api/types';
import { login, logout } from '../../src/auth/session';
import { ModelDirsSection } from '../../src/pages/settings/ModelDirsSection';

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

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

beforeEach(async () => {
  requests = [];
  handlers = {
    'POST /api/auth/login': () => ({ scope: 'local', session_token: 'sess-local', csrf_token: 'csrf-0', expires_at: 2000000000000 }),
    'POST /api/auth/logout': () => ({ ok: true }),
    'GET /api/models/dirs': () => ({ dirs: ['/srv/models'] }),
  };
  vi.stubGlobal('fetch', fetchMock.mockClear());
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

afterAll(() => new Promise(resolve => setTimeout(resolve, 120)));

it('lists, validates, adds, and removes local model directories via GET/PUT /api/models/dirs', async () => {
  let storedDirs = ['/srv/models'];
  handlers['GET /api/models/dirs'] = () => ({ dirs: storedDirs });
  handlers['PUT /api/models/dirs'] = ({ body }) => {
    storedDirs = (body as { dirs: string[] }).dirs;
    return { dirs: storedDirs };
  };

  render(<ModelDirsSection />);
  await screen.findByText('/srv/models');

  const input = screen.getByLabelText('要添加的模型目录') as HTMLInputElement;
  const addBtn = screen.getByRole('button', { name: '添加目录' });

  // Rejects relative paths and duplicates locally before calling PUT.
  fireEvent.input(input, { target: { value: 'models/relative' } });
  fireEvent.click(addBtn);
  expect(screen.getByRole('alert').textContent).toContain('绝对路径');

  fireEvent.input(input, { target: { value: '/srv/models' } });
  fireEvent.click(addBtn);
  expect(screen.getByRole('alert').textContent).toContain('已登记');
  expect(requests.filter(r => r.method === 'PUT')).toHaveLength(0);

  // Adds a valid absolute directory.
  fireEvent.input(input, { target: { value: '/data/weights' } });
  fireEvent.click(addBtn);
  await screen.findByText('/data/weights');
  expect(screen.getByText('模型目录已更新。')).toBeTruthy();
  expect(input.value).toBe('');
  expect(requests.filter(r => r.method === 'PUT' && r.path === '/api/models/dirs')[0]?.body).toEqual({
    dirs: ['/srv/models', '/data/weights'],
  });

  // Removes an existing directory.
  fireEvent.click(screen.getByRole('button', { name: '移除 /srv/models' }));
  await waitFor(() => expect(screen.queryByText('/srv/models')).toBeNull());
  expect(screen.getByText('/data/weights')).toBeTruthy();
  expect(requests.filter(r => r.method === 'PUT' && r.path === '/api/models/dirs').at(-1)?.body).toEqual({
    dirs: ['/data/weights'],
  });
});

it('scans registered model directories and displays formats, sizes, shard counts, missing shards warnings, and truncation', async () => {
  const scanPayload: ModelScanResponse = {
    dirs: ['/srv/models'],
    truncated: true,
    warnings: ['目录 /srv/models/unreadable 无法读取，已跳过'],
    models: [
      {
        path: '/srv/models/qwen3-32b-q4_k_m.gguf',
        dir: '/srv/models',
        name: 'qwen3-32b-q4_k_m.gguf',
        format: 'gguf',
        role: 'model',
        size_bytes: 20 * GiB,
        shard_count: 1,
      },
      {
        path: '/srv/models/mmproj-f16.gguf',
        dir: '/srv/models',
        name: 'mmproj-f16.gguf',
        format: 'gguf',
        role: 'mmproj',
        size_bytes: 850 * MiB,
        shard_count: 1,
      },
      {
        path: '/srv/models/DeepSeek-V3',
        dir: '/srv/models',
        name: 'DeepSeek-V3',
        format: 'hf',
        role: 'model',
        size_bytes: 180 * GiB,
        shard_count: 16,
        missing_shards: ['model-00015-of-00016.safetensors', 'model-00016-of-00016.safetensors'],
      },
    ],
  };
  handlers['GET /api/models/scan'] = () => scanPayload;

  render(<ModelDirsSection />);
  await screen.findByText('/srv/models');

  fireEvent.click(screen.getByRole('button', { name: '扫描' }));
  await screen.findByText('3 份');

  expect(screen.getByText(/扫描到上限就停了/)).toBeTruthy();
  expect(screen.getByText(/\/srv\/models\/unreadable 无法读取/)).toBeTruthy();
  expect(screen.getByText('有模型权重缺少分片')).toBeTruthy();
  expect(screen.getByText(/model-00015-of-00016\.safetensors/)).toBeTruthy();
  expect(screen.getByText('缺失 2 个分片')).toBeTruthy();

  const rowOf = (name: string) => screen.getByText(name).closest('.line-row')!.textContent;
  expect(rowOf('qwen3-32b-q4_k_m.gguf')).toContain('20.00 GiB');
  expect(rowOf('mmproj-f16.gguf')).toContain('视觉投影 mmproj');
  expect(rowOf('mmproj-f16.gguf')).toContain('850 MiB');
  expect(rowOf('DeepSeek-V3')).toContain('16 片');
});

it('degrades gracefully without throwing role=alert when initial GET /api/models/dirs fails, and supports manual reload', async () => {
  let fail = true;
  handlers['GET /api/models/dirs'] = () => {
    if (fail) throw new TypeError('Endpoint not ready');
    return { dirs: ['/mnt/models'] };
  };

  render(<ModelDirsSection />);
  await screen.findByText(/模型目录列表没有读到/);
  expect(screen.queryByRole('alert')).toBeNull();

  fail = false;
  fireEvent.click(screen.getByRole('button', { name: '重新加载' }));
  await screen.findByText('/mnt/models');
  expect(screen.queryByText(/模型目录列表没有读到/)).toBeNull();
});

it('disables directory edits until initial GET /api/models/dirs succeeds and never lets handleScan overwrite saved dirs', async () => {
  let resolveInitial!: (res: { dirs: string[] }) => void;
  let mode: 'pending' | 'fail' | 'ok' = 'pending';
  handlers['GET /api/models/dirs'] = () => {
    if (mode === 'pending') {
      return new Promise<{ dirs: string[] }>(resolve => { resolveInitial = resolve; });
    }
    if (mode === 'fail') throw new TypeError('temporary outage');
    return { dirs: ['/srv/models'] };
  };
  handlers['PUT /api/models/dirs'] = ({ body }) => body;

  let resolveScan!: (res: ModelScanResponse) => void;
  handlers['GET /api/models/scan'] = () => new Promise<ModelScanResponse>(resolve => { resolveScan = resolve; });

  render(<ModelDirsSection />);

  // While initial load is in flight, input and submit button are disabled.
  const input = screen.getByLabelText('要添加的模型目录') as HTMLInputElement;
  const addBtn = screen.getByRole('button', { name: '添加目录' }) as HTMLButtonElement;
  expect(input.disabled).toBe(true);
  expect(addBtn.disabled).toBe(true);

  // If initial load fails, input and submit remain disabled so empty array PUT can never overwrite existing dirs.
  mode = 'fail';
  resolveInitial({ dirs: [] });
  await screen.findByText('还没有登记模型目录。登记后，开启生产页可以直接选里面的模型权重。');

  // Re-test explicit failure case cleanly in a fresh mount.
  cleanup();
  mode = 'fail';
  render(<ModelDirsSection />);
  await screen.findByText(/模型目录列表没有读到/);
  expect((screen.getByLabelText('要添加的模型目录') as HTMLInputElement).disabled).toBe(true);
  expect((screen.getByRole('button', { name: '添加目录' }) as HTMLButtonElement).disabled).toBe(true);
  expect(requests.filter(r => r.method === 'PUT')).toHaveLength(0);

  // Reload succeeds -> editing becomes enabled.
  mode = 'ok';
  fireEvent.click(screen.getByRole('button', { name: '重新加载' }));
  await screen.findByText('/srv/models');
  expect((screen.getByLabelText('要添加的模型目录') as HTMLInputElement).disabled).toBe(false);
  fireEvent.input(screen.getByLabelText('要添加的模型目录'), { target: { value: '/data/new-models' } });
  expect((screen.getByRole('button', { name: '添加目录' }) as HTMLButtonElement).disabled).toBe(false);

  // Start slow scan, add a new dir while scan is in flight, then scan finishes with stale res.dirs -> stale scan is discarded and saved dirs stay intact!
  fireEvent.click(screen.getByRole('button', { name: '扫描' }));
  await waitFor(() => expect(resolveScan).toBeDefined());

  fireEvent.input(screen.getByLabelText('要添加的模型目录'), { target: { value: '/data/new-models' } });
  fireEvent.click(screen.getByRole('button', { name: '添加目录' }));
  await screen.findByText('/data/new-models');

  resolveScan({
    dirs: ['/srv/models'], // stale pre-add list returned by scan
    truncated: false,
    models: [],
  });
  await Promise.resolve();
  expect(screen.queryByText('登记的目录里没有可用的模型权重。')).toBeNull();
  expect(screen.getByText('/data/new-models')).toBeTruthy();
  expect(screen.getByText('/srv/models')).toBeTruthy();
  expect((screen.getByRole('button', { name: '扫描' }) as HTMLButtonElement).disabled).toBe(false);
});

it('sends base_revision on PUT /api/models/dirs, handles 409 revision_conflict with reload guidance, and clears stale scanResult on save', async () => {
  let serverDirs = ['/srv/models'];
  let serverRev = 'rev-1';
  let forceConflict = false;
  handlers['GET /api/models/dirs'] = () => ({ dirs: serverDirs, revision: serverRev });
  handlers['PUT /api/models/dirs'] = ({ body }) => {
    const req = body as { dirs: string[]; base_revision?: string };
    if (forceConflict || req.base_revision !== serverRev) {
      return {
        status: 409,
        body: { code: 'revision_conflict', error: '模型目录已在其他页面更新，请重新加载后再试' },
      };
    }
    serverDirs = req.dirs;
    serverRev = `rev-${Number(serverRev.split('-')[1]) + 1}`;
    return { dirs: serverDirs, revision: serverRev };
  };
  handlers['GET /api/models/scan'] = () => ({
    dirs: serverDirs,
    truncated: false,
    models: [
      {
        path: '/srv/models/qwen.gguf',
        dir: '/srv/models',
        name: 'qwen.gguf',
        format: 'gguf',
        role: 'model',
        size_bytes: 4 * GiB,
        shard_count: 1,
      },
    ],
  });

  render(<ModelDirsSection />);
  await screen.findByText('/srv/models');

  // Populate scanResult first.
  fireEvent.click(screen.getByRole('button', { name: '扫描' }));
  await screen.findByText('1 份');

  // Save with base_revision: rev-1 -> succeeds (rev-2) and immediately clears stale scanResult.
  const input = screen.getByLabelText('要添加的模型目录') as HTMLInputElement;
  fireEvent.input(input, { target: { value: '/data/extra' } });
  fireEvent.click(screen.getByRole('button', { name: '添加目录' }));
  await screen.findByText('/data/extra');
  expect(screen.queryByText('1 份')).toBeNull();
  expect(requests.filter(r => r.method === 'PUT' && r.path === '/api/models/dirs')[0]?.body).toEqual({
    dirs: ['/srv/models', '/data/extra'],
    base_revision: 'rev-1',
  });

  // Another client updates server dirs to rev-3; next save sends base_revision: rev-2 and gets 409 revision_conflict.
  serverDirs = ['/srv/models', '/data/extra', '/data/remote-tab'];
  serverRev = 'rev-3';
  forceConflict = true;
  fireEvent.input(input, { target: { value: '/data/mine' } });
  fireEvent.click(screen.getByRole('button', { name: '添加目录' }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('模型目录已在其他页面更新');
  expect(alert.textContent).toContain('重新加载');
  expect((screen.getByRole('button', { name: '添加目录' }) as HTMLButtonElement).disabled).toBe(true);
  expect(requests.filter(r => r.method === 'PUT' && r.path === '/api/models/dirs').at(-1)?.body).toEqual({
    dirs: ['/srv/models', '/data/extra', '/data/mine'],
    base_revision: 'rev-2',
  });

  // Reload fetches rev-3 and re-enables saving with base_revision: rev-3.
  forceConflict = false;
  fireEvent.click(within(alert).getByRole('button', { name: '重新加载' }));
  await screen.findByText('/data/remote-tab');
  expect(screen.queryByRole('alert')).toBeNull();
  expect((screen.getByRole('button', { name: '添加目录' }) as HTMLButtonElement).disabled).toBe(false);

  fireEvent.click(screen.getByRole('button', { name: '添加目录' }));
  await screen.findByText('/data/mine');
  expect(requests.filter(r => r.method === 'PUT' && r.path === '/api/models/dirs').at(-1)?.body).toEqual({
    dirs: ['/srv/models', '/data/extra', '/data/remote-tab', '/data/mine'],
    base_revision: 'rev-3',
  });
});

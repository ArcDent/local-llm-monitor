import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DiscoveredService, InstanceInfo, Proposal, SwitchJob } from '../../src/api/types';
import { login } from '../../src/auth/session';
import { TakeoverPage } from '../../src/pages/takeover/TakeoverPage';

const baseServices: DiscoveredService[] = [
  {
    PID: 4201,
    Mode: 'router',
    UnitName: 'llama-chatbot.service',
    TakeoverEligible: true,
    IneligibleReason: '',
    ListenHost: '100.64.0.10',
    ListenPort: 8200,
    Models: ['demo_chatbot-9b-v3.2-cot-rl2'],
    BinaryPath: '/opt/llama-b12977/llama-server',
    LibPaths: ['/usr/local/cuda/lib64'],
    WorkingDir: '/srv/chatbot',
    APIKeyFile: '/etc/chatbot/api.key',
  },
  {
    PID: 4302,
    Mode: 'router',
    UnitName: 'llama-multi.service',
    TakeoverEligible: false,
    IneligibleReason: '多模型路由需要转发入口，后续版本支持',
    ListenHost: '127.0.0.1',
    ListenPort: 8300,
    Models: ['model-a', 'model-b'],
    BinaryPath: '/opt/llama-b12977/llama-server',
    LibPaths: null,
    WorkingDir: '/srv/multi',
    APIKeyFile: '',
  },
  {
    PID: 4403,
    Mode: 'direct',
    UnitName: '',
    TakeoverEligible: false,
    IneligibleReason: '非独立用户服务，无法保证安全回退',
    ListenHost: '127.0.0.1',
    ListenPort: 8400,
    Models: ['manual-q4'],
    BinaryPath: '/usr/local/bin/llama-server',
    LibPaths: null,
    WorkingDir: '/home/dev',
    APIKeyFile: '',
  },
];

const baseProposal: Proposal = {
  proposal_id: 'prop-chatbot-1',
  SourceDigest: 'sha256-src',
  ExpiresAt: 1900000000000,
  Preview: {
    BinaryPath: '/opt/llama-b12977/llama-server',
    LibPaths: ['/usr/local/cuda/lib64'],
    Config: {
      Name: 'chatbot',
      FrameworkVersionID: 'fw-1',
      ModelPath: '/models/chatbot.gguf',
      CompanionPaths: ['/models/chatbot-mmproj.gguf'],
      ListenHost: '100.64.0.10',
      ListenPort: 8200,
      APIKeyFile: '/etc/chatbot/api.key',
      Args: [{ flag: '--ctx-size', value: '16384' }, { flag: '--alias', value: 'demo_chatbot-9b-v3.2-cot-rl2' }],
      Env: [{ Key: 'CUDA_VISIBLE_DEVICES', Value: '0' }],
      WorkingDir: '/srv/chatbot',
      RestartPolicy: {
        RestartSec: 3,
        StartLimitIntervalSec: 300,
        StartLimitBurst: 5,
        TimeoutStopSec: 30,
        HealthTimeoutSec: 180,
        UMask: '0027',
      },
      Autostart: true,
      StartOrder: 1,
      Source: 'takeover',
      OriginalUnitName: 'llama-chatbot.service',
    },
    ExternalFieldChecks: [
      { Flag: '--host', Expected: '100.64.0.10', Actual: '100.64.0.10', Source: 'router' },
      { Flag: '--port', Expected: '8200', Actual: '8200', Source: 'router' },
      { Flag: '--api-key-file', Expected: '/etc/chatbot/api.key', Actual: '/etc/chatbot/api.key', Source: 'router' },
    ],
    ModelArgDiffs: null,
    Blockers: null,
    IgnoredDirectives: ['Nice=5'],
    Equivalent: true,
  },
};

const takenOverInstance: InstanceInfo = {
  instance: {
    ID: 'inst-chatbot',
    UnitName: 'llm-chatbot.service',
    Config: baseProposal.Preview.Config,
    CurrentRevisionID: 'rev-1',
    LastHealthyRevisionID: 'rev-1',
    LastUnitRev: 1,
    LastUnitSHA256: 'abc',
    NextStartBlockedReason: '',
    DeletedAt: null,
    CreatedAt: 1800000000000,
    UpdatedAt: 1800000000000,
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
    InvocationID: 'inv-1',
    FragmentPath: '/home/u/.config/systemd/user/llm-chatbot.service',
    UnitFileState: 'enabled',
    MainPID: 5500,
    NRestarts: 0,
    TimeoutStopUSec: 30000000,
    DropInPaths: null,
    ExecStart: null,
  },
};

type Handler = (req: { method: string; path: string; body?: unknown }) => unknown | Promise<unknown>;
let handlers: Record<string, Handler>;
let requests: { method: string; path: string; body?: unknown }[];

const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
  const url = new URL(input, location.href);
  const method = init?.method ?? 'GET';
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  requests.push({ method, path: url.pathname, body });
  const key = `${method} ${url.pathname}`;
  const fn = handlers[key];
  if (!fn) throw new Error(`Unhandled request: ${key}`);
  const result = await fn({ method, path: url.pathname, body });
  return Response.json(result, { headers: { 'X-Next-CSRF-Token': `csrf-${requests.length}` } });
});

beforeEach(async () => {
  requests = [];
  handlers = {
    'POST /api/auth/login': () => ({ scope: 'local', session_token: 'sess-tok', csrf_token: 'csrf-0', expires_at: 2000000000000 }),
    'GET /api/takeover/services': () => ({ services: baseServices }),
    'GET /api/instances': () => ({ instances: [takenOverInstance] }),
    'GET /api/takeover/jobs': () => ({ jobs: [] }),
  };
  vi.stubGlobal('fetch', fetchMock.mockClear());
  await login('local-secret-token');
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it('renders eligible, multi-model router, and non-independent unmanaged services with correct disabled reasons', async () => {
  render(<TakeoverPage />);
  const servicesSection = await screen.findByRole('region', { name: '运行中未托管服务' });
  await within(servicesSection).findByText('llama-chatbot.service');

  const rows = within(servicesSection).getAllByRole('row').slice(1);
  expect(rows).toHaveLength(3);

  expect(rows[0].textContent).toContain('4201');
  expect(rows[0].textContent).toContain('路由模式');
  expect(rows[0].textContent).toContain('100.64.0.10:8200');
  expect(rows[0].textContent).toContain('demo_chatbot-9b-v3.2-cot-rl2');
  expect(within(rows[0]).getByRole('button', { name: '预览接管' }).hasAttribute('disabled')).toBe(false);

  expect(rows[1].textContent).toContain('多模型路由需要转发入口，后续版本支持');
  expect(within(rows[1]).getByRole('button', { name: '预览接管' }).hasAttribute('disabled')).toBe(true);

  expect(rows[2].textContent).toContain('无独立用户服务');
  expect(rows[2].textContent).toContain('非独立用户服务，无法保证安全回退');
  expect(within(rows[2]).getByRole('button', { name: '预览接管' }).hasAttribute('disabled')).toBe(true);
});

it('blocks switch when blockers exist, requires diff checkbox when diffs exist, and sends only proposal_id without paths', async () => {
  let proposalMode: 'blocked' | 'diffs' = 'blocked';
  handlers['POST /api/takeover/proposals'] = () => {
    if (proposalMode === 'blocked') {
      return {
        ...baseProposal,
        proposal_id: 'prop-blocked',
        Preview: {
          ...baseProposal.Preview,
          Equivalent: false,
          Blockers: ['原服务包含托管模板未覆盖的 ExecStartPre=/usr/bin/check'],
        },
      };
    }
    return {
      ...baseProposal,
      proposal_id: 'prop-diffs',
      Preview: {
        ...baseProposal.Preview,
        Equivalent: false,
        ModelArgDiffs: [{ Flag: '--ctx-size', Expected: '16384', Actual: '8192', Source: 'preset' }],
      },
    };
  };
  handlers['POST /api/takeover/switch'] = () => ({
    ID: 'job-1',
    ProposalID: 'prop-diffs',
    Direction: 'switch',
    SourceUnit: 'llama-chatbot.service',
    TargetUnit: 'llm-chatbot.service',
    InstanceID: 'inst-chatbot',
    SourceWasEnabled: true,
    ListenHost: '100.64.0.10',
    ListenPort: 8200,
    State: 'succeeded',
    Step: 'disable',
    ErrorMessage: '',
    TailLogs: '',
    CreatedAt: 1800000000000,
    UpdatedAt: 1800000001000,
    FinishedAt: 1800000001000,
  } satisfies SwitchJob);

  render(<TakeoverPage />);
  const servicesSection = await screen.findByRole('region', { name: '运行中未托管服务' });
  await within(servicesSection).findByText('llama-chatbot.service');

  const previewBtn = within(within(servicesSection).getByText('llama-chatbot.service').closest('tr')!).getByRole('button', { name: '预览接管' });
  fireEvent.click(previewBtn);

  const previewSection = await screen.findByRole('region', { name: '接管等价对照预览' });
  expect(previewSection.textContent).toContain('ExecStartPre=/usr/bin/check');
  expect(previewSection.textContent).toContain('Nice=5');
  expect(previewSection.textContent).toContain('/etc/chatbot/api.key');
  expect(within(previewSection).getByRole('button', { name: '确认切换' }).hasAttribute('disabled')).toBe(true);

  // Now reload preview with diffs (no blockers).
  proposalMode = 'diffs';
  fireEvent.click(previewBtn);
  await screen.findByText('8192');

  const confirmBtn = screen.getByRole('button', { name: '确认切换' });
  expect(confirmBtn.hasAttribute('disabled')).toBe(true);

  fireEvent.input(screen.getByLabelText('健康检查超时（秒，可选）'), { target: { value: '150' } });
  fireEvent.click(screen.getByRole('checkbox', { name: /核对上述模型推理参数差异/ }));
  expect(confirmBtn.hasAttribute('disabled')).toBe(false);

  fireEvent.click(confirmBtn);
  await screen.findByText('接管切换已完成');

  const switchReq = requests.find(r => r.method === 'POST' && r.path === '/api/takeover/switch');
  expect(switchReq?.body).toEqual({
    proposal_id: 'prop-diffs',
    confirm_diffs: true,
    health_timeout_sec: 150,
  });
  const bodyJson = JSON.stringify(switchReq?.body);
  expect(bodyJson).not.toContain('BinaryPath');
  expect(bodyJson).not.toContain('ModelPath');
  expect(bodyJson).not.toContain('LibPaths');
  expect(bodyJson).not.toContain('/opt/llama');

  // Verify the two mandatory takeover success reminders.
  expect(screen.getByText(/原服务的服务定义文件已保留/)).toBeTruthy();
  expect(screen.getByText(/Prometheus 带 \?model= 参数/)).toBeTruthy();
});

it('polls switch job to rollback and failure states, shows logs and manual recovery, and cleans up polling on unmount', async () => {
  vi.useFakeTimers();
  let pollCount = 0;
  handlers['POST /api/takeover/proposals'] = () => baseProposal;
  handlers['POST /api/takeover/switch'] = () => ({
    ID: 'job-poll',
    ProposalID: 'prop-chatbot-1',
    Direction: 'switch',
    SourceUnit: 'llama-chatbot.service',
    TargetUnit: 'llm-chatbot.service',
    InstanceID: 'inst-chatbot',
    SourceWasEnabled: true,
    ListenHost: '100.64.0.10',
    ListenPort: 8200,
    State: 'running',
    Step: 'health',
    ErrorMessage: '',
    TailLogs: '',
    CreatedAt: 1800000000000,
    UpdatedAt: 1800000000000,
    FinishedAt: null,
  } satisfies SwitchJob);
  handlers['GET /api/takeover/jobs/job-poll'] = () => {
    pollCount++;
    return {
      ID: 'job-poll',
      ProposalID: 'prop-chatbot-1',
      Direction: 'switch',
      SourceUnit: 'llama-chatbot.service',
      TargetUnit: 'llm-chatbot.service',
      InstanceID: 'inst-chatbot',
      SourceWasEnabled: true,
      ListenHost: '100.64.0.10',
      ListenPort: 8200,
      State: 'rolled_back',
      Step: 'rollback_enable',
      ErrorMessage: '切换失败步骤: health',
      TailLogs: 'line1: loading model\nline2: CUDA out of memory',
      CreatedAt: 1800000000000,
      UpdatedAt: 1800000002000,
      FinishedAt: 1800000002000,
    } satisfies SwitchJob;
  };
  handlers['GET /api/takeover/jobs'] = () => ({
    jobs: [
      {
        ID: 'job-failed-hist',
        ProposalID: 'prop-old',
        Direction: 'switch',
        SourceUnit: 'llama-old.service',
        TargetUnit: 'llm-old.service',
        InstanceID: 'inst-old',
        SourceWasEnabled: true,
        ListenHost: '127.0.0.1',
        ListenPort: 8210,
        State: 'failed',
        Step: 'rollback_start',
        ErrorMessage: '回退启动原服务超时',
        TailLogs: 'old-unit: exit code 1',
        CreatedAt: 1799999000000,
        UpdatedAt: 1799999005000,
        FinishedAt: 1799999005000,
      } satisfies SwitchJob,
    ],
  });

  const { unmount } = render(<TakeoverPage />);
  const servicesSection = screen.getByRole('region', { name: '运行中未托管服务' });
  await vi.waitFor(() => expect(within(servicesSection).getByText('llama-chatbot.service')).toBeTruthy());

  // Preview equivalent proposal and start switch.
  fireEvent.click(within(within(servicesSection).getByText('llama-chatbot.service').closest('tr')!).getByRole('button', { name: '预览接管' }));
  await vi.waitFor(() => expect(screen.getByText('等价')).toBeTruthy());
  fireEvent.click(screen.getByRole('button', { name: '确认切换' }));
  await vi.waitFor(() => {
    const progress = screen.getByRole('region', { name: '切换 / 恢复任务进度' });
    expect(within(progress).getByText('进行中')).toBeTruthy();
  });

  await act(async () => {
    await vi.advanceTimersByTimeAsync(1100);
  });

  expect(pollCount).toBe(1);
  expect(screen.getByText('新实例未通过检查，已自动回退到原服务 llama-chatbot.service')).toBeTruthy();
  expect(screen.getByText(/CUDA out of memory/)).toBeTruthy();

  // Select failed historical job and verify critical warning & fallback manual recovery command with enable --now.
  const historyRow = screen.getByText('llama-old.service → llm-old.service').closest('tr')!;
  fireEvent.click(historyRow);
  expect(screen.getByText('告警：原服务尚未确认恢复可用')).toBeTruthy();
  expect(screen.getByText(/systemctl --user disable --now llm-old\.service/)).toBeTruthy();
  expect(screen.getByText(/systemctl --user enable --now llama-old\.service/)).toBeTruthy();
  expect(screen.getByText(/old-unit: exit code 1/)).toBeTruthy();

  unmount();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  expect(pollCount).toBe(1);
});

it('shows restore-direction rollback copy and prioritizes backend-provided manual recovery commands on failed jobs', async () => {
  handlers['GET /api/takeover/jobs'] = () => ({
    jobs: [
      {
        ID: 'job-restore-rb',
        ProposalID: '',
        Direction: 'restore',
        SourceUnit: 'llm-chatbot.service',
        TargetUnit: 'llama-chatbot.service',
        InstanceID: 'inst-chatbot',
        SourceWasEnabled: true,
        ListenHost: '100.64.0.10',
        ListenPort: 8200,
        State: 'rolled_back',
        Step: 'rollback_enable',
        ErrorMessage: '恢复失败步骤: health',
        TailLogs: 'original service failed health check',
        CreatedAt: 1800000010000,
        UpdatedAt: 1800000012000,
        FinishedAt: 1800000012000,
      } satisfies SwitchJob,
      {
        ID: 'job-fail-backend-cmd',
        ProposalID: '',
        Direction: 'restore',
        SourceUnit: 'llm-chatbot.service',
        TargetUnit: 'llama-chatbot.service',
        InstanceID: 'inst-chatbot',
        SourceWasEnabled: true,
        ListenHost: '100.64.0.10',
        ListenPort: 8200,
        State: 'rollback_failed',
        Step: 'rollback_start',
        ErrorMessage: "切换失败步骤: start\nsystemctl --user disable --now 'llama-chatbot.service'\nsystemctl --user enable --now 'llm-chatbot.service'",
        TailLogs: 'failed to restart managed unit',
        CreatedAt: 1800000005000,
        UpdatedAt: 1800000006000,
        FinishedAt: 1800000006000,
      } satisfies SwitchJob,
    ],
  });

  render(<TakeoverPage />);
  const historySection = await screen.findByRole('region', { name: '切换与恢复任务记录' });
  const rows = await within(historySection).findAllByRole('row');

  // Click restore rolled_back job.
  fireEvent.click(rows[1]);
  expect(screen.getByText('原服务 llama-chatbot.service 未通过检查，已自动回退到托管实例 llm-chatbot.service')).toBeTruthy();

  // Click rollback_failed job with backend-embedded commands.
  fireEvent.click(rows[2]);
  const progress = screen.getByRole('region', { name: '切换 / 恢复任务进度' });
  const cmdPre = progress.querySelector('pre.code-pre')!;
  expect(cmdPre.textContent).toBe(
    "systemctl --user disable --now 'llama-chatbot.service'\nsystemctl --user enable --now 'llm-chatbot.service'",
  );
});

it('confirms and tracks restoring a taken-over instance back to its original service', async () => {
  handlers['POST /api/takeover/restore/inst-chatbot'] = () => ({
    ID: 'job-restore-1',
    ProposalID: '',
    Direction: 'restore',
    SourceUnit: 'llm-chatbot.service',
    TargetUnit: 'llama-chatbot.service',
    InstanceID: 'inst-chatbot',
    SourceWasEnabled: true,
    ListenHost: '100.64.0.10',
    ListenPort: 8200,
    State: 'completed',
    Step: 'refresh_chain',
    ErrorMessage: '',
    TailLogs: '',
    CreatedAt: 1800000010000,
    UpdatedAt: 1800000012000,
    FinishedAt: 1800000012000,
  } satisfies SwitchJob);

  render(<TakeoverPage />);
  const takenSection = await screen.findByRole('region', { name: '已接管的生产实例' });
  await within(takenSection).findByText('llm-chatbot.service');

  fireEvent.click(within(takenSection).getByRole('button', { name: '恢复原服务' }));
  const dialog = await screen.findByRole('dialog', { name: '确认恢复原服务' });
  expect(dialog.textContent).toContain('llm-chatbot.service');
  expect(dialog.textContent).toContain('llama-chatbot.service');
  expect(dialog.textContent).toContain('开机顺序');

  fireEvent.click(within(dialog).getByRole('button', { name: '确认' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await screen.findByText('原服务已恢复运行');
  expect(requests.some(r => r.method === 'POST' && r.path === '/api/takeover/restore/inst-chatbot')).toBe(true);
});

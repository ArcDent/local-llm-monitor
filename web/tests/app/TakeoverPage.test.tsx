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
    IneligibleReason: '多模型路由和动态缓存路由还不能接管',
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

const serviceRow = (name: string) => screen.findByRole('group', { name });
/** 点开某个服务的方案。 */
async function openPlan(name = 'llama-chatbot.service') {
  fireEvent.click(within(await serviceRow(name)).getByRole('button', { name: '查看方案' }));
  return screen.findByRole('region', { name: '接管方案' });
}

it('renders eligible, multi-model router, and non-independent unmanaged services with correct disabled reasons', async () => {
  render(<TakeoverPage />);
  const eligible = await screen.findByRole('region', { name: '可以接管' });
  expect(within(eligible).getAllByRole('group')).toHaveLength(1);
  expect(eligible.textContent).toContain('PID 4201');
  expect(eligible.textContent).toContain('100.64.0.10:8200');
  expect(eligible.textContent).toContain('demo_chatbot-9b-v3.2-cot-rl2');
  expect(within(eligible).getByRole('button', { name: '查看方案' }).hasAttribute('disabled')).toBe(false);

  // 不能接管的单独一组，写明原因，不给按钮。
  const blocked = screen.getByRole('region', { name: '暂时不能接管' });
  const rows = within(blocked).getAllByRole('group');
  expect(rows).toHaveLength(2);
  expect(rows[0].textContent).toContain('多模型路由和动态缓存路由还不能接管');
  expect(rows[1].textContent).toContain('没有独立的用户服务');
  expect(rows[1].textContent).toContain('非独立用户服务，无法保证安全回退');
  expect(within(blocked).queryByRole('button')).toBeNull();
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
  const plan = await openPlan();
  expect(plan.textContent).toContain('ExecStartPre=/usr/bin/check');
  expect(plan.textContent).toContain('Nice=5 不会带过去');
  expect(plan.textContent).not.toContain('调用方不用改任何东西');
  fireEvent.click(within(plan).getByRole('button', { name: /项原样保留/ }));
  expect(plan.textContent).toContain('/etc/chatbot/api.key');
  expect(within(plan).getByRole('button', { name: '确认切换' }).hasAttribute('disabled')).toBe(true);

  // Now reload the proposal with diffs (no blockers).
  proposalMode = 'diffs';
  fireEvent.click(screen.getByRole('button', { name: '收起方案' }));
  expect(screen.queryByRole('region', { name: '接管方案' })).toBeNull();
  await openPlan();
  const diffs = screen.getByRole('group', { name: '启动参数的差异' });
  expect(diffs.textContent).toContain('现在运行的是 8192');
  expect(diffs.textContent).toContain('接管后是 16384');

  const confirmBtn = screen.getByRole('button', { name: '确认切换' });
  expect(confirmBtn.hasAttribute('disabled')).toBe(true);

  fireEvent.input(screen.getByLabelText('健康检查最多等多少秒'), { target: { value: '150' } });
  fireEvent.click(screen.getByRole('checkbox', { name: /核对上面的参数差异/ }));
  expect(confirmBtn.hasAttribute('disabled')).toBe(false);

  fireEvent.click(confirmBtn);
  await screen.findByText('切换完成，生产实例已接手原地址');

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
  expect(screen.getByText(/旧单元文件保留没删/)).toBeTruthy();
  expect(screen.getByText(/Prometheus 在抓取原服务/)).toBeTruthy();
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
  await vi.waitFor(() => expect(screen.getByRole('group', { name: 'llama-chatbot.service' })).toBeTruthy());
  // 还没处理完的失败任务一打开页面就摆出来，不收进记录里。
  expect(within(screen.getByRole('region', { name: '当前切换任务' })).getByText('来源服务还没有确认恢复')).toBeTruthy();

  // Preview equivalent proposal and start switch.
  fireEvent.click(screen.getByRole('button', { name: '查看方案' }));
  await vi.waitFor(() => expect(screen.getByText('调用方不用改任何东西')).toBeTruthy());
  fireEvent.click(screen.getByRole('button', { name: '确认切换' }));
  await vi.waitFor(() => {
    const progress = screen.getByRole('region', { name: '当前切换任务' });
    expect(within(progress).getByText('第 4 阶段，共 5 阶段')).toBeTruthy();
    expect(within(progress).getByText('检查健康状态')).toBeTruthy();
  });
  // 读不到进度时接着读，不会停在这里。
  const readJob = handlers['GET /api/takeover/jobs/job-poll'];
  handlers['GET /api/takeover/jobs/job-poll'] = () => { throw new Error('网络中断'); };
  await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
  expect(screen.getByText(/暂时读不到切换进度/)).toBeTruthy();
  handlers['GET /api/takeover/jobs/job-poll'] = readJob;

  await act(async () => {
    await vi.advanceTimersByTimeAsync(1100);
  });

  expect(pollCount).toBe(1);
  expect(screen.queryByText(/暂时读不到切换进度/)).toBeNull();
  expect(screen.getByText('已自动回滚，llama-chatbot.service 恢复可用')).toBeTruthy();
  expect(screen.getAllByText(/CUDA out of memory/).length).toBeGreaterThan(0);
  // 标出卡在哪个阶段。
  expect(screen.getByRole('list', { name: '切换的五个阶段' }).querySelector('.step-node.failed')!.textContent).toContain('健康与冒烟校验');

  // Select failed historical job and verify critical warning & fallback manual recovery command with enable --now.
  fireEvent.click(screen.getByRole('button', { name: /切换记录/ }));
  fireEvent.click(screen.getByRole('button', { name: '查看 llama-old.service → llm-old.service 的结果' }));
  expect(screen.getByText('来源服务还没有确认恢复')).toBeTruthy();
  expect(screen.getByText(/systemctl --user disable --now llm-old\.service/)).toBeTruthy();
  expect(screen.getByText(/systemctl --user enable --now llama-old\.service/)).toBeTruthy();
  expect(screen.getAllByText(/old-unit: exit code 1/).length).toBeGreaterThan(0);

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
      {
        ID: 'job-restore-interrupted', ProposalID: '', Direction: 'restore', SourceUnit: 'llm-chatbot.service', TargetUnit: 'llama-chatbot.service', InstanceID: 'inst-chatbot',
        SourceWasEnabled: true, ListenHost: '100.64.0.10', ListenPort: 8200, State: 'external_restored', Step: 'stop', ErrorMessage: '', TailLogs: '',
        CreatedAt: 1800000001000, UpdatedAt: 1800000002000, FinishedAt: 1800000002000,
      } satisfies SwitchJob,
    ],
  });

  render(<TakeoverPage />);
  fireEvent.click(await screen.findByRole('button', { name: /切换记录/ }));
  const views = screen.getAllByRole('button', { name: /^查看 .* 的结果$/ });

  // Click restore rolled_back job.
  fireEvent.click(views[0]);
  expect(screen.getByText('已自动回滚，生产实例 llm-chatbot.service 恢复可用')).toBeTruthy();
  expect(screen.getByText('原服务 llama-chatbot.service 没通过检查，已经停掉。')).toBeTruthy();

  expect(screen.queryByText('原服务已恢复')).toBeNull();
  expect(screen.getAllByText('已自动回滚').length).toBeGreaterThan(1);

  // Click rollback_failed job with backend-embedded commands.
  fireEvent.click(views[1]);
  const progress = screen.getByRole('region', { name: '当前切换任务' });
  expect(progress.querySelector('.copy-cmd code')!.textContent).toBe(
    "systemctl --user disable --now 'llama-chatbot.service'\nsystemctl --user enable --now 'llm-chatbot.service'",
  );
});

it.each([
  ['切换准备失败，未停止来源服务', 'render', '切换没有开始，来源服务一直在运行'],
  ['systemd 作业状态待人工核对，未自动回退：job timeout', 'stop', 'systemd 作业状态还没核对清楚，没有自动回滚'],
])('gives no start or stop command when the job reports %s', async (ErrorMessage, Step, title) => {
  handlers['GET /api/takeover/jobs'] = () => ({ jobs: [{
    ID: 'job-x', ProposalID: 'p', Direction: 'switch', SourceUnit: 'llama-chatbot.service', TargetUnit: 'llm-chatbot.service', InstanceID: 'inst-chatbot',
    SourceWasEnabled: true, ListenHost: '100.64.0.10', ListenPort: 8200, State: 'failed', Step, ErrorMessage, TailLogs: '', CreatedAt: 1, UpdatedAt: 2, FinishedAt: 2,
  } satisfies SwitchJob] });
  render(<TakeoverPage />);
  const job = await screen.findByRole('region', { name: '当前切换任务' });
  expect(within(job).getByText(title)).toBeTruthy();
  expect(job.textContent).toContain(ErrorMessage);
  expect(job.textContent).not.toContain('systemctl --user');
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
  const takenSection = await screen.findByRole('region', { name: '已接管' });
  expect(takenSection.textContent).toContain('来自 llama-chatbot.service');

  fireEvent.click(within(takenSection).getByRole('button', { name: '恢复原服务' }));
  const dialog = await screen.findByRole('dialog', { name: '恢复原服务？' });
  expect(dialog.textContent).toContain('llm-chatbot.service');
  expect(dialog.textContent).toContain('llama-chatbot.service');
  expect(dialog.textContent).toContain('开机顺序');

  fireEvent.click(within(dialog).getByRole('button', { name: '恢复原服务' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await screen.findByText('原服务已恢复运行');
  expect(requests.some(r => r.method === 'POST' && r.path === '/api/takeover/restore/inst-chatbot')).toBe(true);
});

it('restores focus to the original restore button when restoring fails', async () => {
  let resolveJobs!: (val: { jobs: SwitchJob[] }) => void;
  handlers['POST /api/takeover/restore/inst-chatbot'] = () => {
    throw new Error('原服务启动超时');
  };
  let jobCalls = 0;
  handlers['GET /api/takeover/jobs'] = () => {
    jobCalls++;
    if (jobCalls === 1) return { jobs: [] };
    return new Promise<{ jobs: SwitchJob[] }>(resolve => { resolveJobs = resolve; });
  };

  render(<TakeoverPage />);
  const takenSection = await screen.findByRole('region', { name: '已接管' });
  const restoreBtn = await within(takenSection).findByRole('button', { name: '恢复原服务' });

  restoreBtn.focus();
  expect(document.activeElement).toBe(restoreBtn);
  fireEvent.click(restoreBtn);

  const dialog = await screen.findByRole('dialog', { name: '恢复原服务？' });
  fireEvent.click(within(dialog).getByRole('button', { name: '恢复原服务' }));

  await waitFor(() => expect(jobCalls).toBe(2));
  await act(async () => {
    resolveJobs({
      jobs: [{
        ID: 'job-restore-fail',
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
        ErrorMessage: '原服务启动超时',
        TailLogs: '',
        CreatedAt: 1800000010000,
        UpdatedAt: 1800000011000,
        FinishedAt: 1800000011000,
      }],
    });
    await Promise.resolve();
  });

  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.getAllByRole('alert').length).toBeGreaterThanOrEqual(1);
  expect(restoreBtn.isConnected).toBe(true);
  expect(restoreBtn.hasAttribute('disabled')).toBe(false);
  expect(document.activeElement).toBe(restoreBtn);
});

it('removes static subtitle, hides empty sections, shows minimalist empty state when all empty, and keeps error banner on load failure', async () => {
  // Partial data: only services non-empty -> jobs and taken-over sections hidden.
  handlers['GET /api/instances'] = () => ({ instances: [] });
  handlers['GET /api/takeover/jobs'] = () => ({ jobs: [] });

  const first = render(<TakeoverPage />);
  await screen.findByRole('region', { name: '可以接管' });
  expect(screen.queryByRole('button', { name: /切换记录/ })).toBeNull();
  expect(screen.queryByRole('region', { name: '已接管' })).toBeNull();
  expect(screen.queryByText('本机没有可以接管的服务，也没有切换记录。')).toBeNull();
  first.unmount();

  // All three empty -> one line and the rescan button in the header.
  handlers['GET /api/takeover/services'] = () => ({ services: [] });
  const second = render(<TakeoverPage />);
  await screen.findByText('本机没有可以接管的服务，也没有切换记录。');
  expect(screen.queryByRole('region')).toBeNull();
  const serviceCallsBefore = requests.filter(r => r.path === '/api/takeover/services').length;
  fireEvent.click(screen.getByRole('button', { name: '重新扫描' }));
  await waitFor(() => expect(requests.filter(r => r.path === '/api/takeover/services').length).toBeGreaterThan(serviceCallsBefore));
  second.unmount();

  // Load failure -> keeps error banner and retry button, never collapses into all-empty state.
  handlers['GET /api/takeover/services'] = () => { throw new Error('systemd 不可用'); };
  render(<TakeoverPage />);
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toBeTruthy();
  expect(screen.queryByText('本机没有可以接管的服务，也没有切换记录。')).toBeNull();
  expect(within(alert).getByRole('button', { name: '重试' })).toBeTruthy();
});

it('renders multi-value args in ProposalPanel and omits static gray hints and empty check tables', async () => {
  handlers['POST /api/takeover/proposals'] = () => ({
    ...baseProposal,
    Preview: {
      ...baseProposal.Preview,
      ExternalFieldChecks: null,
      ModelArgDiffs: null,
      Config: {
        ...baseProposal.Preview.Config,
        Args: [
          { flag: '--ctx-size', value: '16384' },
          { flag: '--control-vector-layer-range', value: '', values: ['2', '18'] },
        ],
      },
    },
  });

  render(<TakeoverPage />);
  const plan = await openPlan();
  expect(plan.textContent).toContain('调用方不用改任何东西');
  expect(within(plan).queryByRole('group', { name: '启动参数的差异' })).toBeNull();
  // 相同的字段平时收起，点开才列。
  expect(plan.textContent).not.toContain('--control-vector-layer-range');
  fireEvent.click(within(plan).getByRole('button', { name: /项原样保留/ }));
  expect(plan.textContent).toContain('--control-vector-layer-range 2 18');
});

it('does not present an earlier restore of the same instance as the one that just failed', async () => {
  const earlier = {
    ID: 'job-restore-old', ProposalID: '', Direction: 'restore', SourceUnit: 'llm-chatbot.service', TargetUnit: 'llama-chatbot.service', InstanceID: 'inst-chatbot',
    SourceWasEnabled: true, ListenHost: '100.64.0.10', ListenPort: 8200, State: 'succeeded', Step: 'done', ErrorMessage: '', TailLogs: '',
    CreatedAt: 1800000010000, UpdatedAt: 1800000011000, FinishedAt: 1800000011000,
  } as unknown as SwitchJob;
  let jobCalls = 0;
  handlers['GET /api/takeover/jobs'] = () => { jobCalls++; return { jobs: [earlier] }; };
  handlers['POST /api/takeover/restore/inst-chatbot'] = () => { throw new Error('端口还被占用'); };
  render(<TakeoverPage />);
  const taken = await screen.findByRole('region', { name: '已接管' });
  fireEvent.click(await within(taken).findByRole('button', { name: '恢复原服务' }));
  fireEvent.click(within(await screen.findByRole('dialog', { name: '恢复原服务？' })).getByRole('button', { name: '恢复原服务' }));
  await screen.findByRole('alert');
  await waitFor(() => expect(jobCalls).toBe(2));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.queryByRole('region', { name: '当前切换任务' })).toBeNull();
});

it('keeps polling a running job while a historical result is selected, then refreshes its finished state', async () => {
  const running: SwitchJob = {
    ID: 'job-current', ProposalID: 'proposal-current', Direction: 'switch', SourceUnit: 'llama-current.service', TargetUnit: 'llm-current.service',
    InstanceID: 'inst-chatbot', SourceWasEnabled: true, ListenHost: '127.0.0.1', ListenPort: 8200,
    State: 'running', Step: 'render', ErrorMessage: '', TailLogs: '', CreatedAt: 1800000000000, UpdatedAt: 1800000000000, FinishedAt: null,
  };
  const old: SwitchJob = {
    ...running, ID: 'job-old', ProposalID: 'proposal-old', SourceUnit: 'llama-old.service', TargetUnit: 'llm-old.service',
    State: 'succeeded', Step: 'enable', CreatedAt: 1799990000000, UpdatedAt: 1799990000000, FinishedAt: 1799990000000,
  };
  let current = running;
  let polls = 0;
  handlers['GET /api/takeover/jobs'] = () => ({ jobs: [current, old] });
  handlers['GET /api/takeover/jobs/job-current'] = () => {
    polls++;
    current = polls === 1
      ? { ...current, Step: 'stop', UpdatedAt: 1800000001000 }
      : polls === 2
        ? { ...current, Step: 'wait_port', UpdatedAt: 1800000002000 }
        : { ...current, State: 'succeeded', Step: 'enable', UpdatedAt: 1800000003000, FinishedAt: 1800000003000 };
    return current;
  };

  render(<TakeoverPage />);
  await screen.findByRole('region', { name: '当前切换任务' });
  fireEvent.click(screen.getByRole('button', { name: /切换记录/ }));
  fireEvent.click(screen.getByRole('button', { name: '查看 llama-old.service → llm-old.service 的结果' }));
  expect(document.body.textContent).toContain('llama-old.service → llm-old.service');
  expect(screen.getByRole('button', { name: '查看方案' }).hasAttribute('disabled')).toBe(true);
  expect(screen.getByRole('button', { name: '恢复原服务' }).hasAttribute('disabled')).toBe(true);

  await waitFor(() => expect(polls).toBeGreaterThanOrEqual(2), { timeout: 2800 });
  expect(document.body.textContent).toContain('llama-old.service → llm-old.service');
  await waitFor(() => expect(polls).toBeGreaterThanOrEqual(3), { timeout: 1800 });
  await waitFor(() => expect(screen.getAllByText('已完成').length).toBeGreaterThan(0));
  expect(document.body.textContent).toContain('llama-old.service → llm-old.service');
  expect(screen.getByRole('button', { name: '查看方案' }).hasAttribute('disabled')).toBe(false);
});

it('keeps following a job that started while an older scan was still loading', async () => {
  const old: SwitchJob = {
    ID: 'job-old', ProposalID: 'proposal-old', Direction: 'switch', SourceUnit: 'llama-old.service', TargetUnit: 'llm-old.service',
    InstanceID: 'inst-chatbot', SourceWasEnabled: true, ListenHost: '127.0.0.1', ListenPort: 8200,
    State: 'succeeded', Step: 'enable', ErrorMessage: '', TailLogs: '', CreatedAt: 1799990000000, UpdatedAt: 1799990000000, FinishedAt: 1799990000000,
  };
  const running: SwitchJob = { ...old, ID: 'job-restore', Direction: 'restore', SourceUnit: 'llm-chatbot.service', TargetUnit: 'llama-chatbot.service', State: 'running', Step: 'stop', CreatedAt: 1800000000000, UpdatedAt: 1800000000000, FinishedAt: null };
  let polls = 0;
  handlers['GET /api/takeover/jobs'] = () => ({ jobs: [old] });
  handlers['GET /api/takeover/jobs/job-restore'] = () => { polls++; return running; };
  handlers['POST /api/takeover/restore/inst-chatbot'] = () => running;
  render(<TakeoverPage />);
  fireEvent.click(await screen.findByRole('button', { name: '恢复原服务' }));
  const scan = handlers['GET /api/takeover/services']!;
  let release!: () => void;
  handlers['GET /api/takeover/services'] = req => new Promise(resolve => { release = () => { handlers['GET /api/takeover/services'] = scan; resolve(scan(req)); }; });
  fireEvent.click(screen.getByRole('button', { name: '重新扫描' }));
  await waitFor(() => expect(release).toBeTypeOf('function'));
  const dialog = screen.getByRole('dialog');
  fireEvent.click([...dialog.querySelectorAll('button')].at(-1)!);
  await waitFor(() => expect(polls).toBeGreaterThanOrEqual(1), { timeout: 2500 });
  fireEvent.click(screen.getByRole('button', { name: /切换记录/ }));
  fireEvent.click(screen.getByRole('button', { name: '查看 llama-old.service → llm-old.service 的结果' }));
  await act(async () => { release(); });
  const seen = polls;
  await waitFor(() => expect(polls).toBeGreaterThan(seen), { timeout: 2500 });
  expect(screen.getByRole('button', { name: '恢复原服务' }).hasAttribute('disabled')).toBe(true);
});

it('ignores an older scan that finishes after a newer one', async () => {
  render(<TakeoverPage />);
  await screen.findByRole('button', { name: '恢复原服务' });
  const scan = handlers['GET /api/takeover/services']!;
  let release!: () => void;
  handlers['GET /api/takeover/services'] = req => new Promise(resolve => { release = () => resolve(scan(req)); });
  fireEvent.click(screen.getByRole('button', { name: '重新扫描' }));
  await waitFor(() => expect(release).toBeTypeOf('function'));
  handlers['GET /api/takeover/services'] = scan;
  const done: SwitchJob = {
    ID: 'job-restored', ProposalID: '', Direction: 'restore', SourceUnit: 'llm-done.service', TargetUnit: 'llama-done.service',
    InstanceID: 'inst-chatbot', SourceWasEnabled: true, ListenHost: '127.0.0.1', ListenPort: 8200,
    State: 'succeeded', Step: 'enable', ErrorMessage: '', TailLogs: '', CreatedAt: 1800000000000, UpdatedAt: 1800000000000, FinishedAt: 1800000000000,
  };
  handlers['POST /api/takeover/restore/inst-chatbot'] = () => { handlers['GET /api/takeover/jobs'] = () => ({ jobs: [done] }); return done; };
  fireEvent.click(screen.getByRole('button', { name: '恢复原服务' }));
  fireEvent.click([...(await screen.findByRole('dialog')).querySelectorAll('button')].at(-1)!);
  // 恢复完成后触发的新扫描先结束，旧扫描最后才返回。
  await screen.findByRole('button', { name: '重新扫描' });
  await act(async () => { release(); await new Promise(resolve => setTimeout(resolve, 30)); });
  fireEvent.click(screen.getByRole('button', { name: /切换记录/ }));
  expect(screen.getByRole('button', { name: '查看 llm-done.service → llama-done.service 的结果' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '重新扫描' }).hasAttribute('disabled')).toBe(false);
});

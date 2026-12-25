export type Scope = 'local' | 'remote';
export interface SessionInfo { scope: Scope; expires_at: number }
export interface AuthInfo extends SessionInfo { csrf_token: string }
export interface LoginResponse extends AuthInfo { session_token: string }
export interface Ticket { ticket: string; expires_at: number }
export interface OK { ok: true }
export interface ManualEditReport {
  BodyMismatch: boolean;
  RecordMismatch: boolean;
  DropInPaths: string[] | null;
  Diff: string;
}
export interface PerGPUResourceChange {
  stable_id: string;
  name?: string;
  previous_free_vram_bytes: number;
  current_free_vram_bytes: number;
  delta_bytes: number;
}
export interface ResourceChangeDetail {
  previous_free_vram_bytes: number;
  current_free_vram_bytes: number;
  delta_bytes: number;
  snapshot_stale?: boolean;
  per_gpu_changes?: PerGPUResourceChange[];
  estimate?: EstimateResponse;
}
export type ResourceChangedPayload = ResourceChangeDetail;
export interface ApiFailure {
  error: string;
  code: string;
  manual_edit?: ManualEditReport;
  diff?: string;
  owner?: string;
  resource_change?: ResourceChangeDetail;
  /** 模型标识被占时，写明每个标识现在归哪个生产实例。 */
  taken?: ModelIDOwner[];
}

export interface ArgEntry { flag: string; value?: string; values?: string[] }
export interface RestartPolicy {
  RestartSec: number;
  StartLimitIntervalSec: number;
  StartLimitBurst: number;
  TimeoutStopSec: number;
  HealthTimeoutSec: number;
  UMask: string;
}
export interface InstanceConfig {
  Name: string;
  FrameworkVersionID: string;
  ModelPath: string;
  CompanionPaths: string[] | null;
  ListenHost: string;
  ListenPort: number;
  APIKeyFile: string;
  Args: ArgEntry[] | null;
  Env: { Key: string; Value: string }[] | null;
  WorkingDir: string;
  RestartPolicy: RestartPolicy;
  Autostart: boolean;
  StartOrder: number;
  Source: string;
  OriginalUnitName: string;
  Description?: string;
  Documentation?: string[] | null;
}
export interface Instance {
  ID: string;
  UnitName: string;
  DisplayName?: string;
  Config: InstanceConfig;
  CurrentRevisionID: string;
  LastHealthyRevisionID: string;
  LastUnitRev: number;
  LastUnitSHA256: string;
  NextStartBlockedReason: string;
  DeletedAt: number | null;
  CreatedAt: number;
  UpdatedAt: number;
}
export interface RuntimeStatus {
  State: 'starting' | 'running' | 'stopped' | 'failed' | 'disconnected' | 'unavailable';
  Reason: string;
  TailLogs: string;
  /** 不确定进程归谁，要人工核对。 */
  needs_review?: boolean;
  CrashLoop: boolean;
  Name: string;
  ActiveState: string;
  SubState: string;
  ControlGroup: string;
  InvocationID: string;
  FragmentPath: string;
  UnitFileState: string;
  MainPID: number;
  NRestarts: number;
  TimeoutStopUSec: number;
  DropInPaths: string[] | null;
  ExecStart: null;
  OOMDiagnosis?: OOMDiagnosis;
  /** 直连端口被别的进程占着，启动不了。 */
  port_in_use?: boolean;
  /** 这次启动有参数没按设置生效，实例正常运行。 */
  start_warning?: string;
}
export interface InstanceInfo {
  instance: Instance;
  status: RuntimeStatus;
  /** 下次启动会被拦下时怎么解除：重新保存就行，或者必须先改参数。没有限制时不返回。 */
  next_start_action?: 'resave' | 'edit';
  /** 只有 Strata 的生产实例才有，取自它的模型配置。模型配置读不了时不返回。 */
  strata?: { engine: string; context_flag: string };
  /** 在统一端口上的模型标识。 */
  model_ids?: string[] | null;
}
export interface Revision {
  ID: string;
  InstanceID: string;
  RevNum: number;
  Summary: string;
  Config: InstanceConfig;
  StartSucceeded: boolean;
  CreatedAt: number;
}
export interface Revisions { revisions: Revision[] | null }
export type InstanceDetail = InstanceInfo & Revisions;
export type Rollback = ({ revision_id: string } | { last_healthy: true }) & { force_overwrite?: boolean };
export interface SaveConfig {
  config: InstanceConfig;
  summary?: string;
  force_overwrite?: boolean;
  base_revision_id?: string;
}
export interface CreateInstanceRequest {
  config: InstanceConfig;
  summary?: string;
  expected_snapshot_ts?: number;
  expected_free_vram_bytes?: number;
  expected_per_gpu_free?: Record<string, number>;
  expected_selected_gpu_ids?: string[];
  ignore_resource_warning?: boolean;
  model_ids?: string[];
}
export interface CommandPreviewResponse {
  command: string;
  log_level_warning?: boolean;
}
export interface AutostartOrderItem { InstanceID: string; BaseRevisionID: string; Autostart: boolean; StartOrder: number }

export type TimeRange = '15m' | '1h' | '24h' | '7d' | '30d';
export interface TelemetryRequest {
  InstanceID: string;
  InvocationID: string;
  TaskID: number;
  FinishedTS: number;
  TTFTMs: number | null;
  ITLMs: number | null;
  EvalMs: number | null;
  TTFTNoQueue: boolean;
  PromptTokens: number;
  PredictedTokens: number;
}
export interface MetricKey {
  ObjectType: 'instance' | 'host' | 'gpu';
  ObjectID: string;
  Metric: string;
}
export interface Metric extends MetricKey { Value: number | null; Missing: boolean }
export interface TelemetryEvent {
  TS: number;
  Metrics: Metric[] | null;
  Requests: TelemetryRequest[] | null;
  Latency?: LatencyPoint[] | null;
  Unavailable: Record<string, string> | null;
  LatencyUnavailable?: Record<string, boolean> | null;
  GPUScope?: GPUScope;
  GPUScopeChangedAt?: number;
}
export interface Point { TS: number; Value: number | null; Max: number | null; Missing: boolean }
export interface MetricSeries extends MetricKey { Points: Point[] }
export interface LatencyPoint {
  InstanceID: string;
  TS: number;
  TTFTP50: number | null;
  TTFTP95: number | null;
  ITLP50: number | null;
  ITLP95: number | null;
  TTFTNoQueue: boolean;
  TTFTP50LowerBound?: boolean;
  TTFTP95LowerBound?: boolean;
  ITLP50LowerBound?: boolean;
  ITLP95LowerBound?: boolean;
}
export interface SpeedSummary {
  tokens_per_sec: number;
  finished_ts: number;
  predicted_tokens: number;
  eval_ms: number;
}
export interface RangeResponse {
  StartTS: number;
  EndTS: number;
  StepMs: number;
  Series: MetricSeries[] | null;
  Requests: TelemetryRequest[] | null;
  Latency: LatencyPoint[] | null;
  LatencyUnavailable?: Record<string, boolean> | null;
  GPUScope?: GPUScope;
  GPUScopeChangedAt?: number;
  GPUScopeChanges?: number[] | null;
  LastRequestSpeed?: Record<string, SpeedSummary>;
}

export interface MemoryInfo {
  TotalBytes: number;
  AvailableBytes: number;
  CachedBytes: number;
  SwapTotalBytes: number;
  SwapUsedBytes: number;
}
export interface ResourcePart { Bytes: number; Estimated: boolean }
export interface ResourceUsage {
  MeasuredBytes: number | null;
  Weights: ResourcePart;
  KV: ResourcePart;
  OtherOverheadBytes: number;
}
export interface InstanceUsage { InstanceID: string; Memory: ResourceUsage; VRAM: ResourceUsage }
export interface ResourceBreakdown {
  Memory: MemoryInfo;
  FreeMemoryBytes: number | null;
  OtherMemoryBytes: number | null;
  FreeVRAMBytes: number | null;
  OtherVRAMBytes: number | null;
  Instances: InstanceUsage[] | null;
  GPUScope?: GPUScope;
}
export type GPUProcessFilter = 'all' | 'compute_managed' | 'hide_graphics';
export type GPUScopeState = 'ok' | 'all_unmonitored' | 'unavailable';
export interface GPUScope {
  state: GPUScopeState;
  monitored_count: number;
  supported_monitored_count?: number;
  total_count: number;
  monitored_vram_bytes: number;
  prefs_changed_at?: number;
  scope_changed_at?: number;
}
export interface ManagedGPUInstance {
  id: string;
  name: string;
  state: string;
  revision_id?: string;
}
export interface GPUProcess {
  PID: number;
  Name: string;
  Type: string;
  UsedVRAMBytes: number;
  UsedVRAMValid?: boolean;
  instance_id?: string;
  instance_name?: string;
  instance_state?: string;
}
export interface GPUInfo {
  Index: number;
  Vendor: string;
  Name: string;
  DriverVersion: string;
  ComputeCap: string;
  TotalVRAMBytes: number;
  UsedVRAMBytes: number;
  FreeVRAMBytes: number;
  UtilizationPct: number | null;
  PowerWatts: number | null;
  TempC: number | null;
  TelemetrySupported: boolean;
  UnsupportedReason: string;
  Processes: GPUProcess[] | null;
  StableID?: string;
  StableIDSource?: string;
  PCIBusID?: string;
  note?: string;
  monitored?: boolean;
  process_filter?: GPUProcessFilter;
  managed_instances?: ManagedGPUInstance[];
}
export interface GPUPreference {
  note: string;
  monitored: boolean;
  process_filter: GPUProcessFilter;
}
export interface GPUPreferencesState {
  revision: number;
  changed_at: number;
  items: Record<string, GPUPreference>;
}
export interface UpdateGPUPreferenceRequest {
  stable_id: string;
  note?: string;
  monitored?: boolean;
  process_filter?: GPUProcessFilter;
}
export interface CPUInfo {
  Model: string;
  PhysicalCores: number;
  LogicalThreads: number;
  PCores: number;
  ECores: number;
  AVX2: boolean;
  AVX512: boolean;
  AMX: boolean;
  NUMANodes: number;
}
export interface SystemInfo {
  Distro: string;
  Kernel: string;
  SystemdUserAvailable: boolean;
  LingerEnabled: boolean;
  IsWSL2: boolean;
  Warnings: string[] | null;
}
export interface HostSnapshot {
  Ready?: boolean;
  ProbedAt: string;
  CPU: CPUInfo;
  Memory: MemoryInfo;
  GPUs: GPUInfo[] | null;
  HasAvailableNVIDIA: boolean;
  GPUStatusNote: string;
  System: SystemInfo;
  live_updated_at?: number;
  live_stale?: boolean;
  prefs_revision?: number;
  gpu_scope?: GPUScope;
}

export type FrameworkID = 'llama.cpp' | 'sglang' | 'ktransformers' | 'vllm' | 'strata';
/** bundle 是解压即用的一整个目录，登记时填目录而不是程序。 */
export type FrameworkInstallKind = 'binary' | 'venv' | 'bundle';
export interface FrameworkProvider {
  id: FrameworkID;
  name: string;
  install_kind: FrameworkInstallKind;
  supports_instances: boolean;
  uv_available: boolean;
  uv_path: string;
  python_available: boolean;
  python_version: string;
  unavailable_reason: string;
}
export interface RegisterFrameworkRequest {
  framework?: string;
  binary_path?: string;
  lib_paths?: string[];
  install_root?: string;
}
export interface ParamDef {
  canonical: string;
  aliases: string[] | null;
  negated: string[] | null;
  value_type: string;
  enum_values: string[] | null;
  min: number | null;
  max: number | null;
  repeatable: boolean;
  common?: boolean;
  protected: boolean;
  remote_editable: boolean;
  conflicts: string[] | null;
  hardware_req: string[] | null;
  description: string;
  arity?: number;
  ordered?: boolean;
  /** 能填多个值，命令行里是几个独立的值，放在 values 里。 */
  variadic?: boolean;
  /** 整数也可以写成 32k 这样，human_auto 还接受 auto 和 -1。 */
  number_format?: 'human' | 'human_auto';
  deprecated?: boolean;
  /** Strata 的参数由谁读取。 */
  layer?: 'engine' | 'server' | 'config' | 'env';
  /** 只对这几种引擎有效，不写表示都有效。 */
  engines?: string[] | null;
}
export interface UnknownFlag { flag: string; remote_editable: boolean; description: string; takes_value?: boolean }
export interface FrameworkVersion {
  id: string;
  framework: string;
  binary_path: string;
  real_path?: string;
  lib_paths: string[] | null;
  binary_digest: string;
  version: string;
  capabilities: Record<string, ParamDef> | null;
  unknown_flags: UnknownFlag[] | null;
  probe_status: string;
  probe_error: string;
  created_at: number;
  updated_at: number;
  install_kind?: FrameworkInstallKind;
  install_root?: string;
  digest_version?: number;
  components?: Record<string, string>;
  source?: Record<string, unknown>;
  known_count?: number;
  removed_env_vars?: Record<string, string>;
}
export interface RefreshDiff {
  changed: boolean;
  version: FrameworkVersion;
  added_flags: string[] | null;
  removed_flags: string[] | null;
  affected_instances: string[] | null;
}

export interface FrameworkDir { dir: string; default_dir: string; is_custom: boolean }
export interface CompanionAsset {
  id: number;
  name: string;
  size: number;
  digest: string;
  has_digest: boolean;
}
export interface ReleaseAsset extends CompanionAsset {
  backend: string;
  recommended: boolean;
  recommend_reason: string;
  companion_asset: CompanionAsset | null;
  total_size: number;
  installable: boolean;
  unavailable_reason: string;
}
export type IndexPresetID = 'official' | 'tuna' | 'custom';
export interface IndexPreset { id: string; name: string; url: string }
export interface FrameworkRelease {
  tag: string;
  name: string;
  prerelease: boolean;
  published_at: string;
  html_url: string;
  assets: ReleaseAsset[];
  installable?: boolean;
  unavailable_reason?: string;
  recommended?: boolean;
  components?: Record<string, string>;
  wheel_summary?: string;
}
export type DownloadFrameworkRequest =
  | { framework?: 'llama.cpp' | 'strata'; tag: string; asset_id: number }
  | {
      framework: Exclude<FrameworkID, 'llama.cpp' | 'strata'>;
      version: string;
      index_preset: IndexPresetID;
      custom_index_url?: string;
      confirm_custom_index?: boolean;
    };
export type DownloadJobState =
  | 'queued'
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'installing'
  | 'registering'
  | 'done'
  | 'completed'
  | 'failed'
  | 'cancelled';
/** 用 uv 安装时的进度。大小是没下完的包的整包大小之和。 */
export interface InstallProgress {
  stage: 'venv' | 'resolve' | 'download' | 'install';
  done: number;
  left: number;
  left_bytes: number;
  idle_minutes: number;
  elapsed_minutes: number;
  limit_minutes: number;
}
export interface DownloadJob {
  id: string;
  framework?: string;
  tag: string;
  asset_id: number;
  asset_name: string;
  companion_asset_name: string;
  target_dir: string;
  repair_version_id?: string;
  stage_marker?: string;
  cleanup_pending?: boolean;
  source_summary?: string;
  state: DownloadJobState;
  stage_detail: string;
  downloaded_bytes: number;
  total_bytes: number;
  progress?: InstallProgress;
  main_sha256_ok: boolean;
  companion_sha256_ok: boolean;
  framework_version_id: string;
  error: string;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
}
export interface StrataSpec {
  id: string;
  about: string;
  credit: string;
  download_bytes: number;
  vram_bytes: number;
  ram_bytes: number;
  /** 显存和内存都放不下，运行时从硬盘读的部分。 */
  disk_read_bytes: number;
  verdict: 'fits' | 'slower' | 'no';
  recommended: boolean;
  vision: boolean;
  experimental: boolean;
  /** 要用的独立引擎包，空字符串表示用主引擎。同一系列的规格可能不同。 */
  engine_shape: string;
  /** 为 false 时不能在线准备，online_reason 写明原因。 */
  online?: boolean;
  online_reason?: string;
}
export interface StrataFamily {
  id: string;
  title: string;
  by: string;
  about: string;
  license: string;
  engine_shape: string;
  engine_ready: boolean;
  engine_bytes: number;
  contexts: number[];
  default_context: number;
  models: StrataSpec[];
}
/** 准备好的模型。config_path 就是生产实例的模型路径。 */
export interface StrataPrepared {
  config_path: string;
  name: string;
  family: string;
  model: string;
  title: string;
  custom: boolean;
  engine: string;
  shape: string;
  engine_ready: boolean;
  /** 这个模型的引擎用哪个参数设上下文，各引擎写法不同。 */
  context_flag: string;
  files_missing: boolean;
  prepared_at: number;
}
export interface StrataModels { families: StrataFamily[] | null; prepared: StrataPrepared[] | null }
export interface StrataBuild {
  family: string;
  model: string;
  title: string;
  custom: boolean;
  ready: boolean;
  download_bytes: number;
  files: { name: string; path: string; bytes: number; role: string; verified: string }[] | null;
  missing: { name: string; bytes: number; role: string }[] | null;
}
export interface StrataScan {
  builds: StrataBuild[] | null;
  unsupported: { path: string; arch: string; reason: string }[] | null;
  problems: string[] | null;
}
export interface StrataJobRequest {
  version_id: string;
  family: string;
  model: string;
  target_dir: string;
  source_dir: string;
  label: string;
  context: number;
  vision: boolean;
  mirror: 'official' | 'hf-mirror';
}
export interface StrataJob {
  id: string;
  version_id: string;
  family: string;
  model: string;
  title: string;
  state: 'queued' | 'engine' | 'preparing' | 'done' | 'failed' | 'cancelled' | 'interrupted';
  step: number;
  step_title: string;
  label: string;
  done_bytes: number;
  total_bytes: number;
  warnings: string[] | null;
  error: string;
  hint: string;
  config_path: string;
  created_at: number;
  updated_at: number;
  finished_at: number;
}
export interface DiscoveredFramework {
  framework?: string;
  install_kind?: FrameworkInstallKind;
  install_root?: string;
  version?: string;
  components?: Record<string, string>;
  binary_path: string;
  real_path: string;
  sources: ('framework_dir' | 'path' | 'common_dir' | 'running')[];
  lib_paths: string[] | null;
  registered: boolean;
  registered_id: string;
  registered_version: string;
  running_pids: number[] | null;
}

export interface DiscoveredService {
  PID: number;
  Mode: 'direct' | 'router';
  UnitName: string;
  TakeoverEligible: boolean;
  IneligibleReason: string;
  ListenHost: string;
  ListenPort: number;
  Models: string[] | null;
  BinaryPath: string;
  LibPaths: string[] | null;
  WorkingDir: string;
  APIKeyFile: string;
}
export interface FieldCheck { Flag: string; Expected: string; Actual: string; Source: string }
export interface TakeoverPreview {
  Config: InstanceConfig;
  BinaryPath: string;
  LibPaths: string[] | null;
  ExternalFieldChecks: FieldCheck[] | null;
  ModelArgDiffs: FieldCheck[] | null;
  Blockers: string[] | null;
  IgnoredDirectives: string[] | null;
  Equivalent: boolean;
}
export interface Proposal {
  proposal_id: string;
  SourceDigest: string;
  Preview: TakeoverPreview;
  ExpiresAt: number;
}
export interface ConfirmRequest { proposal_id: string; confirm_diffs?: boolean; health_timeout_sec?: number }
export interface SwitchJob {
  ID: string;
  ProposalID: string;
  Direction: string;
  SourceUnit: string;
  TargetUnit: string;
  InstanceID: string;
  SourceWasEnabled: boolean;
  ListenHost: string;
  ListenPort: number;
  State: string;
  Step: string;
  ErrorMessage: string;
  TailLogs: string;
  CreatedAt: number;
  UpdatedAt: number;
  FinishedAt: number | null;
}
export interface RemoteConfig {
  enabled: boolean;
  listen: string;
  allowed_hosts: string[] | null;
  tls_cert: string;
  tls_key: string;
}
export interface RemoteStatus { config: RemoteConfig; status: string }

/* 统一端口，代码和日志里叫转发入口。 */
export interface ForwardConfig { enabled: boolean; listen: string; tls_cert: string; tls_key: string; key_file: string }
export interface ModelIDOwner { model_id: string; instance_id: string; label?: string }
export interface ForwardTarget { instance_id: string; state: 'ready' | 'loading' | 'stopped' | 'error'; model: string; reason: string }
export interface ForwardStatus {
  version: string;
  revision: number;
  /** 现在真正监听的地址。 */
  listen: string;
  state: 'listening' | 'waiting' | 'error';
  reason: string;
  active: number;
  targets: ForwardTarget[] | null;
  /** 最近有请求用了没添加的标识，新的在前。 */
  unknown_models: { model: string; at: number }[] | null;
}
export type AdoptStep = 'prepare' | 'restart' | 'listen' | 'verify';
/** 最近一次接过地址的任务。 */
export interface Adoption {
  instance_id: string;
  listen: string;
  state: 'running' | 'done' | 'failed' | 'rolled_back';
  step: AdoptStep | 'rollback';
  failed_step: AdoptStep | '';
  error: string;
  started_at: number;
  finished_at: number;
}
export interface ForwardInfo {
  config: ForwardConfig;
  default_key_file: string;
  suggested_listen: string;
  service: 'running' | 'starting' | 'stopped' | 'failed';
  service_reason: string;
  /** 连不上统一端口时为 null。 */
  status: ForwardStatus | null;
  /** 统一端口正在用的就是最新保存的设置。 */
  applied: boolean;
  outdated: boolean;
  models: ModelIDOwner[];
  adopt: Adoption | null;
}

export type KeyScope = 'read' | 'operate' | 'full';
export interface ApiConfig { enabled: boolean; port: number; addresses: string[] }
export interface ApiKey {
  id: string;
  name: string;
  scope: KeyScope;
  domains: string[];
  created_at: number;
  /** 0 表示还没用过。 */
  last_used_at: number;
  last_used_from: string;
}
/** 管理 API 的设置、监听情况和全部管理密钥，密钥只有摘要。 */
export interface ApiAccess {
  machine_id: string;
  config: ApiConfig;
  /** 关着时是空的。 */
  listeners: { address: string; state: 'listening' | 'waiting' | 'error'; reason: string }[];
  /** 这台机器现在有的、能用来监听的地址。 */
  candidates: { address: string; kind: 'local' | 'tailscale' | 'lan'; device: string }[];
  keys: ApiKey[];
}
export type ApiKeyInput = Pick<ApiKey, 'name' | 'scope' | 'domains'>;

export interface ModelDirsResponse {
  dirs: string[];
  revision?: string;
}
export interface ScannedModel {
  path: string;
  dir: string;
  name: string;
  format: 'gguf' | 'hf';
  role: 'model' | 'mmproj' | 'companion';
  size_bytes: number;
  shard_count: number;
  missing_shards?: string[];
}
export interface ModelScanResponse {
  dirs: string[];
  models: ScannedModel[];
  truncated: boolean;
  warnings?: string[];
}

export type RecommendationTierID = 'speed' | 'long_context' | 'concurrent';
export interface ResourceUsageBreakdown {
  vram_total_bytes: number;
  vram_weights_bytes: number;
  vram_kv_bytes: number;
  vram_overhead_bytes: number;
  vram_margin_bytes: number;
  ram_total_bytes: number;
  ram_weights_bytes: number;
  ram_pinned_bytes: number;
  ram_kv_bytes: number;
  ram_overhead_bytes: number;
  ram_margin_bytes: number;
}
export interface PerGPUAllocation {
  stable_id: string;
  index: number;
  name: string;
  total_vram_bytes: number;
  free_vram_bytes: number;
  needed_vram_bytes: number;
  deficit_bytes: number;
}
export interface EvictionCandidate {
  instance_id: string;
  name: string;
  reclaim_vram_bytes: number;
  reclaim_ram_bytes: number;
}
export interface EvictionSuggestion {
  target_tier: RecommendationTierID;
  instances: EvictionCandidate[];
  reclaim_vram_bytes: number;
  reclaim_ram_bytes: number;
  can_fit_after: boolean;
  summary: string;
}
export interface RecommendationTier {
  id: RecommendationTierID;
  label: string;
  available: boolean;
  fit: boolean;
  confidence: 'high' | 'medium' | 'low';
  unavailable_reason?: string;
  context_length: number;
  concurrency: number;
  kv_dtype?: string;
  args: ArgEntry[];
  env?: { Key: string; Value: string }[];
  selected_gpu_ids?: string[];
  usage: ResourceUsageBreakdown;
  per_gpu?: PerGPUAllocation[];
  calibration_applied: boolean;
  calibration_samples: number;
  calibration_delta_vram_bytes?: number;
  calibration_delta_ram_bytes?: number;
  source: string;
  warnings?: string[];
  eviction?: EvictionSuggestion;
}
export interface ModelMetaSummary {
  format: 'gguf' | 'hf';
  architecture: string;
  unknown_architecture: boolean;
  confidence: 'high' | 'medium' | 'low';
  is_moe: boolean;
  layer_count: number;
  expert_count?: number;
  experts_used?: number;
  attention_kind: string;
  max_context_length?: number;
  non_expert_bytes: number;
  routed_expert_bytes: number;
  vision_bytes: number;
  companion_bytes: number;
  total_weight_bytes: number;
  warnings?: string[];
}
export interface RecommendationRequest {
  framework_version_id: string;
  model_path: string;
  companion_paths?: string[];
  working_dir?: string;
}
export type RecommendRequest = RecommendationRequest;
export interface RecommendationResponse {
  snapshot_ts: number;
  snapshot_stale: boolean;
  is_wsl2: boolean;
  framework: string;
  framework_version_id: string;
  eligible: boolean;
  ineligible_reason?: string;
  model: ModelMetaSummary;
  unmanaged_vram_bytes: number;
  tiers: RecommendationTier[];
  warnings?: string[];
}
export interface EstimateRequest {
  framework_version_id: string;
  model_path: string;
  companion_paths?: string[];
  working_dir?: string;
  args: ArgEntry[];
  env?: { Key: string; Value: string }[];
}
export interface EstimateResponse {
  snapshot_ts: number;
  snapshot_stale: boolean;
  is_wsl2: boolean;
  fit: boolean;
  confidence: 'high' | 'medium' | 'low';
  selected_gpu_ids?: string[];
  usage: ResourceUsageBreakdown;
  per_gpu?: PerGPUAllocation[];
  unmanaged_vram_bytes: number;
  calibration_applied: boolean;
  calibration_samples: number;
  warnings?: string[];
  eviction?: EvictionSuggestion;
}

export type OOMKind = 'none' | 'vram_oom' | 'ram_oom' | 'mlock_failed';
export interface SuggestedParamDiff {
  flag: string;
  action: 'set' | 'remove';
  old_value?: string;
  new_value?: string;
  reason: string;
}
export interface OOMDiagnosis {
  kind: OOMKind;
  summary: string;
  evidence: string;
  oom_kill_delta: number;
  invocation_id: string;
  suggested_changes: SuggestedParamDiff[];
  eviction?: EvictionSuggestion;
}

/** 服务端判断的异常，和管理 API 的 /alerts 同一份。 */
export interface InstanceAlert {
  id: string;
  kind: 'failed' | 'crash_loop' | 'exited' | 'queue' | 'slow';
  instance_id: string;
  instance_name: string;
  since: number;
  ended_at?: number;
  text: string;
}
export interface InstanceAlerts {
  checked_at: number;
  complete: boolean;
  alerts: InstanceAlert[];
  recent: InstanceAlert[];
}

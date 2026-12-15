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
export interface ApiFailure {
  error: string;
  code: string;
  manual_edit?: ManualEditReport;
  diff?: string;
  owner?: string;
}

export interface ArgEntry { flag: string; value: string }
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
  State: 'starting' | 'running' | 'stopped' | 'failed' | 'unavailable';
  Reason: string;
  TailLogs: string;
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
}
export interface InstanceInfo { instance: Instance; status: RuntimeStatus }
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
  Unavailable: Record<string, string> | null;
  LatencyUnavailable?: Record<string, boolean> | null;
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
}
export interface RangeResponse {
  StartTS: number;
  EndTS: number;
  StepMs: number;
  Series: MetricSeries[] | null;
  Requests: TelemetryRequest[] | null;
  Latency: LatencyPoint[] | null;
  LatencyUnavailable?: Record<string, boolean> | null;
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
}
export interface GPUProcess { PID: number; Name: string; Type: string; UsedVRAMBytes: number }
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
}
export interface UnknownFlag { flag: string; remote_editable: boolean; description: string }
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
export interface FrameworkRelease {
  tag: string;
  name: string;
  prerelease: boolean;
  published_at: string;
  html_url: string;
  assets: ReleaseAsset[];
}
export interface DownloadJob {
  id: string;
  tag: string;
  asset_id: number;
  asset_name: string;
  companion_asset_name: string;
  target_dir: string;
  state: 'queued' | 'downloading' | 'verifying' | 'extracting' | 'registering' | 'done' | 'failed' | 'cancelled';
  stage_detail: string;
  downloaded_bytes: number;
  total_bytes: number;
  main_sha256_ok: boolean;
  companion_sha256_ok: boolean;
  framework_version_id: string;
  error: string;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
}
export interface DiscoveredFramework {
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

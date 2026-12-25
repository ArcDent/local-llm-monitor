import { csrf, get, login, logout, me, resetToken, sseTicket, write } from '../auth/session';
import type * as T from './types';

export { ApiError } from '../auth/session';
const id = encodeURIComponent;
const instance = (key: string) => `instances/${id(key)}`;

export const api = {
  login, logout, me, csrf, sseTicket,
  host: () => get<T.HostSnapshot>('host'),
  reprobe: () => write<T.HostSnapshot>('host/reprobe'),
  frameworks: () => get<{ frameworks: T.FrameworkVersion[] | null }>('frameworks'),
  frameworkProviders: () => get<{ providers: T.FrameworkProvider[] }>('frameworks/providers'),
  registerFramework: (input: string | T.RegisterFrameworkRequest, lib_paths: string[] = []) =>
    write<T.FrameworkVersion>('frameworks', 'POST', typeof input === 'string' ? { binary_path: input, lib_paths } : input),
  refreshFramework: (key: string, force = true) => write<T.RefreshDiff>(`frameworks/${id(key)}/refresh${force ? '?force=1' : ''}`),
  deleteFramework: (key: string) => write<T.OK>(`frameworks/${id(key)}`, 'DELETE'),

  frameworkDir: () => get<T.FrameworkDir>('frameworks/dir'),
  setFrameworkDir: (dir: string) => write<T.FrameworkDir>('frameworks/dir', 'PUT', { dir }),
  frameworkReleases: (refresh = false, framework?: string) => {
    const params = new URLSearchParams();
    if (framework && framework !== 'llama.cpp') params.set('framework', framework);
    if (refresh) params.set('refresh', '1');
    const query = params.toString();
    return get<{ framework?: string; cached: boolean; fetched_at: number; releases: T.FrameworkRelease[]; index_presets?: T.IndexPreset[] }>(
      `frameworks/releases${query ? `?${query}` : ''}`);
  },
  downloadFramework: (
    input: string | T.DownloadFrameworkRequest,
    asset_id?: number,
  ) => write<T.DownloadJob>(
    'frameworks/downloads',
    'POST',
    typeof input === 'string' ? { tag: input, asset_id } : input,
  ),
  frameworkDownloads: (framework?: string) => get<{ jobs: T.DownloadJob[]; removed_version_ids?: string[] }>(
    `frameworks/downloads${framework ? `?framework=${id(framework)}` : ''}`),
  cancelFrameworkDownload: (key: string) => write<T.DownloadJob>(`frameworks/downloads/${id(key)}`, 'DELETE'),
  discoverFrameworks: (framework?: string) => get<{ truncated: boolean; candidates: T.DiscoveredFramework[] }>(
    `frameworks/discover${framework ? `?framework=${id(framework)}` : ''}`),

  strataModels: (version: string) => get<T.StrataModels>(`strata/models?version_id=${id(version)}`),
  scanStrata: (version_id: string, path: string) => write<T.StrataScan>('strata/scan', 'POST', { version_id, path }),
  strataJobs: () => get<{ jobs: T.StrataJob[] | null }>('strata/jobs'),
  prepareStrata: (body: T.StrataJobRequest) => write<T.StrataJob>('strata/jobs', 'POST', body),
  retryStrata: (key: string) => write<T.StrataJob>(`strata/jobs/${id(key)}/retry`),
  cancelStrata: (key: string) => write<T.StrataJob>(`strata/jobs/${id(key)}`, 'DELETE'),

  instance: (key: string) => get<T.InstanceDetail>(instance(key)),
  revisions: (key: string) => get<T.Revisions>(`${instance(key)}/revisions`),
  commandPreview: (key: string) => get<{ command: string }>(`${instance(key)}/command-preview`),
  instances: () => get<{ instances: T.InstanceInfo[] }>('instances'),
  alerts: () => get<T.InstanceAlerts>('alerts'),
  createInstance: (body: T.CreateInstanceRequest) => write<T.InstanceInfo>('instances', 'POST', body),
  previewLaunchCommand: (config: T.InstanceConfig) => write<T.CommandPreviewResponse>('instances/preview', 'POST', { config }),
  start: (key: string, opts?: { async?: boolean }) =>
    write<T.RuntimeStatus>(`${instance(key)}/start${opts?.async ? '?async=1' : ''}`),
  restart: (key: string) => write<T.RuntimeStatus>(`${instance(key)}/restart`),
  stop: (key: string) => write<T.OK>(`${instance(key)}/stop`),
  rollback: (key: string, body: T.Rollback) => write<T.Instance>(`${instance(key)}/rollback`, 'POST', body),
  saveInstance: (key: string, body: T.SaveConfig) => write<T.Instance>(instance(key), 'PUT', body),
  renameInstance: (key: string, name: string) => write<T.Instance>(`${instance(key)}/display-name`, 'PUT', { display_name: name }),
  setAutostartOrder: (items: T.AutostartOrderItem[]) => write<T.OK>('instances/autostart-order', 'PUT', { items }),
  deleteInstance: (key: string) => write<T.OK>(instance(key), 'DELETE'),
  oomDiagnosis: (key: string) => get<T.OOMDiagnosis>(`${instance(key)}/oom-diagnosis`),

  modelDirs: () => get<T.ModelDirsResponse>('models/dirs'),
  setModelDirs: (dirs: string[], baseRevision?: string) => write<T.ModelDirsResponse>(
    'models/dirs',
    'PUT',
    baseRevision !== undefined && baseRevision !== '' ? { dirs, base_revision: baseRevision } : { dirs },
  ),
  scanModels: () => get<T.ModelScanResponse>('models/scan'),
  recommend: (body: T.RecommendationRequest) => write<T.RecommendationResponse>('recommendations', 'POST', body),
  estimate: (body: T.EstimateRequest) => write<T.EstimateResponse>('recommendations/estimate', 'POST', body),

  services: () => get<{ services: T.DiscoveredService[] | null }>('takeover/services'),
  createProposal: (unit_name: string) => write<T.Proposal>('takeover/proposals', 'POST', { unit_name }),
  switchService: ({ proposal_id, confirm_diffs, health_timeout_sec }: T.ConfirmRequest) =>
    write<T.SwitchJob>('takeover/switch', 'POST', { proposal_id, confirm_diffs, health_timeout_sec }),
  restore: (key: string) => write<T.SwitchJob>(`takeover/restore/${id(key)}`),
  jobs: () => get<{ jobs: T.SwitchJob[] }>('takeover/jobs'),
  job: (key: string) => get<T.SwitchJob>(`takeover/jobs/${id(key)}`),

  range: (range: T.TimeRange, maxPoints = 1000) =>
    get<T.RangeResponse>(`telemetry/range?range=${range}&max_points=${maxPoints}`),
  breakdown: () => get<T.ResourceBreakdown>('telemetry/breakdown'),
  dashboardCharts: () => get<{ hidden: string[] }>('settings/dashboard-charts'),
  setDashboardCharts: (hidden: string[]) => write<{ hidden: string[] }>('settings/dashboard-charts', 'PUT', { hidden }),
  gpuPreferences: () => get<T.GPUPreferencesState>('settings/gpus'),
  updateGpuPreference: (body: T.UpdateGPUPreferenceRequest) => write<T.GPUPreferencesState>('settings/gpus', 'PUT', body),
  remote: () => get<T.RemoteStatus>('settings/remote'),
  setRemote: (body: T.RemoteConfig) => write<T.RemoteStatus>('settings/remote', 'POST', body),
  resetToken,

  apiAccess: () => get<T.ApiAccess>('settings/api', 15000),
  setApiAccess: (config: T.ApiConfig) => write<T.ApiAccess>('settings/api', 'PUT', { config }, 15000),
  /** secret 是密钥原文，只有这一次。 */
  createApiKey: (body: T.ApiKeyInput) => write<{ key: T.ApiKey; secret: string }>('settings/api/keys', 'POST', body, 15000),
  updateApiKey: (key: string, body: T.ApiKeyInput) => write<{ key: T.ApiKey }>(`settings/api/keys/${id(key)}`, 'PUT', body, 15000),
  revokeApiKey: (key: string) => write<T.OK>(`settings/api/keys/${id(key)}`, 'DELETE', undefined, 15000),

  forward: () => get<T.ForwardInfo>('forward'),
  setForward: (config: T.ForwardConfig) => write<T.ForwardInfo>('forward', 'PUT', { config }),
  restartForward: () => write<T.ForwardInfo>('forward/restart'),
  /** base 是确认时看到的修订，配置在别处改过就不接过。 */
  adoptAddress: (instance_id: string, model_ids: string[], base_revision_id: string) => write<T.ForwardInfo>('forward/adopt', 'POST', { instance_id, model_ids, base_revision_id }),
  /** 整组替换。base 是改之前读到的那一组，move 写明每个要换过来的标识现在归谁，和实际不一致时什么都不改。 */
  setModelIDs: (key: string, model_ids: string[], base_model_ids: string[], move?: Record<string, string>) =>
    write<{ model_ids: string[] }>(`${instance(key)}/models`, 'PUT', { model_ids, base_model_ids, ...(move ? { move } : {}) }),
  /** 换一个空闲端口并启动。 */
  changePort: (key: string) => write<T.InstanceInfo>(`${instance(key)}/port`, 'POST', { start: true }),
};

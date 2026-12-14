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
  registerFramework: (binary_path: string, lib_paths: string[] = []) =>
    write<T.FrameworkVersion>('frameworks', 'POST', { binary_path, lib_paths }),
  refreshFramework: (key: string) => write<T.RefreshDiff>(`frameworks/${id(key)}/refresh`),
  deleteFramework: (key: string) => write<T.OK>(`frameworks/${id(key)}`, 'DELETE'),

  instance: (key: string) => get<T.InstanceDetail>(instance(key)),
  revisions: (key: string) => get<T.Revisions>(`${instance(key)}/revisions`),
  commandPreview: (key: string) => get<{ command: string }>(`${instance(key)}/command-preview`),
  instances: () => get<{ instances: T.InstanceInfo[] }>('instances'),
  start: (key: string) => write<T.RuntimeStatus>(`${instance(key)}/start`),
  restart: (key: string) => write<T.RuntimeStatus>(`${instance(key)}/restart`),
  stop: (key: string) => write<T.OK>(`${instance(key)}/stop`),
  rollback: (key: string, body: T.Rollback) => write<T.Instance>(`${instance(key)}/rollback`, 'POST', body),
  saveInstance: (key: string, body: T.SaveConfig) => write<T.Instance>(instance(key), 'PUT', body),
  setAutostartOrder: (items: T.AutostartOrderItem[]) => write<T.OK>('instances/autostart-order', 'PUT', { items }),
  deleteInstance: (key: string) => write<T.OK>(instance(key), 'DELETE'),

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
  remote: () => get<T.RemoteStatus>('settings/remote'),
  setRemote: (body: T.RemoteConfig) => write<T.RemoteStatus>('settings/remote', 'POST', body),
  resetToken,
};

import { useCallback } from 'preact/hooks';
import { api, ApiError } from '../../api/client';
import type { Adoption, ForwardInfo, InstanceConfig, ModelIDOwner } from '../../api/types';
import { reasonOf, usePolled } from '../../components/usePolled';
import { t, type MessageKey } from '../../i18n';

/* 统一端口的取数和判断，设置分区、详情页、开启生产页和看板共用。 */

export { reasonOf };
export const sameID = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
export const joinAddr = (host: string, port: number | string) => `${host.includes(':') ? `[${host}]` : host}:${port}`;
export const addressOf = (cfg: InstanceConfig) => joinAddr(cfg.ListenHost, cfg.ListenPort);
/** 其他设备能直接连、不用证书的地址。 */
export const isTailscale = (host: string) => /^\[?(100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|fd7a:115c:a1e0:)/i.test(host.trim());
/** 放进命令里的网址。zsh 会把方括号当成通配符，要加引号。 */
export const quoted = (url: string) => (url.includes('[') ? `'${url}'` : url);
export const isLoopback = (host: string) => /^(127\.|localhost$|\[?::1\]?$)/i.test(host.trim());

export const ownerOf = (models: ModelIDOwner[], id: string) => models.find(item => sameID(item.model_id, id));
export const idsOf = (models: ModelIDOwner[], instance: string) => models.filter(item => item.instance_id === instance).map(item => item.model_id);
/** 模型标识哪里不对，没问题时返回空字符串。占用只能按已经读到的判断，提交时服务端再核对。 */
export function idProblem(id: string, list: string[], at: number, taken?: string): string {
  if (!id) return t('modelIdRequired');
  if (!/^[A-Za-z0-9][A-Za-z0-9._/:-]{0,127}$/.test(id)) return t('modelIdInvalid');
  if (list.findIndex(item => sameID(item, id)) < at) return t('modelIdTwice');
  return taken ? t('modelIdTaken', { name: taken }) : '';
}
/** 提交时发现标识归别人了，服务端写明现在归谁。 */
export const takenOf = (err: unknown): ModelIDOwner[] | null => (err instanceof ApiError && err.code === 'model_id_taken' ? err.detail.taken ?? [] : null);

/** 新标识的建议值：启动参数里的模型名，不合规定就用服务名。 */
export function suggestID({ Args, Name }: InstanceConfig): string {
  const entry = Args?.find(({ flag }) => flag === '--alias' || flag === '-a' || flag === '--served-model-name');
  const id = (entry?.values?.[0] ?? entry?.value ?? '').split(',')[0].trim();
  return id && !idProblem(id, [id], 0) ? id : Name;
}

/** 接过地址走到哪了。正在退回时后端仍算进行中，但已经写好失败的那一步。 */
export const adoptPhase = ({ state, failed_step }: Adoption) => (state === 'running' && failed_step ? 'back' : state);

type Tone = 'good' | 'warn' | 'bad' | 'off';
interface EntryState { tone: Tone; word: MessageKey; reason: string; live: boolean }
/** 统一端口现在怎么样。live 表示真的在监听。 */
export function entryState(info: ForwardInfo | null, failed = false): EntryState {
  const state = (tone: Tone, word: MessageKey, reason = '', live = false): EntryState => ({ tone, word, reason, live });
  if (failed || !info) return failed ? state('bad', 'entryReadFailed') : state('off', 'entryReading');
  const { config, service, service_reason, status } = info;
  if (!config.enabled) return state('off', 'entryStopped');
  if (status?.state === 'listening') return state('good', 'entryListening', '', true);
  if (status) return status.state === 'waiting' ? state('warn', 'entryWaiting', status.reason) : state('bad', 'entryError', status.reason);
  return service === 'failed' || service === 'stopped' ? state('bad', 'entryError', service_reason) : state('warn', 'entryStarting');
}

/** 归某个生产实例的标识现在能不能调用。 */
export function modelState(info: ForwardInfo, instance: string): { tone: Tone; word: MessageKey; fg: string; reason: string } {
  const target = info.status?.targets?.find(item => item.instance_id === instance);
  if (!entryState(info).live) return { tone: 'off', word: 'entryNotLive', fg: 'soft', reason: '' };
  switch (target?.state) {
    case 'ready': return { tone: 'good', word: 'modelReady', fg: '', reason: '' };
    case 'loading': return { tone: 'warn', word: 'modelLoading', fg: 'warn-fg', reason: '' };
    case 'error': return { tone: 'bad', word: 'modelMismatch', fg: 'bad-fg', reason: target.reason };
    case 'stopped': return { tone: 'off', word: 'modelStopped', fg: 'soft', reason: '' };
    default: return { tone: 'off', word: 'modelApplying', fg: 'soft', reason: '' };
  }
}
export const readyCount = (info: ForwardInfo) => info.models.filter(item => modelState(info, item.instance_id).tone === 'good').length;

/** 接过地址时读得勤一点，四步能跟得上。 */
const BUSY_MS = 1000;
export type Forward = ReturnType<typeof useForward>;
/** 读统一端口的状态并定时更新。 */
export function useForward(every = 3000, enabled = true) {
  const { patch, ...rest } = usePolled(api.forward, now => (now?.adopt?.state === 'running' ? BUSY_MS : every), enabled);
  /** 标识改好以后先按结果显示。 */
  const setIDs = useCallback((instance: string, ids: string[]) => patch(now => ({ ...now, models: [
    ...now.models.filter(item => item.instance_id !== instance && !ids.some(id => sameID(id, item.model_id))), ...ids.map(model_id => ({ model_id, instance_id: instance })),
  ] })), []);
  return { ...rest, setIDs };
}

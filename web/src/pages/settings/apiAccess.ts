import type { ApiAccess, ApiKey, KeyScope } from '../../api/types';
import { t, type MessageKey } from '../../i18n';
import { isLoopback, isTailscale, joinAddr } from '../entry/forward';

/* 管理 API 的判断，设置分区里各块共用。 */

export type Kind = 'local' | 'tailscale' | 'lan';
export const KIND: Record<Kind, MessageKey> = { local: 'apiKindLocal', tailscale: 'apiKindTailscale', lan: 'apiKindLan' };
export const SCOPES: { id: KeyScope; label: MessageKey; note: MessageKey; tone: string }[] = [
  { id: 'read', label: 'scopeRead', note: 'scopeReadNote', tone: '' },
  { id: 'operate', label: 'scopeOperate', note: 'scopeOperateNote', tone: ' accent' },
  { id: 'full', label: 'scopeFull', note: 'scopeFullNote', tone: ' warn' },
];
export const LOCAL = '127.0.0.1';
export const urlOf = (address: string, port: number | string) => `http://${joinAddr(address, port)}`;

const kindOf = (address: string): Kind => (isLoopback(address) ? 'local' : isTailscale(address) ? 'tailscale' : 'lan');
export interface Host { address: string; kind: Kind; gone: boolean }
/** 能勾选的地址。已经存过、现在找不到网卡的留着；本机的 IPv6 地址只在存过时才列。 */
export function hostsOf({ candidates, config }: ApiAccess): Host[] {
  const found = new Map<string, Host>(candidates.filter(({ address, kind }) => kind !== 'local' || address === LOCAL || config.addresses.includes(address))
    .map(({ address, kind }) => [address, { address, kind, gone: false }]));
  for (const address of config.addresses) if (!found.has(address)) found.set(address, { address, kind: kindOf(address), gone: true });
  return [...found.values()];
}
export const kindIn = (hosts: Host[], address: string) => hosts.find(host => host.address === address)?.kind ?? kindOf(address);

export const liveOf = ({ listeners }: ApiAccess) => listeners.filter(item => item.state === 'listening').map(item => item.address);
export const downOf = ({ listeners }: ApiAccess) => listeners.filter(item => item.state !== 'listening');
export function stateOf(info: ApiAccess): { tone: string; word: string } {
  const count = info.config.addresses.length, ok = liveOf(info).length;
  if (!info.config.enabled) return { tone: 'off', word: t('remoteStatusDisabled') };
  if (ok === count) return { tone: 'good', word: count > 1 ? t('apiStateMany', { count }) : t('entryListening') };
  return ok ? { tone: 'warn', word: t('apiStatePart', { count, ok }) } : { tone: 'bad', word: t(count > 1 ? 'apiStateNone' : 'keyAddrBad') };
}

/** 端口写得对不对，不对时返回 0。小于 1024 的要管理员权限，不让填。 */
export const portOf = (text: string) => (/^\d+$/.test(text.trim()) && Number(text) >= 1024 && Number(text) <= 65535 ? Number(text) : 0);

export const cleanDomains = (list: string[]) => [...new Set(list.map(item => item.trim().toLowerCase()).filter(Boolean))];
/** 域名写错在哪，没问题时返回空字符串。 */
export function domainProblem(value: string): string {
  if (value.includes('://')) return t('domainScheme');
  if (value.includes('/')) return t('domainPath');
  if (value.includes('*')) return t('domainWildcard');
  if (/^[\d.]+$/.test(value) || value.includes('[') || value.split(':').length > 2) return t('domainIP');
  if (value.includes(':')) return t('domainPort');
  return value.length > 253 || !/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/.test(value) ? t('domainInvalid') : '';
}
export const domainsOf = (keys: ApiKey[]) => [...new Set(keys.flatMap(key => key.domains))];
/** 名称哪里不对。self 是正在编辑的那把。 */
export function nameProblem(name: string, keys: ApiKey[], self?: string): string {
  if (!name) return t('keyNameRequired');
  return keys.some(key => key.id !== self && key.name === name) ? t('keyNameTaken', { name }) : '';
}

/** 手机扫到的内容。字段名和手机软件约定好了，不能改。 */
export const bindText = (machine: string, addr: string[], key: string) => JSON.stringify({ t: 'llmon-bind', v: 1, id: machine, addr, key });

export const dateText = (at: number) => new Date(at).toLocaleString('zh-CN', { hour12: false });
export function sinceText(at: number, now = Date.now()): string {
  const minutes = Math.floor((now - at) / 60000);
  if (minutes < 1) return t('timeNow');
  if (minutes < 60) return t('timeMinutes', { count: minutes });
  if (minutes < 1440) return t('timeHours', { count: Math.floor(minutes / 60) });
  return minutes < 43200 ? t('timeDays', { count: Math.floor(minutes / 1440) }) : dateText(at);
}
export const usedText = ({ last_used_at: at, last_used_from: from }: ApiKey) => (!at ? t('keyUnused') : isLoopback(from) ? t('keyUsedLocal', { time: sinceText(at) }) : t('keyUsed', { time: sinceText(at), from }));

/** 把焦点放到第一处写错的地方，页面跟着滚过去。 */
export const focusProblem = (root: HTMLElement | null) => requestAnimationFrame(() =>
  (root?.querySelector<HTMLElement>('[aria-invalid="true"], [data-bad] input') ?? root?.querySelector<HTMLElement>('.fold-btn'))?.focus());

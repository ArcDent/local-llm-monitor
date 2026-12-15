import { zhCN } from './zh-CN';

export { zhCN };
export type MessageKey = keyof typeof zhCN;
export type Catalog = Record<MessageKey, string>;
export const catalogs: Record<'zh-CN', Catalog> = { 'zh-CN': zhCN };

export function t(key: MessageKey, params: Record<string, string | number> = {}): string {
  return catalogs['zh-CN'][key].replace(/\{(\w+)\}/g, (slot, name) => String(params[name] ?? slot));
}

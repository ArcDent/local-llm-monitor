import { ApiError } from '../../api/client';
import type { FrameworkProvider } from '../../api/types';
import { t } from '../../i18n';

const NAMES: Record<string, string> = { 'llama.cpp': 'llama.cpp', sglang: 'SGLang', ktransformers: 'KTransformers', vllm: 'vLLM', strata: 'Strata' };

export function frameworkName(id: string | undefined, providers: FrameworkProvider[] = []): string {
  return providers.find(p => p.id === id)?.name ?? NAMES[id || 'llama.cpp'] ?? id!;
}
/** llama.cpp 和 Strata 直接下载 GitHub 上的程序包，其余靠 uv。 */
export const usesUV = (id: string | undefined) => Boolean(id) && id !== 'llama.cpp' && id !== 'strata';
export function formatComponents(components?: Record<string, string>): string {
  return Object.entries(components ?? {}).filter(([, v]) => Boolean(v)).map(([k, v]) => `${k} ${v}`).join(' · ');
}
export function parsePathList(raw: string): string[] {
  return raw.split(/[\n,]+/).map(item => item.trim()).filter(Boolean);
}
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${+(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 ** 3) return `${+(bytes / 1024 ** 2).toFixed(1)} MiB`;
  return `${+(bytes / 1024 ** 3).toFixed(2)} GiB`;
}
export const reasonOf = (err: unknown) => err instanceof ApiError ? err.message : t('requestFailed');

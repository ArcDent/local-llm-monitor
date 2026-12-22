import type {
  ArgEntry, FrameworkID, FrameworkProvider, FrameworkVersion, InstanceConfig, PerGPUAllocation, RecommendationResponse, RestartPolicy, ScannedModel,
} from '../../api/types';
import { t } from '../../i18n';
import { DEFAULT_FRAMEWORK_PROVIDERS, formatBytes, FRAMEWORK_ORDER, unsupportedArgReason } from '../instances/frameworkMeta';

export const MASKED_SECRET_VALUE = '[已隐藏]';

export interface SnapshotBaseline {
  snapshotTs: number;
  freeVramBytes?: number;
  perGpuFree?: Record<string, number>;
  selectedGpuIds?: string[];
  draftKey?: string;
}

export interface KTWeightDirCandidate {
  dirPath: string;
  kind: 'gguf' | 'hf';
  totalBytes: number;
  missingShards: string[];
}

export function sumFreeVram(perGpu?: PerGPUAllocation[]): number | undefined {
  if (!perGpu || perGpu.length === 0) return undefined;
  return perGpu.reduce((sum, gpu) => sum + Math.max(0, gpu.free_vram_bytes), 0);
}

export function extractPerGpuFree(perGpu?: PerGPUAllocation[]): Record<string, number> | undefined {
  if (!perGpu || perGpu.length === 0) return undefined;
  const map: Record<string, number> = {};
  let count = 0;
  for (const gpu of perGpu) {
    if (!gpu.stable_id) continue;
    map[gpu.stable_id] = Math.max(0, gpu.free_vram_bytes);
    count++;
  }
  return count > 0 ? map : undefined;
}

export function extractSelectedGpuIds(perGpu?: PerGPUAllocation[], explicitIds?: string[]): string[] | undefined {
  const raw = explicitIds?.length
    ? explicitIds
    : (perGpu ?? []).filter(gpu => gpu.needed_vram_bytes > 0).map(gpu => gpu.stable_id);
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const id of raw) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  return ordered.length > 0 ? ordered : undefined;
}

export function baselineFromPerGpu(
  snapshotTs: number,
  perGpu?: PerGPUAllocation[],
  selectedGpuIds?: string[],
): SnapshotBaseline {
  return {
    snapshotTs,
    freeVramBytes: sumFreeVram(perGpu),
    perGpuFree: extractPerGpuFree(perGpu),
    selectedGpuIds: extractSelectedGpuIds(perGpu, selectedGpuIds),
  };
}

export function baselineFromRecommendation(rec: RecommendationResponse): SnapshotBaseline {
  const byStableId = new Map<string, PerGPUAllocation>();
  let fallbackPerGpu: PerGPUAllocation[] | undefined;
  for (const tier of rec.tiers) {
    if (!tier.per_gpu?.length) continue;
    if (!fallbackPerGpu) fallbackPerGpu = tier.per_gpu;
    for (const gpu of tier.per_gpu) {
      if (gpu.stable_id && !byStableId.has(gpu.stable_id)) {
        byStableId.set(gpu.stable_id, gpu);
      }
    }
  }
  const combined = byStableId.size > 0 ? [...byStableId.values()] : fallbackPerGpu;
  // Do not attach a tier's selectedGpuIds before the user adopts a tier or runs a draft estimate.
  return {
    snapshotTs: rec.snapshot_ts,
    freeVramBytes: sumFreeVram(combined),
    perGpuFree: extractPerGpuFree(combined),
  };
}

export function cleanEnvEntries(list: { Key: string; Value: string }[] | null | undefined): { Key: string; Value: string }[] {
  return (list ?? [])
    .map(pair => ({ Key: pair.Key.trim(), Value: pair.Value }))
    .filter(pair => pair.Key || pair.Value);
}

export function argEntryHasMaskedSecret(entry: ArgEntry): boolean {
  return entry.value === MASKED_SECRET_VALUE ||
    Boolean(entry.values?.some(v => v === MASKED_SECRET_VALUE));
}

export function findMaskedSecretField(
  argList: ArgEntry[],
  envPairs: { Key: string; Value: string }[],
): string | null {
  for (const entry of argList) {
    if (argEntryHasMaskedSecret(entry)) {
      return entry.flag;
    }
  }
  for (const pair of envPairs) {
    if (pair.Value === MASKED_SECRET_VALUE) {
      return pair.Key || MASKED_SECRET_VALUE;
    }
  }
  return null;
}

export function restoreSubmittedSecrets(synced: InstanceConfig, submitted: InstanceConfig): InstanceConfig {
  const submittedEnvQueues = new Map<string, string[]>();
  const submittedEnvLast = new Map<string, string>();
  for (const pair of cleanEnvEntries(submitted.Env)) {
    if (pair.Key && pair.Value !== MASKED_SECRET_VALUE) {
      const queue = submittedEnvQueues.get(pair.Key) ?? [];
      queue.push(pair.Value);
      submittedEnvQueues.set(pair.Key, queue);
      submittedEnvLast.set(pair.Key, pair.Value);
    }
  }

  const submittedArgQueues = new Map<string, ArgEntry[]>();
  const submittedArgLast = new Map<string, ArgEntry>();
  for (const entry of submitted.Args ?? []) {
    if (!argEntryHasMaskedSecret(entry)) {
      const copy: ArgEntry = {
        ...entry,
        ...(entry.values ? { values: [...entry.values] } : {}),
      };
      const queue = submittedArgQueues.get(entry.flag) ?? [];
      queue.push(copy);
      submittedArgQueues.set(entry.flag, queue);
      submittedArgLast.set(entry.flag, copy);
    }
  }

  const nextEnv = synced.Env
    ? synced.Env.map(pair => {
      const key = pair.Key.trim();
      if (pair.Value === MASKED_SECRET_VALUE && key) {
        const queue = submittedEnvQueues.get(key);
        const restored = queue?.length ? queue.shift()! : submittedEnvLast.get(key);
        if (restored !== undefined) {
          return { Key: pair.Key, Value: restored };
        }
      }
      return { Key: pair.Key, Value: pair.Value };
    })
    : synced.Env;

  const nextArgs = synced.Args
    ? synced.Args.map(entry => {
      if (argEntryHasMaskedSecret(entry)) {
        const queue = submittedArgQueues.get(entry.flag);
        const restored = queue?.length ? queue.shift()! : submittedArgLast.get(entry.flag);
        if (restored) {
          return {
            ...restored,
            ...(restored.values ? { values: [...restored.values] } : {}),
          };
        }
      }
      return {
        ...entry,
        ...(entry.values ? { values: [...entry.values] } : {}),
      };
    })
    : synced.Args;

  return {
    ...synced,
    Args: nextArgs,
    Env: nextEnv,
  };
}

export function buildConfigKey(params: {
  selectedVersionId: string;
  name: string;
  modelPath: string;
  companionPathsKey: string;
  listenHost: string;
  listenPort: number;
  apiKeyFile: string;
  workingDir: string;
  autostart: boolean;
  description: string;
  restartPolicy: RestartPolicy;
  argsKey: string;
  envKey: string;
}): string {
  return JSON.stringify(params);
}

export function configKeyFromInstanceConfig(cfg: InstanceConfig): string {
  const companions = (cfg.CompanionPaths ?? []).map(s => s.trim()).filter(Boolean).join('\n');
  return buildConfigKey({
    selectedVersionId: cfg.FrameworkVersionID,
    name: cfg.Name.trim(),
    modelPath: cfg.ModelPath.trim(),
    companionPathsKey: companions,
    listenHost: cfg.ListenHost.trim() || '127.0.0.1',
    listenPort: cfg.ListenPort,
    apiKeyFile: (cfg.APIKeyFile ?? '').trim(),
    workingDir: (cfg.WorkingDir ?? '').trim(),
    autostart: Boolean(cfg.Autostart),
    description: (cfg.Description ?? '').trim(),
    restartPolicy: { ...cfg.RestartPolicy },
    argsKey: JSON.stringify(cfg.Args ?? []),
    envKey: JSON.stringify(cleanEnvEntries(cfg.Env)),
  });
}

export function parentDirOfPath(filePath: string): string {
  const trimmed = filePath.trim().replace(/\/+$/, '');
  const idx = trimmed.lastIndexOf('/');
  if (idx < 0) return '';
  return idx === 0 ? '/' : trimmed.slice(0, idx);
}

export function buildKTWeightDirCandidates(models: ScannedModel[]): KTWeightDirCandidate[] {
  const byDir = new Map<string, KTWeightDirCandidate>();
  for (const m of models) {
    if (m.role === 'mmproj') continue;
    let dirPath = '';
    let kind: 'gguf' | 'hf';
    if (m.format === 'gguf') {
      dirPath = parentDirOfPath(m.path);
      kind = 'gguf';
    } else if (m.format === 'hf') {
      const trimmed = m.path.trim();
      dirPath = trimmed === '/' ? '/' : trimmed.replace(/\/+$/, '');
      kind = 'hf';
    } else {
      continue;
    }
    if (!dirPath) continue;
    const existing = byDir.get(dirPath);
    if (!existing) {
      byDir.set(dirPath, {
        dirPath,
        kind,
        totalBytes: Math.max(0, m.size_bytes),
        missingShards: [...(m.missing_shards ?? [])],
      });
    } else {
      existing.totalBytes += Math.max(0, m.size_bytes);
      if (m.missing_shards?.length) {
        for (const shard of m.missing_shards) {
          if (!existing.missingShards.includes(shard)) existing.missingShards.push(shard);
        }
      }
    }
  }
  return [...byDir.values()];
}

export function formatKTDirOptionLabel(candidate: KTWeightDirCandidate): string {
  const kindTag = candidate.kind === 'gguf' ? t('launchCompanionKTDirGGUF') : t('launchCompanionKTDirHF');
  const missing = candidate.missingShards.length
    ? ` · ${t('modelMissingShardsBadge', { count: candidate.missingShards.length })}`
    : '';
  return `${candidate.dirPath} (${kindTag} · ${formatBytes(candidate.totalBytes)}${missing})`;
}

export function supportsMetricsFlag(ver: FrameworkVersion | undefined): boolean {
  if (!ver || ver.framework !== 'llama.cpp') return false;
  const def = ver.capabilities?.['--metrics'];
  if (def && !def.protected) return true;
  return Boolean(ver.unknown_flags?.some(u => u.flag === '--metrics'));
}

export function defaultArgsForVersion(ver: FrameworkVersion | undefined): ArgEntry[] {
  return supportsMetricsFlag(ver) ? [{ flag: '--metrics', value: '' }] : [];
}

export function formatModelOptionLabel(model: ScannedModel): string {
  const formatTag = model.format === 'gguf' ? 'GGUF' : 'HF';
  const missing = model.missing_shards?.length
    ? ` · ${t('modelMissingShardsBadge', { count: model.missing_shards.length })}`
    : '';
  return `${model.name} (${formatTag} · ${formatBytes(model.size_bytes)}${missing})`;
}

export function filterCompatibleArgs(
  args: ArgEntry[],
  nextVersion: FrameworkVersion | undefined,
  frameworkChanged: boolean,
): ArgEntry[] {
  if (!args.length) return [];
  const caps = nextVersion?.capabilities;
  const unknowns = nextVersion?.unknown_flags ?? [];
  const hasProbedFlags = Boolean(caps && Object.keys(caps).length > 0) || unknowns.length > 0;
  if (!hasProbedFlags) {
    return frameworkChanged ? [] : args;
  }
  const allowed = new Set<string>();
  if (caps) {
    for (const [flag, def] of Object.entries(caps)) {
      if (def.protected) continue;
      allowed.add(flag);
    }
  }
  for (const item of unknowns) {
    if (item.flag) allowed.add(item.flag);
  }
  return args.filter(entry => {
    if (!allowed.has(entry.flag)) return false;
    const def = caps?.[entry.flag];
    return !unsupportedArgReason(entry.flag, def?.canonical);
  });
}

export function mergeProviders(serverProviders: FrameworkProvider[] | undefined): FrameworkProvider[] {
  const byId = new Map<string, FrameworkProvider>();
  for (const p of DEFAULT_FRAMEWORK_PROVIDERS) byId.set(p.id, p);
  for (const p of serverProviders ?? []) byId.set(p.id, p);
  const ordered: FrameworkProvider[] = [];
  for (const id of FRAMEWORK_ORDER) {
    const found = byId.get(id);
    if (found) ordered.push(found);
  }
  for (const [id, p] of byId) {
    if (!FRAMEWORK_ORDER.includes(id as FrameworkID)) ordered.push(p);
  }
  return ordered;
}

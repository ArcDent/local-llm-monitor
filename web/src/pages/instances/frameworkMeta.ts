import type {
  ArgEntry,
  FrameworkID,
  FrameworkProvider,
  FrameworkVersion,
  ParamDef,
  RestartPolicy,
  SuggestedParamDiff,
} from '../../api/types';
import { t, type MessageKey } from '../../i18n';

export const FRAMEWORK_ORDER: FrameworkID[] = ['llama.cpp', 'sglang', 'ktransformers', 'vllm', 'strata'];

export const DEFAULT_FRAMEWORK_PROVIDERS: FrameworkProvider[] = [
  {
    id: 'llama.cpp',
    name: 'llama.cpp',
    install_kind: 'binary',
    supports_instances: true,
    uv_available: false,
    uv_path: '',
    python_available: false,
    python_version: '',
    unavailable_reason: '',
  },
  {
    id: 'sglang',
    name: 'SGLang',
    install_kind: 'venv',
    supports_instances: true,
    uv_available: false,
    uv_path: '',
    python_available: false,
    python_version: '',
    unavailable_reason: '',
  },
  {
    id: 'ktransformers',
    name: 'KTransformers',
    install_kind: 'venv',
    supports_instances: true,
    uv_available: false,
    uv_path: '',
    python_available: false,
    python_version: '',
    unavailable_reason: '',
  },
  {
    id: 'vllm',
    name: 'vLLM',
    install_kind: 'venv',
    supports_instances: true,
    uv_available: false,
    uv_path: '',
    python_available: false,
    python_version: '',
    unavailable_reason: '',
  },
  {
    id: 'strata',
    name: 'Strata',
    install_kind: 'bundle',
    supports_instances: true,
    uv_available: false,
    uv_path: '',
    python_available: false,
    python_version: '',
    unavailable_reason: '',
  },
];

export function isKnownFrameworkID(value: string | undefined | null): value is FrameworkID {
  return FRAMEWORK_ORDER.includes(value as FrameworkID);
}

export function defaultHealthTimeoutSec(framework: string): number {
  switch (framework) {
    case 'sglang':
    case 'vllm':
      return 600;
    case 'ktransformers':
    case 'strata':
      return 1200;
    default:
      return 180;
  }
}

export function computeStartLimitIntervalSec(
  policy: Pick<RestartPolicy, 'StartLimitBurst' | 'HealthTimeoutSec' | 'TimeoutStopSec' | 'RestartSec'>,
): number {
  return policy.StartLimitBurst * (policy.HealthTimeoutSec + policy.TimeoutStopSec + policy.RestartSec + 60);
}

export function defaultRestartPolicy(framework: string): RestartPolicy {
  const HealthTimeoutSec = defaultHealthTimeoutSec(framework);
  const TimeoutStopSec = 60;
  const RestartSec = 15;
  const StartLimitBurst = 3;
  return {
    RestartSec,
    StartLimitBurst,
    TimeoutStopSec,
    HealthTimeoutSec,
    StartLimitIntervalSec: computeStartLimitIntervalSec({
      StartLimitBurst,
      HealthTimeoutSec,
      TimeoutStopSec,
      RestartSec,
    }),
    UMask: '0077',
  };
}

const LAUNCH_VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)([-_.]?(?:alpha|a|beta|b|rc|c|pre|preview)[-_.]?\d*)?(-\d+|[-_.]?(?:post|rev|r)[-_.]?\d*)?([-_.]?dev[-_.]?\d*)?(?:\+[a-z0-9]+(?:[-_.][a-z0-9]+)*)?$/i;

export function isVersionLessThan(raw: string | undefined, target: [number, number, number]): boolean {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return true;
  const match = LAUNCH_VERSION_RE.exec(trimmed);
  if (!match) return true;
  const tuple: [number, number, number] = [Number(match[1]), Number(match[2]), Number(match[3])];
  for (let i = 0; i < 3; i++) {
    if (tuple[i] < target[i]) return true;
    if (tuple[i] > target[i]) return false;
  }
  const prerelease = match[4] ?? '';
  const post = match[5] ?? '';
  const dev = match[6] ?? '';
  // Under PEP 440, pre-releases and pre-final dev builds precede the final release; post-releases follow it.
  return Boolean(prerelease) || (!post && Boolean(dev));
}

export function needsKeyLogWarning(framework: string, version?: Pick<FrameworkVersion, 'version' | 'components'>): boolean {
  if (framework === 'ktransformers') return true;
  if (framework === 'sglang') {
    const raw = version?.version?.trim() || version?.components?.sglang;
    return isVersionLessThan(raw, [1, 0, 0]);
  }
  if (framework === 'vllm') {
    const raw = version?.version?.trim() || version?.components?.vllm;
    return isVersionLessThan(raw, [0, 29, 0]);
  }
  return false;
}

export function unsupportedArgReason(flag: string, canonical?: string): string | undefined {
  for (const name of [canonical, flag]) {
    switch (name) {
      case '--api-prefix':
      case '--root-path':
        return t('unsupportedApiPrefix');
      case '--ssl-key-file':
      case '--ssl-cert-file':
      case '--ssl-keyfile':
      case '--ssl-certfile':
        return t('unsupportedInferenceHttps');
    }
  }
  return undefined;
}

export function isDualArg(def?: ParamDef, entry?: ArgEntry): boolean {
  // 能填多个值的参数个数不限，不能当成一对层号，不然第三个值会丢。
  return !def?.variadic && (def?.arity === 2 || (entry?.values !== undefined && entry.values.length >= 2));
}

export function entryDualValues(entry: ArgEntry): [string, string] {
  if (entry.values && entry.values.length >= 2) {
    return [entry.values[0] ?? '', entry.values[1] ?? ''];
  }
  return ['', ''];
}

export function validateDualArg(flag: string, pair: [string, string], def?: ParamDef): string {
  const startRaw = pair[0].trim();
  const endRaw = pair[1].trim();
  if (!/^-?\d+$/.test(startRaw) || !/^-?\d+$/.test(endRaw)) {
    return t('argPairRequiredError', { flag });
  }
  const mustOrder = def?.ordered !== false;
  if (mustOrder && Number(startRaw) > Number(endRaw)) {
    return t('argPairOrderError', { flag });
  }
  return '';
}

/** 能填多个值的参数现在有哪些值。以前只存一个值的照样认。 */
export const valuesOf = (entry: ArgEntry): string[] => entry.values ?? [entry.value ?? ''];
/** 这个值哪里不对，没问题时返回空字符串。范围和单位交给服务端核对。 */
export function valueProblem(def: ParamDef | undefined, value: string): string {
  if (!value.trim()) return t('argValueEmpty');
  return def?.value_type === 'int' && !def.number_format && !/^-?\d+$/.test(value.trim()) ? t('argValueInteger') : '';
}

/** KV 缓存占用把留着复用的提示缓存也算进去的框架。 */
export const keepsPromptCache = (framework: string | undefined) => framework === 'llama.cpp' || framework === 'strata';

export function kvScopeDetailKey(framework: string | undefined): MessageKey {
  return !framework || keepsPromptCache(framework) ? 'kvScopeLlamaDetail' : 'kvScopeActiveOnlyDetail';
}

export function kvScopeTagKey(framework: string | undefined): MessageKey | null {
  if (keepsPromptCache(framework)) return 'kvScopeTagLlama';
  if (framework === 'sglang' || framework === 'ktransformers' || framework === 'vllm') {
    return 'kvScopeTagActiveOnly';
  }
  return null;
}

const KiB = 1024;
const MiB = 1024 ** 2;
const GiB = 1024 ** 3;
const TiB = 1024 ** 4;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes)) return '0 B';
  const sign = bytes < 0 ? '-' : '';
  const abs = Math.abs(bytes);
  if (abs === 0) return '0 B';
  if (abs < KiB) return `${sign}${Math.round(abs)} B`;
  if (abs < MiB) return `${sign}${(abs / KiB).toFixed(1)} KiB`;
  if (abs < GiB) return `${sign}${+(abs / MiB).toFixed(1)} MiB`;
  if (abs < TiB) return `${sign}${(abs / GiB).toFixed(2)} GiB`;
  return `${sign}${(abs / TiB).toFixed(2)} TiB`;
}

export function formatSignedBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes === 0) return '0 B';
  return bytes > 0 ? `+${formatBytes(bytes)}` : formatBytes(bytes);
}

function findCapabilityDef(framework: FrameworkVersion | undefined, flag: string): ParamDef | undefined {
  const caps = framework?.capabilities;
  if (!caps) return undefined;
  if (caps[flag]) return caps[flag];
  for (const def of Object.values(caps)) {
    if (
      def.canonical === flag ||
      def.aliases?.includes(flag) ||
      def.negated?.includes(flag)
    ) {
      return def;
    }
  }
  return undefined;
}

export function isProtectedParamFlag(framework: FrameworkVersion | undefined, flag: string): boolean {
  return Boolean(findCapabilityDef(framework, flag)?.protected);
}

export function applySuggestedChangesToArgs(
  currentArgs: ArgEntry[],
  changes: SuggestedParamDiff[],
  framework?: FrameworkVersion,
): ArgEntry[] {
  const canonicalOf = (flag: string) => findCapabilityDef(framework, flag)?.canonical || flag;
  let next = currentArgs.map(entry => ({
    ...entry,
    ...(entry.values ? { values: [...entry.values] } : {}),
  }));

  for (const diff of changes) {
    const flag = diff.flag.trim();
    if (!flag) continue;
    const def = findCapabilityDef(framework, flag);
    if (def?.protected) continue;
    const key = canonicalOf(flag);

    if (diff.action === 'remove') {
      next = next.filter(entry => entry.flag !== flag && canonicalOf(entry.flag) !== key);
      continue;
    }

    const value = def?.value_type === 'bool' ? '' : (diff.new_value ?? '');
    if (def?.repeatable) {
      const idx = diff.old_value !== undefined
        ? next.findIndex(entry => (entry.flag === flag || canonicalOf(entry.flag) === key) && (entry.value ?? '') === diff.old_value)
        : next.findIndex(entry => (entry.flag === flag || canonicalOf(entry.flag) === key) && (entry.value ?? '') === value);
      if (idx >= 0) {
        next[idx] = { flag, value };
      } else {
        next.push({ flag, value });
      }
      continue;
    }

    const idx = next.findIndex(entry => entry.flag === flag || canonicalOf(entry.flag) === key);
    if (idx >= 0) {
      next[idx] = { flag, value };
    } else {
      next.push({ flag, value });
    }
  }

  return next;
}

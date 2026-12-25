import { useLayoutEffect, useMemo, useState } from 'preact/hooks';
import type { ArgEntry, FrameworkVersion, Instance, InstanceConfig, RestartPolicy } from '../../api/types';
import { isNegatedFlag } from '../../components/useParamFilter';
import { t, type MessageKey } from '../../i18n';
import { canonicalOf, sizeFlags, strataContextIn } from './ConfigFields';

export interface ConfigChange { label: string; from: string; to: string }

export function cloneConfig(cfg: InstanceConfig): InstanceConfig {
  return {
    ...cfg,
    CompanionPaths: cfg.CompanionPaths ? [...cfg.CompanionPaths] : null,
    Args: (cfg.Args ?? []).map(entry => ({ ...entry, ...(entry.values ? { values: [...entry.values] } : {}) })),
    Env: cfg.Env ? cfg.Env.map(pair => ({ ...pair })) : null,
    RestartPolicy: { ...cfg.RestartPolicy },
  };
}

/** 编辑时保留空行和半截输入，比较和提交前再收拾干净。 */
export function cleanConfig(cfg: InstanceConfig): InstanceConfig {
  const companions = (cfg.CompanionPaths ?? []).map(path => path.trim()).filter(Boolean);
  return { ...cfg, CompanionPaths: companions.length ? companions : null, Env: cfg.Env ? cfg.Env.filter(pair => pair.Key.trim() || pair.Value) : cfg.Env };
}

const FIELDS: [MessageKey, (c: InstanceConfig) => string][] = [
  ['modelWeights', c => c.ModelPath], ['companionPaths', c => (c.CompanionPaths ?? []).join('\n')], ['address', c => `${c.ListenHost}:${c.ListenPort}`],
  ['keyFilePath', c => c.APIKeyFile ?? ''], ['workingDir', c => c.WorkingDir ?? ''], ['launchDescriptionLabel', c => c.Description ?? ''],
];
const POLICY: [MessageKey, keyof RestartPolicy][] = [
  ['healthTimeoutSec', 'HealthTimeoutSec'], ['timeoutStopSec', 'TimeoutStopSec'], ['restartSec', 'RestartSec'],
  ['startLimitBurst', 'StartLimitBurst'], ['startLimitInterval', 'StartLimitIntervalSec'], ['umask', 'UMask'],
];
const ON = '\u0001', OFF = '\u0002', SPLIT = '\u0003';

/** 两份配置差在哪里，按人能看懂的名字列出来。schedule 为 true 时也比较开机自启和顺序。 */
export function diffConfig(before: InstanceConfig, after: InstanceConfig, framework?: FrameworkVersion, { schedule = false, versionName = (id: string) => id } = {}): ConfigChange[] {
  const a = cleanConfig(before), b = cleanConfig(after), out: ConfigChange[] = [];
  const add = (label: string, from: string, to: string) => {
    const show = (value: string) => value.replaceAll(SPLIT, '、').replaceAll(ON, t('enabled')).replaceAll(OFF, t('negatedFlagValue')) || t('none');
    if (from !== to) out.push({ label, from: show(from), to: show(to) });
  };
  if (a.FrameworkVersionID !== b.FrameworkVersionID) add(t('framework'), versionName(a.FrameworkVersionID), versionName(b.FrameworkVersionID));
  const { context, parallel } = sizeFlags(framework?.framework, strataContextIn([...a.Args ?? [], ...b.Args ?? []]));
  const group = (args: ArgEntry[] | null) => {
    const map = new Map<string, string[]>();
    for (const entry of args ?? []) {
      const key = canonicalOf(framework, entry.flag);
      // 开启和关闭两种写法归在同一个名字下，要分开记，不然互换时看不出改过。
      const off = Object.values(framework?.capabilities ?? {}).some(def => isNegatedFlag(entry.flag, def));
      // 几个值之间留着分界，一个带空格的值和两个值不是一回事。
      map.set(key, [...(map.get(key) ?? []), (entry.values?.length ? entry.values.join(SPLIT) : entry.value) || (off ? OFF : ON)]);
    }
    return map;
  };
  const left = group(a.Args), right = group(b.Args);
  const keys = [...new Set([context, parallel, ...left.keys(), ...right.keys()])];
  for (const key of keys) add(key === context ? t('recTierContext') : key === parallel ? t('recTierConcurrency') : key, (left.get(key) ?? []).join('\n'), (right.get(key) ?? []).join('\n'));
  for (const [label, read] of FIELDS) add(t(label), read(a), read(b));
  const env = (cfg: InstanceConfig) => new Map((cfg.Env ?? []).map(pair => [pair.Key, pair.Value]));
  const envA = env(a), envB = env(b);
  for (const key of new Set([...envA.keys(), ...envB.keys()])) add(key || t('envKey'), envA.get(key) ?? '', envB.get(key) ?? '');
  for (const [label, field] of POLICY) add(t(label), String(a.RestartPolicy[field] ?? ''), String(b.RestartPolicy[field] ?? ''));
  if (schedule) {
    add(t('autostart'), t(a.Autostart ? 'enabled' : 'disabled'), t(b.Autostart ? 'enabled' : 'disabled'));
    if (a.Autostart && b.Autostart) add(t('startOrder'), String(a.StartOrder), String(b.StartOrder));
  }
  return out;
}

const brief = (value: string) => {
  const line = value.replaceAll('\n', '、');
  return line.length > 28 ? `…${line.slice(-26)}` : line;
};
export const changeText = ({ label, from, to }: ConfigChange) => `${label} ${brief(from)} → ${brief(to)}`;

interface Base { id: string; revisionId: string; config: InstanceConfig }

/**
 * 参数草稿。分别记住服务端最新配置、开始编辑时的那一版和正在编辑的草稿：
 * 别处改了配置时草稿不会被冲掉，提交仍以开始编辑的那一版为准，由服务端判断有没有冲突。
 */
export function useConfigDraft(instance: Instance | undefined, framework: FrameworkVersion | undefined) {
  const [base, setBase] = useState<Base | null>(null);
  const [draft, setDraft] = useState<InstanceConfig | null>(null);
  const changes = useMemo(() => (base && draft ? diffConfig(base.config, draft, framework) : []), [base, draft, framework]);
  const dirty = changes.length > 0;
  function adopt(next: Instance) {
    setBase({ id: next.ID, revisionId: next.CurrentRevisionID, config: next.Config });
    setDraft(cloneConfig(next.Config));
  }
  useLayoutEffect(() => {
    if (instance && (!base || base.id !== instance.ID || !dirty && base.config !== instance.Config)) adopt(instance);
  }, [instance]);
  return {
    draft, base, changes, dirty, adopt,
    /** 编辑期间，这个生产实例的配置在别处更新过。 */
    stale: Boolean(dirty && instance && base && base.revisionId !== instance.CurrentRevisionID),
    edit: (patch: (now: InstanceConfig) => InstanceConfig) => setDraft(now => (now ? patch(now) : now)),
    discard: () => { if (base) setDraft(cloneConfig(base.config)); },
  };
}

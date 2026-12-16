import { useEffect, useRef, useState } from 'preact/hooks';
import type { ArgEntry, FrameworkVersion, InstanceConfig, ParamDef } from '../../api/types';
import { HelpTip } from '../../components/HelpTip';
import { describeParam, isNegatedFlag, useParamFilter } from '../../components/useParamFilter';
import { t, type MessageKey } from '../../i18n';

interface Props {
  config: InstanceConfig;
  framework: FrameworkVersion | undefined;
  busy: boolean;
  onSave: (config: InstanceConfig, summary: string) => Promise<boolean>;
}

type PresetId = 'speed' | 'concurrent' | 'long_context';

interface PresetParam {
  flag: string;
  value: string;
}

interface PresetSpec {
  id: PresetId;
  titleKey: MessageKey;
  descKey: MessageKey;
  params: PresetParam[];
}

const PRESETS: PresetSpec[] = [
  {
    id: 'speed',
    titleKey: 'presetSpeedTitle',
    descKey: 'presetSpeedDesc',
    params: [
      { flag: '--ctx-size', value: '16384' },
      { flag: '--parallel', value: '1' },
      { flag: '--n-gpu-layers', value: '99' },
      { flag: '--flash-attn', value: 'on' },
    ],
  },
  {
    id: 'concurrent',
    titleKey: 'presetConcurrentTitle',
    descKey: 'presetConcurrentDesc',
    params: [
      { flag: '--ctx-size', value: '16384' },
      { flag: '--parallel', value: '4' },
      { flag: '--n-gpu-layers', value: '99' },
      { flag: '--flash-attn', value: 'on' },
    ],
  },
  {
    id: 'long_context',
    titleKey: 'presetLongContextTitle',
    descKey: 'presetLongContextDesc',
    params: [
      { flag: '--ctx-size', value: '65536' },
      { flag: '--parallel', value: '1' },
      { flag: '--flash-attn', value: 'on' },
      { flag: '--cache-type-k', value: 'q8_0' },
      { flag: '--cache-type-v', value: 'q8_0' },
    ],
  },
];

function cloneConfig(cfg: InstanceConfig): InstanceConfig {
  return {
    ...cfg,
    CompanionPaths: cfg.CompanionPaths ? [...cfg.CompanionPaths] : null,
    Args: cfg.Args ? cfg.Args.map(a => ({ ...a, ...(a.values ? { values: [...a.values] } : {}) })) : [],
    Env: cfg.Env ? cfg.Env.map(e => ({ ...e })) : null,
    RestartPolicy: { ...cfg.RestartPolicy },
  };
}

function isDualArg(def?: ParamDef, entry?: ArgEntry): boolean {
  return def?.arity === 2 || (entry?.values !== undefined && entry.values.length >= 2);
}

function entryDualValues(entry: ArgEntry): [string, string] {
  if (entry.values && entry.values.length >= 2) {
    return [entry.values[0] ?? '', entry.values[1] ?? ''];
  }
  return ['', ''];
}

function isIntegerText(raw: string): boolean {
  return /^-?\d+$/.test(raw.trim());
}

export function ArgsEditor({ config, framework, busy, onSave }: Props) {
  const [draft, setDraft] = useState<InstanceConfig>(() => cloneConfig(config));
  const [companionsText, setCompanionsText] = useState(() => (config.CompanionPaths ?? []).join('\n'));
  const [newFlag, setNewFlag] = useState('');
  const [newValue, setNewValue] = useState('');
  const [newValues, setNewValues] = useState<[string, string]>(['', '']);
  const [argError, setArgError] = useState('');
  const [summary, setSummary] = useState('');
  const [activePreset, setActivePreset] = useState<PresetId | null>(null);
  const [presetNotice, setPresetNotice] = useState('');
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const prevConfig = useRef(config);

  useEffect(() => {
    if (prevConfig.current === config) return;
    prevConfig.current = config;
    setDraft(cloneConfig(config));
    setCompanionsText((config.CompanionPaths ?? []).join('\n'));
    setArgError('');
    setActivePreset(null);
    setPresetNotice('');
  }, [config]);

  const { entries, definitions, unknownMap, searchBox, toggles, legacy, searching } = useParamFilter(framework, true);
  const findDef = (flag: string) => definitions.get(flag);
  const isUnknown = (flag: string) => !definitions.has(flag);
  const freeInput = !definitions.size && !unknownMap.size;
  const chosenFlag = freeInput || entries.some(entry => entry.flag === newFlag) ? newFlag : '';

  function isRepeatable(flag: string): boolean {
    return Boolean(findDef(flag)?.repeatable);
  }

  function canonicalKey(flag: string): string {
    return findDef(flag)?.canonical || flag;
  }

  function unsupportedReason(flag: string) {
    switch (canonicalKey(flag)) {
      case '--api-prefix': return t('unsupportedApiPrefix');
      case '--ssl-key-file':
      case '--ssl-cert-file': return t('unsupportedInferenceHttps');
    }
  }

  function describeArg(flag: string): string {
    return describeParam(flag, findDef(flag)) || unknownMap.get(flag)?.description || t('unknownParamDesc');
  }

  function validateDual(flag: string, pair: [string, string], def?: ParamDef): string {
    const startRaw = pair[0].trim();
    const endRaw = pair[1].trim();
    if (!isIntegerText(startRaw) || !isIntegerText(endRaw)) {
      return t('argPairRequiredError', { flag });
    }
    const mustOrder = def?.ordered !== false;
    if (mustOrder && Number(startRaw) > Number(endRaw)) {
      return t('argPairOrderError', { flag });
    }
    return '';
  }

  function resolvePresetParam(param: PresetParam): ArgEntry | null {
    const spec = findDef(param.flag);
    if (!spec) return null;
    const supported = [spec.canonical, ...(spec.aliases ?? [])].filter(name => framework?.capabilities?.[name]);
    const flag = args.find(entry => supported.includes(entry.flag))?.flag ?? supported[0];
    const def = framework?.capabilities?.[flag];
    if (!def || def.protected) return null;
    if (def.value_type === 'bool') {
      return { flag, value: '' };
    }
    if (def.value_type === 'enum' && def.enum_values?.length) {
      if (!def.enum_values.includes(param.value)) return null;
      return { flag, value: param.value };
    }
    return { flag, value: param.value };
  }

  function applyPreset(preset: PresetSpec) {
    const resolved = preset.params
      .map(resolvePresetParam)
      .filter((item): item is ArgEntry => item !== null);
    setActivePreset(preset.id);
    setPresetNotice(
      resolved.length > 0
        ? t('presetAppliedNotice', { name: t(preset.titleKey), count: resolved.length })
        : t('presetNoApplicableNotice', { name: t(preset.titleKey) }),
    );
    if (!resolved.length) return;
    setDraft(prev => {
      const nextArgs = [...(prev.Args ?? [])];
      for (const entry of resolved) {
        const key = canonicalKey(entry.flag);
        const idx = nextArgs.findIndex(existing => canonicalKey(existing.flag) === key);
        if (idx >= 0) {
          nextArgs[idx] = { ...nextArgs[idx], flag: entry.flag, value: entry.value };
        } else {
          nextArgs.push(entry);
        }
      }
      return { ...prev, Args: nextArgs };
    });
    setArgError('');
  }

  const selectedDef = findDef(chosenFlag);
  const selectedIsDual = selectedDef?.arity === 2;
  const disabledReason = unsupportedReason(chosenFlag.trim());
  const args = draft.Args ?? [];
  const unknownCount = args.filter(entry => isUnknown(entry.flag)).length;
  const envList = draft.Env ?? [];

  function updateArg(index: number, value: string) {
    setActivePreset(null);
    setPresetNotice('');
    setDraft(prev => ({
      ...prev,
      Args: (prev.Args ?? []).map((entry, i) => (i === index ? { ...entry, value } : entry)),
    }));
  }

  function updateDualArg(index: number, slot: 0 | 1, rawValue: string) {
    setActivePreset(null);
    setPresetNotice('');
    setArgError('');
    setDraft(prev => ({
      ...prev,
      Args: (prev.Args ?? []).map((entry, i) => {
        if (i !== index) return entry;
        const pair = entryDualValues(entry);
        pair[slot] = rawValue;
        return { flag: entry.flag, value: '', values: [pair[0], pair[1]] };
      }),
    }));
  }

  function removeArg(index: number) {
    setActivePreset(null);
    setPresetNotice('');
    setDraft(prev => ({
      ...prev,
      Args: (prev.Args ?? []).filter((_, i) => i !== index),
    }));
    setArgError('');
  }

  function moveArg(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= args.length) return;
    setDraft(prev => {
      const next = [...(prev.Args ?? [])];
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item);
      return { ...prev, Args: next };
    });
  }

  function addArg() {
    if (disabledReason) return;
    const flag = chosenFlag.trim();
    if (!flag) {
      setArgError(t('argFlagRequired'));
      return;
    }
    const key = canonicalKey(flag);
    if (!isRepeatable(flag) && args.some(entry => canonicalKey(entry.flag) === key)) {
      setArgError(t('argDuplicateError', { flag }));
      return;
    }
    const def = findDef(flag);
    let entry: ArgEntry;
    if (def?.arity === 2) {
      const err = validateDual(flag, newValues, def);
      if (err) {
        setArgError(err);
        return;
      }
      entry = { flag, value: '', values: [newValues[0].trim(), newValues[1].trim()] };
      setNewValues(['', '']);
    } else {
      entry = {
        flag,
        value: def?.value_type === 'bool' ? '' : newValue,
      };
      setNewValue('');
    }
    setActivePreset(null);
    setPresetNotice('');
    setDraft(prev => ({ ...prev, Args: [...(prev.Args ?? []), entry] }));
    setArgError('');
  }

  function updateEnv(index: number, field: 'Key' | 'Value', value: string) {
    setDraft(prev => ({
      ...prev,
      Env: (prev.Env ?? []).map((pair, i) => (i === index ? { ...pair, [field]: value } : pair)),
    }));
  }

  function addEnvRow() {
    setDraft(prev => ({ ...prev, Env: [...(prev.Env ?? []), { Key: '', Value: '' }] }));
  }

  function removeEnvRow(index: number) {
    setDraft(prev => ({ ...prev, Env: (prev.Env ?? []).filter((_, i) => i !== index) }));
  }

  function updateCompanions(text: string) {
    setCompanionsText(text);
    const parsed = text.split('\n').map(s => s.trim()).filter(Boolean);
    setDraft(prev => ({ ...prev, CompanionPaths: parsed.length ? parsed : null }));
  }

  async function handleSubmit(e: Event) {
    e.preventDefault();
    for (const entry of draft.Args ?? []) {
      const def = findDef(entry.flag);
      if (isDualArg(def, entry)) {
        const err = validateDual(entry.flag, entryDualValues(entry), def);
        if (err) {
          setAdvancedOpen(true);
          setArgError(err);
          return;
        }
      }
    }
    const ok = await onSave(draft, summary.trim());
    if (ok) {
      setSummary('');
      setActivePreset(null);
      setPresetNotice('');
    }
  }

  return <form class="card stack" onSubmit={e => void handleSubmit(e)} aria-label={t('configSectionTitle')}>
    <h2 class="section-title">{t('configSectionTitle')}</h2>

    <div class="stack-sm">
      <div class="row">
        <h3 style={{ margin: 0 }}>{t('presetsTitle')}</h3>
        <HelpTip label={t('presetsHelpLabel')} mode="dialog" title={t('presetsTitle')}>
          {t('presetsHint')}
        </HelpTip>
      </div>
      <div class="grid c3" role="group" aria-label={t('presetsTitle')}>
        {PRESETS.map(preset => {
          const isSelected = activePreset === preset.id;
          return <button
            key={preset.id}
            type="button"
            class="preset-card"
            aria-pressed={isSelected}
            disabled={busy}
            onClick={() => applyPreset(preset)}
          >
            <div class="preset-head">
              <strong>{t(preset.titleKey)}</strong>
              {isSelected && <span class="badge good">{t('presetAppliedBadge')}</span>}
            </div>
            <span class="muted preset-desc">{t(preset.descKey)}</span>
            <div class="preset-tags">
              {preset.params.map(param => {
                const resolved = resolvePresetParam(param);
                const text = resolved
                  ? (resolved.value ? `${resolved.flag} ${resolved.value}` : resolved.flag)
                  : `${param.flag} ${param.value}`;
                return <span
                  key={param.flag}
                  class={`badge mono ${resolved ? '' : 'preset-tag-skip'}`}
                  title={resolved ? undefined : t('presetParamSkipped')}
                >
                  {text}
                </span>;
              })}
            </div>
          </button>;
        })}
      </div>
      {presetNotice && <div class="banner info" role="status">{presetNotice}</div>}
    </div>

    <div class="stack-sm" aria-label={t('currentParamsTitle')}>
      <button type="button" class="row param-summary-toggle" aria-expanded={summaryOpen}
        aria-controls="current-params" onClick={() => setSummaryOpen(open => !open)}>
        <strong>{t('currentParamsTitle')}</strong>
        <span class="badge">{t('supportedParamCount', { count: args.length })}</span>
        {unknownCount > 0 && <span class="badge warning">{t('unknownFlagCount', { count: unknownCount })}</span>}
        <span class="spacer" /><span aria-hidden="true" class="chevron" />
      </button>
      {summaryOpen && <div id="current-params" class="param-summary-list">
        {!args.length && <p class="muted">{t('noConfiguredArgs')}</p>}
        {args.map((entry, idx) => {
          const def = findDef(entry.flag);
          const displayVal = def?.value_type === 'bool'
            ? t(isNegatedFlag(entry.flag, def) ? 'negatedFlagValue' : 'enabled')
            : entry.values?.length
              ? entry.values.join(' ')
              : entry.value || t('none');
          return <div key={`${entry.flag}-${idx}`} class="param-summary-item" data-summary-flag={entry.flag}>
            <div class="row">
              <strong class="mono">{entry.flag}</strong>
              {def?.protected && <span class="badge">{t('paramProtected')}</span>}
              {def?.repeatable && <span class="badge info">{t('repeatableBadge')}</span>}
              {!def && <span class="badge warning">{t('unknownFlagBadge')}</span>}
            </div>
            <code class="mono param-summary-val">{displayVal}</code>
            <span class="muted param-summary-desc">{describeArg(entry.flag)}</span>
          </div>;
        })}
      </div>}
    </div>

    <div class="advanced-toggle-row">
      <button
        type="button"
        class="btn"
        aria-expanded={advancedOpen}
        aria-controls="instance-advanced-config"
        onClick={() => setAdvancedOpen(open => !open)}
      >
        {advancedOpen ? t('hideAdvancedConfig') : t('showAdvancedConfig')}
      </button>
    </div>

    {advancedOpen && <div id="instance-advanced-config" class="stack advanced-panel">
      <div class="stack-sm">
        <div class="row">
          <h3>{t('baseFieldsTitle')}</h3>
        </div>

        <div class="grid c2">
          <div class="field">
            <label for="cfg-model-path">
              {t('modelPath')}
            </label>
            <input
              id="cfg-model-path"
              class="input mono"
              type="text"
              value={draft.ModelPath}
              disabled={busy}
              onInput={e => setDraft(prev => ({ ...prev, ModelPath: e.currentTarget.value }))}
            />
          </div>

          <div class="field">
            <label for="cfg-key-file">
              {t('keyFilePath')}
            </label>
            <input
              id="cfg-key-file"
              class="input mono"
              type="text"
              value={draft.APIKeyFile}
              disabled={busy}
              onInput={e => setDraft(prev => ({ ...prev, APIKeyFile: e.currentTarget.value }))}
            />
          </div>

          <div class="field">
            <label for="cfg-listen-host">
              {t('listenHost')}
            </label>
            <input
              id="cfg-listen-host"
              class="input mono"
              type="text"
              value={draft.ListenHost}
              disabled={busy}
              onInput={e => setDraft(prev => ({ ...prev, ListenHost: e.currentTarget.value }))}
            />
          </div>

          <div class="field">
            <label for="cfg-listen-port">
              {t('listenPort')}
            </label>
            <input
              id="cfg-listen-port"
              class="input mono"
              type="number"
              min="1"
              max="65535"
              value={draft.ListenPort}
              disabled={busy}
              onInput={e => setDraft(prev => ({ ...prev, ListenPort: Number.parseInt(e.currentTarget.value, 10) || 0 }))}
            />
          </div>

          <div class="field">
            <label for="cfg-working-dir">
              {t('workingDir')}
            </label>
            <input
              id="cfg-working-dir"
              class="input mono"
              type="text"
              value={draft.WorkingDir}
              disabled={busy}
              onInput={e => setDraft(prev => ({ ...prev, WorkingDir: e.currentTarget.value }))}
            />
          </div>

          <div class="field">
            <label for="cfg-companions">
              {t('companionPaths')}
            </label>
            <textarea
              id="cfg-companions"
              class="textarea"
              value={companionsText}
              placeholder={t('companionPathsHint')}
              disabled={busy}
              onInput={e => updateCompanions(e.currentTarget.value)}
            />
          </div>
        </div>

        <div class="grid c3">
          <div class="field">
            <label for="cfg-restart-sec">{t('restartSec')}</label>
            <input
              id="cfg-restart-sec"
              class="input"
              type="number"
              min="0"
              value={draft.RestartPolicy.RestartSec}
              disabled={busy}
              onInput={e => setDraft(prev => ({
                ...prev,
                RestartPolicy: { ...prev.RestartPolicy, RestartSec: Number.parseInt(e.currentTarget.value, 10) || 0 },
              }))}
            />
          </div>
          <div class="field">
            <label for="cfg-limit-interval">{t('startLimitInterval')}</label>
            <input
              id="cfg-limit-interval"
              class="input"
              type="number"
              min="0"
              value={draft.RestartPolicy.StartLimitIntervalSec}
              disabled={busy}
              onInput={e => setDraft(prev => ({
                ...prev,
                RestartPolicy: { ...prev.RestartPolicy, StartLimitIntervalSec: Number.parseInt(e.currentTarget.value, 10) || 0 },
              }))}
            />
          </div>
          <div class="field">
            <label for="cfg-limit-burst">{t('startLimitBurst')}</label>
            <input
              id="cfg-limit-burst"
              class="input"
              type="number"
              min="0"
              value={draft.RestartPolicy.StartLimitBurst}
              disabled={busy}
              onInput={e => setDraft(prev => ({
                ...prev,
                RestartPolicy: { ...prev.RestartPolicy, StartLimitBurst: Number.parseInt(e.currentTarget.value, 10) || 0 },
              }))}
            />
          </div>
          <div class="field">
            <label for="cfg-timeout-stop">{t('timeoutStopSec')}</label>
            <input
              id="cfg-timeout-stop"
              class="input"
              type="number"
              min="0"
              value={draft.RestartPolicy.TimeoutStopSec}
              disabled={busy}
              onInput={e => setDraft(prev => ({
                ...prev,
                RestartPolicy: { ...prev.RestartPolicy, TimeoutStopSec: Number.parseInt(e.currentTarget.value, 10) || 0 },
              }))}
            />
          </div>
          <div class="field">
            <label for="cfg-health-timeout">{t('healthTimeoutSec')}</label>
            <input
              id="cfg-health-timeout"
              class="input"
              type="number"
              min="0"
              value={draft.RestartPolicy.HealthTimeoutSec}
              disabled={busy}
              onInput={e => setDraft(prev => ({
                ...prev,
                RestartPolicy: { ...prev.RestartPolicy, HealthTimeoutSec: Number.parseInt(e.currentTarget.value, 10) || 0 },
              }))}
            />
          </div>
          <div class="field">
            <label for="cfg-umask">{t('umask')}</label>
            <input
              id="cfg-umask"
              class="input mono"
              type="text"
              value={draft.RestartPolicy.UMask}
              disabled={busy}
              onInput={e => setDraft(prev => ({
                ...prev,
                RestartPolicy: { ...prev.RestartPolicy, UMask: e.currentTarget.value },
              }))}
            />
          </div>
        </div>

        <div class="stack-sm">
          <div class="row">
            <h3>{t('envSectionTitle')}</h3>
            <div class="spacer" />
            <button type="button" class="btn sm" disabled={busy} onClick={addEnvRow}>
              {t('addEnv')}
            </button>
          </div>
          {!envList.length ? <p class="muted">{t('none')}</p> : envList.map((pair, idx) => <div key={idx} class="env-row">
            <input
              class="input mono"
              aria-label={`${t('envKey')} ${idx + 1}`}
              value={pair.Key}
              disabled={busy}
              onInput={e => updateEnv(idx, 'Key', e.currentTarget.value)}
            />
            <input
              class="input mono"
              aria-label={`${t('envValue')} ${idx + 1}`}
              value={pair.Value}
              disabled={busy}
              onInput={e => updateEnv(idx, 'Value', e.currentTarget.value)}
            />
            <button type="button" class="btn sm" disabled={busy} onClick={() => removeEnvRow(idx)}>
              {t('removeItem')}
            </button>
          </div>)}
        </div>
      </div>

      <div class="stack-sm">
        <h3>{t('argsSectionTitle')}</h3>

        {args.length === 0 ? <p class="muted">{t('none')}</p> : <div>
          {args.map((entry, idx) => {
            const def = findDef(entry.flag);
            const unknownFlag = isUnknown(entry.flag);
            const repeatable = isRepeatable(entry.flag);
            const rowUnsupported = unsupportedReason(entry.flag);
            const dual = isDualArg(def, entry);
            const val = entry.value ?? '';
            if (def?.protected) return null;

            return <div key={`${entry.flag}-${idx}`} class="arg-row" data-arg-flag={entry.flag}>
              <div class="stack-sm">
                <div class="row">
                  <code class="mono">{entry.flag}</code>
                  {repeatable && <span class="badge info">{t('repeatableBadge')}</span>}
                  {unknownFlag && <span class="badge warning">{t('unknownFlagBadge')}</span>}
                  {rowUnsupported && <span class="badge critical">{t('unsupportedBadge')}</span>}
                </div>
                {rowUnsupported ? (
                  <small class="arg-unsupported-hint" role="status">
                    {t('unsupportedRowDeleteHint', { reason: rowUnsupported })}
                  </small>
                ) : (
                  <small class="muted param-help">{describeArg(entry.flag)}</small>
                )}
              </div>

              <div>
                {rowUnsupported ? (
                  <input
                    class="input mono"
                    aria-label={`${entry.flag} ${t('argValue')}`}
                    value={entry.values?.length ? entry.values.join(' ') : val}
                    disabled
                  />
                ) : dual ? (
                  <div class="arg-pair-inputs">
                    <input
                      class="input mono"
                      type="number"
                      aria-label={`${entry.flag} ${t('argRangeStart')}`}
                      placeholder={t('argRangeStart')}
                      value={entryDualValues(entry)[0]}
                      disabled={busy}
                      onInput={e => updateDualArg(idx, 0, e.currentTarget.value)}
                    />
                    <input
                      class="input mono"
                      type="number"
                      aria-label={`${entry.flag} ${t('argRangeEnd')}`}
                      placeholder={t('argRangeEnd')}
                      value={entryDualValues(entry)[1]}
                      disabled={busy}
                      onInput={e => updateDualArg(idx, 1, e.currentTarget.value)}
                    />
                  </div>
                ) : def?.value_type === 'bool' ? (
                  <input
                    class="input mono"
                    aria-label={`${entry.flag} ${t('argValue')}`}
                    value=""
                    placeholder={t(isNegatedFlag(entry.flag, def) ? 'negatedFlagValue' : 'enabled')}
                    disabled
                  />
                ) : def?.value_type === 'enum' && def.enum_values?.length ? (
                  <select
                    class="select mono"
                    aria-label={`${entry.flag} ${t('argValue')}`}
                    value={val}
                    disabled={busy}
                    onChange={e => updateArg(idx, e.currentTarget.value)}
                  >
                    {!def.enum_values.includes(val) && <option value={val}>{val}</option>}
                    {def.enum_values.map(opt => <option key={opt} value={opt}>{opt}</option>)}
                  </select>
                ) : (
                  <input
                    class="input mono"
                    aria-label={`${entry.flag} ${t('argValue')}`}
                    value={val}
                    disabled={busy}
                    onInput={e => updateArg(idx, e.currentTarget.value)}
                  />
                )}
              </div>

              <div class="row">
                {repeatable && <>
                  <button
                    type="button"
                    class="btn sm"
                    disabled={busy || idx === 0}
                    onClick={() => moveArg(idx, -1)}
                  >
                    {t('moveUp')}
                  </button>
                  <button
                    type="button"
                    class="btn sm"
                    disabled={busy || idx === args.length - 1}
                    onClick={() => moveArg(idx, 1)}
                  >
                    {t('moveDown')}
                  </button>
                </>}
                <button
                  type="button"
                  class="btn sm"
                  disabled={busy}
                  onClick={() => removeArg(idx)}
                >
                  {t('removeItem')}
                </button>
              </div>
            </div>;
          })}
        </div>}

        {legacy && <span class="muted">{t('legacyParams')}</span>}
        {!freeInput && <div class="row">{searchBox}{toggles}</div>}
        <div class="row" style={{ alignItems: 'flex-end' }}>
          <div class="field" style={{ flex: '1 1 200px' }}>
            <label for="add-arg-flag">{t('argFlag')}</label>
            {!freeInput ? (
              <select
                id="add-arg-flag"
                class="select mono"
                value={chosenFlag}
                disabled={busy}
                onChange={e => {
                  const chosen = e.currentTarget.value;
                  setNewFlag(chosen);
                  const def = findDef(chosen);
                  setNewValue(def?.value_type === 'enum' && def.enum_values?.length ? def.enum_values[0] : '');
                  setNewValues(['', '']);
                  setArgError('');
                }}
              >
                <option value="">{t(searching && !entries.length ? 'noParamMatches' : 'argSelectPlaceholder')}</option>
                {entries.map(({ flag, def }) => {
                  const reason = unsupportedReason(flag);
                  const hint = reason ?? (!def ? t('unknownFlagBadge') : def.repeatable ? t('repeatableBadge') : '');
                  return <option key={flag} value={flag} disabled={!!reason} title={reason}>
                    {flag}{hint && ` (${hint})`}
                  </option>;
                })}
              </select>
            ) : (
              <input
                id="add-arg-flag"
                class="input mono"
                type="text"
                value={chosenFlag}
                placeholder={t('argCustomPlaceholder')}
                disabled={busy}
                onInput={e => { setNewFlag(e.currentTarget.value); setArgError(''); }}
              />
            )}
          </div>

          {selectedIsDual ? (
            <div class="arg-pair-inputs" style={{ flex: '1 1 220px' }}>
              <div class="field">
                <label for="add-arg-value-start">{t('argRangeStart')}</label>
                <input
                  id="add-arg-value-start"
                  class="input mono"
                  type="number"
                  value={newValues[0]}
                  placeholder={t('argRangeStart')}
                  disabled={busy}
                  onInput={e => {
                    setNewValues([e.currentTarget.value, newValues[1]]);
                    setArgError('');
                  }}
                />
              </div>
              <div class="field">
                <label for="add-arg-value-end">{t('argRangeEnd')}</label>
                <input
                  id="add-arg-value-end"
                  class="input mono"
                  type="number"
                  value={newValues[1]}
                  placeholder={t('argRangeEnd')}
                  disabled={busy}
                  onInput={e => {
                    setNewValues([newValues[0], e.currentTarget.value]);
                    setArgError('');
                  }}
                />
              </div>
            </div>
          ) : (
            <div class="field" style={{ flex: '1 1 200px' }}>
              <label for="add-arg-value">{t('argValue')}</label>
              {selectedDef?.value_type === 'enum' && selectedDef.enum_values?.length ? (
                <select
                  id="add-arg-value"
                  class="select mono"
                  value={newValue}
                  disabled={busy}
                  onChange={e => setNewValue(e.currentTarget.value)}
                >
                  {selectedDef.enum_values.map(val => <option key={val} value={val}>{val}</option>)}
                </select>
              ) : (
                <input
                  id="add-arg-value"
                  class="input mono"
                  type="text"
                  value={selectedDef?.value_type === 'bool' ? '' : newValue}
                  placeholder={t('argValuePlaceholder')}
                  disabled={busy || selectedDef?.value_type === 'bool'}
                  onInput={e => setNewValue(e.currentTarget.value)}
                />
              )}
            </div>
          )}

          <button type="button" class="btn" disabled={busy || !chosenFlag.trim() || !!disabledReason} onClick={addArg}>
            {t('addArg')}
          </button>
        </div>

        {chosenFlag && <span class="muted param-help">{disabledReason ?? describeArg(chosenFlag)}</span>}
        {argError && <div class="banner critical" role="alert">{argError}</div>}
      </div>
    </div>}

    <div class="row" style={{ alignItems: 'flex-end' }}>
      <div class="field" style={{ flex: '1 1 260px' }}>
        <label for="change-summary">{t('changeSummary')}</label>
        <input
          id="change-summary"
          class="input"
          type="text"
          value={summary}
          placeholder={t('changeSummaryPlaceholder')}
          disabled={busy}
          onInput={e => setSummary(e.currentTarget.value)}
        />
      </div>
      <button type="submit" class="btn primary" disabled={busy}>
        {busy ? t('saving') : t('saveConfig')}
      </button>
    </div>
  </form>;
}

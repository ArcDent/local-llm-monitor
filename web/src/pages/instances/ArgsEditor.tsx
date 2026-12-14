import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ArgEntry, FrameworkVersion, InstanceConfig, ParamDef, UnknownFlag } from '../../api/types';
import { paramDescription, t, type MessageKey } from '../../i18n';

interface Props {
  config: InstanceConfig;
  framework: FrameworkVersion | undefined;
  isRemote: boolean;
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

const CJK_RE = /[\u4e00-\u9fff]/;

function cloneConfig(cfg: InstanceConfig): InstanceConfig {
  return {
    ...cfg,
    CompanionPaths: cfg.CompanionPaths ? [...cfg.CompanionPaths] : null,
    Args: cfg.Args ? cfg.Args.map(a => ({ ...a })) : [],
    Env: cfg.Env ? cfg.Env.map(e => ({ ...e })) : null,
    RestartPolicy: { ...cfg.RestartPolicy },
  };
}

export function ArgsEditor({ config, framework, isRemote, busy, onSave }: Props) {
  const [draft, setDraft] = useState<InstanceConfig>(() => cloneConfig(config));
  const [companionsText, setCompanionsText] = useState(() => (config.CompanionPaths ?? []).join('\n'));
  const [newFlag, setNewFlag] = useState('');
  const [newValue, setNewValue] = useState('');
  const [argError, setArgError] = useState('');
  const [summary, setSummary] = useState('');
  const [activePreset, setActivePreset] = useState<PresetId | null>(null);
  const [presetNotice, setPresetNotice] = useState('');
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

  const caps = framework?.capabilities ?? {};
  const unknownMap = useMemo(() => {
    const map = new Map<string, UnknownFlag>();
    for (const item of framework?.unknown_flags ?? []) {
      map.set(item.flag, item);
    }
    return map;
  }, [framework]);

  function findDef(flag: string): ParamDef | undefined {
    if (caps[flag]) return caps[flag];
    for (const def of Object.values(caps)) {
      if (def.canonical === flag || def.aliases?.includes(flag)) return def;
    }
    return undefined;
  }

  function isUnknown(flag: string): boolean {
    return unknownMap.has(flag);
  }

  function isRepeatable(flag: string): boolean {
    return Boolean(findDef(flag)?.repeatable);
  }

  function isRemoteEditable(flag: string): boolean {
    if (isUnknown(flag)) return false;
    return Boolean(findDef(flag)?.remote_editable);
  }

  function canonicalKey(flag: string): string {
    return findDef(flag)?.canonical || flag;
  }

  function describeArg(flag: string): string {
    if (isUnknown(flag)) return t('unknownParamDesc');
    const def = findDef(flag);
    const capDesc = def?.description?.trim();
    if (capDesc && CJK_RE.test(capDesc)) return capDesc;
    return paramDescription(canonicalKey(flag)) ?? paramDescription(flag) ?? capDesc ?? t('unknownParamDesc');
  }

  function resolvePresetParam(param: PresetParam): ArgEntry | null {
    const def = findDef(param.flag);
    if (!def || def.protected) return null;
    if (isRemote && !def.remote_editable) return null;
    const flag = def.canonical || param.flag;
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

  const addableFlags = useMemo(() => {
    const entries: { flag: string; label: string }[] = [];
    const seen = new Set<string>();
    for (const [flag, def] of Object.entries(caps)) {
      if (def.protected) continue;
      if (isRemote && !def.remote_editable) continue;
      seen.add(flag);
      entries.push({ flag, label: def.repeatable ? `${flag} (${t('repeatableBadge')})` : flag });
    }
    if (!isRemote) {
      for (const item of framework?.unknown_flags ?? []) {
        if (seen.has(item.flag)) continue;
        entries.push({ flag: item.flag, label: `${item.flag} (${t('unknownFlagBadge')})` });
      }
    }
    entries.sort((a, b) => a.flag.localeCompare(b.flag));
    return entries;
  }, [caps, framework, isRemote]);

  const selectedDef = newFlag ? findDef(newFlag) : undefined;
  const args = draft.Args ?? [];
  const envList = draft.Env ?? [];

  function updateArg(index: number, value: string) {
    setActivePreset(null);
    setPresetNotice('');
    setDraft(prev => ({
      ...prev,
      Args: (prev.Args ?? []).map((entry, i) => (i === index ? { ...entry, value } : entry)),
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
    const flag = newFlag.trim();
    if (!flag) {
      setArgError(t('argFlagRequired'));
      return;
    }
    if (isRemote && !isRemoteEditable(flag)) {
      setArgError(t('argRemoteForbiddenError', { flag }));
      return;
    }
    const key = canonicalKey(flag);
    if (!isRepeatable(flag) && args.some(entry => canonicalKey(entry.flag) === key)) {
      setArgError(t('argDuplicateError', { flag }));
      return;
    }
    const def = findDef(flag);
    const entry: ArgEntry = {
      flag,
      value: def?.value_type === 'bool' ? '' : newValue,
    };
    setActivePreset(null);
    setPresetNotice('');
    setDraft(prev => ({ ...prev, Args: [...(prev.Args ?? []), entry] }));
    setNewValue('');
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
    const ok = await onSave(draft, summary.trim());
    if (ok) {
      setSummary('');
      setActivePreset(null);
      setPresetNotice('');
    }
  }

  const baseDisabled = isRemote || busy;

  return <form class="card stack" onSubmit={e => void handleSubmit(e)} aria-label={t('configSectionTitle')}>
    <div class="section-head">
      <h2>{t('configSectionTitle')}</h2>
      {isRemote && <span class="badge warning">{t('scopeRemote')}</span>}
    </div>

    {isRemote && <div class="banner info" role="note">{t('remoteEditNotice')}</div>}

    <div class="stack-sm">
      <div>
        <h3>{t('presetsTitle')}</h3>
        <p class="muted" style={{ margin: 0 }}>{t('presetsHint')}</p>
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
      <h3>{t('currentParamsTitle')}</h3>
      {args.length === 0 ? <p class="muted">{t('noConfiguredArgs')}</p> : <div class="param-summary-list">
        {args.map((entry, idx) => {
          const def = findDef(entry.flag);
          const unknownFlag = isUnknown(entry.flag);
          const repeatable = isRepeatable(entry.flag);
          const remoteAllowed = isRemoteEditable(entry.flag);
          const displayVal = def?.value_type === 'bool' ? t('enabled') : (entry.value || t('none'));

          return <div key={`${entry.flag}-${idx}`} class="param-summary-item" data-summary-flag={entry.flag}>
            <div class="row">
              <code class="mono">{entry.flag}</code>
              {repeatable && <span class="badge info">{t('repeatableBadge')}</span>}
              {unknownFlag && <span class="badge warning">{t('unknownFlagBadge')}</span>}
              {!unknownFlag && !remoteAllowed && <span class="badge">{t('localOnlyBadge')}</span>}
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
      <span class="muted">{t('advancedConfigHint')}</span>
    </div>

    {advancedOpen && <div id="instance-advanced-config" class="stack advanced-panel">
      <div class="stack-sm">
        <div class="row">
          <h3>{t('baseFieldsTitle')}</h3>
          {isRemote && <span class="badge">{t('localOnlyBadge')}</span>}
        </div>

        <div class="grid c2">
          <div class="field">
            <label for="cfg-model-path">
              {t('modelPath')}
              {isRemote && <span class="badge">{t('localOnlyBadge')}</span>}
            </label>
            <input
              id="cfg-model-path"
              class="input mono"
              type="text"
              value={draft.ModelPath}
              disabled={baseDisabled}
              onInput={e => setDraft(prev => ({ ...prev, ModelPath: e.currentTarget.value }))}
            />
          </div>

          <div class="field">
            <label for="cfg-key-file">
              {t('keyFilePath')}
              {isRemote && <span class="badge">{t('localOnlyBadge')}</span>}
            </label>
            <input
              id="cfg-key-file"
              class="input mono"
              type="text"
              value={draft.APIKeyFile}
              disabled={baseDisabled}
              onInput={e => setDraft(prev => ({ ...prev, APIKeyFile: e.currentTarget.value }))}
            />
          </div>

          <div class="field">
            <label for="cfg-listen-host">
              {t('listenHost')}
              {isRemote && <span class="badge">{t('localOnlyBadge')}</span>}
            </label>
            <input
              id="cfg-listen-host"
              class="input mono"
              type="text"
              value={draft.ListenHost}
              disabled={baseDisabled}
              onInput={e => setDraft(prev => ({ ...prev, ListenHost: e.currentTarget.value }))}
            />
          </div>

          <div class="field">
            <label for="cfg-listen-port">
              {t('listenPort')}
              {isRemote && <span class="badge">{t('localOnlyBadge')}</span>}
            </label>
            <input
              id="cfg-listen-port"
              class="input mono"
              type="number"
              min="1"
              max="65535"
              value={draft.ListenPort}
              disabled={baseDisabled}
              onInput={e => setDraft(prev => ({ ...prev, ListenPort: Number.parseInt(e.currentTarget.value, 10) || 0 }))}
            />
          </div>

          <div class="field">
            <label for="cfg-working-dir">
              {t('workingDir')}
              {isRemote && <span class="badge">{t('localOnlyBadge')}</span>}
            </label>
            <input
              id="cfg-working-dir"
              class="input mono"
              type="text"
              value={draft.WorkingDir}
              disabled={baseDisabled}
              onInput={e => setDraft(prev => ({ ...prev, WorkingDir: e.currentTarget.value }))}
            />
          </div>

          <div class="field">
            <label for="cfg-companions">
              {t('companionPaths')}
              {isRemote && <span class="badge">{t('localOnlyBadge')}</span>}
            </label>
            <textarea
              id="cfg-companions"
              class="textarea"
              value={companionsText}
              placeholder={t('companionPathsHint')}
              disabled={baseDisabled}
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
              disabled={baseDisabled}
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
              disabled={baseDisabled}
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
              disabled={baseDisabled}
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
              disabled={baseDisabled}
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
              disabled={baseDisabled}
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
              disabled={baseDisabled}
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
            {isRemote && <span class="badge">{t('localOnlyBadge')}</span>}
            <div class="spacer" />
            <button type="button" class="btn sm" disabled={baseDisabled} onClick={addEnvRow}>
              {t('addEnv')}
            </button>
          </div>
          {!envList.length ? <p class="muted">{t('none')}</p> : envList.map((pair, idx) => <div key={idx} class="env-row">
            <input
              class="input mono"
              aria-label={`${t('envKey')} ${idx + 1}`}
              value={pair.Key}
              disabled={baseDisabled}
              onInput={e => updateEnv(idx, 'Key', e.currentTarget.value)}
            />
            <input
              class="input mono"
              aria-label={`${t('envValue')} ${idx + 1}`}
              value={pair.Value}
              disabled={baseDisabled}
              onInput={e => updateEnv(idx, 'Value', e.currentTarget.value)}
            />
            <button type="button" class="btn sm" disabled={baseDisabled} onClick={() => removeEnvRow(idx)}>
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
            const remoteAllowed = isRemoteEditable(entry.flag);
            const rowDisabled = busy || (isRemote && !remoteAllowed);

            return <div key={`${entry.flag}-${idx}`} class="arg-row" data-arg-flag={entry.flag}>
              <div class="stack-sm">
                <div class="row">
                  <code class="mono">{entry.flag}</code>
                  {repeatable && <span class="badge info">{t('repeatableBadge')}</span>}
                  {unknownFlag && <span class="badge warning">{t('unknownFlagBadge')}</span>}
                  {!unknownFlag && !remoteAllowed && <span class="badge">{t('localOnlyBadge')}</span>}
                </div>
                <small class="muted">{describeArg(entry.flag)}</small>
              </div>

              <div>
                {def?.value_type === 'bool' ? (
                  <input
                    class="input mono"
                    aria-label={`${entry.flag} ${t('argValue')}`}
                    value=""
                    placeholder={t('enabled')}
                    disabled
                  />
                ) : def?.value_type === 'enum' && def.enum_values?.length ? (
                  <select
                    class="select mono"
                    aria-label={`${entry.flag} ${t('argValue')}`}
                    value={entry.value}
                    disabled={rowDisabled}
                    onChange={e => updateArg(idx, e.currentTarget.value)}
                  >
                    {!def.enum_values.includes(entry.value) && <option value={entry.value}>{entry.value}</option>}
                    {def.enum_values.map(val => <option key={val} value={val}>{val}</option>)}
                  </select>
                ) : (
                  <input
                    class="input mono"
                    aria-label={`${entry.flag} ${t('argValue')}`}
                    value={entry.value}
                    disabled={rowDisabled}
                    onInput={e => updateArg(idx, e.currentTarget.value)}
                  />
                )}
              </div>

              <div class="row">
                {repeatable && <>
                  <button
                    type="button"
                    class="btn sm"
                    disabled={rowDisabled || idx === 0}
                    onClick={() => moveArg(idx, -1)}
                  >
                    {t('moveUp')}
                  </button>
                  <button
                    type="button"
                    class="btn sm"
                    disabled={rowDisabled || idx === args.length - 1}
                    onClick={() => moveArg(idx, 1)}
                  >
                    {t('moveDown')}
                  </button>
                </>}
                <button
                  type="button"
                  class="btn sm"
                  disabled={rowDisabled}
                  onClick={() => removeArg(idx)}
                >
                  {t('removeItem')}
                </button>
              </div>
            </div>;
          })}
        </div>}

        <div class="row" style={{ alignItems: 'flex-end' }}>
          <div class="field" style={{ flex: '1 1 200px' }}>
            <label for="add-arg-flag">{t('argFlag')}</label>
            {addableFlags.length > 0 ? (
              <select
                id="add-arg-flag"
                class="select mono"
                value={newFlag}
                disabled={busy}
                onChange={e => {
                  const chosen = e.currentTarget.value;
                  setNewFlag(chosen);
                  const def = findDef(chosen);
                  setNewValue(def?.value_type === 'enum' && def.enum_values?.length ? def.enum_values[0] : '');
                  setArgError('');
                }}
              >
                <option value="">{t('argSelectPlaceholder')}</option>
                {addableFlags.map(opt => <option key={opt.flag} value={opt.flag}>{opt.label}</option>)}
              </select>
            ) : (
              <input
                id="add-arg-flag"
                class="input mono"
                type="text"
                value={newFlag}
                placeholder={t('argCustomPlaceholder')}
                disabled={busy || isRemote}
                onInput={e => { setNewFlag(e.currentTarget.value); setArgError(''); }}
              />
            )}
          </div>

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

          <button type="button" class="btn" disabled={busy || !newFlag.trim()} onClick={addArg}>
            {t('addArg')}
          </button>
        </div>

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

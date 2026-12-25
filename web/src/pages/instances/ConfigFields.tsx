import type { ComponentChildren } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState, type MutableRef } from 'preact/hooks';
import type { ArgEntry, FrameworkVersion, RestartPolicy } from '../../api/types';
import { describeParam, isNegatedFlag, useParamFilter, wrongEngine } from '../../components/useParamFilter';
import { ModalFrame } from '../../components/ModalFrame';
import { ValueList } from '../../components/ValueList';
import { t, type MessageKey } from '../../i18n';
import { entryDualValues, isDualArg, unsupportedArgReason, validateDualArg, valueProblem, valuesOf } from './frameworkMeta';

/** 「上下文」和「并发」在各框架里对应的启动参数。Strata 各引擎的上下文参数不同，由模型配置决定。 */
export function sizeFlags(framework?: string, strataContext?: string): { context: string; parallel: string } {
  if (framework === 'vllm') return { context: '--max-model-len', parallel: '--max-num-seqs' };
  if (framework === 'sglang' || framework === 'ktransformers') return { context: '--context-length', parallel: '--max-running-requests' };
  return { context: framework === 'strata' ? strataContext || '--max-context' : '--ctx-size', parallel: '--parallel' };
}

/** 参数里已经填了哪个 Strata 上下文参数，拿不到模型配置时用它。 */
export const strataContextIn = (args: ArgEntry[]) => ['--max-context', '--ctx', '--context'].find(flag => args.some(entry => entry.flag === flag));

export const argText = (entry: ArgEntry) => (entry.values?.length ? entry.values.join(' ') : entry.value ?? '');

/** 参数的规范名，别名和本名算同一个参数。 */
export function canonicalOf(framework: FrameworkVersion | undefined, flag: string): string {
  const caps = framework?.capabilities;
  if (caps?.[flag]) return caps[flag].canonical || flag;
  const def = Object.values(caps ?? {}).find(d => d.canonical === flag || d.aliases?.includes(flag) || d.negated?.includes(flag));
  return def?.canonical || flag;
}

/** 提交前检查成对的层号和一个参数的几个值，返回第一条错误。 */
export function checkArgs(args: ArgEntry[], framework?: FrameworkVersion): string {
  for (const entry of args) {
    const def = framework?.capabilities?.[entry.flag];
    if (def?.variadic) {
      const wrong = valuesOf(entry).map(value => valueProblem(def, value)).find(Boolean);
      if (wrong) return `${entry.flag} ${wrong}`;
      continue;
    }
    if (!isDualArg(def, entry)) continue;
    const error = validateDualArg(entry.flag, entryDualValues(entry), def);
    if (error) return error;
  }
  return '';
}

/** 选好了参数但还没点添加。 */
interface PendingArg { flag: string; add: () => void; clear: () => void }

/** 提交前先看有没有选好却没加入的参数，有就问清楚，不能悄悄丢掉。 */
export function usePendingArg() {
  const pending = useRef<PendingArg | null>(null);
  const [asking, setAsking] = useState<{ flag: string; run: () => void } | null>(null);
  const close = () => setAsking(null);
  const dialog = <ModalFrame open={asking !== null} label={t('pendingArgTitle')}>{asking && <>
    <h2>{t('pendingArgTitle')}</h2>
    <p>{t('pendingArgBody', { flag: asking.flag })}</p>
    <div class="modal-actions"><button type="button" class="btn" onClick={close}>{t('pendingArgBack')}</button>
      <button type="button" class="btn" onClick={() => { pending.current?.clear(); close(); asking.run(); }}>{t('pendingArgSkip')}</button>
      <button type="button" class="btn primary" onClick={() => { pending.current?.add(); close(); }}>{t('pendingArgAdd')}</button></div></>}
  </ModalFrame>;
  return { pending, dialog, guard: (run: () => void) => (pending.current ? setAsking({ flag: pending.current.flag, run }) : run()) };
}

interface ArgTableProps {
  /** 页面里控件 id 的前缀。 */
  prefix?: string;
  args: ArgEntry[];
  framework: FrameworkVersion | undefined;
  /** 所选模型用的 Strata 引擎，只对别的引擎有效的参数不列出来。 */
  engine?: string;
  disabled: boolean;
  /** 已经在别处单独编辑的参数，这里不重复列。 */
  hidden?: (entry: ArgEntry) => boolean;
  error: string;
  pending?: MutableRef<PendingArg | null>;
  onError: (message: string) => void;
  /** moved 为 true 时只换了顺序。 */
  onChange: (next: ArgEntry[], moved?: boolean) => void;
}

/** 启动参数清单：改值、换顺序、移除和添加。 */
export function ArgTable({ prefix = '', args, framework, engine, disabled, hidden, error, pending, onError, onChange }: ArgTableProps) {
  const [newFlag, setNewFlag] = useState('');
  const [newValue, setNewValue] = useState('');
  const [newValues, setNewValues] = useState<[string, string]>(['', '']);
  const [touched, setTouched] = useState(false);
  /** 哪几个值已经填过一遍，离开输入框后才报错。 */
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const { entries, definitions, unknownMap, searchBox, toggles, legacy, searching } = useParamFilter(framework, true, false, engine);
  function reset() {
    setNewFlag('');
    setNewValue('');
    setNewValues(['', '']);
    setTouched(false);
  }
  useEffect(reset, [framework?.id]);

  const freeInput = !definitions.size && !unknownMap.size;
  const chosen = (freeInput || entries.some(entry => entry.flag === newFlag) ? newFlag : '').trim();
  const def = definitions.get(chosen);
  const keyOf = (flag: string) => definitions.get(flag)?.canonical || flag;
  const refused = (flag: string) => unsupportedArgReason(flag, keyOf(flag)) ?? wrongEngine(definitions.get(flag), engine);
  const describe = (flag: string) => describeParam(flag, definitions.get(flag)) || unknownMap.get(flag)?.description || t('unknownParamDesc');
  const reason = refused(chosen);
  const rows = args.map((entry, index) => ({ entry, index })).filter(({ entry }) => !definitions.get(entry.flag)?.protected && !hidden?.(entry));

  const replace = (index: number, entry: ArgEntry) => { onError(''); onChange(args.map((old, i) => (i === index ? entry : old))); };
  function move(from: number, to: number | undefined) {
    if (to === undefined) return;
    const next = [...args];
    [next[from], next[to]] = [next[to], next[from]];
    onChange(next, true);
  }
  function add() {
    if (disabled || reason) return;
    if (!chosen) { onError(t('argFlagRequired')); return; }
    if (!def?.repeatable && args.some(entry => keyOf(entry.flag) === keyOf(chosen))) { onError(t('argDuplicateError', { flag: chosen })); return; }
    let entry: ArgEntry = { flag: chosen, value: def?.value_type === 'bool' ? '' : newValue };
    if (def?.arity === 2) {
      const wrong = validateDualArg(chosen, newValues, def);
      if (wrong) { onError(wrong); return; }
      entry = { flag: chosen, value: '', values: [newValues[0].trim(), newValues[1].trim()] };
    } else if (def?.variadic) {
      const wrong = valueProblem(def, newValue);
      if (wrong) { onError(`${chosen} ${wrong}`); return; }
      entry = { flag: chosen, value: '', values: [newValue.trim()] };
    }
    setNewValue('');
    setNewValues(['', '']);
    setTouched(false);
    onError('');
    onChange([...args, entry]);
  }
  useLayoutEffect(() => {
    if (!pending) return;
    pending.current = touched && chosen ? { flag: chosen, add, clear: () => { reset(); onError(''); } } : null;
    return () => { pending.current = null; };
  });

  // 加第一项或删最后一项时上面那块会换元素，固定 key 才不会连带重建下面正在用的输入框。
  return <div class="stack-sm">
    {!rows.length ? <p key="empty" class="soft">{t('noConfiguredArgs')}</p> : <div key="rows">{rows.map(({ entry, index }, at) => {
      const { flag } = entry, spec = definitions.get(flag), blocked = refused(flag), pair = entryDualValues(entry), label = `${flag} ${t('argValue')}`;
      const many = !blocked && spec?.variadic, values = many ? valuesOf(entry) : [];
      return <div key={`${flag}-${index}`} class={`arg-row${many ? ' is-multi' : ''}`} data-arg-flag={flag}>
        <div class="arg-name"><code class="mono">{flag}</code>
          {!spec && <span class="badge warn">{t('unknownFlagBadge')}</span>}{blocked && <span class="badge bad">{t('unsupportedBadge')}</span>}
          {blocked ? <small class="bad-fg" role="status">{t('unsupportedRowDeleteHint', { reason: blocked })}</small> : <small class="soft">{describe(flag)}</small>}</div>
        {blocked ? <input class="input mono" aria-label={label} value={argText(entry)} disabled />
          : many ? <ValueList values={values} errors={values.map((value, at) => (left.has(`${flag}|${at}`) || error ? valueProblem(spec, value) : ''))} label={label} removeLabel={t('argValueRemove')} addLabel={t('argValuesAdd')} min={1} disabled={disabled}
            onChange={next => { setLeft(now => new Set([...now].filter(key => !key.startsWith(`${flag}|`)))); replace(index, { flag, value: '', values: next }); }} onBlur={at => setLeft(now => new Set(now).add(`${flag}|${at}`))} />
          : isDualArg(spec, entry) ? <div class="arg-pair">{([0, 1] as const).map(slot => <input key={slot} class="input mono" type="number" disabled={disabled}
            aria-label={`${flag} ${t(slot ? 'argRangeEnd' : 'argRangeStart')}`} placeholder={t(slot ? 'argRangeEnd' : 'argRangeStart')} value={pair[slot]}
            onInput={e => { const next: [string, string] = [...pair]; next[slot] = e.currentTarget.value; replace(index, { flag, value: '', values: next }); }} />)}</div>
          : spec?.value_type === 'bool' ? <input class="input mono" aria-label={label} value="" placeholder={t(isNegatedFlag(flag, spec) ? 'negatedFlagValue' : 'enabled')} disabled />
          : spec?.value_type === 'enum' && spec.enum_values?.length ? <select class="select mono" aria-label={label} value={entry.value ?? ''} disabled={disabled}
            onChange={e => replace(index, { ...entry, value: e.currentTarget.value })}>
            {!spec.enum_values.includes(entry.value ?? '') && <option value={entry.value ?? ''}>{entry.value}</option>}
            {spec.enum_values.map(value => <option key={value} value={value}>{value}</option>)}</select>
          : <input class="input mono" aria-label={label} value={entry.value ?? ''} disabled={disabled} onInput={e => replace(index, { ...entry, value: e.currentTarget.value })} />}
        <div class="row arg-ops">
          {spec?.repeatable && <><button type="button" class="btn ghost sm" data-verb="up" disabled={disabled || at === 0} onClick={() => move(index, rows[at - 1]?.index)}>{t('moveUp')}</button>
            <button type="button" class="btn ghost sm" data-verb="down" disabled={disabled || at === rows.length - 1} onClick={() => move(index, rows[at + 1]?.index)}>{t('moveDown')}</button></>}
          <button type="button" class="btn ghost sm" data-verb="danger" disabled={disabled} onClick={() => { onError(''); onChange(args.filter((_, i) => i !== index)); }}>{t('removeItem')}</button></div>
      </div>;
    })}</div>}

    {legacy && <p key="legacy" class="field-hint">{t('legacyParams')}</p>}
    {!freeInput && <div key="search" class="row">{searchBox}{toggles}</div>}
    <div key="add" class="arg-add">
      <div class="field"><label for={`${prefix}add-arg-flag`}>{t('argFlag')}</label>
        {freeInput ? <input id={`${prefix}add-arg-flag`} class="input mono" type="text" value={newFlag} placeholder={t('argCustomPlaceholder')} disabled={disabled}
          onInput={e => { setNewFlag(e.currentTarget.value); setTouched(true); onError(''); }} />
          : <select id={`${prefix}add-arg-flag`} class="select mono" value={chosen} disabled={disabled} onChange={e => {
            const flag = e.currentTarget.value, spec = definitions.get(flag);
            setNewFlag(flag);
            setTouched(true);
            setNewValue(spec?.value_type === 'enum' && spec.enum_values?.length ? spec.enum_values[0] : '');
            setNewValues(['', '']);
            onError('');
          }}>
            <option value="">{t(searching && !entries.length ? 'noParamMatches' : 'argSelectPlaceholder')}</option>
            {entries.map(({ flag, def: spec }) => {
              const why = refused(flag), hint = why ?? (!spec ? t('unknownFlagBadge') : spec.repeatable ? t('repeatableBadge') : '');
              return <option key={flag} value={flag} disabled={Boolean(why)} title={why}>{flag}{hint && ` (${hint})`}</option>;
            })}</select>}</div>
      {def?.arity === 2 ? <div class="arg-pair">{([0, 1] as const).map(slot => {
        const id = `${prefix}add-arg-value-${slot ? 'end' : 'start'}`;
        return <div key={slot} class="field"><label for={id}>{t(slot ? 'argRangeEnd' : 'argRangeStart')}</label>
          <input id={id} class="input mono" type="number" value={newValues[slot]} disabled={disabled}
            onInput={e => { const next: [string, string] = [...newValues]; next[slot] = e.currentTarget.value; setNewValues(next); setTouched(true); onError(''); }} /></div>;
      })}</div>
        : <div class="field"><label for={`${prefix}add-arg-value`}>{t('argValue')}</label>
          {def?.value_type === 'enum' && def.enum_values?.length ? <select id={`${prefix}add-arg-value`} class="select mono" value={newValue} disabled={disabled} onChange={e => { setNewValue(e.currentTarget.value); setTouched(true); }}>
            {def.enum_values.map(value => <option key={value} value={value}>{value}</option>)}</select>
            : <input id={`${prefix}add-arg-value`} class="input mono" type="text" value={def?.value_type === 'bool' ? '' : newValue} placeholder={t('argValuePlaceholder')}
              disabled={disabled || def?.value_type === 'bool'} onInput={e => { setNewValue(e.currentTarget.value); setTouched(true); }}
              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} />}</div>}
      <button type="button" class="btn" data-verb="add" disabled={disabled || !chosen || Boolean(reason)} onClick={add}>{t('addArg')}</button>
    </div>
    {chosen && <p key="hint" class="field-hint">{reason ?? describe(chosen)}</p>}
    {error && <div key="error" class="banner bad" role="alert">{error}</div>}
  </div>;
}

type EnvPair = { Key: string; Value: string };
export function EnvFields({ list, disabled, hint, onChange }: { list: EnvPair[]; disabled: boolean; hint?: string; onChange: (next: EnvPair[], index: number) => void }) {
  const write = (index: number, field: 'Key' | 'Value', value: string) => onChange(list.map((pair, i) => (i === index ? { ...pair, [field]: value } : pair)), index);
  return <div class="stack-sm">
    {hint && <p class="field-hint">{hint}</p>}
    {list.map((pair, index) => <div key={index} class="env-row">
      {(['Key', 'Value'] as const).map(field => {
        const label = t(field === 'Key' ? 'envKey' : 'envValue');
        return <input key={field} class="input mono" aria-label={`${label} ${index + 1}`} placeholder={label} value={pair[field]} disabled={disabled}
          onInput={e => write(index, field, e.currentTarget.value)} />;
      })}
      <button type="button" class="btn ghost sm" data-verb="danger" disabled={disabled} aria-label={t('removeEnv', { index: index + 1 })} onClick={() => onChange(list.filter((_, i) => i !== index), index)}>{t('removeItem')}</button>
    </div>)}
    <div><button type="button" class="btn sm" data-verb="add" disabled={disabled} onClick={() => onChange([...list, { Key: '', Value: '' }], list.length)}>{t('addEnv')}</button></div>
  </div>;
}

const POLICY: [keyof RestartPolicy, string, MessageKey][] = [
  ['HealthTimeoutSec', 'health-timeout', 'healthTimeoutSec'], ['TimeoutStopSec', 'timeout-stop', 'timeoutStopSec'], ['RestartSec', 'restart-sec', 'restartSec'],
  ['StartLimitBurst', 'limit-burst', 'startLimitBurst'], ['StartLimitIntervalSec', 'limit-interval', 'startLimitInterval'], ['UMask', 'umask', 'umask'],
];
export function PolicyFields({ prefix, policy, disabled, onChange }: { prefix: string; policy: RestartPolicy; disabled: boolean; onChange: (field: keyof RestartPolicy, raw: string) => void }) {
  return <div class="field-grid c3">{POLICY.map(([field, id, label]) => <TextField key={field} id={`${prefix}${id}`} label={t(label)} type={field === 'UMask' ? 'text' : 'number'} min={field === 'UMask' ? undefined : 0}
    value={policy[field]} disabled={disabled} onInput={raw => onChange(field, raw)} />)}</div>;
}
export const policySummary = (policy: RestartPolicy) => t('policySummary', { health: policy.HealthTimeoutSec, burst: policy.StartLimitBurst });

interface TextFieldProps {
  id: string;
  label: ComponentChildren;
  value: string | number;
  type?: 'text' | 'number';
  min?: number;
  max?: number;
  placeholder?: string;
  hint?: ComponentChildren;
  disabled?: boolean;
  wide?: boolean;
  invalid?: boolean;
  onInput: (value: string) => void;
}
export function TextField({ id, label, value, type = 'text', min, max, placeholder, hint, disabled, wide, invalid, onInput }: TextFieldProps) {
  return <div class={`field${wide ? ' span-full' : ''}`}><label for={id}>{label}</label>
    <input id={id} class="input mono" type={type} min={min} max={max} value={value} placeholder={placeholder} disabled={disabled} aria-invalid={invalid || undefined}
      aria-describedby={hint ? `${id}-hint` : undefined} onInput={e => onInput(e.currentTarget.value)} />
    {hint && <span id={`${id}-hint`} class="field-hint">{hint}</span>}</div>;
}

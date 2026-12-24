import type { ComponentProps } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ArgEntry, FrameworkVersion, InstanceConfig, InstanceDetail, ParamDef } from '../../api/types';
import { Fold } from '../../components/Disclosure';
import { wrongEngine } from '../../components/useParamFilter';
import { t, type MessageKey } from '../../i18n';
import { appear } from '../../motion/changes';
import { argText, ArgTable, canonicalOf, checkArgs, EnvFields, PolicyFields, policySummary, sizeFlags, strataContextIn, TextField } from './ConfigFields';

type TemplateID = 'speed' | 'long_context' | 'concurrent';
const TEMPLATES: { id: TemplateID; title: MessageKey; desc: MessageKey; params: [string, string][] }[] = [
  { id: 'speed', title: 'presetSpeedTitle', desc: 'presetSpeedDesc', params: [['--ctx-size', '16384'], ['--parallel', '1'], ['--n-gpu-layers', '99'], ['--flash-attn', 'on']] },
  { id: 'long_context', title: 'presetLongContextTitle', desc: 'presetLongContextDesc',
    params: [['--ctx-size', '65536'], ['--parallel', '1'], ['--flash-attn', 'on'], ['--cache-type-k', 'q8_0'], ['--cache-type-v', 'q8_0']] },
  { id: 'concurrent', title: 'presetConcurrentTitle', desc: 'presetConcurrentDesc', params: [['--ctx-size', '16384'], ['--parallel', '4'], ['--n-gpu-layers', '99'], ['--flash-attn', 'on']] },
];

type FoldID = 'args' | 'access' | 'weights' | 'other' | 'command';
const fileName = (path: string) => path.split('/').filter(Boolean).at(-1) ?? '';

/** 这个版本里真正能写的参数名。规范名没有发布时用别名，受保护的返回空。 */
function publishedFlag(framework: FrameworkVersion | undefined, flag: string, args: ArgEntry[]): { flag: string; def: ParamDef } | null {
  const caps = framework?.capabilities ?? {};
  const spec = caps[flag] ?? Object.values(caps).find(def => def.canonical === flag || def.aliases?.includes(flag));
  if (!spec) return null;
  const names = [spec.canonical, ...(spec.aliases ?? [])].filter(name => caps[name]);
  const name = args.find(entry => names.includes(entry.flag))?.flag ?? names[0];
  const def = name ? caps[name] : undefined;
  return def && !def.protected ? { flag: name, def } : null;
}

interface Props {
  draft: InstanceConfig;
  framework: FrameworkVersion | undefined;
  strata?: InstanceDetail['strata'];
  disabled: boolean;
  command: string;
  commandError: string;
  /** 参数校验没过时每次加一，定位到出错的那一段。 */
  attempt: number;
  /** 外部填进来一批参数后加一，展开参数清单给人核对。 */
  filled: number;
  pending: ComponentProps<typeof ArgTable>['pending'];
  onEdit: (patch: (now: InstanceConfig) => InstanceConfig) => void;
}

/** 启动参数和其他配置。常改的两项直接摆出来，其余各收成一行。 */
export function ConfigForm({ draft, framework, strata, disabled, command, commandError, attempt, filled, pending, onEdit }: Props) {
  const [open, setOpen] = useState<Partial<Record<FoldID, boolean>>>({});
  const [argError, setArgError] = useState('');
  const [template, setTemplate] = useState<{ id: TemplateID; skipped: string[] } | null>(null);
  const quickBox = useRef<HTMLDivElement>(null);
  const reveal = (id: FoldID) => setOpen(now => ({ ...now, [id]: true }));
  const fold = (id: FoldID) => ({ id: `cfg-${id}`, open: Boolean(open[id]), onToggle: (next: boolean) => setOpen(now => ({ ...now, [id]: next })) });

  const args = draft.Args ?? [], kind = framework?.framework ?? '';
  const flags = sizeFlags(kind, strata?.context_flag ?? strataContextIn(args)), keyOf = (flag: string) => canonicalOf(framework, flag);
  const quick = ([['context', flags.context, 'recTierContext'], ['parallel', flags.parallel, 'recTierConcurrency']] as const)
    .map(([id, flag, label]) => ({ id, flag, label, entry: args.find(entry => keyOf(entry.flag) === flag), published: publishedFlag(framework, flag, args) }))
    .filter(item => item.entry || item.published && !wrongEngine(item.published.def, strata?.engine));
  const quickFlags = quick.map(item => item.flag);
  const rest = args.filter(entry => !quickFlags.includes(keyOf(entry.flag)));
  const strange = rest.filter(entry => framework?.capabilities && !Object.entries(framework.capabilities).some(([flag, def]) => flag === entry.flag || def.canonical === keyOf(entry.flag)));

  useEffect(() => {
    if (!attempt) return;
    const error = checkArgs(args, framework);
    if (!error) return;
    setArgError(error);
    reveal('args');
  }, [attempt]);
  useEffect(() => { if (filled) { setTemplate(null); reveal('args'); } }, [filled]);
  const values = quick.map(item => item.entry?.value ?? '').join('|');
  const shown = useRef(values);
  useLayoutEffect(() => {
    // 不是自己敲进去的值，落下一次提醒已经换过。
    if (shown.current !== values && !quickBox.current?.contains(document.activeElement)) for (const input of quickBox.current?.querySelectorAll<HTMLElement>('input') ?? []) appear(input, 0, -4);
    shown.current = values;
  }, [values]);

  const setArgs = (next: ArgEntry[]) => onEdit(now => ({ ...now, Args: next }));
  const set = <K extends keyof InstanceConfig>(field: K, value: InstanceConfig[K]) => onEdit(now => ({ ...now, [field]: value }));
  function setQuick(flag: string, name: string, raw: string) {
    setTemplate(null);
    const at = args.findIndex(entry => keyOf(entry.flag) === flag), value = raw.trim();
    if (!value) setArgs(args.filter((_, i) => i !== at));
    else if (at >= 0) setArgs(args.map((entry, i) => (i === at ? { ...entry, value } : entry)));
    else setArgs([...args, { flag: name, value }]);
  }
  function applyTemplate({ id, params }: (typeof TEMPLATES)[number]) {
    const next = [...args], skipped: string[] = [];
    for (const [flag, value] of params) {
      const found = publishedFlag(framework, flag, args);
      if (!found || found.def.value_type === 'enum' && found.def.enum_values?.length && !found.def.enum_values.includes(value)) { skipped.push(flag); continue; }
      const entry: ArgEntry = { flag: found.flag, value: found.def.value_type === 'bool' ? '' : value }, at = next.findIndex(old => keyOf(old.flag) === keyOf(found.flag));
      if (at >= 0) next[at] = entry; else next.push(entry);
    }
    setTemplate({ id, skipped });
    setArgError('');
    setArgs(next);
  }

  const isKT = kind === 'ktransformers', isLlama = !kind || kind === 'llama.cpp', companions = draft.CompanionPaths ?? [];
  const guarded = Boolean(draft.APIKeyFile?.trim());
  return <section aria-label={t('argsSectionTitle')}>
    <div class="pick-head"><h2>{t('argsSectionTitle')}</h2></div>
    {kind === 'llama.cpp' && <div class="template-strip" role="group" aria-label={t('presetsTitle')}><span class="soft">{t('presetsTitle')}</span>
      {TEMPLATES.map(item => <button key={item.id} type="button" class="template-item" aria-pressed={template?.id === item.id} title={t(item.desc)} disabled={disabled} onClick={() => applyTemplate(item)}>{t(item.title)}</button>)}
      {Boolean(template?.skipped.length) && <span class="soft" role="status">{t('presetSkipped', { flags: template!.skipped.join('、') })}</span>}</div>}
    {quick.length > 0 && <div ref={quickBox} class="field-grid">{quick.map(({ id, flag, label, entry, published }) => {
      const name = entry?.flag ?? published!.flag;
      return <TextField key={id} id={`cfg-${id}`} label={<>{t(label)}<code class="mono">{name}</code></>} value={entry?.value ?? ''} placeholder={t('frameworkDefault')} disabled={disabled}
        onInput={raw => setQuick(flag, name, raw)} />;
    })}</div>}
    <div class="fold-list config-folds">
      <Fold {...fold('args')} title={t('otherArgsTitle')} mono={rest.length > 0}
        summary={strange.length ? t('unknownFlagCount', { count: strange.length }) : rest.map(entry => [entry.flag, argText(entry)].filter(Boolean).join(' ')).join('  ') || t('none')}>
        <div class="fold-body"><ArgTable args={args} framework={framework} engine={strata?.engine} disabled={disabled} hidden={entry => quickFlags.includes(keyOf(entry.flag))}
          error={argError} onError={setArgError} pending={pending} onChange={next => { setTemplate(null); setArgs(next); }} /></div></Fold>
      <Fold {...fold('access')} title={t('address')} summary={<><span class="mono">{draft.ListenHost}:{draft.ListenPort}</span>{` · ${t(guarded ? 'keyFileSet' : 'keyFileMissing')}`}</>}>
        <div class="fold-body field-grid">
          <TextField id="cfg-listen-host" label={t('listenHost')} value={draft.ListenHost} disabled={disabled} onInput={value => set('ListenHost', value)} />
          <TextField id="cfg-listen-port" label={t('listenPort')} type="number" min={1} max={65535} value={draft.ListenPort} disabled={disabled} onInput={value => set('ListenPort', Number.parseInt(value, 10) || 0)} />
          <TextField id="cfg-key-file" label={t('keyFilePath')} wide value={draft.APIKeyFile} hint={t('keyFileHint')} disabled={disabled} onInput={value => set('APIKeyFile', value)} /></div></Fold>
      <Fold {...fold('weights')} title={t('modelWeights')} mono summary={[fileName(draft.ModelPath), companions.some(path => path.trim()) && t('companionCount', { count: companions.filter(path => path.trim()).length })].filter(Boolean).join(' · ')}>
        <div class="fold-body field-grid">
          <TextField id="cfg-model-path" label={t('modelPath')} wide value={draft.ModelPath} disabled={disabled} onInput={value => set('ModelPath', value)} />
          {isKT && companions.length <= 1 ? <TextField id="cfg-companions" label={t('companionPathsKT')} wide value={companions[0] ?? ''} hint={t('companionPathsKTHint')} disabled={disabled}
            onInput={value => set('CompanionPaths', value ? [value] : null)} />
            : (isLlama || companions.length > 0) && <div class="field span-full"><label for="cfg-companions">{t(isLlama ? 'companionPathsLlama' : isKT ? 'companionPathsKT' : 'companionPaths')}</label>
              <textarea id="cfg-companions" class="textarea mono" value={companions.join('\n')} placeholder={t('companionPathsHint')} disabled={disabled}
                onInput={e => set('CompanionPaths', e.currentTarget.value ? e.currentTarget.value.split('\n') : null)} /></div>}</div></Fold>
      <Fold {...fold('other')} title={t('otherConfigTitle')} summary={policySummary(draft.RestartPolicy)}>
        <div class="fold-body stack">
          <TextField id="cfg-working-dir" label={t('workingDir')} value={draft.WorkingDir} disabled={disabled} onInput={value => set('WorkingDir', value)} />
          <PolicyFields prefix="cfg-" policy={draft.RestartPolicy} disabled={disabled}
            onChange={(field, raw) => onEdit(now => ({ ...now, RestartPolicy: { ...now.RestartPolicy, [field]: field === 'UMask' ? raw : Number.parseInt(raw, 10) || 0 } }))} />
          <div role="group" aria-label={t('envSectionTitle')}><span class="field-label">{t('envSectionTitle')}</span>
            <EnvFields list={draft.Env ?? []} disabled={disabled} onChange={next => set('Env', next)} /></div></div></Fold>
      <Fold {...fold('command')} title={t('commandPreviewTitle')} mono={!commandError} summary={commandError ? <span class="warn-fg">{t('commandPreviewUnavailable')}</span> : command.split(' ')[0].split('/').at(-1)}>
        <div class="fold-body stack-sm">{commandError ? <div class="banner warn" role="status">{t('commandPreviewLoadFailed', { reason: commandError })}</div>
          : <pre class="well">{command || t('unavailable')}</pre>}<p class="field-hint">{t('commandPreviewHint')}</p></div></Fold>
    </div>
  </section>;
}

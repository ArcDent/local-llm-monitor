import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { api } from '../../api/client';
import type { StrataBuild, StrataFamily, StrataJob, StrataJobRequest, StrataPrepared, StrataScan, StrataSpec } from '../../api/types';
import { Tabs } from '../../components/Tabs';
import { t } from '../../i18n';
import { useSmoothHeight } from '../../motion/hooks';
import { formatSize, reasonOf } from '../frameworks/shared';
import { familyNote, licenseOf, specNote } from './strataNotes';
import { usable } from './useStrata';

/** 规格超过这么多个时先收起一部分。 */
const FOLD_OVER = 6, FOLD_TO = 5;
const DEFAULT_CONTEXT = 131072;
const BADGES = { fits: ['good', 'recBadgeFit'], slower: ['warn', 'strataSlower'], no: ['bad', 'recBadgeNotFit'] } as const;
const contextText = (n: number) => (n >= 1024 && n % 1024 === 0 ? `${n / 1024}K` : String(n));
const isOff = (spec: StrataSpec) => spec.online === false;
/** 默认选哪个规格，不能在线准备的跳过。一个都不能准备时不选。 */
const pick = ({ models }: StrataFamily) => models.find(item => item.recommended && !isOff(item)) ?? models.find(item => item.verdict === 'fits' && !isOff(item)) ?? models.find(item => !isOff(item));
const folderOf = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/';
const stemOf = (path: string) => path.slice(path.lastIndexOf('/') + 1).replace(/(-\d{5}-of-\d{5})?\.gguf$/i, '');
const inside = (path: string, dir: string) => path === dir || path.startsWith(dir.endsWith('/') ? dir : `${dir}/`);

interface Props {
  version: string;
  families: StrataFamily[];
  prepared: StrataPrepared[];
  /** 登记过的模型目录，权重放在它下面的 strata 子目录。 */
  dirs: string[];
  busy: boolean;
  /** 提交准备任务，提交不成时抛出原因。 */
  onStart: (request: () => Promise<StrataJob>) => Promise<void>;
  /** 没有登记模型目录时给出去登记的入口。 */
  settingsLink: ComponentChildren;
}

/** 准备 Strata 模型：下载官方的，或者用本机已有的权重。 */
export function StrataPrepare({ version, families, prepared, dirs, busy, onStart, settingsLink }: Props) {
  const [tab, setTab] = useState<'official' | 'local'>('official');
  const [familyId, setFamilyId] = useState(() => (families.find(item => item.models.some(spec => spec.recommended)) ?? families[0]).id);
  const [specId, setSpecId] = useState('');
  const [all, setAll] = useState(false);
  const [dir, setDir] = useState(dirs[0] ?? '');
  const [context, setContext] = useState(0);
  const [mirror, setMirror] = useState<StrataJobRequest['mirror']>('official');
  const [vision, setVision] = useState(true);
  const [error, setError] = useState('');
  const [scan, setScan] = useState<StrataScan | null>(null);
  const [scanning, setScanning] = useState(false);
  const specs = useRef<HTMLDivElement>(null), list = useRef<HTMLDivElement>(null), local = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const family = families.find(item => item.id === familyId) ?? families[0];
  const spec: StrataSpec | undefined = family.models.find(item => item.id === specId && !isOff(item)) ?? pick(family);
  const target = dirs.includes(dir) ? dir : dirs[0] ?? '';
  const contextOf = (from: StrataFamily) => (from.contexts.includes(context) ? context : from.contexts.includes(from.default_context) ? from.default_context : from.contexts.find(n => n === DEFAULT_CONTEXT) ?? from.contexts[0] ?? 0);
  // 收起时留下推荐的和选中的，其余按原来的顺序补齐。
  const short = !all && family.models.length > FOLD_OVER;
  const kept = new Set([family.models.find(item => item.recommended)?.id, spec?.id].filter((id): id is string => Boolean(id)));
  if (short) for (const item of family.models) if (kept.size < FOLD_TO) kept.add(item.id);
  const rows = short ? family.models.filter(item => kept.has(item.id)) : family.models;
  useSmoothHeight(specs, `${family.id}|${all}`);
  useSmoothHeight(local, `${scanning}|${scan?.builds?.length}|${error}`);

  async function submit(body: Omit<StrataJobRequest, 'version_id' | 'mirror'>) {
    if (busy) return;
    setError('');
    try { await onStart(() => api.prepareStrata({ version_id: version, mirror, ...body })); }
    catch (err) { if (alive.current) setError(reasonOf(err)); }
  }
  function move(e: KeyboardEvent) {
    const step = ({ ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 } as Record<string, number>)[e.key];
    if (!step) return;
    e.preventDefault();
    const live = rows.filter(item => !isOff(item)), at = live.findIndex(item => item.id === spec?.id);
    if (!live.length) return;
    setSpecId(live[(at + step + live.length) % live.length].id);
    window.setTimeout(() => list.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus({ preventScroll: true }));
  }

  /** 登记过的目录挨个扫，一个读不了不影响别的。 */
  async function scanLocal() {
    setScanning(true);
    setError('');
    const found: Required<{ [K in keyof StrataScan]: NonNullable<StrataScan[K]> }> = { builds: [], unsupported: [], problems: [] };
    for (const path of dirs) {
      try {
        const part = await api.scanStrata(version, path);
        found.builds.push(...part.builds ?? []);
        found.unsupported.push(...part.unsupported ?? []);
        found.problems.push(...part.problems ?? []);
      } catch (err) {
        found.problems.push(`${path}：${reasonOf(err)}`);
      }
      if (!alive.current) return;
    }
    // 登记的目录可能套在一起，同一个文件只列一次。
    const seen = new Set<string>(), once = (key: string) => !seen.has(key) && Boolean(seen.add(key));
    setScan({ builds: found.builds.filter(item => once(item.files?.[0]?.path ?? `${item.family}/${item.model}`)), unsupported: found.unsupported.filter(item => once(item.path)), problems: found.problems });
    setScanning(false);
  }
  useEffect(() => { if (tab === 'local' && !scan && !scanning && dirs.length) void scanLocal(); }, [tab]);

  function useLocal(build: StrataBuild) {
    const file = build.files?.[0]?.path ?? '', from = families.find(item => item.id === build.family);
    void submit({
      family: build.family, model: build.model, label: build.custom ? stemOf(file) : '',
      // 微调版要指明是哪个文件，官方的给目录，脚本自己认。
      source_dir: build.custom ? file : folderOf(file), target_dir: `${dirs.find(item => inside(file, item)) ?? target}/strata`,
      context: from ? contextOf(from) : 0, vision: Boolean(from?.models.find(item => item.id === build.model)?.vision),
    });
  }
  const isReady = (build: StrataBuild) => prepared.some(item => usable(item) && item.custom === build.custom
    && (build.custom ? [item.title, item.name].includes(stemOf(build.files?.[0]?.path ?? '')) : item.family === build.family && item.model === build.model));

  const license = licenseOf(family), contexts = contextOf(family);
  const cell = (key: 'strataDownload' | 'vram' | 'memory', bytes: number) => <span class="tier-cell num" data-label={t(key)}>{formatSize(bytes)}</span>;
  const official = <div class="stack">
    <div class="field"><label for="strata-family">{t('strataFamily')}</label>
      <select id="strata-family" class="select" value={family.id} disabled={busy} onChange={e => { setFamilyId(e.currentTarget.value); setSpecId(''); setAll(false); }}>
        {families.map(item => <option key={item.id} value={item.id}>{t('strataFamilyOption', { title: item.title, count: item.models.length })}</option>)}</select>
      <span class="field-hint">{familyNote(family)}{license && <> {t('strataLicense')}{license.url ? <a class="accent-link" href={license.url} target="_blank" rel="noreferrer">{license.name}</a> : license.name}</>}</span></div>
    <div ref={specs}>
      <div class="spec-cols" aria-hidden="true">{(['strataSpec', 'strataDownload', 'vram', 'memory'] as const).map(key => <span key={key}>{t(key)}</span>)}<span /></div>
      <div ref={list} class="spec-list" role="radiogroup" aria-label={t('strataSpec')} onKeyDown={move}>{rows.map(item => {
        const on = item.id === spec?.id, off = isOff(item), [tone, label] = off ? ['warn', 'strataOffline'] as const : BADGES[item.verdict];
        const note = [specNote(family.id, item), !off && item.disk_read_bytes > 0 && t('strataFromDisk', { size: formatSize(item.disk_read_bytes) })].filter(Boolean).join('。');
        return <button key={item.id} type="button" role="radio" class="spec-row" data-spec={item.id} aria-checked={on} tabIndex={on ? 0 : -1} disabled={busy || off} onClick={() => setSpecId(item.id)}
          aria-label={t('strataSpecSummary', { name: item.id, download: formatSize(item.download_bytes), vram: formatSize(item.vram_bytes), ram: formatSize(item.ram_bytes), fit: t(label) })}>
          <span class="spec-name"><strong>{item.id}{item.recommended && !off && <span class="badge accent">{t('recommendedPackage')}</span>}{item.experimental && <span class="badge warn">{t('strataExperimental')}</span>}</strong><small>{note}</small></span>
          {cell('strataDownload', item.download_bytes)}{cell('vram', item.vram_bytes)}{cell('memory', item.ram_bytes)}
          <span class="tier-fit"><span class={`badge ${tone}`}>{t(label)}</span></span>
          {off && item.online_reason && <span class="spec-why">{item.online_reason}</span>}</button>;
      })}</div>
      {short && <button type="button" class="btn ghost sm" onClick={() => { setAll(true); window.setTimeout(() => list.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus({ preventScroll: true })); }}>{t('strataShowAll', { count: family.models.length })}</button>}
    </div>
    {dirs.length > 0 ? <div class="field-grid c3">
      <div class="field"><label for="strata-dir">{t('strataTargetDir')}</label><select id="strata-dir" class="select mono" value={target} disabled={busy} onChange={e => setDir(e.currentTarget.value)}>
        {dirs.map(item => <option key={item} value={item}>{item}/strata</option>)}</select></div>
      <div class="field"><label for="strata-context">{t('strataContext')}</label><select id="strata-context" class="select" value={contexts} disabled={busy} onChange={e => setContext(Number(e.currentTarget.value))}>
        {family.contexts.map(n => <option key={n} value={n}>{contextText(n)}</option>)}</select></div>
      <div class="field"><label for="strata-mirror">{t('strataMirror')}</label><select id="strata-mirror" class="select" value={mirror} disabled={busy} onChange={e => setMirror(e.currentTarget.value as StrataJobRequest['mirror'])}>
        <option value="official">{t('strataMirrorOfficial')}</option><option value="hf-mirror">{t('strataMirrorCN')}</option></select></div></div>
      : <div class="banner warn" role="status"><div class="banner-head"><div class="banner-body">{t('strataNoDirs')}</div>{settingsLink}</div></div>}
    {spec?.vision && <label class="check-row"><input type="checkbox" checked={vision} disabled={busy} onChange={e => setVision(e.currentTarget.checked)} />{t('strataVision')}</label>}
    {error && tab === 'official' && <div class="banner bad" role="alert"><div class="banner-body">{error}</div></div>}
    <div class="row"><button type="button" class="btn primary" disabled={busy || !target || !spec || spec.verdict === 'no'}
      onClick={() => spec && void submit({ family: family.id, model: spec.id, target_dir: `${target}/strata`, source_dir: '', label: '', context: contexts, vision: spec.vision && vision })}>
      {busy ? t('strataStarting') : spec ? t('strataStart', { size: formatSize(spec.download_bytes) }) : t('strataStartPlain')}</button>
      <p class="field-hint">{!spec ? t('strataAllOffline') : spec.verdict === 'no' ? t('strataNoFit') : `${family.engine_ready || !spec.engine_shape ? '' : family.engine_bytes ? t('strataEngineFirst', { size: formatSize(family.engine_bytes) }) : t('strataEngineFirstUnknown')}${t('strataResumable')}`}</p></div>
  </div>;

  const builds = scan?.builds ?? [], unsupported = scan?.unsupported ?? [];
  const line = (key: string, name: string, size: number, note: string, action: ComponentChildren) => <div key={key} class="line-item"><div class="line-row">
    <div class="line-main"><div class={`line-name${action ? '' : ' soft'}`}>{name}</div><div class="line-sub">{size > 0 && <span class="num">{formatSize(size)}</span>}<span>{note}</span></div></div>{action}</div></div>;
  const mine = <div ref={local} class="stack">
    <p class="page-sub">{t('strataLocalHint')}</p>
    {!dirs.length && <div class="banner warn" role="status"><div class="banner-head"><div class="banner-body">{t('strataNoDirs')}</div>{settingsLink}</div></div>}
    {error && tab === 'local' && <div class="banner bad" role="alert"><div class="banner-body">{error}</div></div>}
    {scan?.problems?.map(problem => <div key={problem} class="banner warn" role="status"><div class="banner-body">{problem}</div></div>)}
    {scanning && !scan ? <p class="soft" role="status">{t('strataLocalScanning')}</p>
      : scan && !builds.length && !unsupported.length ? <p class="soft">{t('strataLocalEmpty')}</p>
      : scan && <div class="line-list">
        {builds.map(build => {
          const file = build.files?.[0]?.path ?? '', title = `${families.find(item => item.id === build.family)?.title ?? build.family} ${build.model}`, ready = isReady(build);
          const note = build.custom ? t('strataLocalCustom', { title }) : build.download_bytes > 0 ? t('strataLocalPartial', { title, size: formatSize(build.download_bytes) }) : t('strataLocalOfficial', { title });
          return line(file || title, file.slice(file.lastIndexOf('/') + 1) || title, (build.files ?? []).reduce((sum, item) => sum + item.bytes, 0), note,
            ready ? <span class="soft line-end">{t('strataDone')}</span> : <button type="button" class="btn" disabled={busy} aria-label={`${t('strataUseThis')} ${stemOf(file) || title}`} onClick={() => useLocal(build)}>{t('strataUseThis')}</button>);
        })}
        {unsupported.map(item => line(item.path, item.path.slice(item.path.lastIndexOf('/') + 1), 0, item.reason, null))}</div>}
    {scan && <div class="row"><button type="button" class="btn ghost sm" data-verb="refresh" disabled={scanning || busy} onClick={() => void scanLocal()}>{t(scanning ? 'scanning' : 'launchModelRescan')}</button></div>}
  </div>;

  return <div class="prepare-wrap"><section class="acquire-box" aria-label={t('strataPrepare')}>
    <Tabs id="strata" label={t('strataSource')} value={tab} onChange={next => { setError(''); setTab(next); }} tabs={[{ id: 'official', label: t('strataOfficial'), content: official }, { id: 'local', label: t('strataLocal'), content: mine }]} />
  </section></div>;
}

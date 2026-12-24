import { useMemo, useState } from 'preact/hooks';
import type { FrameworkVersion, ParamDef } from '../api/types';
import { t } from '../i18n';

interface Entry { flag: string; description: string; def?: ParamDef }

export function isNegatedFlag(flag: string, def?: ParamDef): boolean {
  return Boolean(def?.negated?.includes(flag));
}

/** Strata 各引擎的参数写法不同，名称用模型系列来认。 */
const ENGINES: Record<string, string> = {
  strata: 'Qwen3.8-Flash-Next 和 Qwen4', q36: 'Qwen3.6 和 Ornith', glimmer: 'Muse-Glimmer', hy4: 'Hy4 的 SQ 规格', hy4_gguf: 'Hy4 的 GGUF 规格', inkling2: 'Inkling-2', ling32: 'Ling-3.2', nemochonk: 'NemoChonk', dsv41: 'DeepSeek-V4.1',
};

const engineNote = (def: ParamDef) => t('paramEngines', { names: def.engines!.map(id => ENGINES[id] ?? id).join('、') });

/** 参数对这个引擎无效时说明对哪些有效。有的引擎会悄悄忽略不认识的参数，所以要拦下来。 */
export function wrongEngine(def: ParamDef | undefined, engine: string | undefined): string | undefined {
  return engine && def?.engines?.length && !def.engines.includes(engine) ? engineNote(def) : undefined;
}

export function describeParam(flag: string, def?: ParamDef): string {
  if (!def) return '';
  const engines = def.engines?.length ? engineNote(def) : '';
  return [describe(flag, def), engines].filter(Boolean).join(' ');
}

function describe(flag: string, def: ParamDef): string {
  if (isNegatedFlag(flag, def) && def.description && !def.description.startsWith(t('negatedParamPrefix'))) {
    return `${t('negatedParamPrefix')}${def.description}`;
  }
  return def.description;
}

export function useParamFilter(framework: FrameworkVersion | undefined, editing = false, showUnknown = false, engine?: string) {
  const [search, setSearch] = useState('');
  const [more, setMore] = useState(false);
  const [unknown, setUnknown] = useState(showUnknown);
  const { definitions, unknownMap, common, others, unknowns, legacy } = useMemo(() => {
    const definitions = new Map<string, ParamDef>();
    const known: Entry[] = [];
    const capabilities = Object.entries(framework?.capabilities ?? {});
    const legacy = capabilities.length > 0 && !capabilities.some(([, def]) => def.common);
    for (const [flag, def] of capabilities) {
      for (const name of [flag, def.canonical, ...(def.aliases ?? []), ...(def.negated ?? [])]) definitions.set(name, def);
      if (!editing || !def.protected && !wrongEngine(def, engine)) known.push({ flag, description: describeParam(flag, def), def });
    }
    known.sort((a, b) => a.flag.localeCompare(b.flag));
    const common = known.filter(item => legacy || item.def?.common);
    const others = known.filter(item => !legacy && !item.def?.common);
    const unknowns = (framework?.unknown_flags ?? []).filter(item => !definitions.has(item.flag))
      .map(item => item.description === '工具不了解此参数的含义，禁止远程修改'
        ? { ...item, description: t('legacyParamDesc') } : item);
    const unknownMap = new Map(unknowns.map(item => [item.flag, item]));
    return { definitions, unknownMap, common, others, unknowns, legacy };
  }, [framework, editing, engine]);

  const query = search.trim().toLowerCase();
  const entries: Entry[] = query
    ? [...common, ...others, ...unknowns].filter(({ flag, description }: Entry) => {
      const def = definitions.get(flag);
      return [flag, description, def?.canonical, ...(def?.aliases ?? [])].some(text => text?.toLowerCase().includes(query));
    })
    : [...common, ...(more ? others : []), ...(unknown ? unknowns : [])];
  const searchBox = <input type="search" class="input param-search" aria-label={t('paramSearch')}
    placeholder={t('paramSearch')} value={search} onInput={e => setSearch(e.currentTarget.value)}
    onKeyDown={e => { if (e.key === 'Enter') e.preventDefault(); }} />;
  const toggles = !query && (others.length > 0 || unknowns.length > 0) && <div class="row">
    {others.length > 0 && <button type="button" class="btn sm" aria-expanded={more} onClick={() => setMore(!more)}>
      {t(more ? 'hideOtherParams' : 'showOtherParams', { count: others.length })}
    </button>}
    {unknowns.length > 0 && <button type="button" class="btn sm" aria-expanded={unknown} onClick={() => setUnknown(!unknown)}>
      {t(unknown ? 'hideUnknownParams' : 'showUnknownParams', { count: unknowns.length })}
    </button>}
  </div>;
  return { entries, definitions, unknownMap, searchBox, toggles, legacy, searching: Boolean(query) };
}

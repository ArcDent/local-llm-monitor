import type { FrameworkVersion } from '../api/types';
import { t } from '../i18n';
import { useParamFilter } from './useParamFilter';

/** 某个框架版本的参数目录：先列常用的，其余和未知的按需展开，可以搜索。 */
export function ParamDirectory({ framework, showUnknown = false }: { framework: FrameworkVersion; showUnknown?: boolean }) {
  const { entries, searchBox, toggles, legacy, searching } = useParamFilter(framework, false, showUnknown);
  return <div class="param-box">
    <div class="row">{searchBox}<span class="soft">{t(searching ? 'paramMatches' : legacy ? 'legacyParams' : 'commonParamsFirst', { count: entries.length })}</span></div>
    {entries.length > 0 && <div class="param-list">{entries.map(({ flag, def, description }) => <div key={flag} class="param-row">
      <code class="mono">{flag}</code>
      <span class="mono soft">{def?.value_type ?? ''}</span>
      <span>{description || t('unknownParamDesc')}
        {def?.protected && <span class="badge">{t('paramProtected')}</span>}
        {def?.repeatable && <span class="badge">{t('repeatableBadge')}</span>}
        {!def && <span class="badge warn">{t('unknownFlagBadge')}</span>}</span>
    </div>)}</div>}
    {searching && !entries.length && <p class="soft">{t('noParamMatches')}</p>}
    {toggles}
  </div>;
}

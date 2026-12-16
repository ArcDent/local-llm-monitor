import { Fragment } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { api, ApiError } from '../../api/client';
import type {
  DiscoveredFramework,
  FrameworkDir,
  FrameworkID,
  FrameworkProvider,
  FrameworkVersion,
  RefreshDiff,
} from '../../api/types';
import { HelpTip } from '../../components/HelpTip';
import { HoverSurface, useHoverPopover } from '../../components/HoverSurface';
import { describeParam, useParamFilter } from '../../components/useParamFilter';
import { FrameworkDownloads } from './FrameworkDownloads';
import { t } from '../../i18n';

const FALLBACK_PROVIDERS: FrameworkProvider[] = [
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
];

const FRAMEWORK_NAMES: Record<string, string> = {
  'llama.cpp': 'llama.cpp',
  sglang: 'SGLang',
  ktransformers: 'KTransformers',
  vllm: 'vLLM',
};

function frameworkDisplayName(id: string | undefined, providers: FrameworkProvider[]): string {
  if (!id) return 'llama.cpp';
  return providers.find(p => p.id === id)?.name ?? FRAMEWORK_NAMES[id] ?? id;
}

function formatComponents(components?: Record<string, string>): string {
  if (!components) return '';
  return Object.entries(components)
    .filter(([, v]) => Boolean(v))
    .map(([k, v]) => `${k} ${v}`)
    .join(', ');
}

function parsePathList(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map(item => item.trim())
    .filter(Boolean);
}

function ParamTable({ framework }: { framework: FrameworkVersion }) {
  const { entries, searchBox, toggles, legacy, searching } = useParamFilter(framework);
  return <div class="stack-sm param-table">
    <div class="row">
      {searchBox}
      <span class="muted">{t(searching ? 'paramMatches' : legacy ? 'legacyParams' : 'commonParamsFirst', { count: entries.length })}</span>
    </div>
    {entries.length > 0 && <div class="param-table-scroll"><table class="tbl">
      <thead><tr>
        <th>{t('argFlag')}</th><th>{t('paramType')}</th><th>{t('paramAccess')}</th><th>{t('paramDesc')}</th>
      </tr></thead>
      <tbody>{entries.map(({ flag, def, description }) => <tr key={flag}>
        <td class="mono">{flag}</td><td class="mono">{def?.value_type ?? t('none')}</td>
        <td><div class="row">
          {def?.protected && <span class="badge">{t('paramProtected')}</span>}
          {def?.repeatable && <span class="badge info">{t('repeatableBadge')}</span>}
          {!def && <span class="badge warning">{t('unknownFlagBadge')}</span>}
        </div></td>
        <td class="param-help">{description || t('unknownParamDesc')}</td>
      </tr>)}</tbody>
    </table></div>}
    {toggles}
  </div>;
}

function ParamPeekContent({
  fw,
  kind,
  onOpenFull,
}: {
  fw: FrameworkVersion;
  kind: 'known' | 'unknown';
  onOpenFull: () => void;
}) {
  if (kind === 'known') {
    const byCanonical = new Map<string, { flag: string; common: boolean; description: string }>();
    for (const [flag, def] of Object.entries(fw.capabilities ?? {})) {
      const key = def.canonical || flag;
      const existing = byCanonical.get(key);
      if (!existing || flag === def.canonical) {
        byCanonical.set(key, {
          flag: def.canonical || flag,
          common: Boolean(def.common),
          description: describeParam(flag, def) || t('unknownParamDesc'),
        });
      }
    }
    const sorted = [...byCanonical.values()].sort((a, b) => {
      if (a.common !== b.common) return a.common ? -1 : 1;
      return a.flag.localeCompare(b.flag);
    });
    const totalCount = fw.known_count ?? sorted.length;
    const preview = sorted.slice(0, 8);
    const remaining = Math.max(0, totalCount - preview.length);
    return <div class="stack-sm">
      <div class="row">
        <strong>{fw.framework} {fw.version}</strong>
        <span class="badge">{t('supportedParamCount', { count: totalCount })}</span>
      </div>
      {preview.length > 0 ? (
        <ul class="param-peek-list">
          {preview.map(item => <li key={item.flag}>
            <code class="mono">{item.flag}</code>
            <span class="muted">{item.description}</span>
          </li>)}
        </ul>
      ) : (
        <span class="muted">{t('none')}</span>
      )}
      {remaining > 0 && <span class="muted">{t('moreParamsCount', { count: remaining })}</span>}
      <div class="row">
        <button type="button" class="btn sm primary" onClick={onOpenFull}>{t('openFullParamTable')}</button>
      </div>
    </div>;
  }

  const unknowns = fw.unknown_flags ?? [];
  const preview = unknowns.slice(0, 8);
  const remaining = Math.max(0, unknowns.length - preview.length);
  return <div class="stack-sm">
    <div class="row">
      <strong>{fw.framework} {fw.version}</strong>
      <span class="badge warning">{t('unknownFlagCount', { count: unknowns.length })}</span>
    </div>
    {preview.length > 0 ? (
      <ul class="param-peek-list">
        {preview.map(item => <li key={item.flag}>
          <code class="mono">{item.flag}</code>
          <span class="muted">
            {item.description === '工具不了解此参数的含义，禁止远程修改'
              ? t('legacyParamDesc')
              : (item.description || t('unknownParamDesc'))}
          </span>
        </li>)}
      </ul>
    ) : (
      <span class="muted">{t('none')}</span>
    )}
    {remaining > 0 && <span class="muted">{t('moreParamsCount', { count: remaining })}</span>}
    <div class="row">
      <button type="button" class="btn sm primary" onClick={onOpenFull}>{t('openFullParamTable')}</button>
    </div>
  </div>;
}

function FrameworkDirectory() {
  const [settings, setSettings] = useState<FrameworkDir | null>(null);
  const [path, setPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  async function sync(dir?: string) {
    setBusy(true);
    setError('');
    setSaved(false);
    try {
      const result = await (dir === undefined ? api.frameworkDir() : api.setFrameworkDir(dir));
      setSettings(result);
      setPath(result.dir);
      setSaved(dir !== undefined);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => { void sync(); }, []);
  return <form class="card stack-sm" aria-label={t('frameworkDir')} onSubmit={e => {
    e.preventDefault(); void sync(path.trim());
  }}>
    <div class="section-head">
      <h2>{t('frameworkDir')}</h2>
      {settings && <span class="badge">{t(settings.is_custom ? 'customDir' : 'defaultDir')}</span>}
    </div>
    {settings ? <>
      <div class="field">
        <label for="fw-dir">{t('currentDir')}</label>
        <input id="fw-dir" class="input mono" value={path} disabled={busy}
          onInput={e => { setPath(e.currentTarget.value); setSaved(false); }} />
      </div>
      <div class="muted">{t('defaultDir')} <code class="mono">{settings.default_dir}</code></div>
      <div class="row">
        <button class="btn primary" disabled={busy}>{t('saveDir')}</button>
        <button type="button" class="btn" disabled={busy} onClick={() => void sync('')}>{t('restoreDefault')}</button>
        {saved && <span class="badge good" role="status">{t('dirSaved')}</span>}
      </div>
    </> : busy && <span class="muted">{t('loadingData')}</span>}
    {error && <div class="row banner critical" role="alert">{error}
      {!settings && <button type="button" class="btn" onClick={() => void sync()}>{t('retryDir')}</button>}
    </div>}
  </form>;
}

const sources = { framework_dir: 'frameworkDir', path: 'sourcePath', common_dir: 'commonDir', running: 'runningProcess' } as const;

type OnRegistered = () => Promise<void>;

function CandidateRow({
  item,
  providers,
  registered,
  onCreated,
  onRegistered,
}: {
  item: DiscoveredFramework;
  providers: FrameworkProvider[];
  registered?: Pick<FrameworkVersion, 'id' | 'version'>;
  onCreated: (created: FrameworkVersion) => void;
  onRegistered: OnRegistered;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [libs, setLibs] = useState((item.lib_paths ?? []).join('\n'));
  const fwId = item.framework || 'llama.cpp';
  const isVenv = item.install_kind === 'venv';
  const displayPath = isVenv ? (item.install_root || item.binary_path) : item.binary_path;
  const componentsText = formatComponents(item.components);

  async function register() {
    setBusy(true);
    try {
      let created: FrameworkVersion;
      if (isVenv) {
        created = await api.registerFramework({
          framework: fwId,
          install_root: item.install_root || item.binary_path,
        });
      } else {
        const paths = error ? parsePathList(libs) : item.lib_paths ?? [];
        created = await api.registerFramework(item.binary_path, paths);
      }
      setError('');
      // Merge the newly registered version locally before refreshing the list so a refresh failure never hides it.
      onCreated(created);
      await onRegistered();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setBusy(false);
    }
  }

  return <>
    <tr>
      <td>
        <div class="row">
          <strong>{frameworkDisplayName(fwId, providers)}</strong>
          {item.version && <span class="badge mono">{item.version}</span>}
        </div>
      </td>
      <td class="mono" title={item.real_path}>{displayPath}</td>
      <td><div class="row">{item.sources.map(source => <span class="badge" key={source}>{t(sources[source])}</span>)}</div></td>
      <td class="mono">{isVenv ? (componentsText || t('none')) : (item.lib_paths?.join(', ') || t('none'))}</td>
      <td>{registered ? <span class="badge good">{t('registered')} {registered.version}</span> :
        error ? <span class="badge critical">{t('probeFailed')}</span> :
        <button type="button" class="btn sm" disabled={busy} onClick={() => void register()}>
          {t(busy ? 'registering' : 'registerCandidate')}
        </button>}
      </td>
    </tr>
    {error && <tr><td colSpan={5}><div class="stack-sm">
      <div class="banner critical" role="alert">{error}</div>
      {!isVenv && <label class="field">{t('candidateLibPaths')}
        <textarea class="textarea" disabled={busy} value={libs} onInput={e => setLibs(e.currentTarget.value)} />
      </label>}
      <div><button type="button" class="btn primary" disabled={busy} onClick={() => void register()}>{t('retryRegister')}</button></div>
    </div></td></tr>}
  </>;
}

function DiscoverFrameworks({
  providers,
  frameworks,
  listReady,
  onCreated,
  reload,
}: {
  providers: FrameworkProvider[];
  frameworks: FrameworkVersion[];
  listReady: boolean;
  onCreated: (created: FrameworkVersion) => void;
  reload: OnRegistered;
}) {
  const [filterFramework, setFilterFramework] = useState<string>('');
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.discoverFrameworks>> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function scan() {
    setBusy(true);
    setResult(null);
    setError('');
    try {
      const discovered = await api.discoverFrameworks(filterFramework || undefined);
      await reload();
      setResult(discovered);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setBusy(false);
    }
  }

  return <section class="card stack-sm" aria-label={t('discoverTitle')}>
    <div class="section-head">
      <div class="row">
        <h2>{t('discoverTitle')}</h2>
        <HelpTip label={t('scanHelpLabel')} mode="dialog" title={t('discoverTitle')}>
          {t('scanHint')}
        </HelpTip>
      </div>
      <div class="row">
        <select
          class="select"
          aria-label={t('discoverFrameworkFilter')}
          style={{ width: 'auto' }}
          disabled={busy}
          value={filterFramework}
          onChange={e => setFilterFramework(e.currentTarget.value)}
        >
          <option value="">{t('allFrameworks')}</option>
          {providers.map(provider => (
            <option key={provider.id} value={provider.id}>{provider.name}</option>
          ))}
        </select>
        <button type="button" class="btn" disabled={busy} onClick={() => void scan()}>
          {t(busy ? 'scanning' : 'scanFrameworks')}
        </button>
      </div>
    </div>
    {error && <div class="banner critical" role="alert">{error}</div>}
    {result?.truncated && <div class="banner warning" role="status">{t('scanPartial')}</div>}
    {result && (!result.candidates.length ? <span class="muted">{t('noCandidatesAny')}</span> : <div class="table-wrap">
      <table class="tbl">
        <thead>
          <tr>
            <th>{t('frameworkSelectLabel')}</th>
            <th>{t('installPathCol')}</th>
            <th>{t('candidateSource')}</th>
            <th>{t('libOrComponentsCol')}</th>
            <th>{t('status')}</th>
          </tr>
        </thead>
        <tbody>{result.candidates.map(item => {
          const itemFw = item.framework || 'llama.cpp';
          const isVenv = item.install_kind === 'venv';
          const paths = [item.binary_path, item.real_path, item.install_root].filter((p): p is string => Boolean(p));
          const registered = frameworks.find(fw => {
            if (item.registered_id && fw.id === item.registered_id) return true;
            if (isVenv) {
              return fw.framework === itemFw && Boolean(item.install_root) &&
                (fw.install_root === item.install_root || (Boolean(fw.real_path) && fw.real_path === item.real_path));
            }
            return paths.includes(fw.binary_path) || Boolean(fw.real_path && paths.includes(fw.real_path));
          }) ?? (!listReady && item.registered
            ? { id: item.registered_id, version: item.registered_version } : undefined);
          return <CandidateRow
            key={`${itemFw}:${item.install_root || item.real_path}:${registered?.id ?? ''}`}
            item={item}
            providers={providers}
            registered={registered}
            onCreated={onCreated}
            onRegistered={reload}
          />;
        })}</tbody>
      </table>
    </div>)}
  </section>;
}

export function FrameworksPage() {
  const [providers, setProviders] = useState<FrameworkProvider[]>(FALLBACK_PROVIDERS);
  const [frameworks, setFrameworks] = useState<FrameworkVersion[]>([]);
  const [loadState, setLoadState] = useState<'loading' | 'loaded' | 'error'>('loading');
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const loadId = useRef(0);
  const [notice, setNotice] = useState('');

  const [registerFrameworkId, setRegisterFrameworkId] = useState<FrameworkID>('llama.cpp');
  const [binaryPath, setBinaryPath] = useState('');
  const [libPathsText, setLibPathsText] = useState('');
  const [installRoot, setInstallRoot] = useState('');
  const [registerBusy, setRegisterBusy] = useState(false);
  const [registerError, setRegisterError] = useState('');

  const [busyId, setBusyId] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [refreshDiff, setRefreshDiff] = useState<RefreshDiff | null>(null);

  const paramPop = useHoverPopover<string>({ mode: 'dialog' });
  const paramRowRefs = useRef(new Map<string, HTMLElement>());

  const mergeCreatedFramework = useCallback((created: FrameworkVersion) => {
    setFrameworks(prev => {
      const idx = prev.findIndex(item => item.id === created.id);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = created;
        return next;
      }
      return [created, ...prev];
    });
  }, []);

  const loadFrameworks = useCallback(async () => {
    const id = ++loadId.current;
    setLoadState('loading');
    setLoadError('');
    try {
      const res = await api.frameworks();
      if (id !== loadId.current) return;
      setFrameworks(res.frameworks ?? []);
      setLoadState('loaded');
    } catch (err) {
      if (id !== loadId.current) return;
      setLoadError(err instanceof ApiError ? err.message : t('requestFailed'));
      setLoadState('error');
    }
  }, []);

  useEffect(() => {
    void loadFrameworks();
    let active = true;
    void api.frameworkProviders().then(res => {
      if (active && res.providers?.length) setProviders(res.providers);
    }).catch(() => {
      // Fall back to default llama.cpp provider when providers endpoint is unavailable.
    });
    return () => { active = false; };
  }, [loadFrameworks]);

  const registerProvider = providers.find(p => p.id === registerFrameworkId) ?? providers[0] ?? FALLBACK_PROVIDERS[0];
  const registerIsVenv = registerProvider.install_kind === 'venv';

  async function handleRegister(e: Event) {
    e.preventDefault();
    setRegisterError('');
    setActionError('');
    setNotice('');

    if (registerIsVenv) {
      const trimmedRoot = installRoot.trim();
      if (!trimmedRoot) {
        setRegisterError(t('registerInstallRootRequired'));
        return;
      }
      setRegisterBusy(true);
      try {
        const created = await api.registerFramework({
          framework: registerFrameworkId,
          install_root: trimmedRoot,
        });
        setInstallRoot('');
        setNotice(t('registerSuccess', { framework: created.framework, version: created.version }));
        mergeCreatedFramework(created);
        await loadFrameworks();
      } catch (err) {
        setRegisterError(err instanceof ApiError ? err.message : t('requestFailed'));
      } finally {
        setRegisterBusy(false);
      }
      return;
    }

    const trimmed = binaryPath.trim();
    if (!trimmed) {
      setRegisterError(t('registerBinaryRequired'));
      return;
    }
    setRegisterBusy(true);
    try {
      const created = await api.registerFramework(trimmed, parsePathList(libPathsText));
      setBinaryPath('');
      setLibPathsText('');
      setNotice(t('registerSuccess', { framework: created.framework, version: created.version }));
      mergeCreatedFramework(created);
      await loadFrameworks();
    } catch (err) {
      setRegisterError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setRegisterBusy(false);
    }
  }

  async function handleRefresh(fw: FrameworkVersion) {
    setBusyId(fw.id);
    setActionError('');
    setNotice('');
    try {
      const diff = await api.refreshFramework(fw.id, true);
      setRefreshDiff(diff);
    } catch (err) {
      setRefreshDiff(previous => previous?.version.id === fw.id ? null : previous);
      setActionError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      await loadFrameworks();
      setBusyId('');
    }
  }

  async function handleDelete(fw: FrameworkVersion) {
    setBusyId(fw.id);
    setActionError('');
    setNotice('');
    try {
      await api.deleteFramework(fw.id);
      setNotice(t('frameworkDeleted'));
      if (expandedId === fw.id) setExpandedId(null);
      if (refreshDiff?.version.id === fw.id) setRefreshDiff(null);
      await loadFrameworks();
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setBusyId('');
    }
  }

  function openFullParamTable(fwId: string) {
    paramPop.close({ restoreFocus: false });
    setExpandedId(fwId);
    queueMicrotask(() => {
      const rowEl = paramRowRefs.current.get(fwId);
      if (rowEl && typeof rowEl.scrollIntoView === 'function') {
        rowEl.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  const peekSpec = (() => {
    const key = paramPop.activeKey;
    if (!key) return null;
    const sep = key.indexOf(':');
    if (sep <= 0) return null;
    const kind = key.slice(0, sep) as 'known' | 'unknown';
    const fwId = key.slice(sep + 1);
    const fw = frameworks.find(item => item.id === fwId);
    if (!fw) return null;
    return { kind, fw };
  })();

  return <main class="wrap stack" aria-label={t('frameworksTitle')}>
    <header class="page-head">
      <h1>{t('frameworksTitle')}</h1>
      <div class="row">
        <button type="button" class="btn" onClick={() => void loadFrameworks()} disabled={loadState === 'loading'}>
          {t('refresh')}
        </button>
      </div>
    </header>

    {actionError && <div class="banner critical" role="alert">{actionError}</div>}
    {notice && <div class="banner good" role="status">{notice}</div>}

    {refreshDiff && <section class="card stack-sm" aria-label={t('refreshDiffTitle', { version: refreshDiff.version.version })}>
      <div class="section-head">
        <h2>{t('refreshDiffTitle', { version: `${refreshDiff.version.framework} ${refreshDiff.version.version}` })}</h2>
        <button type="button" class="btn sm" onClick={() => setRefreshDiff(null)}>{t('close')}</button>
      </div>

      {!refreshDiff.changed && !(refreshDiff.added_flags?.length) && !(refreshDiff.removed_flags?.length) ? (
        <p class="muted">{t('refreshNoChange')}</p>
      ) : (
        <div class="grid c2">
          <div class="stack-sm">
            <h3>{t('refreshAddedFlags')}</h3>
            {refreshDiff.added_flags?.length ? (
              <div class="row">{refreshDiff.added_flags.map(flag => <span key={flag} class="badge good mono">{flag}</span>)}</div>
            ) : <span class="muted">{t('none')}</span>}
          </div>
          <div class="stack-sm">
            <h3>{t('refreshRemovedFlags')}</h3>
            {refreshDiff.removed_flags?.length ? (
              <div class="row">{refreshDiff.removed_flags.map(flag => <span key={flag} class="badge critical mono">{flag}</span>)}</div>
            ) : <span class="muted">{t('none')}</span>}
          </div>
        </div>
      )}

      {(refreshDiff.affected_instances?.length ?? 0) > 0 && <div class="banner warning" role="alert">
        <strong>{t('refreshAffectedTitle')}</strong>
        <div>{t('refreshAffectedWarning')}</div>
        <ul>
          {refreshDiff.affected_instances!.map(name => <li key={name} class="mono">{name}</li>)}
        </ul>
      </div>}
    </section>}

    <section class="card stack-sm" aria-label={t('registeredFrameworks')}>
      <div class="section-head">
        <h2>{t('registeredFrameworks')}</h2>
        {loadState === 'loading' && <span class="muted">{t('loadingData')}</span>}
      </div>

      {loadState === 'error' && <div class="banner critical row" role="alert">
        {loadError}<button type="button" class="btn primary" onClick={() => void loadFrameworks()}>{t('retry')}</button>
      </div>}
      {loadState === 'loaded' && !frameworks.length && <p class="muted">{t('noFrameworks')}</p>}
      {frameworks.length > 0 && <div class="table-wrap">
        <table class="tbl">
          <thead>
            <tr>
              <th>{t('frameworkVersionCol')}</th>
              <th>{t('installPathCol')}</th>
              <th>{t('libOrComponentsCol')}</th>
              <th>{t('probeStatusCol')}</th>
              <th>{t('argsSectionTitle')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {frameworks.map(fw => {
              const knownCount = fw.known_count ?? Object.keys(fw.capabilities ?? {}).length;
              const unknowns = fw.unknown_flags ?? [];
              const expanded = expandedId === fw.id;
              const isBusy = busyId === fw.id;
              const ready = fw.probe_status === 'ready';
              const isVenv = fw.install_kind === 'venv';
              const provider = providers.find(p => p.id === fw.framework);
              const componentsText = formatComponents(fw.components);
              const displayPath = isVenv ? (fw.install_root || fw.binary_path) : fw.binary_path;

              return <Fragment key={fw.id}>
                <tr>
                  <td>
                    <div class="stack-sm">
                      <div class="row">
                        <strong>{fw.framework} {fw.version}</strong>
                        {fw.install_kind && (
                          <span class="badge">{t(isVenv ? 'installKindVenv' : 'installKindBinary')}</span>
                        )}
                      </div>
                      {provider && !provider.supports_instances && (
                        <span class="badge warning">{t('frameworkVersionOnlyNotice')}</span>
                      )}
                    </div>
                  </td>
                  <td class="mono">{displayPath}</td>
                  <td class="mono">
                    {isVenv || componentsText
                      ? (componentsText || t('none'))
                      : (fw.lib_paths?.length ? fw.lib_paths.join(', ') : t('none'))}
                  </td>
                  <td>
                    <div class="stack-sm">
                      <span class={`badge ${ready ? 'good' : 'critical'}`}>
                        {ready ? t('probeReady') : t('probeFailed')}
                      </span>
                      {fw.probe_error && <span class="muted">{fw.probe_error}</span>}
                    </div>
                  </td>
                  <td>
                    <div class="row">
                      <button
                        type="button"
                        class="badge badge-trigger"
                        {...paramPop.getTriggerProps(`known:${fw.id}`)}
                      >
                        {t('supportedParamCount', { count: knownCount })}
                      </button>
                      {unknowns.length > 0 && <button
                        type="button"
                        class="badge warning badge-trigger"
                        {...paramPop.getTriggerProps(`unknown:${fw.id}`)}
                      >
                        {t('unknownFlagCount', { count: unknowns.length })}
                      </button>}
                    </div>
                  </td>
                  <td>
                    <div class="row">
                      <button
                        type="button"
                        class="btn sm"
                        aria-expanded={expanded}
                        onClick={() => setExpandedId(expanded ? null : fw.id)}
                      >
                        {expanded ? t('hideParams') : t('viewParams')}
                      </button>
                      <button
                        type="button"
                        class="btn sm"
                        disabled={isBusy}
                        onClick={() => void handleRefresh(fw)}
                      >
                        {t('refreshProbe')}
                      </button>
                      <button
                        type="button"
                        class="btn sm danger"
                        disabled={isBusy}
                        onClick={() => void handleDelete(fw)}
                      >
                        {t('deleteFramework')}
                      </button>
                    </div>
                  </td>
                </tr>

                {expanded && <tr ref={el => {
                  if (el) paramRowRefs.current.set(fw.id, el);
                  else paramRowRefs.current.delete(fw.id);
                }}>
                  <td colSpan={6}><ParamTable framework={fw} /></td>
                </tr>}
              </Fragment>;
            })}
          </tbody>
        </table>
      </div>}

      <HoverSurface
        controller={paramPop}
        mode="dialog"
        placement="bottom-start"
        className="param-peek-surface"
        freezeSampling={false}
        label={peekSpec
          ? t(
            peekSpec.kind === 'known' ? 'knownParamsPeekLabel' : 'unknownParamsPeekLabel',
            { version: `${peekSpec.fw.framework} ${peekSpec.fw.version}` },
          )
          : t('argsSectionTitle')}
      >
        {() => (
          peekSpec
            ? <ParamPeekContent
              fw={peekSpec.fw}
              kind={peekSpec.kind}
              onOpenFull={() => openFullParamTable(peekSpec.fw.id)}
            />
            : null
        )}
      </HoverSurface>
    </section>

    <DiscoverFrameworks
      providers={providers}
      frameworks={frameworks}
      listReady={loadState === 'loaded'}
      onCreated={mergeCreatedFramework}
      reload={loadFrameworks}
    />
    <div class="grid c2">
      <FrameworkDirectory />
      <form class="card stack-sm" onSubmit={e => void handleRegister(e)} aria-label={t('registerFrameworkTitle')}>
        <div class="section-head">
          <div class="row">
            <h2>{t('registerFrameworkTitle')}</h2>
            {!registerProvider.supports_instances && (
              <span class="badge warning">{t('frameworkVersionOnlyNotice')}</span>
            )}
          </div>
          <select
            id="fw-register-framework"
            aria-label={`${t('registerFrameworkTitle')} ${t('frameworkSelectLabel')}`}
            class="select"
            style={{ width: 'auto' }}
            disabled={registerBusy}
            value={registerFrameworkId}
            onChange={e => {
              setRegisterFrameworkId(e.currentTarget.value as FrameworkID);
              setRegisterError('');
            }}
          >
            {providers.map(provider => (
              <option key={provider.id} value={provider.id}>{provider.name}</option>
            ))}
          </select>
        </div>

        {registerIsVenv ? (
          <div class="field">
            <label for="fw-install-root">{t('registerInstallRootLabel')}</label>
            <input
              id="fw-install-root"
              class="input mono"
              type="text"
              value={installRoot}
              placeholder={t('registerInstallRootPlaceholder')}
              disabled={registerBusy}
              onInput={e => setInstallRoot(e.currentTarget.value)}
            />
          </div>
        ) : (
          <div class="grid c2">
            <div class="field">
              <label for="fw-binary-path">{t('registerBinaryLabel')}</label>
              <input
                id="fw-binary-path"
                class="input mono"
                type="text"
                value={binaryPath}
                placeholder={t('registerBinaryPlaceholder')}
                disabled={registerBusy}
                onInput={e => setBinaryPath(e.currentTarget.value)}
              />
            </div>
            <div class="field">
              <label for="fw-lib-paths">{t('registerLibPathsLabel')}</label>
              <textarea
                id="fw-lib-paths"
                class="textarea"
                value={libPathsText}
                placeholder={t('registerLibPathsPlaceholder')}
                disabled={registerBusy}
                onInput={e => setLibPathsText(e.currentTarget.value)}
              />
            </div>
          </div>
        )}

        {registerError && <div class="banner critical stack-sm" role="alert">
          <pre class="log-pre">{registerError}</pre>
          {!registerIsVenv && <div>{t('registerLibPathHint')}</div>}
        </div>}

        <div class="row">
          <button type="submit" class="btn primary" disabled={registerBusy}>
            {registerBusy ? t('registering') : t('registerSubmit')}
          </button>
        </div>
      </form>
    </div>
    <FrameworkDownloads
      providers={providers}
      frameworks={frameworks}
      listReady={loadState === 'loaded'}
      onRegistered={loadFrameworks}
    />
  </main>;
}

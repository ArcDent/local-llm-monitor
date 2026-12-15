import { Fragment } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { api, ApiError } from '../../api/client';
import type { DiscoveredFramework, FrameworkDir, FrameworkVersion, RefreshDiff } from '../../api/types';
import { useParamFilter } from '../../components/useParamFilter';
import { FrameworkDownloads } from './FrameworkDownloads';
import { t } from '../../i18n';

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
function CandidateRow({ item, registered, onRegistered }: {
  item: DiscoveredFramework; registered?: Pick<FrameworkVersion, 'id' | 'version'>; onRegistered: OnRegistered;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [libs, setLibs] = useState((item.lib_paths ?? []).join('\n'));
  async function register() {
    setBusy(true);
    try {
      const paths = error ? parsePathList(libs) : item.lib_paths ?? [];
      await api.registerFramework(item.binary_path, paths);
      setError('');
      await onRegistered();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setBusy(false);
    }
  }
  return <>
    <tr>
      <td class="mono" title={item.real_path}>{item.binary_path}</td>
      <td><div class="row">{item.sources.map(source => <span class="badge" key={source}>{t(sources[source])}</span>)}</div></td>
      <td class="mono">{item.lib_paths?.join(', ') || t('none')}</td>
      <td>{registered ? <span class="badge good">{t('registered')} {registered.version}</span> :
        error ? <span class="badge critical">{t('probeFailed')}</span> :
        <button class="btn sm" disabled={busy} onClick={() => void register()}>{t(busy ? 'registering' : 'registerCandidate')}</button>}
      </td>
    </tr>
    {error && <tr><td colSpan={4}><div class="stack-sm">
      <div class="banner critical" role="alert">{error}</div>
      <label class="field">{t('candidateLibPaths')}
        <textarea class="textarea" disabled={busy} value={libs} onInput={e => setLibs(e.currentTarget.value)} />
      </label>
      <div><button class="btn primary" disabled={busy} onClick={() => void register()}>{t('retryRegister')}</button></div>
    </div></td></tr>}
  </>;
}

function DiscoverFrameworks({ frameworks, listReady, reload }: {
  frameworks: FrameworkVersion[]; listReady: boolean; reload: OnRegistered;
}) {
  const [result, setResult] = useState<Awaited<ReturnType<typeof api.discoverFrameworks>> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function scan() {
    setBusy(true);
    setResult(null);
    setError('');
    try {
      const discovered = await api.discoverFrameworks();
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
      <h2>{t('discoverTitle')}</h2>
      <button class="btn" disabled={busy} onClick={() => void scan()}>{t(busy ? 'scanning' : 'scanFrameworks')}</button>
    </div>
    <span class="muted">{t('scanHint')}</span>
    {error && <div class="banner critical" role="alert">{error}</div>}
    {result?.truncated && <div class="banner warning" role="status">{t('scanPartial')}</div>}
    {result && (!result.candidates.length ? <span class="muted">{t('noCandidates')}</span> : <div class="table-wrap">
      <table class="tbl">
        <thead><tr><th>{t('binaryPath')}</th><th>{t('candidateSource')}</th><th>{t('libPaths')}</th><th>{t('status')}</th></tr></thead>
        <tbody>{result.candidates.map(item => {
          const paths = [item.binary_path, item.real_path];
          const registered = frameworks.find(fw => fw.id === item.registered_id || paths.includes(fw.binary_path) ||
            (fw.real_path && paths.includes(fw.real_path))) ?? (!listReady && item.registered
            ? { id: item.registered_id, version: item.registered_version } : undefined);
          return <CandidateRow key={`${item.real_path}:${registered?.id ?? ''}`} item={item} registered={registered} onRegistered={reload} />;
        })}</tbody>
      </table>
    </div>)}
  </section>;
}

export function FrameworksPage() {
  const [frameworks, setFrameworks] = useState<FrameworkVersion[]>([]);
  const [loadState, setLoadState] = useState<'loading' | 'loaded' | 'error'>('loading');
  const frameworkIds = useMemo(() => loadState === 'loading' ? null : new Set(frameworks.map(fw => fw.id)), [loadState, frameworks]);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const loadId = useRef(0);
  const [notice, setNotice] = useState('');

  const [binaryPath, setBinaryPath] = useState('');
  const [libPathsText, setLibPathsText] = useState('');
  const [registerBusy, setRegisterBusy] = useState(false);
  const [registerError, setRegisterError] = useState('');

  const [busyId, setBusyId] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [refreshDiff, setRefreshDiff] = useState<RefreshDiff | null>(null);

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
  }, [loadFrameworks]);

  async function handleRegister(e: Event) {
    e.preventDefault();
    const trimmed = binaryPath.trim();
    if (!trimmed) {
      setRegisterError(t('registerBinaryRequired'));
      return;
    }
    setRegisterBusy(true);
    setRegisterError('');
    setActionError('');
    setNotice('');
    try {
      const created = await api.registerFramework(trimmed, parsePathList(libPathsText));
      setBinaryPath('');
      setLibPathsText('');
      setNotice(t('registerSuccess', { framework: created.framework, version: created.version }));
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

  return <main class="wrap stack" aria-label={t('frameworksTitle')}>
    <header class="page-head">
      <div>
        <h1>{t('frameworksTitle')}</h1>
        <p>{t('frameworksSubtitle')}</p>
      </div>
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
        {loadError}<button class="btn primary" onClick={() => void loadFrameworks()}>{t('retry')}</button>
      </div>}
      {loadState === 'loaded' && (!frameworks.length ? <p class="muted">{t('noFrameworks')}</p> : <div class="table-wrap">
        <table class="tbl">
          <thead>
            <tr>
              <th>{t('frameworkVersionCol')}</th>
              <th>{t('binaryPath')}</th>
              <th>{t('libPaths')}</th>
              <th>{t('probeStatusCol')}</th>
              <th>{t('argsSectionTitle')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {frameworks.map(fw => {
              const count = Object.keys(fw.capabilities ?? {}).length;
              const unknowns = fw.unknown_flags ?? [];
              const expanded = expandedId === fw.id;
              const isBusy = busyId === fw.id;
              const ready = fw.probe_status === 'ready';

              return <Fragment key={fw.id}>
                <tr>
                  <td><strong>{fw.framework} {fw.version}</strong></td>
                  <td class="mono">{fw.binary_path}</td>
                  <td class="mono">{fw.lib_paths?.length ? fw.lib_paths.join(', ') : t('none')}</td>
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
                      <span class="badge">{t('supportedParamCount', { count })}</span>
                      {unknowns.length > 0 && <span class="badge warning">
                        {t('unknownFlagCount', { count: unknowns.length })}
                      </span>}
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

                {expanded && <tr>
                  <td colSpan={6}><ParamTable framework={fw} /></td>
                </tr>}
              </Fragment>;
            })}
          </tbody>
        </table>
      </div>)}
    </section>

    <DiscoverFrameworks frameworks={frameworks} listReady={loadState === 'loaded'} reload={loadFrameworks} />
    <div class="grid c2">
      <FrameworkDirectory />
      <form class="card stack-sm" onSubmit={e => void handleRegister(e)} aria-label={t('registerFrameworkTitle')}>
        <div class="section-head">
          <h2>{t('registerFrameworkTitle')}</h2>
        </div>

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

        {registerError && <div class="banner critical stack-sm" role="alert">
          <pre class="log-pre">{registerError}</pre>
          <div>{t('registerLibPathHint')}</div>
        </div>}

        <div class="row">
          <button type="submit" class="btn primary" disabled={registerBusy}>
            {registerBusy ? t('registering') : t('registerSubmit')}
          </button>
        </div>
      </form>
    </div>
    <FrameworkDownloads frameworkIds={frameworkIds} onRegistered={loadFrameworks} />
  </main>;
}

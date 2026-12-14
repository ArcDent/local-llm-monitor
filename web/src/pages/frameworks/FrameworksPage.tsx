import { Fragment } from 'preact';
import { useCallback, useEffect, useState } from 'preact/hooks';
import { api, ApiError } from '../../api/client';
import type { FrameworkVersion, RefreshDiff } from '../../api/types';
import { session } from '../../auth/session';
import { t } from '../../i18n';

function parsePathList(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map(item => item.trim())
    .filter(Boolean);
}

export function FrameworksPage() {
  const [frameworks, setFrameworks] = useState<FrameworkVersion[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [binaryPath, setBinaryPath] = useState('');
  const [libPathsText, setLibPathsText] = useState('');
  const [registerBusy, setRegisterBusy] = useState(false);
  const [registerError, setRegisterError] = useState('');

  const [busyId, setBusyId] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [refreshDiff, setRefreshDiff] = useState<RefreshDiff | null>(null);

  const isRemote = session.value?.scope === 'remote';

  const loadFrameworks = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await api.frameworks();
      setFrameworks(res.frameworks ?? []);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadFrameworks();
  }, [loadFrameworks]);

  async function handleRegister(e: Event) {
    e.preventDefault();
    if (isRemote) return;
    const trimmed = binaryPath.trim();
    if (!trimmed) {
      setRegisterError(t('registerBinaryRequired'));
      return;
    }
    setRegisterBusy(true);
    setRegisterError('');
    setError('');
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
    if (isRemote) return;
    setBusyId(fw.id);
    setError('');
    setNotice('');
    try {
      const diff = await api.refreshFramework(fw.id);
      setRefreshDiff(diff);
      await loadFrameworks();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setBusyId('');
    }
  }

  async function handleDelete(fw: FrameworkVersion) {
    if (isRemote) return;
    setBusyId(fw.id);
    setError('');
    setNotice('');
    try {
      await api.deleteFramework(fw.id);
      setNotice(t('frameworkDeleted'));
      if (expandedId === fw.id) setExpandedId(null);
      if (refreshDiff?.version.id === fw.id) setRefreshDiff(null);
      await loadFrameworks();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('requestFailed'));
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
        <button type="button" class="btn" onClick={() => void loadFrameworks()} disabled={loading}>
          {t('refresh')}
        </button>
      </div>
    </header>

    {isRemote && <div class="banner warning" role="note">{t('frameworksRemoteReadonly')}</div>}
    {error && <div class="banner critical" role="alert">{error}</div>}
    {notice && <div class="banner good" role="status">{notice}</div>}

    <form class="card stack-sm" onSubmit={e => void handleRegister(e)} aria-label={t('registerFrameworkTitle')}>
      <div class="section-head">
        <h2>{t('registerFrameworkTitle')}</h2>
        {isRemote && <span class="badge">{t('localOnlyBadge')}</span>}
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
            disabled={isRemote || registerBusy}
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
            disabled={isRemote || registerBusy}
            onInput={e => setLibPathsText(e.currentTarget.value)}
          />
        </div>
      </div>

      {registerError && <div class="banner critical stack-sm" role="alert">
        <pre class="log-pre">{registerError}</pre>
        <div>{t('registerLibPathHint')}</div>
      </div>}

      <div class="row">
        <button type="submit" class="btn primary" disabled={isRemote || registerBusy}>
          {registerBusy ? t('registering') : t('registerSubmit')}
        </button>
      </div>
    </form>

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
        {loading && <span class="muted">{t('loadingData')}</span>}
      </div>

      {!loading && !frameworks.length ? <p class="muted">{t('noFrameworks')}</p> : <div class="table-wrap">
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
              const capEntries = Object.entries(fw.capabilities ?? {}).sort(([a], [b]) => a.localeCompare(b));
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
                      <span class="badge">{t('supportedParamCount', { count: capEntries.length })}</span>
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
                        onClick={() => setExpandedId(expanded ? null : fw.id)}
                      >
                        {expanded ? t('hideParams') : t('viewParams')}
                      </button>
                      <button
                        type="button"
                        class="btn sm"
                        disabled={isRemote || isBusy}
                        onClick={() => void handleRefresh(fw)}
                      >
                        {t('refreshProbe')}
                      </button>
                      <button
                        type="button"
                        class="btn sm danger"
                        disabled={isRemote || isBusy}
                        onClick={() => void handleDelete(fw)}
                      >
                        {t('deleteFramework')}
                      </button>
                    </div>
                  </td>
                </tr>

                {expanded && <tr>
                  <td colSpan={6}>
                    <div class="stack-sm" style={{ padding: '8px 4px' }}>
                      {unknowns.length > 0 && <div class="stack-sm">
                        <h3>{t('unknownFlagsSection')}</h3>
                        <div class="table-wrap">
                          <table class="tbl">
                            <thead>
                              <tr>
                                <th>{t('argFlag')}</th>
                                <th>{t('paramAccess')}</th>
                                <th>{t('paramDesc')}</th>
                              </tr>
                            </thead>
                            <tbody>
                              {unknowns.map(u => <tr key={u.flag}>
                                <td class="mono">{u.flag}</td>
                                <td><span class="badge warning">{t('unknownFlagBadge')}</span></td>
                                <td>{u.description || t('unknownFlagRemoteForbidden')}</td>
                              </tr>)}
                            </tbody>
                          </table>
                        </div>
                      </div>}

                      <div class="stack-sm">
                        <h3>{t('knownParamsSection')}</h3>
                        {!capEntries.length ? <p class="muted">{t('none')}</p> : <div class="table-wrap">
                          <table class="tbl">
                            <thead>
                              <tr>
                                <th>{t('argFlag')}</th>
                                <th>{t('paramType')}</th>
                                <th>{t('paramAccess')}</th>
                                <th>{t('paramDesc')}</th>
                              </tr>
                            </thead>
                            <tbody>
                              {capEntries.map(([flag, def]) => <tr key={flag}>
                                <td class="mono">{flag}</td>
                                <td class="mono">{def.value_type}</td>
                                <td>
                                  <div class="row">
                                    {def.protected && <span class="badge">{t('paramProtected')}</span>}
                                    {def.repeatable && <span class="badge info">{t('repeatableBadge')}</span>}
                                    <span class={`badge ${def.remote_editable ? 'good' : ''}`}>
                                      {def.remote_editable ? t('paramRemoteEditable') : t('localOnlyBadge')}
                                    </span>
                                  </div>
                                </td>
                                <td>{def.description || t('none')}</td>
                              </tr>)}
                            </tbody>
                          </table>
                        </div>}
                      </div>
                    </div>
                  </td>
                </tr>}
              </Fragment>;
            })}
          </tbody>
        </table>
      </div>}
    </section>
  </main>;
}

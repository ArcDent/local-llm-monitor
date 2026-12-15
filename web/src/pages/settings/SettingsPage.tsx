import { useSignal } from '@preact/signals';
import { useCallback, useEffect, useState } from 'preact/hooks';
import { api, ApiError } from '../../api/client';
import type { HostSnapshot, RemoteConfig, RemoteStatus, Scope } from '../../api/types';
import { chartGroups } from '../../charts/catalog';
import { loadChartPreferences, saveChartPreferences } from '../../charts/preferences';
import { ModalFrame } from '../../components/ModalFrame';
import { session } from '../../auth/session';
import { t } from '../../i18n';
import { HardwareSection } from './HardwareSection';

function formatRemoteStatus(status: string): { label: string; cls: string } {
  switch (status) {
    case 'listening': return { label: t('remoteStatusListening'), cls: 'good' };
    case 'waiting_for_address': return { label: t('remoteStatusWaiting'), cls: 'warning' };
    case 'error': return { label: t('remoteStatusError'), cls: 'critical' };
    default: return { label: t('remoteStatusDisabled'), cls: '' };
  }
}

function normalizeHosts(hosts: string[]): string[] {
  return [...new Set(hosts.map(host => host.trim().toLowerCase()).filter(Boolean))].sort();
}

function ChartSettings() {
  const [hidden, setHidden] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  async function sync(changes?: string[]) {
    setBusy(true);
    setSaved(false);
    setError('');
    try {
      const result = await (changes ? saveChartPreferences(changes) : loadChartPreferences());
      setHidden(result.hidden);
      setSaved(Boolean(changes));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => { void sync(); }, []);

  function edit(next: string[]) {
    setHidden(next);
    setSaved(false);
    setError('');
  }

  return <section class="card stack-sm" aria-label={t('chartSettings')}>
    <div class="section-head">
      <h2>{t('chartSettings')}</h2>
      <button class="btn sm" disabled={busy || !hidden} onClick={() => edit([])}>{t('selectAllCharts')}</button>
    </div>
    {error && <div class="banner critical row" role="alert">{error}
      {!hidden && <button class="btn" onClick={() => void sync()}>{t('retry')}</button>}
    </div>}
    {hidden ? <>
      <div class="chart-settings">
        {chartGroups.map(({ title, charts }) => <fieldset key={title} class="stack-sm" disabled={busy}>
          <legend>{t(title)}</legend>
          {charts.map(({ id, label }) => <label key={id} class="checkbox-row">
            <input type="checkbox" checked={!hidden.includes(id)} onChange={e =>
              edit(e.currentTarget.checked ? hidden.filter(key => key !== id) : [...hidden, id])} />
            {t(label)}
          </label>)}
        </fieldset>)}
      </div>
      <div class="row">
        <button class="btn primary" disabled={busy} onClick={() => void sync(hidden)}>{t(busy ? 'saving' : 'saveCharts')}</button>
        {saved && <span role="status" class="badge good">{t('chartsSaved')}</span>}
      </div>
    </> : busy && <span class="muted">{t('loadingData')}</span>}
  </section>;
}

export function SettingsPage() {
  const [host, setHost] = useState<HostSnapshot | null>(null);
  const [remote, setRemote] = useState<RemoteStatus | null>(null);
  const [reprobing, setReprobing] = useState(false);
  const [error, setError] = useState('');

  const [enabled, setEnabled] = useState(false);
  const [listen, setListen] = useState('');
  const [allowedHosts, setAllowedHosts] = useState('');
  const [tlsCert, setTlsCert] = useState('');
  const [tlsKey, setTlsKey] = useState('');
  const pendingRemote = useSignal<RemoteConfig | null>(null);
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [remoteError, setRemoteError] = useState('');
  const [remoteNotice, setRemoteNotice] = useState('');

  const confirmReset = useSignal<Scope | null>(null);
  const [resetBusy, setResetBusy] = useState(false);
  const [resetError, setResetError] = useState('');
  const [resetNotice, setResetNotice] = useState('');

  const scope = session.value?.scope ?? 'remote';
  const isRemote = scope === 'remote';

  function syncRemoteForm(status: RemoteStatus) {
    setRemote(status);
    setEnabled(status.config.enabled);
    setListen(status.config.listen);
    setAllowedHosts((status.config.allowed_hosts ?? []).join('\n'));
    setTlsCert(status.config.tls_cert);
    setTlsKey(status.config.tls_key);
  }

  const loadAll = useCallback(async () => {
    setError('');
    try {
      const [hostSnap, remoteSnap] = await Promise.all([api.host(), api.remote()]);
      setHost(hostSnap);
      syncRemoteForm(remoteSnap);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('requestFailed'));
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  async function handleReprobe() {
    setReprobing(true);
    setError('');
    try {
      const updated = await api.reprobe();
      setHost(updated);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setReprobing(false);
    }
  }

  function handleSaveRemote(e: Event) {
    e.preventDefault();
    if (!remote || remoteBusy || pendingRemote.value || confirmReset.value) return;
    const hosts = normalizeHosts(allowedHosts.split(/[\n,]+/));
    const body: RemoteConfig = {
      enabled,
      listen: listen.trim(),
      allowed_hosts: hosts.length ? hosts : null,
      tls_cert: tlsCert.trim(),
      tls_key: tlsKey.trim(),
    };
    setRemoteError('');
    setRemoteNotice('');
    const saved = remote.config;
    const changed = saved.enabled !== body.enabled || saved.listen !== body.listen ||
      saved.tls_cert !== body.tls_cert || saved.tls_key !== body.tls_key ||
      normalizeHosts(saved.allowed_hosts ?? []).join('\n') !== hosts.join('\n');
    if (!changed) {
      setRemoteNotice(t('remoteUnchanged'));
    } else if (isRemote) {
      pendingRemote.value = body;
    } else {
      void saveRemote(body);
    }
  }

  function confirmRemote() {
    if (!pendingRemote.value || remoteBusy) return;
    void saveRemote(pendingRemote.value);
  }

  async function saveRemote(body: RemoteConfig) {
    setRemoteBusy(true);
    try {
      const updated = await api.setRemote(body);
      syncRemoteForm(updated);
      setRemoteNotice(t('remoteSaved'));
    } catch (err) {
      setRemoteError(isRemote && err instanceof ApiError && err.code === 'network_error'
        ? t('remoteDisconnected') : err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      pendingRemote.value = null;
      setRemoteBusy(false);
    }
  }

  function requestReset(target: Scope) {
    if (!pendingRemote.value && !confirmReset.value) confirmReset.value = target;
  }

  async function handleConfirmReset() {
    if (!confirmReset.value || resetBusy) return;
    const target = confirmReset.value;
    setResetBusy(true);
    setResetError('');
    setResetNotice('');
    try {
      await api.resetToken(target);
      confirmReset.value = null;
      setResetNotice(target === 'local' ? t('tokenResetLocalSuccess') : t('tokenResetRemoteSuccess'));
    } catch (err) {
      confirmReset.value = null;
      setResetError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setResetBusy(false);
    }
  }

  const runtimeBadge = formatRemoteStatus(remote?.status ?? 'disabled');

  return <main class="wrap stack" aria-label={t('settingsTitle')}>
    <header class="page-head">
      <h1>{t('settingsTitle')}</h1>
      <span class={`badge ${isRemote ? 'warning' : 'good'}`}>
        {t('currentSessionScopeLabel', { scope: isRemote ? t('scopeRemote') : t('scopeLocal') })}
      </span>
    </header>

    {error && <div class="banner critical" role="alert">{error}</div>}

    <HardwareSection host={host} reprobing={reprobing} onReprobe={() => void handleReprobe()} />

    <ChartSettings />

    <form class="card stack-sm" onSubmit={handleSaveRemote} aria-label={t('remoteConfigTitle')}>
      <div class="section-head">
        <div class="row">
          <h2>{t('remoteConfigTitle')}</h2>
          <span class={`badge ${runtimeBadge.cls}`}>{t('remoteRuntimeStatus')}: {runtimeBadge.label}</span>
        </div>
      </div>

      <p class="muted">{t('remoteTlsHint')}</p>

      <label class="checkbox-row">
        <input
          type="checkbox"
          checked={enabled}
          disabled={!remote || remoteBusy}
          onChange={e => setEnabled(e.currentTarget.checked)}
        />
        <span>{t('remoteEnableLabel')}</span>
      </label>

      <div class="grid c2">
        <div class="field">
          <label for="remote-listen">{t('remoteListenLabel')}</label>
          <input
            id="remote-listen"
            class="input mono"
            type="text"
            value={listen}
            placeholder={t('remoteListenPlaceholder')}
            disabled={!remote || remoteBusy}
            onInput={e => setListen(e.currentTarget.value)}
          />
        </div>
        <div class="field">
          <label for="remote-allowed-hosts">{t('remoteAllowedHostsLabel')}</label>
          <textarea
            id="remote-allowed-hosts"
            class="textarea"
            value={allowedHosts}
            placeholder={t('remoteAllowedHostsPlaceholder')}
            disabled={!remote || remoteBusy}
            onInput={e => setAllowedHosts(e.currentTarget.value)}
          />
        </div>
        <div class="field">
          <label for="remote-tls-cert">{t('remoteTlsCertLabel')}</label>
          <input
            id="remote-tls-cert"
            class="input mono"
            type="text"
            value={tlsCert}
            disabled={!remote || remoteBusy}
            onInput={e => setTlsCert(e.currentTarget.value)}
          />
        </div>
        <div class="field">
          <label for="remote-tls-key">{t('remoteTlsKeyLabel')}</label>
          <input
            id="remote-tls-key"
            class="input mono"
            type="text"
            value={tlsKey}
            disabled={!remote || remoteBusy}
            onInput={e => setTlsKey(e.currentTarget.value)}
          />
        </div>
      </div>

      {remoteError && <div class="banner critical" role="alert">{remoteError}</div>}
      {remoteNotice && <div class="banner good" role="status">{remoteNotice}</div>}

      <div class="row">
        <button type="submit" class="btn primary" disabled={!remote || remoteBusy || !!confirmReset.value}>
          {remoteBusy ? t('saving') : t('save')}
        </button>
      </div>
    </form>

    <section class="card stack-sm" aria-label={t('tokenResetTitle')}>
      <div class="section-head">
        <h2>{t('tokenResetTitle')}</h2>
      </div>
      <p class="muted">{t('tokenResetHint')}</p>
      {resetError && <div class="banner critical" role="alert">{resetError}</div>}
      {resetNotice && <div class="banner good" role="status">{resetNotice}</div>}
      <div class="row">
        <button
          type="button"
          class="btn danger"
          disabled={resetBusy || !!pendingRemote.value}
          onClick={() => requestReset('local')}
        >
          {t('resetLocalToken')}
        </button>
        <button
          type="button"
          class="btn danger"
          disabled={resetBusy || !!pendingRemote.value}
          onClick={() => requestReset('remote')}
        >
          {t('resetRemoteToken')}
        </button>
      </div>
    </section>

    <ModalFrame open={Boolean(pendingRemote.value)} label={t('remoteConfirmTitle')}>
      {pendingRemote.value && <>
        <h2>{t('remoteConfirmTitle')}</h2>
        <p>{t('remoteConfirmBody')}</p>
        <code class="mono">{pendingRemote.value.enabled ? pendingRemote.value.listen : t('remoteDisable')}</code>
        <div class="modal-actions">
          <button type="button" class="btn" disabled={remoteBusy} onClick={() => { pendingRemote.value = null; }}>{t('cancel')}</button>
          <button type="button" class="btn danger" disabled={remoteBusy} onClick={confirmRemote}>{t('confirm')}</button>
        </div>
      </>}
    </ModalFrame>

    <ModalFrame
      open={Boolean(confirmReset.value)}
      label={confirmReset.value === 'local' ? t('confirmResetLocalTitle') : t('confirmResetRemoteTitle')}
    >
      {confirmReset.value && <>
        <h2>{confirmReset.value === 'local' ? t('confirmResetLocalTitle') : t('confirmResetRemoteTitle')}</h2>
        <p>{confirmReset.value === 'local' ? t('confirmResetLocalBody') : t('confirmResetRemoteBody')}</p>
        <div class="modal-actions">
          <button type="button" class="btn" onClick={() => { confirmReset.value = null; }} disabled={resetBusy}>
            {t('cancel')}
          </button>
          <button type="button" class="btn danger" onClick={() => void handleConfirmReset()} disabled={resetBusy}>
            {t('confirm')}
          </button>
        </div>
      </>}
    </ModalFrame>
  </main>;
}

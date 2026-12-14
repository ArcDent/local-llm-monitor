import { useCallback, useEffect, useState } from 'preact/hooks';
import { api, ApiError } from '../../api/client';
import type { HostSnapshot, RemoteConfig, RemoteStatus, Scope } from '../../api/types';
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

function parseHosts(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map(item => item.trim())
    .filter(Boolean);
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
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [remoteError, setRemoteError] = useState('');
  const [remoteNotice, setRemoteNotice] = useState('');

  const [confirmReset, setConfirmReset] = useState<Scope | null>(null);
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

  async function handleSaveRemote(e: Event) {
    e.preventDefault();
    if (isRemote) return;
    setRemoteBusy(true);
    setRemoteError('');
    setRemoteNotice('');
    try {
      const hosts = parseHosts(allowedHosts);
      const body: RemoteConfig = {
        enabled,
        listen: listen.trim(),
        allowed_hosts: hosts.length ? hosts : null,
        tls_cert: tlsCert.trim(),
        tls_key: tlsKey.trim(),
      };
      const updated = await api.setRemote(body);
      syncRemoteForm(updated);
      setRemoteNotice(t('remoteSaved'));
    } catch (err) {
      setRemoteError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setRemoteBusy(false);
    }
  }

  async function handleConfirmReset() {
    if (!confirmReset || isRemote) return;
    const target = confirmReset;
    setResetBusy(true);
    setResetError('');
    setResetNotice('');
    try {
      await api.resetToken(target);
      setConfirmReset(null);
      setResetNotice(target === 'local' ? t('tokenResetLocalSuccess') : t('tokenResetRemoteSuccess'));
    } catch (err) {
      setConfirmReset(null);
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

    <form class="card stack-sm" onSubmit={e => void handleSaveRemote(e)} aria-label={t('remoteConfigTitle')}>
      <div class="section-head">
        <div class="row">
          <h2>{t('remoteConfigTitle')}</h2>
          <span class={`badge ${runtimeBadge.cls}`}>{t('remoteRuntimeStatus')}: {runtimeBadge.label}</span>
        </div>
        {isRemote && <span class="badge">{t('localOnlyBadge')}</span>}
      </div>

      {isRemote && <div class="banner warning" role="note">{t('settingsLocalOnly')}</div>}
      <p class="muted">{t('remoteTlsHint')}</p>

      <label class="checkbox-row">
        <input
          type="checkbox"
          checked={enabled}
          disabled={isRemote || remoteBusy}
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
            disabled={isRemote || remoteBusy}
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
            disabled={isRemote || remoteBusy}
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
            disabled={isRemote || remoteBusy}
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
            disabled={isRemote || remoteBusy}
            onInput={e => setTlsKey(e.currentTarget.value)}
          />
        </div>
      </div>

      {remoteError && <div class="banner critical" role="alert">{remoteError}</div>}
      {remoteNotice && <div class="banner good" role="status">{remoteNotice}</div>}

      <div class="row">
        <button type="submit" class="btn primary" disabled={isRemote || remoteBusy}>
          {remoteBusy ? t('saving') : t('save')}
        </button>
      </div>
    </form>

    <section class="card stack-sm" aria-label={t('tokenResetTitle')}>
      <div class="section-head">
        <h2>{t('tokenResetTitle')}</h2>
        {isRemote && <span class="badge">{t('localOnlyBadge')}</span>}
      </div>
      <p class="muted">{t('tokenResetHint')}</p>
      {resetError && <div class="banner critical" role="alert">{resetError}</div>}
      {resetNotice && <div class="banner good" role="status">{resetNotice}</div>}
      <div class="row">
        <button
          type="button"
          class="btn danger"
          disabled={isRemote || resetBusy}
          onClick={() => setConfirmReset('local')}
        >
          {t('resetLocalToken')}
        </button>
        <button
          type="button"
          class="btn danger"
          disabled={isRemote || resetBusy}
          onClick={() => setConfirmReset('remote')}
        >
          {t('resetRemoteToken')}
        </button>
      </div>
    </section>

    {confirmReset && <div class="modal-backdrop">
      <div
        class="modal"
        role="dialog"
        aria-modal="true"
        aria-label={confirmReset === 'local' ? t('confirmResetLocalTitle') : t('confirmResetRemoteTitle')}
      >
        <h2>{confirmReset === 'local' ? t('confirmResetLocalTitle') : t('confirmResetRemoteTitle')}</h2>
        <p>{confirmReset === 'local' ? t('confirmResetLocalBody') : t('confirmResetRemoteBody')}</p>
        <div class="modal-actions">
          <button type="button" class="btn" onClick={() => setConfirmReset(null)} disabled={resetBusy}>
            {t('cancel')}
          </button>
          <button type="button" class="btn danger" onClick={() => void handleConfirmReset()} disabled={resetBusy}>
            {t('confirm')}
          </button>
        </div>
      </div>
    </div>}
  </main>;
}

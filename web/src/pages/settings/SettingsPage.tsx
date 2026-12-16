import { useSignal } from '@preact/signals';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { api, ApiError } from '../../api/client';
import type {
  GPUPreferencesState,
  HostSnapshot,
  RemoteConfig,
  RemoteStatus,
  Scope,
  UpdateGPUPreferenceRequest,
} from '../../api/types';
import { chartGroups } from '../../charts/catalog';
import { loadChartPreferences, saveChartPreferences } from '../../charts/preferences';
import { HelpTip } from '../../components/HelpTip';
import { ModalFrame } from '../../components/ModalFrame';
import { session } from '../../auth/session';
import { t } from '../../i18n';
import { HardwareSection } from './HardwareSection';

export interface SettingsPageProps {
  onNavigate?: (path: string) => void;
}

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

const HOST_POLL_INTERVAL_MS = 4000;
const HOST_LIVE_STALE_MS = 6000;
const HOST_STALE_CHECK_MS = 1000;

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function applyGpuPrefsToHost(host: HostSnapshot, prefs: GPUPreferencesState): HostSnapshot {
  if ((host.prefs_revision ?? 0) > prefs.revision) return host;
  const gpus = (host.GPUs ?? []).map(gpu => {
    const pref = gpu.StableID ? prefs.items?.[gpu.StableID] : undefined;
    if (!pref) return gpu;
    return {
      ...gpu,
      note: pref.note,
      monitored: pref.monitored,
      process_filter: pref.process_filter,
    };
  });
  const totalCount = gpus.filter(g => g.Vendor === 'NVIDIA' && g.TelemetrySupported).length;
  const monitoredGpus = gpus.filter(g => g.Vendor === 'NVIDIA' && g.TelemetrySupported && g.monitored !== false);
  const monitoredVram = monitoredGpus.reduce((sum, g) => sum + g.TotalVRAMBytes, 0);
  const nextScope = totalCount > 0
    ? {
      state: monitoredGpus.length === 0
        ? ('all_unmonitored' as const)
        : host.gpu_scope?.state === 'unavailable'
          ? ('unavailable' as const)
          : ('ok' as const),
      monitored_count: monitoredGpus.length,
      total_count: totalCount,
      monitored_vram_bytes: monitoredVram,
      scope_changed_at: prefs.changed_at || host.gpu_scope?.scope_changed_at,
    }
    : host.gpu_scope;
  return {
    ...host,
    GPUs: host.GPUs ? gpus : null,
    prefs_revision: Math.max(host.prefs_revision ?? 0, prefs.revision),
    gpu_scope: nextScope,
  };
}

function CopyCmd({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  function handleCopy() {
    void navigator.clipboard?.writeText(command).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    }).catch(() => {});
  }
  return <div class="help-cmd-row">
    <code class="mono">{command}</code>
    <button type="button" class="btn sm" onClick={handleCopy}>{t(copied ? 'copied' : 'copyCmd')}</button>
  </div>;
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

export function SettingsPage({ onNavigate }: SettingsPageProps = {}) {
  const [host, setHost] = useState<HostSnapshot | null>(null);
  const [remote, setRemote] = useState<RemoteStatus | null>(null);
  const [reprobing, setReprobing] = useState(false);
  const [clientLiveStale, setClientLiveStale] = useState(false);
  const [error, setError] = useState('');
  const latestPrefsRef = useRef<GPUPreferencesState | null>(null);
  const hostFetchedAtRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const reprobingRef = useRef(false);
  const inFlightHostCountRef = useRef(0);
  const hostReqSeqRef = useRef(0);
  const hostAppliedSeqRef = useRef(0);
  reprobingRef.current = reprobing;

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

  const acceptHost = useCallback((nextHost: HostSnapshot) => {
    const prefs = latestPrefsRef.current;
    const merged = prefs ? applyGpuPrefsToHost(nextHost, prefs) : nextHost;
    if (merged.live_stale) {
      hostFetchedAtRef.current = null;
      setClientLiveStale(true);
    } else {
      hostFetchedAtRef.current = nowMs();
      setClientLiveStale(false);
    }
    setHost(merged);
  }, []);

  const commitHost = useCallback((seq: number, nextHost: HostSnapshot) => {
    if (!mountedRef.current || seq < hostAppliedSeqRef.current) return;
    hostAppliedSeqRef.current = seq;
    acceptHost(nextHost);
  }, [acceptHost]);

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
    const seq = ++hostReqSeqRef.current;
    inFlightHostCountRef.current += 1;
    try {
      const [hostSnap, remoteSnap] = await Promise.all([api.host(), api.remote()]);
      if (!mountedRef.current) return;
      commitHost(seq, hostSnap);
      syncRemoteForm(remoteSnap);
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof ApiError ? err.message : t('requestFailed'));
      }
    } finally {
      inFlightHostCountRef.current = Math.max(0, inFlightHostCountRef.current - 1);
    }
  }, [commitHost]);

  useEffect(() => {
    mountedRef.current = true;
    void loadAll();
    return () => {
      mountedRef.current = false;
    };
  }, [loadAll]);

  useEffect(() => {
    let pollTimer: number | undefined;
    let staleTimer: number | undefined;
    let disposed = false;

    const syncStale = () => {
      const fetchedAt = hostFetchedAtRef.current;
      if (fetchedAt === null) return;
      if (nowMs() - fetchedAt >= HOST_LIVE_STALE_MS) {
        setClientLiveStale(true);
      }
    };

    const stopTimers = () => {
      if (pollTimer !== undefined) {
        window.clearInterval(pollTimer);
        pollTimer = undefined;
      }
      if (staleTimer !== undefined) {
        window.clearInterval(staleTimer);
        staleTimer = undefined;
      }
    };

    const silentRefresh = async () => {
      if (disposed || document.visibilityState === 'hidden') return;
      if (reprobingRef.current || inFlightHostCountRef.current > 0) return;
      const seq = ++hostReqSeqRef.current;
      inFlightHostCountRef.current += 1;
      try {
        const next = await api.host();
        if (!disposed) commitHost(seq, next);
      } catch {
        // Keep static hardware info visible; local 6s expiry handles stale marking.
      } finally {
        inFlightHostCountRef.current = Math.max(0, inFlightHostCountRef.current - 1);
      }
    };

    const startTimers = () => {
      stopTimers();
      if (disposed || document.visibilityState === 'hidden') return;
      syncStale();
      pollTimer = window.setInterval(() => { void silentRefresh(); }, HOST_POLL_INTERVAL_MS);
      staleTimer = window.setInterval(syncStale, HOST_STALE_CHECK_MS);
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        stopTimers();
      } else {
        syncStale();
        startTimers();
        void silentRefresh();
      }
    };

    startTimers();
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      disposed = true;
      stopTimers();
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [commitHost]);

  async function refreshHost() {
    const seq = ++hostReqSeqRef.current;
    inFlightHostCountRef.current += 1;
    try {
      const next = await api.host();
      commitHost(seq, next);
    } finally {
      inFlightHostCountRef.current = Math.max(0, inFlightHostCountRef.current - 1);
    }
  }

  async function handleUpdateGpu(req: UpdateGPUPreferenceRequest) {
    const prefs = await api.updateGpuPreference(req);
    latestPrefsRef.current = prefs;
    setHost(prev => (prev ? applyGpuPrefsToHost(prev, prefs) : prev));
    const seq = ++hostReqSeqRef.current;
    inFlightHostCountRef.current += 1;
    try {
      const next = await api.host();
      commitHost(seq, next);
    } catch {
      // Keep the already-merged preference state if live host refresh fails transiently.
    } finally {
      inFlightHostCountRef.current = Math.max(0, inFlightHostCountRef.current - 1);
    }
  }

  async function handleInstanceAction(instanceId: string, action: 'start' | 'stop' | 'restart') {
    await api[action](instanceId);
    await refreshHost();
  }

  async function handleReprobe() {
    setReprobing(true);
    reprobingRef.current = true;
    setError('');
    const seq = ++hostReqSeqRef.current;
    try {
      const updated = await api.reprobe();
      commitHost(seq, updated);
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof ApiError ? err.message : t('requestFailed'));
      }
    } finally {
      reprobingRef.current = false;
      if (mountedRef.current) setReprobing(false);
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
    </header>

    {error && <div class="banner critical" role="alert">{error}</div>}

    <HardwareSection
      host={host}
      liveStale={Boolean(host?.live_stale) || clientLiveStale}
      reprobing={reprobing}
      onReprobe={() => void handleReprobe()}
      onRefreshHost={refreshHost}
      onUpdateGpu={handleUpdateGpu}
      onInstanceAction={handleInstanceAction}
      onNavigate={onNavigate}
    />

    <ChartSettings />

    <form class="card stack-sm" onSubmit={handleSaveRemote} aria-label={t('remoteConfigTitle')}>
      <div class="section-head">
        <div class="row">
          <h2>{t('remoteConfigTitle')}</h2>
          <HelpTip label={t('remoteHelpLabel')} mode="dialog" title={t('remoteConfigTitle')}>
            <div class="stack-sm">
              <div>{t('remoteTlsHint')}</div>
              <CopyCmd command="local-llm-monitor open" />
              <CopyCmd command="local-llm-monitor remote enable --listen <IP:端口>" />
            </div>
          </HelpTip>
          <span class={`badge ${runtimeBadge.cls}`}>{t('remoteRuntimeStatus')}: {runtimeBadge.label}</span>
        </div>
      </div>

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
        <div class="row">
          <h2>{t('tokenResetTitle')}</h2>
          <HelpTip label={t('tokenResetHelpLabel')} mode="dialog" title={t('tokenResetTitle')}>
            <div class="stack-sm">
              <div>{t('tokenViewCmdHint')}</div>
              <CopyCmd command="local-llm-monitor open" />
              <CopyCmd command="local-llm-monitor local reset-token" />
              <CopyCmd command="local-llm-monitor remote reset-token" />
            </div>
          </HelpTip>
        </div>
      </div>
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

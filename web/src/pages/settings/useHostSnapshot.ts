import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { api, ApiError } from '../../api/client';
import type { GPUPreferencesState, HostSnapshot, UpdateGPUPreferenceRequest } from '../../api/types';
import { t } from '../../i18n';

const HOST_POLL_INTERVAL_MS = 4000;
const HOST_LIVE_STALE_MS = 6000;
const HOST_STALE_CHECK_MS = 1000;

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function applyGpuPrefsToHost(host: HostSnapshot, prefs: GPUPreferencesState): HostSnapshot {
  if ((host.prefs_revision ?? 0) >= prefs.revision) return host;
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
  const totalCount = gpus.length;
  const monitoredGpus = gpus.filter(g => g.monitored !== false);
  const supportedMonitoredGpus = monitoredGpus.filter(g => g.TelemetrySupported);
  const incomplete = monitoredGpus.some(g => !g.TelemetrySupported && g.Vendor !== 'AMD');
  const monitoredVram = incomplete
    ? 0
    : supportedMonitoredGpus.reduce((sum, g) => sum + g.TotalVRAMBytes, 0);
  const nextState = incomplete
    ? ('unavailable' as const)
    : supportedMonitoredGpus.length > 0
      ? (host.gpu_scope?.state === 'unavailable' ? ('unavailable' as const) : ('ok' as const))
      : totalCount > 0 && monitoredGpus.length === 0
        ? ('all_unmonitored' as const)
        : ('unavailable' as const);
  const preservedScopeChangedAt = host.gpu_scope?.scope_changed_at;
  const nextPrefsChangedAt = prefs.changed_at || host.gpu_scope?.prefs_changed_at;
  const nextScope = totalCount > 0
    ? {
      ...host.gpu_scope,
      state: nextState,
      monitored_count: monitoredGpus.length,
      supported_monitored_count: supportedMonitoredGpus.length,
      total_count: totalCount,
      monitored_vram_bytes: monitoredVram,
      ...(nextPrefsChangedAt !== undefined ? { prefs_changed_at: nextPrefsChangedAt } : {}),
      ...(preservedScopeChangedAt !== undefined ? { scope_changed_at: preservedScopeChangedAt } : {}),
    }
    : host.gpu_scope
      ? {
        ...host.gpu_scope,
        ...(nextPrefsChangedAt !== undefined ? { prefs_changed_at: nextPrefsChangedAt } : {}),
        ...(preservedScopeChangedAt !== undefined ? { scope_changed_at: preservedScopeChangedAt } : {}),
      }
      : undefined;
  return {
    ...host,
    GPUs: host.GPUs ? gpus : null,
    prefs_revision: prefs.revision,
    gpu_scope: nextScope,
  };
}

/** 本机快照：页面可见时每 4 秒读一次，超过 6 秒没有新数据就标为过期。 */
export function useHostSnapshot() {
  const [host, setHost] = useState<HostSnapshot | null>(null);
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

  const load = useCallback(async () => {
    setError('');
    const seq = ++hostReqSeqRef.current;
    inFlightHostCountRef.current += 1;
    try {
      const next = await api.host();
      if (mountedRef.current) commitHost(seq, next);
    } catch (err) {
      if (mountedRef.current) setError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      inFlightHostCountRef.current = Math.max(0, inFlightHostCountRef.current - 1);
    }
  }, [commitHost]);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => { mountedRef.current = false; };
  }, [load]);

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
    if (action === 'start') {
      await api.start(instanceId, { async: true });
    } else {
      await api[action](instanceId);
    }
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
      return true;
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof ApiError ? err.message : t('requestFailed'));
      }
      return false;
    } finally {
      reprobingRef.current = false;
      if (mountedRef.current) setReprobing(false);
    }
  }

  return {
    host, error, reprobing, liveStale: Boolean(host?.live_stale) || clientLiveStale,
    load, refreshHost, updateGpu: handleUpdateGpu, instanceAction: handleInstanceAction, reprobe: handleReprobe,
  };
}
export type HostState = ReturnType<typeof useHostSnapshot>;

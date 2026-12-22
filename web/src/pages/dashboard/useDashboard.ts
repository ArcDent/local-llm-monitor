import { useSignal } from '@preact/signals';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { api } from '../../api/client';
import { labelOf } from '../../api/label';
import type { GPUScope, HostSnapshot, InstanceInfo, LatencyPoint, MetricKey, MetricSeries, RangeResponse, TelemetryEvent, TimeRange } from '../../api/types';
import { connectTelemetryStream, requestKey, sessionReady, type StreamStatus } from '../../auth/session';
import { isLive } from '../../charts';
import { hiddenCharts, loadChartPreferences } from '../../charts/preferences';
import { historyIDs, type DashboardData } from './model';

const key = (m: MetricKey) => `${m.ObjectType}/${m.ObjectID}/${m.Metric}`;
const MAX_HOST_RETRIES = 5;
const HOST_RETRY_MS = 1500;
const UNAVAILABLE_REFRESH_THROTTLE_MS = 1000;

type UnavailableKind = 'disconnected' | 'unavailable';

function unavailableKind(reason: string): UnavailableKind {
  return /连接断开|disconnect/i.test(reason) ? 'disconnected' : 'unavailable';
}

function unavailableFromInstances(instances: InstanceInfo[]): Map<string, UnavailableKind> {
  const map = new Map<string, UnavailableKind>();
  for (const { instance, status } of instances) {
    if (status.State === 'disconnected' || status.State === 'unavailable') {
      map.set(instance.ID, status.State);
    }
  }
  return map;
}

function hasUnavailableSnapshot(event: TelemetryEvent): boolean {
  return event.Unavailable != null
    || event.Metrics != null
    || event.Requests != null
    || (event.GPUScope == null && event.GPUScopeChangedAt == null && event.Latency == null);
}

function unavailableFromEvent(event: TelemetryEvent): Map<string, UnavailableKind> {
  const map = new Map<string, UnavailableKind>();
  for (const [id, reason] of Object.entries(event.Unavailable ?? {})) {
    if (reason) map.set(id, unavailableKind(reason));
  }
  return map;
}

function unavailableMapsEqual(a: Map<string, UnavailableKind>, b: Map<string, UnavailableKind>): boolean {
  if (a.size !== b.size) return false;
  for (const [id, kind] of a) {
    if (b.get(id) !== kind) return false;
  }
  return true;
}

const MINUTE_MS = 60000;
const minuteStart = (ts: number) => Math.floor(ts / MINUTE_MS) * MINUTE_MS;

function eventScopeCut(event: TelemetryEvent): number {
  if (event.GPUScopeChangedAt && event.GPUScopeChangedAt > 0) return event.GPUScopeChangedAt;
  if (event.GPUScope?.scope_changed_at && event.GPUScope.scope_changed_at > 0) return event.GPUScope.scope_changed_at;
  return 0;
}

function mergeGPUScope(prev?: GPUScope, incoming?: GPUScope, eventChangedAt?: number): GPUScope | undefined {
  const cutAt = (incoming?.scope_changed_at && incoming.scope_changed_at > 0 ? incoming.scope_changed_at : 0)
    || (eventChangedAt && eventChangedAt > 0 ? eventChangedAt : 0);
  if (incoming) {
    if (incoming.state) {
      return cutAt > 0 && !incoming.scope_changed_at ? { ...incoming, scope_changed_at: cutAt } : incoming;
    }
    if (!prev?.state) return undefined;
    return cutAt > 0 ? { ...prev, scope_changed_at: cutAt } : prev;
  }
  if (cutAt > 0 && prev?.state) {
    return { ...prev, scope_changed_at: cutAt };
  }
  return prev?.state ? prev : undefined;
}

function mergeScopeChanges(history: RangeResponse, event: TelemetryEvent, start: number, end: number): number[] | undefined {
  const cutAt = eventScopeCut(event);
  const hasHistoryList = Array.isArray(history.GPUScopeChanges);
  const hasAny =
    hasHistoryList ||
    Boolean(history.GPUScopeChangedAt) ||
    Boolean(cutAt);
  if (!hasAny) return undefined;
  const seen = new Set<number>();
  const add = (ts?: number) => {
    if (ts && ts >= start && ts < end) seen.add(ts);
  };
  if (hasHistoryList) {
    for (const ts of history.GPUScopeChanges!) add(ts);
  } else {
    add(history.GPUScopeChangedAt);
  }
  add(cutAt);
  return [...seen].sort((a, b) => a - b);
}

function isHostUnready(host: HostSnapshot): boolean {
  return host.Ready === false || !host.ProbedAt || host.ProbedAt.startsWith('0001-');
}

function gpuScopeChanged(prev?: GPUScope, next?: GPUScope, eventChangedAt?: number): boolean {
  if (!next) {
    return Boolean(eventChangedAt && eventChangedAt > 0 && eventChangedAt !== (prev?.scope_changed_at ?? 0));
  }
  if (!next.state) {
    const cutAt = (next.scope_changed_at && next.scope_changed_at > 0 ? next.scope_changed_at : 0)
      || (eventChangedAt && eventChangedAt > 0 ? eventChangedAt : 0);
    return cutAt > 0 && cutAt !== (prev?.scope_changed_at ?? 0);
  }
  if (!prev || !prev.state) return true;
  return (
    prev.state !== next.state ||
    prev.monitored_count !== next.monitored_count ||
    (prev.supported_monitored_count ?? 0) !== (next.supported_monitored_count ?? 0) ||
    prev.monitored_vram_bytes !== next.monitored_vram_bytes ||
    (prev.prefs_changed_at ?? 0) !== (next.prefs_changed_at ?? 0) ||
    (prev.scope_changed_at ?? 0) !== (next.scope_changed_at ?? 0)
  );
}

function mergeLatency(
  existing: LatencyPoint[] | null | undefined,
  incoming: LatencyPoint[] | null | undefined,
  start: number,
): LatencyPoint[] | null {
  if (!existing && !incoming?.length) return null;
  const byKey = new Map<string, LatencyPoint>();
  const upsert = (p: LatencyPoint) => {
    if (p.TS < start) return;
    const alignedTS = minuteStart(p.TS);
    const point = alignedTS >= start && alignedTS !== p.TS ? { ...p, TS: alignedTS } : p;
    byKey.set(`${p.InstanceID}\0${alignedTS}`, point);
  };
  for (const p of existing ?? []) upsert(p);
  for (const p of incoming ?? []) upsert(p);
  const merged = [...byKey.values()];
  merged.sort((a, b) => (a.InstanceID < b.InstanceID ? -1 : a.InstanceID > b.InstanceID ? 1 : a.TS - b.TS));
  return merged;
}

function append(history: RangeResponse, event: TelemetryEvent): RangeResponse {
  const end = Math.max(event.TS + 1, history.EndTS);
  const start = end - (history.EndTS - history.StartTS);
  const pending = new Map(event.Metrics?.map(m => [key(m), m]));
  const series: MetricSeries[] = [];
  for (const column of history.Series ?? []) {
    const m = pending.get(key(column));
    pending.delete(key(column));
    const points = column.Points.filter(p => p.TS >= start);
    if (event.Metrics?.length || column.ObjectType === 'instance' && event.Unavailable?.[column.ObjectID]) {
      const value = m && !m.Missing ? m.Value : null;
      points.push({ TS: event.TS, Value: value, Missing: value === null, Max: value });
    }
    if (points.length) series.push({ ...column, Points: points });
  }
  for (const { ObjectType, ObjectID, Metric, Value, Missing } of pending.values()) {
    series.push({ ObjectType, ObjectID, Metric, Points: [{ TS: event.TS, Value, Missing, Max: Value }] });
  }
  const requests = history.Requests?.filter(r => r.FinishedTS >= start) ?? [];
  if (event.Requests?.length) {
    const seen = new Set(requests.map(requestKey));
    for (const r of event.Requests) if (r.FinishedTS >= start && !seen.has(requestKey(r))) requests.push(r);
    requests.sort((a, b) => a.FinishedTS - b.FinishedTS);
  }
  // The scheduler sends the full set, including an empty object after recovery.
  const latencyUnavailable = event.LatencyUnavailable == null ? history.LatencyUnavailable : { ...event.LatencyUnavailable };
  const gpuScope = mergeGPUScope(history.GPUScope, event.GPUScope, event.GPUScopeChangedAt);
  const gpuScopeChanges = mergeScopeChanges(history, event, start, end);
  const cutAt = eventScopeCut(event);
  const gpuScopeChangedAt = gpuScopeChanges
    ? gpuScopeChanges.at(-1)
    : (cutAt || history.GPUScopeChangedAt);
  const next: RangeResponse = {
    ...history,
    StartTS: start,
    EndTS: end,
    Series: series,
    Requests: requests,
    Latency: mergeLatency(history.Latency, event.Latency, start),
    LatencyUnavailable: latencyUnavailable,
  };
  if (gpuScope !== undefined) next.GPUScope = gpuScope;
  else delete next.GPUScope;
  if (gpuScopeChanges !== undefined) next.GPUScopeChanges = gpuScopeChanges;
  if (gpuScopeChangedAt !== undefined) next.GPUScopeChangedAt = gpuScopeChangedAt;
  else delete next.GPUScopeChangedAt;
  return next;
}

export function useDashboard(range: TimeRange) {
  const data = useSignal<DashboardData | null>(null);
  const status = useSignal<StreamStatus>('connecting');
  useEffect(() => {
    void sessionReady.then(loadChartPreferences).catch(() => { /* Keep the last known selection. */ });
  }, []);
  const [failed, setFailed] = useState(false);
  const [retry, reload] = useState(0);
  const rangeGen = useRef(0);
  const latestIssuedSeq = useRef(0);
  const latestAppliedSeq = useRef(0);

  async function runInstancesRefresh(markUnavailableOnError: boolean) {
    const gen = rangeGen.current;
    const seq = ++latestIssuedSeq.current;
    try {
      const { instances } = await api.instances();
      if (gen !== rangeGen.current || seq <= latestAppliedSeq.current) return;
      latestAppliedSeq.current = seq;
      const current = data.peek();
      if (current) data.value = { ...current, instances };
    } catch (err) {
      if (
        gen === rangeGen.current &&
        seq === latestIssuedSeq.current &&
        seq > latestAppliedSeq.current
      ) {
        // Advance applied seq even on failure so an older in-flight response cannot overwrite later state.
        latestAppliedSeq.current = seq;
        if (markUnavailableOnError) {
          const latest = data.peek();
          if (latest) {
            data.value = {
              ...latest,
              instances: latest.instances.map(i => ({
                ...i,
                status: { ...i.status, State: 'unavailable' },
              })),
            };
          }
          return;
        }
      }
      if (!markUnavailableOnError) throw err;
    }
  }

  useLayoutEffect(() => {
    const gen = rangeGen.current;
    const stale = () => gen !== rangeGen.current;
    let disconnect: (() => void) | undefined;
    let hostTimer: number | undefined;
    let refreshTimer: number | undefined;
    function scheduleHostRetry(attempt: number) {
      if (stale() || attempt >= MAX_HOST_RETRIES) return;
      hostTimer = window.setTimeout(async () => {
        if (stale()) return;
        try {
          const nextHost = await api.host();
          if (stale()) return;
          const current = data.peek();
          if (current && current.range === range) {
            data.value = { ...current, host: nextHost };
          }
          if (isHostUnready(nextHost)) {
            scheduleHostRetry(attempt + 1);
          }
        } catch {
          if (!stale()) scheduleHostRetry(attempt + 1);
        }
      }, HOST_RETRY_MS);
    }
    setFailed(false);
    status.value = 'connecting';
    async function load() {
      await sessionReady;
      if (stale()) return;
      const width = Math.min(1360, window.innerWidth);
      const seq = ++latestIssuedSeq.current;
      const [history, { instances }, { frameworks }, host] = await Promise.all([
        api.range(range, Math.round(width > 1000 ? width / 2 : width)), api.instances(), api.frameworks(), api.host(),
      ]);
      if (stale()) return;
      const names = new Map(instances.map(({ instance }) => [instance.ID, labelOf(instance)]));
      const archived = [...historyIDs(history)].filter(id => !names.has(id));
      // The list omits deleted instances, but detail retains their original names.
      const details = await Promise.allSettled(archived.map(api.instance));
      if (stale()) return;
      for (const result of details) if (result.status === 'fulfilled') {
        const { instance } = result.value;
        names.set(instance.ID, labelOf(instance));
      }
      // A start or stop can refresh the visible table while history is still loading.
      let nextInstances = instances;
      if (seq > latestAppliedSeq.current) {
        latestAppliedSeq.current = seq;
      } else {
        nextInstances = data.peek()?.instances ?? instances;
      }
      data.value = { range, history, initialEndTS: history.EndTS, instances: nextInstances, names, frameworks: frameworks ?? [], host };
      if (isHostUnready(host)) scheduleHostRetry(0);
      let lastRefresh = history.EndTS;
      let refreshing = false;
      let refreshPending = false;
      let lastUnavailableRefreshTS = -Infinity;
      let prevUnavailable = unavailableFromInstances(nextInstances);
      let hostRefreshing = false;
      let hostRefreshPending = false;
      function startInstancesRefresh(eventTS: number, fromUnavailable = false) {
        if (stale()) return;
        if (refreshTimer !== undefined) {
          window.clearTimeout(refreshTimer);
          refreshTimer = undefined;
        }
        if (fromUnavailable) lastUnavailableRefreshTS = eventTS;
        refreshing = true;
        void runInstancesRefresh(true).finally(() => {
          if (!stale()) {
            lastRefresh = data.peek()?.history.EndTS ?? eventTS;
          }
          refreshing = false;
          if (!stale() && refreshPending) {
            refreshPending = false;
            startInstancesRefresh(data.peek()?.history.EndTS ?? eventTS, true);
          }
        });
      }
      function scheduleUnavailableRefresh(eventTS: number) {
        if (stale()) return;
        if (refreshing) {
          refreshPending = true;
          return;
        }
        const elapsed = eventTS - lastUnavailableRefreshTS;
        if (elapsed >= UNAVAILABLE_REFRESH_THROTTLE_MS) {
          startInstancesRefresh(eventTS, true);
          return;
        }
        if (refreshTimer === undefined) {
          const delay = Math.max(100, UNAVAILABLE_REFRESH_THROTTLE_MS - Math.max(0, elapsed));
          refreshTimer = window.setTimeout(() => {
            refreshTimer = undefined;
            if (stale()) return;
            if (refreshing) {
              refreshPending = true;
              return;
            }
            startInstancesRefresh(data.peek()?.history.EndTS ?? eventTS, true);
          }, delay);
        }
      }
      function refreshHostForScope() {
        if (stale()) return;
        if (hostRefreshing) {
          hostRefreshPending = true;
          return;
        }
        hostRefreshing = true;
        void api.host().then(nextHost => {
          if (stale()) return;
          const latest = data.peek();
          if (latest && latest.range === range) {
            data.value = { ...latest, host: nextHost };
          }
        }).catch(() => {
          // Keep existing host snapshot on transient error.
        }).finally(() => {
          hostRefreshing = false;
          if (!stale() && hostRefreshPending) {
            hostRefreshPending = false;
            refreshHostForScope();
          }
        });
      }
      if (isLive(range)) disconnect = connectTelemetryStream(history.EndTS - 1,
        event => {
          const current = data.peek();
          if (stale() || !current) return;
          const currentScope = current.history.GPUScope?.state
            ? current.history.GPUScope
            : current.host.gpu_scope?.state
              ? current.host.gpu_scope
              : undefined;
          const scopeChanged = gpuScopeChanged(currentScope, event.GPUScope, event.GPUScopeChangedAt);
          let unavailableChanged = false;
          if (hasUnavailableSnapshot(event)) {
            const nextUnavailable = unavailableFromEvent(event);
            if (!unavailableMapsEqual(prevUnavailable, nextUnavailable)) {
              unavailableChanged = true;
              prevUnavailable = nextUnavailable;
            }
          }
          data.value = { ...current, history: append(current.history, event) };
          if (scopeChanged) refreshHostForScope();
          // Status is not in the stream. Refresh promptly (throttled) on disconnect/recovery transitions.
          if (unavailableChanged) {
            scheduleUnavailableRefresh(event.TS);
          } else if (!refreshing && event.TS - lastRefresh >= 15000) {
            startInstancesRefresh(event.TS);
          }
        }, state => { if (!stale()) status.value = state; });
    }
    load().catch(() => { if (!stale()) setFailed(true); });
    return () => { rangeGen.current++; window.clearTimeout(hostTimer); window.clearTimeout(refreshTimer); disconnect?.(); };
  }, [range, retry]);
  function refreshInstances() {
    return runInstancesRefresh(false);
  }
  return { data, status, hiddenCharts: hiddenCharts.value, failed, refreshInstances, retry: () => reload(n => n + 1) };
}

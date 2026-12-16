import { useSignal } from '@preact/signals';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { api } from '../../api/client';
import type { GPUScope, HostSnapshot, MetricKey, MetricSeries, RangeResponse, TelemetryEvent, TimeRange } from '../../api/types';
import { connectTelemetryStream, requestKey, sessionReady, type StreamStatus } from '../../auth/session';
import { isLive } from '../../charts';
import { hiddenCharts, loadChartPreferences } from '../../charts/preferences';
import { historyIDs, type DashboardData } from './model';

const key = (m: MetricKey) => `${m.ObjectType}/${m.ObjectID}/${m.Metric}`;
const MAX_HOST_RETRIES = 5;
const HOST_RETRY_MS = 1500;

function isHostUnready(host: HostSnapshot): boolean {
  return host.Ready === false || !host.ProbedAt || host.ProbedAt.startsWith('0001-');
}

function gpuScopeChanged(prev?: GPUScope, next?: GPUScope): boolean {
  if (!next) return false;
  if (!prev) return true;
  return (
    prev.state !== next.state ||
    prev.monitored_count !== next.monitored_count ||
    prev.monitored_vram_bytes !== next.monitored_vram_bytes ||
    (prev.scope_changed_at ?? 0) !== (next.scope_changed_at ?? 0)
  );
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
  const gpuScope = event.GPUScope ?? history.GPUScope;
  const gpuScopeChangedAt = event.GPUScope?.scope_changed_at || history.GPUScopeChangedAt;
  return { ...history, StartTS: start, EndTS: end, Series: series, Requests: requests,
    Latency: history.Latency?.filter(p => p.TS >= start) ?? null,
    LatencyUnavailable: latencyUnavailable,
    ...(gpuScope !== undefined ? { GPUScope: gpuScope } : {}),
    ...(gpuScopeChangedAt !== undefined ? { GPUScopeChangedAt: gpuScopeChangedAt } : {}) };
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
      const names = new Map(instances.map(({ instance }) => [instance.ID, instance.Config.Name]));
      const archived = [...historyIDs(history)].filter(id => !names.has(id));
      // The list omits deleted instances, but detail retains their original names.
      const details = await Promise.allSettled(archived.map(api.instance));
      if (stale()) return;
      for (const result of details) if (result.status === 'fulfilled') {
        const { instance } = result.value;
        names.set(instance.ID, instance.Config.Name);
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
      let hostRefreshing = false;
      let hostRefreshPending = false;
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
          const scopeChanged = gpuScopeChanged(current.history.GPUScope ?? current.host.gpu_scope, event.GPUScope);
          data.value = { ...current, history: append(current.history, event) };
          if (scopeChanged) refreshHostForScope();
          // Status is not in the stream. Coalesce bursts of backfilled events.
          if (!refreshing && event.TS - lastRefresh >= 15000) {
            refreshing = true;
            void runInstancesRefresh(true).finally(() => {
              if (!stale()) {
                lastRefresh = data.peek()?.history.EndTS ?? event.TS;
              }
              refreshing = false;
            });
          }
        }, state => { if (!stale()) status.value = state; });
    }
    load().catch(() => { if (!stale()) setFailed(true); });
    return () => { rangeGen.current++; window.clearTimeout(hostTimer); disconnect?.(); };
  }, [range, retry]);
  function refreshInstances() {
    return runInstancesRefresh(false);
  }
  return { data, status, hiddenCharts: hiddenCharts.value, failed, refreshInstances, retry: () => reload(n => n + 1) };
}

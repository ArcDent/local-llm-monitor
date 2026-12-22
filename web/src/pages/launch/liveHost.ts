import { useEffect, useRef, useState } from 'preact/hooks';
import { api } from '../../api/client';
import type { HostSnapshot, PerGPUAllocation } from '../../api/types';

/*
 * 推荐和估算只对算它们时的空闲显存、可用内存成立。页面开着时每 3 秒看一次读数：没变就沿用结论，变了才重算。
 * 推荐会跑 llama-fit-params，本身要占显存，所以不能定时重跑。
 */
const POLL_MS = 3000;
const VRAM_STEP = 256 * 2 ** 20, RAM_STEP = 2 ** 30;

/** active 为真且页面可见时轮询本机读数，读不到时保留上一次的。 */
export function useLiveHost(active: boolean): HostSnapshot | null {
  const [host, setHost] = useState<HostSnapshot | null>(null);
  useEffect(() => {
    if (!active) return;
    let over = false, timer = 0;
    const next = () => { timer = window.setTimeout(look, POLL_MS); };
    const look = async () => {
      window.clearTimeout(timer);
      if (document.hidden) return;
      try {
        const now = await api.host();
        if (!over) setHost(now);
      } catch { /* 读不到就等结论自己过期，下一次再试。 */ }
      if (!over) next();
    };
    const shown = () => { if (!document.hidden) void look(); };
    document.addEventListener('visibilitychange', shown);
    // 结论里没有当时的可用内存，马上读一次作为比较的起点。
    void look();
    return () => { over = true; window.clearTimeout(timer); document.removeEventListener('visibilitychange', shown); };
  }, [active]);
  return host;
}

interface Verdict { /** 结论到哪一刻仍然成立，毫秒。 */ until: number | undefined; changed: boolean }
interface Source { snapshot_ts: number; snapshot_stale?: boolean }

/** 拿最新读数核对一份结论。显卡读数对不上号时不下判断，结论照常过期。 */
export function useVerdict(source: Source | null, cards: PerGPUAllocation[], host: HostSnapshot | null): Verdict {
  const memory = useRef<{ source: Source; bytes: number } | null>(null), kept = useRef<{ source: Source; until: number } | null>(null);
  if (!source) return { until: undefined, changed: false };
  const until = kept.current?.source === source ? kept.current.until : source.snapshot_ts;
  const ts = host?.live_updated_at ?? 0;
  if (!host || host.live_stale || source.snapshot_stale || !cards.length || ts <= until) return { until, changed: false };
  if (memory.current?.source !== source) memory.current = { source, bytes: host.Memory.AvailableBytes };
  let same = Math.abs(host.Memory.AvailableBytes - memory.current.bytes) < RAM_STEP;
  for (const card of cards) {
    const now = host.GPUs?.find(gpu => (gpu.StableID || String(gpu.Index)) === (card.stable_id || String(card.index)));
    if (!now?.TelemetrySupported) return { until, changed: false };
    same &&= Math.abs(now.FreeVRAMBytes - card.free_vram_bytes) < VRAM_STEP;
  }
  if (!same) return { until, changed: true };
  kept.current = { source, until: ts };
  return { until: ts, changed: false };
}

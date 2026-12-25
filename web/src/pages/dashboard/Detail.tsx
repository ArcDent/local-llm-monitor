import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { api } from '../../api/client';
import { labelOf } from '../../api/label';
import type { ResourceBreakdown, ResourceUsage } from '../../api/types';
import { formatSample, isLive, timeLabel } from '../../charts';
import { t, type MessageKey } from '../../i18n';
import { animate, clamp, still } from '../../motion/core';
import { failureOf } from './alerts';
import { count, cores, degree, gb, ms, percent, rate, tok, watt } from './format';
import { groupByID, metricOf, plotOf, readingOf, summaryOf, type MetricID } from './metrics';
import { GB, latest, type DashboardData, type Model } from './model';

/* 悬停明细。带 data-tip 的元素都能弹出，内容在这里按种类拼。整页只有一块浮层，配色和页面相反。 */

interface Line { label: string; value: string; color?: string; share?: number; sub?: string }
interface Detail { title: string; color?: string; value: string; unit?: string; note?: string; rows: Line[]; logs?: string }
/** 图表正在显示的数据。定格后停在 at 那一刻，data 和 model 仍是实时的。 */
interface Chart { data: DashboardData; model: Model; at: number | null }
interface Context { data: DashboardData; model: Model; parts?: ResourceBreakdown; partsFailed: boolean; chart: Chart }

const ARGS: Record<string, MessageKey> = {
  '--ctx-size': 'context', '-c': 'context', '--context-length': 'context', '--max-model-len': 'context', '--max-context': 'context', '--ctx': 'context', '--context': 'context', '--parallel': 'parallel', '-np': 'parallel',
  '--tp-size': 'tensorParallel', '--tensor-parallel-size': 'tensorParallel', '--n-gpu-layers': 'layers', '-ngl': 'layers', '--gpu-layers': 'layers',
};

/** 权重、KV 缓存和其他开销。按累计值取整，三项相加正好等于实测总量。 */
function splitOf({ MeasuredBytes: measured, Weights, KV }: ResourceUsage): string {
  if (measured === null) return '';
  const cents = (bytes: number) => Math.round(bytes * 100 / GB), all = cents(measured);
  if (!Weights.Estimated && !KV.Estimated && !Weights.Bytes && !KV.Bytes) return `${t('estimateUnavailable')} · ${t('overhead')} ${all / 100}`;
  const weights = cents(Weights.Bytes), both = cents(Weights.Bytes + KV.Bytes);
  return [`${t('weights')} ${formatSample({ value: weights / 100, estimated: Weights.Estimated })}`, `${t('cache')} ${formatSample({ value: (both - weights) / 100, estimated: KV.Estimated })}`, `${t('overhead')} ${(all - both) / 100}`].join(' · ');
}

function resourceDetail(kind: 'vram' | 'memory', { model, parts: info, partsFailed }: Context): Detail {
  const ram = kind === 'memory', scope = info?.GPUScope ?? model.gpuScope, title = t(kind);
  if (!ram && scope?.state === 'all_unmonitored') return { title, value: t('heroAllUnmonitored'), note: t('gpuScopeAllUnmonitoredHint'), rows: [] };
  if (!ram && scope?.state === 'unavailable') return { title, value: t('heroUnavailable'), note: model.gpuScopeChangedInWindow ? t('gpuScopeChangedBadge') : '', rows: [] };
  const used = ram ? model.memoryUsed : model.vramUsed, capacity = model[kind];
  const head = { title, value: used === null ? t('unavailable') : `${used.toFixed(1)} / ${+capacity.toFixed(1)}`, unit: used === null ? '' : 'GB' };
  if (!info) return { ...head, note: t(partsFailed ? 'partsFailed' : 'loadingData'), rows: model.parts[kind].map(s => ({ label: s.name, color: s.id === 'other' ? undefined : s.color, value: gb(latest(s)), share: (latest(s) ?? 0) / Math.max(1, capacity) })) };
  const size = (bytes: number | null) => (bytes === null ? t('unavailable') : `${+(bytes / GB).toFixed(2)} GB`), share = (bytes: number | null) => (bytes ?? 0) / GB / Math.max(1, capacity);
  const list = info.Instances ?? [], colors = model.breakdownColors(list.map(i => i.InstanceID)), mem = info.Memory;
  const other = ram ? info.OtherMemoryBytes : info.OtherVRAMBytes, free = ram ? info.FreeMemoryBytes : info.FreeVRAMBytes;
  return { ...head, note: [t('noteEstimate'), !ram && model.gpuScopeChangedInWindow && t('gpuScopeChangedBadge')].filter(Boolean).join('。'), rows: [
    ...list.map((item): Line => { const usage = ram ? item.Memory : item.VRAM; return { label: model.names.get(item.InstanceID) ?? item.InstanceID, color: colors.get(item.InstanceID), value: size(usage.MeasuredBytes), share: share(usage.MeasuredBytes), sub: splitOf(usage) }; }),
    { label: t('other'), value: size(other), share: share(other) },
    ...(ram ? [{ label: t('available'), value: size(mem.AvailableBytes) }, { label: t('cached'), value: size(mem.CachedBytes) }] : []),
    { label: t('free'), value: size(free), share: share(free) },
    ...(ram ? [{ label: 'swap', value: `${+(mem.SwapUsedBytes / GB).toFixed(2)} / ${size(mem.SwapTotalBytes)}` }] : []),
  ] };
}

function instanceDetail(id: string, { data, model }: Context): Detail | null {
  const item = data.instances.find(i => i.instance.ID === id);
  if (!item) return null;
  const { instance: { Config: cfg }, status } = item, running = status.State === 'running', version = data.frameworks.find(f => f.id === cfg.FrameworkVersionID);
  const rows: Line[] = [], value = (metric: string) => latest(model.find(id, metric)), speed = model.speed(id);
  if (running) {
    const first = data.history.LatencyUnavailable?.[id] ? null : readingOf(model.ttft.filter(s => s.id === id), null), gap = readingOf(model.itl.filter(s => s.id === id), null);
    const kv = model.find(id, 'kv_ratio'), step = model.itl.find(s => s.id === id)?.scopeTag;
    rows.push(
      { label: t('speed'), value: speed ? rate(speed.value) : t(isLive(data.range) && (value('requests_processing') ?? 0) > 0 ? 'waitingForRequest' : 'noGeneration'),
        sub: speed ? t(speed.source, { time: timeLabel(speed.ts, data.range), end: speed.source === 'speedInterval' ? timeLabel(speed.end, data.range) : '' }) : undefined },
      { label: t('prompt'), value: rate(value('prompt_throughput')) },
      { label: t('requests'), value: `${count(value('requests_processing'))} / ${count(value('requests_queued'))}` },
      { label: t('ttft'), value: first ? `${first.lowerBound ? '≥' : ''}${ms(first.value)}` : t('unavailable'), sub: first?.noQueue ? t('noQueue') : undefined },
      { label: t('itl'), value: gap ? `${gap.lowerBound ? '≥' : ''}${ms(gap.value)}` : t('unavailable'), sub: step },
      { label: t('kv'), value: percent(value('kv_ratio')), sub: kv?.scopeTag });
  }
  rows.push({ label: t('modelWeights'), value: cfg.ModelPath.split('/').at(-1) ?? '' }, { label: t('framework'), value: version ? `${version.framework} ${version.version}` : cfg.FrameworkVersionID },
    ...(item.model_ids?.length ? [{ label: t('modelIds'), value: item.model_ids[0], sub: item.model_ids.length > 1 ? t('modelIdsMore', { count: item.model_ids.length - 1 }) : undefined }] : []),
    { label: t('address'), value: `${cfg.ListenHost}:${cfg.ListenPort}` },
    { label: t('launchArgsSection'), value: [t(cfg.Autostart ? 'autostart' : 'manual'), ...(cfg.Args ?? []).filter(({ flag, value: v }) => ARGS[flag] && /^(-?\d+|\d+(\.\d+)?[kmgt]|auto)$/i.test(v ?? '')).map(({ flag, value: v }) => t(ARGS[flag], { value: v! }))].join(' · ') });
  return { title: labelOf(item.instance), color: model.colorOf(id), value: t(status.State), note: status.State === 'failed' ? failureOf(item) : status.State === 'disconnected' || status.State === 'unavailable' ? status.Reason : '', rows, logs: status.State === 'failed' ? status.TailLogs?.trim() : '' };
}

function detailOf({ tip, id = '', metric, ts }: DOMStringMap, ctx: Context): Detail | null {
  const { data, model, chart } = ctx, pinnedNote = chart.at === null ? '' : t('pinnedAt', { time: timeLabel(chart.at, chart.data.range) }), own = (key: string, from = model) => ({ label: from.names.get(key) ?? key, color: from.colorOf(key) });
  switch (tip) {
    case 'vram': case 'memory': return resourceDetail(tip, ctx);
    case 'instance': return instanceDetail(id, ctx);
    case 'total': {
      const { value, list, valid } = model.cover(id), { show, label, note } = metricOf(id as MetricID), sum = value ?? 0;
      return { title: t(id === 'generation_throughput' ? 'total' : label), value: show(value).replace(' tok/s', ''), unit: id.endsWith('throughput') ? 'tok/s' : t('count'),
        note: [t(note), valid < list.length && t('coverage', { valid, total: list.length })].filter(Boolean).join('。'), rows: list.map(item => ({ ...own(item.id), value: show(item.value), share: sum > 0 ? (item.value ?? 0) / sum : 0 })) };
    }
    case 'part': {
      const series = model.find(id, 'vram_bytes'), usage = ctx.parts?.Instances?.find(i => i.InstanceID === id)?.VRAM;
      return series ? { ...own(id), title: own(id).label, value: gb(latest(series)).replace(' GB', ''), unit: 'GB', note: t('noteEstimate'), rows: usage ? splitOf(usage).split(' · ').map(text => { const cut = text.lastIndexOf(' '); return { label: text.slice(0, cut), value: `${text.slice(cut + 1)} GB` }; }) : [] } : null;
    }
    case 'metric': {
      const { label, note, show } = metricOf(id as MetricID), plot = plotOf(id as MetricID, chart.model), { text, highest } = summaryOf(id as MetricID, chart.model, chart.at);
      return { title: t(label), value: text, unit: highest ? t('highest') : '', note: [t(note), id === 'generation_throughput' && t('noteStream'), pinnedNote].filter(Boolean).join('。'),
        rows: groupByID(plot.series).map(([key, list]) => { const p = readingOf(list, chart.at); return { label: list[0].name, color: key === 'other' ? undefined : list[0].color, value: `${p?.lowerBound ? '≥' : ''}${show(p?.value)}`, sub: list[0].scopeTag }; }) };
    }
    case 'point': {
      const series = (metric === 'ttft' ? chart.model.ttft : chart.model.itl).filter(s => s.id === id), at = Number(ts), read = (kind: string) => series.find(s => s.kind === kind)?.points.find(p => p.ts === at), text = (p?: { value: number | null; lowerBound?: boolean }) => `${p?.lowerBound ? '≥' : ''}${ms(p?.value)}`;
      const dot = read('scatter'), request = dot && chart.data.history.Requests?.find(r => r.InstanceID === id && r.FinishedTS === at), who = own(id, chart.model), head = { ...who, title: who.label }, scope = series[0]?.scopeTag;
      if (dot) return { ...head, value: text(dot), unit: t(metric as MessageKey), note: [dot.noQueue ? t('noQueue') : '', pinnedNote].filter(Boolean).join('。'), rows: [{ label: t('finishedAt'), value: timeLabel(at, chart.data.range) },
        ...(request ? [{ label: t('promptTokens'), value: tok(request.PromptTokens) }, { label: t('generatedTokens'), value: tok(request.PredictedTokens) }, { label: t(metric === 'ttft' ? 'itl' : 'ttft'), value: ms(metric === 'ttft' ? request.ITLMs : request.TTFTMs) }] : [])] };
      return { ...head, value: text(read('P50')), unit: 'P50', note: [scope ?? (read('P50')?.noQueue ? t('noQueue') : ''), pinnedNote].filter(Boolean).join('。'), rows: [{ label: 'P95', value: text(read('P95')) }, { label: t('time'), value: timeLabel(at, chart.data.range) }] };
    }
    case 'host': {
      const use = model.gpu('utilization_pct').map(s => ({ label: s.name, value: [percent(latest(s)), watt(latest(model.gpu('power_watts').find(o => o.id === s.id))), degree(latest(model.gpu('temperature_c').find(o => o.id === s.id)))].join('，') }));
      return { title: t('host'), value: `${model.running.length} / ${data.instances.length}`, unit: t('running'), note: t('noteHost'), rows: [...use, { label: 'CPU', value: cores(model.cover('cpu_pct').value) }] };
    }
    default: return null;
  }
}

function Sheaf({ share }: { share: number }) {
  const n = share > 0 ? Math.max(1, Math.round(share * 20)) : 0, W = 280 * Math.max(.04, Math.min(1, share));
  return <svg class="share" viewBox="0 0 280 14" preserveAspectRatio="none" aria-hidden="true">{Array.from({ length: n }, (_, i) => <path key={i} d={`M0 ${(7 + (i - (n - 1) / 2) * Math.min(3, 12 / n)).toFixed(1)}H${W.toFixed(1)}`} />)}</svg>;
}

/** 放在哪里：实例行里的内容避开整行，侧面放得下就放侧面，放不下再选上下。 */
function place(anchor: Element, box: HTMLElement) {
  const row = anchor.closest('.inst'), a = (row ?? anchor).getBoundingClientRect(), view = window.visualViewport, gap = 14;
  const left = (view?.offsetLeft ?? 0) + 12, top = (view?.offsetTop ?? 0) + 10, right = left + (view?.width || innerWidth) - 24, bottom = top + (view?.height || innerHeight) - 20;
  if (a.bottom < top || a.top > bottom || a.right < left || a.left > right) return null;
  box.style.maxWidth = `${right - left}px`;
  box.style.maxHeight = '';
  const w = box.offsetWidth, full = box.scrollHeight, above = a.top - top - gap, below = bottom - a.bottom - gap;
  const beside = a.left - left >= w + gap ? 'left' : right - a.right >= w + gap ? 'right' : null;
  if (beside && (row || Math.max(above, below) < full)) {
    box.style.maxHeight = `${bottom - top}px`;
    return { x: Math.round(beside === 'left' ? a.left - gap - w : a.right + gap), y: Math.round(clamp(a.top + (a.height - box.offsetHeight) / 2, top, Math.max(top, bottom - box.offsetHeight))) };
  }
  const down = below >= full || above < full && below >= above;
  box.style.maxHeight = `${Math.max(72, Math.floor(down ? below : above))}px`;
  return { x: Math.round(clamp(a.left + (a.width - w) / 2, left, Math.max(left, right - w))), y: Math.round(down ? a.bottom + gap : a.top - gap - box.offsetHeight) };
}

const OPEN_MS = 90, CLOSE_MS = 120;
export function DetailTip({ data, model, chart }: Pick<Context, 'data' | 'model' | 'chart'>) {
  const [anchor, setAnchor] = useState<HTMLElement | SVGElement | null>(null);
  const [parts, setParts] = useState<{ info?: ResourceBreakdown; failed: boolean }>({ failed: false });
  const box = useRef<HTMLDivElement>(null), now = useRef<Element | null>(null), last = useRef<{ x: number; y: number } | null>(null);
  now.current = anchor;

  useEffect(() => {
    let timer = 0, touched = 0;
    const find = (target: EventTarget | null) => (target instanceof Element ? target.closest<HTMLElement>('[data-tip]') : null);
    const later = (next: HTMLElement | null, wait: number) => { window.clearTimeout(timer); timer = window.setTimeout(() => setAnchor(next), wait); };
    const inside = (target: EventTarget | null) => target instanceof Node && Boolean(box.current?.contains(target));
    const recent = () => Date.now() - touched < 500;
    const over = (e: Event) => {
      if (recent()) return;
      if (inside(e.target)) { window.clearTimeout(timer); return; }
      const next = find(e.target);
      if (next === now.current) { window.clearTimeout(timer); return; }
      // 从一处移到另一处时立即换内容，第一次弹出稍等一下。
      later(next, next ? (now.current ? 0 : OPEN_MS) : CLOSE_MS);
    };
    const leave = (e: MouseEvent) => { if (!e.relatedTarget && !recent()) later(null, CLOSE_MS); };
    const focus = (e: FocusEvent) => { const next = find(e.target); if (next?.matches(':focus-visible') && next === e.target) { window.clearTimeout(timer); setAnchor(next); } };
    const blur = (e: FocusEvent) => { if (find(e.target) === now.current && !inside(e.relatedTarget)) later(null, CLOSE_MS); };
    const press = (e: PointerEvent) => {
      if (e.pointerType === 'touch') touched = Date.now();
      if (now.current && !now.current.contains(e.target as Node) && !inside(e.target)) { window.clearTimeout(timer); setAnchor(null); }
    };
    // 触屏点一下弹出。本身有操作的按钮和链接只做自己的事。
    const click = (e: MouseEvent) => { const next = find(e.target); if (recent() && next && !next.matches('button, a')) setAnchor(old => (old === next ? null : next)); };
    const key = (e: KeyboardEvent) => { if (e.key !== 'Escape' || !now.current) return; window.clearTimeout(timer); setAnchor(null); e.preventDefault(); e.stopImmediatePropagation(); };
    document.addEventListener('mouseover', over);
    document.addEventListener('mouseout', leave);
    document.addEventListener('focusin', focus);
    document.addEventListener('focusout', blur);
    document.addEventListener('pointerdown', press, true);
    document.addEventListener('click', click);
    window.addEventListener('keydown', key, true);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('mouseover', over);
      document.removeEventListener('mouseout', leave);
      document.removeEventListener('focusin', focus);
      document.removeEventListener('focusout', blur);
      document.removeEventListener('pointerdown', press, true);
      document.removeEventListener('click', click);
      window.removeEventListener('keydown', key, true);
    };
  }, []);

  const tip = anchor?.dataset.tip, needs = tip === 'vram' && model.gpuScope?.state !== 'all_unmonitored' || tip === 'memory' || tip === 'part';
  useEffect(() => {
    if (!anchor) { setParts({ failed: false }); return; }
    if (!needs || parts.info || parts.failed) return;
    let over = false;
    api.breakdown().then(info => { if (!over) setParts({ info, failed: false }); }, () => { if (!over) setParts({ failed: true }); });
    return () => { over = true; };
  }, [anchor, needs]);

  const detail = anchor?.isConnected ? detailOf(anchor.dataset, { data, model, chart, parts: parts.info, partsFailed: parts.failed }) : null;
  const sync = (moving: boolean) => {
    const el = box.current, at = el && anchor?.isConnected ? place(anchor, el) : null;
    if (!el) return;
    if (!at) { el.style.visibility = 'hidden'; return; }
    const near = moving && last.current && Math.hypot(at.x - last.current.x, at.y - last.current.y) <= 160;
    el.classList.toggle('moving', Boolean(near) && !still());
    el.style.visibility = '';
    el.style.transform = `translate(${at.x}px,${at.y}px)`;
    if (moving && !near) animate(el, [{ opacity: 0 }, { opacity: 1 }], { duration: 100, easing: 'ease-out' });
    last.current = at;
  };
  useLayoutEffect(() => {
    if (!anchor || !detail) { last.current = null; return; }
    anchor.setAttribute('aria-describedby', 'dash-panel');
    sync(true);
    const follow = () => sync(false);
    window.addEventListener('scroll', follow, { passive: true });
    window.addEventListener('resize', follow);
    return () => {
      anchor.removeAttribute('aria-describedby');
      window.removeEventListener('scroll', follow);
      window.removeEventListener('resize', follow);
    };
  }, [anchor, Boolean(detail)]);
  useLayoutEffect(() => { if (last.current) sync(false); });
  if (!detail) return null;
  const { title, color, value, unit, note, rows, logs } = detail;
  return <div ref={box} id="dash-panel" class="panel" role="tooltip" style={{ '--c': color ?? 'currentColor' }}>
    <h3>{color && <i />}{title}</h3><div class="pv">{value} {unit && <small>{unit}</small>}</div>{note && <p>{note}</p>}
    {rows.length > 0 && <dl>{rows.map((row, i) => <div key={`${row.label}-${i}`} style={{ '--c': row.color ?? color ?? 'currentColor' }}><dt>{row.label}</dt><dd>{row.value}</dd>
      {row.sub && <small class="sub-line">{row.sub}</small>}{row.share !== undefined && <Sheaf share={row.share} />}</div>)}</dl>}
    {logs && <pre>{logs}</pre>}</div>;
}

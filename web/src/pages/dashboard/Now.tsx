import type { ComponentChildren } from 'preact';
import { isLive, timeLabel, type Series } from '../../charts';
import { t, type MessageKey } from '../../i18n';
import type { Alert } from './alerts';
import { count, gb, span, tok } from './format';
import { latest, type DashboardData, type Model } from './model';

const FIGURES = [['prompt_throughput', 'prompt', tok], ['requests_processing', 'processingShort', count], ['requests_queued', 'queuedShort', count]] as const;

/** 四个读数都是 0 才算空闲，缺一个都不下结论。 */
function idleOf(model: Model, end: number): { text: string; before: string } | null {
  const covers = ['generation_throughput', ...FIGURES.map(([metric]) => metric)].map(model.cover);
  if (!model.running.length || covers.some(c => c.valid < c.list.length || c.value !== 0)) return null;
  const sum = new Map<number, number>();
  for (const s of model.all('generation_throughput')) for (const p of s.points) if (p.value) sum.set(p.ts, (sum.get(p.ts) ?? 0) + p.value);
  const busy = [...sum].sort(([a], [b]) => a - b), last = busy.at(-1);
  if (!last) return { text: t('idle'), before: '' };
  if (end - last[0] < 30_000) return null;
  return { text: t('idleFor', { span: span(end - last[0]) }), before: t('idleBefore', { rate: tok(Math.max(...busy.slice(-8).map(([, v]) => v))) }) };
}

interface Props { data: DashboardData; model: Model; alerts: Alert[]; focus: string | null; onFocus: (id: string) => void }

/** 现在：总吞吐、三个读数、显存和内存。 */
export function Now({ data, model, alerts, focus, onFocus }: Props) {
  const live = isLive(data.range), generation = model.cover('generation_throughput'), idle = live ? idleOf(model, data.history.EndTS) : null;
  // 已停止的实例不算进总量，也就不说它占多少。
  const own = (metric: string) => model.cover(metric).list.find(item => item.id === focus)?.value ?? null;
  const partial = (c: typeof generation) => c.valid > 0 && c.valid < c.list.length;
  const aside: [ComponentChildren, string] = idle ? [<b>{idle.text}</b>, idle.before] : generation.value === null ? [t('noData'), '']
    : ['tok/s', focus ? t('shareOf', { name: model.names.get(focus) ?? focus, value: tok(own('generation_throughput')) })
      : partial(generation) ? t('coverage', { valid: generation.valid, total: generation.list.length }) : live ? '' : t('asOf', { time: timeLabel(data.history.EndTS, data.range) })];
  const caps: { kind: 'vram' | 'memory'; used: number | null; total: number; state?: MessageKey }[] = [
    { kind: 'vram', used: model.vramUsed, total: model.vram, state: model.gpuScope?.state === 'all_unmonitored' ? 'heroAllUnmonitored' : model.gpuScope?.state === 'unavailable' ? 'heroUnavailable' : undefined },
    { kind: 'memory', used: model.memoryUsed, total: model.memory },
  ];
  return <section class="now" aria-label={t('nowLabel')}>
    <div class="figs">
      <div><span class="label">{t('total')}</span><div class="big" tabIndex={0} data-tip="total" data-id="generation_throughput"><span class="num">{tok(generation.value)}</span>
        <span class="aside"><span>{aside[0]}</span><span>{aside[1]}</span></span></div></div>
      {FIGURES.map(([metric, label, show]) => {
        const c = model.cover(metric);
        return <div key={metric} class={`mid${metric === 'requests_queued' && alerts.some(a => a.kind === 'queue') ? ' hot' : ''}`} tabIndex={0} data-tip="total" data-id={metric}>
          <span class="label">{t(label)}</span><span class="num">{show(c.value)}</span>
          <span class="of">{focus ? t('partOf', { value: show(own(metric)) }) : partial(c) ? t('coverageShort', { valid: c.valid, total: c.list.length }) : ''}</span></div>;
      })}</div>
    <div class="caps">{caps.map(({ kind, used, total, state }) => {
      const parts = model.parts[kind].map((s: Series) => ({ id: s.id, name: s.name, value: latest(s) })), read = parts.filter((p): p is typeof p & { value: number } => p.id !== 'other' && p.value !== null);
      const missing = model.running.filter(id => !read.some(p => p.id === id)).length;
      // 读不到的实例不画分段，它占的那部分算进「其他」。
      const rest = parts.find(p => p.id === 'other'), sum = read.reduce((n, p) => n + p.value, 0), other = Math.max(0, missing && used !== null ? used - sum : rest?.value ?? 0);
      // 长时间范围里各条曲线分别求平均，合计可能比已用量大，按比例缩回去。
      const fit = used !== null && sum + other > used ? used / (sum + other) : 1;
      const known = used !== null && total > 0;
      return <div key={kind} data-kind={kind}><div class="cap-head" tabIndex={0} data-tip={kind}><span class="label">{t(kind)}</span>
        <b>{known ? `${used.toFixed(1)} / ${+total.toFixed(1)} GB${missing ? ` · ${t('coverageShort', { valid: model.running.length - missing, total: model.running.length })}` : ''}` : t(state ?? 'unavailable')}</b>
        {kind === 'vram' && model.gpuScopeChangedInWindow && <span class="badge warn">{t('gpuScopeChangedBadge')}</span>}
        <strong>{known ? t('leftOver', { value: gb(Math.max(0, total - used)) }) : ''}</strong></div>
        <div class="track">{known && <>{read.map(part => <button key={part.id} type="button" class={`seg${focus && focus !== part.id ? ' dim' : ''}`} aria-label={t('segLabel', { name: part.name, value: gb(part.value) })} data-tip={kind === 'vram' ? 'part' : 'memory'} data-id={part.id}
            style={{ background: model.colorOf(part.id), flexGrow: Math.max(1e-4, part.value * fit) }} onClick={() => onFocus(part.id)} />)}
          {(rest || other > 0) && <span key="other" class={`other${focus ? ' dim' : ''}`} style={{ flexGrow: Math.max(1e-4, other * fit) }} />}
          <span key="free" class="free" style={{ flexGrow: Math.max(1e-4, total - used) }} /></>}</div></div>;
    })}</div>
  </section>;
}

import { useEffect, useMemo, useState } from 'preact/hooks';
import { api } from '../../api/client';
import type { RangeResponse } from '../../api/types';
import { assignInstanceColors } from '../../charts';
import { Ribbon } from '../../components/Strands';
import { t } from '../../i18n';
import { generationSpeed, historyIDs } from '../dashboard/model';

const REFRESH_MS = 30_000, BINS = 64;

/** 最近 15 分钟的生成吞吐和三个读数。刚创建的实例没有历史，整块不出现。 */
export function RecentFlow({ id, live }: { id: string; live: boolean }) {
  const [history, setHistory] = useState<RangeResponse | null>(null);
  useEffect(() => {
    let gone = false;
    const read = () => {
      if (document.hidden) return;
      api.range('15m', 300).then(next => { if (!gone) setHistory(next); }, () => { /* 读不到历史时不影响这个页面的其他部分。 */ });
    };
    read();
    const timer = live ? window.setInterval(read, REFRESH_MS) : 0;
    return () => { gone = true; window.clearInterval(timer); };
  }, [id, live]);

  const recent = useMemo(() => {
    const series = (metric: string) => history?.Series?.find(s => s.ObjectType === 'instance' && s.ObjectID === id && s.Metric === metric)?.Points ?? [];
    const points = series('generation_throughput');
    if (!history || !points.some(p => p.Value !== null)) return null;
    const bins = Array.from({ length: BINS }, () => ({ sum: 0, n: 0 })), span = Math.max(1, history.EndTS - history.StartTS);
    let sum = 0, n = 0;
    for (const p of points) {
      if (p.Value === null) continue;
      const bin = bins[Math.min(BINS - 1, Math.max(0, Math.floor((p.TS - history.StartTS) / span * BINS)))];
      bin.sum += p.Value; bin.n++; sum += p.Value; n++;
    }
    const speed = generationSpeed(id, { points: series('generation_speed').map(p => ({ ts: p.TS, value: p.Value })) }, { history, initialEndTS: history.EndTS });
    const latency = history.Latency?.filter(p => p.InstanceID === id && p.TTFTP50 !== null).at(-1);
    // llama.cpp 的短时段只有逐条请求，没有按分钟的分布。
    const request = history.Requests?.filter(r => r.InstanceID === id && r.TTFTMs !== null).at(-1);
    const late = request && (!latency || request.FinishedTS > latency.TS) ? { TTFTP50: request.TTFTMs, TTFTP50LowerBound: false, TTFTNoQueue: request.TTFTNoQueue } : latency;
    return {
      values: bins.map(bin => (bin.n ? bin.sum / bin.n : 0)), color: assignInstanceColors(historyIDs(history)).get(id) ?? 'var(--accent)',
      average: sum / n, speed: speed?.value ?? null, ttft: late?.TTFTP50 ?? null, atLeast: Boolean(late?.TTFTP50LowerBound), noQueue: Boolean(late?.TTFTNoQueue),
    };
  }, [history, id]);
  if (!recent) return null;

  const figure = (value: number) => (value >= 100 ? Math.round(value) : +value.toFixed(1)).toString();
  const { ttft } = recent;
  const reads: [string, string | null, string][] = [
    [t('averageThroughput'), figure(recent.average), 'tok/s'], [t('speed'), recent.speed === null ? null : figure(recent.speed), 'tok/s'],
    [t('ttft'), ttft === null ? null : `${recent.atLeast ? '≥' : ''}${ttft >= 1000 ? (ttft / 1000).toFixed(2) : Math.round(ttft)}`, [t(ttft !== null && ttft >= 1000 ? 'seconds' : 'milliseconds'), recent.noQueue && t('noQueue')].filter(Boolean).join(' ')],
  ];
  return <section class="detail-flow" aria-label={t('recentTitle')}>
    <div class="flow-figure"><Ribbon values={recent.values} color={recent.color} live={live} /><span class="soft">{t('recentCaption')}</span></div>
    <dl class="flow-reads">{reads.map(([label, value, unit]) => <div key={label}><dt>{label}</dt><dd>{value === null ? <span class="soft none">{t('noData')}</span> : <>{value}<small> {unit}</small></>}</dd></div>)}</dl>
  </section>;
}

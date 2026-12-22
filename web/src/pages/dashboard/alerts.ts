import { labelOf } from '../../api/label';
import { isLive } from '../../charts';
import { t } from '../../i18n';
import { ms, span } from './format';
import { latest, type DashboardData, type Model } from './model';
import { groupByID, median, valid } from './metrics';

export interface Alert { uid: string; id: string; kind: 'failed' | 'queue' | 'slow'; title: string; text: string }
const QUEUE_MS = 30_000, FRESH_MS = 120_000;
const RANK = { failed: 0, queue: 1, slow: 2 };

/** 启动失败写原因，没有原因时用日志最后一行。 */
export const failureOf = ({ instance, status }: DashboardData['instances'][number]) =>
  status.Reason || instance.NextStartBlockedReason || status.TailLogs?.trim().split('\n').at(-1) || t('unavailable');

/** 要人留意的事，按故障、排队、变慢的顺序。全部从已有曲线判断，不另外记状态。 */
export function alertsOf(data: DashboardData, model: Model): Alert[] {
  const out: Alert[] = [], latency = new Map(groupByID(model.ttft));
  for (const item of data.instances) {
    const { instance: { ID: id }, status } = item, name = labelOf(item.instance);
    if (status.State === 'failed') {
      out.push({ uid: `failed:${id}:${status.InvocationID}`, id, kind: 'failed', title: t(status.CrashLoop ? 'alertCrash' : 'alertFailed', { name }), text: failureOf(item) });
      continue;
    }
    if (status.State !== 'running' || !isLive(data.range)) continue;
    const queued = model.find(id, 'requests_queued')?.points ?? [], end = queued.at(-1)?.ts ?? 0;
    const clear = queued.findLastIndex(p => !p.value);
    const since = queued[clear + 1]?.ts;
    if (since !== undefined && end - since >= QUEUE_MS) out.push({ uid: `queue:${id}:${since}`, id, kind: 'queue', title: t('alertQueue', { name }), text: t('alertQueueNote', { count: latest(model.find(id, 'requests_queued')) ?? 0, span: span(end - since) }) });
    const points = valid(latency.get(id)?.find(s => s.kind !== 'P95')?.points ?? []), before = points.slice(0, -5);
    const usual = before.length >= 6 ? median(before)!.value : null, recent = median(points.slice(-5))?.value;
    if (usual && recent && data.history.EndTS - points.at(-1)!.ts < FRESH_MS && recent > usual * 2.5 && recent - usual > 1500) {
      out.push({ uid: `slow:${id}`, id, kind: 'slow', title: t('alertSlow', { name }), text: t('alertSlowNote', { times: (recent / usual).toFixed(1), value: ms(recent) }) });
    }
  }
  return out.sort((a, b) => RANK[a.kind] - RANK[b.kind]);
}

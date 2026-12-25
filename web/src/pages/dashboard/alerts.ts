import { useEffect, useState } from 'preact/hooks';
import { api } from '../../api/client';
import { labelOf } from '../../api/label';
import type { InstanceAlert } from '../../api/types';
import { sessionReady } from '../../auth/session';
import { t } from '../../i18n';
import type { DashboardData } from './model';

export interface Alert { uid: string; id: string; kind: InstanceAlert['kind']; title: string; text: string }
/** 和服务端判断的间隔一致。 */
const POLL_MS = 5000;
/** 每种异常的标题，以及它对应的状态。页面上的状态已经变了就先不显示，等下一次读。 */
const KINDS = {
  failed: ['alertFailed', 'failed'], crash_loop: ['alertCrash', 'failed'], exited: ['alertExited', 'stopped'],
  queue: ['alertQueue', 'running'], slow: ['alertSlow', 'running'],
} as const;

/** 启动失败写原因，没有原因时用日志最后一行。 */
export const failureOf = ({ instance, status }: DashboardData['instances'][number]) =>
  status.Reason || instance.NextStartBlockedReason || status.TailLogs?.trim().split('\n').at(-1) || t('unavailable');

/** 服务端判断好的异常，按故障、排队、变慢排好。读不到时留着上一次的。 */
export function useAlerts(live: boolean, retry: unknown): InstanceAlert[] {
  const [alerts, setAlerts] = useState<InstanceAlert[]>([]);
  useEffect(() => {
    let gone = false, timer = 0;
    async function read() {
      await sessionReady;
      try {
        const next = await api.alerts();
        if (!gone) setAlerts(next.alerts);
      } catch { /* 断线由页面顶部提示 */ }
      if (!gone && live) timer = window.setTimeout(read, POLL_MS);
    }
    void read();
    return () => { gone = true; window.clearTimeout(timer); };
  }, [live, retry]);
  return alerts;
}

export function alertsOf(data: DashboardData, alerts: InstanceAlert[]): Alert[] {
  const byID = new Map(data.instances.map(item => [item.instance.ID, item]));
  return alerts.flatMap(({ id: uid, kind, instance_id: id, text }) => {
    const item = byID.get(id), [title, state] = KINDS[kind];
    return item?.status.State === state ? [{ uid, id, kind, title: t(title, { name: labelOf(item.instance) }), text }] : [];
  });
}

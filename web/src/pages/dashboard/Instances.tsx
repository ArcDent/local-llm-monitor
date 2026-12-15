import { Fragment } from 'preact';
import { useState } from 'preact/hooks';
import { api, ApiError } from '../../api/client';
import type { InstanceInfo } from '../../api/types';
import { type ChartFrame, formatSample, isLive, timeLabel } from '../../charts';
import { t, type MessageKey } from '../../i18n';
import type { DashboardPageProps } from './DashboardPage';
import { latest, numberText, type DashboardData, type Model } from './model';

interface Props extends DashboardPageProps {
  data: DashboardData;
  model: Model;
  frame: ChartFrame;
  onFocus: (id: string | null) => void;
  refresh: () => Promise<void>;
}
const numericArgs: Record<string, MessageKey> = {
  '--ctx-size': 'context', '-c': 'context', '--parallel': 'parallel', '-np': 'parallel',
  '--n-gpu-layers': 'layers', '-ngl': 'layers', '--gpu-layers': 'layers',
};

function Details({ item, onNavigate, refresh }: Pick<Props, 'onNavigate' | 'refresh'> & { item: InstanceInfo }) {
  const { instance, status } = item;
  const c = instance.Config;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const stop = status.State === 'running' || status.State === 'starting';
  async function changeState() {
    setPending(true);
    setError('');
    try {
      await (stop ? api.stop : api.start)(instance.ID);
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setPending(false);
    }
  }
  const path = `/instances/${encodeURIComponent(instance.ID)}`;
  const reason = status.Reason || instance.NextStartBlockedReason || status.TailLogs || t('unavailable');
  return <tr class="expanded"><td colSpan={9}>
    <div class="expanded-inner">
      <div class="config">
        <span>{t(c.Autostart ? 'autostart' : 'manual')}</span>
        {c.Args?.map(({ flag, value }) => numericArgs[flag] && /^-?\d+$/.test(value) &&
          <span>{t(numericArgs[flag], { value })}</span>)}
        <div class="spacer" />
        <button class="btn sm" disabled={pending || status.State === 'unavailable'} onClick={changeState}>{t(stop ? 'stop' : 'start')}</button>
        <a class="btn sm" href={path} onClick={e => {
          if (onNavigate) { e.preventDefault(); onNavigate(path); }
        }}>{t('details')}</a>
      </div>
      {status.State === 'failed' && <div class="failure">{t('failure')} <span>{reason}</span></div>}
      {error && <div role="alert">{error}</div>}
    </div>
  </td></tr>;
}

export function Instances({ data, model, frame, onFocus, onNavigate, refresh }: Props) {
  const { focus } = frame;
  if (!data.instances.length) return <section class="card instance-box empty">
    {t('empty')}
    <a class="btn primary" href="/takeover" onClick={e => {
      if (onNavigate) { e.preventDefault(); onNavigate('/takeover'); }
    }}>{t('takeover')}</a>
  </section>;
  return <section class="card instance-box">
    <table class="tbl dtbl" aria-label={t('instances')}>
      <thead><tr>
        <th>{t('instances')}</th><th>{t('status')}</th><th>{t('address')}</th>
        <th>{t('generation')} tok/s</th><th>{t('prompt')} tok/s</th><th>{t('speed')} tok/s</th>
        <th>{t('ttft')} ms</th><th>{t('requests')}</th><th>{t('vram')} GB</th>
      </tr></thead>
      <tbody>{data.instances.map(item => {
        const { instance, status } = item;
        const { Config: c, ID: id } = instance;
        if (!model.visible.has(id)) return null;
        const fw = data.frameworks.find(f => f.id === c.FrameworkVersionID);
        const active = status.State === 'running';
        const current = (metric: string) => numberText(active ? latest(model.find(id, metric)) : null);
        const speed = model.speed(id);
        const speedTitle = speed ? t(speed.source, {
          time: timeLabel(speed.ts, data.range),
          end: speed.source === 'speedInterval' ? timeLabel(speed.end, data.range) : '',
        }) : undefined;
        const waiting = !speed && active && isLive(data.range) && (latest(model.find(id, 'requests_processing')) ?? 0) > 0;
        const latencyUnavailable = Boolean(data.history.LatencyUnavailable?.[id]);
        const latency = model.ttft.find(s => s.id === id);
        const selected = focus === id;
        const toggle = () => onFocus(selected ? null : id);
        return <Fragment key={id}>
          <tr class={active ? '' : 'off'} tabIndex={0} aria-expanded={selected} onClick={toggle}
            style={selected ? { boxShadow: `inset 3px 0 0 ${model.colorOf(id)}` } : undefined}
            onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } }}>
            <td><span class="iname"><i class="key" style={{ color: model.colorOf(id) }} /><b>{c.Name}</b></span>
              <div class="isub"><span title={t('framework')}>{fw ? `${fw.framework} ${fw.version}` : c.FrameworkVersionID}</span>
                {' · '}<span title={`${t('model')} ${c.ModelPath.split('/').at(-1)}`}>{c.ModelPath.split('/').at(-1)}</span></div></td>
            <td><span class={`st ${status.State}`}>{t(status.State)}</span></td>
            <td><code>{c.ListenHost}:{c.ListenPort}</code></td>
            {['generation_throughput', 'prompt_throughput'].map(metric => (
              <td key={metric} class="num" data-metric={metric}>{current(metric)}</td>
            ))}
            <td data-metric="generation_speed" title={speedTitle}>
              {speed ? numberText(speed.value) : t(waiting ? 'waitingForRequest' : 'unavailable')}
            </td>
            <td data-metric="ttft">{latencyUnavailable ? t('unavailable') : formatSample(active ? latency?.points.at(-1) : undefined)}</td>
            <td>{current('requests_processing')} / {current('requests_queued')}</td>
            <td>{current('vram_bytes')}</td>
          </tr>
          {selected && <Details item={item} onNavigate={onNavigate} refresh={refresh} />}
        </Fragment>;
      })}</tbody>
    </table>
  </section>;
}

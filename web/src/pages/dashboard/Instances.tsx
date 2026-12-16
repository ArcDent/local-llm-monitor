import { useEffect, useRef, useState } from 'preact/hooks';
import { api, ApiError } from '../../api/client';
import type { InstanceInfo } from '../../api/types';
import { type ChartFrame, formatSample, isLive, timeLabel } from '../../charts';
import { HoverSurface, useHoverPopover } from '../../components/HoverSurface';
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

function QuickControlContent({
  item,
  color,
  onNavigate,
  refresh,
  onClose,
}: Pick<Props, 'onNavigate' | 'refresh'> & {
  item: InstanceInfo;
  color: string;
  onClose: () => void;
}) {
  const { instance, status } = item;
  const c = instance.Config;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setError('');
  }, [instance.ID]);

  const stop = status.State === 'running' || status.State === 'starting';

  async function runAction(action: 'start' | 'stop' | 'restart') {
    setPending(true);
    setError('');
    try {
      await api[action](instance.ID);
      await refresh();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setPending(false);
    }
  }

  const path = `/instances/${encodeURIComponent(instance.ID)}`;
  return <div class="stack-sm inst-quick-panel">
    <div class="row">
      <span class="iname"><i class="key" style={{ color }} /><b>{c.Name}</b></span>
      <span class={`st ${status.State}`}>{t(status.State)}</span>
    </div>
    <div class="config">
      <span>{t(c.Autostart ? 'autostart' : 'manual')}</span>
      {c.Args?.map(({ flag, value }, idx) => {
        const key = numericArgs[flag];
        if (!key || !value || !/^-?\d+$/.test(value)) return null;
        return <span key={`${flag}-${idx}`}>{t(key, { value })}</span>;
      })}
    </div>
    <div class="row">
      <button
        type="button"
        class="btn sm"
        disabled={pending || status.State === 'unavailable'}
        onClick={() => void runAction(stop ? 'stop' : 'start')}
      >
        {t(stop ? 'stop' : 'start')}
      </button>
      <button
        type="button"
        class="btn sm"
        disabled={pending || status.State === 'unavailable'}
        onClick={() => void runAction('restart')}
      >
        {t('restart')}
      </button>
      <div class="spacer" />
      <a
        class="btn sm"
        href={path}
        onClick={e => {
          onClose();
          if (onNavigate) {
            e.preventDefault();
            onNavigate(path);
          }
        }}
      >
        {t('details')}
      </a>
    </div>
    {error && <div class="banner critical" role="alert">{error}</div>}
  </div>;
}

export function Instances({ data, model, frame, onFocus, onNavigate, refresh }: Props) {
  const { focus } = frame;
  const quickPop = useHoverPopover<string>({ mode: 'dialog' });
  const lastTouchAtRef = useRef(-Infinity);
  const isRecentTouch = () => {
    const delta = Date.now() - lastTouchAtRef.current;
    return delta >= 0 && delta < 500;
  };

  if (!data.instances.length) return <section class="card instance-box empty">
    {t('empty')}
    <a class="btn primary" href="/takeover" onClick={e => {
      if (onNavigate) { e.preventDefault(); onNavigate('/takeover'); }
    }}>{t('takeover')}</a>
  </section>;

  const activeItem = quickPop.activeKey
    ? data.instances.find(item => item.instance.ID === quickPop.activeKey) ?? null
    : null;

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
        const failureReason = status.State === 'failed'
          ? (status.Reason || instance.NextStartBlockedReason || status.TailLogs || t('unavailable'))
          : '';
        const isWithinSameRow = (e: PointerEvent | MouseEvent) => {
          const target = e.currentTarget;
          const related = e.relatedTarget as Node | null;
          return Boolean(target instanceof HTMLElement && related && target.closest('tr')?.contains(related));
        };
        const triggerProps = quickPop.getTriggerProps(id, { shouldIgnoreLeave: isWithinSameRow });

        return <tr
          key={id}
          class={`${active ? '' : 'off'}${selected ? ' is-focused' : ''}`.trim()}
          tabIndex={0}
          aria-selected={selected}
          onClick={toggle}
          style={selected ? { boxShadow: `inset 3px 0 0 ${model.colorOf(id)}` } : undefined}
          onKeyDown={e => {
            if (e.target !== e.currentTarget) return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              toggle();
            }
          }}
          onTouchStart={() => { lastTouchAtRef.current = Date.now(); }}
          onPointerDown={e => { if (e.pointerType === 'touch') lastTouchAtRef.current = Date.now(); }}
          onPointerEnter={e => {
            if (e.pointerType === 'touch') {
              lastTouchAtRef.current = Date.now();
              return;
            }
            if (!quickPop.pinned || quickPop.activeKey === id) quickPop.openFor(id);
          }}
          onPointerLeave={e => {
            if (e.pointerType === 'touch') return;
            quickPop.scheduleClose();
          }}
          onMouseEnter={() => {
            if (isRecentTouch()) return;
            if (!quickPop.pinned || quickPop.activeKey === id) quickPop.openFor(id);
          }}
          onMouseLeave={() => {
            if (isRecentTouch()) return;
            quickPop.scheduleClose();
          }}
        >
          <td>
            <div class="iname-row">
              <span class="iname"><i class="key" style={{ color: model.colorOf(id) }} /><b>{c.Name}</b></span>
              <button
                type="button"
                class="btn sm inst-quick-btn"
                aria-label={t('instanceQuickActions', { name: c.Name })}
                {...triggerProps}
                onPointerLeave={e => {
                  if (isWithinSameRow(e)) return;
                  triggerProps.onPointerLeave(e);
                }}
                onMouseLeave={e => {
                  if (isWithinSameRow(e)) return;
                  triggerProps.onMouseLeave(e);
                }}
                onClick={e => {
                  e.stopPropagation();
                  triggerProps.onClick(e);
                }}
                onKeyDown={e => {
                  e.stopPropagation();
                  triggerProps.onKeyDown(e);
                }}
              >
                {t('quickActionsBtn')}
              </button>
            </div>
            <div class="isub">
              <span title={t('framework')}>{fw ? `${fw.framework} ${fw.version}` : c.FrameworkVersionID}</span>
              {' · '}<span title={`${t('model')} ${c.ModelPath.split('/').at(-1)}`}>{c.ModelPath.split('/').at(-1)}</span>
            </div>
            {failureReason && <div class="inline-failure" title={failureReason}>
              <span>{t('failure')}</span> {failureReason}
            </div>}
          </td>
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
        </tr>;
      })}</tbody>
    </table>

    <HoverSurface
      controller={quickPop}
      mode="dialog"
      placement="bottom-start"
      className="inst-quick-surface"
      freezeSampling={false}
      label={activeItem ? t('instanceQuickActions', { name: activeItem.instance.Config.Name }) : t('instances')}
    >
      {activeId => {
        const found = data.instances.find(item => item.instance.ID === activeId);
        if (!found) return null;
        return <QuickControlContent
          item={found}
          color={model.colorOf(found.instance.ID)}
          onNavigate={onNavigate}
          refresh={refresh}
          onClose={() => quickPop.close({ restoreFocus: false })}
        />;
      }}
    </HoverSurface>
  </section>;
}

import { useEffect, useRef, useState } from 'preact/hooks';
import { ApiError } from '../../api/client';
import { chartGroups, type ChartID } from '../../charts/catalog';
import { hiddenCharts, loadChartPreferences, saveChartPreferences } from '../../charts/preferences';
import type { Notice } from '../../components/Notice';
import { Switch } from '../../components/Switch';
import { t } from '../../i18n';

const reasonOf = (err: unknown) => err instanceof ApiError ? err.message : t('requestFailed');

/** 每个图表一个开关，拨动即生效。连着拨几个时按顺序逐个提交，不会互相覆盖。 */
export function ChartsSection({ notice }: { notice: Notice }) {
  const [hidden, setHidden] = useState<string[] | null>(null);
  const [error, setError] = useState('');
  const shown = useRef<string[]>([]);
  const queue = useRef<{ next: string[]; done: string; undo?: () => void }[]>([]);
  const running = useRef(false);
  const grid = useRef<HTMLDivElement>(null);

  const put = (next: string[]) => { shown.current = next; setHidden(next); };
  async function load() {
    setError('');
    try {
      put((await loadChartPreferences()).hidden);
    } catch (err) {
      setError(reasonOf(err));
    }
  }
  useEffect(() => { void load(); }, []);

  async function drain() {
    if (running.current) return;
    running.current = true;
    for (let job = queue.current.shift(); job; job = queue.current.shift()) {
      try {
        await saveChartPreferences(job.next);
        if (!queue.current.length) notice.show(job.done, { undo: job.undo });
      } catch (err) {
        setError(reasonOf(err));
        if (!queue.current.length) put(hiddenCharts.peek());
      }
    }
    running.current = false;
  }
  function apply(next: string[], done: string, undoable = true) {
    const before = shown.current;
    setError('');
    put(next);
    queue.current.push({ next, done, undo: undoable ? () => apply(before, t('chartsSaved'), false) : undefined });
    void drain();
  }
  function toggle(id: ChartID, label: string, on: boolean) {
    const now = shown.current;
    apply(on ? now.filter(key => key !== id) : [...now, id], t(on ? 'chartsOn' : 'chartsOff', { label }));
  }

  return <>
    <div class="pick-head"><h2>{t('chartSettings')}</h2>
      {Boolean(hidden?.length) && <button type="button" class="btn ghost sm" onClick={() => {
        grid.current?.querySelector<HTMLElement>('[role=switch]')?.focus({ preventScroll: true });
        apply([], t('chartsAllOn'));
      }}>{t('selectAllCharts')}</button>}</div>
    {error && <div class="banner bad block-gap" role="alert"><div class="banner-head"><div class="banner-body">{error}</div>
      {!hidden && <button type="button" class="btn" data-verb="refresh" onClick={() => void load()}>{t('retry')}</button>}</div></div>}
    {hidden ? <div ref={grid} class="chart-groups">{chartGroups.map(({ title, charts }) => <div key={title} class="chart-group" role="group" aria-label={t(title)}>
      <h3>{t(title)}</h3>
      {charts.map(({ id, label }) => <div key={id} class="toggle-row"><span>{t(label)}</span>
        <Switch label={t('chartToggle', { label: t(label) })} checked={!hidden.includes(id)} onChange={on => toggle(id, t(label), on)} /></div>)}
    </div>)}</div> : !error && <p class="soft">{t('loadingData')}</p>}
  </>;
}

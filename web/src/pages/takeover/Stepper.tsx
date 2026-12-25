import { useLayoutEffect, useRef } from 'preact/hooks';
import { t, type MessageKey } from '../../i18n';
import { ease, schedule, still, tween, TURN_MS, type Handle } from '../../motion/core';

const STAGES: MessageKey[] = ['stagePrepare', 'stageStop', 'stageStart', 'stageHealth', 'stageFinish'];
const STAGE_OF: Record<string, number> = {
  prepare: 0, render: 0, stop: 1, wait_port: 1, start: 2, ownership: 2, health: 3, auth: 3, text: 3, image: 3, enable: 4, disable: 4, refresh_chain: 4,
};
export const STAGE_COUNT = STAGES.length;
/** 后端步骤属于五个阶段里的哪一个，认不出时返回 null。 */
export const stageOf = (step: string): number | null => STAGE_OF[step] ?? null;

type State = 'done' | 'active' | 'failed' | 'pending';
const GLYPHS: Partial<Record<State, string>> = { done: 'M2 5.3L4.2 7.5L8.2 2.8', failed: 'M2.6 2.6L7.4 7.4M7.4 2.6L2.6 7.4' };

interface Props {
  stage: number;
  failed: boolean;
  note?: string;
  /** 各阶段的名称，默认是接管的五个阶段。 */
  titles?: MessageKey[];
  label?: string;
}

/** 几个阶段排成一行。推进一步时，连线走到了下一个节点才点亮。 */
export function Stepper({ stage, failed, note, titles = STAGES, label = t('stagesLabel') }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const shown = useRef(stage);
  const runs = useRef<Handle[]>([]);
  useLayoutEffect(() => {
    const from = shown.current;
    shown.current = stage;
    for (const run of runs.current) run.finish();
    runs.current = [];
    if (failed || still() || stage !== from + 1 || stage >= titles.length || !box.current) return;
    const nodes = box.current.querySelectorAll<HTMLElement>('.step-node'), next = nodes[stage];
    const line = nodes[from].querySelector<HTMLElement>('.step-line-fill')!, glyph = next.querySelector<HTMLElement>('.step-glyph')!;
    const axis = innerWidth <= 720 ? 'scaleY' : 'scaleX';
    next.classList.add('is-arriving');
    runs.current = [tween(TURN_MS, p => { line.style.transform = `${axis}(${ease.flow(p).toFixed(4)})`; }, () => {
      line.style.transform = '';
      next.classList.remove('is-arriving');
      glyph.classList.add('is-pulse');
      schedule(140, () => glyph.classList.remove('is-pulse'));
    }, ease.linear)];
  }, [stage, failed]);
  useLayoutEffect(() => () => { for (const run of runs.current) run.cancel(); }, []);

  return <div ref={box} class="stepper" style={{ '--steps': titles.length }} role="list" aria-label={label}>{titles.map((title, i) => {
    const state: State = i < stage ? 'done' : i > stage ? 'pending' : failed ? 'failed' : 'active';
    return <div key={title} class={`step-node ${state}`} role="listitem" data-key={title} aria-current={state === 'active' ? 'step' : undefined}>
      <div class="step-rail"><span class="step-glyph" aria-hidden="true">
        {GLYPHS[state] && <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d={GLYPHS[state]} /></svg>}
        {state === 'active' && <svg width="6" height="6" viewBox="0 0 6 6"><circle cx="3" cy="3" r="2.5" fill="currentColor" /></svg>}</span>
        <span class="step-line" aria-hidden="true"><span class="step-line-fill" /></span></div>
      <div class="step-title">{t(title)}</div>
      {(state === 'active' || state === 'failed') && note && <div class="step-sub">{note}</div>}
    </div>;
  })}</div>;
}

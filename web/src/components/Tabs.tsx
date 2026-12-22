import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { createPager, resizeFrom } from '../motion/changes';
import { useGlider } from '../motion/glider';

export interface Tab<ID extends string> { id: ID; label: string; content: ComponentChildren }

/** 一组标签页。三页都留在页面里，草稿不丢；方向键、Home、End 可以换页。 */
export function Tabs<ID extends string>({ tabs, value, onChange, label, id: prefix }: {
  tabs: Tab<ID>[]; value: ID; onChange: (id: ID) => void; label: string; id: string;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const mark = useRef<HTMLSpanElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const panes = useRef(new Map<string, HTMLElement>());
  const pager = useRef<ReturnType<typeof createPager> | null>(null);
  const first = useRef(value);
  const shown = useRef(value);
  const glider = useGlider(bar, mark, '[aria-selected="true"]', value, { onMove: false });
  const at = (id: ID) => tabs.findIndex(tab => tab.id === id);

  useLayoutEffect(() => {
    pager.current = createPager(panes.current);
    pager.current.show(value);
    return () => pager.current?.destroy();
  }, []);
  useLayoutEffect(() => {
    if (shown.current === value) return;
    const dir = Math.sign(at(value) - at(shown.current)), box = host.current!, height = box.getBoundingClientRect().height;
    shown.current = value;
    pager.current?.show(value, { dir, row: true, lead: () => glider.current?.moveTo(bar.current?.querySelector<HTMLElement>('[aria-selected="true"]') ?? null) });
    resizeFrom(box, height);
  }, [value]);

  function onKeyDown(e: KeyboardEvent) {
    const i = at(value), n = tabs.length;
    const next = ({ Home: 0, End: n - 1, ArrowLeft: (i + n - 1) % n, ArrowRight: (i + 1) % n } as Record<string, number>)[e.key];
    if (next === undefined) return;
    e.preventDefault();
    onChange(tabs[next].id);
    bar.current?.querySelectorAll<HTMLElement>('[role=tab]')[next]?.focus({ preventScroll: true });
  }
  return <>
    <div ref={bar} class="tabs-bar" role="tablist" aria-label={label} onKeyDown={onKeyDown}>
      {tabs.map(tab => <button key={tab.id} type="button" role="tab" id={`${prefix}-tab-${tab.id}`} class="tab-btn" aria-selected={tab.id === value}
        aria-controls={`${prefix}-${tab.id}`} tabIndex={tab.id === value ? 0 : -1} onClick={() => onChange(tab.id)}>{tab.label}</button>)}
      <span ref={mark} class="flow-glider" aria-hidden="true" />
    </div>
    <div ref={host} class="acquire-panes">
      {tabs.map(tab => <div key={tab.id} ref={el => { if (el) panes.current.set(tab.id, el); }} id={`${prefix}-${tab.id}`} role="tabpanel"
        aria-labelledby={`${prefix}-tab-${tab.id}`} hidden={tab.id !== first.current}>{tab.content}</div>)}
    </div>
  </>;
}

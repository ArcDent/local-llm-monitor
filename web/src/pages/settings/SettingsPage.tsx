import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { hold, useUnsaved } from '../../components/leaveGuard';
import { useNotice } from '../../components/Notice';
import { t, type MessageKey } from '../../i18n';
import { createPager } from '../../motion/changes';
import { clamp } from '../../motion/core';
import { useGlider } from '../../motion/glider';
import { useNarrow } from '../../motion/hooks';
import { ApiSection } from './ApiSection';
import { AutostartSection } from './AutostartSection';
import { ChartsSection } from './ChartsSection';
import { EntrySection } from './EntrySection';
import { HardwareSection } from './HardwareSection';
import { ModelDirsSection } from './ModelDirsSection';
import { RemoteSection } from './RemoteSection';
import { useHostSnapshot } from './useHostSnapshot';

export { applyGpuPrefsToHost } from './useHostSnapshot';

const SECTIONS = [
  ['hardware', 'settingsHardware'], ['models', 'modelDirsTitle'], ['autostart', 'autostart'], ['charts', 'chartSettings'],
  ['entry', 'settingsEntry'], ['api', 'settingsApi'], ['remote', 'settingsRemote'],
] as const satisfies readonly (readonly [string, MessageKey])[];
type SectionID = typeof SECTIONS[number][0];
const order = SECTIONS.map(([id]) => id);
/** 访问令牌并入远程访问，旧地址里的 tokens 继续可用。 */
const sectionOf = (anchor: string): SectionID => anchor === 'tokens' ? 'remote' : order.find(id => id === anchor) ?? 'hardware';

export interface SettingsPageProps {
  /** 地址里 # 后面的分区名。 */
  section?: string;
  highlight?: string;
  onNavigate?: (path: string, options?: { replace?: boolean }) => void;
}

/** 一次只显示一个分区。切换分区时草稿都留着，有未保存改动的分区在目录上标圆点。 */
export function SettingsPage({ section = '', highlight, onNavigate }: SettingsPageProps = {}) {
  const [current, setCurrent] = useState(() => sectionOf(section));
  const [drafts, setDrafts] = useState<ReadonlySet<SectionID>>(new Set());
  const notice = useNotice();
  const host = useHostSnapshot();
  const narrow = useNarrow();
  const first = useRef(current);
  const layout = useRef<HTMLDivElement>(null);
  const nav = useRef<HTMLElement>(null);
  const bar = useRef<HTMLSpanElement>(null);
  const links = useRef(new Map<string, HTMLElement>());
  const panels = useRef(new Map<string, HTMLElement>());
  const pager = useRef<ReturnType<typeof createPager> | null>(null);
  const glider = useGlider(nav, bar, 'a[aria-current="location"]', narrow, { axis: narrow ? 'x' : 'y' });
  useUnsaved(drafts.size > 0);

  useLayoutEffect(() => {
    pager.current = createPager(panels.current);
    pager.current.show(current);
    if (narrow) links.current.get(current)?.scrollIntoView?.({ inline: 'center', block: 'nearest' });
    if (section === 'tokens') document.getElementById('sec-tokens')?.scrollIntoView?.({ block: 'center' });
    return () => pager.current?.destroy();
  }, []);

  const mark = useCallback((id: SectionID) => (on: boolean) => setDrafts(prev => {
    if (prev.has(id) === on) return prev;
    const next = new Set(prev);
    if (on) next.add(id); else next.delete(id);
    return next;
  }), []);
  const marks = useRef(Object.fromEntries(order.map(id => [id, mark(id)])) as Record<SectionID, (on: boolean) => void>);

  function show(id: SectionID) {
    const dir = Math.sign(order.indexOf(id) - order.indexOf(current)), box = nav.current, link = links.current.get(id);
    if (!dir || !box || !link) return;
    setCurrent(id);
    const from = box.scrollLeft, to = clamp(link.offsetLeft + link.offsetWidth / 2 - box.clientWidth / 2, 0, box.scrollWidth - box.clientWidth);
    pager.current?.show(id, {
      dir, row: narrow,
      lead: () => glider.current?.moveTo(link),
      relayout() {
        const top = Math.max(0, layout.current!.getBoundingClientRect().top + window.scrollY - (document.querySelector<HTMLElement>('.app-nav')?.offsetHeight ?? 64) - 24);
        if (window.scrollY > top) window.scrollTo(0, top);
      },
      // 横向标签放不下时，标签栏也按同一进度滚过去。
      follow: q => { if (narrow) box.scrollLeft = from + (to - from) * q; },
    });
  }
  /** 密钥还没有结果或者还开着时，先问它。 */
  function go(id: SectionID) {
    const held = hold.peek();
    if (held) { held.ask(() => go(id)); return; }
    show(id);
    onNavigate?.(`/settings#${id}`, { replace: true });
  }
  useEffect(() => {
    if (!section && current === 'hardware') return;
    show(sectionOf(section));
    if (section === 'tokens') document.getElementById('sec-tokens')?.scrollIntoView?.({ block: 'center' });
  }, [section]);

  const content: Record<SectionID, preact.ComponentChildren> = {
    hardware: <HardwareSection state={host} notice={notice} onDirty={marks.current.hardware} onNavigate={onNavigate} />,
    models: <ModelDirsSection active={current === 'models'} notice={notice} onDirty={marks.current.models} onNavigate={onNavigate} />,
    autostart: <AutostartSection active={current === 'autostart'} highlight={highlight} notice={notice} onDirty={marks.current.autostart} />,
    charts: <ChartsSection notice={notice} />,
    entry: <EntrySection active={current === 'entry'} notice={notice} onDirty={marks.current.entry} onNavigate={onNavigate} />,
    api: <ApiSection active={current === 'api'} notice={notice} onDirty={marks.current.api} />,
    remote: <RemoteSection notice={notice} onDirty={marks.current.remote} onNavigate={onNavigate} />,
  };
  return <main class="page-body" aria-label={t('settingsTitle')}>
    <div class="page-head"><h1>{t('settingsTitle')}</h1></div>
    <div ref={layout} class="settings-layout">
      <nav ref={nav} class="settings-nav" aria-label={t('settingsNav')}>
        {SECTIONS.map(([id, label]) => <a key={id} ref={el => { if (el) links.current.set(id, el); }} href={`/settings#${id}`}
          class={drafts.has(id) ? 'has-draft' : ''} aria-current={id === current ? 'location' : undefined}
          onClick={e => { e.preventDefault(); if (id !== current) go(id); }}><span>{t(label)}</span></a>)}
        <span ref={bar} class={narrow ? 'flow-glider' : 'flow-glider-y'} aria-hidden="true" />
      </nav>
      <div class="settings-body">
        {SECTIONS.map(([id, label]) => <section key={id} id={`sec-${id}`} ref={el => { if (el) panels.current.set(id, el); }} class="settings-panel"
          aria-label={t(label)} hidden={id !== first.current}>{content[id]}</section>)}
      </div>
    </div>
    {notice.node}
  </main>;
}

import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { t } from '../i18n';
import { appear, arrive, dropFading, fade, settle } from '../motion/changes';
import { useAppear, useSlide, useSmoothHeight } from '../motion/hooks';
import { Fold } from './Disclosure';

/** 一个后台任务要显示的内容，安装框架和准备模型共用。 */
export interface TaskView {
  id: string;
  name: string;
  /** 从哪里下载，名称下面的小字。 */
  source?: string;
  stage: string;
  active: boolean;
  failed: boolean;
  line: ComponentChildren;
  /** 0 到 1，null 表示没有进度条。 */
  share: number | null;
  /** 说明会占好几行，从顶部排起。 */
  tall?: boolean;
  idle?: string;
  limit?: string;
  tip?: string;
  why?: string;
  finishedAt?: number | null;
  stopping?: boolean;
  /** 已经结束，可以接着来。 */
  again?: boolean;
  /** 收进以前的那一行。 */
  past: boolean;
}
export interface TaskWords { band: string; past: string; failed: string; failedFor: (names: string) => string; again?: (name: string) => string }

/** 这几个阶段直接换字，返回再快也不会忽明忽暗。 */
const DIRECT = new Set(['cancelling', 'cancelled', 'failed']);
const SOFT = new Set(['queued', 'cancelling', 'cancelled', 'interrupted']);

interface RowProps { task: TaskView; words: TaskWords; skip: boolean; onCancel: () => void; onAgain?: () => void }

/** skip 表示这一次直接到位，不做任何过渡。 */
function TaskRow({ task, words, skip, onCancel, onAgain }: RowProps) {
  const row = useRef<HTMLDivElement>(null), line = useRef<HTMLDivElement>(null), src = useRef<HTMLSpanElement>(null);
  const idle = useRef<HTMLSpanElement>(null), limit = useRef<HTMLSpanElement>(null), stop = useRef<HTMLButtonElement>(null);
  const { name, stage, active, failed, source, share } = task, known = share !== null;
  // 按钮要去掉时焦点还在上面，就交给这一行的状态文字。
  const handOver = !active && stop.current !== null && document.activeElement === stop.current;
  useSmoothHeight(row, `${stage}|${Boolean(task.idle)}|${Boolean(task.limit)}`, skip);
  const was = useRef(stage);
  useLayoutEffect(() => {
    if (handOver) line.current?.focus({ preventScroll: true });
    if (was.current === stage) return;
    was.current = stage;
    if (skip || DIRECT.has(stage)) settle(line.current); else appear(line.current, 0, 0);
  });
  useAppear(src, Boolean(source), 0, 0, skip);
  useAppear(idle, Boolean(task.idle), 0, 0, skip);
  useAppear(limit, Boolean(task.limit), 0, 0, skip);
  const again = Boolean(task.again && onAgain && words.again);
  return <div ref={row} class={`task-item${known ? '' : ' no-bar'}${active ? '' : ' is-ended'}${again ? ' has-again' : ''}${task.tall ? ' is-down' : ''}${failed ? ' is-failed' : ''}`}
    data-key={task.past ? undefined : task.id} role="group" aria-label={name}>
    <div class="task-name"><strong>{name}</strong>{source && <span ref={src} class="task-src">{source}</span>}</div>
    {known && <div class="task-progress" role="progressbar" aria-label={name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)}>
      <div class="task-progress-fill" style={{ width: `${share * 100}%` }} /></div>}
    <div class="task-note">
      <div ref={line} class={`task-line${SOFT.has(stage) ? ' soft' : ''}`} tabIndex={active ? undefined : -1}>{failed
        ? <><b class="bad-fg">{words.failed}</b>{Boolean(task.finishedAt) && <span class="task-time num">{new Date(task.finishedAt!).toLocaleString('zh-CN', { hour12: false })}</span>}</>
        : task.line}</div>
      {(task.idle || task.limit) && <div class="task-hints">
        {task.idle && <span ref={idle}>{task.idle}</span>}
        {task.limit && <span ref={limit} class="warn-fg">{task.limit}</span>}</div>}
      {task.tip && <div class="task-tip warn-fg">{task.tip}</div>}
      {failed && task.why && <div class="task-why">{task.why}</div>}
    </div>
    {active && <button ref={stop} type="button" class="btn ghost sm" data-verb="cancel" aria-label={t('cancelTask', { name })} aria-disabled={Boolean(task.stopping)}
      onClick={() => { if (!task.stopping) onCancel(); }}>{t('cancel')}</button>}
    {again && <button type="button" class="btn ghost sm" data-verb="refresh" aria-label={words.again!(name)} onClick={onAgain}>{t('resumeTask')}</button>}
  </div>;
}

interface Shown { ready: boolean; active: Set<string>; now: Set<string>; past: Set<string>; spoken: { key: string; text: string } }
interface BandProps {
  id: string;
  tasks: TaskView[];
  words: TaskWords;
  /** 已经读到过一次列表。 */
  ready: boolean;
  pollError: string;
  refreshing: boolean;
  onRefresh: () => void;
  onCancel: (id: string) => void;
  onAgain?: (id: string) => void;
}

/** 后台任务一行一个。以前结束的收进一行，其余失败的一直摆出来。 */
export function TaskBand({ id, tasks, words, ready, pollError, refreshing, onRefresh, onCancel, onAgain }: BandProps) {
  const [open, setOpen] = useState(false);
  const band = useRef<HTMLElement>(null), count = useRef<HTMLSpanElement>(null), pastBox = useRef<HTMLDivElement>(null);
  const shown = useRef<Shown>({ ready: false, active: new Set(), now: new Set(), past: new Set(), spoken: { key: '', text: '' } });
  const past = tasks.filter(task => task.past), now = tasks.filter(task => !task.past);
  const token = `${now.map(task => task.id).join('\n')}|${past.length > 0}`;
  const before = shown.current;
  const broken = tasks.filter(task => task.failed && before.active.has(task.id));
  // 第一次读到列表，或者这次有任务刚失败，整批直接到位：错误第一帧就要能看全。
  const skip = !before.ready || broken.length > 0;
  // 这时页面还是旧的。要停的动画得赶在各行测量之前停下，旧失败的影子也得在它离开之前复制。
  if (broken.length) { settle(band.current); dropFading(); }
  else if (before.ready) {
    for (const el of band.current?.querySelectorAll<HTMLElement>(':scope > [data-key]') ?? []) {
      if (past.some(task => task.id === el.dataset.key) && before.now.has(el.dataset.key!)) fade(el, 4);
      if (el === pastBox.current && !past.length) fade(el);
    }
  }
  const after: Shown = {
    ready, active: new Set(tasks.filter(task => task.active).map(task => task.id)), now: new Set(now.map(task => task.id)), past: new Set(past.map(task => task.id)),
    // 同一个版本连续失败两次，文字一样，要换节点才会再播报。
    spoken: broken.length ? { key: broken.map(task => task.id).join(), text: broken.map(task => words.failedFor(task.name)).join('，') } : before.spoken,
  };
  shown.current = after;
  useSmoothHeight(band, token, skip);
  useSlide(band, token, null, skip);
  useLayoutEffect(() => {
    if (skip) return;
    for (const el of band.current?.querySelectorAll<HTMLElement>(':scope > .task-item') ?? []) {
      const key = el.dataset.key!;
      // 收回来的旧失败从折叠行的方向回来；新任务等别的行和面板基本让开再显出来。
      if (before.past.has(key)) arrive(el, 0, 4);
      else if (!before.now.has(key)) arrive(el, 0, 0, .65);
    }
    if (past.length && !before.past.size) arrive(pastBox.current, 0, 0);
    else if (past.length !== before.past.size && !open) appear(count.current, 0, past.length > before.past.size ? -4 : 4);
  }, [token, past.length]);
  const row = (task: TaskView) => <TaskRow key={task.id} task={task} words={words} skip={skip} onCancel={() => onCancel(task.id)} onAgain={onAgain && (() => onAgain(task.id))} />;
  const empty = !tasks.length && !pollError;
  return <section ref={band} class={`task-band${empty ? ' is-empty' : ''}`} aria-label={empty ? undefined : words.band}>
    <span class="sr" aria-live="assertive"><span key={after.spoken.key}>{after.spoken.text}</span></span>
    {pollError && <div class="banner bad row-alert" role="alert"><div class="banner-head"><div class="banner-body">{pollError}</div>
      <button type="button" class="btn" data-verb="refresh" disabled={refreshing} onClick={onRefresh}>{t('refreshJobs')}</button></div></div>}
    {now.map(row)}
    {past.length > 0 && <div ref={pastBox} data-key="past"><Fold id={id} title={words.past} summary={<span ref={count} class="task-count">{t('pastDownloadsCount', { count: past.length })}</span>}
      open={open} onToggle={setOpen}><div class="task-past">{past.map(row)}</div></Fold></div>}
  </section>;
}

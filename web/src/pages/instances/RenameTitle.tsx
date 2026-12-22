import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { ApiError } from '../../api/client';
import { labelOf } from '../../api/label';
import type { Instance } from '../../api/types';
import { Icon } from '../../components/Icon';
import { t } from '../../i18n';
import { resizeFrom } from '../../motion/changes';
import { animate, FLOW, schedule, still, TURN_MS, type Handle } from '../../motion/core';

const MAX_LEN = 40;
/** 输入框至少这么宽，名称更长时和标题一样宽，免得打开时截掉文字。 */
const MIN_WIDTH = 380;
const opacityOf = (el: Element | null) => (el ? Number(getComputedStyle(el).opacity) : 0);

/**
 * 页首的名称。点铅笔后在原地改，回车保存，Escape 取消，没存成时保留输入并说明原因。
 * 标题和输入框的文字在同一个位置，边框从文字外沿展开，按钮贴着边框右沿，状态跟着让位。收回时原路返回，中途反向从眼前的位置接着走。
 */
export function RenameTitle({ instance, onRename, children }: { instance: Instance; onRename: (name: string) => Promise<void>; children: ComponentChildren }) {
  const shown = labelOf(instance), service = instance.Config.Name;
  const [value, setValue] = useState<string | null>(null);
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const [moving, setMoving] = useState(false);
  const box = useRef<HTMLDivElement>(null), text = useRef<HTMLDivElement>(null), frame = useRef<HTMLSpanElement>(null), tail = useRef<HTMLDivElement>(null);
  const pencil = useRef<HTMLButtonElement>(null), buttons = useRef<HTMLDivElement>(null), mark = useRef<HTMLSpanElement>(null), hint = useRef<HTMLParagraphElement>(null);
  const input = useRef<HTMLInputElement>(null), wide = useRef(0);
  const editing = value !== null, token = `${editing}|${editing ? problem : shown}`;
  const last = useRef({ token, editing }), before = useRef<ReturnType<typeof look> | null>(null), runs = useRef<Handle[]>([]);

  function look() {
    const o = box.current!.getBoundingClientRect(), at = (el: Element) => { const r = el.getBoundingClientRect(); return { x: r.left - o.left, y: r.top - o.top }; };
    return {
      box: o.height, width: frame.current!.getBoundingClientRect().width, tail: at(tail.current!), mark: at(mark.current!), hintTop: hint.current ? at(hint.current).y : 0,
      frame: opacityOf(frame.current), buttons: opacityOf(buttons.current), pencil: opacityOf(pencil.current), hint: opacityOf(hint.current),
      words: input.current ? input.current.value.trim() : text.current!.textContent, height: text.current!.offsetHeight,
    };
  }
  // 这时页面上还是旧内容，读到的就是用户眼前的位置。
  if (last.current.token !== token && box.current && !still()) before.current = look();

  useLayoutEffect(() => {
    const from = before.current, was = last.current;
    before.current = null;
    last.current = { token, editing };
    if (was.editing !== editing) {
      const el = editing ? input.current : pencil.current;
      el?.focus({ preventScroll: true });
      // 光标放在末尾，不整段选中，免得文字底色突然一闪。
      if (editing) input.current?.setSelectionRange(value.length, value.length);
    }
    if (!from) return;
    for (const run of runs.current) run.cancel();
    if (hint.current) hint.current.style.top = editing ? '' : `${from.hintTop}px`;
    resizeFrom(box.current!, from.box);
    const to = look(), options = { duration: TURN_MS, easing: FLOW };
    const dim = (el: Element | null, a: number, b: number) => animate(el, [{ opacity: a }, { opacity: b }], options);
    const slide = (el: Element | null, a: { x: number; y: number }, b: { x: number; y: number }) => animate(el, [{ transform: `translate(${a.x - b.x}px,${a.y - b.y}px)` }, { transform: 'none' }], options);
    runs.current = [
      animate(frame.current, [{ width: `${from.width}px`, opacity: from.frame }, { width: `${to.width}px`, opacity: to.frame }], options),
      slide(tail.current, { x: from.tail.x, y: 0 }, { x: to.tail.x, y: 0 }), slide(mark.current, from.mark, to.mark),
      dim(buttons.current, from.buttons, to.buttons), dim(pencil.current, from.pencil, to.pencil), dim(hint.current, from.hint, to.hint),
      schedule(TURN_MS, () => setMoving(false)),
    ];
    // 文字没变就一直留在原处，换了名字或折行变了才淡入。
    if (from.words !== to.words || Math.abs(from.height - to.height) > 4) runs.current.push(animate(text.current!.firstElementChild, [{ opacity: .3 }, { opacity: 1 }], options));
  }, [token]);
  useLayoutEffect(() => () => { for (const run of runs.current) run.cancel(); }, []);

  function turn(next: string | null) { setProblem(''); setMoving(!still()); setValue(next); }
  async function save() {
    const next = value!.trim(), count = [...next].length;
    if (count > MAX_LEN) { setProblem(t('renameTooLong', { max: MAX_LEN, count })); return; }
    if ((next || service) === shown) { turn(null); return; }
    setBusy(true);
    try {
      await onRename(next);
      turn(null);
    } catch (err) {
      setProblem(err instanceof ApiError ? err.message : t('requestFailed'));
      input.current?.focus({ preventScroll: true });
    } finally { setBusy(false); }
  }

  const leaving = (on: boolean) => (on ? {} : { inert: true, 'aria-hidden': true as const });
  return <div ref={box} class="title-block">
    <div class="row"><form class={`title-field${editing ? ' is-editing' : ''}`} onSubmit={e => { e.preventDefault(); if (editing && !busy) void save(); }}
      onKeyDown={e => { if (e.key === 'Escape' && editing && !e.isComposing && !busy) { e.preventDefault(); e.stopPropagation(); turn(null); } }}>
      <div ref={text} class="title-text" style={editing ? { width: `${Math.max(MIN_WIDTH, wide.current)}px` } : undefined}>{editing
        ? <input key="input" ref={input} class="title-input" type="text" autocomplete="off" spellcheck={false} aria-label={t('displayName')} aria-describedby="rename-hint" aria-invalid={Boolean(problem)}
          placeholder={service} value={value} readOnly={busy} onInput={e => { setValue(e.currentTarget.value); setProblem(''); }} />
        : <h1 key="title" class="latin">{shown}</h1>}<span ref={frame} class="title-frame" /></div>
      <div ref={tail} class="title-tail">
        {(editing || moving) && <div key="buttons" ref={buttons} class={`rename-btns${editing ? '' : ' is-leaving'}`} {...leaving(editing)}>
          <button type="submit" class="btn" data-verb="commit" disabled={busy}>{t('save')}</button>
          <button type="button" class="btn ghost" data-verb="cancel" disabled={busy} onClick={() => turn(null)}>{t('cancel')}</button></div>}
        {(!editing || moving) && <button key="pencil" ref={pencil} type="button" class={`icon-btn sm${editing ? ' is-leaving' : ''}`} data-verb="select" aria-label={t('renameEdit')} title={t('renameEdit')} {...leaving(!editing)}
          onClick={() => { wide.current = text.current!.offsetWidth; turn(shown); }}><Icon name="edit" /></button>}</div></form>
      <span ref={mark} class="title-mark">{children}</span></div>
    {(editing || moving) && <p ref={hint} id="rename-hint" class={`field-hint${problem ? ' bad-fg' : ''}${editing ? '' : ' is-leaving'}`} role={problem ? 'alert' : undefined} {...leaving(editing)}>{problem || t('renameHint', { name: service })}</p>}
  </div>;
}

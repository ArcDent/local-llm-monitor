import { useLayoutEffect, useRef } from 'preact/hooks';
import { appear, fade, settle } from '../motion/changes';
import { useSlide, useSmoothHeight } from '../motion/hooks';

interface Props {
  values: string[];
  /** at 是改动的那一行。 */
  onChange: (next: string[], at: number) => void;
  /** 每个框的读屏名称。 */
  label: string;
  removeLabel: string;
  addLabel: string;
  /** 至少留几行。 */
  min?: number;
  /** 最多几行。 */
  max?: number;
  /** 和 values 按位置对应，空字符串表示没问题。 */
  errors?: string[];
  placeholder?: string;
  disabled?: boolean;
  onBlur?: (at: number) => void;
}

/** 一组输入框，一个值一行。模型标识和能填多个值的参数都用它。 */
export function ValueList({ values, onChange, label, removeLabel, addLabel, min = 0, max = Infinity, errors = [], placeholder, disabled, onBlur }: Props) {
  const root = useRef<HTMLDivElement>(null), list = useRef<HTMLDivElement>(null);
  const keys = useRef<string[]>([]), seq = useRef(0), focus = useRef<number | null>(null);
  while (keys.current.length < values.length) keys.current.push(String(++seq.current));
  keys.current.length = values.length;
  const token = keys.current.join();
  useSmoothHeight(list, token);
  useSlide(list, token);
  useLayoutEffect(() => {
    const at = focus.current;
    if (at === null) return;
    focus.current = null;
    const inputs = list.current!.querySelectorAll('input');
    (inputs[at] ?? inputs[at - 1] ?? root.current!.querySelector<HTMLElement>(':scope > .btn'))?.focus({ preventScroll: true });
  }, [token]);
  const problems = errors.join('\n');
  // 错误第一帧就要能看全，正在走的高度立即到位。
  useLayoutEffect(() => { if (problems.trim()) settle(list.current); }, [problems]);

  return <div ref={root} class="value-box">
    <div ref={list} class="value-list">{values.map((value, at) => {
      const key = keys.current[at], error = errors[at];
      return <div key={key} class="value-row" data-key={key}>
        <input class="input mono" type="text" value={value} placeholder={placeholder} disabled={disabled} autocomplete="off" spellcheck={false}
          aria-label={label} aria-invalid={error ? true : undefined}
          onInput={e => { const next = [...values]; next[at] = e.currentTarget.value; onChange(next, at); }} onBlur={() => onBlur?.(at)} />
        <button type="button" class="btn ghost sm" data-verb="danger" disabled={disabled || values.length <= min} onClick={e => {
          fade(e.currentTarget.closest<HTMLElement>('.value-row'));
          keys.current.splice(at, 1);
          focus.current = at;
          onChange(values.filter((_, i) => i !== at), at);
        }}>{removeLabel}</button>
        {error && <p class="field-hint bad-fg" role="alert">{error}</p>}
      </div>;
    })}</div>
    <button type="button" class="btn ghost sm" data-verb="add" disabled={disabled || values.length >= max} onClick={() => {
      focus.current = values.length;
      onChange([...values, ''], values.length);
      requestAnimationFrame(() => appear(list.current?.lastElementChild as HTMLElement | null, 0, -5));
    }}>{addLabel}</button>
  </div>;
}

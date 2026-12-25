import { useEffect, useRef, useState } from 'preact/hooks';
import { t } from '../i18n';
import { copyText } from './copyText';

/** 复制按钮，结果写在按钮上，只在出结果时播报。按钮已经不在了，迟到的结果就丢掉。 */
export function CopyButton({ value, label, text = t('copyCmd'), onResult }: { value: string; label?: string; text?: string; onResult?: (ok: boolean) => void }) {
  const [state, setState] = useState<'' | 'copied' | 'copyFailed'>('');
  const alive = useRef(true), timer = useRef(0);
  useEffect(() => () => { alive.current = false; window.clearTimeout(timer.current); }, []);
  async function copy() {
    const ok = await copyText(value, () => alive.current).then(() => true, () => false);
    if (!alive.current) return;
    setState(ok ? 'copied' : 'copyFailed');
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState(''), 2000);
    onResult?.(ok);
  }
  return <button type="button" class="btn sm" data-verb="copy" aria-label={label && !state ? label : undefined} aria-live={state ? 'polite' : undefined} onClick={() => void copy()}>{state ? t(state) : text}</button>;
}

/** 一条可复制的本机命令。 */
export function CopyCmd({ command, label }: { command: string; label?: string }) {
  return <div class="stack-xs copy-cmd">
    {label && <span class="field-hint">{label}</span>}
    <div class="well copy-cmd-row"><code class="mono">{command}</code><CopyButton value={command} /></div>
  </div>;
}

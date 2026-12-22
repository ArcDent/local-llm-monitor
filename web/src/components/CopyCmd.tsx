import { useState } from 'preact/hooks';
import { t } from '../i18n';

/** 一条可复制的本机命令。 */
export function CopyCmd({ command, label }: { command: string; label?: string }) {
  const [state, setState] = useState<'copyCmd' | 'copied' | 'copyFailed'>('copyCmd');
  function copy() {
    const done = navigator.clipboard?.writeText(command);
    if (!done) { setState('copyFailed'); return; }
    done.then(() => {
      setState('copied');
      window.setTimeout(() => setState('copyCmd'), 1500);
    }, () => setState('copyFailed'));
  }
  return <div class="stack-xs copy-cmd">
    {label && <span class="field-hint">{label}</span>}
    <div class="well copy-cmd-row"><code class="mono">{command}</code>
      <button type="button" class="btn sm" data-verb="copy" onClick={copy}>{t(state)}</button></div>
  </div>;
}

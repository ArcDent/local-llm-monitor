import { useEffect, useRef, useState } from 'preact/hooks';
import { api } from '../../api/client';
import type { FrameworkID, FrameworkProvider, FrameworkVersion } from '../../api/types';
import { t } from '../../i18n';
import { useSmoothHeight } from '../../motion/hooks';
import { parsePathList, reasonOf } from './shared';

/** 手工登记。登记时会运行一次所选程序，读取版本和参数。 */
export function ManualPane({ providers, onCreated, onDirty }: {
  providers: FrameworkProvider[]; onCreated: (created: FrameworkVersion) => Promise<void>; onDirty: (dirty: boolean) => void;
}) {
  const [framework, setFramework] = useState<FrameworkID>('llama.cpp');
  const [path, setPath] = useState('');
  const [libs, setLibs] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const box = useRef<HTMLFormElement>(null);
  const kind = (providers.find(p => p.id === framework) ?? providers[0]).install_kind, byRoot = kind !== 'binary';
  const dirty = Boolean(path.trim() || libs.trim());
  useSmoothHeight(box, `${byRoot}|${error}`);
  useEffect(() => { onDirty(dirty); }, [dirty]);

  async function submit(e: Event) {
    e.preventDefault();
    const trimmed = path.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError('');
    try {
      const created = byRoot ? await api.registerFramework({ framework, install_root: trimmed }) : await api.registerFramework(trimmed, parsePathList(libs));
      setPath('');
      setLibs('');
      await onCreated(created);
    } catch (err) {
      setError(`${reasonOf(err)}${byRoot ? '' : `\n${t('registerLibPathHint')}`}`);
    } finally {
      setBusy(false);
    }
  }
  return <form ref={box} class="stack" aria-label={t('registerFrameworkTitle')} onSubmit={e => void submit(e)}>
    <div class="field-grid">
      <div class="field"><label for="fw-register-framework">{t('frameworkSelectLabel')}</label>
        <select id="fw-register-framework" class="select" disabled={busy} value={framework} onChange={e => { setFramework(e.currentTarget.value as FrameworkID); setError(''); }}>
          {providers.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></div>
      <div class="field"><label for="fw-binary-path">{t(kind === 'bundle' ? 'registerBundleLabel' : byRoot ? 'registerInstallRootLabel' : 'registerBinaryLabel')}</label>
        <input id="fw-binary-path" class="input mono" type="text" value={path} disabled={busy} placeholder={t(kind === 'bundle' ? 'registerBundlePlaceholder' : byRoot ? 'registerInstallRootPlaceholder' : 'registerBinaryPlaceholder')}
          onInput={e => setPath(e.currentTarget.value)} /></div>
      {!byRoot && <div class="field"><label for="fw-lib-paths">{t('registerLibPathsLabel')}</label>
        <input id="fw-lib-paths" class="input mono" type="text" value={libs} disabled={busy} placeholder={t('registerLibPathsPlaceholder')}
          onInput={e => setLibs(e.currentTarget.value)} /></div>}
    </div>
    {error && <div class="banner bad" role="alert"><div class="banner-body">{error}</div></div>}
    <div class="row"><button type="submit" class="btn primary" disabled={busy || !path.trim()}>{t(busy ? 'registering' : 'registerSubmit')}</button></div>
  </form>;
}

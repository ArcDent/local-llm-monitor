import { useEffect, useState } from 'preact/hooks';
import { api } from '../../api/client';
import type { FrameworkDir } from '../../api/types';
import { Fold } from '../../components/Disclosure';
import type { Notice } from '../../components/Notice';
import { t } from '../../i18n';
import { reasonOf } from './shared';

/** 以后安装的版本放在哪个目录，平时只占一行。 */
export function DirectoryFold({ notice }: { notice: Notice }) {
  const [settings, setSettings] = useState<FrameworkDir | null>(null);
  const [path, setPath] = useState('');
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function sync(dir?: string, undoable = true) {
    const before = settings;
    setBusy(true);
    setError('');
    try {
      const result = await (dir === undefined ? api.frameworkDir() : api.setFrameworkDir(dir));
      setSettings(result);
      setPath(result.dir);
      if (dir === undefined) return;
      setOpen(false);
      notice.show(t('dirSaved'), { undo: undoable && before ? () => void sync(before.is_custom ? before.dir : '', false) : undefined });
    } catch (err) {
      setError(reasonOf(err));
      setOpen(true);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => { void sync(); }, []);
  const next = path.trim();
  return <Fold id="fw-dir-fold" title={t('installTo')} summary={settings?.dir ?? (error ? t('unavailable') : t('loadingData'))} mono open={open} onToggle={setOpen}>
    {settings && <form class="fold-body dir-form" onSubmit={e => { e.preventDefault(); if (next.startsWith('/') && next !== settings.dir) void sync(next); }}>
      <input id="fw-dir" class="input mono" aria-label={t('frameworkDir')} value={path} disabled={busy} onInput={e => setPath(e.currentTarget.value)} />
      <button type="submit" class="btn" disabled={busy || !next.startsWith('/') || next === settings.dir}>{t('saveDir')}</button>
      {settings.is_custom && <button type="button" class="btn ghost" data-verb="refresh" title={settings.default_dir} disabled={busy} onClick={() => void sync('')}>{t('restoreDefault')}</button>}
    </form>}
    {error && <div class="banner bad row-alert" role="alert"><div class="banner-head"><div class="banner-body">{error}</div>
      {!settings && <button type="button" class="btn" data-verb="refresh" disabled={busy} onClick={() => void sync()}>{t('retry')}</button>}</div></div>}
  </Fold>;
}

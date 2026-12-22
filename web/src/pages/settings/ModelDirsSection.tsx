import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { api, ApiError } from '../../api/client';
import type { ModelScanResponse, ScannedModel } from '../../api/types';
import { useNotice, type Notice } from '../../components/Notice';
import { t } from '../../i18n';
import { fade } from '../../motion/changes';
import { useSlide, useSmoothHeight } from '../../motion/hooks';
import { formatBytes } from '../instances/frameworkMeta';

function roleLabel(role: ScannedModel['role']): string {
  if (role === 'mmproj') return t('modelRoleMmproj');
  if (role === 'companion') return t('modelRoleCompanion');
  return t('modelRoleMain');
}

interface Props {
  /** 分区是否正在显示。显示时自动扫描一次，目录变了再扫一次。不传时只在点按钮时扫描。 */
  active?: boolean;
  notice?: Notice;
  onDirty?: (dirty: boolean) => void;
  onNavigate?: (path: string) => void;
}

export function ModelDirsSection({ active = false, notice: shared, onDirty, onNavigate }: Props) {
  const own = useNotice(), notice = shared ?? own;
  const [dirs, setDirs] = useState<string[]>([]);
  const [serverRevision, setServerRevision] = useState<string | undefined>(undefined);
  const [revisionConflict, setRevisionConflict] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [newDir, setNewDir] = useState('');
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState('');

  const [scanning, setScanning] = useState(false);
  const [scanResult, setScanResult] = useState<ModelScanResponse | null>(null);
  const [scanError, setScanError] = useState('');

  const mountedRef = useRef(true);
  const dirsVersionRef = useRef(0);
  const serverRevisionRef = useRef<string | undefined>(undefined);
  const loadSeqRef = useRef(0);
  const saveSeqRef = useRef(0);
  const scanSeqRef = useRef(0);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useSmoothHeight(list, dirs);
  useSlide(list, dirs.join('\n'));
  const dirty = Boolean(newDir.trim());
  useEffect(() => { onDirty?.(dirty); }, [dirty]);

  const loadDirs = useCallback(async () => {
    const reqSeq = ++loadSeqRef.current;
    const baseVersion = dirsVersionRef.current;
    setLoading(true);
    setLoadFailed(false);
    try {
      const res = await api.modelDirs();
      if (!mountedRef.current || reqSeq !== loadSeqRef.current || baseVersion !== dirsVersionRef.current) return;
      dirsVersionRef.current++;
      scanSeqRef.current++;
      setScanning(false);
      setScanResult(null);
      setScanError('');
      setDirs(Array.isArray(res?.dirs) ? res.dirs : []);
      const nextRev = typeof res?.revision === 'string' ? res.revision : undefined;
      serverRevisionRef.current = nextRev;
      setServerRevision(nextRev);
      setRevisionConflict(false);
      setActionError('');
      setLoadedOnce(true);
    } catch {
      if (!mountedRef.current || reqSeq !== loadSeqRef.current) return;
      // Keep the rest of SettingsPage unaffected when modelDirs is unavailable.
      setLoadFailed(true);
    } finally {
      if (mountedRef.current && reqSeq === loadSeqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void loadDirs();
    return () => {
      mountedRef.current = false;
    };
  }, [loadDirs]);

  const editBlocked = saving || loading || !loadedOnce || loadFailed || revisionConflict;

  async function saveDirs(next: string[], done: string, { clearInput = false, undo }: { clearInput?: boolean; undo?: () => void } = {}) {
    if (editBlocked) return;
    setSaving(true);
    setActionError('');
    setRevisionConflict(false);
    const reqSaveSeq = ++saveSeqRef.current;
    const baseRevision = serverRevision;
    try {
      const res = await api.setModelDirs(next, baseRevision);
      if (!mountedRef.current || reqSaveSeq !== saveSeqRef.current) return;
      dirsVersionRef.current++;
      scanSeqRef.current++;
      setScanning(false);
      setScanResult(null);
      setScanError('');
      setDirs(Array.isArray(res?.dirs) ? res.dirs : next);
      const nextRev = typeof res?.revision === 'string' ? res.revision : undefined;
      serverRevisionRef.current = nextRev;
      setServerRevision(nextRev);
      setLoadedOnce(true);
      setLoadFailed(false);
      setRevisionConflict(false);
      if (clearInput) setNewDir('');
      notice.show(done, { undo });
    } catch (err) {
      if (!mountedRef.current || reqSaveSeq !== saveSeqRef.current) return;
      if (err instanceof ApiError && err.status === 409 && err.code === 'revision_conflict') {
        setRevisionConflict(true);
        setActionError(err.message || t('modelDirsRevisionConflict'));
      } else {
        setActionError(err instanceof ApiError ? err.message : t('requestFailed'));
      }
    } finally {
      if (mountedRef.current && reqSaveSeq === saveSeqRef.current) setSaving(false);
    }
  }

  function handleAdd(e: Event) {
    e.preventDefault();
    if (editBlocked) return;
    const trimmed = newDir.trim();
    if (!trimmed) return;
    if (!trimmed.startsWith('/')) {
      setActionError(t('modelDirAbsoluteRequired'));
      return;
    }
    if (dirs.includes(trimmed)) {
      setActionError(t('modelDirDuplicate'));
      return;
    }
    void saveDirs([...dirs, trimmed], t('modelDirsSaved'), { clearInput: true });
    input.current?.focus({ preventScroll: true });
  }

  // 撤销时列表可能已经更新过，用当时最新的一份提交。
  const latest = useRef({ dirs, saveDirs });
  latest.current = { dirs, saveDirs };
  function handleRemove(target: string, row: HTMLElement | null) {
    if (editBlocked) return;
    const at = dirs.indexOf(target);
    fade(row);
    void saveDirs(dirs.filter(dir => dir !== target), t('modelDirRemoved'), { undo: () => {
      const now = latest.current;
      if (now.dirs.includes(target)) return;
      void now.saveDirs([...now.dirs.slice(0, at), target, ...now.dirs.slice(at)], t('modelDirsSaved'));
    } });
  }

  async function handleScan() {
    if (scanning) return;
    const reqScanSeq = ++scanSeqRef.current;
    const startVersion = dirsVersionRef.current;
    const startRevision = serverRevisionRef.current;
    setScanning(true);
    setScanError('');
    try {
      const res = await api.scanModels();
      if (
        !mountedRef.current ||
        reqScanSeq !== scanSeqRef.current ||
        startVersion !== dirsVersionRef.current ||
        startRevision !== serverRevisionRef.current
      ) {
        return;
      }
      setScanResult(res);
    } catch (err) {
      if (
        !mountedRef.current ||
        reqScanSeq !== scanSeqRef.current ||
        startVersion !== dirsVersionRef.current ||
        startRevision !== serverRevisionRef.current
      ) {
        return;
      }
      setScanError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      if (mountedRef.current && reqScanSeq === scanSeqRef.current) setScanning(false);
    }
  }

  useEffect(() => {
    if (active && loadedOnce && dirs.length && !scanResult && !scanning) void handleScan();
  }, [active, loadedOnce, dirs]);

  const missingShardModels = (scanResult?.models ?? []).filter(m => (m.missing_shards?.length ?? 0) > 0);

  return <>
    <div class="pick-head"><h2>{t('modelDirsTitle')}</h2>
      <button type="button" class="btn ghost sm" data-verb="refresh" disabled={scanning || saving} onClick={() => void handleScan()}>
        {t(scanning ? 'modelScanning' : scanResult ? 'modelRescanButton' : 'modelScanButton')}</button></div>
    {loadFailed && <div class="banner warn block-gap" role="status"><div class="banner-head"><div class="banner-body">{t('modelDirsLoadFallback')}</div>
      <button type="button" class="btn" data-verb="refresh" disabled={loading} onClick={() => void loadDirs()}>{t('modelDirsReload')}</button></div></div>}
    {loading && !dirs.length && !loadFailed ? <p class="soft">{t('loadingData')}</p>
      : !dirs.length ? <p class="soft">{t('modelDirsEmpty')}</p>
        : <div ref={list} class="line-list">{dirs.map(dir => <div key={dir} data-key={dir} class="line-item"><div class="line-row slim">
          <code class="mono line-main">{dir}</code>
          <button type="button" class="btn ghost sm" data-verb="remove" aria-label={t('modelDirRemoveAria', { dir })} disabled={editBlocked}
            onClick={e => handleRemove(dir, e.currentTarget.closest<HTMLElement>('.line-item'))}>{t('modelDirRemoveButton')}</button>
        </div></div>)}</div>}
    <form class="add-row" onSubmit={handleAdd}>
      <input ref={input} id="model-dir-input" class="input mono" type="text" aria-label={t('modelDirInputLabel')} value={newDir} placeholder={t('modelDirInputPlaceholder')}
        disabled={editBlocked} onInput={e => { setNewDir(e.currentTarget.value); setActionError(''); }} />
      <button type="submit" class="btn" data-verb="add" disabled={editBlocked || !newDir.trim()}>{t(saving ? 'saving' : 'modelDirAddButton')}</button>
    </form>
    {actionError && <div class="banner bad model-warn" role="alert"><div class="banner-head">
      <div class="banner-body">{actionError}{revisionConflict && `\n${t('modelDirsRevisionConflictHint')}`}</div>
      {revisionConflict && <button type="button" class="btn" data-verb="refresh" disabled={loading || saving} onClick={() => void loadDirs()}>{t('modelDirsReload')}</button>}
    </div></div>}
    {scanError && <div class="banner bad model-warn" role="alert"><div class="banner-body">{scanError}</div></div>}

    {scanResult && <div class="list-group">
      <div class="pick-head"><h2>{t('modelScanTitle')}</h2>{scanResult.models.length > 0 && <span class="soft num">{t('modelScanSummary', { count: scanResult.models.length })}</span>}</div>
      {scanResult.truncated && <div class="banner warn block-gap" role="status"><div class="banner-body">{t('modelScanTruncated')}</div></div>}
      {Boolean(scanResult.warnings?.length) && <div class="banner warn block-gap" role="status"><div class="banner-body">{scanResult.warnings!.join('\n')}</div></div>}
      {missingShardModels.length > 0 && <div class="banner warn block-gap" role="status"><div class="banner-title">{t('modelMissingShardsTitle')}</div>
        <div class="banner-body">{missingShardModels.map(model => t('modelMissingShardsLine', {
          name: model.name, path: model.path, shards: (model.missing_shards ?? []).join(', '),
        })).join('\n')}</div></div>}
      {!scanResult.models.length ? <p class="soft">{t('modelScanEmpty')}</p> : <div class="line-list">{scanResult.models.map(model => {
        const missing = model.missing_shards?.length ?? 0;
        return <div key={model.path} class="line-item"><div class="line-row">
          <div class="line-main"><span class="line-name">{model.name}</span><div class="line-sub">
            <span>{formatBytes(model.size_bytes)}</span>
            {model.shard_count > 1 && <span>{t('modelShardCount', { count: model.shard_count })}</span>}
            {missing > 0 && <span class="status-mark"><i class="status-dot bad" />{t('modelMissingShardsBadge', { count: missing })}</span>}
            <span class="mono">{model.path.slice(0, model.path.lastIndexOf('/')) || '/'}</span></div></div>
          {model.role !== 'model' ? <span class="soft line-end">{roleLabel(model.role)}</span>
            : onNavigate && <button type="button" class="btn" data-verb="link" onClick={() => onNavigate(`/launch?model=${encodeURIComponent(model.path)}`)}>{t('navLaunch')}</button>}
        </div></div>;
      })}</div>}
    </div>}
    {!shared && notice.node}
  </>;
}

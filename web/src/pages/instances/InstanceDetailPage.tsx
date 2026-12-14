import { useCallback, useEffect, useState } from 'preact/hooks';
import { api, ApiError } from '../../api/client';
import type { ApiFailure, FrameworkVersion, InstanceConfig, InstanceDetail, InstanceInfo, Rollback } from '../../api/types';
import { session } from '../../auth/session';
import { t } from '../../i18n';
import { ArgsEditor } from './ArgsEditor';
import { AutostartOrderCard } from './AutostartOrderCard';
import { ManualEditModal } from './ManualEditModal';

export interface InstanceDetailPageProps {
  instanceId: string;
  onNavigate?: (path: string) => void;
}

type PendingWrite =
  | { kind: 'save'; config: InstanceConfig; summary: string }
  | { kind: 'rollback'; body: Rollback };

function formatTime(ts: number): string {
  if (!ts) return t('none');
  return new Date(ts).toLocaleString();
}

export function InstanceDetailPage({ instanceId, onNavigate }: InstanceDetailPageProps) {
  const [detail, setDetail] = useState<InstanceDetail | null>(null);
  const [command, setCommand] = useState('');
  const [frameworks, setFrameworks] = useState<FrameworkVersion[]>([]);
  const [allInstances, setAllInstances] = useState<InstanceInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [revisionConflict, setRevisionConflict] = useState(false);
  const [notice, setNotice] = useState('');
  const [manualEdit, setManualEdit] = useState<{ detail: ApiFailure; pending: PendingWrite } | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const isRemote = session.value?.scope === 'remote';

  const loadAll = useCallback(async (preserveError = false) => {
    setLoading(true);
    if (!preserveError) {
      setError('');
      setRevisionConflict(false);
    }
    try {
      const [det, cmd, fwRes, listRes] = await Promise.all([
        api.instance(instanceId),
        api.commandPreview(instanceId),
        api.frameworks(),
        api.instances(),
      ]);
      setDetail(det);
      setCommand(cmd.command);
      setFrameworks(fwRes.frameworks ?? []);
      setAllInstances(listRes.instances ?? []);
    } catch (err) {
      if (!preserveError) {
        setError(err instanceof ApiError ? err.message : t('requestFailed'));
      }
    } finally {
      setLoading(false);
    }
  }, [instanceId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  function navigateTo(path: string) {
    if (onNavigate) {
      onNavigate(path);
    } else {
      window.history.pushState(null, '', path);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
  }

  async function runLifecycle(action: 'start' | 'stop' | 'restart') {
    setBusy(true);
    setError('');
    setRevisionConflict(false);
    setNotice('');
    let hadError = false;
    try {
      await api[action](instanceId);
      setNotice(t('actionSucceeded'));
    } catch (err) {
      hadError = true;
      setError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setBusy(false);
      await loadAll(hadError);
    }
  }

  async function executeSave(config: InstanceConfig, summary: string, forceOverwrite = false): Promise<boolean> {
    setBusy(true);
    setError('');
    setRevisionConflict(false);
    setNotice('');
    try {
      const baseRevisionId = detail?.instance.CurrentRevisionID;
      await api.saveInstance(instanceId, {
        config,
        ...(baseRevisionId ? { base_revision_id: baseRevisionId } : {}),
        ...(summary ? { summary } : {}),
        ...(forceOverwrite ? { force_overwrite: true } : {}),
      });
      setManualEdit(null);
      setNotice(t('saveConfigSuccess'));
      await loadAll();
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === 'manual_edit') {
        setManualEdit({ detail: err.detail, pending: { kind: 'save', config, summary } });
      } else if (err instanceof ApiError && err.status === 409 && err.code === 'revision_conflict') {
        setManualEdit(null);
        setRevisionConflict(true);
        setError(err.message || t('revisionConflictError'));
      } else {
        setManualEdit(null);
        setError(err instanceof ApiError ? err.message : t('requestFailed'));
      }
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function executeRollback(body: Rollback, forceOverwrite = false) {
    setBusy(true);
    setError('');
    setRevisionConflict(false);
    setNotice('');
    try {
      const payload: Rollback = forceOverwrite ? { ...body, force_overwrite: true } : body;
      await api.rollback(instanceId, payload);
      setManualEdit(null);
      setNotice('last_healthy' in body ? t('rollbackLastHealthyDone') : t('rollbackSavedRestartHint'));
      await loadAll();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.code === 'manual_edit') {
        setManualEdit({ detail: err.detail, pending: { kind: 'rollback', body } });
      } else {
        setManualEdit(null);
        setError(err instanceof ApiError ? err.message : t('requestFailed'));
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleOverwriteConfirm() {
    if (!manualEdit) return;
    const { pending } = manualEdit;
    if (pending.kind === 'save') {
      await executeSave(pending.config, pending.summary, true);
    } else {
      await executeRollback(pending.body, true);
    }
  }

  async function handleConfirmDelete() {
    if (isRemote) return;
    setBusy(true);
    setError('');
    setRevisionConflict(false);
    try {
      await api.deleteInstance(instanceId);
      setDeleteOpen(false);
      navigateTo('/');
    } catch (err) {
      setDeleteOpen(false);
      setError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setBusy(false);
    }
  }

  if (loading && !detail) {
    return <main class="wrap stack" aria-label={t('instanceDetailTitle')}>
      <p class="muted">{t('loadingData')}</p>
    </main>;
  }

  if (!detail) {
    return <main class="wrap stack" aria-label={t('instanceDetailTitle')}>
      <div class="row">
        <a href="/" class="btn sm" onClick={e => { e.preventDefault(); navigateTo('/'); }}>
          {t('backToDashboard')}
        </a>
      </div>
      {error && <div class="banner critical" role="alert">{error}</div>}
      <button type="button" class="btn" onClick={() => void loadAll()}>{t('retry')}</button>
    </main>;
  }

  const { instance, status } = detail;
  const cfg = instance.Config;
  const fw = frameworks.find(item => item.id === cfg.FrameworkVersionID);
  const revisions = [...(detail.revisions ?? [])].sort((a, b) => b.RevNum - a.RevNum);
  const hasFailureContext = status.State === 'failed' || status.CrashLoop || Boolean(status.TailLogs) || Boolean(status.Reason);
  const stateCls = status.State === 'running' ? 'good'
    : status.State === 'starting' ? 'warning'
    : status.State === 'failed' ? 'critical' : '';

  return <main class="wrap stack" aria-label={t('instanceDetailTitle')}>
    <header class="page-head">
      <div class="stack-sm">
        <div class="row">
          <a href="/" class="btn sm" onClick={e => { e.preventDefault(); navigateTo('/'); }}>
            {t('backToDashboard')}
          </a>
          <h1>{cfg.Name}</h1>
          <span class={`badge ${stateCls}`}>{t(status.State)}</span>
          {status.CrashLoop && <span class="badge critical">{t('crashLoop')}</span>}
        </div>
        <div class="muted mono">{instance.UnitName} · {cfg.ListenHost}:{cfg.ListenPort}</div>
      </div>

      <div class="row">
        <button
          type="button"
          class="btn primary"
          disabled={busy || status.State === 'running' || status.State === 'starting' || status.State === 'unavailable'}
          onClick={() => void runLifecycle('start')}
        >
          {t('start')}
        </button>
        <button
          type="button"
          class="btn"
          disabled={busy || status.State === 'stopped' || status.State === 'unavailable'}
          onClick={() => void runLifecycle('stop')}
        >
          {t('stop')}
        </button>
        <button
          type="button"
          class="btn"
          disabled={busy || status.State === 'unavailable'}
          onClick={() => void runLifecycle('restart')}
        >
          {t('restart')}
        </button>
        <button type="button" class="btn" disabled={busy || loading} onClick={() => void loadAll()}>
          {t('refresh')}
        </button>
      </div>
    </header>

    {error && <div class="banner critical" role="alert">
      <div>{error}</div>
      {revisionConflict && <div class="row" style={{ marginTop: '8px' }}>
        <span class="muted">{t('revisionConflictHint')}</span>
        <button type="button" class="btn sm" disabled={busy || loading} onClick={() => void loadAll()}>
          {t('refresh')}
        </button>
      </div>}
    </div>}
    {notice && <div class="banner good" role="status">{notice}</div>}

    {instance.NextStartBlockedReason && <div class="banner warning" role="alert">
      <strong>{t('nextStartBlocked')}</strong>
      <div>{instance.NextStartBlockedReason}</div>
    </div>}

    {status.CrashLoop && <div class="banner critical" role="alert">
      <strong>{t('crashLoop')}</strong>
      <div>{t('crashLoopDesc', { count: status.NRestarts })}</div>
    </div>}

    {hasFailureContext && <section class="card stack-sm" aria-label={t('failureLogsTitle')}>
      <div class="section-head">
        <h2>{t('failureLogsTitle')}</h2>
        {instance.LastHealthyRevisionID && <button
          type="button"
          class="btn primary"
          disabled={busy}
          onClick={() => void executeRollback({ last_healthy: true })}
        >
          {t('rollbackLastHealthy')}
        </button>}
      </div>
      {status.Reason && <div><strong>{t('failure')}</strong>: {status.Reason}</div>}
      {status.TailLogs && <pre class="log-pre">{status.TailLogs}</pre>}
    </section>}

    <section class="card stack-sm">
      <dl class="kv-grid">
        <div class="kv-item"><dt>{t('instanceUnit')}</dt><dd class="mono">{instance.UnitName}</dd></div>
        <div class="kv-item"><dt>{t('address')}</dt><dd class="mono">{cfg.ListenHost}:{cfg.ListenPort}</dd></div>
        <div class="kv-item">
          <dt>{t('framework')}</dt>
          <dd class="mono">{fw ? `${fw.framework} ${fw.version}` : cfg.FrameworkVersionID}</dd>
        </div>
        <div class="kv-item"><dt>{t('modelPath')}</dt><dd class="mono">{cfg.ModelPath}</dd></div>
        {cfg.OriginalUnitName && <div class="kv-item"><dt>{t('originalUnit')}</dt><dd class="mono">{cfg.OriginalUnitName}</dd></div>}
      </dl>
    </section>

    <section class="card stack-sm" aria-label={t('commandPreviewTitle')}>
      <h2>{t('commandPreviewTitle')}</h2>
      <p class="muted">{t('commandPreviewHint')}</p>
      <pre class="code-pre">{command || t('unavailable')}</pre>
    </section>

    <ArgsEditor
      config={cfg}
      framework={fw}
      isRemote={isRemote}
      busy={busy}
      onSave={(nextConfig, summaryText) => executeSave(nextConfig, summaryText, false)}
    />

    <section class="card stack-sm" aria-label={t('revisionsTitle')}>
      <h2>{t('revisionsTitle')}</h2>
      {!revisions.length ? <p class="muted">{t('noRevisions')}</p> : <div class="table-wrap">
        <table class="tbl">
          <thead>
            <tr>
              <th>{t('revNum')}</th>
              <th>{t('revTime')}</th>
              <th>{t('revSummary')}</th>
              <th>{t('revStatus')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {revisions.map(rev => {
              const isCurrent = rev.ID === instance.CurrentRevisionID;
              const isLastHealthy = rev.ID === instance.LastHealthyRevisionID;
              return <tr key={rev.ID}>
                <td class="num">
                  <div class="row">
                    <span>#{rev.RevNum}</span>
                    {isCurrent && <span class="badge info">{t('revCurrent')}</span>}
                    {isLastHealthy && <span class="badge good">{t('revLastHealthy')}</span>}
                  </div>
                </td>
                <td class="muted">{formatTime(rev.CreatedAt)}</td>
                <td>{rev.Summary || t('none')}</td>
                <td>
                  <span class={`badge ${rev.StartSucceeded ? 'good' : ''}`}>
                    {rev.StartSucceeded ? t('revStartOk') : t('revStartUnverified')}
                  </span>
                </td>
                <td>
                  <button
                    type="button"
                    class="btn sm"
                    disabled={busy || isCurrent}
                    onClick={() => void executeRollback({ revision_id: rev.ID })}
                  >
                    {t('rollbackToRev')}
                  </button>
                </td>
              </tr>;
            })}
          </tbody>
        </table>
      </div>}
    </section>

    <AutostartOrderCard
      currentInstanceId={instance.ID}
      instances={allInstances}
      isRemote={isRemote}
      onSaved={() => loadAll()}
    />

    <section class="card stack-sm" aria-label={t('dangerZoneTitle')}>
      <div class="section-head">
        <div class="row">
          <h2>{t('dangerZoneTitle')}</h2>
          {isRemote && <span class="badge">{t('localOnlyBadge')}</span>}
        </div>
        <button type="button" class="btn danger" disabled={busy || isRemote} onClick={() => setDeleteOpen(true)}>
          {t('deleteInstance')}
        </button>
      </div>
      <p class="muted">{t('dangerZoneHint')}</p>
    </section>

    {manualEdit && <ManualEditModal
      detail={manualEdit.detail}
      busy={busy}
      onOverwrite={() => void handleOverwriteConfirm()}
      onAbandon={() => setManualEdit(null)}
    />}

    {deleteOpen && <div class="modal-backdrop">
      <div class="modal" role="dialog" aria-modal="true" aria-label={t('deleteModalTitle')}>
        <h2>{t('deleteModalTitle')}</h2>
        <p>{t('deleteModalBody', { name: cfg.Name, unit: instance.UnitName })}</p>
        <div class="modal-actions">
          <button type="button" class="btn" onClick={() => setDeleteOpen(false)} disabled={busy}>
            {t('cancel')}
          </button>
          <button type="button" class="btn danger" onClick={() => void handleConfirmDelete()} disabled={busy}>
            {t('confirmDelete')}
          </button>
        </div>
      </div>
    </div>}
  </main>;
}

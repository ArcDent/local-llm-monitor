import { useSignal } from '@preact/signals';
import { useCallback, useEffect, useState } from 'preact/hooks';
import { api, ApiError } from '../../api/client';
import type { ConfirmRequest, DiscoveredService, InstanceInfo, Proposal, SwitchJob } from '../../api/types';
import { ModalFrame } from '../../components/ModalFrame';
import { t } from '../../i18n';
import { isJobTerminal, JobPanel } from './JobPanel';
import { ProposalPanel } from './ProposalPanel';

export interface TakeoverPageProps {
  onNavigate?: (path: string) => void;
}

export function TakeoverPage({ onNavigate }: TakeoverPageProps) {
  const [services, setServices] = useState<DiscoveredService[]>([]);
  const [instances, setInstances] = useState<InstanceInfo[]>([]);
  const [jobs, setJobs] = useState<SwitchJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [error, setError] = useState('');

  const [proposal, setProposal] = useState<{ unitName: string; data: Proposal } | null>(null);
  const [previewBusy, setPreviewBusy] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  const [activeJob, setActiveJob] = useState<SwitchJob | null>(null);
  const restoreTarget = useSignal<InstanceInfo | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError('');
    setLoadError(false);
    try {
      const [svcRes, instRes, jobRes] = await Promise.all([
        api.services(),
        api.instances(),
        api.jobs(),
      ]);
      setServices(svcRes.services ?? []);
      setInstances(instRes.instances ?? []);
      const list = jobRes.jobs ?? [];
      setJobs(list);
      setActiveJob(prev => {
        if (!prev) return list.find(j => !isJobTerminal(j.State)) ?? null;
        return list.find(j => j.ID === prev.ID) ?? prev;
      });
      setLoaded(true);
    } catch (err) {
      setLoadError(true);
      setError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (!activeJob || isJobTerminal(activeJob.State)) return;
    let cancelled = false;
    const jobId = activeJob.ID;
    const timer = window.setTimeout(async () => {
      try {
        const latest = await api.job(jobId);
        if (cancelled) return;
        setActiveJob(latest);
        setJobs(prev => [latest, ...prev.filter(j => j.ID !== latest.ID)]);
        if (isJobTerminal(latest.State)) {
          void loadAll();
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof ApiError ? err.message : t('requestFailed'));
        }
      }
    }, 1000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeJob, loadAll]);

  async function handlePreview(unitName: string) {
    setPreviewBusy(unitName);
    setError('');
    try {
      const data = await api.createProposal(unitName);
      setProposal({ unitName, data });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setPreviewBusy('');
    }
  }

  async function handleConfirmSwitch(req: ConfirmRequest) {
    setActionBusy(true);
    setError('');
    try {
      // Only proposal_id, confirm_diffs and optional health_timeout_sec are submitted.
      const job = await api.switchService({
        proposal_id: req.proposal_id,
        confirm_diffs: req.confirm_diffs,
        health_timeout_sec: req.health_timeout_sec,
      });
      setActiveJob(job);
      setJobs(prev => [job, ...prev.filter(j => j.ID !== job.ID)]);
      setProposal(null);
      if (isJobTerminal(job.State)) {
        void loadAll();
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('requestFailed'));
      // Refresh jobs because a synchronous backend switch failure may have recorded a rolled_back/failed job.
      try {
        const jobRes = await api.jobs();
        const list = jobRes.jobs ?? [];
        setJobs(list);
        const match = list.find(j => j.ProposalID === req.proposal_id) ?? list[0] ?? null;
        if (match) setActiveJob(match);
      } catch {
        // Keep the primary error visible.
      }
    } finally {
      setActionBusy(false);
    }
  }

  async function handleConfirmRestore() {
    if (!restoreTarget.value || actionBusy) return;
    const targetId = restoreTarget.value.instance.ID;
    setActionBusy(true);
    setError('');
    try {
      const job = await api.restore(targetId);
      setActiveJob(job);
      setJobs(prev => [job, ...prev.filter(j => j.ID !== job.ID)]);
      setActionBusy(false);
      restoreTarget.value = null;
      if (isJobTerminal(job.State)) {
        void loadAll();
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('requestFailed'));
      try {
        const jobRes = await api.jobs();
        const list = jobRes.jobs ?? [];
        setJobs(list);
        const match = list.find(j => j.InstanceID === targetId && j.Direction === 'restore') ?? list[0] ?? null;
        if (match) setActiveJob(match);
      } catch {
        // Keep the primary error visible.
      }
      // Re-enable trigger button before closing ModalFrame so focus returns to it.
      setActionBusy(false);
      restoreTarget.value = null;
    } finally {
      setActionBusy(false);
    }
  }

  const takenOver = instances.filter(item => Boolean(item.instance.Config.OriginalUnitName) && !item.instance.DeletedAt);
  const hasJobs = Boolean(activeJob) || jobs.length > 0;
  const hasAnySection = services.length > 0 || Boolean(proposal) || hasJobs || takenOver.length > 0;
  const showAllEmpty = loaded && !loading && !loadError && !error && !hasAnySection;

  return <main class="wrap stack" aria-label={t('takeoverTitle')}>
    <header class="page-head">
      <h1>{t('takeoverTitle')}</h1>
      <div class="row">
        <button type="button" class="btn" onClick={() => void loadAll()} disabled={loading}>
          {t('refresh')}
        </button>
      </div>
    </header>

    {error && <div class="banner critical" role="alert">
      <div>{error}</div>
      {loadError && <div class="row" style={{ marginTop: '8px' }}>
        <button type="button" class="btn sm" onClick={() => void loadAll()} disabled={loading}>
          {t('retry')}
        </button>
      </div>}
    </div>}

    {loading && !loaded && !hasAnySection && <p class="muted">{t('loadingData')}</p>}

    {showAllEmpty && <section class="card stack" style={{ alignItems: 'center', textAlign: 'center', padding: '36px 20px' }}>
      <p class="muted" style={{ margin: 0 }}>{t('takeoverEmptyState')}</p>
      <button type="button" class="btn primary" onClick={() => void loadAll()} disabled={loading}>
        {t('refresh')}
      </button>
    </section>}

    {services.length > 0 && <section class="card stack-sm" aria-label={t('discoveredServices')}>
      <div class="section-head">
        <h2>{t('discoveredServices')}</h2>
        {loading && <span class="muted">{t('loadingData')}</span>}
      </div>
      <div class="table-wrap">
        <table class="tbl">
          <thead>
            <tr>
              <th>{t('pid')}</th>
              <th>{t('serviceUnit')}</th>
              <th>{t('runMode')}</th>
              <th>{t('address')}</th>
              <th>{t('modelsList')}</th>
              <th>{t('binaryPath')}</th>
              <th>{t('takeoverStatus')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {services.map(svc => {
              const fallbackReason = svc.Mode === 'router'
                ? t('ineligibleRouterFallback')
                : t('ineligibleNonUnitFallback');
              const reason = svc.IneligibleReason || fallbackReason;
              const isPreviewing = Boolean(previewBusy) && previewBusy === svc.UnitName;
              return <tr key={`${svc.PID}-${svc.UnitName}`}>
                <td class="num">{svc.PID}</td>
                <td class="mono">{svc.UnitName || t('noIndependentUnit')}</td>
                <td>{svc.Mode === 'router' ? t('modeRouter') : t('modeDirect')}</td>
                <td class="mono">{svc.ListenHost}:{svc.ListenPort}</td>
                <td class="mono">{svc.Models?.length ? svc.Models.join(', ') : t('unavailable')}</td>
                <td class="mono">{svc.BinaryPath}</td>
                <td>
                  {svc.TakeoverEligible
                    ? <span class="badge good">{t('takeoverEligible')}</span>
                    : <div class="stack-sm">
                      <span class="badge warning">{t('takeoverIneligible')}</span>
                      <span class="muted">{reason}</span>
                    </div>}
                </td>
                <td>
                  <button
                    type="button"
                    class="btn sm primary"
                    disabled={!svc.TakeoverEligible || !svc.UnitName || Boolean(previewBusy) || actionBusy}
                    onClick={() => void handlePreview(svc.UnitName)}
                  >
                    {isPreviewing ? t('previewing') : t('previewTakeover')}
                  </button>
                </td>
              </tr>;
            })}
          </tbody>
        </table>
      </div>
    </section>}

    {proposal && <ProposalPanel
      key={proposal.data.proposal_id}
      proposal={proposal.data}
      unitName={proposal.unitName}
      busy={actionBusy}
      onConfirm={req => void handleConfirmSwitch(req)}
      onCancel={() => setProposal(null)}
    />}

    {hasJobs && <JobPanel activeJob={activeJob} jobs={jobs} onSelectJob={setActiveJob} />}

    {takenOver.length > 0 && <section class="card stack-sm" aria-label={t('takenOverInstances')}>
      <h2>{t('takenOverInstances')}</h2>
      <div class="table-wrap">
        <table class="tbl">
          <thead>
            <tr>
              <th>{t('instanceName')}</th>
              <th>{t('managedUnit')}</th>
              <th>{t('originalUnit')}</th>
              <th>{t('address')}</th>
              <th>{t('status')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {takenOver.map(item => {
              const { instance, status } = item;
              const detailPath = `/instances/${encodeURIComponent(instance.ID)}`;
              return <tr key={instance.ID}>
                <td>
                  <a
                    href={detailPath}
                    onClick={e => {
                      if (onNavigate) {
                        e.preventDefault();
                        onNavigate(detailPath);
                      }
                    }}
                  >
                    {instance.Config.Name}
                  </a>
                </td>
                <td class="mono">{instance.UnitName}</td>
                <td class="mono">{instance.Config.OriginalUnitName}</td>
                <td class="mono">{instance.Config.ListenHost}:{instance.Config.ListenPort}</td>
                <td><span class="badge">{t(status.State)}</span></td>
                <td>
                  <button
                    type="button"
                    class="btn sm"
                    disabled={actionBusy}
                    onClick={() => { restoreTarget.value = item; }}
                  >
                    {t('restoreOriginal')}
                  </button>
                </td>
              </tr>;
            })}
          </tbody>
        </table>
      </div>
    </section>}

    <ModalFrame open={Boolean(restoreTarget.value)} label={t('restoreModalTitle')}>
      {restoreTarget.value && <>
        <h2>{t('restoreModalTitle')}</h2>
        <p>{t('restoreModalBody', {
          managedUnit: restoreTarget.value.instance.UnitName,
          originalUnit: restoreTarget.value.instance.Config.OriginalUnitName,
        })}</p>
        <div class="modal-actions">
          <button type="button" class="btn" onClick={() => { restoreTarget.value = null; }} disabled={actionBusy}>
            {t('cancel')}
          </button>
          <button type="button" class="btn primary" onClick={() => void handleConfirmRestore()} disabled={actionBusy}>
            {t('confirm')}
          </button>
        </div>
      </>}
    </ModalFrame>
  </main>;
}

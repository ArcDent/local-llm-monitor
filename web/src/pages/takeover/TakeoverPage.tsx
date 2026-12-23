import { useSignal } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { api, ApiError } from '../../api/client';
import { labelOf } from '../../api/label';
import type { ConfirmRequest, DiscoveredService, InstanceInfo, Proposal, SwitchJob } from '../../api/types';
import { Disclosure } from '../../components/Disclosure';
import { ModalFrame } from '../../components/ModalFrame';
import { t } from '../../i18n';
import { arrive, fade } from '../../motion/changes';
import { useSlide } from '../../motion/hooks';
import { stateLabel, stateTone } from '../settings/HardwareSection';
import { isJobFailed, isJobTerminal, JobHistory, JobPanel } from './JobPanel';
import { ProposalPanel } from './ProposalPanel';

export interface TakeoverPageProps {
  onNavigate?: (path: string) => void;
}

const reasonOf = (err: unknown) => err instanceof ApiError ? err.message : t('requestFailed');

/** 打开页面时先摆出来的任务：正在跑的；没有就找还没处理完的失败任务，同一个实例后来又有别的结果就不算。 */
function pickJob(jobs: SwitchJob[]): SwitchJob | null {
  return jobs.find(job => !isJobTerminal(job.State))
    ?? jobs.find((job, i) => isJobFailed(job.State) && !jobs.slice(0, i).some(later => later.InstanceID === job.InstanceID)) ?? null;
}

function Group({ title, children }: { title: string; children: ComponentChildren }) {
  return <section class="list-group" aria-label={title} data-key={title}><div class="pick-head"><h2>{title}</h2></div><div class="line-list">{children}</div></section>;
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
  const [retry, setRetry] = useState(0);
  const restoreTarget = useSignal<InstanceInfo | null>(null);
  const page = useRef<HTMLDivElement>(null);
  const started = useRef(false);
  const scanSeq = useRef(0);

  const loadAll = useCallback(async () => {
    const seq = ++scanSeq.current;
    setLoading(true);
    setError('');
    setLoadError(false);
    try {
      const [svcRes, instRes, jobRes] = await Promise.all([
        api.services(),
        api.instances(),
        api.jobs(),
      ]);
      // 只认最近一次扫描，更早的迟到了就不要。
      if (seq !== scanSeq.current) return;
      setServices(svcRes.services ?? []);
      setInstances(instRes.instances ?? []);
      const list = jobRes.jobs ?? [];
      // 扫描期间刚开始的任务还不在这份列表里，留着继续跟进。
      setJobs(prev => [...prev.filter(job => !isJobTerminal(job.State) && !list.some(item => item.ID === job.ID)), ...list]);
      setActiveJob(prev => prev ? list.find(j => j.ID === prev.ID) ?? prev : pickJob(list));
      setLoaded(true);
    } catch (err) {
      if (seq !== scanSeq.current) return;
      setLoadError(true);
      setError(reasonOf(err));
    } finally {
      if (seq === scanSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // 看历史记录时，正在跑的任务也要继续读进度。
  const currentJob = activeJob && !isJobTerminal(activeJob.State) ? activeJob : jobs.find(job => !isJobTerminal(job.State));
  useEffect(() => {
    if (!currentJob) return;
    let cancelled = false;
    const jobId = currentJob.ID;
    const timer = window.setTimeout(async () => {
      try {
        const latest = await api.job(jobId);
        if (cancelled) return;
        setError('');
        setActiveJob(prev => prev?.ID === latest.ID ? latest : prev);
        setJobs(prev => [latest, ...prev.filter(j => j.ID !== latest.ID)]);
        if (isJobTerminal(latest.State)) {
          void loadAll();
        }
      } catch (err) {
        if (cancelled) return;
        // 读不到进度时接着读，切换本身在服务端继续。
        setError(t('jobPollFailed', { reason: reasonOf(err) }));
        setRetry(n => n + 1);
      }
    }, 1000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [currentJob, retry, loadAll]);

  // 刚开始的任务从方案所在的位置接过来，其余分组补位。
  useSlide(page, `${activeJob?.ID}|${services.map(s => s.PID).join()}|${instances.length}`);
  useLayoutEffect(() => {
    if (!started.current || !activeJob) return;
    started.current = false;
    if (window.scrollY > 0) window.scrollTo(0, 0);
    const card = page.current?.querySelector<HTMLElement>('.job-surface');
    arrive(card);
    card?.focus({ preventScroll: true });
  }, [activeJob?.ID]);

  function begin(job: SwitchJob) {
    started.current = true;
    setActiveJob(job);
    setJobs(prev => [job, ...prev.filter(j => j.ID !== job.ID)]);
    if (isJobTerminal(job.State)) void loadAll();
  }
  /** 请求失败时任务可能已经记下来了，回读一次再显示。 */
  async function readBack(match: (job: SwitchJob) => boolean) {
    try {
      const list = (await api.jobs()).jobs ?? [];
      setJobs(list);
      const job = list.find(match);
      if (job) setActiveJob(job);
    } catch {
      // Keep the primary error visible.
    }
  }

  async function preview(unitName: string) {
    setPreviewBusy(unitName);
    setError('');
    try {
      const data = await api.createProposal(unitName);
      setProposal({ unitName, data });
    } catch (err) {
      setError(reasonOf(err));
    } finally {
      setPreviewBusy('');
    }
  }
  async function confirmSwitch(req: ConfirmRequest, row: HTMLElement | null) {
    setActionBusy(true);
    setError('');
    try {
      // Only proposal_id, confirm_diffs and optional health_timeout_sec are submitted.
      const job = await api.switchService(req);
      fade(row);
      setProposal(null);
      setServices(prev => prev.filter(svc => svc.UnitName !== job.SourceUnit));
      begin(job);
    } catch (err) {
      setError(reasonOf(err));
      await readBack(job => job.ProposalID === req.proposal_id);
    } finally {
      setActionBusy(false);
    }
  }
  async function confirmRestore() {
    if (!restoreTarget.value || actionBusy) return;
    const targetId = restoreTarget.value.instance.ID, known = new Set(jobs.map(job => job.ID));
    setActionBusy(true);
    setError('');
    try {
      const job = await api.restore(targetId);
      setActionBusy(false);
      restoreTarget.value = null;
      begin(job);
    } catch (err) {
      setError(reasonOf(err));
      await readBack(job => job.InstanceID === targetId && job.Direction === 'restore' && !known.has(job.ID));
      // Re-enable trigger button before closing ModalFrame so focus returns to it.
      setActionBusy(false);
      restoreTarget.value = null;
    }
  }

  const running = currentJob !== undefined;
  const eligible = services.filter(svc => svc.TakeoverEligible && svc.UnitName), blocked = services.filter(svc => !eligible.includes(svc));
  const takenOver = instances.filter(item => Boolean(item.instance.Config.OriginalUnitName) && !item.instance.DeletedAt);
  const empty = loaded && !services.length && !takenOver.length && !activeJob && !jobs.length;
  const info = (svc: DiscoveredService) => <div class="line-sub">
    {Boolean(svc.Models?.length) && <span>{svc.Models!.join('、')}</span>}<span class="mono">{svc.ListenHost}:{svc.ListenPort}</span><span class="num">PID {svc.PID}</span></div>;

  return <main class="page-body" aria-label={t('navTakeover')}><div ref={page} class="takeover">
    <div class="page-head"><div class="page-head-main"><h1>{t('navTakeover')}</h1><p class="page-sub">{t('takeoverSubtitle')}</p></div>
      <div class="page-actions"><button type="button" class="btn" data-verb="refresh" disabled={loading} onClick={() => void loadAll()}>{t(loading && loaded ? 'scanning' : 'takeoverRescan')}</button></div></div>
    {error && <div class="banner bad block-gap" role="alert"><div class="banner-head"><div class="banner-body">{error}</div>
      {loadError && <button type="button" class="btn" data-verb="refresh" disabled={loading} onClick={() => void loadAll()}>{t('retry')}</button>}</div></div>}
    {loading && !loaded && !error && <p class="soft">{t('takeoverScanning')}</p>}
    {empty && !error && <p class="soft">{t('takeoverEmptyState')}</p>}

    {activeJob && <JobPanel key={activeJob.ID} job={activeJob} onNavigate={onNavigate} />}

    {eligible.length > 0 && <Group title={t('takeoverEligible')}>{eligible.map(svc => {
      const open = proposal?.unitName === svc.UnitName, busy = previewBusy === svc.UnitName;
      return <div key={svc.UnitName} class="line-item" role="group" aria-label={svc.UnitName}><div class="line-row">
        <div class="line-main"><span class="line-name">{svc.UnitName}</span>{info(svc)}</div>
        <button type="button" class="btn" aria-expanded={open} aria-controls={`plan-${svc.PID}`} disabled={Boolean(previewBusy) || actionBusy || running}
          onClick={() => { if (open) setProposal(null); else void preview(svc.UnitName); }}>{t(busy ? 'previewing' : open ? 'cancelPreview' : 'previewTakeover')}</button></div>
        <Disclosure open={open} id={`plan-${svc.PID}`}>{open && <ProposalPanel key={proposal.data.proposal_id} proposal={proposal.data} busy={actionBusy}
          onRenew={() => void preview(svc.UnitName)} onConfirm={req => void confirmSwitch(req, document.getElementById(`plan-${svc.PID}`)?.closest<HTMLElement>('.line-item') ?? null)} />}</Disclosure>
      </div>;
    })}</Group>}

    {blocked.length > 0 && <Group title={t('takeoverIneligible')}>{blocked.map(svc => <div key={`${svc.PID}`} class="line-item" role="group" aria-label={svc.UnitName || `PID ${svc.PID}`}>
      <div class="line-row"><div class="line-main"><span class="line-name">{svc.UnitName || t('noIndependentUnit')}</span>
        <div class="line-sub"><span>{svc.IneligibleReason || t(svc.Mode === 'router' ? 'ineligibleRouterFallback' : 'ineligibleNonUnitFallback')}</span></div>{info(svc)}</div></div></div>)}</Group>}

    {takenOver.length > 0 && <Group title={t('takenOverInstances')}>{takenOver.map(item => {
      const { instance, status } = item, path = `/instances/${encodeURIComponent(instance.ID)}`;
      return <div key={instance.ID} class="line-item" role="group" aria-label={labelOf(instance)}><div class="line-row">
        <div class="line-main"><a class="line-name" href={path} onClick={e => { if (onNavigate) { e.preventDefault(); onNavigate(path); } }}>{labelOf(instance)}</a>
          <div class="line-sub"><span class="status-mark"><i class={`status-dot ${stateTone(status.State)}`} />{stateLabel(status.State)}</span>
            <span>{t('takenFrom')} <span class="mono">{instance.Config.OriginalUnitName}</span></span><span class="mono">{instance.UnitName}</span></div></div>
        <button type="button" class="btn" disabled={actionBusy || running} onClick={() => { restoreTarget.value = item; }}>{t('restoreOriginal')}</button></div></div>;
    })}</Group>}

    {jobs.length > 0 && <JobHistory jobs={jobs} activeId={activeJob?.ID} onSelect={job => { started.current = true; setActiveJob(job); }} />}

    <ModalFrame open={Boolean(restoreTarget.value)} label={t('restoreModalTitle')}>
      {restoreTarget.value && <>
        <h2>{t('restoreModalTitle')}</h2>
        <p>{t('restoreModalBody', {
          managedUnit: restoreTarget.value.instance.UnitName,
          originalUnit: restoreTarget.value.instance.Config.OriginalUnitName,
        })}</p>
        <div class="modal-actions">
          <button type="button" class="btn" onClick={() => { restoreTarget.value = null; }} disabled={actionBusy}>{t('cancel')}</button>
          <button type="button" class="btn primary" onClick={() => void confirmRestore()} disabled={actionBusy}>{t('restoreOriginal')}</button>
        </div>
      </>}
    </ModalFrame>
  </div></main>;
}

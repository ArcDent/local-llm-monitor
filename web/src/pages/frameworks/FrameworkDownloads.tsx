import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { api, ApiError } from '../../api/client';
import type { DownloadJob, FrameworkRelease } from '../../api/types';
import { t } from '../../i18n';

const stages = {
  queued: 'downloadQueued', downloading: 'downloading', verifying: 'downloadVerifying',
  extracting: 'downloadExtracting', registering: 'registering', done: 'downloadDone',
  failed: 'downloadFailed', cancelled: 'downloadCancelled',
} as const;

function active(job: DownloadJob) {
  return job.state !== 'done' && job.state !== 'cancelled' && job.state !== 'failed';
}

function size(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${+(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 ** 3) return `${+(bytes / 1024 ** 2).toFixed(1)} MiB`;
  return `${+(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

function DownloadProgress({ job, busy, cancel }: { job: DownloadJob; busy: boolean; cancel: () => void }) {
  const tone = job.state === 'done' ? 'good' : job.state === 'failed' ? 'critical' : active(job) ? 'info' : '';
  const checksum = (label: string, ok: boolean) => <span class={`badge ${ok ? 'good' : ''}`}>
    {label} SHA-256 {t(ok ? 'checksumOK' : active(job) ? 'checksumPending' : 'checksumIncomplete')}
  </span>;
  return <article class="download-job stack-sm">
    <div class="row">
      <strong>{job.tag}</strong>
      <span class={`badge ${tone}`}>{t(stages[job.state])}</span>
      <span class="muted">{job.stage_detail}</span>
      <div class="spacer" />
      <span class="num">{size(job.downloaded_bytes)} / {size(job.total_bytes)}</span>
      {active(job) && <button type="button" class="btn sm" disabled={busy} onClick={cancel}>{t('cancelDownload')}</button>}
    </div>
    <progress aria-label={job.asset_name} value={job.downloaded_bytes} max={job.total_bytes || 1} />
    <div class="mono">{job.asset_name}{job.companion_asset_name && ` + ${job.companion_asset_name}`}</div>
    <div class="row">
      {checksum(t('mainPackage'), job.main_sha256_ok)}
      {job.companion_asset_name && checksum(t('companionPackage'), job.companion_sha256_ok)}
      <span class="muted mono">{job.target_dir}</span>
    </div>
    {job.error && <div class="banner critical" role="alert">{job.error}</div>}
  </article>;
}

export function FrameworkDownloads({ frameworkIds, onRegistered }: {
  frameworkIds: ReadonlySet<string> | null; onRegistered: () => Promise<void>;
}) {
  const [releases, setReleases] = useState<FrameworkRelease[] | null>(null);
  const [fetching, setFetching] = useState(false);
  const [releaseError, setReleaseError] = useState('');
  const [tag, setTag] = useState('');
  const [assetId, setAssetId] = useState<number | null>(null);
  const [jobs, setJobs] = useState<DownloadJob[]>([]);
  const [enteredAt] = useState(Date.now);
  const pendingCheck = useRef<string[]>([]);
  const notifiedIds = useRef(new Set<string>());
  const fetchSeq = useRef(0);
  const [refreshJobs, setRefreshJobs] = useState<'initial' | 'refresh' | null>('initial');
  const [pollError, setPollError] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const release = releases?.find(item => item.tag === tag);
  const assets = release?.assets ?? [];
  const asset = assets.find(item => item.id === assetId) ?? assets.find(item => item.installable && item.recommended)
    ?? assets.find(item => item.installable) ?? assets[0];
  const companion = asset?.companion_asset;
  const inProgress = jobs.some(job => active(job) && job.tag === tag && job.asset_id === asset?.id);

  async function fetchReleases() {
    setFetching(true);
    setReleaseError('');
    try {
      const result = await api.frameworkReleases(releases !== null);
      setReleases(result.releases);
      setTag(result.releases[0]?.tag ?? '');
      setAssetId(null);
    } catch (err) {
      setReleaseError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setFetching(false);
    }
  }

  const notifyRegistered = useCallback((job: DownloadJob, initial = false) => {
    if (job.state !== 'done' || notifiedIds.current.has(job.id)) return;
    notifiedIds.current.add(job.id);
    if (!initial) {
      void onRegistered();
    } else if (job.framework_version_id && (job.finished_at ?? 0) >= enteredAt) {
      pendingCheck.current.push(job.framework_version_id);
    }
  }, [enteredAt, onRegistered]);

  // The first jobs response can arrive before the framework list it needs to check.
  useEffect(() => {
    if (!frameworkIds || !pendingCheck.current.length) return;
    if (pendingCheck.current.some(id => !frameworkIds.has(id))) void onRegistered();
    pendingCheck.current = [];
  }, [jobs, frameworkIds, onRegistered]);

  useEffect(() => {
    if (busy || (!refreshJobs && !jobs.some(active))) return;
    let disposed = false;
    let timer: number;
    async function readJobs() {
      const seq = ++fetchSeq.current;
      const stale = () => disposed || seq !== fetchSeq.current;
      try {
        const result = await api.frameworkDownloads();
        if (stale()) return;
        setPollError('');
        setJobs(result.jobs);
        for (const job of result.jobs) notifyRegistered(job, refreshJobs === 'initial');
      } catch (err) {
        if (stale()) return;
        setPollError(err instanceof ApiError ? err.message : t('requestFailed'));
        if (!refreshJobs) timer = window.setTimeout(readJobs, 1500);
      } finally {
        if (!stale()) setRefreshJobs(null);
      }
    }
    if (refreshJobs) void readJobs();
    else timer = window.setTimeout(readJobs, 1500);
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [busy, jobs, refreshJobs, notifyRegistered]);

  async function changeJob(cancelId?: string) {
    fetchSeq.current++;
    setBusy(true);
    setActionError('');
    try {
      const job = cancelId ? await api.cancelFrameworkDownload(cancelId) : await api.downloadFramework(tag, asset.id);
      setJobs(current => [job, ...current.filter(old => old.id !== job.id)]);
      notifyRegistered(job);
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : t('requestFailed'));
      setRefreshJobs('refresh');
    } finally {
      setBusy(false);
    }
  }

  return <section class="card stack-sm" aria-label={t('downloadTitle')}>
    <div class="section-head">
      <h2>{t('downloadTitle')}</h2>
      <button class="btn" disabled={fetching || busy} onClick={() => void fetchReleases()}>
        {t(fetching ? 'loadingData' : releases ? 'refreshReleases' : 'fetchReleases')}
      </button>
    </div>
    {releaseError && <div class="banner critical" role="alert">{releaseError}</div>}
    {releases && !releases.length && <span class="muted">{t('noReleases')}</span>}
    {release && <>
      <div class="grid c2">
        <div class="field">
          <label for="fw-release">GitHub Releases {release.prerelease && <span class="badge warning">{t('prerelease')}</span>}</label>
          <select id="fw-release" class="select" disabled={busy || fetching} value={tag} onChange={e => {
            setTag(e.currentTarget.value); setAssetId(null);
          }}>
            {releases?.map(r => <option key={r.tag} value={r.tag}>
              {r.tag}{r.name && r.name !== r.tag ? ` · ${r.name}` : ''}{r.prerelease ? ` (${t('prerelease')})` : ''}
            </option>)}
          </select>
        </div>
        <div class="field">
          <label for="fw-asset">{t('releasePackage')}</label>
          <select id="fw-asset" class="select" value={asset?.id} disabled={!asset || busy || fetching}
            onChange={e => setAssetId(Number(e.currentTarget.value))}>
            {assets.map(item => <option key={item.id} value={item.id}>
              {item.recommended && `${t('recommendedPackage')} · `}{item.backend} · {item.name}
            </option>)}
          </select>
        </div>
      </div>
      {asset ? <div class="stack-sm package-preview">
        {(asset.recommended || asset.recommend_reason) && <div class="row">
          {asset.recommended && <span class="badge good">{t('recommendedPackage')}</span>}
          {asset.recommend_reason && <span>{asset.recommend_reason}</span>}
        </div>}
        <div class="package-line"><span>{t('mainPackage')}</span><code class="mono">{asset.name}</code><b>{size(asset.size)}</b></div>
        {companion && <div class="package-line"><span>{t('companionPackage')}</span><code class="mono">{companion.name}</code><b>{size(companion.size)}</b></div>}
        {!asset.installable && <div class="banner warning">{asset.unavailable_reason}</div>}
        <div class="row">
          <button class="btn primary" disabled={busy || fetching || !asset.installable || inProgress}
            onClick={() => void changeJob()}>{t('downloadSubmit')}</button>
          <span class="spacer" />
          <strong>{t('downloadTotal', { size: size(asset.total_size) })}</strong>
        </div>
      </div> : <span class="muted">{t('noAssets')}</span>}
    </>}
    {actionError && <div class="banner critical" role="alert">{actionError}</div>}
    <div class="section-head">
      <h3>{t('recentDownloads')}</h3>
      <button class="btn sm" disabled={!!refreshJobs || busy} onClick={() => setRefreshJobs('refresh')}>{t('refreshJobs')}</button>
    </div>
    {pollError && <div class="banner critical" role="alert">{pollError}</div>}
    {jobs.map(job => <DownloadProgress key={job.id} job={job} busy={busy} cancel={() => void changeJob(job.id)} />)}
  </section>;
}

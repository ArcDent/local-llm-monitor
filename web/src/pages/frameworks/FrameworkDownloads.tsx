import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { api, ApiError } from '../../api/client';
import type {
  DownloadJob,
  DownloadJobState,
  FrameworkID,
  FrameworkProvider,
  FrameworkRelease,
  FrameworkVersion,
  IndexPreset,
  IndexPresetID,
} from '../../api/types';
import { t, type MessageKey } from '../../i18n';

const stages: Record<DownloadJobState, MessageKey> = {
  queued: 'downloadQueued',
  downloading: 'downloading',
  verifying: 'downloadVerifying',
  extracting: 'downloadExtracting',
  installing: 'downloadInstalling',
  registering: 'registering',
  done: 'downloadDone',
  completed: 'downloadDone',
  failed: 'downloadFailed',
  cancelled: 'downloadCancelled',
};

const defaultProvider: FrameworkProvider = {
  id: 'llama.cpp',
  name: 'llama.cpp',
  install_kind: 'binary',
  supports_instances: true,
  uv_available: false,
  uv_path: '',
  python_available: false,
  python_version: '',
  unavailable_reason: '',
};

function isDone(job: DownloadJob): boolean {
  return job.state === 'done' || job.state === 'completed';
}

function active(job: DownloadJob): boolean {
  return !isDone(job) && job.state !== 'cancelled' && job.state !== 'failed';
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${+(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 ** 3) return `${+(bytes / 1024 ** 2).toFixed(1)} MiB`;
  return `${+(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

function formatComponents(components?: Record<string, string>): string {
  if (!components) return '';
  return Object.entries(components)
    .filter(([, v]) => Boolean(v))
    .map(([k, v]) => `${k} ${v}`)
    .join(' · ');
}

function DownloadProgress({ job, busy, cancel }: { job: DownloadJob; busy: boolean; cancel: () => void }) {
  const done = isDone(job);
  const tone = done ? 'good' : job.state === 'failed' ? 'critical' : active(job) ? 'info' : '';
  const hasBinaryProgress = Boolean(job.asset_name) || job.total_bytes > 0;
  const checksum = (label: string, ok: boolean) => <span class={`badge ${ok ? 'good' : ''}`}>
    {label} SHA-256 {t(ok ? 'checksumOK' : active(job) ? 'checksumPending' : 'checksumIncomplete')}
  </span>;
  return <article class="download-job stack-sm">
    <div class="row">
      {job.framework && <span class="badge">{job.framework}</span>}
      <strong>{job.tag}</strong>
      <span class={`badge ${tone}`}>{t(stages[job.state] ?? 'downloading')}</span>
      {job.stage_detail && <span class="muted">{job.stage_detail}</span>}
      <div class="spacer" />
      {hasBinaryProgress && <span class="num">{size(job.downloaded_bytes)} / {size(job.total_bytes)}</span>}
      {active(job) && <button type="button" class="btn sm" disabled={busy} onClick={cancel}>{t('cancelDownload')}</button>}
    </div>
    {hasBinaryProgress ? (
      <progress aria-label={job.asset_name || job.tag} value={job.downloaded_bytes} max={job.total_bytes || 1} />
    ) : active(job) ? (
      <progress aria-label={job.framework ? `${job.framework} ${job.tag}` : job.tag} />
    ) : null}
    {job.asset_name && (
      <div class="mono">{job.asset_name}{job.companion_asset_name && ` + ${job.companion_asset_name}`}</div>
    )}
    {job.source_summary && <div class="muted">{job.source_summary}</div>}
    <div class="row">
      {hasBinaryProgress && checksum(t('mainPackage'), job.main_sha256_ok)}
      {job.companion_asset_name && checksum(t('companionPackage'), job.companion_sha256_ok)}
      {job.target_dir && <span class="muted mono">{job.target_dir}</span>}
    </div>
    {job.cleanup_pending && <div class="banner warning" role="status">{t('cleanupPendingNotice')}</div>}
    {job.error && <div class="banner critical" role="alert">{job.error}</div>}
  </article>;
}

export interface FrameworkDownloadsProps {
  providers: FrameworkProvider[];
  frameworks: FrameworkVersion[];
  listReady: boolean;
  onRegistered: () => Promise<void>;
}

export function FrameworkDownloads({ providers, frameworks, listReady, onRegistered }: FrameworkDownloadsProps) {
  const providerList = providers.length ? providers : [defaultProvider];
  const [selectedFramework, setSelectedFramework] = useState<FrameworkID>('llama.cpp');
  const selectedProvider = providerList.find(p => p.id === selectedFramework) ?? providerList[0];
  const isVenv = selectedProvider.install_kind === 'venv';

  const [releases, setReleases] = useState<FrameworkRelease[] | null>(null);
  const [indexPresets, setIndexPresets] = useState<IndexPreset[]>([]);
  const [fetching, setFetching] = useState(false);
  const [releaseError, setReleaseError] = useState('');
  const [tag, setTag] = useState('');
  const [assetId, setAssetId] = useState<number | null>(null);
  const [indexPreset, setIndexPreset] = useState<IndexPresetID>('official');
  const [customIndexUrl, setCustomIndexUrl] = useState('');
  const [confirmCustomIndex, setConfirmCustomIndex] = useState(false);

  const [jobs, setJobs] = useState<DownloadJob[]>([]);
  const pendingCheck = useRef<DownloadJob[]>([]);
  const notifiedIds = useRef(new Set<string>());
  const fetchSeq = useRef(0);
  const [refreshJobs, setRefreshJobs] = useState<'initial' | 'refresh' | null>('initial');
  const [pollError, setPollError] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');

  const release = releases?.find(item => item.tag === tag);
  const assets = release?.assets ?? [];
  const asset = assets.find(item => item.id === assetId)
    ?? assets.find(item => item.installable && item.recommended)
    ?? assets.find(item => item.installable)
    ?? assets[0];
  const companion = asset?.companion_asset;
  const inProgress = isVenv
    ? jobs.some(job => active(job) && (job.framework ?? 'llama.cpp') === selectedFramework && job.tag === tag)
    : jobs.some(job => active(job) && (job.framework ?? 'llama.cpp') === 'llama.cpp' && job.tag === tag && job.asset_id === asset?.id);

  function handleFrameworkChange(next: FrameworkID) {
    setSelectedFramework(next);
    setReleases(null);
    setIndexPresets([]);
    setReleaseError('');
    setTag('');
    setAssetId(null);
    setIndexPreset('official');
    setCustomIndexUrl('');
    setConfirmCustomIndex(false);
    setActionError('');
  }

  async function fetchReleases() {
    setFetching(true);
    setReleaseError('');
    try {
      const result = await api.frameworkReleases(releases !== null, selectedFramework);
      setReleases(result.releases);
      setIndexPresets(result.index_presets ?? []);
      const preferred = result.releases.find(r => r.recommended && r.installable !== false)
        ?? result.releases.find(r => r.installable !== false)
        ?? result.releases[0];
      setTag(preferred?.tag ?? '');
      setAssetId(null);
    } catch (err) {
      setReleaseError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setFetching(false);
    }
  }

  const notifyRegistered = useCallback((job: DownloadJob, initial = false) => {
    if (!isDone(job) || notifiedIds.current.has(job.id)) return;
    notifiedIds.current.add(job.id);
    if (!initial) {
      void onRegistered();
    } else if (job.framework_version_id || job.repair_version_id) {
      pendingCheck.current.push(job);
    }
  }, [onRegistered]);

  // Reconcile initial finished jobs against the server framework snapshot without relying on local clock.
  useEffect(() => {
    if (!listReady || !pendingCheck.current.length) return;
    const fwMap = new Map(frameworks.map(fw => [fw.id, fw]));
    const needsRefresh = pendingCheck.current.some(job => {
      const targetId = job.framework_version_id || job.repair_version_id;
      if (!targetId) return false;
      const existing = fwMap.get(targetId);
      if (!existing) return true;
      if (existing.probe_status !== 'ready') return true;
      const jobTs = job.finished_at ?? job.updated_at ?? 0;
      if (jobTs > 0 && existing.updated_at > 0 && jobTs > existing.updated_at) return true;
      return false;
    });
    pendingCheck.current = [];
    if (needsRefresh) void onRegistered();
  }, [jobs, frameworks, listReady, onRegistered]);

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
      let job: DownloadJob;
      if (cancelId) {
        job = await api.cancelFrameworkDownload(cancelId);
      } else if (isVenv) {
        if (!release) return;
        job = await api.downloadFramework({
          framework: selectedFramework as Exclude<FrameworkID, 'llama.cpp'>,
          version: release.tag,
          index_preset: indexPreset,
          ...(indexPreset === 'custom'
            ? { custom_index_url: customIndexUrl.trim(), confirm_custom_index: true }
            : {}),
        });
      } else {
        if (!asset) return;
        job = await api.downloadFramework(tag, asset.id);
      }
      setJobs(current => [job, ...current.filter(old => old.id !== job.id)]);
      notifyRegistered(job);
    } catch (err) {
      setActionError(err instanceof ApiError ? err.message : t('requestFailed'));
      setRefreshJobs('refresh');
    } finally {
      setBusy(false);
    }
  }

  const effectivePresets: IndexPreset[] = indexPresets.length
    ? indexPresets
    : [
      { id: 'official', name: t('indexPresetOfficial'), url: '' },
      { id: 'tuna', name: t('indexPresetTuna'), url: '' },
    ];

  const uvBlocked = isVenv && !selectedProvider.uv_available;
  const customBlocked = isVenv && indexPreset === 'custom' && (!confirmCustomIndex || !customIndexUrl.trim());
  const pythonSubmitDisabled = busy || fetching || uvBlocked || !release || release.installable === false || inProgress || customBlocked;
  const showJobsSection = jobs.length > 0 || Boolean(pollError);

  return <section class="card stack-sm" aria-label={t('downloadTitle')}>
    <div class="section-head">
      <div class="row">
        <h2>{t('downloadTitle')}</h2>
        {!selectedProvider.supports_instances && (
          <span class="badge warning">{t('frameworkVersionOnlyNotice')}</span>
        )}
      </div>
      <div class="row">
        <label class="field-label" for="fw-download-framework">{t('frameworkSelectLabel')}</label>
        <select
          id="fw-download-framework"
          class="select"
          style={{ width: 'auto' }}
          disabled={fetching || busy}
          value={selectedFramework}
          onChange={e => handleFrameworkChange(e.currentTarget.value as FrameworkID)}
        >
          {providerList.map(provider => (
            <option key={provider.id} value={provider.id}>{provider.name}</option>
          ))}
        </select>
        <button type="button" class="btn" disabled={fetching || busy} onClick={() => void fetchReleases()}>
          {t(fetching ? 'loadingData' : releases ? 'refreshReleases' : 'fetchReleases')}
        </button>
      </div>
    </div>

    {uvBlocked && <div class="banner warning" role="status">
      <strong>{t('uvMissingTitle')}</strong>
      {selectedProvider.unavailable_reason && <div>{selectedProvider.unavailable_reason}</div>}
      <div>{t('uvMissingDesc')}</div>
    </div>}

    {releaseError && <div class="banner critical" role="alert">{releaseError}</div>}
    {releases && !releases.length && <span class="muted">{t('noReleases')}</span>}

    {release && !isVenv && <>
      <div class="grid c2">
        <div class="field">
          <label for="fw-release">
            {t('releaseVersionLabel')} {release.prerelease && <span class="badge warning">{t('prerelease')}</span>}
          </label>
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
          <button type="button" class="btn primary" disabled={busy || fetching || !asset.installable || inProgress}
            onClick={() => void changeJob()}>{t('downloadSubmit')}</button>
          <span class="spacer" />
          <strong>{t('downloadTotal', { size: size(asset.total_size) })}</strong>
        </div>
      </div> : <span class="muted">{t('noAssets')}</span>}
    </>}

    {release && isVenv && <>
      <div class="grid c2">
        <div class="field">
          <label for="fw-release">
            {t('releaseVersionLabel')}
            {release.recommended && <span class="badge good">{t('recommendedPackage')}</span>}
            {release.prerelease && <span class="badge warning">{t('prerelease')}</span>}
          </label>
          <select id="fw-release" class="select" disabled={busy || fetching} value={tag} onChange={e => {
            setTag(e.currentTarget.value);
          }}>
            {releases?.map(r => <option key={r.tag} value={r.tag}>
              {r.recommended ? `${t('recommendedPackage')} · ` : ''}{r.tag}{r.installable === false ? ` (${t('unavailable')})` : ''}
            </option>)}
          </select>
        </div>
        <div class="field">
          <label for="fw-index-preset">{t('indexPresetLabel')}</label>
          <select
            id="fw-index-preset"
            class="select"
            disabled={busy || fetching}
            value={indexPreset}
            onChange={e => {
              const next = e.currentTarget.value as IndexPresetID;
              setIndexPreset(next);
              if (next !== 'custom') setConfirmCustomIndex(false);
            }}
          >
            {effectivePresets.map(preset => (
              <option key={preset.id} value={preset.id}>{preset.name}</option>
            ))}
            <option value="custom">{t('indexPresetCustom')}</option>
          </select>
        </div>
      </div>

      <div class="stack-sm package-preview">
        {formatComponents(release.components) && (
          <div class="package-line">
            <span>{t('releaseComponents')}</span>
            <code class="mono">{formatComponents(release.components)}</code>
            <span />
          </div>
        )}
        {release.wheel_summary && (
          <div class="package-line">
            <span>{t('releaseWheelSummary')}</span>
            <span>{release.wheel_summary}</span>
            <span />
          </div>
        )}
        {release.installable === false && (
          <div class="banner warning" role="status">{release.unavailable_reason || t('unavailable')}</div>
        )}

        {indexPreset === 'custom' && <div class="stack-sm">
          <div class="field">
            <label for="fw-custom-index-url">{t('customIndexUrlLabel')}</label>
            <input
              id="fw-custom-index-url"
              class="input mono"
              type="url"
              value={customIndexUrl}
              placeholder={t('customIndexUrlPlaceholder')}
              disabled={busy || fetching}
              onInput={e => setCustomIndexUrl(e.currentTarget.value)}
            />
          </div>
          <div class="banner warning" role="status">{t('customIndexRiskWarning')}</div>
          <label class="checkbox-row">
            <input
              type="checkbox"
              checked={confirmCustomIndex}
              disabled={busy || fetching}
              onChange={e => setConfirmCustomIndex(e.currentTarget.checked)}
            />
            <span>{t('customIndexConfirmLabel')}</span>
          </label>
        </div>}

        <div class="row">
          <button
            type="button"
            class="btn primary"
            disabled={pythonSubmitDisabled}
            onClick={() => void changeJob()}
          >
            {t('installSubmit')}
          </button>
        </div>
      </div>
    </>}

    {actionError && <div class="banner critical" role="alert">{actionError}</div>}

    {showJobsSection && <>
      <div class="section-head">
        <h3>{t('recentDownloads')}</h3>
        <button type="button" class="btn sm" disabled={!!refreshJobs || busy} onClick={() => setRefreshJobs('refresh')}>
          {t('refreshJobs')}
        </button>
      </div>
      {pollError && <div class="banner critical" role="alert">{pollError}</div>}
      {jobs.map(job => <DownloadProgress key={job.id} job={job} busy={busy} cancel={() => void changeJob(job.id)} />)}
    </>}
  </section>;
}

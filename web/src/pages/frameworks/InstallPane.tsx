import { useEffect, useRef, useState } from 'preact/hooks';
import { api } from '../../api/client';
import type { DownloadJob, FrameworkID, FrameworkProvider, FrameworkRelease, IndexPreset, IndexPresetID } from '../../api/types';
import { t } from '../../i18n';
import { useSmoothHeight } from '../../motion/hooks';
import { formatComponents, formatSize, reasonOf } from './shared';
import { isActive, type DownloadJobs } from './useDownloadJobs';

function safeIndex(value: string): boolean {
  try {
    const url = new URL(value.trim());
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** 在线安装。面板打开时自动读取可用版本，默认选推荐的那个和官方源。 */
export function InstallPane({ active, providers, state, onStarted, onDirty }: {
  active: boolean; providers: FrameworkProvider[]; state: DownloadJobs; onStarted: (job: DownloadJob) => void; onDirty: (dirty: boolean) => void;
}) {
  const [framework, setFramework] = useState<FrameworkID>('llama.cpp');
  const provider = providers.find(p => p.id === framework) ?? providers[0];
  const isVenv = provider.install_kind === 'venv', bundle = provider.install_kind === 'bundle';
  const [releases, setReleases] = useState<FrameworkRelease[] | null>(null);
  const [indexPresets, setIndexPresets] = useState<IndexPreset[]>([]);
  const [fetching, setFetching] = useState(false);
  const [releaseError, setReleaseError] = useState('');
  const [tag, setTag] = useState('');
  const [assetId, setAssetId] = useState<number | null>(null);
  const [indexPreset, setIndexPreset] = useState<IndexPresetID>('official');
  const [customUrl, setCustomUrl] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  const { jobs, busy } = state;

  const release = releases?.find(item => item.tag === tag);
  const assets = release?.assets ?? [];
  const asset = assets.find(item => item.id === assetId)
    ?? assets.find(item => item.installable && item.recommended)
    ?? assets.find(item => item.installable)
    ?? assets[0];
  const companion = asset?.companion_asset;
  const running = jobs.some(job => isActive(job) && (job.framework ?? 'llama.cpp') === framework && job.tag === tag && (isVenv || job.asset_id === asset?.id));
  const uvBlocked = isVenv && !provider.uv_available;
  const custom = isVenv && indexPreset === 'custom';
  const customBlocked = custom && (!confirmed || !safeIndex(customUrl));
  const blocked = busy || fetching || running || !release || (isVenv ? uvBlocked || release.installable === false || customBlocked : !asset?.installable);
  useSmoothHeight(box, `${framework}|${custom}|${uvBlocked}|${Boolean(release)}|${release?.installable}|${asset?.installable}|${releaseError}|${error}`);
  useEffect(() => { onDirty(custom && Boolean(customUrl.trim())); }, [custom, customUrl]);

  async function fetchReleases(id: FrameworkID, refresh: boolean) {
    const mine = ++seq.current;
    setFetching(true);
    setReleaseError('');
    try {
      const result = await api.frameworkReleases(refresh, id);
      if (mine !== seq.current) return;
      setReleases(result.releases);
      setIndexPresets(result.index_presets ?? []);
      const preferred = result.releases.find(r => r.recommended && r.installable !== false)
        ?? result.releases.find(r => r.installable !== false)
        ?? result.releases[0];
      setTag(preferred?.tag ?? '');
      setAssetId(null);
    } catch (err) {
      if (mine === seq.current) setReleaseError(reasonOf(err));
    } finally {
      if (mine === seq.current) setFetching(false);
    }
  }
  useEffect(() => {
    if (active && !releases && !releaseError && !fetching) void fetchReleases(framework, false);
  }, [active, framework]);

  function choose(next: FrameworkID) {
    seq.current++;
    setFramework(next);
    setReleases(null);
    setIndexPresets([]);
    setReleaseError('');
    setFetching(false);
    setTag('');
    setAssetId(null);
    setIndexPreset('official');
    setCustomUrl('');
    setConfirmed(false);
    setError('');
  }
  async function submit() {
    if (blocked || !release) return;
    setError('');
    try {
      await state.start(() => isVenv ? api.downloadFramework({
        framework: framework as Exclude<FrameworkID, 'llama.cpp' | 'strata'>, version: release.tag, index_preset: indexPreset,
        ...(custom ? { custom_index_url: customUrl.trim(), confirm_custom_index: true } : {}),
      }) : api.downloadFramework(bundle ? { framework: 'strata', tag, asset_id: asset!.id } : { tag, asset_id: asset!.id }), onStarted);
      setCustomUrl('');
      setConfirmed(false);
      setIndexPreset('official');
    } catch (err) {
      setError(reasonOf(err));
    }
  }

  const locked = busy || fetching;
  const presets = indexPresets.length ? indexPresets : [{ id: 'official', name: t('indexPresetOfficial') }, { id: 'tuna', name: t('indexPresetTuna') }];
  return <div ref={box} class="stack">
    <div class="field-grid">
      <div class="field"><label for="fw-download-framework">{t('frameworkSelectLabel')}</label>
        <select id="fw-download-framework" class="select" disabled={busy} value={framework} onChange={e => choose(e.currentTarget.value as FrameworkID)}>
          {providers.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></div>
      {release && <div class="field"><label for="fw-release">{t('releaseVersionLabel')}</label>
        <select id="fw-release" class="select" disabled={locked} value={tag} onChange={e => { setTag(e.currentTarget.value); setAssetId(null); }}>
          {releases?.map(r => <option key={r.tag} value={r.tag}>{[r.tag, r.recommended && t('recommendedPackage'), r.prerelease && t('prerelease'),
            r.installable === false && t('unavailable')].filter(Boolean).join(' · ')}</option>)}</select></div>}
      {release && !isVenv && <div class="field"><label for="fw-asset">{t('releasePackage')}</label>
        <select id="fw-asset" class="select" value={asset?.id} disabled={!asset || locked} onChange={e => setAssetId(Number(e.currentTarget.value))}>
          {assets.map(item => <option key={item.id} value={item.id}>{[item.recommended && t('recommendedPackage'), item.backend, item.name].filter(Boolean).join(' · ')}</option>)}</select></div>}
      {release && isVenv && <div class="field"><label for="fw-index-preset">{t('indexPresetLabel')}</label>
        <select id="fw-index-preset" class="select" disabled={locked} value={indexPreset} onChange={e => { setIndexPreset(e.currentTarget.value as IndexPresetID); setConfirmed(false); }}>
          {presets.map(preset => <option key={preset.id} value={preset.id}>{preset.name}</option>)}
          <option value="custom">{t('indexPresetCustom')}</option></select></div>}
    </div>
    {uvBlocked && <div class="banner warn" role="status"><div class="banner-title">{t('uvMissingTitle')}</div>
      <div class="banner-body">{[provider.unavailable_reason, t('uvMissingDesc')].filter(Boolean).join('\n')}</div></div>}
    {releaseError && <div class="banner bad" role="alert"><div class="banner-head"><div class="banner-body">{releaseError}</div>
      <button type="button" class="btn" data-verb="refresh" disabled={fetching} onClick={() => void fetchReleases(framework, true)}>{t('retry')}</button></div></div>}
    {fetching && !release && <p class="soft">{t('releasesLoading')}</p>}
    {releases && !releases.length && <p class="soft">{t('noReleases')}</p>}
    {release && !isVenv && (asset ? asset.installable
      ? <p class="field-hint">{[asset.recommend_reason, t('packageSize', { name: asset.name, size: formatSize(asset.size) }),
        companion && t('companionSize', { name: companion.name, size: formatSize(companion.size), total: formatSize(asset.total_size) })].filter(Boolean).join('，')}</p>
      : <div class="banner warn" role="status"><div class="banner-body">{asset.unavailable_reason}</div></div>
      : bundle && release.unavailable_reason ? <div class="banner warn" role="status"><div class="banner-body">{release.unavailable_reason}</div></div>
      : <p class="soft">{t('noAssets')}</p>)}
    {release && isVenv && (release.installable === false
      ? <div class="banner warn" role="status"><div class="banner-body">{release.unavailable_reason || t('unavailable')}</div></div>
      : (release.wheel_summary || release.components) && <p class="field-hint">{[release.wheel_summary, formatComponents(release.components)].filter(Boolean).join('，')}</p>)}
    {release && custom && <div class="stack-sm custom-box">
      <div class="field"><label for="fw-custom-index-url">{t('customIndexUrlLabel')}</label>
        <input id="fw-custom-index-url" class="input mono" type="url" value={customUrl} placeholder={t('customIndexUrlPlaceholder')} disabled={locked}
          aria-invalid={customUrl.trim() && !safeIndex(customUrl) ? 'true' : undefined}
          onInput={e => { setCustomUrl(e.currentTarget.value); setConfirmed(false); }} />
        <span class="field-hint">{t('customIndexRiskWarning')}</span></div>
      <label class="check-row"><input type="checkbox" checked={confirmed} disabled={locked} onChange={e => setConfirmed(e.currentTarget.checked)} />{t('customIndexConfirmLabel')}</label>
    </div>}
    {error && <div class="banner bad" role="alert"><div class="banner-body">{error}</div></div>}
    {release && <div key="submit" class="row">
      <button type="button" class="btn primary" disabled={blocked} onClick={() => void submit()}>{t('installSubmit', { version: release.tag })}</button>
      <span class="field-hint">{t(isVenv ? 'installHintVenv' : bundle ? 'installHintBundle' : 'installHintBinary')}</span>
      <button type="button" class="btn ghost sm push-end" data-verb="refresh" disabled={locked} onClick={() => void fetchReleases(framework, true)}>{t(fetching ? 'releasesLoading' : 'refreshReleases')}</button>
    </div>}
  </div>;
}

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { api } from '../../api/client';
import type { DownloadJob, FrameworkProvider, FrameworkVersion, RefreshDiff } from '../../api/types';
import { InlineConfirm, OpSlot } from '../../components/Confirm';
import { Disclosure } from '../../components/Disclosure';
import { useUnsaved } from '../../components/leaveGuard';
import { MenuButton } from '../../components/Menu';
import { useNotice } from '../../components/Notice';
import { ParamDirectory } from '../../components/ParamDirectory';
import { Tabs } from '../../components/Tabs';
import { t } from '../../i18n';
import { arrive, fade } from '../../motion/changes';
import { useSlide, useSmoothHeight } from '../../motion/hooks';
import { DEFAULT_FRAMEWORK_PROVIDERS } from '../instances/frameworkMeta';
import { DirectoryFold } from './DirectoryFold';
import { FrameworkTasks } from './FrameworkTasks';
import { InstallPane } from './InstallPane';
import { ManualPane } from './ManualPane';
import { ScanPane } from './ScanPane';
import { formatComponents, frameworkName, reasonOf } from './shared';
import { useDownloadJobs } from './useDownloadJobs';

export interface FrameworksPageProps {
  onNavigate?: (path: string) => void;
}

interface RowProps {
  fw: FrameworkVersion;
  provider?: FrameworkProvider;
  open: boolean;
  confirming: boolean;
  busy: boolean;
  onToggle: () => void;
  onRefresh: () => void;
  onAsk: (ask: boolean) => void;
  onDelete: (row: HTMLElement) => void;
  onNavigate?: (path: string) => void;
}

function VersionRow({ fw, provider, open, confirming, busy, onToggle, onRefresh, onAsk, onDelete, onNavigate }: RowProps) {
  const [unknownFirst, setUnknownFirst] = useState(false);
  const row = useRef<HTMLDivElement>(null);
  const name = `${frameworkName(fw.framework)} ${fw.version}`;
  const unknowns = fw.unknown_flags?.length ?? 0, known = fw.known_count ?? Object.keys(fw.capabilities ?? {}).length;
  const ready = fw.probe_status === 'ready', panel = `fw-params-${fw.id}`;
  const path = fw.install_kind === 'venv' || fw.install_kind === 'bundle' ? (fw.install_root || fw.binary_path) : fw.binary_path;
  const parts = formatComponents(fw.components) || (fw.lib_paths ?? []).join('，');
  const launch = `/launch?framework=${encodeURIComponent(fw.framework)}&version=${encodeURIComponent(fw.id)}`;
  function ask(on: boolean) {
    onAsk(on);
    // 取消后焦点回到这一行的更多菜单。
    if (!on) window.setTimeout(() => row.current?.querySelector<HTMLElement>('[aria-haspopup=menu]')?.focus({ preventScroll: true }), 0);
  }
  return <div ref={row} class="line-item" data-key={fw.id} role="group" aria-label={name}>
    <div class="line-row">
      <div class="line-main">
        <div class="row tight"><span class="line-name">{fw.version}</span>
          {!ready && <span class="status-mark"><i class="status-dot bad" />{t('probeFailed')}</span>}
          {unknowns > 0 && <button type="button" class="badge warn badge-btn" aria-expanded={open} aria-controls={panel}
            onClick={() => { setUnknownFirst(true); if (!open) onToggle(); }}>{t('unknownFlagCount', { count: unknowns })}</button>}</div>
        <div class="line-sub"><span class="mono">{path}</span>{parts && <span>{parts}</span>}</div>
        {fw.probe_error && <div class="line-sub bad-fg">{fw.probe_error}</div>}
      </div>
      <OpSlot mode={confirming ? 'confirm' : 'ops'}>{confirming
        ? <InlineConfirm danger busy={busy} note={t('deleteFrameworkNote')} confirmLabel={t('deleteFrameworkConfirm')} onCancel={() => ask(false)} onConfirm={() => onDelete(row.current!)} />
        : <div class="row fw-ops">
          {ready && provider?.supports_instances !== false && <a class="btn" href={launch} onClick={e => { if (onNavigate) { e.preventDefault(); onNavigate(launch); } }}>{t('navLaunch')}</a>}
          <MenuButton label={t('moreActionsFor', { name })} disabled={busy} items={[
            { label: t(open ? 'hideParams' : 'viewParams'), hint: t('supportedParamCount', { count: known }), verb: 'expand', onSelect: () => { setUnknownFirst(false); onToggle(); } },
            ready && fw.framework === 'strata' && { label: t('strataPrepare'), hint: t('strataPrepareHint'), onSelect: () => onNavigate?.(`${launch}&prepare=1`) },
            { label: t('refreshProbe'), hint: t('refreshProbeHint'), verb: 'refresh', onSelect: onRefresh },
            { label: t('deleteFramework'), danger: true, onSelect: () => ask(true) },
          ]} />
        </div>}</OpSlot>
    </div>
    <Disclosure open={open} id={panel}><ParamDirectory key={String(unknownFirst)} framework={fw} showUnknown={unknownFirst} /></Disclosure>
  </div>;
}

export function FrameworksPage({ onNavigate }: FrameworksPageProps = {}) {
  const [providers, setProviders] = useState<FrameworkProvider[]>(DEFAULT_FRAMEWORK_PROVIDERS);
  const [frameworks, setFrameworks] = useState<FrameworkVersion[]>([]);
  const [loadState, setLoadState] = useState<'loading' | 'loaded' | 'error'>('loading');
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busyId, setBusyId] = useState('');
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [diff, setDiff] = useState<RefreshDiff | null>(null);
  const [acquire, setAcquire] = useState(false);
  const [tab, setTab] = useState<'install' | 'scan' | 'manual'>('install');
  const [dirtyPane, setDirtyPane] = useState({ install: false, manual: false });
  const loadId = useRef(0);
  const firstLoad = useRef(true);
  const groups = useRef<HTMLDivElement>(null);
  const acquireButton = useRef<HTMLButtonElement>(null);
  const notice = useNotice();
  useUnsaved(dirtyPane.install || dirtyPane.manual);

  const mergeCreated = useCallback((created: FrameworkVersion) => {
    setFrameworks(prev => prev.some(item => item.id === created.id) ? prev.map(item => item.id === created.id ? created : item) : [created, ...prev]);
  }, []);
  const loadFrameworks = useCallback(async () => {
    const id = ++loadId.current;
    setLoadState('loading');
    setLoadError('');
    try {
      const res = await api.frameworks();
      if (id !== loadId.current) return;
      setFrameworks(res.frameworks ?? []);
      setLoadState('loaded');
      // 一个版本都没有时，直接把获取面板打开。
      if (firstLoad.current && !res.frameworks?.length) setAcquire(true);
      firstLoad.current = false;
    } catch (err) {
      if (id !== loadId.current) return;
      setLoadError(reasonOf(err));
      setLoadState('error');
    }
  }, []);
  useEffect(() => {
    void loadFrameworks();
    let active = true;
    void api.frameworkProviders().then(res => {
      if (active && res.providers?.length) setProviders(res.providers);
    }).catch(() => {
      // Fall back to the built-in provider list when the endpoint is unavailable.
    });
    return () => { active = false; };
  }, [loadFrameworks]);

  const listReady = loadState === 'loaded';
  const downloads = useDownloadJobs(frameworks, listReady, loadFrameworks);
  const ids = frameworks.map(fw => fw.id).join('\n');
  useSmoothHeight(groups, ids);
  useSlide(groups, ids);
  // 新装好的版本等原来的首行让开再显出来。第一次读到列表时不动。
  const known = useRef<Set<string> | null>(null);
  useLayoutEffect(() => {
    if (!listReady) return;
    const was = known.current;
    known.current = new Set(frameworks.map(fw => fw.id));
    if (!was) return;
    for (const fw of frameworks) {
      if (was.has(fw.id)) continue;
      const row = [...groups.current?.querySelectorAll<HTMLElement>('.line-item') ?? []].find(el => el.dataset.key === fw.id);
      const alone = frameworks.every(other => other.id === fw.id || other.framework !== fw.framework);
      arrive(alone ? row?.closest<HTMLElement>('.fw-group') : row, 0, 0);
    }
  }, [ids, listReady]);

  async function refresh(fw: FrameworkVersion) {
    const name = `${frameworkName(fw.framework)} ${fw.version}`;
    setBusyId(fw.id);
    setActionError('');
    try {
      const result = await api.refreshFramework(fw.id, true);
      const same = !result.changed && !result.added_flags?.length && !result.removed_flags?.length && !result.affected_instances?.length;
      setDiff(same ? null : result);
      if (same) notice.show(t('refreshNoChange', { name }));
    } catch (err) {
      setDiff(previous => previous?.version.id === fw.id ? null : previous);
      setActionError(reasonOf(err));
    } finally {
      await loadFrameworks();
      setBusyId('');
    }
  }
  async function remove(fw: FrameworkVersion, row: HTMLElement) {
    setBusyId(fw.id);
    setActionError('');
    try {
      await api.deleteFramework(fw.id);
      const rows = [...groups.current?.querySelectorAll<HTMLElement>('.line-item') ?? []], at = rows.indexOf(row), next = rows[at + 1] ?? rows[at - 1];
      fade(frameworks.filter(item => item.framework === fw.framework).length === 1 ? row.closest<HTMLElement>('.fw-group') : row);
      setFrameworks(prev => prev.filter(item => item.id !== fw.id));
      if (expandedId === fw.id) setExpandedId(null);
      if (diff?.version.id === fw.id) setDiff(null);
      setConfirmId(null);
      (next?.querySelector<HTMLElement>('.op-slot a, .op-slot button') ?? acquireButton.current)?.focus({ preventScroll: true });
      notice.show(t('frameworkDeleted', { name: `${frameworkName(fw.framework)} ${fw.version}` }));
      await loadFrameworks();
    } catch (err) {
      setConfirmId(null);
      setActionError(reasonOf(err));
    } finally {
      setBusyId('');
    }
  }
  async function registered(created: FrameworkVersion) {
    mergeCreated(created);
    setAcquire(false);
    notice.show(t('registerSuccess', { framework: frameworkName(created.framework), version: created.version }));
    await loadFrameworks();
  }
  function started(job: DownloadJob) {
    setAcquire(false);
    notice.show(t('installStarted', { name: `${frameworkName(job.framework)} ${job.tag}` }));
  }

  const empty = listReady && !frameworks.length;
  const order = [...new Set([...providers.map(p => p.id as string), ...frameworks.map(fw => fw.framework)])];
  const flags = (list: string[]) => list.map((flag, i) => <>{i > 0 && '、'}<code key={flag} class="mono">{flag}</code></>);
  return <main class="page-body" aria-label={t('frameworksTitle')}><div class="frameworks">
    <div class="page-head"><div class="page-head-main"><h1>{t('frameworksTitle')}</h1>{empty && <p class="page-sub">{t('noFrameworks')}</p>}</div>
      <div class="page-actions">{!(empty && acquire) && <button ref={acquireButton} type="button" class={`btn${acquire ? '' : ' primary'}`} aria-expanded={acquire} aria-controls="fw-acquire"
        onClick={() => setAcquire(!acquire)}>{t(acquire ? 'collapse' : 'acquireFramework')}</button>}</div></div>
    {actionError && <div class="banner bad block-gap" role="alert"><div class="banner-head"><div class="banner-body">{actionError}</div>
      <button type="button" class="btn ghost sm" data-verb="cancel" onClick={() => setActionError('')}>{t('close')}</button></div></div>}

    <Disclosure open={acquire} id="fw-acquire" keep><div class="acquire-gap"><section class="acquire-box" aria-label={t('acquireFramework')}>
      <Tabs id="fw-acquire" label={t('acquireMethod')} value={tab} onChange={setTab} tabs={[
        { id: 'install', label: t('acquireInstall'), content: <InstallPane active={acquire && tab === 'install'} providers={providers} state={downloads} onStarted={started}
          onDirty={on => setDirtyPane(prev => prev.install === on ? prev : { ...prev, install: on })} /> },
        { id: 'scan', label: t('acquireScan'), content: <ScanPane providers={providers} frameworks={frameworks} listReady={listReady} onCreated={mergeCreated} reload={loadFrameworks} /> },
        { id: 'manual', label: t('acquireManual'), content: <ManualPane providers={providers} onCreated={registered}
          onDirty={on => setDirtyPane(prev => prev.manual === on ? prev : { ...prev, manual: on })} /> },
      ]} />
      <div class="acquire-foot"><DirectoryFold notice={notice} /></div>
    </section></div></Disclosure>

    <Disclosure open={diff !== null}>{diff && <div class="block-gap"><section class="banner warn" aria-label={t('refreshDiffTitle', { version: diff.version.version })}>
      <div class="banner-head"><span class="banner-title">{t('refreshDiffTitle', { version: `${frameworkName(diff.version.framework)} ${diff.version.version}` })}</span>
        <button type="button" class="btn ghost sm" data-verb="cancel" onClick={() => setDiff(null)}>{t('close')}</button></div>
      <div class="banner-body">
        {Boolean(diff.added_flags?.length) && <div>{t('refreshAddedFlags')}{flags(diff.added_flags!)}</div>}
        {Boolean(diff.removed_flags?.length) && <div>{t('refreshRemovedFlags')}{flags(diff.removed_flags!)}</div>}
        {!diff.added_flags?.length && !diff.removed_flags?.length && <div>{t('refreshOnlyProgram')}</div>}
        {Boolean(diff.affected_instances?.length) && <div>{t('refreshAffectedWarning')}{diff.affected_instances!.map((name, i) => <>{i > 0 && '、'}<b key={name}>{name}</b></>)}</div>}
      </div></section></div>}</Disclosure>

    <FrameworkTasks state={downloads} onError={setActionError} />

    <section aria-label={t('registeredFrameworks')}>
      {loadState === 'error' && <div class="banner bad block-gap" role="alert"><div class="banner-head"><div class="banner-body">{loadError}</div>
        <button type="button" class="btn" data-verb="refresh" onClick={() => void loadFrameworks()}>{t('retry')}</button></div></div>}
      {loadState === 'loading' && !frameworks.length && <p class="soft">{t('loadingData')}</p>}
      <div ref={groups} class="fw-groups">{order.map(id => {
        const list = frameworks.filter(fw => fw.framework === id);
        return list.length > 0 && <section key={id} class="fw-group" data-key={`group-${id}`} aria-label={frameworkName(id, providers)}>
          <h2>{frameworkName(id, providers)}</h2>
          <div class="line-list">{list.map(fw => <VersionRow key={fw.id} fw={fw} provider={providers.find(p => p.id === fw.framework)} open={expandedId === fw.id}
            confirming={confirmId === fw.id} busy={busyId === fw.id} onToggle={() => setExpandedId(expandedId === fw.id ? null : fw.id)}
            onRefresh={() => void refresh(fw)} onAsk={on => setConfirmId(on ? fw.id : null)} onDelete={row => void remove(fw, row)} onNavigate={onNavigate} />)}</div>
        </section>;
      })}</div>
    </section>
  </div>{notice.node}</main>;
}

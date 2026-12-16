import { useEffect, useState } from 'preact/hooks';
import { ApiError } from '../../api/client';
import type {
  GPUInfo,
  GPUProcess,
  GPUProcessFilter,
  HostSnapshot,
  ManagedGPUInstance,
  UpdateGPUPreferenceRequest,
} from '../../api/types';
import { HoverSurface, useHoverPopover } from '../../components/HoverSurface';
import { t, type MessageKey } from '../../i18n';

interface Props {
  host: HostSnapshot | null;
  liveStale?: boolean;
  reprobing: boolean;
  onReprobe: () => void;
  onRefreshHost?: () => Promise<void>;
  onUpdateGpu?: (req: UpdateGPUPreferenceRequest) => Promise<void>;
  onInstanceAction?: (instanceId: string, action: 'start' | 'stop' | 'restart') => Promise<void>;
  onNavigate?: (path: string) => void;
}

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const MAX_NOTE_LEN = 120;

const filterOptions: { value: GPUProcessFilter; label: MessageKey }[] = [
  { value: 'all', label: 'gpuFilterAll' },
  { value: 'compute_managed', label: 'gpuFilterComputeManaged' },
  { value: 'hide_graphics', label: 'gpuFilterHideGraphics' },
];

function formatGiB(bytes: number): string {
  return `${(bytes / GiB).toFixed(1)} GiB`;
}

function formatGpuVramSummary(gpu: GPUInfo, liveStale: boolean): string {
  if (liveStale) {
    return gpu.TotalVRAMBytes > 0
      ? `${t('heroUnavailable')} / ${formatGiB(gpu.TotalVRAMBytes)}`
      : t('gpuVramLiveUnavailable');
  }
  return `${formatGiB(gpu.UsedVRAMBytes)} / ${formatGiB(gpu.TotalVRAMBytes)}`;
}

function formatProcVRAM(bytes: number): string {
  if (bytes < GiB) return `${Math.round(bytes / MiB)} MiB`;
  return `${(bytes / GiB).toFixed(2)} GiB`;
}

function formatProcType(type: string): string {
  const norm = type.toUpperCase();
  if (norm === 'C') return t('procTypeCompute');
  if (norm === 'G') return t('procTypeGraphics');
  if (norm === 'C+G') return t('procTypeBoth');
  return type;
}

function gpuKey(gpu: GPUInfo): string {
  return gpu.StableID || `${gpu.Vendor}-${gpu.Index}-${gpu.Name}`;
}

function filterProcesses(procs: GPUProcess[] | null, filter: GPUProcessFilter): GPUProcess[] {
  const list = procs ?? [];
  if (filter === 'all') return list;
  if (filter === 'compute_managed') {
    return list.filter(proc => {
      const norm = proc.Type.toUpperCase();
      return Boolean(proc.instance_id) || norm === 'C' || norm === 'C+G';
    });
  }
  return list.filter(proc => {
    const norm = proc.Type.toUpperCase();
    return norm !== 'G' || Boolean(proc.instance_id);
  });
}

function uniqueManagedInstances(list?: ManagedGPUInstance[]): ManagedGPUInstance[] {
  if (!list?.length) return [];
  const seen = new Set<string>();
  return list.filter(item => {
    if (!item.id || seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

function instanceStateLabel(state: string): string {
  if (state === 'running' || state === 'starting' || state === 'stopped' || state === 'failed' || state === 'unavailable') {
    return t(state);
  }
  return state || t('unavailable');
}

function instanceStateClass(state: string): string {
  if (state === 'running') return 'good';
  if (state === 'starting') return 'warning';
  if (state === 'failed') return 'critical';
  return '';
}

function GPUPanelContent({
  gpu,
  liveStale,
  onRefreshHost,
  onUpdateGpu,
  onInstanceAction,
  onNavigate,
}: {
  gpu: GPUInfo;
  liveStale: boolean;
  onRefreshHost?: () => Promise<void>;
  onUpdateGpu?: (req: UpdateGPUPreferenceRequest) => Promise<void>;
  onInstanceAction?: (instanceId: string, action: 'start' | 'stop' | 'restart') => Promise<void>;
  onNavigate?: (path: string) => void;
}) {
  const [noteDraft, setNoteDraft] = useState(gpu.note ?? '');
  const [localFilter, setLocalFilter] = useState<GPUProcessFilter>(gpu.process_filter ?? 'all');
  const [busy, setBusy] = useState(false);
  const [noteSaved, setNoteSaved] = useState(false);
  const [panelError, setPanelError] = useState('');

  useEffect(() => {
    setNoteDraft(gpu.note ?? '');
    setNoteSaved(false);
    setPanelError('');
  }, [gpu.StableID, gpu.Index, gpu.note]);

  useEffect(() => {
    setLocalFilter(gpu.process_filter ?? 'all');
  }, [gpu.StableID, gpu.Index, gpu.process_filter]);

  const stableId = gpu.StableID ?? '';
  const canEditPrefs = Boolean(stableId && onUpdateGpu);
  const monitored = gpu.monitored !== false;
  const filteredProcs = filterProcesses(gpu.Processes, localFilter);
  const managed = uniqueManagedInstances(gpu.managed_instances);

  async function savePatch(patch: Omit<UpdateGPUPreferenceRequest, 'stable_id'>, markNoteSaved = false) {
    if (!stableId || !onUpdateGpu) return;
    setBusy(true);
    setPanelError('');
    setNoteSaved(false);
    try {
      await onUpdateGpu({ stable_id: stableId, ...patch });
      if (markNoteSaved) setNoteSaved(true);
    } catch (err) {
      setPanelError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function handleFilterChange(next: GPUProcessFilter) {
    setLocalFilter(next);
    if (canEditPrefs) {
      await savePatch({ process_filter: next });
    }
  }

  async function runInstanceAction(instanceId: string, action: 'start' | 'stop' | 'restart') {
    if (!onInstanceAction || liveStale) return;
    setBusy(true);
    setPanelError('');
    try {
      await onInstanceAction(instanceId, action);
    } catch (err) {
      setPanelError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setBusy(false);
    }
  }

  async function refreshNow() {
    if (!onRefreshHost) return;
    setBusy(true);
    setPanelError('');
    try {
      await onRefreshHost();
    } catch (err) {
      setPanelError(err instanceof ApiError ? err.message : t('requestFailed'));
    } finally {
      setBusy(false);
    }
  }

  return <div class="stack-sm gpu-panel">
    <div class="row">
      <strong>{gpu.Name}</strong>
      <span class="badge">{gpu.Vendor}</span>
      <span class={`badge ${monitored ? 'good' : 'warning'}`}>
        {t(monitored ? 'gpuMonitored' : 'gpuUnmonitored')}
      </span>
      {gpu.StableIDSource === 'pci_slot' && <span class="badge">{t('gpuSlotIdentity')}</span>}
      <div class="spacer" />
      {onRefreshHost && <button type="button" class="btn sm" disabled={busy} onClick={() => void refreshNow()}>
        {t('gpuRefreshLive')}
      </button>}
    </div>

    {gpu.TelemetrySupported && <div class="row">
      <span class="muted">{t('gpuVramUsedTotal')}:</span>
      <strong class="num">{formatGpuVramSummary(gpu, liveStale)}</strong>
      {gpu.PCIBusID && <span class="muted mono">{gpu.PCIBusID}</span>}
    </div>}

    {liveStale && <div class="banner warning" role="status">{t('gpuLiveStaleWarning')}</div>}
    {panelError && <div class="banner critical" role="alert">{panelError}</div>}

    {canEditPrefs && <div class="stack-sm gpu-panel-controls">
      <label class="checkbox-row">
        <input
          type="checkbox"
          checked={monitored}
          disabled={busy}
          onChange={e => void savePatch({ monitored: e.currentTarget.checked })}
        />
        <span>{t('gpuMonitorToggle')}</span>
      </label>

      <div class="field">
        <label for={`gpu-note-${gpuKey(gpu)}`}>{t('gpuNoteLabel')}</label>
        <div class="row">
          <input
            id={`gpu-note-${gpuKey(gpu)}`}
            class="input"
            type="text"
            maxLength={MAX_NOTE_LEN}
            value={noteDraft}
            placeholder={t('gpuNotePlaceholder')}
            disabled={busy}
            style={{ flex: '1 1 180px' }}
            onInput={e => {
              setNoteDraft(e.currentTarget.value.slice(0, MAX_NOTE_LEN));
              setNoteSaved(false);
            }}
          />
          <button
            type="button"
            class="btn sm primary"
            disabled={busy}
            onClick={() => void savePatch({ note: noteDraft.slice(0, MAX_NOTE_LEN) }, true)}
          >
            {t('gpuNoteSave')}
          </button>
        </div>
        {noteSaved && <span class="badge good" role="status">{t('gpuNoteSaved')}</span>}
      </div>
    </div>}

    {gpu.TelemetrySupported && <div class="stack-sm">
      <div class="row">
        <span class="field-label">{t('gpuFilterLabel')}</span>
        <div class="row" role="group" aria-label={t('gpuFilterLabel')}>
          {filterOptions.map(opt => <button
            key={opt.value}
            type="button"
            class="btn sm"
            aria-pressed={localFilter === opt.value}
            disabled={busy}
            onClick={() => void handleFilterChange(opt.value)}
          >
            {t(opt.label)}
          </button>)}
        </div>
      </div>

      {liveStale ? <span class="muted">{t('gpuProcessesLiveStale')}</span> : !filteredProcs.length ? <span class="muted">{t('gpuNoProcesses')}</span> : <div class="table-wrap">
        <table class="tbl">
          <thead>
            <tr>
              <th>{t('procPid')}</th>
              <th>{t('procName')}</th>
              <th>{t('procType')}</th>
              <th>{t('procVram')}</th>
              <th>{t('gpuProcessOwner')}</th>
            </tr>
          </thead>
          <tbody>
            {filteredProcs.map(proc => <tr key={`${proc.PID}-${proc.Name}`}>
              <td class="num">{proc.PID}</td>
              <td class="mono">{proc.Name}</td>
              <td>{formatProcType(proc.Type)}</td>
              <td class="num">{formatProcVRAM(proc.UsedVRAMBytes)}</td>
              <td>{proc.instance_name ? <span class="badge info">{proc.instance_name}</span> : <span class="muted">{t('gpuExternalProcess')}</span>}</td>
            </tr>)}
          </tbody>
        </table>
      </div>}
    </div>}

    {managed.length > 0 && <div class="stack-sm">
      <div class="field-label">{t('gpuManagedInstancesTitle')}</div>
      {managed.map(inst => {
        const stop = inst.state === 'running' || inst.state === 'starting';
        const actionDisabled = busy || liveStale || inst.state === 'unavailable' || !onInstanceAction;
        const detailPath = `/instances/${encodeURIComponent(inst.id)}`;
        return <div key={inst.id} class="row gpu-managed-row">
          <strong>{inst.name}</strong>
          <span class={`badge ${instanceStateClass(inst.state)}`}>{instanceStateLabel(inst.state)}</span>
          <div class="spacer" />
          <button
            type="button"
            class="btn sm"
            disabled={actionDisabled}
            onClick={() => void runInstanceAction(inst.id, stop ? 'stop' : 'start')}
          >
            {t(stop ? 'stop' : 'start')}
          </button>
          <button
            type="button"
            class="btn sm"
            disabled={actionDisabled}
            onClick={() => void runInstanceAction(inst.id, 'restart')}
          >
            {t('restart')}
          </button>
          <a
            class="btn sm"
            href={detailPath}
            onClick={e => {
              if (onNavigate) {
                e.preventDefault();
                onNavigate(detailPath);
              }
            }}
          >
            {t('details')}
          </a>
        </div>;
      })}
    </div>}
  </div>;
}

export function HardwareSection({
  host,
  liveStale: liveStaleProp,
  reprobing,
  onReprobe,
  onRefreshHost,
  onUpdateGpu,
  onInstanceAction,
  onNavigate,
}: Props) {
  const gpuPop = useHoverPopover<string>({ mode: 'dialog' });
  const [refreshingLive, setRefreshingLive] = useState(false);

  if (!host) {
    return <section class="card stack-sm" aria-label={t('hostHardwareTitle')}>
      <div class="section-head">
        <h2>{t('hostHardwareTitle')}</h2>
      </div>
      <p class="muted">{t('loadingData')}</p>
    </section>;
  }

  const gpus = host.GPUs ?? [];
  const liveStale = Boolean(liveStaleProp || host.live_stale);
  const rawWarnings = host.System.Warnings ?? [];
  const warnings = [...rawWarnings];
  if (!host.System.SystemdUserAvailable && !rawWarnings.some(w => w.toLowerCase().includes('systemd'))) {
    warnings.push(t('sysSystemdUnavailableWarn'));
  }
  if (!host.System.LingerEnabled && !rawWarnings.some(w => w.toLowerCase().includes('linger'))) {
    warnings.push(t('sysLingerDisabledWarn'));
  }
  if (host.System.IsWSL2 && !rawWarnings.some(w => w.toLowerCase().includes('wsl'))) {
    warnings.push(t('sysWsl2Warn'));
  }

  async function handleLiveRefresh() {
    if (!onRefreshHost) return;
    setRefreshingLive(true);
    try {
      await onRefreshHost();
    } catch {
      // Parent handles top-level errors if needed.
    } finally {
      setRefreshingLive(false);
    }
  }

  return <section class="stack" aria-label={t('hostHardwareTitle')}>
    <div class="section-head">
      <div class="row">
        <h2>{t('hostHardwareTitle')}</h2>
        {host.ProbedAt && <span class="muted">{t('probedAt', { time: host.ProbedAt })}</span>}
      </div>
      <div class="row">
        {onRefreshHost && <button type="button" class="btn" disabled={refreshingLive || reprobing} onClick={() => void handleLiveRefresh()}>
          {t('gpuRefreshLive')}
        </button>}
        <button type="button" class="btn" disabled={reprobing} onClick={onReprobe}>
          {reprobing ? t('reprobing') : t('reprobeHost')}
        </button>
      </div>
    </div>

    <div class="grid c2">
      <div class="card stack-sm" aria-label={t('cpuCardTitle')}>
        <h3>{t('cpuCardTitle')}</h3>
        <dl class="kv-grid">
          <div class="kv-item"><dt>{t('cpuModel')}</dt><dd>{host.CPU.Model || t('unavailable')}</dd></div>
          <div class="kv-item">
            <dt>{t('cpuCoresThreads')}</dt>
            <dd class="num">{t('cpuCoresThreadsValue', { cores: host.CPU.PhysicalCores, threads: host.CPU.LogicalThreads })}</dd>
          </div>
          <div class="kv-item">
            <dt>{t('cpuHybridCores')}</dt>
            <dd class="num">{t('cpuHybridCoresValue', { p: host.CPU.PCores, e: host.CPU.ECores })}</dd>
          </div>
          <div class="kv-item"><dt>{t('cpuNuma')}</dt><dd class="num">{host.CPU.NUMANodes}</dd></div>
        </dl>
        <div class="row">
          <span class="muted">{t('cpuISA')}:</span>
          <span class={`badge ${host.CPU.AVX2 ? 'good' : ''}`}>AVX2: {host.CPU.AVX2 ? t('supported') : t('unsupported')}</span>
          <span class={`badge ${host.CPU.AVX512 ? 'good' : ''}`}>AVX-512: {host.CPU.AVX512 ? t('supported') : t('unsupported')}</span>
          <span class={`badge ${host.CPU.AMX ? 'good' : ''}`}>AMX: {host.CPU.AMX ? t('supported') : t('unsupported')}</span>
        </div>
      </div>

      <div class="card stack-sm" aria-label={t('memoryCardTitle')}>
        <h3>{t('memoryCardTitle')}</h3>
        <dl class="kv-grid">
          <div class="kv-item"><dt>{t('memTotal')}</dt><dd class="num">{formatGiB(host.Memory.TotalBytes)}</dd></div>
          <div class="kv-item">
            <dt>{t('memAvailable')} ({t('memAvailableNoSwap')})</dt>
            <dd class="num">{formatGiB(host.Memory.AvailableBytes)}</dd>
          </div>
          <div class="kv-item"><dt>{t('memCached')}</dt><dd class="num">{formatGiB(host.Memory.CachedBytes)}</dd></div>
          <div class="kv-item">
            <dt>{t('memSwap')}</dt>
            <dd class="num">{formatGiB(host.Memory.SwapUsedBytes)} / {formatGiB(host.Memory.SwapTotalBytes)}</dd>
          </div>
        </dl>
      </div>
    </div>

    <div class="card stack-sm" aria-label={t('gpuCardTitle')}>
      <div class="section-head">
        <h3>{t('gpuCardTitle')}</h3>
        {host.gpu_scope?.state === 'all_unmonitored' && (
          <span class="badge warning">{t('heroAllUnmonitored')}</span>
        )}
      </div>

      {!host.HasAvailableNVIDIA && <div class="banner warning" role="status">
        <strong>{host.GPUStatusNote || t('noNvidiaFallback')}</strong>
        <div>{t('noNvidiaOtherFeaturesOk')}</div>
      </div>}

      {gpus.length > 0 && <div class="gpu-grid">
        {gpus.map(gpu => {
          const key = gpuKey(gpu);
          const monitored = gpu.monitored !== false;
          const interactive = gpu.TelemetrySupported || Boolean(gpu.StableID);
          const isOpen = gpuPop.activeKey === key;

          if (!interactive) {
            return <div key={key} class="card stack-sm gpu-card-static">
              <div class="row">
                <strong>{gpu.Name}</strong>
                <span class="badge">{gpu.Vendor}</span>
                <span class="badge warning">{t('unavailable')}</span>
              </div>
              <div class="banner warning">{gpu.UnsupportedReason || t('amdUnsupportedFallback')}</div>
            </div>;
          }

          return <button
            key={key}
            type="button"
            class={`card stack-sm gpu-card${!monitored ? ' is-unmonitored' : ''}${isOpen ? ' is-open' : ''}`}
            aria-label={t('gpuPanelLabel', { name: gpu.Name })}
            {...gpuPop.getTriggerProps(key)}
          >
            <div class="row">
              <strong>{gpu.Name}</strong>
              <span class="badge">{gpu.Vendor}</span>
              {!gpu.TelemetrySupported && <span class="badge warning">{t('unavailable')}</span>}
              <span class={`badge ${monitored ? 'good' : 'warning'}`}>
                {t(monitored ? 'gpuMonitored' : 'gpuUnmonitored')}
              </span>
            </div>

            {!gpu.TelemetrySupported ? (
              <div class="banner warning">{gpu.UnsupportedReason || t('amdUnsupportedFallback')}</div>
            ) : (
              <>
                <dl class="kv-grid gpu-card-metrics">
                  <div class="kv-item">
                    <dt>{t('gpuVramUsedTotal')}</dt>
                    <dd class="num">{formatGpuVramSummary(gpu, liveStale)}</dd>
                  </div>
                  <div class="kv-item"><dt>{t('gpuComputeCap')}</dt><dd class="mono">{gpu.ComputeCap || t('unavailable')}</dd></div>
                  <div class="kv-item"><dt>{t('gpuDriver')}</dt><dd class="mono">{gpu.DriverVersion || t('unavailable')}</dd></div>
                  {!liveStale && gpu.TempC !== null && <div class="kv-item"><dt>{t('temp')}</dt><dd class="num">{gpu.TempC} °C</dd></div>}
                </dl>
                <div class="row">
                  <span class="muted">{liveStale ? t('gpuProcessesLiveStale') : t('gpuProcessCount', { count: gpu.Processes?.length ?? 0 })}</span>
                  {gpu.note && <span class="badge gpu-note-chip">{gpu.note}</span>}
                </div>
              </>
            )}
          </button>;
        })}
      </div>}

      <HoverSurface
        controller={gpuPop}
        mode="dialog"
        placement="bottom-start"
        className="gpu-hover-surface"
        freezeSampling={false}
        label={(() => {
          const found = gpus.find(g => gpuKey(g) === gpuPop.activeKey);
          return found ? t('gpuPanelLabel', { name: found.Name }) : t('gpuCardTitle');
        })()}
      >
        {activeKey => {
          const activeGpu = gpus.find(g => gpuKey(g) === activeKey);
          if (!activeGpu) return null;
          return <GPUPanelContent
            gpu={activeGpu}
            liveStale={liveStale}
            onRefreshHost={onRefreshHost}
            onUpdateGpu={onUpdateGpu}
            onInstanceAction={onInstanceAction}
            onNavigate={onNavigate}
          />;
        }}
      </HoverSurface>
    </div>

    <div class="card stack-sm" aria-label={t('systemCardTitle')}>
      <h3>{t('systemCardTitle')}</h3>
      <dl class="kv-grid">
        <div class="kv-item"><dt>{t('sysDistro')}</dt><dd>{host.System.Distro || t('unavailable')}</dd></div>
        <div class="kv-item"><dt>{t('sysKernel')}</dt><dd class="mono">{host.System.Kernel || t('unavailable')}</dd></div>
        <div class="kv-item">
          <dt>{t('sysSystemd')}</dt>
          <dd>
            <span class={`badge ${host.System.SystemdUserAvailable ? 'good' : 'critical'}`}>
              {host.System.SystemdUserAvailable ? t('available') : t('unavailable')}
            </span>
          </dd>
        </div>
        <div class="kv-item">
          <dt>{t('sysLinger')}</dt>
          <dd>
            <span class={`badge ${host.System.LingerEnabled ? 'good' : 'warning'}`}>
              {host.System.LingerEnabled ? t('enabled') : t('disabled')}
            </span>
          </dd>
        </div>
        <div class="kv-item">
          <dt>{t('sysWsl2')}</dt>
          <dd>
            <span class={`badge ${host.System.IsWSL2 ? 'warning' : ''}`}>
              {host.System.IsWSL2 ? t('yes') : t('no')}
            </span>
          </dd>
        </div>
      </dl>

      {warnings.length > 0 && <div class="banner warning" role="alert">
        <strong>{t('sysWarningsTitle')}</strong>
        <ul>
          {warnings.map((warn, i) => <li key={i}>{warn}</li>)}
        </ul>
      </div>}
    </div>
  </section>;
}

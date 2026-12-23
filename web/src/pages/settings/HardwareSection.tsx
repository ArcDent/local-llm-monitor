import { useEffect, useRef, useState } from 'preact/hooks';
import { ApiError } from '../../api/client';
import type { GPUInfo, GPUProcess, GPUProcessFilter, HostSnapshot, ManagedGPUInstance, UpdateGPUPreferenceRequest } from '../../api/types';
import { InlineConfirm, OpSlot } from '../../components/Confirm';
import { Disclosure, RevealButton } from '../../components/Disclosure';
import { Icon } from '../../components/Icon';
import type { Notice } from '../../components/Notice';
import { Switch } from '../../components/Switch';
import { t, type MessageKey } from '../../i18n';
import { useSmoothHeight } from '../../motion/hooks';
import type { HostState } from './useHostSnapshot';

interface Props {
  state: HostState;
  notice: Notice;
  onDirty: (dirty: boolean) => void;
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

const gib = (bytes: number) => (bytes / GiB).toFixed(1);
const reasonOf = (err: unknown) => err instanceof ApiError ? err.message : t('requestFailed');

function formatProcVRAM(proc: Pick<GPUProcess, 'UsedVRAMBytes' | 'UsedVRAMValid'>): string {
  if (proc.UsedVRAMValid === false) return t('unavailable');
  if (proc.UsedVRAMBytes < GiB) return `${Math.round(proc.UsedVRAMBytes / MiB)} MiB`;
  return `${(proc.UsedVRAMBytes / GiB).toFixed(2)} GiB`;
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
  const seen = new Set<string>();
  return (list ?? []).filter(item => {
    if (!item.id || seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}

const STATES = ['running', 'starting', 'stopped', 'failed', 'disconnected', 'unavailable'] as const;
type InstanceState = typeof STATES[number];
export function stateLabel(state: string): string {
  return STATES.includes(state as InstanceState) ? t(state as InstanceState) : state || t('unavailable');
}
export function stateTone(state: string): string {
  if (state === 'running') return 'good';
  if (state === 'starting' || state === 'disconnected') return 'warn';
  if (state === 'failed') return 'bad';
  return 'off';
}

function GPURow({ gpu, state, notice, onDirty, onNavigate }: Props & { gpu: GPUInfo }) {
  const { liveStale: stale } = state;
  const savedNote = gpu.note ?? '';
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState(savedNote);
  const [filter, setFilter] = useState<GPUProcessFilter>(gpu.process_filter ?? 'all');
  const [pendingMonitor, setPendingMonitor] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  /** 正在确认的启停。生产实例的状态或修订变了就自动作废。 */
  const [asking, setAsking] = useState<{ id: string; what: 'stop' | 'restart'; state: string; revision?: string } | null>(null);
  const [error, setError] = useState('');
  const noteInput = useRef<HTMLInputElement>(null);
  const procs = useRef<HTMLDivElement>(null);
  const drawer = useRef<HTMLDivElement>(null);
  useSmoothHeight(procs, filter);
  useEffect(() => { setNote(savedNote); }, [savedNote]);
  useEffect(() => { setFilter(gpu.process_filter ?? 'all'); }, [gpu.process_filter]);
  const dirty = note.trim() !== savedNote;
  useEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
  }, [dirty]);

  const stableId = gpu.StableID ?? '';
  const name = gpu.Vendor === 'NVIDIA' ? `GPU ${gpu.Index}` : `${gpu.Vendor} GPU ${gpu.Index}`;
  const model = gpu.Name.replace(/^NVIDIA /, '');
  const monitored = pendingMonitor ?? gpu.monitored !== false;
  const editable = Boolean(stableId);
  const rows = filterProcesses(gpu.Processes, filter);
  const managed = uniqueManagedInstances(gpu.managed_instances);
  const asked = asking && managed.find(inst => inst.id === asking.id);
  const gone = !asking ? '' : stale ? 'askStale' : asked?.state !== asking.state ? 'askStateChanged' : asked.revision_id !== asking.revision ? 'askRevisionChanged' : '';
  useEffect(() => { if (gone) { setError(t(gone)); cancelAsk(); } }, [gone]);
  const used = gpu.TotalVRAMBytes > 0 ? gpu.UsedVRAMBytes / gpu.TotalVRAMBytes : 0;
  const readings = [gpu.TempC !== null && `${gpu.TempC} °C`, gpu.PowerWatts != null && `${Math.round(gpu.PowerWatts)} W`].filter(Boolean).join(' · ');
  const drawerId = `gpu-${gpuKey(gpu)}`;

  async function save(patch: Omit<UpdateGPUPreferenceRequest, 'stable_id'>, done: string, undo?: () => void) {
    setError('');
    try {
      await state.updateGpu({ stable_id: stableId, ...patch });
      if (done) notice.show(done, { undo });
      return true;
    } catch (err) {
      setError(reasonOf(err));
      return false;
    }
  }
  async function monitor(next: boolean, undoable = true) {
    setPendingMonitor(next);
    await save({ monitored: next }, t(next ? 'gpuMonitorOn' : 'gpuMonitorOff', { name }), undoable ? () => void monitor(!next, false) : undefined);
    setPendingMonitor(null);
  }
  async function saveNote(next: string, undoable = true) {
    const before = savedNote;
    setBusy(true);
    const saved = await save({ note: next }, t('gpuNoteSaved', { name }), undoable ? () => { setNote(before); void saveNote(before, false); } : undefined);
    setBusy(false);
    if (saved) setNote(next);
    if (undoable) noteInput.current?.focus({ preventScroll: true });
  }
  async function act(id: string, action: 'start' | 'stop' | 'restart') {
    setAsking(null);
    if (stale) return;
    setBusy(true);
    setError('');
    try {
      await state.instanceAction(id, action);
    } catch (err) {
      setError(reasonOf(err));
    } finally {
      setBusy(false);
    }
  }
  /** 会中断推理请求的先问一句，取消后焦点回到原来的按钮。 */
  function press(inst: ManagedGPUInstance, what: 'start' | 'stop' | 'restart') {
    if ((inst.state === 'running' || inst.state === 'starting') && what !== 'start') setAsking({ id: inst.id, what, state: inst.state, revision: inst.revision_id });
    else void act(inst.id, what);
  }
  function cancelAsk() {
    const was = asking;
    setAsking(null);
    window.setTimeout(() => drawer.current?.querySelector<HTMLElement>(`[data-key="${was?.id}"] [data-op="${was?.what}"]`)?.focus({ preventScroll: true }), 0);
  }
  const link = (id: string, label: string) => {
    const path = `/instances/${encodeURIComponent(id)}`;
    return <a class="line-name" href={path} onClick={e => { if (onNavigate) { e.preventDefault(); onNavigate(path); } }}>{label}</a>;
  };

  return <div class="gpu-row-wrap" role="group" aria-label={`${name} ${model}`}>
    <div class="gpu-row">
      <div class="gpu-id"><strong>{name}</strong><span class="soft">{savedNote || model}</span></div>
      <div class="gpu-mid">{gpu.TelemetrySupported ? <>
        <div class={`bar-track${stale ? ' stale' : ''}`}><div class={`bar-fill sampling ${used > .85 ? 'warn' : 'accent'}`} style={{ width: `${used * 100}%` }} /></div>
        <div class="row-between">
          <span class="num">{stale ? t('heroUnavailable') : gib(gpu.UsedVRAMBytes)} / {gib(gpu.TotalVRAMBytes)} GiB</span>
          <span class="soft num">{stale ? t('gpuReadingsStale') : readings}</span>
        </div>
      </> : <span class="soft">{gpu.UnsupportedReason || t('amdUnsupportedFallback')}</span>}</div>
      <div class="gpu-ops">
        {(gpu.TelemetrySupported || editable) && <button type="button" class="btn ghost sm" aria-expanded={open} aria-controls={drawerId}
          aria-label={t(open ? 'gpuCollapse' : 'gpuExpand', { name })} onClick={() => setOpen(!open)}>
          <Icon name="chevRight" size={13} class="fold-chev" /><span>{t(open ? 'collapse' : 'details')}</span></button>}
        {editable && <span class="switch-wrap"><span aria-hidden="true">{t('gpuMonitorShort')}</span>
          <Switch label={t('gpuMonitorToggle', { name })} checked={monitored} disabled={pendingMonitor !== null} onChange={next => void monitor(next)} /></span>}
      </div>
    </div>
    {error && <div class="banner bad row-alert" role="alert"><div class="banner-body">{error}</div></div>}
    <Disclosure open={open} id={drawerId}><div ref={drawer} class="gpu-drawer">
      {editable && <form class="note-row" onSubmit={e => { e.preventDefault(); if (dirty) void saveNote(note.trim()); }}>
        <div class="field"><label for={`${drawerId}-note`}>{t('gpuNoteLabel')}</label>
          <input ref={noteInput} id={`${drawerId}-note`} class="input" type="text" maxLength={MAX_NOTE_LEN} value={note}
            placeholder={t('gpuNotePlaceholder')} disabled={busy} onInput={e => setNote(e.currentTarget.value.slice(0, MAX_NOTE_LEN))} /></div>
        {dirty && <button type="submit" class="btn rise-in" disabled={busy}>{t('gpuNoteSave')}</button>}
      </form>}
      {managed.length > 0 && <div class="line-list">{managed.map(inst => {
        const stop = inst.state === 'running' || inst.state === 'starting';
        const blocked = busy || stale || inst.state === 'unavailable' || inst.state === 'disconnected';
        const ask = !gone && !busy && asking?.id === inst.id ? asking.what : null;
        return <div key={inst.id} class="line-item" data-key={inst.id}><div class="line-row slim">
          <div class="line-main">{link(inst.id, inst.name)}</div>
          <span class="status-mark"><i class={`status-dot ${stateTone(inst.state)}`} />{stateLabel(inst.state)}</span>
          <OpSlot mode={ask ? `confirm-${ask}` : 'ops'}>{ask
            ? <InlineConfirm note={t('stopNote')} confirmLabel={t(ask === 'stop' ? 'confirmStop' : 'confirmRestart')} danger={ask === 'stop'} verb={ask === 'stop' ? 'danger' : 'refresh'}
              onCancel={cancelAsk} onConfirm={() => void act(inst.id, ask)} />
            : <div class="row">
              <button type="button" class="btn sm" data-op={stop ? 'stop' : 'start'} disabled={blocked} aria-label={`${t(stop ? 'stop' : 'start')} ${inst.name}`} onClick={() => press(inst, stop ? 'stop' : 'start')}>{t(stop ? 'stop' : 'start')}</button>
              <button type="button" class="btn sm" data-op="restart" data-verb="refresh" disabled={blocked} aria-label={`${t('restart')} ${inst.name}`} onClick={() => press(inst, 'restart')}>{t('restart')}</button>
            </div>}</OpSlot>
        </div></div>;
      })}</div>}
      {gpu.TelemetrySupported && <div>
        <div class="proc-head"><label for={`${drawerId}-procs`}>{t('gpuProcessesTitle')}</label>
          <select id={`${drawerId}-procs`} class="select" value={filter} onChange={e => {
            const next = e.currentTarget.value as GPUProcessFilter;
            setFilter(next);
            if (editable) void save({ process_filter: next }, '');
          }}>{filterOptions.map(opt => <option key={opt.value} value={opt.value}>{t(opt.label)}</option>)}</select></div>
        <div ref={procs} class="proc-list">
          {stale ? <p class="soft">{t('gpuProcessesLiveStale')}</p>
            : !rows.length ? <p class="soft">{t(gpu.Processes?.length ? 'gpuNoFilteredProcesses' : 'gpuNoProcesses')}</p>
              : rows.map(proc => <div key={`${proc.PID}-${proc.Name}`} class="proc-row">
                {proc.instance_id && proc.instance_name ? link(proc.instance_id, proc.instance_name) : <span>{proc.Name}</span>}
                <span class="soft">{proc.instance_name ? proc.Name : formatProcType(proc.Type)}</span>
                <span class="soft num">PID {proc.PID}</span><span class="num">{formatProcVRAM(proc)}</span>
              </div>)}
        </div>
      </div>}
      <p class="field-hint">{[gpu.Name, gpu.PCIBusID, gpu.DriverVersion && t('gpuDriverValue', { version: gpu.DriverVersion }),
        gpu.ComputeCap && t('gpuComputeCapValue', { value: gpu.ComputeCap }), gpu.StableIDSource === 'pci_slot' && t('gpuSlotIdentity')].filter(Boolean).join(' · ')}</p>
    </div></Disclosure>
  </div>;
}

function warningsOf(host: HostSnapshot): string[] {
  const raw = host.System.Warnings ?? [], said = (word: string) => raw.some(w => w.toLowerCase().includes(word));
  return [...raw,
    ...(!host.System.SystemdUserAvailable && !said('systemd') ? [t('sysSystemdUnavailableWarn')] : []),
    ...(!host.System.LingerEnabled && !said('linger') ? [t('sysLingerDisabledWarn')] : []),
    ...(host.System.IsWSL2 && !said('wsl') ? [t('sysWsl2Warn')] : [])];
}

function HostDetails({ host }: { host: HostSnapshot }) {
  const { CPU: cpu, Memory: mem, System: sys } = host;
  const has = (on: boolean) => t(on ? 'supported' : 'unsupported');
  const rows: [string, string][] = [
    [t('cpuCoresThreads'), t('cpuCoresThreadsValue', { cores: cpu.PhysicalCores, threads: cpu.LogicalThreads })],
    ...(cpu.PCores || cpu.ECores ? [[t('cpuHybridCores'), t('cpuHybridCoresValue', { p: cpu.PCores, e: cpu.ECores })] as [string, string]] : []),
    [t('cpuISA'), `AVX2 ${has(cpu.AVX2)} · AVX-512 ${has(cpu.AVX512)} · AMX ${has(cpu.AMX)}`],
    [t('cpuNuma'), String(cpu.NUMANodes)],
    [t('memAvailable'), `${gib(mem.AvailableBytes)} / ${gib(mem.TotalBytes)} GiB`],
    [t('memCached'), `${gib(mem.CachedBytes)} GiB`],
    [t('memSwap'), `${gib(mem.SwapUsedBytes)} / ${gib(mem.SwapTotalBytes)} GiB`],
    [t('sysKernel'), sys.Kernel || t('unavailable')],
    [t('sysSystemd'), t(sys.SystemdUserAvailable ? 'available' : 'unavailable')],
    [t('sysLinger'), t(sys.LingerEnabled ? 'enabled' : 'disabled')],
    ...(sys.IsWSL2 ? [[t('sysWsl2'), t('yes')] as [string, string]] : []),
    ...(host.ProbedAt ? [[t('probedAt'), new Date(host.ProbedAt).toLocaleString('zh-CN')] as [string, string]] : []),
  ];
  return <dl class="kv-structured host-details">{rows.map(([label, value]) => <div key={label} class="kv-cell"><dt>{label}</dt><dd class="num">{value}</dd></div>)}</dl>;
}

export function HardwareSection({ state, notice, onDirty, onNavigate }: Props) {
  const { host, liveStale } = state;
  const [details, setDetails] = useState(false);
  const drafts = useRef(new Set<string>());
  const gpus = host?.GPUs ?? [];
  const watched = gpus.filter(gpu => gpu.TelemetrySupported);
  const warnings = host ? warningsOf(host) : [];
  async function reprobe() {
    if (await state.reprobe()) notice.show(t('hostReprobed'));
  }
  return <>
    <div class="pick-head"><h2>{t('settingsHardware')}</h2>
      {watched.length > 0 && <span class="soft num">{t('gpuMonitoredCount', { count: watched.filter(gpu => gpu.monitored !== false).length, total: watched.length })}</span>}</div>
    {state.error && <div class="banner bad block-gap" role="alert"><div class="banner-head"><div class="banner-body">{state.error}</div>
      <button type="button" class="btn" data-verb="refresh" onClick={() => void state.load()}>{t('retry')}</button></div></div>}
    {!host ? !state.error && <p class="soft">{t('loadingData')}</p> : <>
      {liveStale && watched.length > 0 && <div class="banner warn block-gap" role="status"><div class="banner-head">
        <div class="banner-body">{t('gpuLiveStaleWarning')}</div>
        <button type="button" class="btn" data-verb="refresh" onClick={() => void state.refreshHost().catch(err => notice.show(reasonOf(err), { tone: 'warn' }))}>{t('gpuRefreshLive')}</button></div></div>}
      {!host.HasAvailableNVIDIA && <div class="banner warn block-gap" role="status">
        <div class="banner-body"><strong>{host.GPUStatusNote || t('noNvidiaFallback')}</strong><br />{t('noNvidiaOtherFeaturesOk')}</div></div>}
      {warnings.length > 0 && <div class="banner warn block-gap" role="status"><div class="banner-body">
        {warnings.length === 1 ? warnings[0] : <ul>{warnings.map((warn, i) => <li key={i}>{warn}</li>)}</ul>}</div></div>}
      {gpus.length > 0 && <div class="gpu-list">{gpus.map(gpu => <GPURow key={gpuKey(gpu)} gpu={gpu} state={state} notice={notice} onNavigate={onNavigate}
        onDirty={on => { if (on) drafts.current.add(gpuKey(gpu)); else drafts.current.delete(gpuKey(gpu)); onDirty(drafts.current.size > 0); }} />)}</div>}
      <div class="host-line">
        <span>{[host.CPU.Model || t('unavailable'), t('hostCoresShort', { cores: host.CPU.PhysicalCores, threads: host.CPU.LogicalThreads }),
          t('hostMemoryShort', { size: gib(host.Memory.TotalBytes) }), host.System.Distro].filter(Boolean).join(' · ')}</span>
        <span class="row nowrap"><RevealButton open={details} onToggle={setDetails} id="host-details">{t('details')}</RevealButton>
          <button type="button" class="btn ghost sm" data-verb="refresh" disabled={state.reprobing} onClick={() => void reprobe()}>{t(state.reprobing ? 'reprobing' : 'reprobeHost')}</button></span>
      </div>
      <Disclosure open={details} id="host-details"><HostDetails host={host} /></Disclosure>
    </>}
  </>;
}

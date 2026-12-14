import type { HostSnapshot } from '../../api/types';
import { t } from '../../i18n';

interface Props {
  host: HostSnapshot | null;
  reprobing: boolean;
  onReprobe: () => void;
}

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

function formatGiB(bytes: number): string {
  return `${(bytes / GiB).toFixed(1)} GiB`;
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

export function HardwareSection({ host, reprobing, onReprobe }: Props) {
  if (!host) {
    return <section class="card stack-sm" aria-label={t('hostHardwareTitle')}>
      <div class="section-head">
        <h2>{t('hostHardwareTitle')}</h2>
      </div>
      <p class="muted">{t('loadingData')}</p>
    </section>;
  }

  const gpus = host.GPUs ?? [];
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

  return <section class="stack" aria-label={t('hostHardwareTitle')}>
    <div class="section-head">
      <div class="row">
        <h2>{t('hostHardwareTitle')}</h2>
        {host.ProbedAt && <span class="muted">{t('probedAt', { time: host.ProbedAt })}</span>}
      </div>
      <button type="button" class="btn" disabled={reprobing} onClick={onReprobe}>
        {reprobing ? t('reprobing') : t('reprobeHost')}
      </button>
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
      <h3>{t('gpuCardTitle')}</h3>
      {!host.HasAvailableNVIDIA && <div class="banner warning" role="status">
        <strong>{host.GPUStatusNote || t('noNvidiaFallback')}</strong>
        <div>{t('noNvidiaOtherFeaturesOk')}</div>
      </div>}

      {gpus.map(gpu => <div key={`${gpu.Vendor}-${gpu.Index}-${gpu.Name}`} class="card stack-sm">
        <div class="row">
          <strong>{gpu.Name}</strong>
          <span class="badge">{gpu.Vendor}</span>
          {!gpu.TelemetrySupported && <span class="badge warning">{t('unavailable')}</span>}
        </div>

        {!gpu.TelemetrySupported ? (
          <div class="banner warning">{gpu.UnsupportedReason || t('amdUnsupportedFallback')}</div>
        ) : (
          <>
            <dl class="kv-grid">
              <div class="kv-item">
                <dt>{t('gpuVramUsedTotal')}</dt>
                <dd class="num">{formatGiB(gpu.UsedVRAMBytes)} / {formatGiB(gpu.TotalVRAMBytes)}</dd>
              </div>
              <div class="kv-item"><dt>{t('gpuComputeCap')}</dt><dd class="mono">{gpu.ComputeCap || t('unavailable')}</dd></div>
              <div class="kv-item"><dt>{t('gpuDriver')}</dt><dd class="mono">{gpu.DriverVersion || t('unavailable')}</dd></div>
              {gpu.TempC !== null && <div class="kv-item"><dt>{t('temp')}</dt><dd class="num">{gpu.TempC} °C</dd></div>}
            </dl>

            <div class="stack-sm">
              <div class="muted">{t('gpuProcessesTitle')}</div>
              {!gpu.Processes?.length ? <span class="muted">{t('gpuNoProcesses')}</span> : <div class="table-wrap">
                <table class="tbl">
                  <thead>
                    <tr>
                      <th>{t('procPid')}</th>
                      <th>{t('procName')}</th>
                      <th>{t('procType')}</th>
                      <th>{t('procVram')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {gpu.Processes.map(proc => <tr key={`${proc.PID}-${proc.Name}`}>
                      <td class="num">{proc.PID}</td>
                      <td class="mono">{proc.Name}</td>
                      <td>{formatProcType(proc.Type)}</td>
                      <td class="num">{formatProcVRAM(proc.UsedVRAMBytes)}</td>
                    </tr>)}
                  </tbody>
                </table>
              </div>}
            </div>
          </>
        )}
      </div>)}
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

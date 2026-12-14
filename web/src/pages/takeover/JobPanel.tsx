import type { SwitchJob } from '../../api/types';
import { t, type MessageKey } from '../../i18n';

export function isJobSucceeded(state: string): boolean {
  return state === 'succeeded' || state === 'completed';
}

export function isJobRolledBack(state: string): boolean {
  return state === 'rolled_back' || state === 'external_restored';
}

export function isJobFailed(state: string): boolean {
  return state === 'failed' || state === 'rollback_failed';
}

export function isJobTerminal(state: string): boolean {
  return isJobSucceeded(state) || isJobRolledBack(state) || isJobFailed(state);
}

const stepMap: Record<string, MessageKey> = {
  prepare: 'stepPrepare',
  render: 'stepRender',
  stop: 'stepStop',
  wait_port: 'stepWaitPort',
  start: 'stepStart',
  ownership: 'stepOwnership',
  health: 'stepHealth',
  auth: 'stepAuth',
  text: 'stepText',
  image: 'stepImage',
  enable: 'stepEnable',
  disable: 'stepDisable',
  refresh_chain: 'stepRefreshChain',
};

function formatStep(step: string): string {
  if (!step) return t('none');
  if (step.startsWith('rollback_')) {
    const inner = step.slice('rollback_'.length);
    const label = stepMap[inner] ? t(stepMap[inner]) : inner;
    return t('stepRollback', { step: label });
  }
  return stepMap[step] ? t(stepMap[step]) : step;
}

function stateBadge(state: string): { text: string; cls: string } {
  if (isJobSucceeded(state)) return { text: t('jobStateSucceeded'), cls: 'good' };
  if (state === 'external_restored') return { text: t('jobStateExternalRestored'), cls: 'warning' };
  if (isJobRolledBack(state)) return { text: t('jobStateRolledBack'), cls: 'warning' };
  if (isJobFailed(state)) return { text: t('jobStateFailed'), cls: 'critical' };
  return { text: t('jobStateRunning'), cls: 'info' };
}

function formatTime(ts: number): string {
  if (!ts) return t('none');
  return new Date(ts).toLocaleString();
}

interface Props {
  activeJob: SwitchJob | null;
  jobs: SwitchJob[];
  onSelectJob: (job: SwitchJob) => void;
}

function extractManualRecoveryCmd(job: SwitchJob): string {
  const cmdLines = (job.ErrorMessage || '')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.includes('systemctl --user '));
  if (cmdLines.length > 0) {
    return cmdLines.map(line => line.slice(line.indexOf('systemctl --user '))).join('\n');
  }
  return `systemctl --user disable --now ${job.TargetUnit}\nsystemctl --user enable --now ${job.SourceUnit}`;
}

export function JobPanel({ activeJob, jobs, onSelectJob }: Props) {
  const badge = activeJob ? stateBadge(activeJob.State) : null;
  const isSwitch = activeJob ? activeJob.Direction !== 'restore' : false;
  const manualCmd = activeJob ? extractManualRecoveryCmd(activeJob) : '';

  return <div class="stack">
    {activeJob && <section class="card stack panel-enter" aria-label={t('jobProgressTitle')}>
      <div class="section-head">
        <div class="row">
          <h2>{t('jobProgressTitle')}</h2>
          <span class={`badge ${badge!.cls}`}>{badge!.text}</span>
          <span class="badge">{isSwitch ? t('jobDirectionSwitch') : t('jobDirectionRestore')}</span>
        </div>
        <span class="muted mono">{activeJob.ListenHost}:{activeJob.ListenPort}</span>
      </div>

      <dl class="kv-grid">
        <div class="kv-item"><dt>{t('jobSourceUnitLabel')}</dt><dd class="mono">{activeJob.SourceUnit}</dd></div>
        <div class="kv-item"><dt>{t('jobTargetUnitLabel')}</dt><dd class="mono">{activeJob.TargetUnit}</dd></div>
        <div class="kv-item"><dt>{t('jobStep')}</dt><dd>{formatStep(activeJob.Step)}</dd></div>
        <div class="kv-item"><dt>{t('address')}</dt><dd class="mono">{activeJob.ListenHost}:{activeJob.ListenPort}</dd></div>
      </dl>

      {isJobSucceeded(activeJob.State) && isSwitch && <div class="banner good" role="status">
        <strong>{t('takeoverSuccessTitle')}</strong>
        <ul>
          <li>{t('takeoverReminderUnitKept')}</li>
          <li>{t('takeoverReminderPrometheus')}</li>
        </ul>
      </div>}

      {isJobSucceeded(activeJob.State) && !isSwitch && <div class="banner good" role="status">
        <strong>{t('restoreSuccessTitle')}</strong>
      </div>}

      {isJobRolledBack(activeJob.State) && <div class="banner warning" role="alert">
        <strong>
          {isSwitch
            ? t('jobRolledBackTitle', { source: activeJob.SourceUnit })
            : t('jobRestoreRolledBackTitle', { target: activeJob.TargetUnit, source: activeJob.SourceUnit })}
        </strong>
        <div>{isSwitch ? t('jobRolledBackDesc') : t('jobRestoreRolledBackDesc')}</div>
      </div>}

      {isJobFailed(activeJob.State) && <div class="banner critical" role="alert">
        <strong>{t('jobFailedTitle')}</strong>
        <div>{t('jobFailedDesc')}</div>
        <div style={{ marginTop: '8px' }}>
          <span>{t('jobSourceUnitLabel')}: <code class="mono">{activeJob.SourceUnit}</code></span>
          {' · '}
          <span>{t('jobTargetUnitLabel')}: <code class="mono">{activeJob.TargetUnit}</code></span>
        </div>
        <div style={{ marginTop: '8px' }}>
          <strong>{t('jobManualRecoverTitle')}</strong>
          <pre class="code-pre">{manualCmd}</pre>
        </div>
      </div>}

      {activeJob.ErrorMessage && <div>
        <h3>{t('jobError')}</h3>
        <pre class="log-pre">{activeJob.ErrorMessage}</pre>
      </div>}

      {activeJob.TailLogs && <div>
        <h3>{t('jobLogs')}</h3>
        <pre class="log-pre">{activeJob.TailLogs}</pre>
      </div>}
    </section>}

    <section class="card stack-sm" aria-label={t('jobHistoryTitle')}>
      <h2>{t('jobHistoryTitle')}</h2>
      {!jobs.length ? <p class="muted">{t('noJobs')}</p> : <div class="table-wrap">
        <table class="tbl">
          <thead>
            <tr>
              <th>{t('jobDirection')}</th>
              <th>{t('jobUnits')}</th>
              <th>{t('address')}</th>
              <th>{t('status')}</th>
              <th>{t('jobStep')}</th>
              <th>{t('jobTime')}</th>
            </tr>
          </thead>
          <tbody>
            {jobs.map(job => {
              const st = stateBadge(job.State);
              const selected = activeJob?.ID === job.ID;
              return <tr
                key={job.ID}
                onClick={() => onSelectJob(job)}
                style={{ cursor: 'pointer', background: selected ? 'var(--wash)' : undefined }}
              >
                <td>{job.Direction === 'restore' ? t('jobDirectionRestore') : t('jobDirectionSwitch')}</td>
                <td class="mono">{job.SourceUnit} → {job.TargetUnit}</td>
                <td class="mono">{job.ListenHost}:{job.ListenPort}</td>
                <td><span class={`badge ${st.cls}`}>{st.text}</span></td>
                <td>{formatStep(job.Step)}</td>
                <td class="muted">{formatTime(job.UpdatedAt || job.CreatedAt)}</td>
              </tr>;
            })}
          </tbody>
        </table>
      </div>}
    </section>
  </div>;
}

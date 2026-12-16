import { useState } from 'preact/hooks';
import type { ConfirmRequest, FieldCheck, Proposal } from '../../api/types';
import { t } from '../../i18n';

interface Props {
  proposal: Proposal;
  unitName: string;
  busy: boolean;
  onConfirm: (req: ConfirmRequest) => void;
  onCancel: () => void;
}

function ChecksTable({ rows }: { rows: FieldCheck[] }) {
  return <div class="table-wrap">
    <table class="tbl">
      <thead>
        <tr>
          <th>{t('checkFlag')}</th>
          <th>{t('checkExpected')}</th>
          <th>{t('checkActual')}</th>
          <th>{t('checkSource')}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((item, idx) => <tr key={`${item.Flag}-${idx}`}>
          <td class="mono">{item.Flag}</td>
          <td class="mono">{item.Expected || t('none')}</td>
          <td class="mono">{item.Actual || t('none')}</td>
          <td>{item.Source || t('none')}</td>
        </tr>)}
      </tbody>
    </table>
  </div>;
}

export function ProposalPanel({ proposal, unitName, busy, onConfirm, onCancel }: Props) {
  const [confirmDiffs, setConfirmDiffs] = useState(false);
  const [timeoutInput, setTimeoutInput] = useState('');

  const preview = proposal.Preview;
  const cfg = preview.Config;
  const blockers = preview.Blockers ?? [];
  const externalChecks = preview.ExternalFieldChecks ?? [];
  const modelDiffs = preview.ModelArgDiffs ?? [];
  const ignored = preview.IgnoredDirectives ?? [];
  const libPaths = preview.LibPaths ?? [];
  const env = cfg.Env ?? [];
  const args = cfg.Args ?? [];
  const companions = cfg.CompanionPaths ?? [];

  const hasBlockers = blockers.length > 0;
  const hasDiffs = modelDiffs.length > 0;
  const isEquivalent = !hasBlockers && !hasDiffs && preview.Equivalent !== false;
  const canSubmit = !busy && !hasBlockers && (!hasDiffs || confirmDiffs);

  function submit() {
    if (!canSubmit) return;
    const req: ConfirmRequest = { proposal_id: proposal.proposal_id };
    if (hasDiffs) req.confirm_diffs = true;
    const parsed = Number.parseInt(timeoutInput.trim(), 10);
    if (Number.isFinite(parsed) && parsed > 0) req.health_timeout_sec = parsed;
    onConfirm(req);
  }

  return <section class="card stack panel-enter" aria-label={t('proposalTitle')}>
    <div class="section-head">
      <div class="row">
        <h2>{t('proposalTitle')}</h2>
        <span class="muted mono">{t('proposalUnit', { unit: unitName })}</span>
        {isEquivalent && <span class="badge good">{t('equivalentBadge')}</span>}
        {!hasBlockers && hasDiffs && <span class="badge warning">{t('hasDiffsBadge')}</span>}
        {hasBlockers && <span class="badge critical">{t('hasBlockersBadge')}</span>}
      </div>
      <button type="button" class="btn sm" onClick={onCancel} disabled={busy}>{t('cancelPreview')}</button>
    </div>

    {hasBlockers && <div class="banner critical" role="alert">
      <strong>{t('blockersTitle')}</strong>
      <ul>{blockers.map((b, i) => <li key={i}>{b}</li>)}</ul>
    </div>}

    <div>
      <h3>{t('restoredSummary')}</h3>
      <dl class="kv-grid">
        <div class="kv-item"><dt>{t('instanceName')}</dt><dd class="mono">{cfg.Name}</dd></div>
        <div class="kv-item"><dt>{t('address')}</dt><dd class="mono">{cfg.ListenHost}:{cfg.ListenPort}</dd></div>
        <div class="kv-item"><dt>{t('modelPath')}</dt><dd class="mono">{cfg.ModelPath}</dd></div>
        <div class="kv-item"><dt>{t('companionPaths')}</dt><dd class="mono">{companions.length ? companions.join(', ') : t('none')}</dd></div>
        <div class="kv-item"><dt>{t('keyFilePath')}</dt><dd class="mono">{cfg.APIKeyFile || t('none')}</dd></div>
        <div class="kv-item"><dt>{t('binaryPath')}</dt><dd class="mono">{preview.BinaryPath}</dd></div>
        <div class="kv-item"><dt>{t('libPaths')}</dt><dd class="mono">{libPaths.length ? libPaths.join(', ') : t('none')}</dd></div>
        <div class="kv-item"><dt>{t('workingDir')}</dt><dd class="mono">{cfg.WorkingDir || t('none')}</dd></div>
        <div class="kv-item"><dt>{t('autostart')}</dt><dd>{cfg.Autostart ? t('enabled') : t('disabled')}</dd></div>
        <div class="kv-item">
          <dt>{t('restartPolicy')}</dt>
          <dd>{t('restartPolicySummary', {
            restartSec: cfg.RestartPolicy.RestartSec,
            burst: cfg.RestartPolicy.StartLimitBurst,
            interval: cfg.RestartPolicy.StartLimitIntervalSec,
            stopSec: cfg.RestartPolicy.TimeoutStopSec,
            healthSec: cfg.RestartPolicy.HealthTimeoutSec,
            umask: cfg.RestartPolicy.UMask || '-',
          })}</dd>
        </div>
        <div class="kv-item">
          <dt>{t('envVars')}</dt>
          <dd class="mono">{env.length ? env.map(pair => `${pair.Key}=${pair.Value}`).join('; ') : t('none')}</dd>
        </div>
        <div class="kv-item">
          <dt>{t('restoredArgs')}</dt>
          <dd class="mono">
            {args.length
              ? args.map(a => (a.values?.length ? `${a.flag} ${a.values.join(' ')}` : (a.value ? `${a.flag} ${a.value}` : a.flag))).join(' ')
              : t('none')}
          </dd>
        </div>
      </dl>
    </div>

    {(externalChecks.length > 0 || modelDiffs.length > 0) && (
      <div class={externalChecks.length > 0 && modelDiffs.length > 0 ? 'grid c2' : 'stack-sm'}>
        {externalChecks.length > 0 && <div class="stack-sm">
          <h3>{t('externalFieldChecks')}</h3>
          <ChecksTable rows={externalChecks} />
        </div>}
        {modelDiffs.length > 0 && <div class="stack-sm">
          <h3>{t('modelArgDiffs')}</h3>
          <ChecksTable rows={modelDiffs} />
        </div>}
      </div>
    )}

    {ignored.length > 0 && <div class="banner warning">
      <strong>{t('ignoredDirectives')}</strong>
      <ul>{ignored.map((item, idx) => <li key={idx} class="mono">{item}</li>)}</ul>
    </div>}

    <div class="stack-sm">
      {!hasBlockers && hasDiffs && <label class="checkbox-row">
        <input
          type="checkbox"
          checked={confirmDiffs}
          onChange={e => setConfirmDiffs(e.currentTarget.checked)}
          disabled={busy}
        />
        <span>{t('confirmDiffsLabel')}</span>
      </label>}

      <div class="row">
        <div class="field" style={{ maxWidth: '240px' }}>
          <label for="takeover-health-timeout">{t('healthTimeoutLabel')}</label>
          <input
            id="takeover-health-timeout"
            class="input"
            type="number"
            min="1"
            value={timeoutInput}
            placeholder={String(cfg.RestartPolicy.HealthTimeoutSec || 180)}
            onInput={e => setTimeoutInput(e.currentTarget.value)}
            disabled={busy}
          />
        </div>
        <div class="spacer" />
        <button type="button" class="btn primary" disabled={!canSubmit} onClick={submit}>
          {busy ? t('switching') : t('confirmSwitch')}
        </button>
      </div>
    </div>
  </section>;
}

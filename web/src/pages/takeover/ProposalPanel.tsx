import { useEffect, useState } from 'preact/hooks';
import type { ConfirmRequest, Proposal } from '../../api/types';
import { Fold } from '../../components/Disclosure';
import { Icon } from '../../components/Icon';
import { t } from '../../i18n';

interface Props {
  proposal: Proposal;
  busy: boolean;
  onConfirm: (req: ConfirmRequest) => void;
  onRenew: () => void;
}

/** 接管方案：先说调用方要不要改，再列不会带过去的和对不上的，原样保留的收成一行。 */
export function ProposalPanel({ proposal, busy, onConfirm, onRenew }: Props) {
  const [confirmDiffs, setConfirmDiffs] = useState(false);
  const [timeoutInput, setTimeoutInput] = useState('');
  const [open, setOpen] = useState(false);
  const [expired, setExpired] = useState(() => proposal.ExpiresAt <= Date.now());
  useEffect(() => {
    const left = proposal.ExpiresAt - Date.now();
    setExpired(left <= 0);
    if (left <= 0 || left > 2 ** 31 - 1) return;
    const timer = window.setTimeout(() => setExpired(true), left);
    return () => window.clearTimeout(timer);
  }, [proposal.ExpiresAt]);

  const preview = proposal.Preview, cfg = preview.Config, policy = cfg.RestartPolicy;
  const blockers = preview.Blockers ?? [], diffs = preview.ModelArgDiffs ?? [], ignored = preview.IgnoredDirectives ?? [];
  // 地址、端口、密钥文件这些对外的约定，只要有一项对不上，调用方就可能要跟着改。
  const moved = (preview.ExternalFieldChecks ?? []).filter(item => item.Expected !== item.Actual);
  const hasBlockers = blockers.length > 0, hasDiffs = diffs.length > 0;
  const canSubmit = !busy && !expired && !hasBlockers && (!hasDiffs || confirmDiffs);
  const kept: [string, string | undefined][] = [
    [t('address'), `${cfg.ListenHost}:${cfg.ListenPort}`], [t('keyFilePath'), cfg.APIKeyFile], [t('modelWeights'), cfg.ModelPath],
    [t('companionPaths'), cfg.CompanionPaths?.join('\n')], [t('binaryPath'), preview.BinaryPath], [t('libPaths'), preview.LibPaths?.join('\n')],
    [t('workingDir'), cfg.WorkingDir], [t('autostart'), t(cfg.Autostart ? 'enabled' : 'disabled')],
    [t('restartPolicy'), t('restartPolicySummary', { restartSec: policy.RestartSec, burst: policy.StartLimitBurst, interval: policy.StartLimitIntervalSec,
      stopSec: policy.TimeoutStopSec, healthSec: policy.HealthTimeoutSec, umask: policy.UMask || '-' })],
    [t('envVars'), cfg.Env?.map(pair => `${pair.Key}=${pair.Value}`).join('\n')],
    [t('restoredArgs'), cfg.Args?.map(a => [a.flag, ...(a.values?.length ? a.values : a.value ? [a.value] : [])].join(' ')).join('\n')],
  ];
  const shown = kept.filter(([, value]) => value);

  function submit() {
    if (!canSubmit) return;
    const req: ConfirmRequest = { proposal_id: proposal.proposal_id };
    if (hasDiffs) req.confirm_diffs = true;
    const parsed = Number.parseInt(timeoutInput.trim(), 10);
    if (Number.isFinite(parsed) && parsed > 0) req.health_timeout_sec = parsed;
    onConfirm(req);
  }
  return <section class="proposal-box" aria-label={t('proposalTitle')}>
    {hasBlockers ? <div class="banner bad" role="alert"><div class="banner-title">{t('blockersTitle')}</div>
      <ul>{blockers.map((item, i) => <li key={i}>{item}</li>)}</ul></div>
      : moved.length === 0 && <div class="plan-line good-fg"><Icon name="check" size={16} /><strong>{t('planCallersKeep')}</strong></div>}
    {moved.map((item, i) => <div key={`moved-${i}`} class="plan-line warn-fg"><Icon name="alert" size={16} /><span>{t('planMoved')}
      <code class="mono">{item.Flag}</code> {item.Expected || t('none')} → {item.Actual || t('none')}</span></div>)}
    {ignored.map((item, i) => <div key={`ignored-${i}`} class="plan-line warn-fg"><Icon name="alert" size={16} /><span><code class="mono">{item}</code> {t('planIgnored')}</span></div>)}
    {hasDiffs && <div class="diff-list" role="group" aria-label={t('modelArgDiffs')}>{diffs.map((item, i) => <div key={i} class="diff-row">
      <code class="mono">{item.Flag}</code><span>{t('checkActual')} <b class="mono">{item.Actual || t('none')}</b></span>
      <span>{t('checkExpected')} <b class="mono">{item.Expected || t('none')}</b></span>{item.Source && <span class="soft">{item.Source}</span>}</div>)}</div>}
    <div class="fold-list"><Fold id="plan-kept" title={t('planKept', { count: shown.length })} summary={t('planKeptSummary')} open={open} onToggle={setOpen}>
      <dl class="plain-kv fold-body">{shown.map(([label, value]) => <div key={label}><dt>{label}</dt><dd class="mono pre">{value}</dd></div>)}</dl></Fold></div>
    {hasDiffs && !hasBlockers && <label class="check-row"><input type="checkbox" checked={confirmDiffs} disabled={busy} onChange={e => setConfirmDiffs(e.currentTarget.checked)} />{t('confirmDiffsLabel')}</label>}
    <div class="plan-foot">
      <label class="plan-time" for="takeover-health-timeout">{t('planTimeoutBefore')}
        <input id="takeover-health-timeout" class="input mono" type="number" min="1" value={timeoutInput} disabled={busy} aria-label={t('healthTimeoutLabel')}
          placeholder={String(policy.HealthTimeoutSec || 180)} onInput={e => setTimeoutInput(e.currentTarget.value)} />{t('planTimeoutAfter')}</label>
      <span class={expired ? 'warn-fg' : 'soft num'}>{expired ? t('planExpired') : t('planValidUntil', { time: new Date(proposal.ExpiresAt).toLocaleTimeString('zh-CN', { hour12: false }) })}</span>
      {expired ? <button type="button" class="btn" data-verb="refresh" disabled={busy} onClick={onRenew}>{t('planRenew')}</button>
        : <button type="button" class="btn primary" disabled={!canSubmit} onClick={submit}>{t(busy ? 'switching' : 'confirmSwitch')}</button>}
    </div>
    <p class="field-hint">{t('planHint')}</p>
  </section>;
}

import type { ComponentChildren } from 'preact';
import type { EvictionSuggestion, OOMDiagnosis, OOMKind, RuntimeStatus, SuggestedParamDiff } from '../../api/types';
import { Icon } from '../../components/Icon';
import { t, type MessageKey } from '../../i18n';
import { formatBytes } from './frameworkMeta';

/** 停掉哪些生产实例能腾出多少。只给链接，不替人停。新标签页打开，正在填的内容不会丢。 */
export function EvictionNote({ eviction, unmanagedBytes = 0 }: { eviction?: EvictionSuggestion | null; unmanagedBytes?: number }) {
  if (!eviction && unmanagedBytes <= 0) return null;
  return <div class="stack-xs evict" role="group" aria-label={t('recEvictionTitle')}>
    {unmanagedBytes > 0 && <span class="warn-fg">{t('recUnmanagedVramWarn', { size: formatBytes(unmanagedBytes) })}</span>}
    {eviction && <>
      {eviction.instances.map(item => <span key={item.instance_id}>{t('evictOne', {
        name: item.name,
        size: [item.reclaim_vram_bytes > 0 && `${formatBytes(item.reclaim_vram_bytes)} ${t('vram')}`, item.reclaim_ram_bytes > 0 && `${formatBytes(item.reclaim_ram_bytes)} ${t('memory')}`].filter(Boolean).join('、') || formatBytes(0),
      })} <a class="accent-link" href={`/instances/${encodeURIComponent(item.instance_id)}`} target="_blank" rel="noopener" aria-label={t('evictOpen', { name: item.name })}>{t('evictOpenShort')}<Icon name="ext" size={12} /></a></span>)}
      <strong class={eviction.can_fit_after ? 'good-fg' : 'bad-fg'}>{t(eviction.can_fit_after ? 'recEvictionCanFit' : 'recEvictionStillShort')}</strong></>}
  </div>;
}

const KINDS: Record<Exclude<OOMKind, 'none'>, MessageKey> = { vram_oom: 'oomKindVram', ram_oom: 'oomKindRam', mlock_failed: 'oomKindMlock' };

interface Props {
  status: RuntimeStatus;
  diagnosis: OOMDiagnosis | null;
  /** 建议参数已经填进表单，还没保存。 */
  applied: boolean;
  disabled: boolean;
  onApply: (changes: SuggestedParamDiff[]) => void;
  /** 其他一起出现的问题，跟在主要原因后面。 */
  also?: string[];
  children?: ComponentChildren;
}

/** 启动失败时放在最上面：原因、能照着改的参数、日志。 */
export function FailurePanel({ status, diagnosis, applied, disabled, onApply, also = [], children }: Props) {
  const found = diagnosis && diagnosis.kind !== 'none' ? diagnosis : null, changes = found?.suggested_changes ?? [];
  const kind = found ? KINDS[found.kind as Exclude<OOMKind, 'none'>] : null;
  const title = [t(status.State === 'failed' ? 'launchFailedTitle' : 'lastFailureTitle'), kind && t(kind)].filter(Boolean).join('，');
  const notes = [status.CrashLoop && t('crashLoopDesc', { count: status.NRestarts }), found && found.oom_kill_delta > 0 && t('oomKillDeltaBadge', { count: found.oom_kill_delta }), ...also].filter((note): note is string => Boolean(note));
  const evidence = found?.evidence && !status.TailLogs.includes(found.evidence) ? found.evidence : '';
  const logs = [evidence, status.TailLogs].filter(Boolean).join('\n');
  return <section class="stack-sm" aria-label={t('failureLogsTitle')}>
    <div class="banner bad" role="alert">
      <div class="banner-title">{title}</div>
      {found?.summary && <div class="banner-body">{found.summary}</div>}
      {status.Reason && status.Reason !== found?.summary && <div class="banner-body">{status.Reason}</div>}
      {changes.length > 0 && <ul class="fix-list" aria-label={t('oomSuggestedChangesTitle')}>{changes.map((change, i) => <li key={`${change.flag}-${i}`}>
        <code class="mono">{change.flag}</code><span class="mono">{change.action === 'remove' ? t('oomActionRemove') : [change.old_value, change.new_value ?? t('enabled')].filter(Boolean).join(' → ')}</span>
        {change.reason && <span class="soft">{change.reason}</span>}</li>)}</ul>}
      {notes.length > 0 && <ul class="banner-sublist">{notes.map(note => <li key={note}>{note}</li>)}</ul>}
      {applied && <div class="banner-body" role="status">{t('oomAppliedNote')}</div>}
      {(children || changes.length > 0 && !applied) && <div class="row">{children}
        {changes.length > 0 && !applied && <button type="button" class="btn" disabled={disabled} onClick={() => onApply(changes)}>{t('oomApplyButton')}</button>}</div>}
    </div>
    {logs && <pre class="well err">{logs}</pre>}
    <EvictionNote eviction={found?.eviction} />
  </section>;
}

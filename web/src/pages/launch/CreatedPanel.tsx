import type { ComponentChildren } from 'preact';
import { labelOf } from '../../api/label';
import type { InstanceInfo, OOMDiagnosis, SuggestedParamDiff } from '../../api/types';
import { t } from '../../i18n';
import { FailurePanel } from '../instances/FailurePanel';

interface Props {
  created: InstanceInfo;
  diagnosis: OOMDiagnosis | null;
  applied: boolean;
  busy: boolean;
  /** 配置在别处改过，要先载入最新的。 */
  conflict: boolean;
  reloading: boolean;
  error: string;
  onStop: () => void;
  onRestart: () => void;
  onReload: () => void;
  onApply: (changes: SuggestedParamDiff[]) => void;
  /** 直连端口被占时换一个空闲的再启动。 */
  onChangePort: () => void;
  /** 先前被占的标识，跑起来以后可以换过来。 */
  take?: { id: string; run: () => void };
  onNavigate: (path: string) => void;
}

/** 刚提交的生产实例走到哪一步了。放在最上面，第一眼能看到。 */
export function CreatedPanel({ created, diagnosis, applied, busy, conflict, reloading, error, onStop, onRestart, onReload, onApply, onChangePort, take, onNavigate }: Props) {
  const { instance, status } = created, name = labelOf(instance), path = `/instances/${encodeURIComponent(instance.ID)}`;
  const detail = (label: string, cls = 'accent-link') => <a class={cls} href={path} onClick={e => { e.preventDefault(); onNavigate(path); }}>{label}</a>;
  const banner = (tone: string, title: string, body: ComponentChildren, actions: ComponentChildren) => <div class={`banner ${tone}`} role="status">
    <div class="banner-title">{title}</div>{body && <div class="banner-body">{body}</div>}<div class="row">{actions}</div></div>;
  const systemd = [status.ActiveState, status.SubState].filter(Boolean).join(' / ');
  return <section class="stack-sm" aria-label={t('createdLabel', { name })}>
    {status.State === 'starting' && banner('accent', t('launchStateLoading', { name }), <>{t('launchStartingHint')}{systemd && <> <span class="mono soft">{systemd}</span></>}</>, <>
      <button type="button" class="btn" data-verb="danger" disabled={busy} onClick={onStop}>{t(busy ? 'launchStopping' : 'launchStopLoading')}</button>{detail(t('launchGoToDetail'))}</>)}
    {status.State === 'running' && banner('good', t('launchRunningTitle', { name }), <span class="mono">{instance.Config.ListenHost}:{instance.Config.ListenPort}</span>, <>
      {detail(t('launchGoToDetail'), 'btn primary')}{take && <button type="button" class="btn" data-verb="commit" disabled={busy} onClick={take.run}>{t('launchModelTake', { id: take.id })}</button>}<a class="btn" href="/" onClick={e => { e.preventDefault(); onNavigate('/'); }}>{t('launchViewDashboard')}</a></>)}
    {status.State === 'stopped' && banner('', t('launchStoppedTitle', { name }), '', <>
      <button type="button" class="btn" disabled={busy} onClick={onRestart}>{t('launchRestartBtn')}</button>{detail(t('launchGoToDetail'))}</>)}
    {(status.State === 'disconnected' || status.State === 'unavailable') && banner('warn', t(status.State === 'disconnected' ? 'launchDisconnectedTitle' : 'launchUnavailableTitle'),
      <>{status.Reason && <>{status.Reason}<br /></>}{t('launchReconnectPollHint')}</>, detail(t('launchGoToDetail')))}
    {status.State === 'failed' && status.port_in_use ? banner('bad', t('portTakenTitle'), t('portTakenBody', { port: instance.Config.ListenPort }), <>
      <button type="button" class="btn" data-verb="commit" disabled={busy} onClick={onChangePort}>{t('portChange')}</button>{detail(t('launchGoToDetail'))}</>)
      : status.State === 'failed' && <FailurePanel status={status} diagnosis={diagnosis} applied={applied} disabled={busy} onApply={onApply} also={[t('launchKept', { name })]}>{detail(t('launchGoToDetail'))}</FailurePanel>}
    {conflict && <div class="banner bad" role="alert"><div class="banner-title">{t('revisionConflictTitle')}</div><div class="banner-body">{t('launchRevisionConflictError')}</div>
      <div class="row"><button type="button" class="btn" data-verb="refresh" disabled={busy} onClick={onReload}>{t(reloading ? 'launchReloadingLatestConfig' : 'loadLatestConfig')}</button></div></div>}
    {error && <div class="banner bad" role="alert"><div class="banner-body">{error}</div></div>}
  </section>;
}

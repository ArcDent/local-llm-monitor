import { useSignal } from '@preact/signals';
import type { ComponentChildren, JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { api, ApiError } from '../../api/client';
import type { RemoteConfig, RemoteStatus, Scope } from '../../api/types';
import { session } from '../../auth/session';
import { CopyCmd } from '../../components/CopyCmd';
import { HelpTip } from '../../components/HelpTip';
import { ModalFrame } from '../../components/ModalFrame';
import type { Notice } from '../../components/Notice';
import { SaveBar } from '../../components/SaveBar';
import { t, type MessageKey } from '../../i18n';

const STATUS: Record<string, [MessageKey, string]> = {
  listening: ['remoteStatusListening', 'good'],
  waiting_for_address: ['remoteStatusWaiting', 'warn'],
  error: ['remoteStatusError', 'bad'],
};
const reasonOf = (err: unknown) => err instanceof ApiError ? err.message : t('requestFailed');

function normalizeHosts(hosts: string[]): string[] {
  return [...new Set(hosts.map(host => host.trim().toLowerCase()).filter(Boolean))].sort();
}

interface Draft { enabled: boolean; listen: string; hosts: string; cert: string; key: string }
const EMPTY: Draft = { enabled: false, listen: '', hosts: '', cert: '', key: '' };
const draftOf = (config: RemoteConfig): Draft => ({
  enabled: config.enabled, listen: config.listen, hosts: (config.allowed_hosts ?? []).join('\n'), cert: config.tls_cert, key: config.tls_key,
});
function bodyOf(draft: Draft): RemoteConfig {
  const hosts = normalizeHosts(draft.hosts.split(/[\n,]+/));
  return { enabled: draft.enabled, listen: draft.listen.trim(), allowed_hosts: hosts.length ? hosts : null, tls_cert: draft.cert.trim(), tls_key: draft.key.trim() };
}

function Field({ id, label, hint, children }: { id: string; label: string; hint?: string; children: ComponentChildren }) {
  return <div class="field"><label for={id}>{label}</label>{children}{hint && <span class="field-hint">{hint}</span>}</div>;
}

export function RemoteSection({ notice, onDirty, onNavigate }: { notice: Notice; onDirty: (dirty: boolean) => void; onNavigate?: (path: string) => void }) {
  const [remote, setRemote] = useState<RemoteStatus | null>(null);
  const [draft, setDraft] = useState(EMPTY);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useSignal<RemoteConfig | null>(null);
  const reset = useSignal<Scope | null>(null);
  const [resetBusy, setResetBusy] = useState(false);
  const [resetError, setResetError] = useState('');
  const isRemote = (session.value?.scope ?? 'remote') === 'remote';

  function accept(status: RemoteStatus) {
    setRemote(status);
    setDraft(draftOf(status.config));
  }
  async function load() {
    setLoadError('');
    try {
      accept(await api.remote());
    } catch (err) {
      setLoadError(reasonOf(err));
    }
  }
  useEffect(() => { void load(); }, []);

  const body = bodyOf(draft), saved = remote?.config;
  const changes: MessageKey[] = !saved ? [] : [
    ...(saved.enabled !== body.enabled ? ['remoteFieldEnabled' as const] : []),
    ...(saved.listen !== body.listen ? ['remoteListenLabel' as const] : []),
    ...(normalizeHosts(saved.allowed_hosts ?? []).join() !== (body.allowed_hosts ?? []).join() ? ['remoteFieldHosts' as const] : []),
    ...(saved.tls_cert !== body.tls_cert ? ['remoteTlsCertLabel' as const] : []),
    ...(saved.tls_key !== body.tls_key ? ['remoteTlsKeyLabel' as const] : []),
  ];
  const changed = changes.length > 0;
  useEffect(() => { onDirty(changed); }, [changed]);

  function submit(e: Event) {
    e.preventDefault();
    if (!changed || busy || pending.value || reset.value) return;
    setError('');
    if (isRemote) pending.value = body;
    else void save(body);
  }
  async function save(next: RemoteConfig) {
    setBusy(true);
    try {
      accept(await api.setRemote(next));
      notice.show(t('remoteSaved'));
    } catch (err) {
      setError(isRemote && err instanceof ApiError && err.code === 'network_error' ? t('remoteDisconnected') : reasonOf(err));
    } finally {
      pending.value = null;
      setBusy(false);
    }
  }
  async function confirmReset() {
    const target = reset.value;
    if (!target || resetBusy) return;
    setResetBusy(true);
    setResetError('');
    try {
      await api.resetToken(target);
      notice.show(t(target === 'local' ? 'tokenResetLocalSuccess' : 'tokenResetRemoteSuccess'));
    } catch (err) {
      setResetError(reasonOf(err));
    } finally {
      reset.value = null;
      setResetBusy(false);
    }
  }

  const text = (key: 'listen' | 'cert' | 'key', id: string, props: JSX.InputHTMLAttributes<HTMLInputElement> = {}) => <input id={id} class="input mono" type="text"
    value={draft[key]} disabled={!remote || busy} {...props} onInput={e => setDraft({ ...draft, [key]: e.currentTarget.value })} />;
  const [status, tone] = STATUS[remote?.status ?? ''] ?? ['remoteStatusDisabled', 'off'];
  const tokenRow = (target: Scope, name: MessageKey, effect: MessageKey, label: MessageKey) => <div class="line-item"><div class="line-row">
    <div class="line-main"><span class="line-name">{t(name)}</span><div class="line-sub">{t(effect)}</div></div>
    <button type="button" class="btn danger" aria-label={t(label)} disabled={resetBusy || Boolean(pending.value)}
      onClick={() => { if (!pending.value && !reset.value) reset.value = target; }}>{t('tokenReset')}</button></div></div>;

  return <>
    <form onSubmit={submit} aria-label={t('settingsRemote')}>
      <div class="pick-head"><div class="row"><h2>{t('settingsRemote')}</h2>
        {remote && <span class="status-mark"><i class={`status-dot ${tone}`} />{t(status)}</span>}</div>
        <HelpTip label={t('remoteHelpLabel')}><div class="stack-sm">
          <span>{t('remoteHelpIntro')}</span>
          <CopyCmd command="local-llm-monitor remote enable --listen <IP:端口>" />
          <CopyCmd label={t('loginHelpOpen')} command="local-llm-monitor open" />
        </div></HelpTip></div>
      {loadError && <div class="banner bad block-gap" role="alert"><div class="banner-head"><div class="banner-body">{loadError}</div>
        <button type="button" class="btn" data-verb="refresh" onClick={() => void load()}>{t('retry')}</button></div></div>}
      <label class="check-row block-gap"><input type="checkbox" checked={draft.enabled} disabled={!remote || busy}
        onChange={e => setDraft({ ...draft, enabled: e.currentTarget.checked })} />{t('remoteEnableLabel')}</label>
      <div class="field-grid">
        <Field id="remote-listen" label={t('remoteListenLabel')} hint={t('remoteListenHint')}>{text('listen', 'remote-listen', { placeholder: t('remoteListenPlaceholder') })}</Field>
        <Field id="remote-allowed-hosts" label={t('remoteAllowedHostsLabel')}><textarea id="remote-allowed-hosts" class="textarea" value={draft.hosts}
          placeholder={t('remoteAllowedHostsPlaceholder')} disabled={!remote || busy} onInput={e => setDraft({ ...draft, hosts: e.currentTarget.value })} /></Field>
        <Field id="remote-tls-cert" label={t('remoteTlsCertLabel')} hint={t('remoteTlsCertHint')}>{text('cert', 'remote-tls-cert')}</Field>
        <Field id="remote-tls-key" label={t('remoteTlsKeyLabel')} hint={t('remoteTlsKeyHint')}>{text('key', 'remote-tls-key')}</Field>
      </div>
      {error && <div class="banner bad model-warn" role="alert"><div class="banner-body">{error}</div></div>}
      <SaveBar label={t('remoteSaveBar')} items={changed ? [changes.map(key => t(key)).join('、')] : []}>
        <button type="button" class="btn ghost" data-verb="cancel" disabled={busy} onClick={() => { setError(''); if (saved) setDraft(draftOf(saved)); }}>{t('discard')}</button>
        <button type="submit" class="btn primary" disabled={busy || Boolean(reset.value)}>{t(busy ? 'saving' : 'remoteApply')}</button>
      </SaveBar>
    </form>
    <section id="sec-tokens" class="list-group" aria-label={t('tokenResetTitle')}>
      <div class="pick-head"><h2>{t('tokenResetTitle')}</h2></div>
      {resetError && <div class="banner bad block-gap" role="alert"><div class="banner-body">{resetError}</div></div>}
      <div class="line-list">
        {tokenRow('local', 'tokenLocal', 'tokenLocalEffect', 'resetLocalToken')}
        {tokenRow('remote', 'tokenRemote', 'tokenRemoteEffect', 'resetRemoteToken')}
      </div>
      <p class="field-hint api-elsewhere">{t('apiElsewhere')}<a class="accent-link" href="/settings#api" onClick={e => { if (onNavigate) { e.preventDefault(); onNavigate('/settings#api'); } }}>{t('settingsApi')}</a>{t('apiElsewhereEnd')}</p>
    </section>

    <ModalFrame open={Boolean(pending.value)} label={t('remoteConfirmTitle')}>
      {pending.value && <>
        <h2>{t('remoteConfirmTitle')}</h2>
        <p class="pre">{t('remoteConfirmBody')}</p>
        <code class="mono">{pending.value.enabled ? pending.value.listen : t('remoteDisable')}</code>
        <div class="modal-actions">
          <button type="button" class="btn" disabled={busy} onClick={() => { pending.value = null; }}>{t('cancel')}</button>
          <button type="button" class="btn danger-solid" disabled={busy} onClick={() => { if (pending.value && !busy) void save(pending.value); }}>{t('remoteApply')}</button>
        </div>
      </>}
    </ModalFrame>
    <ModalFrame open={Boolean(reset.value)} label={t(reset.value === 'local' ? 'confirmResetLocalTitle' : 'confirmResetRemoteTitle')}>
      {reset.value && <>
        <h2>{t(reset.value === 'local' ? 'confirmResetLocalTitle' : 'confirmResetRemoteTitle')}</h2>
        <p class="pre">{t(reset.value === 'local' ? 'confirmResetLocalBody' : 'confirmResetRemoteBody')}</p>
        <div class="modal-actions">
          <button type="button" class="btn" onClick={() => { reset.value = null; }} disabled={resetBusy}>{t('cancel')}</button>
          <button type="button" class="btn danger-solid" onClick={() => void confirmReset()} disabled={resetBusy}>{t('tokenResetConfirm')}</button>
        </div>
      </>}
    </ModalFrame>
  </>;
}

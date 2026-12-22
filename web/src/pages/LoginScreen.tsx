import { useRef, useState } from 'preact/hooks';
import { api, ApiError } from '../api/client';
import { CopyCmd } from '../components/CopyCmd';
import { Disclosure, RevealButton } from '../components/Disclosure';
import { BrandMark, Icon } from '../components/Icon';
import { ThemeButton } from '../components/Topbar';
import { t } from '../i18n';
import { useSmoothHeight } from '../motion/hooks';

export function LoginScreen() {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [help, setHelp] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useSmoothHeight(form, Boolean(error));

  async function submit(e: Event) {
    e.preventDefault();
    const trimmed = token.trim();
    if (!trimmed) {
      setError(t('loginRequired'));
      input.current?.focus();
      return;
    }
    setBusy(true);
    try {
      await api.login(trimmed);
      setToken('');
      setError('');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('loginFailed'));
      setHelp(true);
    } finally {
      setBusy(false);
    }
  }

  return <main id="llm-monitor-root" class="login-shell">
    <div class="login-top-tools"><ThemeButton /></div>
    <div class="login-box">
      <div class="stack-xs">
        <div class="row"><BrandMark /><strong class="login-brand">local-llm-monitor</strong></div>
        <h1 class="sr">{t('loginTitle')}</h1>
        <p class="page-sub">{t('loginHint')}</p>
      </div>
      <form ref={form} class="login-surface" onSubmit={e => void submit(e)}>
        <div class="field">
          <label for="login-token"><Icon name="lock" size={14} />{t('tokenInputLabel')}</label>
          <input ref={input} id="login-token" class="input mono" type="password" autoComplete="off" value={token}
            placeholder={t('tokenInputPlaceholder')} disabled={busy} onInput={e => setToken(e.currentTarget.value)} />
        </div>
        {error && <div class="banner bad" role="alert"><div class="banner-body">{error}</div></div>}
        <button type="submit" class="btn primary lg" disabled={busy}>{t('loginButton')}</button>
      </form>
      <div>
        <RevealButton open={help} onToggle={setHelp} id="login-help">{t('loginHelp')}</RevealButton>
        <Disclosure open={help} id="login-help"><div class="stack-sm login-help">
          <span class="field-hint">{t('loginHelpHint')}</span>
          <CopyCmd label={t('loginHelpOpen')} command="local-llm-monitor open" />
          <CopyCmd label={t('loginHelpResetLocal')} command="local-llm-monitor local reset-token" />
          <CopyCmd label={t('loginHelpResetRemote')} command="local-llm-monitor remote reset-token" />
        </div></Disclosure>
      </div>
    </div>
  </main>;
}

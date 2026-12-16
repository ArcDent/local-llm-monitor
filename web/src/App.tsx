import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { api, ApiError } from './api/client';
import type { SessionInfo } from './api/types';
import { session, sessionReady } from './auth/session';
import { HoverSurface, useHoverPopover } from './components/HoverSurface';
import { viewTransition } from './components/motion';
import { useSlidingGlider } from './components/useSlidingGlider';
import { t, type MessageKey } from './i18n';
import { DashboardPage } from './pages/dashboard/DashboardPage';
import { FrameworksPage } from './pages/frameworks/FrameworksPage';
import { InstanceDetailPage } from './pages/instances/InstanceDetailPage';
import { SettingsPage } from './pages/settings/SettingsPage';
import { TakeoverPage } from './pages/takeover/TakeoverPage';
import { setTheme, theme, type Theme } from './styles/theme';
import './styles/motion.css';
import './App.css';

const themes: Theme[] = ['auto', 'light', 'dark'];
const navItems: { path: string; label: MessageKey }[] = [
  { path: '/', label: 'navDashboard' },
  { path: '/takeover', label: 'navTakeover' },
  { path: '/frameworks', label: 'navFrameworks' },
  { path: '/settings', label: 'navSettings' },
];

let settled = false;
void sessionReady.finally(() => {
  settled = true;
});

function matchInstanceId(pathname: string): string | null {
  const match = /^\/instances\/([^/]+)$/.exec(pathname);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function navIndex(path: string) {
  return matchInstanceId(path) ? null : Math.max(0, navItems.findIndex(item => item.path === path));
}

function formatExpiry(expiresAt: number): string {
  if (!expiresAt) return t('unavailable');
  const ms = expiresAt < 1e12 ? expiresAt * 1000 : expiresAt;
  return new Date(ms).toLocaleString();
}

function LoginScreen() {
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function handleSubmit(e: Event) {
    e.preventDefault();
    const trimmed = token.trim();
    if (!trimmed) {
      setError(t('loginRequired'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      await api.login(trimmed);
      setToken('');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t('loginFailed'));
    } finally {
      setBusy(false);
    }
  }

  return <main id="llm-monitor-root" class="login-wrap">
    <form class="card login-card stack" onSubmit={e => void handleSubmit(e)}>
      <div>
        <h1>local-llm-monitor</h1>
        <h2>{t('loginTitle')}</h2>
        <p class="muted">{t('loginHint')}</p>
      </div>

      <div class="field">
        <label for="login-token">{t('tokenInputLabel')}</label>
        <input
          id="login-token"
          class="input mono"
          type="password"
          autoComplete="off"
          value={token}
          placeholder={t('tokenInputPlaceholder')}
          disabled={busy}
          onInput={e => setToken(e.currentTarget.value)}
        />
      </div>

      {error && <div class="banner critical" role="alert">{error}</div>}

      <div class="row">
        <button type="submit" class="btn primary" disabled={busy}>
          {t('loginButton')}
        </button>
        <div class="spacer" />
        <select
          class="theme"
          aria-label={t('theme')}
          value={theme.value}
          onChange={e => setTheme(e.currentTarget.value as Theme)}
        >
          {themes.map(key => <option key={key} value={key}>{t(key)}</option>)}
        </select>
      </div>
    </form>
  </main>;
}

function Navigation({ active, navigate }: { active: string | null; navigate: (path: string) => void }) {
  const navRef = useRef<HTMLElement>(null);
  const navGliderRef = useRef<HTMLSpanElement>(null);
  useSlidingGlider(navRef, navGliderRef, '.app-link[aria-current="page"]', active);
  return <nav ref={navRef} class="app-links" aria-label={t('mainNav')}>
    <span ref={navGliderRef} class="nav-glider" aria-hidden="true" />
    {navItems.map(item => <a
      key={item.path}
      class="app-link"
      href={item.path}
      aria-current={active === item.path ? 'page' : undefined}
      onClick={e => { e.preventDefault(); navigate(item.path); }}
    >
      {t(item.label)}
    </a>)}
  </nav>;
}

function IdentityBadge({
  currentSession,
  logoutBusy,
  onLogout,
}: {
  currentSession: SessionInfo;
  logoutBusy: boolean;
  onLogout: () => void;
}) {
  const pop = useHoverPopover<'identity'>({ mode: 'dialog' });
  const isLocal = currentSession.scope === 'local';
  const scopeLabel = isLocal ? t('scopeLocal') : t('scopeRemote');

  return <>
    <button
      type="button"
      class={`badge badge-trigger ${isLocal ? 'good' : 'warning'}`}
      {...pop.getTriggerProps('identity')}
    >
      {scopeLabel}
    </button>
    <HoverSurface
      controller={pop}
      mode="dialog"
      label={t('sessionIdentityTitle')}
      placement="bottom-end"
      className="identity-panel"
      freezeSampling={false}
    >
      <div class="stack-sm">
        <dl class="identity-meta">
          <dt>{t('sessionScopeLabel')}</dt>
          <dd><span class={`badge ${isLocal ? 'good' : 'warning'}`}>{scopeLabel}</span></dd>
          <dt>{t('sessionExpiresAt')}</dt>
          <dd class="mono">{formatExpiry(currentSession.expires_at)}</dd>
        </dl>
        <div class="row">
          <select
            class="theme"
            aria-label={`${t('sessionIdentityTitle')} ${t('theme')}`}
            value={theme.value}
            onChange={e => setTheme(e.currentTarget.value as Theme)}
          >
            {themes.map(key => <option key={key} value={key}>{t(key)}</option>)}
          </select>
          <div class="spacer" />
          <button
            type="button"
            class="btn sm"
            disabled={logoutBusy}
            onClick={() => {
              pop.close({ restoreFocus: false });
              onLogout();
            }}
          >
            {t('logout')}
          </button>
        </div>
      </div>
    </HoverSurface>
  </>;
}

export function App() {
  const [ready, setReady] = useState(settled || session.value !== null);
  const [{ path, transition }, setRoute] = useState({ path: window.location.pathname || '/', transition: 'fade' });
  const setPath = useCallback((next: string) => {
    setRoute(prev => prev.path === next ? prev : {
      path: next, transition: viewTransition(navIndex(prev.path), navIndex(next)),
    });
  }, []);
  const [logoutBusy, setLogoutBusy] = useState(false);

  const instanceId = matchInstanceId(path);
  const activeNav = navItems[navIndex(path) ?? 0].path;
  const currentSession = session.value;

  useEffect(() => {
    if (ready) return;
    let active = true;
    void sessionReady.finally(() => {
      if (active) setReady(true);
    });
    return () => { active = false; };
  }, [ready]);

  useEffect(() => {
    const onPopState = () => setPath(window.location.pathname || '/');
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [setPath]);

  const navigate = useCallback((to: string) => {
    if (to !== window.location.pathname) {
      window.history.pushState(null, '', to);
    }
    setPath(to);
  }, [setPath]);

  async function handleLogout() {
    setLogoutBusy(true);
    try {
      await api.logout();
    } catch {
      // Session state is cleared on 401/logout; keep shell responsive if offline.
    } finally {
      setLogoutBusy(false);
    }
  }

  if (!ready && !currentSession) {
    return <main id="llm-monitor-root" class="app-loading">
      <h1>local-llm-monitor</h1>
      <p class="muted">{t('authChecking')}</p>
    </main>;
  }

  if (!currentSession) {
    return <LoginScreen />;
  }

  let page;
  if (path === '/takeover') {
    page = <TakeoverPage onNavigate={navigate} />;
  } else if (instanceId) {
    page = <InstanceDetailPage instanceId={instanceId} onNavigate={navigate} />;
  } else if (path === '/frameworks') {
    page = <FrameworksPage />;
  } else if (path === '/settings') {
    page = <SettingsPage onNavigate={navigate} />;
  } else {
    page = <DashboardPage onNavigate={navigate} />;
  }

  const pageKey = instanceId ? `/instances/${instanceId}` : activeNav;

  return <div id="llm-monitor-root" class="app-shell">
    <header class="app-nav">
      <div class="app-nav-inner">
        <a
          class="app-brand"
          href="/"
          onClick={e => { e.preventDefault(); navigate('/'); }}
        >
          local-llm-monitor
        </a>

        <Navigation active={instanceId ? null : activeNav} navigate={navigate} />

        <div class="spacer" />

        <div class="app-nav-right">
          <IdentityBadge
            currentSession={currentSession}
            logoutBusy={logoutBusy}
            onLogout={() => void handleLogout()}
          />
          <select
            class="theme"
            aria-label={t('theme')}
            value={theme.value}
            onChange={e => setTheme(e.currentTarget.value as Theme)}
          >
            {themes.map(key => <option key={key} value={key}>{t(key)}</option>)}
          </select>
          <button type="button" class="btn sm" disabled={logoutBusy} onClick={() => void handleLogout()}>
            {t('logout')}
          </button>
        </div>
      </div>
    </header>
    <div key={pageKey} class="view-pane" data-transition={transition}>{page}</div>
  </div>;
}

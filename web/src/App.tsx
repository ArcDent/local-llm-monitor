import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { session, sessionReady } from './auth/session';
import { hold, unsaved } from './components/leaveGuard';
import { ModalFrame } from './components/ModalFrame';
import { navItems, Topbar } from './components/Topbar';
import { t } from './i18n';
import { installInk } from './motion/ink';
import { enterPage, leavePage, type RouteID } from './motion/panels';
import { finishSweep } from './motion/themeSweep';
import { DashboardPage } from './pages/dashboard/DashboardPage';
import { FrameworksPage } from './pages/frameworks/FrameworksPage';
import { InstanceDetailPage } from './pages/instances/InstanceDetailPage';
import { LaunchPage } from './pages/launch/LaunchPage';
import { LoginScreen } from './pages/LoginScreen';
import { SettingsPage } from './pages/settings/SettingsPage';
import { TakeoverPage } from './pages/takeover/TakeoverPage';
import './styles/theme.css';
import './styles/flow.css';

let settled = false;
void sessionReady.finally(() => {
  settled = true;
});

interface Place { path: string; search: string; hash: string }

function parsePlace(to: string): Place {
  const url = new URL(to, window.location.origin);
  return { path: url.pathname || '/', search: url.search, hash: url.hash };
}
const here = (): Place => ({ path: window.location.pathname || '/', search: window.location.search, hash: window.location.hash });
const addressOf = ({ path, search, hash }: Place) => `${path}${search}${hash}`;

function matchInstanceId(pathname: string): string | null {
  const match = /^\/instances\/([^/]+)$/.exec(pathname);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function routeOf(path: string): { id: RouteID; nav: number; key: string } {
  const instance = matchInstanceId(path);
  if (instance) return { id: 'detail', nav: 0, key: `/instances/${instance}` };
  const nav = Math.max(0, navItems.findIndex(item => item.path === path));
  return { id: (['dashboard', 'launch', 'takeover', 'frameworks', 'settings'] as const)[nav], nav, key: navItems[nav].path };
}

export function App() {
  const [ready, setReady] = useState(settled || session.value !== null);
  const [place, setPlace] = useState(here);
  const [asking, setAsking] = useState<{ go: () => void } | null>(null);
  const pane = useRef<HTMLDivElement>(null);
  const shown = useRef(place);
  const direction = useRef(0);
  const currentSession = session.value;
  const route = routeOf(place.path);

  useEffect(() => installInk(), []);

  useEffect(() => {
    if (ready) return;
    let active = true;
    void sessionReady.finally(() => {
      if (active) setReady(true);
    });
    return () => { active = false; };
  }, [ready]);

  /** 只显示一次的密钥先问，再问没保存的改动，都答应了才走。 */
  const guard = useCallback((next: Place, go: () => void) => {
    const check = () => { if (unsaved.peek() && routeOf(next.path).key !== routeOf(shown.current.path).key) setAsking({ go }); else go(); };
    const held = hold.peek();
    if (held) held.ask(check); else check();
  }, []);
  const show = useCallback((next: Place) => {
    const from = routeOf(shown.current.path), to = routeOf(next.path);
    if (from.key !== to.key) {
      finishSweep();
      // 详情页排在看板后面、其他页面前面。
      direction.current = (to.id === 'detail' ? .5 : to.nav) >= (from.id === 'detail' ? .5 : from.nav) ? 1 : -1;
      const old = pane.current;
      // 旧页面正显示故障或冲突时直接换页，不留影子。
      leavePage(old?.querySelector('[role=alert]') ? null : old, document.querySelector<HTMLElement>('.app-nav')?.offsetHeight ?? 64);
    }
    shown.current = next;
    setPlace(next);
  }, []);

  useEffect(() => {
    const onPopState = () => {
      const next = here();
      if (addressOf(next) === addressOf(shown.current)) return;
      if (hold.peek() || unsaved.peek() && routeOf(next.path).key !== routeOf(shown.current.path).key) {
        // 先把地址放回来，确认放弃后再走。
        window.history.pushState(null, '', addressOf(shown.current));
        guard(next, () => { window.history.pushState(null, '', addressOf(next)); show(next); });
        return;
      }
      show(next);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [show]);

  const navigate = useCallback((to: string, { replace = false } = {}) => {
    const next = parsePlace(to);
    if (addressOf(next) === addressOf(shown.current)) return;
    guard(next, () => {
      if (replace) window.history.replaceState(null, '', addressOf(next));
      else window.history.pushState(null, '', addressOf(next));
      show(next);
    });
  }, [show]);

  const signedIn = Boolean(currentSession);
  useLayoutEffect(() => {
    if (!signedIn) return;
    document.title = `${t(navItems[route.nav].label)} · local-llm-monitor`;
    if (!direction.current || !pane.current) return;
    if (window.scrollY > 0) window.scrollTo(0, 0);
    enterPage(route.id, pane.current, direction.current, document.querySelector<HTMLElement>('.app-nav')?.offsetHeight ?? 64);
    direction.current = 0;
  }, [route.key, signedIn]);

  if (!ready && !currentSession) {
    return <main id="llm-monitor-root" class="login-shell">
      <h1 class="login-brand">local-llm-monitor</h1>
      <p class="page-sub">{t('authChecking')}</p>
    </main>;
  }
  if (!currentSession) return <LoginScreen />;

  let page;
  switch (route.id) {
    case 'launch': {
      const params = new URLSearchParams(place.search);
      const framework = params.get('framework') || undefined, version = params.get('version') || undefined;
      const model = params.get('model') || undefined, copyFrom = params.get('copy') || undefined, prepare = params.has('prepare');
      page = <LaunchPage key={[framework, version, model, copyFrom, prepare].map(v => v ?? '').join('\0')}
        initialFramework={framework} initialVersionId={version} initialModelPath={model} copyFrom={copyFrom} prepare={prepare} onNavigate={navigate} />;
      break;
    }
    case 'takeover': page = <TakeoverPage onNavigate={navigate} />; break;
    case 'frameworks': page = <FrameworksPage onNavigate={navigate} />; break;
    case 'settings': page = <SettingsPage section={place.hash.slice(1)} highlight={new URLSearchParams(place.search).get('instance') ?? undefined} onNavigate={navigate} />; break;
    case 'detail': page = <InstanceDetailPage instanceId={matchInstanceId(place.path)!} onNavigate={navigate} />; break;
    default: page = <DashboardPage onNavigate={navigate} />;
  }

  return <div id="llm-monitor-root" class="app-shell">
    <Topbar active={navItems[route.nav].path} inDetail={route.id === 'detail'} session={currentSession} navigate={navigate} />
    <div key={route.key} ref={pane} class="route-content" data-route={route.id}>{page}</div>
    <ModalFrame open={asking !== null} label={t('leaveTitle')}>
      <h2>{t('leaveTitle')}</h2>
      <p>{t('leaveBody')}</p>
      <div class="modal-actions">
        <button type="button" class="btn" onClick={() => setAsking(null)}>{t('dontSave')}</button>
        <button type="button" class="btn danger" onClick={() => { const next = asking; unsaved.value = false; setAsking(null); next?.go(); }}>{t('leaveConfirm')}</button>
      </div>
    </ModalFrame>
  </div>;
}

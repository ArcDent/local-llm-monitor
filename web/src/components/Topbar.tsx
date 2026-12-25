import { signal } from '@preact/signals';
import type { ComponentChildren } from 'preact';
import { useRef, useState } from 'preact/hooks';
import { api, ApiError } from '../api/client';
import type { SessionInfo } from '../api/types';
import { forgetSession } from '../auth/session';
import { t, type MessageKey } from '../i18n';
import { PAGE_MS } from '../motion/core';
import { useGlider } from '../motion/glider';
import { changeTheme, nextTheme } from '../motion/themeSweep';
import { theme } from '../styles/theme';
import { BrandMark, Icon, ThemeIcon } from './Icon';
import { hold } from './leaveGuard';
import { MenuSurface } from './Menu';

export const navItems: { path: string; label: MessageKey }[] = [
  { path: '/', label: 'navDashboard' },
  { path: '/launch', label: 'navLaunch' },
  { path: '/takeover', label: 'navTakeover' },
  { path: '/frameworks', label: 'navFrameworks' },
  { path: '/settings', label: 'navSettings' },
];

/** 当前页面放在顶栏右侧的内容，看板用它显示连接状态。 */
export const topbarExtra = signal<ComponentChildren>(null);

/** 外观按钮在跟随系统、浅色、深色之间轮换，先换到和现在看起来相反的那种。 */
export function ThemeButton() {
  const now = theme.value;
  return <button type="button" class="icon-btn theme-btn" data-verb="theme"
    aria-label={t('themeButton', { now: t(now), next: t(nextTheme(now)) })} title={t('themeNow', { now: t(now) })} onClick={changeTheme}>
    <ThemeIcon />
  </button>;
}

function SessionMenu({ session, navigate }: { session: SessionInfo; navigate: (path: string) => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const button = useRef<HTMLButtonElement>(null);
  const local = session.scope === 'local';
  const close = (back: boolean) => {
    setOpen(false);
    if (back) button.current?.focus({ preventScroll: true });
  };
  async function leave() {
    // 只显示一次的密钥还没有结果或者还开着，先问它。
    const held = hold.peek();
    if (held) { close(false); held.ask(() => void leave()); return; }
    setBusy(true);
    setFailure('');
    try {
      await api.logout();
    } catch (err) {
      // 旧会话在服务端可能还有效，写明原因，由用户决定要不要只清除本地的。
      setFailure(t('logoutFailed', { reason: err instanceof ApiError ? err.message : '' }));
      setOpen(true);
      setBusy(false);
    }
  }
  const scope = t(local ? 'scopeLocal' : 'scopeRemote');
  return <>
    <button ref={button} type="button" class="identity-btn" data-verb="peek" aria-haspopup="menu" aria-expanded={open}
      aria-label={t('sessionMenu', { scope })} onClick={() => setOpen(now => !now)}>
      {scope}<Icon name="chevDown" size={12} />
    </button>
    <MenuSurface open={open} anchor={button} onClose={close} label={t('sessionMenu', { scope })} class="session-menu">
      <div class="session-state"><Icon name="lock" size={16} />
        {t(local ? 'sessionLocalOnly' : location.protocol === 'https:' ? 'sessionTls' : 'sessionTailscale')}</div>
      {failure && <div class="session-fail" role="alert">{failure}
        <button type="button" role="menuitem" onClick={() => forgetSession()}>{t('logoutForget')}</button></div>}
      <a class="session-item" role="menuitem" href="/settings#remote" onClick={e => { e.preventDefault(); close(false); navigate('/settings#remote'); }}>
        <Icon name="settings" size={16} />{t('sessionRemoteSettings')}</a>
      <button type="button" class="session-item is-leave" role="menuitem" data-verb="link" disabled={busy} onClick={() => void leave()}>
        <Icon name="leave" size={16} />{t('logout')}</button>
    </MenuSurface>
  </>;
}

/** 顶栏在切页时一直留着，选中标记和新页面用同样的时长到位。 */
export function Topbar({ active, inDetail, session, navigate }: { active: string; inDetail: boolean; session: SessionInfo; navigate: (path: string) => void }) {
  const nav = useRef<HTMLElement>(null);
  const bar = useRef<HTMLSpanElement>(null);
  useGlider(nav, bar, 'a[aria-current="page"]', inDetail ? '' : active, { ms: PAGE_MS });
  const go = (path: string) => (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault();
    navigate(path);
  };
  return <header class="app-nav"><div class="app-nav-inner">
    <a class="brand" href="/" aria-label={t('brandHome')} onClick={go('/')}><BrandMark /><span class="brand-word">local-llm-monitor</span></a>
    <nav ref={nav} class="app-links" aria-label={t('mainNav')}>
      {navItems.map(item => <a key={item.path} href={item.path} onClick={go(item.path)}
        aria-current={!inDetail && active === item.path ? 'page' : undefined}
        data-section-active={inDetail && item.path === '/' ? 'true' : undefined}>{t(item.label)}</a>)}
      <span ref={bar} class="flow-glider" aria-hidden="true" />
    </nav>
    <div class="app-nav-right">
      {topbarExtra.value}
      <ThemeButton />
      <SessionMenu session={session} navigate={navigate} />
    </div>
  </div></header>;
}

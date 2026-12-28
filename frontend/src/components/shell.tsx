'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { startSession } from '@/lib/session';
import { useStore } from '@/lib/store';
import { CallOverlay } from './call';
import { reconnectNow } from '@/lib/realtime';
import { Avatar, cx, ErrorNote, Icon, Loading } from './ui';
import { errorText } from '@/lib/api';

/** Renders its children only with a signed-in user; otherwise goes to the sign-in screen. */
export function RequireAuth({ children }: { children: ReactNode }) {
  const router = useRouter();
  const me = useStore((s) => s.me);
  const [error, setError] = useState<string>();
  const [attempts, setAttempts] = useState(0);
  useEffect(() => {
    startSession().then(
      (signedIn) => {
        if (!signedIn) {
          const next = window.location.pathname + window.location.search;
          router.replace(`/login?next=${encodeURIComponent(next)}`);
        }
      },
      (e: unknown) => setError(errorText(e)),
    );
  }, [router, attempts, me]);
  if (me) return children;
  return (
    <div className="min-h-dvh flex flex-col items-center justify-center p-margin">
      {error ? (
        <div className="max-w-sm w-full">
          <ErrorNote error={error} onRetry={() => { setError(undefined); setAttempts((n) => n + 1); }} />
        </div>
      ) : <Loading />}
    </div>
  );
}

function useNav() {
  const pathname = usePathname();
  const unread = useStore((s) => s.unreadNotifications);
  const admin = useStore((s) => s.me?.role === 'ADMIN');
  const items = [
    { href: '/conversations', icon: 'chat', mobileIcon: 'chat_bubble', label: 'Chats', badge: 0 },
    { href: '/notifications', icon: 'notifications', mobileIcon: 'notifications', label: 'Notifications', badge: unread },
    { href: '/new', icon: 'contacts', mobileIcon: null, label: 'Contacts', badge: 0 },
    ...(admin ? [{ href: '/admin/reports', icon: 'shield', mobileIcon: null, label: 'Moderation', badge: 0 }] : []),
    { href: '/settings', icon: 'settings', mobileIcon: 'settings', label: 'Settings', badge: 0 },
  ];
  return items.map((item) => ({ ...item, active: pathname.startsWith(item.href) }));
}

/** Desktop frame: 72px rail, 56px top bar, content filling the rest of the screen. */
export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const me = useStore((s) => s.me)!;
  const connected = useStore((s) => s.connected);
  const nav = useNav();
  const tabs = nav.filter((n) => n.mobileIcon);
  const showTabs = ['/conversations', '/notifications', '/settings'].includes(pathname);
  const [offline, setOffline] = useState(false);
  const [browserOnline, setBrowserOnline] = useState(true);
  useEffect(() => {
    const sync = () => setBrowserOnline(navigator.onLine);
    sync();
    window.addEventListener('online', sync);
    window.addEventListener('offline', sync);
    return () => { window.removeEventListener('online', sync); window.removeEventListener('offline', sync); };
  }, []);
  useEffect(() => {
    // Short reconnects are not worth a banner.
    if (connected) return setOffline(false);
    const timer = setTimeout(() => setOffline(true), 4000);
    return () => clearTimeout(timer);
  }, [connected]);

  return (
    <div className="h-dvh flex flex-col md:flex-row overflow-hidden bg-surface">
      <CallOverlay />
      <aside className="hidden md:flex w-[72px] shrink-0 bg-surface-container-lowest z-40 flex-col items-center justify-between py-space-lg shadow-[0_1px_8px_rgba(0,0,0,0.04)]">
        <div className="flex flex-col items-center gap-space-xl w-full">
          <Link href="/conversations" aria-label="Wasl" className="w-11 h-11 rounded-xl bg-primary flex items-center justify-center text-on-primary active:scale-95">
            <Icon name="forum" className="text-[24px]" />
          </Link>
          <nav className="flex flex-col items-center gap-space-sm w-full px-space-xs">
            {nav.map((item) => (
              <Link
                key={item.href} href={item.href} title={item.label} aria-label={item.label}
                aria-current={item.active ? 'page' : undefined}
                className={cx('relative w-11 h-11 flex items-center justify-center rounded-xl transition-colors', item.active ? 'bg-primary-container text-on-primary' : 'text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface')}
              >
                <Icon name={item.icon} className="text-[24px]" />
                {item.badge > 0 && <span className="absolute top-2 right-2 w-2.5 h-2.5 rounded-full bg-error ring-2 ring-surface-container-lowest" />}
              </Link>
            ))}
          </nav>
        </div>
        <Link href="/settings" aria-label="Your profile">
          <Avatar name={me.displayName} url={me.avatarUrl} size={40} online={connected} />
        </Link>
      </aside>

      <div className="flex-1 min-w-0 min-h-0 flex flex-col">
        <header className="hidden md:flex h-14 shrink-0 bg-surface-container-lowest/90 backdrop-blur-xl shadow-[0_1px_8px_rgba(0,0,0,0.04)] z-30 items-center justify-between px-space-lg">
          <div className="flex items-center gap-space-md">
            <span className="text-title-md text-on-surface">Wasl</span>
            <span className="text-caption-sm text-on-surface-variant px-space-xs py-0.5 rounded bg-surface-container">Desktop</span>
          </div>
          <div className="flex items-center gap-space-md">
            <button type="button" onClick={() => router.push('/search')} className="flex items-center bg-surface-container-low rounded-xl px-space-md py-1.5 w-64">
              <Icon name="search" className="text-on-surface-variant text-[18px] mr-2" />
              <span className="text-caption-sm text-on-surface-variant">Search Wasl...</span>
            </button>
            <Link href="/settings/profile" aria-label="Edit profile">
              <Avatar name={me.displayName} url={me.avatarUrl} size={32} />
            </Link>
          </div>
        </header>
        {offline && (
          <>
            <div role="status" className="shrink-0 flex items-center justify-between gap-space-sm bg-primary-fixed/60 text-on-primary-fixed-variant text-caption-sm px-margin py-space-sm">
              <span className="flex items-center gap-space-sm"><Icon name="sync" className="text-[16px] animate-spin" /><b>Reconnecting…</b></span>
              <button type="button" onClick={reconnectNow} className="h-7 px-space-sm rounded-md bg-surface-container-lowest text-primary text-caption-sm-bold">Retry</button>
            </div>
            {!browserOnline && <div role="alert" className="shrink-0 flex items-center justify-between gap-space-sm bg-error-container text-on-error-container px-margin py-space-sm">
              <span className="flex items-center gap-space-md min-w-0">
                <Icon name="cloud_off" className="text-[20px]" />
                <span className="flex flex-col md:flex-row md:gap-space-sm text-caption-sm"><b>You’re offline.</b><span>Messages are saved locally and auto-send when the connection returns.</span></span>
              </span>
              <button type="button" onClick={reconnectNow} className="shrink-0 h-9 px-space-md rounded-lg bg-error text-on-error text-caption-sm-bold flex items-center gap-1"><Icon name="refresh" className="text-[16px]" />Retry<span className="max-md:hidden"> Now</span></button>
            </div>}
          </>
        )}
        <div className="flex-1 min-h-0 flex flex-col">{children}</div>
        {showTabs && (
          <nav className="md:hidden shrink-0 pb-safe bg-surface/80 backdrop-blur-xl shadow-[0_-1px_8px_rgba(0,0,0,0.04)]">
            <div className="flex items-center justify-around h-16 px-margin">
              {tabs.map((item) => (
                <Link key={item.href} href={item.href} className={cx('flex flex-col items-center justify-center min-w-16 min-h-11 gap-0.5', item.active ? 'text-primary-container' : 'text-on-surface-variant')}>
                  <span className="relative flex">
                    <Icon name={item.mobileIcon!} className="text-[24px]" />
                    {item.badge > 0 && (
                      <span className="absolute -top-1 -right-2 bg-error text-on-error text-[10px] font-semibold leading-none px-1.5 py-0.5 rounded-full">{item.badge > 99 ? '99+' : item.badge}</span>
                    )}
                  </span>
                  <span className={item.active ? 'text-caption-sm-bold' : 'text-caption-sm'}>{item.label}</span>
                </Link>
              ))}
            </div>
          </nav>
        )}
      </div>
    </div>
  );
}

/** Mobile screen header (back, title, actions); on desktop it heads the page column. */
export function PageHeader({ title, back, actions, large }: { title: string; back?: string | (() => void); actions?: ReactNode; large?: boolean }) {
  const router = useRouter();
  return (
    <header className="shrink-0 h-16 px-margin flex items-center justify-between gap-space-sm bg-surface/80 backdrop-blur-xl shadow-[0_1px_8px_rgba(0,0,0,0.04)] z-20">
      <div className="flex items-center gap-space-xs min-w-0">
        {back !== undefined && (
          <button
            type="button" aria-label="Back"
            onClick={() => (typeof back === 'function' ? back() : router.push(back))}
            className="w-11 h-11 -ml-2 flex items-center justify-center rounded-full text-on-surface hover:bg-surface-container-high"
          >
            <Icon name="arrow_back" className="text-[24px]" />
          </button>
        )}
        <h1 className={cx('truncate text-on-surface', large ? 'text-title-lg' : 'text-title-md')}>{title}</h1>
      </div>
      <div className="flex items-center gap-space-sm">{actions}</div>
    </header>
  );
}

/** A scrolling single-column page that fills the content area. */
export function Page({ title, back, actions, large, children, wide }: Parameters<typeof PageHeader>[0] & { children: ReactNode; wide?: boolean }) {
  return (
    <>
      <PageHeader title={title} back={back} actions={actions} large={large} />
      <main className="flex-1 min-h-0 overflow-y-auto">
        <div className={cx('w-full mx-auto px-margin py-space-lg flex flex-col gap-space-lg', wide ? 'max-w-5xl' : 'max-w-2xl')}>{children}</div>
      </main>
    </>
  );
}

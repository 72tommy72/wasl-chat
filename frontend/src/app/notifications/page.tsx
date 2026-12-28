'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { Page } from '@/components/shell';
import { attempt, Avatar, Card, cx, Empty, ErrorNote, Icon, IconButton, Loading, SectionTitle } from '@/components/ui';
import { api } from '@/lib/api';
import { ago, dayLabel } from '@/lib/format';
import { useAsync, useNameOf } from '@/lib/hooks';
import { refreshNotificationCount } from '@/lib/realtime';
import { useStore } from '@/lib/store';
import type { AppNotification, Page as ApiPage } from '@/lib/types';

const TABS = ['All', 'Mentions', 'Reactions'] as const;
function sectionNote(title: string, items: AppNotification[]): string {
  const unread = items.filter((n) => !n.read).length;
  if (title === 'Today' && unread) return `${unread} unread`;
  return `${items.length} ${items.length === 1 ? 'update' : 'updates'}`;
}

const BADGE = { MENTION: 'alternate_email', MESSAGE_REACTION: 'favorite', GROUP_INVITATION: 'group_add', NEW_MESSAGE: 'chat' } as const;

export default function Notifications() {
  const router = useRouter();
  const tick = useStore((s) => s.notificationTick);
  const unread = useStore((s) => s.unreadNotifications);
  const users = useStore((s) => s.users);
  const conversations = useStore((s) => s.conversations);
  const nameOf = useNameOf();
  const [tab, setTab] = useState<(typeof TABS)[number]>('All');
  const [older, setOlder] = useState<AppNotification[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [paged, setPaged] = useState(false);
  const first = useAsync(() => api<ApiPage<AppNotification>>('/notifications', { query: { limit: 30 } }), [tick]);
  useEffect(() => {
    if (first.data && !paged) setCursor(first.data.page.nextCursor);
  }, [first.data, paged]);

  const latest = first.data?.data ?? [];
  const list = [...latest, ...older.filter((o) => !latest.some((n) => n.id === o.id))].filter(
    (n) => tab === 'All' || (tab === 'Mentions' ? n.type === 'MENTION' : n.type === 'MESSAGE_REACTION'),
  );
  const loadMore = () =>
    attempt(api<ApiPage<AppNotification>>('/notifications', { query: { cursor, limit: 30 } }).then((p) => { setPaged(true); setOlder((o) => [...o, ...p.data]); setCursor(p.page.nextCursor); }));
  const markAll = () =>
    attempt(api('/notifications/read-all', { method: 'POST' }).then(async () => { setOlder((o) => o.map((n) => ({ ...n, read: true }))); await first.reload(); await refreshNotificationCount(); }));
  const open = (n: AppNotification) => {
    if (!n.read) api(`/notifications/${n.id}/read`, { method: 'POST' }).then(refreshNotificationCount).catch(() => undefined);
    if (n.conversationId) router.push(`/conversations/${n.conversationId}${n.messageId ? `?message=${n.messageId}` : ''}`);
  };
  const describe = (n: AppNotification) => {
    const actor = <strong className="font-semibold">{n.actorId ? nameOf(n.actorId) : 'Someone'}</strong>;
    const chat = <strong className="font-semibold">{(n.conversationId && conversations[n.conversationId]?.title) || n.data.title || 'a chat'}</strong>;
    const group = n.conversationId ? conversations[n.conversationId]?.type === 'GROUP' : false;
    if (n.type === 'MENTION') return <>{actor} mentioned you in {chat}</>;
    if (n.type === 'MESSAGE_REACTION') return <>{actor} reacted {n.data.emoji} to your message{group && <> in {chat}</>}</>;
    if (n.type === 'GROUP_INVITATION') return <>{actor} added you to {chat}</>;
    return <>New message from {actor}</>;
  };
  const today = list.filter((n) => dayLabel(n.createdAt) === 'Today');
  const earlier = list.filter((n) => dayLabel(n.createdAt) !== 'Today');

  return (
    <Page title="Notifications" large actions={<IconButton icon="done_all" label="Mark all as read" onClick={markAll} disabled={unread === 0} />}>
      <div className="flex items-center gap-space-sm">
        {TABS.map((t) => (
          <button key={t} type="button" aria-pressed={tab === t} onClick={() => setTab(t)} className={cx('h-8 px-space-md rounded-full text-caption-sm flex items-center gap-1', tab === t ? 'bg-primary-container text-on-primary font-semibold' : 'bg-surface-container text-on-surface-variant')}>
            {t}{t === 'All' && unread > 0 && <span className="min-w-4 h-4 px-1 rounded-full bg-on-primary text-primary text-[10px] font-bold flex items-center justify-center">{unread}</span>}
          </button>
        ))}
        <button type="button" onClick={markAll} disabled={unread === 0} className="ml-auto text-caption-sm text-primary disabled:opacity-40">Mark all as read</button>
      </div>
      {first.error && <ErrorNote error={first.error} onRetry={first.reload} />}
      {!first.data && first.loading && <Loading />}
      {[{ title: 'Today', items: today }, { title: 'Earlier', items: earlier }].filter((s) => s.items.length).map((s) => (
        <section key={s.title} className="flex flex-col gap-space-xs">
          <SectionTitle aside={sectionNote(s.title, s.items)}>{s.title}</SectionTitle>
          <Card>
            {s.items.map((n) => (
              <button key={n.id} type="button" onClick={() => open(n)} className={cx('flex items-start gap-space-md p-space-md text-left hover:bg-surface-container-low', !n.read && 'bg-surface-container-low')}>
                <span className="relative shrink-0">
                  <Avatar name={n.actorId ? nameOf(n.actorId) : '?'} url={n.actorId ? users[n.actorId]?.avatarUrl : null} size={44} />
                  <span className={cx('absolute -bottom-1 -right-1 w-5 h-5 rounded-full text-on-primary flex items-center justify-center ring-2 ring-surface-container-lowest', n.type === 'MESSAGE_REACTION' ? 'bg-error' : 'bg-primary-container')}><Icon name={BADGE[n.type]} className="text-[12px]" /></span>
                </span>
                <span className="flex-1 min-w-0 text-body-md">{describe(n)}</span>
                <span className="flex items-center gap-1 shrink-0 text-timestamp-xs text-on-surface-variant">{ago(n.createdAt)}{!n.read && <span aria-label="Unread" className="w-2 h-2 rounded-full bg-primary" />}</span>
              </button>
            ))}
          </Card>
        </section>
      ))}
      {cursor && <button type="button" onClick={loadMore} className="self-center text-caption-sm-bold text-primary">Load more</button>}
      {first.data && unread === 0 && (
        <div className="rounded-xl bg-surface-container-low p-space-lg">
          <Empty icon="notifications_active" title="You’re all caught up!" text={list.length === 0 ? 'Mentions, reactions and group invitations appear here.' : 'No pending replies or action items waiting.'} />
        </div>
      )}
    </Page>
  );
}

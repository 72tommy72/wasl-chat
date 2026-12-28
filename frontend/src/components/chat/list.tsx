'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { loadStories, useStories } from '@/lib/stories';
import { loadConversations, startDirect } from '@/lib/chat';
import { isMuted, KIND_META, listTime, previewText, systemText } from '@/lib/format';
import { useNameOf } from '@/lib/hooks';
import { watchPresence } from '@/lib/realtime';
import { useStore } from '@/lib/store';
import type { Conversation } from '@/lib/types';
import { StoryComposer, StoryViewerScreen } from '../stories';
import { attempt, Avatar, cx, Empty, ErrorNote, Icon, Loading } from '../ui';

export const conversationName = (c: Conversation): string =>
  c.type === 'GROUP' ? (c.title ?? 'Group') : (c.peer?.displayName ?? 'Deleted account');

export function sortedConversations(map: Record<string, Conversation>): Conversation[] {
  return Object.values(map).sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
}

function TypingDots() {
  return (
    <span className="flex items-center gap-0.5">
      {[0, 150, 300].map((d) => <span key={d} className="w-1.5 h-1.5 rounded-full bg-primary-container animate-pulse" style={{ animationDelay: `${d}ms` }} />)}
    </span>
  );
}

function Preview({ conversation: c }: { conversation: Conversation }) {
  const meId = useStore((s) => s.me?.id);
  const typing = useStore((s) => s.typing[c.id]);
  const nameOf = useNameOf();
  const typist = Object.keys(typing ?? {})[0];
  const text = 'text-caption-sm md:text-sm truncate min-w-0';
  if (typist) {
    return (
      <div className="flex items-center gap-1.5 min-w-0">
        <TypingDots />
        <p className={cx(text, 'text-primary-container font-medium')}>{c.type === 'GROUP' ? `${nameOf(typist).split(' ')[0]} is typing…` : 'typing…'}</p>
      </div>
    );
  }
  if (c.draft) {
    return <p className={cx(text, 'text-on-surface-variant')}><span className="font-semibold text-error">Draft:</span> {c.draft}</p>;
  }
  const m = c.lastMessage;
  if (!m) return <p className={cx(text, 'text-outline italic')}>No messages yet</p>;
  if (m.deleted) return <p className={cx(text, 'text-outline italic')}>This message was deleted</p>;
  if (m.type === 'SYSTEM') return <p className={cx(text, 'text-on-surface-variant')}>{systemText(m.systemEvent, m.senderId, (id) => nameOf(id))}</p>;
  const mine = m.senderId === meId;
  const kind = m.type === 'TEXT' ? null : KIND_META[m.type];
  return (
    <div className="flex items-center gap-1 min-w-0">
      {mine && <Icon name="done" className="text-[16px] text-outline" />}
      {kind && <Icon name={kind.icon} className="text-[16px] text-primary-container" />}
      <p className={cx(text, 'text-on-surface-variant')}>
        {!mine && c.type === 'GROUP' && <span className="font-semibold text-on-surface">{nameOf(m.senderId).split(' ')[0]}: </span>}
        {previewText(m)}
      </p>
    </div>
  );
}

function ConversationRow({ conversation: c, active }: { conversation: Conversation; active: boolean }) {
  const online = useStore((s) => (c.peer ? s.presence[c.peer.id]?.online : false));
  const typing = useStore((s) => Object.keys(s.typing[c.id] ?? {}).length > 0);
  const mentionName = useStore((s) => s.me?.username);
  const mentioned = c.unreadCount > 0 && !!c.lastMessage?.content?.includes(`@${mentionName}`);
  return (
    <li className="md:px-space-xs">
      <Link
        href={`/conversations/${c.id}`} aria-current={active ? 'page' : undefined}
        className={cx('flex items-center gap-space-md px-margin py-3 md:p-space-md md:rounded-xl transition-colors', active ? 'bg-surface-container' : 'hover:bg-surface-container-low')}
      >
        <Avatar name={conversationName(c)} url={c.type === 'GROUP' ? c.avatarUrl : c.peer?.avatarUrl} group={c.type === 'GROUP'} online={online} />
        <div className="flex-1 min-w-0">
          <div className="flex items-center justify-between gap-2 mb-0.5">
            <span className="flex items-center gap-1.5 min-w-0">
              <span className="text-name-md text-on-surface truncate">{conversationName(c)}</span>
              {c.type === 'GROUP' && <Icon name="groups" className="text-[15px] text-outline" />}
            </span>
            <span className={cx('text-timestamp-xs shrink-0', c.unreadCount > 0 || typing ? 'text-primary font-medium' : 'text-on-surface-variant')}>
              {listTime(c.lastActivityAt)}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <Preview conversation={c} />
            <span className="flex items-center gap-1.5 shrink-0">
              {isMuted(c.mutedUntil) && <Icon name="notifications_off" className="text-[16px] text-outline" />}
              {mentioned && <span className="w-[18px] h-[18px] rounded-full bg-mention text-on-mention text-[11px] font-semibold flex items-center justify-center">@</span>}
              {c.unreadCount > 0 && (
                <span className="min-w-5 h-5 px-1 rounded-full bg-primary-container text-on-primary text-[11px] font-bold flex items-center justify-center">{c.unreadCount > 99 ? '99+' : c.unreadCount}</span>
              )}
            </span>
          </div>
        </div>
      </Link>
    </li>
  );
}

/** Stories first (mine, then my contacts' with the unseen ones first); on phones also quick chats. */
function Contacts({ list }: { list: Conversation[] }) {
  const router = useRouter();
  const presence = useStore((s) => s.presence);
  const me = useStore((s) => s.me)!;
  const { groups, loaded } = useStories();
  const [viewing, setViewing] = useState<number>();
  const [composing, setComposing] = useState(false);
  useEffect(() => {
    const refresh = () => void loadStories().catch(() => undefined);
    refresh();
    const timer = setInterval(refresh, 60_000);
    window.addEventListener('focus', refresh);
    return () => { clearInterval(timer); window.removeEventListener('focus', refresh); };
  }, []);
  const mineIndex = groups.findIndex((g) => g.user.id === me.id);
  const withStories = new Set(groups.map((g) => g.user.id));
  const direct = list.filter((c) => c.peer?.active && !withStories.has(c.peer.id)).slice(0, 12);
  if (!loaded && direct.length === 0) return null;
  const ring = (unseen: boolean) => cx('relative w-14 h-14 rounded-full p-[2.5px]', unseen ? 'bg-gradient-to-tr from-primary via-primary-container to-surface-tint' : 'bg-outline-variant');
  const inner = 'w-full h-full rounded-full p-[2px] bg-surface-container-lowest';
  return (
    <>
      <div className="px-margin md:px-space-lg pt-space-sm md:pt-space-lg pb-space-md">
        <div className="hidden md:flex items-center justify-between mb-space-md">
          <span className="text-caption-sm-bold text-on-surface-variant uppercase tracking-wider">Stories</span>
          <button type="button" onClick={() => setComposing(true)} className="flex items-center gap-1 px-space-sm py-1 rounded-full bg-primary-fixed text-on-primary-fixed text-caption-sm-bold hover:bg-primary-fixed-dim transition-colors"><Icon name="add" className="text-[16px]" /><span>Add</span></button>
        </div>
        <div className="overflow-x-auto flex items-start gap-space-md pb-1">
          <button type="button" onClick={() => (mineIndex >= 0 ? setViewing(mineIndex) : setComposing(true))} className="flex flex-col items-center gap-1.5 shrink-0">
            <span className="relative w-14 h-14 rounded-full p-[2.5px] bg-surface-container-high">
              <span className={cx(inner, 'flex items-center justify-center')}>
                <Avatar name={me.displayName} url={me.avatarUrl} size={48} ring="ring-transparent" />
              </span>
              <span className="absolute bottom-0 right-0 w-5 h-5 rounded-full bg-primary-container text-on-primary flex items-center justify-center shadow-sm"><Icon name="add" className="text-[14px]" /></span>
            </span>
            <span className="text-timestamp-xs text-on-surface font-medium truncate w-14 text-center">Your story</span>
          </button>
          {groups.map((g, index) => g.user.id === me.id ? null : (
            <button key={g.user.id} type="button" onClick={() => setViewing(index)} className="flex flex-col items-center gap-1.5 shrink-0">
              <span className={ring(g.hasUnviewed)}><span className={cx(inner, 'flex items-center justify-center')}><Avatar name={g.user.displayName} url={g.user.avatarUrl} size={48} ring="ring-transparent" /></span></span>
              <span className={cx('text-timestamp-xs truncate w-14 text-center', g.hasUnviewed ? 'text-on-surface' : 'text-on-surface-variant')}>{g.user.displayName.split(' ')[0]}</span>
            </button>
          ))}
          {mineIndex >= 0 && (
            <button type="button" aria-label="Add to your story" onClick={() => setComposing(true)} className="flex flex-col items-center gap-1.5 shrink-0">
              <span className="w-14 h-14 rounded-full bg-primary-fixed text-primary flex items-center justify-center"><Icon name="add" className="text-[24px]" /></span>
              <span className="text-timestamp-xs text-on-surface-variant w-14 text-center">New</span>
            </button>
          )}
          {direct.map((c) => (
            <button key={c.id} type="button" onClick={() => attempt(startDirect(c.peer!.id).then((d) => router.push(`/conversations/${d.id}`)))} className="md:hidden flex flex-col items-center gap-space-xs shrink-0">
              <span className={cx('w-14 h-14 rounded-full p-0.5', presence[c.peer!.id]?.online && 'bg-gradient-to-tr from-primary-container via-surface-tint to-primary-fixed-dim')}>
                <Avatar name={c.peer!.displayName} url={c.peer!.avatarUrl} size={52} online={presence[c.peer!.id]?.online} />
              </span>
              <span className="text-caption-sm-bold text-on-surface truncate max-w-[60px]">{c.peer!.displayName.split(' ')[0]}</span>
            </button>
          ))}
        </div>
      </div>
      {viewing !== undefined && <StoryViewerScreen groups={groups} start={viewing} onClose={() => setViewing(undefined)} />}
      {composing && <StoryComposer onClose={() => setComposing(false)} />}
    </>
  );
}

const FILTERS = ['All', 'Unread', 'Groups', 'Direct', 'Work'] as const;

export function ConversationList({ activeId }: { activeId?: string }) {
  const router = useRouter();
  const me = useStore((s) => s.me)!;
  const map = useStore((s) => s.conversations);
  const loaded = useStore((s) => s.conversationsLoaded);
  const error = useStore((s) => s.conversationsError);
  const cursor = useStore((s) => s.conversationsCursor);
  const connected = useStore((s) => s.connected);
  const presence = useStore((s) => s.presence);
  const [filter, setFilter] = useState<(typeof FILTERS)[number]>('All');
  const [query, setQuery] = useState('');
  const all = useMemo(() => sortedConversations(map), [map]);
  const unread = all.filter((c) => c.unreadCount > 0).length;
  const online = all.filter((c) => c.peer && presence[c.peer.id]?.online).length;

  useEffect(() => {
    if (connected) void watchPresence(all.flatMap((c) => (c.peer ? [c.peer.id] : [])));
  }, [all, connected]);

  const shown = all.filter((c) => {
    if (filter === 'Unread' && c.unreadCount === 0) return false;
    if (filter === 'Groups' && c.type !== 'GROUP') return false;
    if (filter === 'Direct' && c.type !== 'DIRECT') return false;
    if (filter === 'Work' && c.folder !== 'WORK') return false;
    const q = query.trim().toLowerCase();
    return !q || conversationName(c).toLowerCase().includes(q) || !!c.peer?.username.includes(q.replace(/^@/, ''));
  });

  return (
    <section className="flex flex-col h-full min-h-0 bg-surface md:bg-surface-container-lowest">
      <header className="md:hidden shrink-0 h-16 px-margin flex items-center justify-between shadow-[0_1px_8px_rgba(0,0,0,0.04)]">
        <h1 className="text-title-lg">Chats</h1>
        <div className="flex items-center gap-space-xs">
          <Link href="/search" aria-label="Search" className="w-11 h-11 flex items-center justify-center text-on-surface-variant"><Icon name="search" className="text-[24px]" /></Link>
          <Link href="/new" aria-label="New chat" className="w-11 h-11 flex items-center justify-center text-on-surface-variant"><Icon name="edit_square" className="text-[24px]" /></Link>
          <Link href="/settings" aria-label="Settings"><Avatar name={me.displayName} url={me.avatarUrl} size={32} /></Link>
        </div>
      </header>
      <div className="hidden md:flex shrink-0 p-space-lg pb-space-sm flex-col gap-space-md">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-space-xs">
            <h1 className="text-title-lg tracking-tight">Chats</h1>
            {online > 0 && <span className="ml-1 text-timestamp-xs bg-surface-container-high text-primary px-2 py-0.5 rounded-full font-semibold">{online} Active</span>}
          </div>
          <button type="button" onClick={() => router.push('/new')} title="New chat" aria-label="New chat" className="w-10 h-10 rounded-xl bg-primary-container hover:bg-primary text-on-primary flex items-center justify-center shadow-sm active:scale-95">
            <Icon name="edit_square" className="text-[20px]" />
          </button>
        </div>
        <div className="relative flex items-center">
          <Icon name="search" className="absolute left-3 text-[18px] text-on-surface-variant pointer-events-none" />
          <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search chats..." aria-label="Search chats" className="w-full h-10 pl-9 pr-4 rounded-xl bg-surface-container-low text-sm placeholder:text-on-surface-variant focus:outline-none focus:bg-surface-container-lowest focus:ring-2 focus:ring-primary/20" />
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto">
        <Contacts list={all} />
        <div className="px-margin pb-space-sm pt-space-xs flex flex-wrap items-center gap-space-sm">
          {FILTERS.map((f) => (
            <button key={f} type="button" aria-pressed={filter === f} onClick={() => setFilter(f)}
              className={cx('h-8 px-space-md rounded-full flex items-center gap-1 shrink-0', filter === f ? 'bg-primary-container text-on-primary text-caption-sm-bold shadow-sm' : 'bg-surface-container text-on-surface-variant text-caption-sm hover:bg-surface-container-high')}>
              {f === 'Work' && <Icon name="work" className="text-[15px]" />}{f === 'All' ? 'All Chats' : f}
              {f === 'Unread' && unread > 0 && <span className="min-w-4 h-4 px-1 rounded-full bg-primary-container text-on-primary text-[10px] font-semibold flex items-center justify-center">{unread}</span>}
            </button>
          ))}
        </div>
        {error && <div className="px-margin"><ErrorNote error={error} onRetry={() => void loadConversations()} /></div>}
        {!loaded ? <Loading /> : shown.length === 0 && !error && filter === 'Work' && !query ? (
          <div className="flex flex-col items-center justify-center p-space-xl text-center">
            <div className="relative w-20 h-20 rounded-full bg-surface-container-high flex items-center justify-center mb-space-lg">
              <div className="w-14 h-14 rounded-full bg-surface-container-lowest flex items-center justify-center shadow-sm"><Icon name="work_history" fill className="text-primary-container text-[30px]" /></div>
              <span className="absolute -top-1 -right-1 w-6 h-6 rounded-full bg-primary-container text-on-primary flex items-center justify-center shadow-sm"><Icon name="tune" className="text-[14px]" /></span>
            </div>
            <h2 className="text-title-md mb-space-xs">No work chats yet</h2>
            <p className="text-caption-sm text-on-surface-variant max-w-[240px]">Move high-priority project channels or team conversations to Work from their info panel.</p>
          </div>
        ) : !loaded ? null : shown.length === 0 && !error && all.length === 0 ? (
          <div className="flex flex-col items-center text-center px-margin py-space-xl">
            <div className="relative w-28 h-28 rounded-full bg-primary-fixed/50 flex items-center justify-center mb-space-lg">
              <Icon name="forum" className="text-primary text-[56px]" />
              <span className="absolute -top-1 -right-2 w-10 h-10 rounded-full bg-primary-container text-on-primary flex items-center justify-center shadow-md"><Icon name="add_comment" className="text-[20px]" /></span>
            </div>
            <h2 className="text-title-lg mb-space-xs">No chats yet</h2>
            <p className="text-body-md text-on-surface-variant max-w-[280px] mb-space-lg">Start a direct conversation with someone or create a group to talk with your team.</p>
            <div className="w-full max-w-xs flex flex-col gap-space-sm">
              <Link href="/new" className="h-12 rounded-xl bg-primary text-on-primary text-name-md flex items-center justify-center gap-space-sm shadow-sm active:scale-[0.98]"><Icon name="chat" className="text-[20px]" />New chat</Link>
              <Link href="/new/group" className="h-12 rounded-xl bg-primary-fixed/60 text-primary text-name-md flex items-center justify-center gap-space-sm active:scale-[0.98]"><Icon name="group_add" className="text-[20px]" />New group</Link>
            </div>
            <span className="mt-space-lg inline-flex items-center gap-space-xs px-space-md py-1.5 rounded-full bg-surface-container text-caption-sm text-on-surface-variant"><Icon name="lock" className="text-[14px]" />End-to-end encrypted messaging</span>
          </div>
        ) : shown.length === 0 && !error ? (
          <Empty icon="chat" title="Nothing matches" />
        ) : (
          <ul className="flex flex-col md:gap-1 max-md:divide-y max-md:divide-surface-container">
            {shown.map((c) => <ConversationRow key={c.id} conversation={c} active={c.id === activeId} />)}
          </ul>
        )}
        {cursor && <button type="button" onClick={() => void loadConversations(true)} className="w-full py-space-md text-caption-sm-bold text-primary">Load more</button>}
        {loaded && filter === 'Work' && (
          <div className="sticky bottom-0 flex items-center justify-between px-space-lg py-space-sm bg-primary-fixed/40 text-caption-sm">
            <span className="flex items-center gap-space-sm"><span className="w-1.5 h-1.5 rounded-full bg-primary-container" />Filtered by <b>Work Space</b></span>
            <button type="button" onClick={() => setFilter('All')} className="text-primary text-caption-sm-bold">Reset</button>
          </div>
        )}
        {loaded && (
          <div className="flex flex-col items-center py-6 px-margin text-center">
            <span className="w-8 h-8 rounded-full bg-surface-container flex items-center justify-center mb-1.5 text-outline"><Icon name="lock" className="text-[18px]" /></span>
            <p className="text-caption-sm text-outline">Your chats are visible to their members only</p>
          </div>
        )}
      </div>
    </section>
  );
}

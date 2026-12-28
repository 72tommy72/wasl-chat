'use client';

import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { errorText } from '@/lib/api';
import { fetchConversation, loadMessages, loadOlder, markDelivered, markRead } from '@/lib/chat';
import { dayLabel, lastSeen, previewText, systemText } from '@/lib/format';
import { useNameOf } from '@/lib/hooks';
import { watchPresence } from '@/lib/realtime';
import { getState, useStore } from '@/lib/store';
import type { ChatMessage, ConversationDetail, SharedItem } from '@/lib/types';
import { Avatar, cx, Empty, ErrorNote, Icon, IconButton, Loading, toast } from '../ui';
import { Composer, type ComposerContext } from './composer';
import { ForwardDialog, MessageInfo, MessageMenu, ReportDialog } from './dialogs';
import { conversationName } from './list';
import { MediaViewer } from './media';
import { Bubble, type BubbleActions, type Tick } from './message';
import { startCall } from '@/lib/calls';
import { BlockedNote, InfoPanel, MediaPanel, PinsPanel, ScheduledPanel, SearchPanel, sharedAsMessage, ThreadPanel, type PanelName } from './panels';

function tickFor(m: ChatMessage, c: ConversationDetail, meId: string): Tick {
  const others = c.members.filter((x) => x.user.id !== meId && x.user.active);
  if (others.length === 0) return 'sent';
  if (others.every((x) => (x.lastReadSeq ?? 0) >= m.seq)) return 'read';
  if (others.every((x) => x.lastDeliveredSeq >= m.seq || (x.lastReadSeq ?? 0) >= m.seq)) return 'delivered';
  return 'sent';
}

/** "Omar, Sara, Youssef and 5 others" */
function memberLine(c: ConversationDetail, meId: string): string {
  const names = c.members.filter((m) => m.user.id !== meId).map((m) => m.user.displayName.split(' ')[0]!);
  if (names.length === 0) return 'Only you';
  const rest = names.length - 3;
  if (rest > 0) return `${names.slice(0, 3).join(', ')} and ${rest} ${rest === 1 ? 'other' : 'others'}`;
  return names.join(', ');
}

function Header({ conversation: c, onPanel }: { conversation: ConversationDetail; onPanel: (p: PanelName) => void }) {
  const me = useStore((s) => s.me)!;
  const presence = useStore((s) => (c.peer ? s.presence[c.peer.id] : undefined));
    const onlineCount = useStore((s) => c.members.filter((m) => m.user.id !== me.id && s.presence[m.user.id]?.online).length);
  const typing = useStore((s) => s.typing[c.id]);
  const blocked = useStore((s) => (c.peer ? !!s.blocked[c.peer.id] : false));
  const nameOf = useNameOf();
  const typists = Object.keys(typing ?? {});
  const group = c.type === 'GROUP';
  const status =
    typists.length > 0 ? (group ? `${nameOf(typists[0]!).split(' ')[0]} is typing…` : 'typing…')
    : group ? `${c.memberCount} members${onlineCount ? ` · ${onlineCount} online` : ''}`
    : blocked ? 'Blocked contact'
    : !c.peer?.active ? 'Account deleted'
    : lastSeen(presence?.online, presence?.lastSeenAt ?? c.peer.lastSeenAt);
  const live = typists.length > 0 || (!group && presence?.online && !blocked);
  return (
    <header className="shrink-0 h-16 px-gutter md:px-space-xl bg-surface/95 md:bg-surface-container-lowest/80 backdrop-blur-md flex items-center justify-between gap-space-sm shadow-[0_1px_4px_rgba(0,0,0,0.05)] z-10">
      <div className="flex items-center gap-space-xs md:gap-space-md min-w-0">
        <Link href="/conversations" aria-label="Back to chats" className="md:hidden w-10 h-11 flex items-center justify-center"><Icon name="arrow_back" className="text-[24px]" /></Link>
        <button type="button" onClick={() => onPanel('info')} className="flex items-center gap-space-md min-w-0 text-left">
          <Avatar name={conversationName(c)} url={group ? c.avatarUrl : c.peer?.avatarUrl} group={group} size={40} online={group ? onlineCount > 0 : !blocked && presence?.online} />
          <span className="flex flex-col min-w-0">
            <span className="flex items-center gap-space-sm min-w-0">
              <span className="text-name-md leading-tight truncate">{conversationName(c)}</span>
              {c.folder === 'WORK' && <span className="shrink-0 flex items-center gap-1 px-2 py-0.5 rounded-md bg-primary-fixed text-on-primary-fixed text-timestamp-xs"><Icon name="work" className="text-[12px]" />Work</span>}
            </span>
            <span aria-live="polite" className={cx('text-timestamp-xs font-medium truncate', live ? 'text-online' : 'text-on-surface-variant')}>{group && !live ? <><span className="md:hidden">{memberLine(c, me.id)}</span><span className="max-md:hidden">{status}</span></> : status}</span>
          </span>
        </button>
      </div>
      <div className="flex items-center">
        {!group && c.peer?.active && !blocked && (
          <>
            <IconButton icon="call" label="Voice call" onClick={() => void startCall(c.id, c.peer!.id, false)} />
            <IconButton icon="videocam" label="Video call" className="max-md:!hidden" onClick={() => void startCall(c.id, c.peer!.id, true)} />
          </>
        )}
        <IconButton icon="search" label="Search in conversation" onClick={() => onPanel('search')} />
        <IconButton icon="info" label={group ? 'Group info' : 'Contact info'} onClick={() => onPanel('info')} className="max-md:!hidden" />
        <IconButton icon="more_vert" label="More" onClick={() => onPanel('info')} className="md:!hidden" />
      </div>
    </header>
  );
}

function PinnedBanner({ conversationId, onOpen, onJump }: { conversationId: string; onOpen: () => void; onJump: (id: string) => void }) {
  const timeline = useStore((s) => s.timelines[conversationId]);
  const pinned = (timeline?.items ?? []).filter((m) => m.pinned && !m.deleted);
  const [index, setIndex] = useState(0);
  const [hidden, setHidden] = useState(false);
  const m = pinned[pinned.length - 1 - (index % Math.max(1, pinned.length))];
  if (!m || hidden) return null;
  return (
    <aside className="shrink-0 mx-margin md:mx-0 mt-space-sm md:mt-0 px-space-md md:px-space-lg py-space-sm rounded-xl md:rounded-none bg-surface-container-low md:bg-surface-container shadow-sm flex items-center justify-between gap-space-sm">
      <button type="button" onClick={() => { onJump(m.id); setIndex(index + 1); }} className="flex items-center gap-space-sm min-w-0 text-left">
        <span className="w-7 h-7 rounded-full bg-primary-fixed flex items-center justify-center text-on-primary-fixed-variant"><Icon name="push_pin" className="text-[16px]" /></span>
        <span className="flex flex-col min-w-0">
          <span className="flex items-center gap-space-xs"><span className="text-caption-sm-bold text-primary">Pinned message</span>{pinned.length > 1 && <span className="text-timestamp-xs px-1.5 rounded-full bg-secondary-fixed">{(index % pinned.length) + 1} of {pinned.length}</span>}</span>
          <span className="text-timestamp-xs text-on-surface-variant truncate">{previewText(m)}</span>
        </span>
      </button>
      <span className="flex">
        <IconButton icon="chevron_right" label="All pinned messages" onClick={onOpen} className="!w-8 !h-8" iconClass="text-[18px]" />
        <IconButton icon="close" label="Hide" onClick={() => setHidden(true)} className="!w-8 !h-8" iconClass="text-[16px]" />
      </span>
    </aside>
  );
}

export function ConversationView({ conversationId }: { conversationId: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const me = useStore((s) => s.me)!;
  const conversation = useStore((s) => s.details[conversationId]);
  const timeline = useStore((s) => s.timelines[conversationId]);
  const typing = useStore((s) => s.typing[conversationId]);
  const connected = useStore((s) => s.connected);
  const blocked = useStore((s) => (conversation?.peer ? !!s.blocked[conversation.peer.id] : false));
  const nameOf = useNameOf();

  const panel = params.get('panel') as PanelName | null;
  const threadId = params.get('thread');
  const wanted = params.get('message');

  const [error, setError] = useState<string>();
  const [missing, setMissing] = useState(false);
  const [context, setContext] = useState<ComposerContext>({});
  const [threadContext, setThreadContext] = useState<ComposerContext>({});
  const [menu, setMenu] = useState<ChatMessage>();
  const [forward, setForward] = useState<ChatMessage>();
  const [info, setInfo] = useState<ChatMessage>();
  const [report, setReport] = useState<ChatMessage | 'contact'>();
  const [viewer, setViewer] = useState<{ attachmentId: string; thread: boolean; messages?: ChatMessage[] }>();
  const [highlight, setHighlight] = useState<string>();
  const [atBottom, setAtBottom] = useState(true);

  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const keepFrom = useRef<number | null>(null);
  const loadingOlder = useRef(false);
  const unreadFrom = useRef<number | null>(null);

  const open = useCallback(async () => {
    setError(undefined);
    try {
      const before = getState().conversations[conversationId];
      if (before && before.unreadCount > 0) unreadFrom.current = before.lastReadSeq;
      const detail = await fetchConversation(conversationId);
      if (!detail) return setMissing(true);
      if (detail.unreadCount > 0) unreadFrom.current ??= detail.lastReadSeq;
      await loadMessages(conversationId);
    } catch (e) {
      setError(errorText(e));
    }
  }, [conversationId]);
  useEffect(() => { void open(); }, [open]);

  useEffect(() => {
    if (connected && conversation) void watchPresence(conversation.members.map((m) => m.user.id));
  }, [connected, conversation]);

  const navigate = useCallback((query: { panel?: PanelName; thread?: string }) => {
    const search = new URLSearchParams(query as Record<string, string>).toString();
    router.push(search ? `${pathname}?${search}` : pathname, { scroll: false });
  }, [pathname, router]);

  const items = timeline?.items ?? [];
  const last = items[items.length - 1];
  /** Opens pictures and videos from the shared-media lists (oldest first, like the timeline). */
  const openShared = useCallback((shared: SharedItem[], attachmentId: string) => {
    setViewer({ attachmentId, thread: false, messages: [...shared].reverse().map((item) => sharedAsMessage(item, conversationId)) });
  }, [conversationId]);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    if (keepFrom.current !== null) {
      element.scrollTop = element.scrollHeight - keepFrom.current;
      keepFrom.current = null;
    } else if (stick.current || last?.pending) {
      element.scrollTop = element.scrollHeight;
    }
  }, [items.length, last?.id, timeline?.loaded, typing, panel, threadId]);

  // Read receipts: only while the newest message is actually on screen.
  useEffect(() => {
    const newest = [...items].reverse().find((m) => !m.pending && !m.failed);
    const seq = Math.max(newest?.seq ?? 0, 0);
    if (!seq || !conversation) return;
    const check = () => {
      if (document.visibilityState === 'visible' && stick.current && scroller.current?.offsetParent) {
        void markRead(conversationId, Math.max(seq, getState().conversations[conversationId]?.lastSeq ?? 0));
      } else markDelivered(conversationId, seq);
    };
    check();
    document.addEventListener('visibilitychange', check);
    return () => document.removeEventListener('visibilitychange', check);
  }, [items, atBottom, conversationId, conversation?.unreadCount]); // eslint-disable-line react-hooks/exhaustive-deps

  const older = async () => {
    if (loadingOlder.current || !timeline?.hasMore || !scroller.current) return;
    loadingOlder.current = true;
    keepFrom.current = scroller.current.scrollHeight - scroller.current.scrollTop;
    try { await loadOlder(conversationId); } catch (e) { keepFrom.current = null; toast(errorText(e), 'error'); }
    loadingOlder.current = false;
  };

  const onScroll = () => {
    const element = scroller.current!;
    const bottom = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
    stick.current = bottom;
    setAtBottom(bottom);
    if (element.scrollTop < 120) void older();
  };

  /** Scrolls to a message, loading older pages until it is found. */
  const jump = useCallback(async (messageId: string) => {
    for (let page = 0; page < 20; page++) {
      const current = getState().timelines[conversationId];
      if (current?.items.some((m) => m.id === messageId) || !current?.hasMore) break;
      try { await loadOlder(conversationId); } catch { break; }
    }
    requestAnimationFrame(() => {
      const element = document.getElementById(`message-${messageId}`);
      if (!element) return toast('That message is in a thread or no longer available', 'info');
      stick.current = false;
      element.scrollIntoView({ block: 'center', behavior: 'smooth' });
      setHighlight(messageId);
      setTimeout(() => setHighlight(undefined), 2500);
    });
  }, [conversationId]);

  useEffect(() => {
    if (wanted && timeline?.loaded) void jump(wanted);
  }, [wanted, timeline?.loaded, jump]);

  if (missing || (timeline === undefined && !conversation && error)) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-margin">
        {missing ? <Empty icon="chat_error" title="Conversation not found" action={<Link href="/conversations" className="text-caption-sm-bold text-primary">Back to chats</Link>} /> : <ErrorNote error={error!} onRetry={open} />}
      </div>
    );
  }
  if (!conversation) return <Loading className="flex-1" />;

  const group = conversation.type === 'GROUP';
  const cannotPost = !group && (blocked || !conversation.peer?.active);
  const closePanel = () => navigate({});
  const onJump = (id: string) => { if (window.innerWidth < 1280 || threadId) closePanel(); setTimeout(() => void jump(id), 50); };

  const actions: BubbleActions = {
    onMenu: setMenu,
    onReply: cannotPost ? undefined : (m) => setContext({ replyTo: m }),
    onThread: group ? (m) => navigate({ thread: m.threadRootId ?? m.id }) : undefined,
    onOpenMedia: (m, attachmentId) => setViewer({ attachmentId, thread: !!m.threadRootId }),
    onJump: (id) => void jump(id),
  };
  const threadActions: BubbleActions = { ...actions, onReply: cannotPost ? undefined : (m) => setThreadContext({ replyTo: m }) };
  const inThread = !!menu?.threadRootId;
  const typists = Object.keys(typing ?? {});
  const readOnly = cannotPost ? <BlockedNote conversation={conversation} onReport={() => setReport('contact')} /> : undefined;
  const side = threadId || panel;

  return (
    <>
      <section aria-label={conversationName(conversation)} className={cx('flex-1 min-w-0 min-h-0 flex-col bg-surface-container-low md:bg-surface-bright', side ? 'hidden xl:flex' : 'flex')}>
        <Header conversation={conversation} onPanel={(p) => navigate({ panel: p })} />
        <PinnedBanner conversationId={conversationId} onOpen={() => navigate({ panel: 'pins' })} onJump={(id) => void jump(id)} />
        <div className="relative flex-1 min-h-0">
          <div ref={scroller} onScroll={onScroll} className="absolute inset-0 overflow-y-auto px-margin md:px-space-xl py-space-lg flex flex-col gap-space-md [overflow-anchor:none]">
            {timeline?.hasMore && <button type="button" onClick={() => void older()} className="self-center text-caption-sm-bold text-primary py-1">Load earlier messages</button>}
            {!timeline?.loaded && <Loading />}
            {timeline?.error && <ErrorNote error={timeline.error} onRetry={() => void loadMessages(conversationId)} />}
            {timeline?.loaded && items.length === 0 && !timeline.error && <div className="m-auto"><Empty icon="waving_hand" title="Say hello" text="Messages you send appear here." /></div>}
            {items.map((m, i) => {
              const previous = items[i - 1];
              const newDay = !previous || new Date(previous.createdAt).toDateString() !== new Date(m.createdAt).toDateString();
              const firstUnread = unreadFrom.current !== null && m.senderId !== me.id && m.seq > unreadFrom.current && (!previous || previous.seq <= unreadFrom.current);
              const grouped = !newDay && !firstUnread && previous?.type !== 'SYSTEM' && previous?.senderId === m.senderId && Date.parse(m.createdAt) - Date.parse(previous.createdAt) < 120_000;
              return (
                <Fragment key={m.clientMessageId && m.senderId === me.id ? m.clientMessageId : m.id}>
                  {newDay && <div className="flex justify-center my-space-xs"><span className="px-space-md py-1 rounded-full bg-surface-container-high/60 text-on-surface-variant text-timestamp-xs font-medium shadow-sm">{dayLabel(m.createdAt)}</span></div>}
                  {firstUnread && <div className="flex items-center gap-space-sm text-timestamp-xs text-primary font-semibold"><span className="h-px flex-1 bg-primary-fixed-dim" />New messages<span className="h-px flex-1 bg-primary-fixed-dim" /></div>}
                  {m.type === 'SYSTEM' ? (
                    <div id={`message-${m.id}`} className="flex justify-center">
                      <span className="px-space-md py-1 rounded-full bg-surface-container-high text-on-surface-variant text-timestamp-xs flex items-center gap-1.5 shadow-sm text-center">
                        <Icon name={m.systemEvent?.event === 'disappearing_messages_changed' ? 'timer' : m.systemEvent?.event === 'members_added' ? 'person_add' : 'info'} className="text-[14px]" />
                        {systemText(m.systemEvent, m.senderId, (id) => nameOf(id))}
                      </span>
                    </div>
                  ) : (
                    <Bubble message={m} group={group} grouped={grouped} actions={actions} highlighted={highlight === m.id}
                      tick={m.senderId === me.id ? tickFor(m, conversation, me.id) : undefined} />
                  )}
                </Fragment>
              );
            })}
            {typists.length > 0 && (
              <div className="flex flex-col items-start gap-1">
                <div className="bg-surface-container-lowest md:bg-surface-container-high px-4 py-3 rounded-[18px] rounded-bl-[4px] shadow-sm flex items-center gap-1.5">
                  {[0, 200, 400].map((d) => <span key={d} className="w-2 h-2 rounded-full bg-outline animate-bounce" style={{ animationDelay: `${d}ms` }} />)}
                </div>
                <span className="text-timestamp-xs text-outline px-1.5">{typists.map((id) => nameOf(id).split(' ')[0]).join(', ')} {typists.length > 1 ? 'are' : 'is'} typing...</span>
              </div>
            )}
          </div>
          {!atBottom && (
            <button type="button" aria-label="Scroll to the newest message" onClick={() => { stick.current = true; scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' }); }}
              className="absolute bottom-3 right-4 w-10 h-10 rounded-full bg-surface-container-lowest shadow-md text-primary flex items-center justify-center">
              <Icon name="keyboard_arrow_down" className="text-[24px]" />
            </button>
          )}
        </div>
        {readOnly ?? <Composer conversation={conversation} context={context} onClearContext={() => setContext({})} placeholder={`Message ${conversationName(conversation)}...`} />}
      </section>

      {threadId ? (
        <ThreadPanel conversation={conversation} rootId={threadId} onClose={closePanel} actions={threadActions} context={threadContext} onClearContext={() => setThreadContext({})} readOnly={readOnly} />
      ) : panel === 'info' ? (
        <InfoPanel conversation={conversation} onClose={closePanel} onPanel={(p) => navigate({ panel: p })} onOpenShared={openShared} />
      ) : panel === 'media' ? (
        <MediaPanel conversation={conversation} onClose={() => navigate({ panel: 'info' })} onOpen={openShared} />
      ) : panel === 'pins' ? (
        <PinsPanel conversation={conversation} onClose={closePanel} onJump={onJump} />
      ) : panel === 'scheduled' ? (
        <ScheduledPanel conversation={conversation} onClose={closePanel} />
      ) : panel === 'search' ? (
        <SearchPanel conversation={conversation} onClose={closePanel} onJump={onJump} />
      ) : null}

      {menu && (
        <MessageMenu message={menu} conversation={conversation} onClose={() => setMenu(undefined)}
          handlers={{
            onReply: cannotPost ? undefined : (m) => (m.threadRootId ? setThreadContext({ replyTo: m }) : setContext({ replyTo: m })),
            onThread: group && !inThread ? (m) => navigate({ thread: m.id }) : undefined,
            onEdit: (m) => (m.threadRootId ? setThreadContext({ editing: m }) : setContext({ editing: m })),
            onForward: setForward, onInfo: setInfo, onReport: setReport,
          }} />
      )}
      {forward && <ForwardDialog message={forward} onClose={() => setForward(undefined)} />}
      {info && <MessageInfo message={info} conversation={conversation} onClose={() => setInfo(undefined)} />}
      {report && (
        <ReportDialog onClose={() => setReport(undefined)}
          target={report === 'contact' ? { userId: conversation.peer!.id } : { messageId: report.id }}
          messagePreview={report === 'contact' ? undefined : previewText(report)}
          user={report === 'contact' ? conversation.peer : getState().users[report.senderId]} />
      )}
      {viewer && (
        <MediaViewer messages={viewer.messages ?? (viewer.thread && threadId ? (getState().threads[threadId] ?? []) : items)} start={viewer.attachmentId} onClose={() => setViewer(undefined)}
          onReply={viewer.messages ? undefined : actions.onReply} onForward={setForward} />
      )}
    </>
  );
}

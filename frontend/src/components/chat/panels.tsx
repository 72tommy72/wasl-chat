'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import { api, errorText } from '@/lib/api';
import {
  applyDetail, fetchConversation, forgetConversation, loadMessages, loadThread, patchConversation, setBlocked, setPinned, startDirect,
} from '@/lib/chat';
import { assetUrl } from '@/lib/config';
import { clock, dateTime, duration, fileSize, isMuted, lastSeen, previewText, shortDate, ttlLabel, whenLabel } from '@/lib/format';
import { useAsync, useDebounced, useNameOf } from '@/lib/hooks';
import { useStore } from '@/lib/store';
import type {
  ChatMessage, ConversationDetail, Member, Message, Page, PublicUser, ScheduledMessage, SharedItem,
} from '@/lib/types';
import { PhotoPicker } from '../photo';
import { ResizeHandle, useColumnWidth } from '../resize';
import {
  attempt, Avatar, Button, Card, Confirm, cx, Empty, ErrorNote, Field, Icon, IconButton, Loading, Modal, Row, SectionTitle, toast,
} from '../ui';
import { Composer, type ComposerContext } from './composer';
import { conversationName } from './list';
import { MuteDialog, ReportDialog, ScheduleDialog, TimerDialog } from './dialogs';
import { Bubble, RichText, type BubbleActions } from './message';
import { PeoplePicker, PersonLine } from './people';

export type PanelName = 'info' | 'pins' | 'scheduled' | 'search' | 'media';

/** Right-hand column on wide screens; takes the whole chat area below that. */
export function Panel({ title, subtitle, onClose, children, footer }: { title: string; subtitle?: string; onClose: () => void; children: ReactNode; footer?: ReactNode }) {
  const panel = useColumnWidth('panel', 360, 280, 640);
  return (
    <aside aria-label={title} style={{ '--panel-w': `${panel.width}px` } as CSSProperties} className="relative flex-1 xl:flex-none xl:w-[var(--panel-w)] min-w-0 min-h-0 flex flex-col bg-surface xl:shadow-[-1px_0_0_0_rgba(79,70,229,0.08)]">
      <header className="shrink-0 h-16 px-space-md flex items-center gap-space-sm bg-surface-container-lowest shadow-[0_1px_4px_rgba(0,0,0,0.03)]">
        <IconButton icon="arrow_back" label="Back to chat" onClick={onClose} className="xl:hidden" />
        <div className="flex-1 min-w-0 xl:pl-space-sm">
          <h2 className="text-title-md truncate">{title}</h2>
          {subtitle && <p className="text-timestamp-xs text-on-surface-variant truncate">{subtitle}</p>}
        </div>
        <IconButton icon="close" label="Close" onClick={onClose} className="max-xl:!hidden" />
      </header>
      <div className="flex-1 min-h-0 overflow-y-auto">{children}</div>
      {footer}
      <ResizeHandle edge="left" width={panel.width} onChange={panel.set} onReset={panel.reset} label="Resize panel" className="max-xl:!hidden" />
    </aside>
  );
}

function QuickAction({ icon, label, onClick }: { icon: string; label: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="flex flex-col items-center gap-1.5">
      <span className="w-12 h-12 rounded-full bg-surface-container-high flex items-center justify-center text-primary shadow-sm"><Icon name={icon} className="text-[22px]" /></span>
      <span className="text-caption-sm text-on-surface-variant font-medium">{label}</span>
    </button>
  );
}

/** A shared file as a message the viewer and the forward dialog can work with. */
export function sharedAsMessage(item: SharedItem, conversationId: string): ChatMessage {
  const { messageId, messageSeq, senderId, sentAt, ...attachment } = item;
  return {
    id: messageId, conversationId, seq: messageSeq, senderId, type: 'TEXT', content: null, systemEvent: null,
    clientMessageId: null, replyTo: null, forwarded: false, threadRootId: null, alsoInChannel: false, threadReplyCount: 0, lastThreadReplyAt: null,
    attachments: [attachment], reactions: [], mentions: [], pinned: false, editedAt: null, deleted: false, deletedAt: null,
    expiresAt: null, createdAt: sentAt,
  };
}

/** Pages of what has been shared in a conversation, loaded as the list is scrolled. */
function useShared(conversationId: string, kinds: string, pageSize: number) {
  const lastSeq = useStore((s) => s.conversations[conversationId]?.lastSeq);
  const [items, setItems] = useState<SharedItem[]>();
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const load = async (cursor?: string) => {
    setLoading(true);
    try {
      const page = await api<Page<SharedItem>>(`/conversations/${conversationId}/attachments`, { query: { kind: kinds, limit: pageSize, cursor } });
      setItems((old) => (cursor && old ? [...old, ...page.data] : page.data));
      setNext(page.page.nextCursor);
      setError(undefined);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [conversationId, kinds, lastSeq]);
  return { items, error, loading, more: next ? () => void load(next) : undefined, reload: () => void load() };
}

function SharedMedia({ conversationId, onOpen, onAll }: { conversationId: string; onOpen: (items: SharedItem[], id: string) => void; onAll: () => void }) {
  const { items } = useShared(conversationId, 'IMAGE,VIDEO', 6);
  if (!items?.length) return null;
  return (
    <section className="flex flex-col gap-space-sm">
      <SectionTitle aside={<button type="button" onClick={onAll} className="text-primary">See all</button>}>Shared media</SectionTitle>
      <div className="grid grid-cols-3 gap-space-xs">
        {items.map((a) => (
          <button key={a.id} type="button" onClick={() => onOpen(items, a.id)} className="aspect-square rounded-xl overflow-hidden bg-surface-container-high shadow-sm flex items-center justify-center text-primary">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            {a.thumbnailUrl || a.kind === 'IMAGE' ? <img src={assetUrl(a.thumbnailUrl ?? a.url)!} alt={a.fileName} className="w-full h-full object-cover" /> : <Icon name="movie" className="text-[28px]" />}
          </button>
        ))}
      </div>
    </section>
  );
}

const MONTH = new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric' });
const TABS = [
  { id: 'media', label: 'Media', icon: 'photo_library', kinds: 'IMAGE,VIDEO' },
  { id: 'files', label: 'Files', icon: 'description', kinds: 'FILE' },
  { id: 'voice', label: 'Voice', icon: 'graphic_eq', kinds: 'AUDIO' },
] as const;

/** Everything shared in the chat, grouped by month: media, files, and voice messages. */
export function MediaPanel({ conversation: c, onClose, onOpen }: { conversation: ConversationDetail; onClose: () => void; onOpen: (items: SharedItem[], id: string) => void }) {
  const [tab, setTab] = useState<(typeof TABS)[number]['id']>('media');
  const current = TABS.find((t) => t.id === tab)!;
  const { items, error, loading, more, reload } = useShared(c.id, current.kinds, 30);
  const nameOf = useNameOf();
  const groups = useMemo(() => {
    const out: { month: string; items: SharedItem[] }[] = [];
    for (const item of items ?? []) {
      const month = MONTH.format(new Date(item.sentAt));
      const last = out[out.length - 1];
      if (last?.month === month) last.items.push(item);
      else out.push({ month, items: [item] });
    }
    return out;
  }, [items]);
  return (
    <Panel title="Media, files and links" onClose={onClose}>
      <div className="px-margin pb-space-xl pt-space-md flex flex-col gap-space-lg">
        <div role="tablist" aria-label="Shared content categories" className="flex items-center p-space-xs bg-surface-container-low rounded-xl gap-space-xs">
          {TABS.map((t) => (
            <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}
              className={cx('flex-1 h-11 rounded-lg text-caption-sm-bold transition-all flex items-center justify-center gap-space-xs', tab === t.id ? 'bg-primary-container text-on-primary shadow-sm' : 'text-on-surface-variant')}>
              <Icon name={t.icon} className="text-[18px]" /><span>{t.label}</span>
            </button>
          ))}
        </div>
        {error && <ErrorNote error={error} onRetry={reload} />}
        {loading && !items && (
          <div aria-label="Loading" className="flex flex-col gap-space-sm animate-pulse">
            <span className="h-5 w-32 rounded-full bg-surface-container" />
            <div className="grid grid-cols-3 gap-space-xs">{Array.from({ length: 6 }, (_, i) => <span key={i} className="aspect-square rounded-xl bg-surface-container" />)}</div>
          </div>
        )}
        {items?.length === 0 && (
          <div className="flex flex-col items-center text-center gap-space-sm py-space-xl px-margin rounded-xl bg-surface-container-low">
            <span className="w-16 h-16 rounded-full bg-primary-fixed text-primary-container flex items-center justify-center"><Icon name={tab === 'media' ? 'image' : tab === 'files' ? 'description' : 'graphic_eq'} className="text-[30px]" /></span>
            <span className="text-title-md text-on-surface">{tab === 'media' ? 'No media shared yet' : tab === 'files' ? 'No files shared yet' : 'No voice messages yet'}</span>
            <p className="text-body-md text-on-surface-variant">{tab === 'voice' ? 'Voice messages you exchange in this chat will appear here.' : 'Photos, videos, and files you exchange in this chat will appear here.'}</p>
          </div>
        )}
        {groups.map((group) => (
          <section key={group.month} className="flex flex-col gap-space-sm">
            <div className="flex items-center justify-between">
              <h3 className="text-name-md text-on-surface">{group.month}</h3>
              <span className="text-timestamp-xs text-on-surface-variant">{group.items.length} {group.items.length === 1 ? 'item' : 'items'}</span>
            </div>
            {tab === 'media' ? (
              <div className="grid grid-cols-3 gap-space-xs">
                {group.items.map((a) => (
                  <button key={a.id} type="button" aria-label={a.fileName} onClick={() => onOpen(items!, a.id)} className="relative aspect-square rounded-xl overflow-hidden bg-surface-container flex items-center justify-center text-primary">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    {a.thumbnailUrl || a.kind === 'IMAGE' ? <img src={assetUrl(a.thumbnailUrl ?? a.url)!} alt="" className="w-full h-full object-cover" /> : <Icon name="movie" className="text-[28px]" />}
                    {a.kind === 'VIDEO' && (
                      <span className="absolute bottom-1.5 right-1.5 px-1.5 py-0.5 rounded-full bg-on-surface/75 backdrop-blur-sm text-on-primary text-timestamp-xs flex items-center gap-0.5">
                        <Icon name="play_arrow" fill className="text-[12px]" />{duration(a.durationMs)}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            ) : (
              <ul className="flex flex-col gap-space-xs">
                {group.items.map((a) => (
                  <li key={a.id}>
                    <a href={assetUrl(a.url)!} target="_blank" rel="noreferrer" download={a.fileName} className="p-space-sm rounded-xl bg-surface-container-lowest shadow-sm flex items-center gap-space-md hover:bg-surface-container-low">
                      <span className="w-11 h-11 rounded-lg bg-primary-fixed text-on-primary-fixed flex items-center justify-center shrink-0"><Icon name={a.kind === 'AUDIO' ? 'graphic_eq' : 'description'} className="text-[22px]" /></span>
                      <span className="flex-1 min-w-0 flex flex-col">
                        <span className="text-name-md truncate">{a.fileName}</span>
                        <span className="text-timestamp-xs text-on-surface-variant truncate">{a.kind === 'AUDIO' ? `${duration(a.durationMs)} · ` : `${fileSize(a.sizeBytes)} · `}{nameOf(a.senderId)} · {shortDate(a.sentAt)}</span>
                      </span>
                      <Icon name="download" className="text-[20px] text-on-surface-variant" />
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ))}
        {more && <Button variant="soft" busy={loading} onClick={more}>Load more</Button>}
      </div>
    </Panel>
  );
}

function EditGroup({ conversation: c, onClose }: { conversation: ConversationDetail; onClose: () => void }) {
  const [title, setTitle] = useState(c.title ?? '');
  const [description, setDescription] = useState(c.description ?? '');
  const [busy, setBusy] = useState(false);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      const body = {
        ...(title.trim() !== c.title ? { title: title.trim() } : {}),
        ...(description.trim() !== (c.description ?? '') ? { description: description.trim() } : {}),
      };
      if (Object.keys(body).length) applyDetail(await api<ConversationDetail>(`/conversations/${c.id}`, { method: 'PATCH', body }));
      onClose();
    } catch (e) {
      toast(errorText(e), 'error');
      setBusy(false);
    }
  };
  return (
    <Modal title="Edit Group" icon="edit" onClose={onClose}>
      <form onSubmit={save} className="flex flex-col gap-space-md pb-space-md">
        <PhotoPicker group name={c.title ?? 'Group'} url={c.avatarUrl} path={`/conversations/${c.id}/avatar`} onChange={(avatarUrl) => patchConversation(c.id, { avatarUrl })} />
        <Field label="Group name" required maxLength={100} value={title} onChange={(e) => setTitle(e.target.value)} />
        <label className="flex flex-col gap-space-xs">
          <span className="flex justify-between"><span className="text-caption-sm-bold">Description (optional)</span><span className="text-timestamp-xs text-on-surface-variant">{description.length}/500</span></span>
          <textarea rows={3} maxLength={500} value={description} onChange={(e) => setDescription(e.target.value)} className="rounded-xl bg-surface-container-low p-space-md resize-none focus:outline-none focus:ring-2 focus:ring-primary/20" />
        </label>
        <Button type="submit" busy={busy} disabled={!title.trim()}>Save</Button>
      </form>
    </Modal>
  );
}

function AddMembers({ conversation: c, onClose }: { conversation: ConversationDetail; onClose: () => void }) {
  const [selected, setSelected] = useState<PublicUser[]>([]);
  const [busy, setBusy] = useState(false);
  const room = Math.min(100, 256 - c.memberCount);
  const add = async () => {
    setBusy(true);
    try {
      applyDetail(await api<ConversationDetail>(`/conversations/${c.id}/members`, { method: 'POST', body: { userIds: selected.map((u) => u.id) } }));
      toast('Members added');
      onClose();
    } catch (e) {
      toast(errorText(e), 'error');
      setBusy(false);
    }
  };
  return (
    <Modal title="Add Members" icon="person_add" onClose={onClose} footer={<Button busy={busy} disabled={!selected.length} onClick={add}>Add {selected.length || ''}</Button>}>
      <PeoplePicker selected={selected} max={room} exclude={c.members.map((m) => m.user.id)}
        onToggle={(u) => setSelected((s) => (s.some((x) => x.id === u.id) ? s.filter((x) => x.id !== u.id) : [...s, u]))} />
    </Modal>
  );
}

function MemberOptions({ conversation: c, member, onClose }: { conversation: ConversationDetail; member: Member; onClose: () => void }) {
  const router = useRouter();
  const [confirm, setConfirm] = useState<'remove' | 'owner' | null>(null);
  const { user, role } = member;
  const first = user.displayName.split(' ')[0];
  const owner = c.myRole === 'OWNER';
  const canRemove = role !== 'OWNER' && (owner || (c.myRole === 'ADMIN' && role === 'MEMBER'));
  const base = `/conversations/${c.id}`;
  const refresh = () => fetchConversation(c.id);
  if (confirm) {
    return (
      <Confirm danger={confirm === 'remove'} onClose={onClose}
        title={confirm === 'remove' ? `Remove ${first}?` : `Make ${first} the owner?`}
        text={confirm === 'remove' ? `${user.displayName} will no longer receive messages from this group.` : 'You’ll become an admin. Only the new owner can give ownership back.'}
        action={confirm === 'remove' ? 'Remove' : 'Transfer'}
        onConfirm={async () => {
          if (confirm === 'remove') await api(`${base}/members/${user.id}`, { method: 'DELETE' });
          else await api(`${base}/transfer-ownership`, { method: 'POST', body: { userId: user.id } });
          await refresh();
        }} />
    );
  }
  return (
    <Modal title="Member Options" onClose={onClose}>
      <div className="rounded-xl bg-surface-container-low px-space-sm mb-space-sm"><PersonLine user={user} subtitle={`@${user.username} · ${role.toLowerCase()}`} /></div>
      <Card className="!shadow-none mb-space-md">
        <Row icon="chat_bubble" title={`Message ${first}`} onClick={() => attempt(startDirect(user.id).then((d) => { onClose(); router.push(`/conversations/${d.id}`); }))} />
        <Row icon="person" title="View profile" href={`/users/${user.id}`} />
        {owner && role !== 'OWNER' && (
          <>
            <Row icon={role === 'ADMIN' ? 'remove_moderator' : 'add_moderator'} title={role === 'ADMIN' ? 'Remove as admin' : 'Make admin'}
              onClick={() => attempt(api(`${base}/members/${user.id}`, { method: 'PATCH', body: { role: role === 'ADMIN' ? 'MEMBER' : 'ADMIN' } }).then(refresh).then(onClose))} />
            <Row icon="stars" title="Make group owner" subtitle="You’ll become an admin" onClick={() => setConfirm('owner')} />
          </>
        )}
        {canRemove && <Row icon="person_remove" danger title="Remove from group" onClick={() => setConfirm('remove')} />}
      </Card>
    </Modal>
  );
}

export function InfoPanel({
  conversation: c, onClose, onPanel, onOpenShared,
}: {
  conversation: ConversationDetail; onClose: () => void; onPanel: (p: PanelName) => void;
  onOpenShared: (items: SharedItem[], attachmentId: string) => void;
}) {
  const router = useRouter();
  const [dialog, setDialog] = useState<'mute' | 'timer' | 'edit' | 'add' | 'clear' | 'block' | 'leave' | 'report' | null>(null);
  const [member, setMember] = useState<Member>();
  const meId = useStore((s) => s.me?.id);
  const presence = useStore((s) => s.presence);
  const pinTick = useStore((s) => s.pinTick);
  const blocked = useStore((s) => (c.peer ? !!s.blocked[c.peer.id] : false));
  const counts = useAsync(async () => {
    const [pins, scheduled] = await Promise.all([
      api<Message[]>(`/conversations/${c.id}/pins`),
      api<ScheduledMessage[]>('/scheduled-messages', { query: { conversationId: c.id } }),
    ]);
    return { pins: pins.length, scheduled: scheduled.filter((s) => s.status === 'PENDING').length };
  }, [c.id, pinTick, dialog]);
  const group = c.type === 'GROUP';
  const admin = c.myRole !== 'MEMBER';
  const peer = c.peer;
  const name = group ? (c.title ?? 'Group') : (peer?.displayName ?? 'Deleted account');
  const first = name.split(' ')[0];
  const close = () => setDialog(null);
  const ranks = { OWNER: 0, ADMIN: 1, MEMBER: 2 };
  const members = [...c.members].sort((a, b) => ranks[a.role] - ranks[b.role] || a.user.displayName.localeCompare(b.user.displayName));

  const timerRow = (
    <Row icon="timer" title="Disappearing messages" value={ttlLabel(c.messageTtlSeconds)} chevron={!group || admin}
      onClick={() => { if (!group || admin) setDialog('timer'); else toast('Only group admins can change this', 'info'); }} />
  );

  return (
    <Panel title={group ? 'Group Info' : 'Contact Info'} onClose={onClose}>
      <div className="flex flex-col items-center px-margin pt-space-lg pb-space-lg text-center">
        <div className="relative mb-space-md">
          <Avatar name={name} url={group ? c.avatarUrl : peer?.avatarUrl} group={group} size={88} online={peer ? presence[peer.id]?.online : false} ring="ring-surface" />
          {group && admin && <button type="button" aria-label="Edit group" onClick={() => setDialog('edit')} className="absolute bottom-0 right-0 w-8 h-8 rounded-full bg-primary-container text-on-primary flex items-center justify-center ring-2 ring-surface"><Icon name="edit" className="text-[16px]" /></button>}
        </div>
        <h3 className="text-title-lg">{name}</h3>
        <span className="text-caption-sm text-secondary mt-0.5">{group ? `Group · ${c.memberCount} members` : peer && `@${peer.username}`}</span>
        {peer?.active && !blocked && <span className="mt-1.5 px-3 py-1 rounded-full bg-surface-container-low text-timestamp-xs text-on-surface-variant font-medium">{lastSeen(presence[peer.id]?.online, presence[peer.id]?.lastSeenAt ?? peer.lastSeenAt)}</span>}
        {group && c.description && <p className="mt-space-xs max-w-xs text-body-md text-on-surface-variant break-words whitespace-pre-wrap">{c.description}</p>}
        {!group && peer?.bio && <p className="mt-space-lg w-full max-w-[320px] px-4 py-2.5 rounded-xl bg-surface-container-low shadow-sm break-words whitespace-pre-wrap">{peer.bio}</p>}
        <div className="flex items-center justify-center gap-8 mt-space-lg">
          <QuickAction icon="search" label="Search" onClick={() => onPanel('search')} />
          <QuickAction icon={isMuted(c.mutedUntil) ? 'notifications_off' : 'notifications'} label="Mute" onClick={() => setDialog('mute')} />
          {group && admin && <QuickAction icon="person_add" label="Add" onClick={() => setDialog('add')} />}
          {peer && <QuickAction icon="person" label="Profile" onClick={() => router.push(`/users/${peer.id}`)} />}
        </div>
      </div>
      <div className="px-margin pb-space-xl flex flex-col gap-space-lg">
        <Card>
          {group && timerRow}
          <Row icon="star" title="Starred messages" href="/starred" />
          <Row icon="push_pin" title="Pinned messages" value={counts.data?.pins || undefined} onClick={() => onPanel('pins')} />
          <Row icon="schedule_send" title="Scheduled messages" value={counts.data?.scheduled || undefined} onClick={() => onPanel('scheduled')} />
          {!group && timerRow}
          <Row icon="work" title="Work folder" subtitle={c.folder ? 'In your Work chats' : 'Only you see this'} value={c.folder ? 'Added' : undefined}
            onClick={() => void attempt((async () => { const folder = c.folder ? null : 'WORK'; await api(`/conversations/${c.id}/folder`, { method: 'PUT', body: { folder } }); patchConversation(c.id, { folder }); })(), c.folder ? 'Removed from Work' : 'Added to Work')} />
          {!group && <Row icon="notifications_active" title="Notifications" value={isMuted(c.mutedUntil) ? 'Off' : 'On'} onClick={() => setDialog('mute')} />}
        </Card>
        <SharedMedia conversationId={c.id} onOpen={onOpenShared} onAll={() => onPanel('media')} />
        {group && (
          <section className="flex flex-col gap-space-sm">
            <h3 className="px-space-xs text-title-md">{c.memberCount} members</h3>
            <Card>
              {admin && (
                <button type="button" onClick={() => setDialog('add')} className="flex items-center gap-space-md px-space-md min-h-14 text-primary-container text-name-md">
                  <span className="w-11 h-11 rounded-full bg-surface-container flex items-center justify-center"><Icon name="add" className="text-[22px]" /></span>Add members
                </button>
              )}
              {members.map((m) => (
                <button key={m.user.id} type="button" className="px-space-sm hover:bg-surface-container-low" onClick={() => (m.user.id === meId ? router.push('/settings/profile') : setMember(m))}>
                  <PersonLine user={m.user} subtitle={m.user.id === meId ? 'You' : (m.user.bio || `@${m.user.username}`)}
                    trailing={m.role !== 'MEMBER' && <span className={cx('px-2 py-0.5 rounded-full text-timestamp-xs font-semibold', m.role === 'OWNER' ? 'bg-primary-fixed text-primary' : 'bg-surface-container-high text-on-surface-variant')}>{m.role === 'OWNER' ? 'Owner' : 'Admin'}</span>} />
                </button>
              ))}
            </Card>
          </section>
        )}
        <Card>
          <Row icon="delete_sweep" danger title="Clear chat" onClick={() => setDialog('clear')} />
          {peer?.active && <Row icon="block" danger title={blocked ? `Unblock ${first}` : `Block ${first}`} onClick={() => (blocked ? attempt(setBlocked(peer, false), `${first} unblocked`) : setDialog('block'))} />}
          {group && <Row icon="logout" danger title="Leave group" onClick={() => setDialog('leave')} />}
          <Row icon="report" danger title={group ? 'Report group' : `Report ${first}`} onClick={() => setDialog('report')} />
        </Card>
      </div>
      {dialog === 'mute' && <MuteDialog conversation={c} onClose={close} />}
      {dialog === 'timer' && <TimerDialog conversation={c} onClose={close} />}
      {dialog === 'edit' && <EditGroup conversation={c} onClose={close} />}
      {dialog === 'add' && <AddMembers conversation={c} onClose={close} />}
      {dialog === 'report' && <ReportDialog target={group || !peer ? { conversationId: c.id } : { userId: peer.id }} user={peer} onClose={close} />}
      {dialog === 'clear' && (
        <Confirm danger icon="cleaning_services" title="Clear chat history?" text="All messages, photos, and voice notes in this conversation will be erased from your device." action="Clear chat" onClose={close}
          onConfirm={async () => { await api(`/conversations/${c.id}/clear`, { method: 'POST' }); await fetchConversation(c.id); await loadMessages(c.id); }} />
      )}
      {dialog === 'block' && peer && (
        <Confirm danger icon="block" title={`Block ${peer.displayName}?`} text="Blocked contacts cannot send you messages, make calls, or see your stories. They won't be notified." action="Block" onClose={close} onConfirm={() => setBlocked(peer, true)} />
      )}
      {dialog === 'leave' && (
        <Confirm danger icon="logout" title={`Leave ${c.title ?? 'group'}?`} action="Leave group" onClose={close}
          text={c.myRole === 'OWNER' && c.memberCount > 1 ? 'You are the owner: ownership passes to another member. You will stop receiving messages.' : 'You will stop receiving messages from this group.'}
          onConfirm={async () => { await api(`/conversations/${c.id}/leave`, { method: 'POST' }); router.replace('/conversations'); forgetConversation(c.id); }} />
      )}
      {member && <MemberOptions conversation={c} member={member} onClose={() => setMember(undefined)} />}
    </Panel>
  );
}

export function PinsPanel({ conversation: c, onClose, onJump }: { conversation: ConversationDetail; onClose: () => void; onJump: (id: string) => void }) {
  const pinTick = useStore((s) => s.pinTick);
  const { data, error, loading, reload } = useAsync(() => api<Message[]>(`/conversations/${c.id}/pins`), [c.id, pinTick]);
  const nameOf = useNameOf();
  const users = useStore((s) => s.users);
  const canPin = c.type === 'DIRECT' || c.myRole !== 'MEMBER';
  return (
    <Panel title="Pinned Messages" subtitle={data ? `${data.length} active ${data.length === 1 ? 'pin' : 'pins'}` : undefined} onClose={onClose}>
      <div className="p-margin flex flex-col gap-space-md">
        {error && <ErrorNote error={error} onRetry={reload} />}
        {loading && !data && <Loading />}
        {data?.length === 0 && <Empty icon="push_pin" title="No pinned messages" text="Pin a message to keep it handy." />}
        {data?.map((m) => (
          <article key={m.id} className="rounded-xl bg-surface-container-lowest shadow-sm p-space-md flex flex-col gap-space-sm">
            <header className="flex items-center gap-space-sm">
              <Avatar name={nameOf(m.senderId)} url={users[m.senderId]?.avatarUrl} size={32} />
              <div className="flex-1 min-w-0 flex flex-col"><span className="text-caption-sm-bold truncate">{nameOf(m.senderId)}</span><span className="text-timestamp-xs text-on-surface-variant">{whenLabel(m.createdAt)}</span></div>
              {canPin && <button type="button" onClick={() => attempt(setPinned(m, false), 'Unpinned')} className="flex items-center gap-1 text-caption-sm-bold text-on-surface-variant min-h-9"><Icon name="keep_off" className="text-[16px]" />Unpin</button>}
            </header>
            <p className="text-body-md break-words whitespace-pre-wrap line-clamp-6">{m.content ? <RichText text={m.content} /> : previewText(m)}</p>
            <button type="button" onClick={() => onJump(m.id)} className="self-end flex items-center gap-1 text-caption-sm-bold text-primary">Jump to message<Icon name="arrow_forward" className="text-[16px]" /></button>
          </article>
        ))}
        <p className="self-center flex items-center gap-space-xs px-space-md py-1 rounded-full bg-surface-container text-timestamp-xs text-on-surface-variant"><Icon name="info" className="text-[14px]" />Up to 50 pins per chat{c.type === 'GROUP' && ', added by admins'}.</p>
      </div>
    </Panel>
  );
}

export function ScheduledPanel({ conversation: c, onClose }: { conversation: ConversationDetail; onClose: () => void }) {
  const { data, error, loading, reload } = useAsync(() => api<ScheduledMessage[]>('/scheduled-messages', { query: { conversationId: c.id } }), [c.id, c.lastSeq]);
  const [editing, setEditing] = useState<ScheduledMessage | 'new'>();
  const list = (data ?? []).filter((s) => s.status !== 'SENT' && s.status !== 'CANCELLED');
  return (
    <Panel title="Scheduled Messages" subtitle={`${list.length} in queue`} onClose={onClose}
      footer={<div className="p-margin bg-surface-container-lowest"><Button className="w-full" icon="schedule_send" onClick={() => setEditing('new')}>Schedule a message</Button></div>}>
      <div className="p-margin flex flex-col gap-space-md">
        {error && <ErrorNote error={error} onRetry={reload} />}
        {loading && !data && <Loading />}
        {data && list.length === 0 && <Empty icon="schedule" title="Nothing scheduled" />}
        {list.map((s) => (
          <article key={s.id} className="rounded-xl bg-surface-container-lowest shadow-sm p-space-md flex flex-col gap-space-sm">
            <span className={cx('self-start flex items-center gap-1 px-space-sm py-0.5 rounded-full text-caption-sm-bold', s.status === 'FAILED' ? 'bg-error-container text-error' : 'bg-surface-container text-primary')}>
              <Icon name={s.status === 'FAILED' ? 'error' : 'alarm'} className="text-[16px]" />{dateTime(s.scheduledFor)}
            </span>
            <p className="text-body-md break-words whitespace-pre-wrap">{s.content}</p>
            {s.failureReason && <p className="text-caption-sm text-error">Not sent: {s.failureReason.replaceAll('_', ' ').toLowerCase()}</p>}
            <footer className="flex justify-end gap-space-sm">
              {s.status === 'PENDING' && <button type="button" onClick={() => setEditing(s)} className="text-caption-sm-bold text-primary min-h-9 px-space-sm">Edit</button>}
              {s.status !== 'SENDING' && <button type="button" onClick={() => attempt(api(`/scheduled-messages/${s.id}`, { method: 'DELETE' }).then(reload), 'Cancelled')} className="text-caption-sm-bold text-error min-h-9 px-space-sm">Cancel</button>}
            </footer>
          </article>
        ))}
      </div>
      {editing && <ScheduleDialog conversationId={c.id} existing={editing === 'new' ? undefined : editing} onClose={() => setEditing(undefined)} onSaved={() => void reload()} />}
    </Panel>
  );
}

export function SearchPanel({ conversation: c, onClose, onJump }: { conversation: ConversationDetail; onClose: () => void; onJump: (id: string) => void }) {
  const [query, setQuery] = useState('');
  const q = useDebounced(query.trim());
  const nameOf = useNameOf();
  const search = useAsync(async () => (q.length < 2 ? null : api<Page<Message>>('/search/messages', { query: { q, conversationId: c.id, limit: 50 } })), [q, c.id]);
  return (
    <Panel title="Search" subtitle={c.title ?? c.peer?.displayName ?? undefined} onClose={onClose}>
      <div className="p-margin flex flex-col gap-space-md">
        <div className="relative flex items-center h-12 rounded-xl bg-surface-container-lowest shadow-sm">
          <Icon name="search" className="absolute left-space-lg text-[20px] text-primary-container" />
          <input autoFocus value={query} maxLength={100} onChange={(e) => setQuery(e.target.value)} placeholder="Search this chat..." aria-label="Search this chat" className="w-full h-full pl-12 pr-4 bg-transparent focus:outline-none placeholder:text-outline" />
        </div>
        {search.error && <ErrorNote error={search.error} />}
        {search.loading && q.length >= 2 && <Loading />}
        {search.data && !search.loading && (
          <>
            <SectionTitle aside={`${search.data.data.length}${search.data.page.hasMore ? '+' : ''} matches`}>Messages</SectionTitle>
            {search.data.data.length > 0 && (
              <Card>
                {search.data.data.map((m) => (
                  <button key={m.id} type="button" onClick={() => onJump(m.id)} className="p-space-md text-left flex flex-col gap-1 hover:bg-surface-container-low">
                    <span className="flex justify-between gap-space-sm"><span className="text-caption-sm-bold text-primary truncate">{nameOf(m.senderId)}</span><span className="text-timestamp-xs text-on-surface-variant shrink-0">{shortDate(m.createdAt)}</span></span>
                    <span className="text-body-md line-clamp-3 break-words"><RichText text={previewText(m)} highlight={q} /></span>
                  </button>
                ))}
              </Card>
            )}
          </>
        )}
      </div>
    </Panel>
  );
}

export function ThreadPanel({
  conversation: c, rootId, onClose, actions, context, onClearContext, readOnly,
}: {
  conversation: ConversationDetail; rootId: string; onClose: () => void; actions: BubbleActions;
  context: ComposerContext; onClearContext: () => void; readOnly?: ReactNode;
}) {
  const inTimeline = useStore((s) => s.timelines[c.id]?.items.find((m) => m.id === rootId));
  const replies = useStore((s) => s.threads[rootId]);
  const root = useAsync(() => api<Message>(`/conversations/${c.id}/messages/${rootId}`), [rootId]);
  const nameOf = useNameOf();
  const [error, setError] = useState<string>();
  useEffect(() => {
    setError(undefined);
    loadThread(c.id, rootId).catch((e: unknown) => setError(errorText(e)));
  }, [c.id, rootId]);
  const message = inTimeline ?? root.data;
  const quiet: BubbleActions = { ...actions, onThread: undefined };
  const channel = conversationName(c);
  return (
    <Panel title="Thread" subtitle={`in ${channel}`} onClose={onClose}
      footer={readOnly ?? <Composer key={rootId} conversation={c} threadRootId={rootId} context={context} onClearContext={onClearContext} placeholder="Reply in thread..." />}>
      <div className="p-margin flex flex-col gap-space-md">
        {(error || (!message && root.error)) && <ErrorNote error={error ?? root.error!} />}
        {message && (
          <div className="rounded-xl bg-surface-container-lowest shadow-sm p-space-md flex flex-col gap-space-sm">
            <Bubble message={message} group actions={quiet} />
            <span className="flex items-center gap-1 text-caption-sm text-primary"><Icon name="push_pin" className="text-[14px]" />Thread root conversation</span>
          </div>
        )}
        <div className="flex items-center gap-space-sm text-caption-sm text-on-surface-variant">
          <span>{replies?.length ?? message?.threadReplyCount ?? 0} {(replies?.length ?? message?.threadReplyCount ?? 0) === 1 ? 'reply' : 'replies'}</span>
          <span className="h-px flex-1 bg-surface-container-high" />
        </div>
        {!replies && !error && <Loading />}
        {replies?.map((m) => (
          <div key={m.id} className="flex flex-col gap-1">
            <Bubble message={m} group actions={quiet} />
            {m.alsoInChannel && <span className="flex items-center gap-1 text-caption-sm text-primary pl-space-sm"><Icon name="cell_tower" className="text-[14px]" />Sent to {c.type === 'GROUP' ? '#' : ''}{channel}</span>}
          </div>
        ))}
      </div>
    </Panel>
  );
}

export function BlockedNote({ conversation: c, onReport }: { conversation: ConversationDetail; onReport: () => void }) {
  const blocked = useStore((s) => (c.peer ? s.blocked[c.peer.id] : undefined));
  const peer = c.peer;
  if (!peer) return null;
  const first = peer.displayName.split(' ')[0];
  return (
    <div className="shrink-0 bg-surface-container-lowest px-margin pt-margin pb-[max(env(safe-area-inset-bottom),16px)] flex flex-col items-center gap-space-sm shadow-[0_-1px_6px_rgba(0,0,0,0.04)]">
      {!peer.active ? (
        <p className="text-caption-sm text-on-surface-variant py-space-sm">This account was deleted. You can’t send messages to it.</p>
      ) : blocked ? (
        <>
          <p className="text-caption-sm text-on-surface-variant text-center">You blocked {first}. Unblock to send messages.</p>
          <Button className="w-full max-w-md !bg-primary" icon="lock_open" onClick={() => attempt(setBlocked(peer, false), `${first} unblocked`)}>Unblock {first}</Button>
          <p className="text-caption-sm flex gap-space-md">
            <button type="button" onClick={onReport} className="text-error">Report Contact</button>
            <Link href={`/users/${peer.id}`} className="text-on-surface-variant">View profile</Link>
          </p>
        </>
      ) : null}
    </div>
  );
}

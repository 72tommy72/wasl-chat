'use client';

import { useCallback, useMemo, useState } from 'react';
import { uuid } from '@/lib/uuid';
import { api, errorText } from '@/lib/api';
import {
  deleteForEveryone, deleteForMe, patchConversation, setBlocked, setPinned, setStarred, toggleReaction,
} from '@/lib/chat';
import { dateTime, isMuted, previewText, REPORT_CATEGORIES, ttlLabel, whenLabel } from '@/lib/format';
import { useAsync, useNameOf } from '@/lib/hooks';
import { useStore } from '@/lib/store';
import type {
  ChatMessage, ConversationDetail, MessageReceipts, PublicUser, ReportCategory, ScheduledMessage,
} from '@/lib/types';
import { attempt, Avatar, Button, Check, Confirm, cx, ErrorNote, Icon, Loading, Modal, toast } from '../ui';
import { conversationName, sortedConversations } from './list';

const EDIT_WINDOW = 15 * 60 * 1000;
const QUICK = ['👍', '❤️', '😂', '😮', '😢', '🙏', '🎉', '🔥'];

export interface MenuHandlers {
  onReply?: (m: ChatMessage) => void;
  onThread?: (m: ChatMessage) => void;
  onEdit: (m: ChatMessage) => void;
  onForward: (m: ChatMessage) => void;
  onInfo: (m: ChatMessage) => void;
  onReport: (m: ChatMessage) => void;
}

/** Reaction bar and actions for one message. */
export function MessageMenu({
  message: m, conversation, handlers, onClose,
}: { message: ChatMessage; conversation: ConversationDetail; handlers: MenuHandlers; onClose: () => void }) {
  const meId = useStore((s) => s.me?.id);
  const mine = m.senderId === meId;
  const nameOf = useNameOf();
  const [confirm, setConfirm] = useState<'me' | 'all' | null>(null);
  const group = conversation.type === 'GROUP';
  const isAdmin = conversation.myRole !== 'MEMBER';
  const senderRole = conversation.members.find((x) => x.user.id === m.senderId)?.role;
  const canDeleteAll = mine || (group && isAdmin && (!senderRole || senderRole === 'MEMBER' || (conversation.myRole === 'OWNER' && senderRole === 'ADMIN')));
  const canEdit = mine && !m.forwarded && !!m.content && Date.now() - Date.parse(m.createdAt) < EDIT_WINDOW;
  const starred = useStore((st) => !!st.starred[m.id]);
  const canPin = !m.threadRootId && (!group || isAdmin);
  const then = (run: () => void) => () => { onClose(); run(); };

  if (confirm) {
    return (
      <Confirm
        danger icon="delete" title={confirm === 'all' ? 'Delete message?' : 'Delete for me?'}
        text={confirm === 'all' ? 'This will permanently remove the message for everyone in this chat. This action cannot be undone.' : 'The message disappears from your devices only.'}
        action={confirm === 'all' ? 'Delete for everyone' : 'Delete for me'} onClose={onClose} onConfirm={() => (confirm === 'all' ? deleteForEveryone(m) : deleteForMe(m))}
      />
    );
  }
  const item = (label: string, icon: string, run: () => void, danger?: boolean, note?: string) => (
    <button key={label} type="button" onClick={run} className={cx('w-full min-h-11 px-space-sm flex items-center justify-between rounded-lg hover:bg-surface-container text-left', danger && 'text-error')}>
      <span className="flex flex-col"><span className="text-name-md !font-normal">{label}</span>{note && <span className="text-timestamp-xs text-outline">{note}</span>}</span>
      <Icon name={icon} className={cx('text-[20px]', !danger && 'text-outline')} />
    </button>
  );
  return (
    <Modal onClose={onClose} title="Message" subtitle={`${nameOf(m.senderId)} · ${whenLabel(m.createdAt)}`}>
      <p className="rounded-xl bg-surface-container-low p-space-md text-body-md line-clamp-3 mb-space-sm break-words">{previewText(m)}</p>
      <div className="flex justify-between bg-surface-container-lowest shadow-md rounded-full px-space-xs py-1 mb-space-sm overflow-x-auto">
        {QUICK.map((emoji) => (
          <button key={emoji} type="button" aria-label={`React ${emoji}`} onClick={then(() => attempt(toggleReaction(m, emoji)))}
            className={cx('w-10 h-10 shrink-0 rounded-full text-xl hover:bg-surface-container', m.reactions.some((r) => r.emoji === emoji && r.userIds.includes(meId ?? '')) && 'bg-primary-fixed')}>{emoji}</button>
        ))}
      </div>
      <div className="flex flex-col pb-space-md">
        {handlers.onReply && item('Reply', 'reply', then(() => handlers.onReply!(m)))}
        {handlers.onThread && item('Reply in thread', 'forum', then(() => handlers.onThread!(m)))}
        {item('Forward', 'forward', then(() => handlers.onForward(m)))}
        {m.content && item('Copy', 'content_copy', then(() => attempt(navigator.clipboard.writeText(m.content!), 'Copied')))}
        {item(starred ? 'Unstar' : 'Star', starred ? 'star_half' : 'star', then(() => attempt(setStarred(m, !starred), starred ? 'Removed from starred' : 'Starred')))}
        {canPin && item(m.pinned ? 'Unpin' : 'Pin', 'push_pin', then(() => attempt(setPinned(m, !m.pinned), m.pinned ? 'Unpinned' : 'Pinned')))}
        {mine && item('Message info', 'info', then(() => handlers.onInfo(m)))}
        <div className="h-px bg-surface-container-high my-space-xs" />
        {canEdit && item('Edit', 'edit', then(() => handlers.onEdit(m)), false, 'Within 15 minutes of sending')}
        {!mine && item('Report', 'flag', then(() => handlers.onReport(m)), true)}
        {item('Delete for me', 'delete', () => setConfirm('me'), true)}
        {canDeleteAll && item('Delete for everyone', 'delete_sweep', () => setConfirm('all'), true)}
      </div>
    </Modal>
  );
}

export function ForwardDialog({ message, onClose }: { message: ChatMessage; onClose: () => void }) {
  const map = useStore((s) => s.conversations);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  // One clientMessageId per target, so retrying never duplicates a forward.
  const ids = useMemo(() => new Map<string, string>(), []);
  const list = sortedConversations(map).filter((c) => conversationName(c).toLowerCase().includes(query.trim().toLowerCase()) && (c.type === 'GROUP' || c.peer?.active));
  const toggle = (id: string) => setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : s.length < 10 ? [...s, id] : s));
  const send = async () => {
    setBusy(true);
    const failed: string[] = [];
    let reason = '';
    for (const target of selected) {
      if (!ids.has(target)) ids.set(target, uuid());
      try {
        await api(`/conversations/${message.conversationId}/messages/${message.id}/forward`, { method: 'POST', body: { conversationId: target, clientMessageId: ids.get(target) } });
      } catch (e) {
        failed.push(target);
        reason = errorText(e);
      }
    }
    if (failed.length) {
      toast(reason, 'error');
      setSelected(failed);
      setBusy(false);
    } else {
      toast('Message forwarded');
      onClose();
    }
  };
  return (
    <Modal title="Forward message" icon="forward" onClose={onClose}
      footer={<div className="flex items-center justify-between gap-space-sm">
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button icon="send" busy={busy} disabled={selected.length === 0} onClick={send}>Send to {selected.length || ''} {selected.length === 1 ? 'chat' : 'chats'}</Button>
      </div>}>
      <div className="rounded-xl bg-surface-container-low p-space-md mb-space-sm">
        <span className="flex items-center gap-1 text-timestamp-xs text-primary"><Icon name="forward" className="text-[14px]" />Forwarded message</span>
        <p className="text-caption-sm line-clamp-2">{previewText(message)}</p>
      </div>
      <div className="relative flex items-center mb-space-sm">
        <Icon name="search" className="absolute left-3 text-[18px] text-on-surface-variant" />
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search chats or people..." aria-label="Search chats" className="w-full h-11 pl-10 pr-3 rounded-xl bg-surface-container-low text-sm focus:outline-none focus:ring-2 focus:ring-primary/20" />
      </div>
      <div className="flex justify-between text-timestamp-xs text-on-surface-variant uppercase tracking-wider py-space-xs">
        <span>Recent chats &amp; groups</span><span className="text-primary">{selected.length} selected</span>
      </div>
      <ul className="max-h-72 overflow-y-auto">
        {list.map((c) => (
          <li key={c.id}>
            <button type="button" aria-pressed={selected.includes(c.id)} onClick={() => toggle(c.id)} className={cx('w-full flex items-center gap-space-md p-space-sm rounded-xl text-left', selected.includes(c.id) ? 'bg-surface-container-low' : 'hover:bg-surface-container-low')}>
              <Avatar name={conversationName(c)} url={c.type === 'GROUP' ? c.avatarUrl : c.peer?.avatarUrl} group={c.type === 'GROUP'} size={40} />
              <span className="flex-1 min-w-0 flex flex-col">
                <span className="text-name-md truncate">{conversationName(c)}</span>
                <span className="text-caption-sm text-on-surface-variant truncate">{c.type === 'GROUP' ? `${c.memberCount} members` : `@${c.peer?.username}`}</span>
              </span>
              <Check on={selected.includes(c.id)} />
            </button>
          </li>
        ))}
      </ul>
    </Modal>
  );
}

export function ReportDialog({
  target, user, messagePreview, onClose,
}: {
  target: { messageId?: string; conversationId?: string; userId?: string };
  user?: PublicUser | null; messagePreview?: string; onClose: () => void;
}) {
  const [category, setCategory] = useState<ReportCategory>();
  const [details, setDetails] = useState('');
  const [block, setBlock] = useState(false);
  const [busy, setBusy] = useState(false);
  const subject = target.messageId ? 'message' : target.userId ? 'user' : 'group';
  const send = async () => {
    setBusy(true);
    try {
      await api('/reports', { method: 'POST', body: { ...target, category, ...(details.trim() ? { details: details.trim() } : {}), ...(block ? { block: true } : {}) } });
      if (block && user) await setBlocked(user, true).catch(() => undefined);
      toast('Report sent. Thank you.');
      onClose();
    } catch (e) {
      toast(errorText(e), 'error');
      setBusy(false);
    }
  };
  return (
    <Modal title={`Report ${subject}`} icon="flag" onClose={onClose}
      footer={<>
        <Button variant="danger" icon="send" busy={busy} disabled={!category} onClick={send}>Send report</Button>
        {user && <p className="text-caption-sm text-on-surface-variant text-center">{user.displayName.split(' ')[0]} won’t know you reported this.</p>}
      </>}>
      {messagePreview && <p className="rounded-xl bg-surface-container-low p-space-md text-caption-sm line-clamp-3 mb-space-sm">“{messagePreview}”</p>}
      <p className="text-caption-sm-bold mb-space-xs">Why are you reporting this {subject}?</p>
      <div role="radiogroup" className="rounded-xl bg-surface-container-low flex flex-col">
        {REPORT_CATEGORIES.map((c) => (
          <button key={c.value} type="button" role="radio" aria-checked={category === c.value} onClick={() => setCategory(c.value)} className="flex items-center justify-between min-h-11 px-space-md text-left">
            <span className="text-body-md">{c.label}</span><Check on={category === c.value} className="!w-5 !h-5" />
          </button>
        ))}
      </div>
      <label className="flex flex-col gap-space-xs mt-space-md">
        <span className="flex justify-between"><span className="text-caption-sm-bold">Tell us more (optional)</span><span className="text-timestamp-xs text-on-surface-variant">{details.length}/500</span></span>
        <textarea rows={3} maxLength={500} value={details} onChange={(e) => setDetails(e.target.value)} placeholder="Provide any additional context..." className="rounded-xl bg-surface-container-low p-space-md text-body-md resize-none focus:outline-none focus:ring-2 focus:ring-primary/20" />
      </label>
      {user && (
        <button type="button" role="checkbox" aria-checked={block} onClick={() => setBlock(!block)} className="flex items-start gap-space-md py-space-md text-left">
          <Check on={block} className="!w-5 !h-5 !rounded mt-0.5" />
          <span className="flex flex-col"><span className="text-name-md">Also block {user.displayName}</span><span className="text-caption-sm text-on-surface-variant">You won’t receive messages from them.</span></span>
        </button>
      )}
    </Modal>
  );
}

export function MessageInfo({ message, conversation, onClose }: { message: ChatMessage; conversation: ConversationDetail; onClose: () => void }) {
  const { data, error, reload } = useAsync(
    () => api<MessageReceipts>(`/conversations/${conversation.id}/messages/${message.id}/receipts`),
    [message.id, conversation.members],
  );
  const nameOf = useNameOf();
  const users = useStore((s) => s.users);
  const sections = data ? [
    { title: 'Read by', icon: 'done_all', list: data.read, color: 'text-primary' },
    { title: 'Delivered to', icon: 'done_all', list: data.delivered, color: 'text-outline' },
    { title: 'Not delivered yet', icon: 'done', list: data.pending, color: 'text-outline' },
  ] : [];
  return (
    <Modal title="Message Info" icon="info" onClose={onClose}>
      <div className="self-end ml-auto w-fit max-w-[85%] bg-primary-container text-on-primary rounded-[18px] rounded-br-[4px] px-space-lg py-space-md mb-space-sm">
        <p className="text-body-md break-words line-clamp-4">{previewText(message)}</p>
        <span className="block text-right text-timestamp-xs text-on-primary-container">{whenLabel(message.createdAt)}</span>
      </div>
      {error && <ErrorNote error={error} onRetry={reload} />}
      {!data && !error && <Loading />}
      {sections.filter((s) => s.list.length > 0).map((s) => (
        <section key={s.title} className="mt-space-md">
          <h3 className="flex items-center gap-space-xs text-caption-sm-bold text-on-surface-variant uppercase tracking-wider mb-space-xs"><Icon name={s.icon} className={cx('text-[16px]', s.color)} />{s.title} • {s.list.length}</h3>
          <ul className="rounded-xl bg-surface-container-low divide-y divide-surface-container">
            {s.list.map((r) => (
              <li key={r.userId} className="flex items-center gap-space-md p-space-md">
                <Avatar name={nameOf(r.userId)} url={users[r.userId]?.avatarUrl} size={40} />
                <span className="flex-1 min-w-0 text-name-md truncate">{nameOf(r.userId)}</span>
                {r.lastReadAt && <span className="text-timestamp-xs text-on-surface-variant">{whenLabel(r.lastReadAt)}</span>}
              </li>
            ))}
          </ul>
        </section>
      ))}
      <p className="flex gap-space-sm rounded-xl bg-surface-container-low p-space-md my-space-md text-caption-sm text-on-surface-variant">
        <Icon name="info" className="text-[18px]" />In one-to-one chats, if either of you turned read receipts off, only delivery is shown. Groups always show them.
      </p>
    </Modal>
  );
}

const pad = (n: number) => String(n).padStart(2, '0');
const localInput = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;

export function ScheduleDialog({
  conversationId, initial = '', replyToId, existing, onClose, onSaved,
}: {
  conversationId: string; initial?: string; replyToId?: string; existing?: ScheduledMessage;
  onClose: () => void; onSaved?: () => void;
}) {
  const tomorrow = () => { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); return d; };
  const me = useStore((st) => st.me);
  const [content, setContent] = useState(existing?.content ?? initial);
  const [when, setWhen] = useState(localInput(existing ? new Date(existing.scheduledFor) : tomorrow()));
  const [busy, setBusy] = useState(false);
  const [datePart = '', timePart = ''] = when.split('T');
  const clockLabel = (d: Date) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const presets = [
    { label: 'In 1 hour', date: new Date(Date.now() + 3_600_000) },
    { label: 'Tonight', date: (() => { const d = new Date(); d.setHours(20, 0, 0, 0); return d; })() },
    { label: 'Tomorrow', date: tomorrow() },
  ].filter((p) => p.date > new Date());
  const past = !!when && !(new Date(when).getTime() > Date.now());
  const zone = (() => {
    try {
      const name = new Intl.DateTimeFormat([], { timeZoneName: 'longGeneric' }).formatToParts(new Date()).find((x) => x.type === 'timeZoneName')?.value;
      const offset = -new Date().getTimezoneOffset() / 60;
      return `${name ?? Intl.DateTimeFormat().resolvedOptions().timeZone} (GMT${offset >= 0 ? '+' : '-'}${Math.abs(offset)})`;
    } catch {
      return 'Your time zone';
    }
  })();
  const save = async () => {
    const date = new Date(when);
    if (!(date.getTime() > Date.now())) return;
    setBusy(true);
    try {
      const body = { content: content.trim(), scheduledFor: date.toISOString() };
      if (existing) await api(`/scheduled-messages/${existing.id}`, { method: 'PATCH', body });
      else await api(`/conversations/${conversationId}/scheduled-messages`, { method: 'POST', body: { ...body, ...(replyToId ? { replyToId } : {}) } });
      toast(`Scheduled for ${dateTime(body.scheduledFor)}`);
      onSaved?.();
      onClose();
    } catch (e) {
      toast(errorText(e), 'error');
      setBusy(false);
    }
  };
  const field = 'h-12 rounded-xl bg-surface-container-low px-space-md focus:outline-none focus:ring-2 focus:ring-primary-container';
  return (
    <Modal title="Schedule message" icon="schedule" onClose={onClose}
      footer={
        <div className="flex flex-col-reverse md:flex-row md:justify-end gap-space-sm">
          <button type="button" onClick={onClose} className="h-12 px-space-lg rounded-xl bg-surface-container-lowest md:bg-surface-container-low text-on-surface text-name-md">Cancel</button>
          <Button icon="event_upcoming" busy={busy} disabled={!content.trim() || !when || past} onClick={save}>{existing ? 'Save changes' : 'Schedule message'}</Button>
        </div>
      }>
      <div className="flex flex-col gap-space-lg">
        <div className="rounded-xl bg-surface-container-low p-space-md flex flex-col gap-space-sm">
          <div className="flex items-center justify-between gap-space-sm">
            <span className="flex items-center gap-space-sm text-name-md">{me && <Avatar name={me.displayName} url={me.avatarUrl} size={32} />}{me?.displayName ?? 'You'}</span>
            <span className="flex items-center gap-1 px-2 py-0.5 rounded-full bg-primary-fixed text-primary text-timestamp-xs"><Icon name="schedule" className="text-[14px]" />Pending</span>
          </div>
          <textarea rows={3} maxLength={4000} value={content} onChange={(e) => setContent(e.target.value)} placeholder="Write your message" aria-label="Message" className="rounded-xl bg-surface-container-lowest p-space-md text-body-md resize-none focus:outline-none focus:ring-2 focus:ring-primary-container" />
        </div>
        {presets.length > 0 && (
          <section className="flex flex-col gap-space-sm">
            <h3 className="text-caption-sm-bold text-on-surface-variant uppercase tracking-wider">Quick presets</h3>
            <div className="grid grid-cols-3 gap-space-sm">
              {presets.map((p) => {
                const on = when === localInput(p.date);
                return (
                  <button key={p.label} type="button" aria-pressed={on} onClick={() => setWhen(localInput(p.date))} className={cx('h-16 rounded-xl flex flex-col items-center justify-center', on ? 'bg-primary-container text-on-primary' : 'bg-surface-container-low text-on-surface')}>
                    <span className={cx('text-timestamp-xs', on ? 'text-on-primary/80' : 'text-primary')}>{p.label}</span>
                    <span className="text-name-md">{clockLabel(p.date)}</span>
                  </button>
                );
              })}
            </div>
          </section>
        )}
        <section className="flex flex-col gap-space-sm">
          <h3 className="text-caption-sm-bold text-on-surface-variant uppercase tracking-wider">Custom date &amp; time</h3>
          <div className="grid grid-cols-2 gap-space-md">
            <label className="flex flex-col gap-space-xs"><span className="text-caption-sm">Date</span>
              <input type="date" value={datePart} min={localInput(new Date()).split('T')[0]} onChange={(e) => setWhen(`${e.target.value}T${timePart || '09:00'}`)} className={field} />
            </label>
            <label className="flex flex-col gap-space-xs"><span className="text-caption-sm">Time</span>
              <input type="time" value={timePart} onChange={(e) => setWhen(`${datePart || localInput(new Date()).split('T')[0]}T${e.target.value}`)} className={field} />
            </label>
          </div>
          {past && (
            <div role="alert" className="flex items-center gap-space-sm rounded-xl bg-error-container text-on-error-container px-space-md py-space-sm text-caption-sm"><Icon name="error" className="text-[18px]" />Pick a time in the future.</div>
          )}
          <div className="flex items-center justify-between gap-space-sm rounded-xl bg-surface-container-low px-space-md py-space-sm text-caption-sm">
            <span className="flex items-center gap-space-sm text-on-surface"><Icon name="public" className="text-primary text-[18px]" />{zone}</span>
            <span className="text-on-surface-variant">Detected from system</span>
          </div>
        </section>
      </div>
    </Modal>
  );
}

function Choice({ icon, title, note, on, onClick }: { icon?: string; title: string; note?: string; on: boolean; onClick: () => void }) {
  return (
    <button type="button" role="radio" aria-checked={on} onClick={onClick} className={cx('w-full flex items-center gap-space-md p-space-md rounded-xl text-left', on ? 'bg-surface-container' : 'hover:bg-surface-container-low')}>
      {icon && <span className={cx('w-9 h-9 rounded-full flex items-center justify-center', on ? 'bg-primary text-on-primary' : 'bg-surface-container-low text-primary')}><Icon name={icon} className="text-[20px]" /></span>}
      <span className="flex-1 flex flex-col"><span className="text-name-md">{title}</span>{note && <span className="text-caption-sm text-on-surface-variant">{note}</span>}</span>
      <Check on={on} />
    </button>
  );
}

const FOREVER = '9999-12-31T23:59:59.000Z';

export function MuteDialog({ conversation, onClose }: { conversation: ConversationDetail; onClose: () => void }) {
  const muted = isMuted(conversation.mutedUntil);
  const [choice, setChoice] = useState<'8h' | '1w' | 'forever'>('8h');
  const [busy, setBusy] = useState(false);
  const save = async (until: string | null) => {
    setBusy(true);
    try {
      await api(`/conversations/${conversation.id}/mute`, { method: 'PUT', body: { until } });
      patchConversation(conversation.id, { mutedUntil: until });
      toast(until ? 'Chat muted' : 'Notifications on');
      onClose();
    } catch (e) {
      toast(errorText(e), 'error');
      setBusy(false);
    }
  };
  const until = () => choice === 'forever' ? FOREVER : new Date(Date.now() + (choice === '8h' ? 8 : 168) * 3_600_000).toISOString();
  return (
    <Modal title="Mute notifications" subtitle="Messages still arrive; you just won’t be notified." onClose={onClose}
      footer={<>
        <Button icon="notifications_off" busy={busy} onClick={() => void save(until())}>Mute</Button>
        {muted && <Button variant="soft" icon="notifications_active" disabled={busy} onClick={() => void save(null)}>Unmute</Button>}
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
      </>}>
      <div role="radiogroup" className="flex flex-col gap-space-xs">
        <Choice icon="schedule" title="For 8 hours" on={choice === '8h'} onClick={() => setChoice('8h')} />
        <Choice icon="calendar_today" title="For 1 week" on={choice === '1w'} onClick={() => setChoice('1w')} />
        <Choice icon="all_inclusive" title="Until I turn it back on" note="Manual unmute" on={choice === 'forever'} onClick={() => setChoice('forever')} />
      </div>
    </Modal>
  );
}

export function TimerDialog({ conversation, onClose }: { conversation: ConversationDetail; onClose: () => void }) {
  const [value, setValue] = useState<number | null>(conversation.messageTtlSeconds);
  const presets = [null, 86_400, 604_800, 7_776_000];
  const [custom, setCustom] = useState(!presets.includes(conversation.messageTtlSeconds));
  const [hours, setHours] = useState(Math.max(1, Math.round((conversation.messageTtlSeconds ?? 3600) / 3600)));
  const [busy, setBusy] = useState(false);
  const close = useCallback(onClose, [onClose]);
  const save = async () => {
    setBusy(true);
    try {
      const messageTtlSeconds = custom ? hours * 3600 : value;
      await api(`/conversations/${conversation.id}`, { method: 'PATCH', body: { messageTtlSeconds } });
      patchConversation(conversation.id, { messageTtlSeconds });
      close();
    } catch (e) {
      toast(errorText(e), 'error');
      setBusy(false);
    }
  };
  return (
    <Modal title="Disappearing messages" icon="timer" onClose={close} footer={<Button busy={busy} onClick={save}>Set timer</Button>}>
      <div role="radiogroup" className="flex flex-col gap-space-xs">
        {presets.map((p) => <Choice key={String(p)} title={ttlLabel(p)} on={!custom && value === p} onClick={() => { setCustom(false); setValue(p); }} />)}
        <Choice title="Custom..." on={custom} onClick={() => setCustom(true)} />
        {custom && (
          <label className="flex items-center gap-space-sm px-space-md">
            <input type="number" min={1} max={8760} value={hours} onChange={(e) => setHours(Math.min(8760, Math.max(1, Number(e.target.value) || 1)))} className="w-28 h-11 rounded-xl bg-surface-container-low px-space-md" />
            <span className="text-body-md">hours</span>
          </label>
        )}
        <p className="flex gap-space-sm rounded-xl bg-surface-container-low p-space-md mt-space-sm text-caption-sm text-on-surface-variant"><Icon name="info" className="text-[18px]" />New messages will disappear after this time. Everyone in the chat sees the change.</p>
      </div>
    </Modal>
  );
}

'use client';

import { uuid } from './uuid';
import { api, errorText, ApiError } from './api';
import { getState, rememberUsers, setState, type Timeline } from './store';
import type {
  BlockedUser, ChatMessage, Conversation, ConversationDetail, Message, MessagePreview, Page, PublicUser,
} from './types';

const NEW_TIMELINE: Timeline = { items: [], cursor: null, hasMore: false, loaded: false };

/** Confirmed messages in seq order, followed by the ones still being sent. */
function order(items: ChatMessage[]): ChatMessage[] {
  return [...items].sort((a, b) => {
    const local = (m: ChatMessage) => (m.pending || m.failed ? 1 : 0);
    return local(a) - local(b) || a.seq - b.seq || a.createdAt.localeCompare(b.createdAt);
  });
}

function merge(items: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const result = [...items];
  for (const message of incoming) {
    const index = result.findIndex(
      (m) =>
        m.id === message.id ||
        (!!message.clientMessageId && m.clientMessageId === message.clientMessageId && m.senderId === message.senderId),
    );
    if (index === -1) result.push(message);
    else result[index] = message;
  }
  return order(result);
}

function patchTimeline(conversationId: string, change: (t: Timeline) => Partial<Timeline>): void {
  setState((s) => {
    const current = s.timelines[conversationId] ?? NEW_TIMELINE;
    return { timelines: { ...s.timelines, [conversationId]: { ...current, ...change(current) } } };
  });
}

/** Applies a change to a message wherever it is cached (timeline and threads). */
export function patchMessage(id: string, change: (m: ChatMessage) => ChatMessage | null): void {
  setState((s) => {
    const apply = (items: ChatMessage[]) => {
      if (!items.some((m) => m.id === id)) return items;
      return items.flatMap((m) => {
        if (m.id !== id) return [m];
        const next = change(m);
        return next ? [next] : [];
      });
    };
    const timelines = Object.fromEntries(
      Object.entries(s.timelines).map(([key, t]) => {
        const items = apply(t.items);
        return [key, items === t.items ? t : { ...t, items }];
      }),
    );
    const threads = Object.fromEntries(Object.entries(s.threads).map(([key, items]) => [key, apply(items)]));
    return { timelines, threads };
  });
}

// ─── Conversations ──────────────────────────────────────────────────────────

function keep(conversations: Conversation[]): void {
  rememberUsers(conversations.flatMap((c) => (c.peer ? [c.peer] : [])));
  setState((s) => ({
    conversations: { ...s.conversations, ...Object.fromEntries(conversations.map((c) => [c.id, c])) },
  }));
}

export async function loadConversations(more = false): Promise<void> {
  const cursor = more ? getState().conversationsCursor : null;
  if (more && !cursor) return;
  try {
    const page = await api<Page<Conversation>>('/conversations', { query: { cursor, limit: 50 } });
    if (!more) {
      setState({ conversations: {}, conversationsLoaded: true, conversationsError: null });
    }
    keep(page.data);
    setState({ conversationsCursor: page.page.nextCursor });
  } catch (error) {
    setState({ conversationsLoaded: true, conversationsError: errorText(error) });
  }
}

export function forgetConversation(id: string): void {
  setState((s) => {
    const conversations = { ...s.conversations };
    const details = { ...s.details };
    const timelines = { ...s.timelines };
    delete conversations[id];
    delete details[id];
    delete timelines[id];
    return { conversations, details, timelines };
  });
}

export function applyDetail(detail: ConversationDetail): void {
  rememberUsers(detail.members.map((m) => m.user));
  keep([detail]);
  setState((s) => ({ details: { ...s.details, [detail.id]: detail } }));
}

export async function fetchConversation(id: string): Promise<ConversationDetail | null> {
  try {
    const detail = await api<ConversationDetail>(`/conversations/${id}`);
    applyDetail(detail);
    return detail;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      forgetConversation(id);
      return null;
    }
    throw error;
  }
}

export function patchConversation(id: string, patch: Partial<Conversation>): void {
  setState((s) => {
    const conversation = s.conversations[id];
    if (!conversation) return {};
    const detail = s.details[id];
    return {
      conversations: { ...s.conversations, [id]: { ...conversation, ...patch } },
      ...(detail ? { details: { ...s.details, [id]: { ...detail, ...patch } } } : {}),
    };
  });
}

export async function startDirect(userId: string): Promise<ConversationDetail> {
  const detail = await api<ConversationDetail>('/conversations', {
    method: 'POST',
    body: { type: 'DIRECT', userId },
  });
  applyDetail(detail);
  return detail;
}

const requestedUsers = new Set<string>();
/** Senders who are no longer members still need a name. */
export function ensureUser(id: string): void {
  if (!id || getState().users[id] || requestedUsers.has(id)) return;
  requestedUsers.add(id);
  api<PublicUser>(`/users/${id}`)
    .then((user) => rememberUsers([user]))
    .catch(() => undefined)
    .finally(() => requestedUsers.delete(id));
}

export async function loadBlocks(): Promise<void> {
  const all: BlockedUser[] = [];
  let cursor: string | null = null;
  do {
    const page: Page<BlockedUser> = await api<Page<BlockedUser>>('/users/me/blocks', { query: { cursor, limit: 100 } });
    all.push(...page.data);
    cursor = page.page.nextCursor;
  } while (cursor && all.length < 1000);
  rememberUsers(all);
  setState({ blocked: Object.fromEntries(all.map((u) => [u.id, u])) });
}

export async function setBlocked(user: PublicUser, blocked: boolean): Promise<void> {
  await api(`/users/${user.id}/block`, { method: blocked ? 'POST' : 'DELETE' });
  setState((s) => {
    const next = { ...s.blocked };
    if (blocked) next[user.id] = { ...user, blockedAt: new Date().toISOString() };
    else delete next[user.id];
    return { blocked: next };
  });
}

// ─── Messages ───────────────────────────────────────────────────────────────

export async function loadMessages(conversationId: string): Promise<void> {
  try {
    const page = await api<Page<Message>>(`/conversations/${conversationId}/messages`, { query: { limit: 50 } });
    patchTimeline(conversationId, (t) => {
      const local = t.items.filter((m) => m.pending || m.failed);
      return {
        items: merge(local, page.data),
        cursor: page.page.nextCursor,
        hasMore: page.page.hasMore,
        loaded: true,
        error: undefined,
      };
    });
  } catch (error) {
    patchTimeline(conversationId, () => ({ loaded: true, error: errorText(error) }));
  }
}

export async function loadOlder(conversationId: string): Promise<void> {
  const timeline = getState().timelines[conversationId];
  if (!timeline?.cursor) return;
  const page = await api<Page<Message>>(`/conversations/${conversationId}/messages`, {
    query: { cursor: timeline.cursor, limit: 50 },
  });
  patchTimeline(conversationId, (t) => ({
    items: merge(t.items, page.data),
    cursor: page.page.nextCursor,
    hasMore: page.page.hasMore,
  }));
}

export async function loadThread(conversationId: string, rootId: string): Promise<void> {
  const all: Message[] = [];
  let cursor: string | null = null;
  do {
    const page: Page<Message> = await api<Page<Message>>(
      `/conversations/${conversationId}/messages/${rootId}/thread`,
      { query: { cursor, limit: 100 } },
    );
    all.push(...page.data);
    cursor = page.page.nextCursor;
  } while (cursor && all.length < 500);
  setState((s) => ({ threads: { ...s.threads, [rootId]: merge((s.threads[rootId] ?? []).filter((m) => m.pending || m.failed), all) } }));
}

export function previewOf(message: Message): MessagePreview {
  const { id, seq, senderId, type, content, systemEvent, deleted, createdAt } = message;
  return { id, seq, senderId, type, content, systemEvent, deleted, createdAt };
}

/** Adds a message from the server (a send result or a realtime event). */
export function receiveMessage(message: Message): void {
  const rootId = message.threadRootId;
  if (rootId) {
    const known = getState().threads[rootId];
    const isNew = !known?.some((m) => m.id === message.id);
    if (known) setState((s) => ({ threads: { ...s.threads, [rootId]: merge(s.threads[rootId] ?? [], [message]) } }));
    if (isNew) {
      // The server is the authority on the count; refetch the root.
      api<Message>(`/conversations/${message.conversationId}/messages/${rootId}`)
        .then((root) => patchMessage(root.id, () => root))
        .catch(() => undefined);
    }
  }
  if ((!rootId || message.alsoInChannel) && getState().timelines[message.conversationId]?.loaded) {
    patchTimeline(message.conversationId, (t) => ({ items: merge(t.items, [message]) }));
  }
  const conversation = getState().conversations[message.conversationId];
  if (!conversation) {
    void fetchConversation(message.conversationId).catch(() => undefined);
    return;
  }
  if (message.seq > conversation.lastSeq) {
    const mine = message.senderId === getState().me?.id;
    patchConversation(message.conversationId, {
      lastSeq: message.seq,
      lastMessage: previewOf(message),
      lastActivityAt: message.createdAt,
      unreadCount: mine || message.type === 'SYSTEM' ? conversation.unreadCount : conversation.unreadCount + 1,
    });
  }
}

export interface Draft {
  content?: string;
  replyTo?: ChatMessage | null;
  attachmentIds?: string[];
  threadRootId?: string;
  /** With threadRootId: show the reply in the conversation too. */
  alsoInChannel?: boolean;
}

const outbox = new Map<string, { conversationId: string; body: Record<string, unknown> }>();

async function deliver(clientMessageId: string): Promise<void> {
  const entry = outbox.get(clientMessageId);
  if (!entry) return;
  try {
    const message = await api<Message>(`/conversations/${entry.conversationId}/messages`, {
      method: 'POST',
      body: entry.body,
    });
    outbox.delete(clientMessageId);
    // The placeholder is replaced by clientMessageId.
    receiveMessage({ ...message, clientMessageId });
  } catch (error) {
    patchMessage(clientMessageId, (m) => ({ ...m, pending: false, failed: errorText(error) }));
    throw error;
  }
}

/** Optimistic send; the same clientMessageId makes retries safe. */
export async function sendMessage(conversationId: string, draft: Draft): Promise<void> {
  const me = getState().me;
  if (!me) return;
  const clientMessageId = uuid();
  const body = {
    clientMessageId,
    ...(draft.content ? { content: draft.content } : {}),
    ...(draft.replyTo ? { replyToId: draft.replyTo.id } : {}),
    ...(draft.attachmentIds?.length ? { attachmentIds: draft.attachmentIds } : {}),
    ...(draft.threadRootId ? { threadRootId: draft.threadRootId } : {}),
    ...(draft.threadRootId && draft.alsoInChannel ? { alsoInChannel: true } : {}),
  };
  outbox.set(clientMessageId, { conversationId, body });
  const reply = draft.replyTo;
  const placeholder: ChatMessage = {
    id: clientMessageId, conversationId, seq: Number.MAX_SAFE_INTEGER, senderId: me.id, type: 'TEXT',
    content: draft.content ?? (draft.attachmentIds?.length ? 'Sending attachment…' : ''),
    systemEvent: null, clientMessageId,
    replyTo: reply
      ? { id: reply.id, seq: reply.seq, senderId: reply.senderId, type: reply.type, content: reply.content, unavailable: false }
      : null,
    forwarded: false, threadRootId: draft.threadRootId ?? null, alsoInChannel: !!(draft.threadRootId && draft.alsoInChannel), threadReplyCount: 0, lastThreadReplyAt: null,
    attachments: [], reactions: [], mentions: [], pinned: false, editedAt: null, deleted: false,
    deletedAt: null, expiresAt: null, createdAt: new Date().toISOString(), pending: true,
  };
  if (draft.threadRootId) {
    const root = draft.threadRootId;
    setState((s) => ({ threads: { ...s.threads, [root]: [...(s.threads[root] ?? []), placeholder] } }));
    if (draft.alsoInChannel) patchTimeline(conversationId, (t) => ({ items: [...t.items, placeholder] }));
  } else {
    patchTimeline(conversationId, (t) => ({ items: [...t.items, placeholder] }));
  }
  await deliver(clientMessageId);
}

export async function retryMessage(clientMessageId: string): Promise<void> {
  patchMessage(clientMessageId, (m) => ({ ...m, pending: true, failed: undefined }));
  await deliver(clientMessageId);
}

export function discardMessage(clientMessageId: string): void {
  outbox.delete(clientMessageId);
  patchMessage(clientMessageId, () => null);
}

const base = (m: Message) => `/conversations/${m.conversationId}/messages/${m.id}`;

export async function editMessage(message: Message, content: string): Promise<void> {
  const updated = await api<Message>(base(message), { method: 'PATCH', body: { content } });
  patchMessage(updated.id, () => updated);
}

export function tombstone(m: ChatMessage): ChatMessage {
  return { ...m, deleted: true, content: null, attachments: [], reactions: [], pinned: false };
}

export async function deleteForEveryone(message: Message): Promise<void> {
  await api(base(message), { method: 'DELETE' });
  patchMessage(message.id, tombstone);
}

export async function deleteForMe(message: Message): Promise<void> {
  await api(`${base(message)}/hide`, { method: 'POST' });
  patchMessage(message.id, () => null);
}

export function withReaction(m: ChatMessage, userId: string, emoji: string, add: boolean): ChatMessage {
  const current = m.reactions.find((r) => r.emoji === emoji);
  const has = current?.userIds.includes(userId) ?? false;
  if (add === has) return m;
  const userIds = add ? [...(current?.userIds ?? []), userId] : current!.userIds.filter((id) => id !== userId);
  const next = { emoji, userIds, count: userIds.length };
  const reactions = current
    ? m.reactions.map((r) => (r.emoji === emoji ? next : r)).filter((r) => r.count > 0)
    : [...m.reactions, next];
  return { ...m, reactions };
}

export async function toggleReaction(message: Message, emoji: string): Promise<void> {
  const me = getState().me;
  if (!me) return;
  const add = !message.reactions.some((r) => r.emoji === emoji && r.userIds.includes(me.id));
  patchMessage(message.id, (m) => withReaction(m, me.id, emoji, add));
  try {
    if (add) await api(`${base(message)}/reactions`, { method: 'POST', body: { emoji } });
    else await api(`${base(message)}/reactions/${encodeURIComponent(emoji)}`, { method: 'DELETE' });
  } catch (error) {
    patchMessage(message.id, (m) => withReaction(m, me.id, emoji, !add));
    throw error;
  }
}

export async function setPinned(message: Message, pinned: boolean): Promise<void> {
  await api(`${base(message)}/pin`, { method: pinned ? 'POST' : 'DELETE' });
  patchMessage(message.id, (m) => ({ ...m, pinned }));
  setState((s) => ({ pinTick: s.pinTick + 1 }));
}

export async function loadStarred(): Promise<void> {
  const ids = await api<string[]>('/starred/ids');
  setState({ starred: Object.fromEntries(ids.map((id) => [id, true as const])) });
}

export async function setStarred(message: Message, starred: boolean): Promise<void> {
  await api(`/starred/${message.id}`, { method: starred ? 'PUT' : 'DELETE' });
  setState((s) => {
    const next = { ...s.starred };
    if (starred) next[message.id] = true;
    else delete next[message.id];
    return { starred: next, starTick: s.starTick + 1 };
  });
}

const readSent = new Map<string, number>();
export async function markRead(conversationId: string, seq: number): Promise<void> {
  const conversation = getState().conversations[conversationId];
  if (!conversation || seq <= 0) return;
  if (seq <= conversation.lastReadSeq && conversation.unreadCount === 0) return;
  if ((readSent.get(conversationId) ?? 0) >= seq) return;
  readSent.set(conversationId, seq);
  try {
    const state = await api<{ lastReadSeq: number; unreadCount: number }>(
      `/conversations/${conversationId}/read`,
      { method: 'POST', body: { seq } },
    );
    patchConversation(conversationId, { lastReadSeq: state.lastReadSeq, unreadCount: state.unreadCount });
  } catch {
    readSent.delete(conversationId);
  }
}

const deliveredQueue = new Map<string, number>();
let deliveredTimer: ReturnType<typeof setTimeout> | undefined;
export function markDelivered(conversationId: string, seq: number): void {
  deliveredQueue.set(conversationId, Math.max(seq, deliveredQueue.get(conversationId) ?? 0));
  deliveredTimer ??= setTimeout(() => {
    deliveredTimer = undefined;
    for (const [id, value] of deliveredQueue) {
      api(`/conversations/${id}/delivered`, { method: 'POST', body: { seq: value } }).catch(() => undefined);
    }
    deliveredQueue.clear();
  }, 1000);
}

export function resetChatCaches(): void {
  outbox.clear();
  readSent.clear();
  deliveredQueue.clear();
  requestedUsers.clear();
}

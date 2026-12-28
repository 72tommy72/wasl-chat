'use client';

import { io, type Socket } from 'socket.io-client';
import { api, getAccessToken, readTokens, refreshAccessToken } from './api';
import {
  fetchConversation, forgetConversation, loadConversations, loadMessages, loadThread, markDelivered,
  patchConversation, patchMessage, receiveMessage, tombstone, withReaction,
} from './chat';
import { bindCalls, dropCall, onCallSignal, onCallState, onIncomingCall } from './calls';
import { API_ORIGIN } from './config';
import { getState, setState } from './store';
import type { AppNotification, Message } from './types';

let socket: Socket | null = null;
let retry: ReturnType<typeof setTimeout> | undefined;
let sweep: ReturnType<typeof setInterval> | undefined;
const watched = new Set<string>();

type Ack<T> = { ok: true; data: T } | { ok: false; error: { code: string; message: string } };

function emit<T>(event: string, payload: object): Promise<T | null> {
  const current = socket;
  if (!current?.connected) return Promise.resolve(null);
  return new Promise((resolve) => {
    current.timeout(5000).emit(event, payload, (error: Error | null, ack?: Ack<T>) => {
      resolve(!error && ack?.ok ? ack.data : null);
    });
  });
}

export function sendTyping(conversationId: string, typing: boolean): void {
  void emit(typing ? 'typing.start' : 'typing.stop', { conversationId });
}

type Presence = { userId: string; online: boolean; lastSeenAt: string | null };

function applyPresence(statuses: Presence[]): void {
  setState((s) => ({
    presence: {
      ...s.presence,
      ...Object.fromEntries(statuses.map((p) => [p.userId, { online: p.online, lastSeenAt: p.lastSeenAt }])),
    },
  }));
}

export async function watchPresence(userIds: string[]): Promise<void> {
  const fresh = userIds.filter((id) => !watched.has(id) && id !== getState().me?.id);
  fresh.forEach((id) => watched.add(id));
  for (let i = 0; i < fresh.length; i += 200) {
    const result = await emit<{ statuses: Presence[] }>('presence.subscribe', { userIds: fresh.slice(i, i + 200) });
    if (result) applyPresence(result.statuses);
    // Not connected yet: the ids are subscribed again on connect.
  }
}

function setMemberPosition(
  conversationId: string, userId: string, patch: { lastReadSeq?: number; lastDeliveredSeq?: number },
): void {
  setState((s) => {
    const detail = s.details[conversationId];
    if (!detail) return {};
    const members = detail.members.map((m) => {
      if (m.user.id !== userId) return m;
      return {
        ...m,
        lastReadSeq: patch.lastReadSeq ?? m.lastReadSeq,
        lastDeliveredSeq: Math.max(m.lastDeliveredSeq, patch.lastDeliveredSeq ?? patch.lastReadSeq ?? 0),
      };
    });
    return { details: { ...s.details, [conversationId]: { ...detail, members } } };
  });
}

function clearTyping(conversationId: string, userId: string): void {
  setState((s) => {
    if (!s.typing[conversationId]?.[userId]) return {};
    const entry = { ...s.typing[conversationId] };
    delete entry[userId];
    return { typing: { ...s.typing, [conversationId]: entry } };
  });
}

/** Events are invalidations: the per-viewer conversation is refetched. */
function refetch(conversationId: string): void {
  void fetchConversation(conversationId).catch(() => undefined);
}

export async function refreshNotificationCount(): Promise<void> {
  try {
    const { count } = await api<{ count: number }>('/notifications/unread-count');
    setState({ unreadNotifications: count });
  } catch {
    /* the badge is refreshed on the next event */
  }
}

/** Try to connect right now instead of waiting for the next automatic attempt. */
export function reconnectNow(): void {
  if (socket && !socket.connected) socket.connect();
}

export function connectRealtime(onRevoked: (reason: string) => void): void {
  if (socket) return;
  let hadConnection = false;
  const current = io(API_ORIGIN, {
    auth: (callback) => {
      getAccessToken().then((token) => callback({ token }), () => callback({}));
    },
  });
  socket = current;
  bindCalls(emit);

  const reconnectSoon = (delay = 3000) => {
    clearTimeout(retry);
    retry = setTimeout(() => {
      if (socket === current && readTokens()) current.connect();
    }, delay);
  };

  current.on('connect', () => {
    setState({ connected: true });
    const ids = [...watched];
    watched.clear();
    void watchPresence(ids);
    if (hadConnection) {
      // At-most-once delivery: refetch what may have been missed while offline.
      void loadConversations().then(() => {
        for (const [id, timeline] of Object.entries(getState().timelines)) {
          if (timeline.loaded) void loadMessages(id);
        }
        for (const rootId of Object.keys(getState().threads)) {
          const first = getState().threads[rootId]?.[0];
          if (first) void loadThread(first.conversationId, rootId).catch(() => undefined);
        }
      });
      void refreshNotificationCount();
    }
    hadConnection = true;
  });
  current.on('disconnect', (reason) => {
    setState({ connected: false, presence: {}, typing: {} });
    if (reason === 'io server disconnect') reconnectSoon();
  });
  current.on('connect_error', () => {
    setState({ connected: false });
    // A rejected handshake is not retried automatically.
    if (!current.active) {
      const token = readTokens()?.accessToken;
      refreshAccessToken(token).catch(() => undefined).finally(() => reconnectSoon(5000));
    }
  });
  current.on('auth.expired', () => {
    refreshAccessToken(readTokens()?.accessToken).then(() => reconnectSoon(200)).catch(() => undefined);
  });
  current.on('session.revoked', (p: { reason: string }) => onRevoked(p.reason));
  current.on('sessions.changed', () => setState((s) => ({ sessionTick: s.sessionTick + 1 })));

  current.on('message.created', ({ message }: { message: Message }) => {
    receiveMessage(message);
    clearTyping(message.conversationId, message.senderId);
    if (message.senderId !== getState().me?.id) markDelivered(message.conversationId, message.seq);
  });
  current.on('message.updated', ({ message }: { message: Message }) => {
    patchMessage(message.id, () => message);
    const conversation = getState().conversations[message.conversationId];
    if (conversation?.lastMessage?.id === message.id) refetch(message.conversationId);
  });
  current.on('message.deleted', (p: { conversationId: string; messageId: string }) => {
    patchMessage(p.messageId, tombstone);
    refetch(p.conversationId);
  });
  current.on('message.hidden', (p: { conversationId: string; messageId: string }) => {
    patchMessage(p.messageId, () => null);
    refetch(p.conversationId);
  });
  const reaction = (add: boolean) => (p: { messageId: string; userId: string; emoji: string }) =>
    patchMessage(p.messageId, (m) => withReaction(m, p.userId, p.emoji, add));
  current.on('reaction.added', reaction(true));
  current.on('reaction.removed', reaction(false));
  const pin = (pinned: boolean) => (p: { messageId: string }) => {
    patchMessage(p.messageId, (m) => ({ ...m, pinned }));
    setState((s) => ({ pinTick: s.pinTick + 1 }));
  };
  current.on('message.pinned', pin(true));
  current.on('message.unpinned', pin(false));

  current.on('conversation.created', (p: { conversationId: string }) => refetch(p.conversationId));
  current.on('conversation.updated', (p: { conversationId: string }) => refetch(p.conversationId));
  current.on('conversation.members-added', (p: { conversationId: string }) => refetch(p.conversationId));
  current.on('conversation.member-role-changed', (p: { conversationId: string }) => refetch(p.conversationId));
  current.on('conversation.member-removed', (p: { conversationId: string; userId: string }) => {
    if (p.userId === getState().me?.id) forgetConversation(p.conversationId);
    else refetch(p.conversationId);
  });
  current.on('conversation.read-state', (p: { conversationId: string }) => refetch(p.conversationId));
  current.on('conversation.mute-changed', (p: { conversationId: string; mutedUntil: string | null }) =>
    patchConversation(p.conversationId, { mutedUntil: p.mutedUntil }),
  );
  current.on('conversation.draft', (p: { conversationId: string; draft: string | null; draftUpdatedAt: string | null }) =>
    patchConversation(p.conversationId, { draft: p.draft, draftUpdatedAt: p.draftUpdatedAt }),
  );
  current.on('conversation.cleared', (p: { conversationId: string }) => {
    refetch(p.conversationId);
    if (getState().timelines[p.conversationId]) void loadMessages(p.conversationId);
  });

  current.on('call.incoming', onIncomingCall);
  current.on('call.signal', (p: Parameters<typeof onCallSignal>[0]) => void onCallSignal(p));
  current.on('call.state', (p: Parameters<typeof onCallState>[0]) => void onCallState(p));
  current.on('presence.updated', (p: Presence) => applyPresence([p]));
  current.on('typing', (p: { conversationId: string; userId: string; typing: boolean }) => {
    if (!p.typing) return clearTyping(p.conversationId, p.userId);
    setState((s) => ({
      typing: {
        ...s.typing,
        [p.conversationId]: { ...s.typing[p.conversationId], [p.userId]: Date.now() + 5000 },
      },
    }));
  });
  current.on('receipt.read', (p: { conversationId: string; userId: string; seq: number }) =>
    setMemberPosition(p.conversationId, p.userId, { lastReadSeq: p.seq }),
  );
  current.on('receipt.delivered', (p: { conversationId: string; userId: string; seq: number }) =>
    setMemberPosition(p.conversationId, p.userId, { lastDeliveredSeq: p.seq }),
  );
  current.on('notification.created', ({ notification }: { notification: AppNotification }) => {
    setState((s) => ({ notificationTick: s.notificationTick + 1 }));
    void refreshNotificationCount();
    showSystemNotification(notification);
  });
  current.on('notifications.read', () => {
    setState((s) => ({ notificationTick: s.notificationTick + 1 }));
    void refreshNotificationCount();
  });

  sweep = setInterval(() => {
    const now = Date.now();
    for (const [conversationId, users] of Object.entries(getState().typing)) {
      for (const [userId, until] of Object.entries(users)) if (until < now) clearTyping(conversationId, userId);
    }
  }, 1000);
}

/** Browser notification while the tab is hidden. Message content is never included. */
function showSystemNotification(n: AppNotification): void {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted' || !document.hidden) return;
  const actor = (n.actorId && getState().users[n.actorId]?.displayName) || 'Someone';
  const text = {
    NEW_MESSAGE: `New message from ${actor}`,
    MENTION: `${actor} mentioned you`,
    GROUP_INVITATION: `${actor} added you to ${n.data.title ?? 'a group'}`,
    MESSAGE_REACTION: `${actor} reacted ${n.data.emoji ?? ''} to your message`,
  }[n.type];
  try {
    new Notification('Wasl', { body: text, tag: n.id });
  } catch {
    /* some mobile browsers only allow service worker notifications */
  }
}

export function disconnectRealtime(): void {
  dropCall();
  clearTimeout(retry);
  clearInterval(sweep);
  socket?.removeAllListeners();
  socket?.disconnect();
  socket = null;
  watched.clear();
}


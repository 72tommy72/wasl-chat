'use client';

import { useSyncExternalStore } from 'react';
import type {
  BlockedUser, ChatMessage, Conversation, ConversationDetail, Me, PublicUser,
} from './types';

export interface Timeline {
  items: ChatMessage[];
  cursor: string | null;
  hasMore: boolean;
  loaded: boolean;
  error?: string;
}
export interface State {
  me: Me | null;
  connected: boolean;
  conversations: Record<string, Conversation>;
  conversationsLoaded: boolean;
  conversationsError: string | null;
  conversationsCursor: string | null;
  details: Record<string, ConversationDetail>;
  users: Record<string, PublicUser>;
  timelines: Record<string, Timeline>;
  threads: Record<string, ChatMessage[]>;
  presence: Record<string, { online: boolean; lastSeenAt: string | null }>;
  /** conversationId → userId → when the indicator expires */
  typing: Record<string, Record<string, number>>;
  blocked: Record<string, BlockedUser>;
  unreadNotifications: number;
  /** Bumped when a notification arrives, so open lists refetch. */
  notificationTick: number;
  sessionTick: number;
  pinTick: number;
  /** Ids of the messages I starred. */
  starred: Record<string, true>;
  starTick: number;
}

const empty = (): State => ({
  me: null,
  connected: false,
  conversations: {},
  conversationsLoaded: false,
  conversationsError: null,
  conversationsCursor: null,
  details: {},
  users: {},
  timelines: {},
  threads: {},
  presence: {},
  typing: {},
  blocked: {},
  unreadNotifications: 0,
  notificationTick: 0,
  sessionTick: 0,
  pinTick: 0,
  starred: {},
  starTick: 0,
});

let state = empty();
const listeners = new Set<() => void>();
const serverState = empty();

export const getState = (): State => state;

export function setState(patch: Partial<State> | ((current: State) => Partial<State>)): void {
  const next = typeof patch === 'function' ? patch(state) : patch;
  if (Object.keys(next).length === 0) return;
  state = { ...state, ...next };
  listeners.forEach((listener) => listener());
}

export function resetState(): void {
  state = empty();
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The selector must return a value that is stable while the state is unchanged. */
export function useStore<T>(selector: (state: State) => T): T {
  return useSyncExternalStore(subscribe, () => selector(state), () => selector(serverState));
}

export function rememberUsers(users: PublicUser[]): void {
  if (users.length === 0) return;
  setState((s) => ({ users: { ...s.users, ...Object.fromEntries(users.map((u) => [u.id, u])) } }));
}

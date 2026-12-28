'use client';

import { api, readTokens, setSignedOutHandler, writeTokens } from './api';
import { loadBlocks, loadConversations, loadStarred, resetChatCaches } from './chat';
import { resetStories } from './stories';
import { connectRealtime, disconnectRealtime, refreshNotificationCount } from './realtime';
import { getState, resetState, setState } from './store';
import type { Me } from './types';

function clear(): void {
  disconnectRealtime();
  writeTokens(null);
  resetChatCaches();
  resetStories();
  resetState();
}

/** The session ended without the user asking: explain why. */
function ended(reason: string): void {
  clear();
  window.location.replace(`/signed-out?reason=${encodeURIComponent(reason)}`);
}

let starting: Promise<boolean> | null = null;

/** Loads the signed-in user and opens the realtime connection. False: not signed in. */
export function startSession(): Promise<boolean> {
  setSignedOutHandler(ended);
  if (getState().me) return Promise.resolve(true);
  if (!readTokens()) return Promise.resolve(false);
  starting ??= (async () => {
    const me = await api<Me>('/users/me');
    setState({ me });
    connectRealtime(ended);
    void loadConversations();
  void loadStarred().catch(() => undefined);
    void loadBlocks().catch(() => undefined);
    void refreshNotificationCount();
    return true;
  })().finally(() => {
    starting = null;
  });
  return starting;
}

export async function signOut(everywhere = false): Promise<void> {
  disconnectRealtime();
  try {
    await api(everywhere ? '/auth/logout-all' : '/auth/logout', { method: 'POST' });
  } catch {
    /* the local session is removed either way */
  }
  clear();
  window.location.replace('/login');
}

/** After the server already ended the session (password change, account deletion). */
export function leave(path: string): void {
  clear();
  window.location.replace(path);
}

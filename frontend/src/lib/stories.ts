'use client';

import { useSyncExternalStore } from 'react';
import { api, upload } from './api';
import { rememberUsers } from './store';
import type { StoryGroup } from './types';

/** The story feed: mine and my contacts', refreshed on a timer and after every change. */
let groups: StoryGroup[] = [];
let loaded = false;
const listeners = new Set<() => void>();
const empty: StoryGroup[] = [];

function publish(next: StoryGroup[]): void {
  groups = next;
  loaded = true;
  listeners.forEach((listener) => listener());
}

export function useStories(): { groups: StoryGroup[]; loaded: boolean } {
  const list = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => groups,
    () => empty,
  );
  return { groups: list, loaded };
}

export async function loadStories(): Promise<void> {
  const next = await api<StoryGroup[]>('/stories');
  rememberUsers(next.map((group) => group.user));
  publish(next);
}

export function resetStories(): void {
  groups = [];
  loaded = false;
  listeners.forEach((listener) => listener());
}

export async function postTextStory(text: string): Promise<void> {
  await api('/stories/text', { method: 'POST', body: { text } });
  await loadStories();
}

export async function postPhotoStory(file: File, caption: string, onProgress?: (percent: number) => void): Promise<void> {
  await upload('/stories/photo', file, file.name, { onProgress, fields: caption ? { caption } : undefined });
  await loadStories();
}

export async function deleteStory(id: string): Promise<void> {
  await api(`/stories/${id}`, { method: 'DELETE' });
  await loadStories();
}

/** Marks a story as seen: the ring goes grey at once, the server is told in the background. */
export function markStoryViewed(id: string): void {
  publish(
    groups.map((group) => {
      const stories = group.stories.map((story) => (story.id === id ? { ...story, viewed: true } : story));
      return { ...group, stories, hasUnviewed: stories.some((story) => !story.viewed) };
    }),
  );
  void api(`/stories/${id}/view`, { method: 'POST' }).catch(() => undefined);
}

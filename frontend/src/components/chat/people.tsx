'use client';

import { useState, type ReactNode } from 'react';
import { api } from '@/lib/api';
import { useAsync, useDebounced } from '@/lib/hooks';
import { sortedConversations } from './list';
import { rememberUsers, useStore } from '@/lib/store';
import type { PublicUser } from '@/lib/types';
import { Avatar, Check, cx, ErrorNote, Icon, Loading, SectionTitle } from '../ui';

export function PersonLine({ user, trailing, subtitle }: { user: PublicUser; trailing?: ReactNode; subtitle?: string }) {
  const online = useStore((s) => s.presence[user.id]?.online);
  return (
    <span className="w-full flex items-center justify-between gap-space-md min-h-14 py-space-sm px-space-xs">
      <span className="flex items-center gap-space-md min-w-0">
        <Avatar name={user.displayName} url={user.avatarUrl} size={44} online={online} ring="ring-surface" />
        <span className="flex flex-col min-w-0 text-left">
          <span className="text-name-md truncate">{user.displayName}</span>
          <span className="text-caption-sm text-secondary truncate">{subtitle ?? `@${user.username}`}</span>
        </span>
      </span>
      {trailing}
    </span>
  );
}

/**
 * People you chat with, plus search by name or @username. With `selected`, rows toggle a
 * selection; otherwise clicking a row calls `onPick`.
 */
export function PeoplePicker({
  selected, onToggle, onPick, exclude = [], max = 100,
}: {
  selected?: PublicUser[]; onToggle?: (user: PublicUser) => void; onPick?: (user: PublicUser) => void;
  exclude?: string[]; max?: number;
}) {
  const [query, setQuery] = useState('');
  const q = useDebounced(query.trim().replace(/^@/, ''));
  const conversations = useStore((s) => s.conversations);
  const meId = useStore((s) => s.me?.id);
  const search = useAsync(async () => {
    if (q.length < 2) return [];
    const result = await api<{ data: PublicUser[] }>('/search/users', { query: { q } });
    rememberUsers(result.data);
    return result.data;
  }, [q]);
  const contacts = sortedConversations(conversations).flatMap((c) => (c.peer?.active ? [c.peer] : []));
  const list = (q.length >= 2 ? (search.data ?? []) : contacts).filter((u) => u.id !== meId && !exclude.includes(u.id));
  const isSelected = (id: string) => !!selected?.some((u) => u.id === id);
  return (
    <div className="flex flex-col gap-space-sm">
      <div className="relative flex items-center w-full h-12 rounded-xl bg-surface-container-low focus-within:bg-surface-container shadow-sm">
        <Icon name="search" className="absolute left-space-md text-[20px] text-secondary" />
        <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} maxLength={100} placeholder="Search name or @username" aria-label="Search people" className="w-full h-full pl-11 pr-11 bg-transparent placeholder:text-secondary focus:outline-none" />
        {query && <button type="button" aria-label="Clear" onClick={() => setQuery('')} className="absolute right-space-sm w-9 h-9 flex items-center justify-center text-secondary"><Icon name="cancel" className="text-[18px]" /></button>}
      </div>
      {selected && selected.length > 0 && (
        <>
          <div className="flex gap-space-sm overflow-x-auto py-space-xs">
            {selected.map((u) => (
              <span key={u.id} className="shrink-0 flex items-center gap-1.5 h-8 pl-1 pr-1.5 bg-surface-container rounded-full shadow-sm">
                <Avatar name={u.displayName} url={u.avatarUrl} size={24} />
                <span className="text-caption-sm-bold text-primary-container">{u.displayName.split(' ')[0]}</span>
                <button type="button" aria-label={`Remove ${u.displayName}`} onClick={() => onToggle?.(u)} className="w-5 h-5 flex items-center justify-center text-primary"><Icon name="close" className="text-[15px]" /></button>
              </span>
            ))}
          </div>
          <p className="text-caption-sm text-secondary">{selected.length} selected · up to {max}</p>
        </>
      )}
      <SectionTitle aside={list.length ? `${list.length} found` : undefined}>{q.length >= 2 ? 'People' : 'Contacts'}</SectionTitle>
      {search.error && <ErrorNote error={search.error} onRetry={search.reload} />}
      {search.loading && q.length >= 2 ? <Loading /> : (
        <ul className="flex flex-col">
          {list.map((u) => (
            <li key={u.id}>
              <button type="button" aria-pressed={selected ? isSelected(u.id) : undefined}
                disabled={!!selected && !isSelected(u.id) && selected.length >= max}
                onClick={() => (selected ? onToggle?.(u) : onPick?.(u))}
                className={cx('w-full rounded-xl hover:bg-surface-container-low disabled:opacity-40', isSelected(u.id) && 'bg-surface-container-low')}>
                <PersonLine user={u} trailing={selected && <Check on={isSelected(u.id)} />} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {list.length === 0 && !search.loading && (
        <p className="flex items-center justify-center gap-space-xs py-space-md text-caption-sm text-on-surface-variant text-center">
          <Icon name="info" className="text-[16px]" />{q.length >= 2 ? 'No people found.' : 'Find people by their name or @username'}
        </p>
      )}
    </div>
  );
}

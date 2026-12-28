'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { conversationName } from '@/components/chat/list';
import { RichText } from '@/components/chat/message';
import { PersonLine } from '@/components/chat/people';
import { Page } from '@/components/shell';
import { attempt, Avatar, Card, cx, Empty, ErrorNote, Icon, Loading, SectionTitle } from '@/components/ui';
import { api } from '@/lib/api';
import { startDirect } from '@/lib/chat';
import { listTime, previewText } from '@/lib/format';
import { useAsync, useDebounced, useNameOf } from '@/lib/hooks';
import { rememberUsers, useStore } from '@/lib/store';
import type { Conversation, Message, Page as ApiPage, PublicUser } from '@/lib/types';

const TABS = ['All', 'People', 'Chats', 'Messages'] as const;

export default function Search() {
  const router = useRouter();
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<(typeof TABS)[number]>('All');
  const [more, setMore] = useState<Message[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const q = useDebounced(query.trim(), 400);
  const nameOf = useNameOf();
  const conversations = useStore((s) => s.conversations);
  const result = useAsync(async () => {
    setMore([]);
    setCursor(null);
    if (q.length < 2) return null;
    const [people, chats, messages] = await Promise.all([
      api<{ data: PublicUser[] }>('/search/users', { query: { q } }),
      api<{ data: Conversation[] }>('/search/conversations', { query: { q } }),
      api<ApiPage<Message>>('/search/messages', { query: { q, limit: 20 } }),
    ]);
    rememberUsers(people.data);
    setCursor(messages.page.nextCursor);
    return { people: people.data, chats: chats.data, messages: messages.data };
  }, [q]);
  const data = result.data;
  const messages = [...(data?.messages ?? []), ...more];
  const show = (name: (typeof TABS)[number]) => tab === 'All' || tab === name;
  const loadMore = () =>
    attempt(api<ApiPage<Message>>('/search/messages', { query: { q, cursor, limit: 20 } }).then((page) => { setMore((m) => [...m, ...page.data]); setCursor(page.page.nextCursor); }));

  return (
    <Page title="Search" back="/conversations">
      <div className="relative flex items-center w-full h-12 rounded-xl bg-surface-container-lowest shadow-sm focus-within:shadow-md">
        <Icon name="search" className="absolute left-space-lg text-[20px] text-primary-container" />
        <input autoFocus value={query} maxLength={100} onChange={(e) => setQuery(e.target.value)} placeholder="Search everything..." aria-label="Search everything" className="w-full h-full pl-12 pr-12 bg-transparent placeholder:text-outline focus:outline-none" />
        {query && <button type="button" aria-label="Clear" onClick={() => setQuery('')} className="absolute right-space-sm w-8 h-8 flex items-center justify-center rounded-full bg-surface-container text-on-surface-variant"><Icon name="close" className="text-[16px]" /></button>}
      </div>
      <div role="tablist" className="flex gap-space-xs overflow-x-auto">
        {TABS.map((t) => (
          <button key={t} type="button" role="tab" aria-selected={tab === t} onClick={() => setTab(t)} className={cx('h-8 px-space-md text-caption-sm-bold shrink-0', tab === t ? 'rounded-full bg-primary-container text-on-primary shadow-sm' : 'rounded-xl bg-surface-container')}>{t}</button>
        ))}
      </div>
      {result.error && <ErrorNote error={result.error} onRetry={result.reload} />}
      {q.length < 2 ? <Empty icon="search" title="Search Wasl" text="Type at least 2 characters to find people, chats and messages." />
      : result.loading ? <Loading />
      : data && (
        <>
          {show('People') && data.people.length > 0 && (
            <section className="flex flex-col gap-space-xs">
              <SectionTitle aside={`${data.people.length} found`}>People</SectionTitle>
              <Card>
                {data.people.map((u) => (
                  <div key={u.id} className="flex items-center px-space-sm">
                    <Link href={`/users/${u.id}`} className="flex-1 min-w-0"><PersonLine user={u} /></Link>
                    <button type="button" aria-label={`Message ${u.displayName}`} onClick={() => attempt(startDirect(u.id).then((d) => router.push(`/conversations/${d.id}`)))} className="w-11 h-11 flex items-center justify-center text-secondary"><Icon name="chat_bubble" className="text-[20px]" /></button>
                  </div>
                ))}
              </Card>
            </section>
          )}
          {show('Chats') && data.chats.length > 0 && (
            <section className="flex flex-col gap-space-xs">
              <SectionTitle aside={`${data.chats.length} found`}>Chats</SectionTitle>
              <Card>
                {data.chats.map((c) => (
                  <Link key={c.id} href={`/conversations/${c.id}`} className="flex items-center gap-space-md p-space-md hover:bg-surface-container-low">
                    <Avatar name={conversationName(c)} url={c.type === 'GROUP' ? c.avatarUrl : c.peer?.avatarUrl} group={c.type === 'GROUP'} size={44} />
                    <span className="flex-1 min-w-0 flex flex-col">
                      <span className="text-name-md truncate"><RichText text={conversationName(c)} highlight={q} /></span>
                      <span className="text-caption-sm text-secondary">{c.type === 'GROUP' ? `${c.memberCount} members` : `@${c.peer?.username}`}</span>
                    </span>
                    <span className="text-timestamp-xs text-secondary">{listTime(c.lastActivityAt)}</span>
                  </Link>
                ))}
              </Card>
            </section>
          )}
          {show('Messages') && messages.length > 0 && (
            <section className="flex flex-col gap-space-xs">
              <SectionTitle aside={`${messages.length}${cursor ? '+' : ''} matches`}>Messages</SectionTitle>
              <Card>
                {messages.map((m) => {
                  const chat = conversations[m.conversationId] ?? data.chats.find((c) => c.id === m.conversationId);
                  const target = m.threadRootId ? `thread=${m.threadRootId}` : `message=${m.id}`;
                  return (
                    <Link key={m.id} href={`/conversations/${m.conversationId}?${target}`} className="p-space-md flex flex-col gap-1 hover:bg-surface-container-low">
                      <span className="flex items-center justify-between gap-space-sm">
                        <span className="flex items-center gap-1.5 min-w-0"><span className="text-name-md truncate">{chat ? conversationName(chat) : 'Chat'}</span><span className="text-outline">·</span><span className="text-caption-sm-bold text-primary truncate">{nameOf(m.senderId)}</span></span>
                        <span className="text-timestamp-xs text-secondary shrink-0">{listTime(m.createdAt)}</span>
                      </span>
                      <span className="text-body-md text-on-surface-variant line-clamp-3 break-words"><RichText text={previewText(m)} highlight={q} /></span>
                    </Link>
                  );
                })}
              </Card>
              {cursor && <button type="button" onClick={loadMore} className="self-center py-space-sm text-caption-sm-bold text-primary">Load more</button>}
            </section>
          )}
          {(tab === 'All' ? data.people.length + data.chats.length + messages.length : tab === 'People' ? data.people.length : tab === 'Chats' ? data.chats.length : messages.length) === 0 && (
            <Empty icon="search_off" title="No results" text={`Nothing matches “${q}”.`} />
          )}
        </>
      )}
    </Page>
  );
}

'use client';

import Link from 'next/link';
import { Page } from '@/components/shell';
import { Avatar, Empty, ErrorNote, Icon, Loading, attempt } from '@/components/ui';
import { api } from '@/lib/api';
import { setStarred } from '@/lib/chat';
import { whenLabel, previewText } from '@/lib/format';
import { useAsync, useNameOf } from '@/lib/hooks';
import { useStore } from '@/lib/store';
import type { Message } from '@/lib/types';

function Starred() {
  const tick = useStore((s) => s.starTick);
  const nameOf = useNameOf();
  const users = useStore((s) => s.users);
  const { data, error, loading, reload } = useAsync(() => api<Message[]>('/starred'), [tick]);
  return (
    <Page title="Starred messages" back="/conversations">
      {error && <ErrorNote error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data?.length === 0 && <Empty icon="star" title="No starred messages" text="Open a message’s menu and choose Star to keep it here." />}
      <ul className="flex flex-col gap-space-sm">
        {data?.map((m) => (
          <li key={m.id} className="rounded-xl bg-surface-container-lowest shadow-sm p-space-md flex items-start gap-space-md">
            <Avatar name={nameOf(m.senderId)} url={users[m.senderId]?.avatarUrl} size={40} />
            <Link href={`/conversations/${m.conversationId}?message=${m.id}`} className="flex-1 min-w-0 flex flex-col gap-0.5">
              <span className="flex items-baseline justify-between gap-space-sm"><span className="text-name-md truncate">{nameOf(m.senderId, 'You')}</span><span className="text-timestamp-xs text-outline shrink-0">{whenLabel(m.createdAt)}</span></span>
              <span className="text-body-md text-on-surface-variant line-clamp-3 break-words">{previewText(m)}</span>
            </Link>
            <button type="button" aria-label="Remove star" onClick={() => attempt(setStarred(m, false), 'Removed from starred')} className="w-9 h-9 rounded-full hover:bg-surface-container flex items-center justify-center shrink-0"><Icon name="star" fill className="text-[22px] text-[#f59e0b]" /></button>
          </li>
        ))}
      </ul>
    </Page>
  );
}

export default function StarredPage() {
  return <Starred />;
}

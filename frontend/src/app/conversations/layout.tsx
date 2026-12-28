'use client';

import { useParams } from 'next/navigation';
import type { CSSProperties, ReactNode } from 'react';
import { ConversationList } from '@/components/chat/list';
import { AppShell, RequireAuth } from '@/components/shell';
import { ResizeHandle, useColumnWidth } from '@/components/resize';
import { cx } from '@/components/ui';

function Columns({ children }: { children: ReactNode }) {
  const { conversationId } = useParams<{ conversationId?: string }>();
  const list = useColumnWidth('list', 360, 260, 560);
  return (
    <div className="flex-1 min-h-0 flex">
      <div style={{ '--list-w': `${list.width}px` } as CSSProperties} className={cx('relative md:w-[var(--list-w)] md:shrink-0 md:block min-h-0 md:shadow-[1px_0_0_0_rgba(79,70,229,0.06)] z-10', conversationId ? 'hidden' : 'w-full')}>
        <ConversationList activeId={conversationId} />
        <ResizeHandle edge="right" width={list.width} onChange={list.set} onReset={list.reset} label="Resize chat list" />
      </div>
      <div className={cx('flex-1 min-w-0 min-h-0 md:flex', conversationId ? 'flex' : 'hidden')}>{children}</div>
    </div>
  );
}

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <RequireAuth>
      <AppShell>
        <Columns>{children}</Columns>
      </AppShell>
    </RequireAuth>
  );
}

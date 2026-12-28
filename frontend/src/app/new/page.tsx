'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { PeoplePicker } from '@/components/chat/people';
import { Page } from '@/components/shell';
import { attempt, Icon } from '@/components/ui';
import { startDirect } from '@/lib/chat';

export default function NewChat() {
  const router = useRouter();
  return (
    <Page title="New Chat" back="/conversations">
      <Link href="/new/group" className="flex items-center gap-space-md rounded-xl bg-surface-container-low p-space-md shadow-sm hover:bg-surface-container">
        <span className="w-11 h-11 rounded-full bg-surface-container-high text-primary flex items-center justify-center"><Icon name="group_add" className="text-[22px]" /></span>
        <span className="flex-1 flex flex-col"><span className="text-name-md">New group</span><span className="text-caption-sm text-on-surface-variant">Chat with up to 256 members</span></span>
        <Icon name="chevron_right" className="text-[20px] text-outline" />
      </Link>
      <PeoplePicker onPick={(u) => attempt(startDirect(u.id).then((d) => router.push(`/conversations/${d.id}`)))} />
    </Page>
  );
}

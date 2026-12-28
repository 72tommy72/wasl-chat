'use client';

import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import { conversationName } from '@/components/chat/list';
import { ReportDialog } from '@/components/chat/dialogs';
import { Page } from '@/components/shell';
import { attempt, Avatar, Button, Card, Confirm, ErrorNote, Loading, Row } from '@/components/ui';
import { api } from '@/lib/api';
import { setBlocked, startDirect } from '@/lib/chat';
import { lastSeen } from '@/lib/format';
import { useAsync } from '@/lib/hooks';
import { watchPresence } from '@/lib/realtime';
import { rememberUsers, useStore } from '@/lib/store';
import type { PublicUser } from '@/lib/types';

export default function UserProfile() {
  const { userId } = useParams<{ userId: string }>();
  const router = useRouter();
  const connected = useStore((s) => s.connected);
  const presence = useStore((s) => s.presence[userId]);
  const blocked = useStore((s) => !!s.blocked[userId]);
  const meId = useStore((s) => s.me?.id);
  const direct = useStore((s) => Object.values(s.conversations).find((c) => c.peer?.id === userId));
  const [dialog, setDialog] = useState<'block' | 'report'>();
  const { data: user, error, reload } = useAsync(async () => {
    const result = await api<PublicUser>(`/users/${userId}`);
    rememberUsers([result]);
    return result;
  }, [userId]);
  useAsync(() => watchPresence([userId]), [userId, connected]);
  const first = user?.displayName.split(' ')[0] ?? '';
  const message = () => attempt(startDirect(userId).then((d) => router.push(`/conversations/${d.id}`)));
  return (
    <Page title="User Profile" back={() => router.back()}>
      {error && <ErrorNote error={error} onRetry={reload} />}
      {!user && !error && <Loading />}
      {user && (
        <>
          <div className="flex flex-col items-center text-center gap-1">
            <Avatar name={user.displayName} url={user.avatarUrl} size={96} online={presence?.online} ring="ring-surface" />
            <h2 className="text-title-lg mt-space-sm">{user.displayName}</h2>
            <span className="text-caption-sm text-on-surface-variant">@{user.username}</span>
            {user.active && <span className="px-3 py-1 rounded-full bg-surface-container-low text-timestamp-xs text-on-surface-variant">{presence?.online ? 'Active now' : lastSeen(false, presence?.lastSeenAt ?? user.lastSeenAt)}</span>}
          </div>
          {user.bio && <p className="rounded-xl bg-surface-container-lowest shadow-sm p-space-lg text-center break-words whitespace-pre-wrap">{user.bio}</p>}
          {userId !== meId && user.active && (
            <>
              <Button icon="chat_bubble" onClick={message}>Message</Button>
              {direct && <Card><Row icon="photo_library" title={`Chat with ${conversationName(direct).split(' ')[0]}: media and settings`} href={`/conversations/${direct.id}?panel=info`} /></Card>}
              <Card>
                <Row icon="block" danger title={blocked ? `Unblock ${first}` : `Block ${first}`} subtitle="Prevent messages" onClick={() => (blocked ? attempt(setBlocked(user, false), 'Unblocked') : setDialog('block'))} />
                <Row icon="flag" danger title={`Report ${first}`} subtitle="Flag inappropriate content or spam" onClick={() => setDialog('report')} />
              </Card>
            </>
          )}
          {dialog === 'block' && <Confirm danger title={`Block ${first}?`} text="You won’t be able to message each other." action="Block" onClose={() => setDialog(undefined)} onConfirm={() => setBlocked(user, true)} />}
          {dialog === 'report' && <ReportDialog target={{ userId }} user={user} onClose={() => setDialog(undefined)} />}
        </>
      )}
    </Page>
  );
}

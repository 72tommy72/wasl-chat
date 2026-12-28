'use client';

import { useEffect, useState } from 'react';
import { Page } from '@/components/shell';
import { attempt, Avatar, Card, Empty, Icon, SectionTitle, Toggle } from '@/components/ui';
import { api } from '@/lib/api';
import { loadBlocks, setBlocked } from '@/lib/chat';
import { shortDate } from '@/lib/format';
import { setState, useStore } from '@/lib/store';
import type { Me } from '@/lib/types';

export default function Privacy() {
  const me = useStore((s) => s.me)!;
  const map = useStore((s) => s.blocked);
  const [busy, setBusy] = useState(false);
  useEffect(() => attempt(loadBlocks()), []);
  const blocked = Object.values(map).sort((a, b) => b.blockedAt.localeCompare(a.blockedAt));
  const receipts = (readReceipts: boolean) => {
    setBusy(true);
    attempt(api<Me>('/users/me', { method: 'PATCH', body: { readReceipts } }).then((next) => setState({ me: next })).finally(() => setBusy(false)));
  };
  return (
    <Page title="Privacy" back="/settings">
      <section className="bg-surface-container-lowest rounded-xl shadow-sm p-space-lg flex flex-col gap-space-sm">
        <div className="flex items-center justify-between"><span className="text-name-md">Read receipts</span><Toggle label="Read receipts" checked={me.readReceipts} disabled={busy} onChange={receipts} /></div>
        <p className="text-caption-sm text-on-surface-variant">If you turn this off, you won’t send or see read receipts in one-to-one chats. Groups always show them.</p>
      </section>
      <div className="rounded-xl bg-surface-container-high p-space-lg flex gap-space-md shadow-sm">
        <span className="w-8 h-8 rounded-full bg-surface-container-lowest text-primary flex items-center justify-center"><Icon name="visibility" className="text-[20px]" /></span>
        <div className="flex flex-col"><span className="text-body-md">Online and last seen</span><span className="text-caption-sm text-on-surface-variant">Only people you share a chat with can see them.</span></div>
      </div>
      <section className="flex flex-col gap-space-xs">
        <SectionTitle>Blocked · {blocked.length}</SectionTitle>
        {blocked.length === 0 ? <Card><Empty icon="shield" title="Nobody is blocked" /></Card> : (
          <Card>
            {blocked.map((u) => (
              <div key={u.id} className="flex items-center gap-space-md p-space-md">
                <Avatar name={u.displayName} url={u.avatarUrl} size={40} />
                <div className="flex-1 min-w-0 flex flex-col"><span className="text-name-md truncate">{u.displayName}</span><span className="text-caption-sm text-on-surface-variant">Blocked {shortDate(u.blockedAt)}</span></div>
                <button type="button" onClick={() => attempt(setBlocked(u, false), 'Unblocked')} className="min-h-9 px-space-md rounded-lg bg-surface-container text-primary text-caption-sm-bold">Unblock</button>
              </div>
            ))}
          </Card>
        )}
        <p className="flex gap-space-sm px-space-xs pt-space-xs text-caption-sm text-on-surface-variant"><Icon name="shield" className="text-[18px]" />Blocked contacts cannot send you direct messages.</p>
      </section>
    </Page>
  );
}

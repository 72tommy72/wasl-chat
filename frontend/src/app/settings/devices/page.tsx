'use client';

import { useState } from 'react';
import { Page } from '@/components/shell';
import { attempt, Button, Card, Confirm, ErrorNote, Icon, Loading, SectionTitle } from '@/components/ui';
import { api } from '@/lib/api';
import { ago, shortDate } from '@/lib/format';
import { useAsync } from '@/lib/hooks';
import { signOut } from '@/lib/session';
import { useStore } from '@/lib/store';
import type { Session } from '@/lib/types';

export default function Devices() {
  const tick = useStore((s) => s.sessionTick);
  const { data, error, loading, reload } = useAsync(() => api<{ data: Session[] }>('/auth/sessions'), [tick]);
  const [target, setTarget] = useState<Session | 'all'>();
  const sessions = data?.data ?? [];
  const current = sessions.filter((s) => s.current);
  const others = sessions.filter((s) => !s.current);
  const name = (s: Session) => s.deviceName ?? s.userAgent ?? 'Unknown device';
  const row = (s: Session) => (
    <div key={s.id} className="flex items-center gap-space-md p-space-md">
      <span className="w-11 h-11 rounded-xl bg-surface-container text-primary flex items-center justify-center"><Icon name={/iOS|Android|iPhone/.test(name(s)) ? 'smartphone' : 'computer'} className="text-[22px]" /></span>
      <div className="flex-1 min-w-0 flex flex-col">
        <span className="flex items-center gap-space-sm min-w-0"><span className="text-name-md truncate">{name(s)}</span>{(s.current || s.online) && <span className="shrink-0 flex items-center gap-1 px-2 py-0.5 rounded-full bg-surface-container text-timestamp-xs"><span className="w-1.5 h-1.5 rounded-full bg-online" />Active now</span>}</span>
        <span className="text-caption-sm text-on-surface-variant truncate">{s.current || s.online ? 'This session is in use' : `Last active ${ago(s.lastUsedAt)}`}{s.ipAddress && ` · ${s.ipAddress}`}</span>
        <span className="text-timestamp-xs text-outline">Signed in {shortDate(s.createdAt)}</span>
      </div>
      {!s.current && <button type="button" onClick={() => setTarget(s)} className="min-h-11 text-caption-sm-bold text-error">Sign out</button>}
    </div>
  );
  return (
    <Page title="Devices" back="/settings">
      <div className="rounded-xl bg-surface-container-high/70 p-space-md flex items-center gap-space-md shadow-sm">
        <span className="w-10 h-10 rounded-full bg-surface-container-lowest text-primary flex items-center justify-center"><Icon name="verified_user" className="text-[20px]" /></span>
        <div className="flex flex-col"><span className="text-name-md">Signed-in sessions</span><span className="text-caption-sm text-on-surface-variant">{sessions.length} devices can access your account</span></div>
      </div>
      {error && <ErrorNote error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {current.length > 0 && <section className="flex flex-col gap-space-xs"><SectionTitle aside="Current session">This device</SectionTitle><Card>{current.map(row)}</Card></section>}
      {others.length > 0 && <section className="flex flex-col gap-space-xs"><SectionTitle aside={`${others.length} active`}>Other devices</SectionTitle><Card>{others.map(row)}</Card></section>}
      <div className="flex flex-col gap-space-xs">
        <Button variant="danger-soft" icon="logout" onClick={() => setTarget('all')}>Sign out of all devices</Button>
        <p className="text-caption-sm text-on-surface-variant text-center">You’ll need to sign in again here too.</p>
      </div>
      {target && (
        <Confirm danger onClose={() => setTarget(undefined)} action="Sign out"
          title={target === 'all' ? 'Sign out everywhere?' : `Sign out ${name(target)}?`}
          text={target === 'all' ? 'Every device, including this one, is signed out.' : 'That device will have to sign in again.'}
          onConfirm={async () => {
            if (target === 'all') await signOut(true);
            else { await api(`/auth/sessions/${target.id}`, { method: 'DELETE' }); attempt(reload()); }
          }} />
      )}
    </Page>
  );
}

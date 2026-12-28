'use client';

import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { AuthLayout } from '@/components/auth';
import { PhotoPicker } from '@/components/photo';
import { RequireAuth } from '@/components/shell';
import { Button, ErrorNote, Field } from '@/components/ui';
import { api, errorText } from '@/lib/api';
import { setState, useStore } from '@/lib/store';
import type { Me } from '@/lib/types';

function SetUp() {
  const router = useRouter();
  const me = useStore((s) => s.me)!;
  const [displayName, setDisplayName] = useState(me.displayName);
  const [bio, setBio] = useState(me.bio ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      const next = await api<Me>('/users/me', { method: 'PATCH', body: { displayName: displayName.trim(), bio: bio.trim() } });
      setState({ me: next });
      router.replace('/conversations');
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };
  return (
    <>
      <div>
        <div className="flex gap-space-xs mb-space-md" aria-hidden="true">{[1, 2, 3, 4].map((n) => <span key={n} className="h-1 w-6 rounded-full bg-primary-container" />)}</div>
        <h2 className="text-title-lg">Make it yours</h2>
        <p className="text-body-md text-on-surface-variant">Set up how friends and team members see you on Wasl.</p>
      </div>
      <PhotoPicker name={me.displayName} url={me.avatarUrl} path="/users/me/avatar" onChange={(avatarUrl) => setState({ me: { ...me, avatarUrl } })} />
      {error && <ErrorNote error={error} />}
      <form onSubmit={submit} className="flex flex-col gap-space-md">
        <Field label="Display name" aside="Visible to everyone" required maxLength={64} value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
        <label className="flex flex-col gap-space-xs">
          <span className="flex justify-between"><span className="text-caption-sm-bold">Bio</span><span className="text-timestamp-xs text-on-surface-variant">Optional</span></span>
          <textarea maxLength={280} rows={3} value={bio} onChange={(e) => setBio(e.target.value)} placeholder="About you (e.g. Design Lead @ studio, loves espresso & typography)" className="rounded-xl bg-surface-container-low p-space-md text-body-md shadow-sm resize-none focus:outline-none focus:ring-2 focus:ring-primary-container/60" />
          <span className="text-timestamp-xs text-on-surface-variant text-right">{bio.length}/280</span>
        </label>
        <Button type="submit" busy={busy} iconAfter="arrow_forward">Start chatting</Button>
        <Button variant="ghost" onClick={() => router.replace('/conversations')}>Skip for now</Button>
      </form>
    </>
  );
}

export default function Page() {
  return (
    <AuthLayout screen="Set Up Profile">
      <RequireAuth><SetUp /></RequireAuth>
    </AuthLayout>
  );
}

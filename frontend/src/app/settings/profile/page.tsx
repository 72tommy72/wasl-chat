'use client';

import { useState, type FormEvent } from 'react';
import { PhotoPicker } from '@/components/photo';
import { Page } from '@/components/shell';
import { Button, Field, Icon, toast } from '@/components/ui';
import { api, ApiError, errorText } from '@/lib/api';
import { setState, useStore } from '@/lib/store';
import type { Me } from '@/lib/types';

export default function EditProfile() {
  const me = useStore((s) => s.me)!;
  const [form, setForm] = useState({ displayName: me.displayName, username: me.username, bio: me.bio ?? '' });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const changed = form.displayName !== me.displayName || form.username !== me.username || form.bio !== (me.bio ?? '');
  const save = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setErrors({});
    try {
      const next = await api<Me>('/users/me', {
        method: 'PATCH',
        body: { displayName: form.displayName.trim(), bio: form.bio.trim(), ...(form.username !== me.username ? { username: form.username } : {}) },
      });
      setState({ me: next });
      setForm({ displayName: next.displayName, username: next.username, bio: next.bio ?? '' });
      toast('Profile saved');
    } catch (e) {
      if (e instanceof ApiError && e.code === 'USERNAME_TAKEN') setErrors({ username: 'This username is already taken' });
      else toast(errorText(e), 'error');
    }
    setBusy(false);
  };
  return (
    <Page title="Edit Profile" back="/settings">
      <div className="bg-surface-container-lowest rounded-xl shadow-sm p-space-xl flex flex-col gap-space-lg">
        <PhotoPicker name={me.displayName} url={me.avatarUrl} path="/users/me/avatar" onChange={(avatarUrl) => setState({ me: { ...me, avatarUrl } })} />
        <form onSubmit={save} className="flex flex-col gap-space-lg">
          <Field label="Display name" required maxLength={64} value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} />
          <Field label="Username" required pattern="[a-z0-9_]{3,30}" maxLength={30} leading="@" value={form.username} error={errors.username} onChange={(e) => setForm({ ...form, username: e.target.value.toLowerCase() })} hint="3–30 characters: lowercase letters, numbers and _" />
          <label className="flex flex-col gap-space-xs">
            <span className="text-caption-sm-bold">Bio</span>
            <textarea rows={3} maxLength={280} value={form.bio} onChange={(e) => setForm({ ...form, bio: e.target.value })} className="rounded-xl bg-surface-container-low p-space-md shadow-sm resize-none focus:outline-none focus:ring-2 focus:ring-primary-container/60" />
            <span className="text-right text-timestamp-xs text-on-surface-variant">{form.bio.length}/280</span>
          </label>
          <Field label="Email" value={me.email} readOnly hint="Email cannot be changed."
            trailing={me.emailVerified ? <span className="flex items-center gap-1 text-caption-sm-bold text-primary"><Icon name="check_circle" className="text-[16px]" />Verified</span> : undefined} inputClass={me.emailVerified ? 'pr-28' : ''} />
          <Button type="submit" className="self-end" icon="check" busy={busy} disabled={!changed}>Save changes</Button>
        </form>
      </div>
    </Page>
  );
}

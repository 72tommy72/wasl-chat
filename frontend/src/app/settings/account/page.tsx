'use client';

import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { Page } from '@/components/shell';
import { Button, ErrorNote, Field, Icon, Modal, toast } from '@/components/ui';
import { api, errorText } from '@/lib/api';
import { leave } from '@/lib/session';

function ChangePassword() {
  const [currentPassword, setCurrent] = useState('');
  const [newPassword, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await api('/auth/change-password', { method: 'POST', body: { currentPassword, newPassword } });
      // The API ends other sessions; sign in again if it ended this one too.
      const still = await api('/users/me').then(() => true, () => false);
      if (still) {
        setCurrent(''); setNext(''); setAgain('');
        toast('Password updated');
      } else leave('/signed-out?reason=PASSWORD_CHANGED');
    } catch (e) {
      setError(errorText(e));
    }
    setBusy(false);
  };
  return (
    <section className="bg-surface-container-lowest rounded-xl shadow-sm p-space-lg flex flex-col gap-space-md">
      <div><h2 className="text-name-md">Change Password</h2><p className="text-caption-sm text-on-surface-variant">Choose a strong password to protect your Wasl account.</p></div>
      {error && <ErrorNote error={error} />}
      <form onSubmit={submit} className="flex flex-col gap-space-md">
        <Field label="Current password" type="password" required autoComplete="current-password" aside={<Link href="/forgot-password" className="text-primary font-semibold">Forgot?</Link>} value={currentPassword} onChange={(e) => setCurrent(e.target.value)} />
        <Field label="New password" type="password" required minLength={10} maxLength={128} autoComplete="new-password" placeholder="Enter new password" value={newPassword} onChange={(e) => setNext(e.target.value)} hint="At least 10 characters" />
        <Field label="Confirm new password" type="password" required autoComplete="new-password" placeholder="Re-enter new password" value={again} onChange={(e) => setAgain(e.target.value)} error={again && again !== newPassword ? 'Passwords do not match' : undefined} />
        <div className="rounded-xl bg-surface-container-high p-space-md flex gap-space-md">
          <Icon name="devices" className="text-primary text-[20px]" />
          <div className="flex flex-col"><span className="text-caption-sm-bold">Your other devices will be signed out</span><span className="text-caption-sm text-on-surface-variant">They will need to sign in with the new password.</span></div>
        </div>
        <Button type="submit" className="!bg-primary" iconAfter="lock_reset" busy={busy} disabled={!currentPassword || newPassword.length < 10 || again !== newPassword}>Update password</Button>
      </form>
    </section>
  );
}

function DeleteAccount({ onClose }: { onClose: () => void }) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const remove = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await api('/users/me/deactivate', { method: 'POST', body: { password } });
      leave('/signed-out?reason=deleted');
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };
  const effects = [
    ['person_off', 'Your name and photo are removed; your messages show as “Deleted account”'],
    ['group_off', 'You leave all your groups'],
    ['event_busy', 'Your scheduled messages are deleted'],
    ['devices', 'You’re signed out everywhere'],
  ];
  return (
    <Modal title="Delete your account?" subtitle="This action is permanent." icon="warning" onClose={onClose}>
      <form onSubmit={remove} className="flex flex-col gap-space-md pb-space-md">
        <ul className="rounded-xl bg-surface-container-low p-space-md flex flex-col gap-space-md">
          <li className="text-caption-sm-bold uppercase tracking-wider text-on-surface-variant">What this means for you</li>
          {effects.map(([icon, text]) => <li key={icon} className="flex gap-space-md text-caption-sm"><Icon name={icon!} className="text-[18px] text-on-surface-variant" />{text}</li>)}
          <li className="rounded-lg bg-error-container/60 text-error text-caption-sm-bold p-space-sm flex items-center gap-space-sm"><Icon name="error" className="text-[18px]" />This action cannot be undone</li>
        </ul>
        {error && <ErrorNote error={error} />}
        <Field label="Enter your password to confirm" type="password" required autoComplete="current-password" placeholder="Your password" value={password} onChange={(e) => setPassword(e.target.value)} />
        <Button type="submit" variant="danger" icon="delete" busy={busy} disabled={!password}>Delete account</Button>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
      </form>
    </Modal>
  );
}

export default function Account() {
  const [deleting, setDeleting] = useState(false);
  return (
    <Page title="Account" back="/settings">
      <ChangePassword />
      <section className="rounded-xl bg-error-container/40 p-space-lg flex flex-wrap items-center justify-between gap-space-md">
        <div className="flex flex-col"><span className="text-name-md text-error">Delete account</span><span className="text-caption-sm text-on-surface-variant">Permanently remove your profile and data from Wasl.</span></div>
        <Button variant="danger" onClick={() => setDeleting(true)}>Delete account</Button>
      </section>
      {deleting && <DeleteAccount onClose={() => setDeleting(false)} />}
    </Page>
  );
}

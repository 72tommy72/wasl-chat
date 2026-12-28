'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useState, type FormEvent } from 'react';
import { AuthLayout, Hero } from '@/components/auth';
import { Button, ErrorNote, Field, Icon } from '@/components/ui';
import { api, errorText, writeTokens } from '@/lib/api';

function ResetPassword() {
  const token = useSearchParams().get('token') ?? '';
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string>();
  const mismatch = again.length > 0 && again !== password;
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await api('/auth/reset-password', { method: 'POST', anonymous: true, body: { token, newPassword: password } });
      writeTokens(null);
      setDone(true);
    } catch (e) {
      setError(errorText(e));
    }
    setBusy(false);
  };
  if (done) {
    return (
      <>
        <Hero icon="check_circle" tone="success" title="Password updated">You’ve been signed out on all your devices. Sign in with your new password.</Hero>
        <Link href="/login" className="h-12 rounded-xl bg-primary-container text-on-primary text-name-md flex items-center justify-center shadow-sm">Sign in →</Link>
      </>
    );
  }
  return (
    <>
      <Hero icon="lock_reset" badge="shield" title="Choose a new password">Create a strong password to protect your Wasl account.</Hero>
      {error && <ErrorNote error={error} />}
      <form onSubmit={submit} className="flex flex-col gap-space-md">
        <Field label="New password" type="password" required minLength={10} maxLength={128} autoComplete="new-password" placeholder="Enter new password" value={password} onChange={(e) => setPassword(e.target.value)}
          hint={<span className="flex items-center gap-1"><Icon name={password.length >= 10 ? 'check_circle' : 'radio_button_unchecked'} className="text-[16px]" />At least 10 characters</span>} />
        <Field label="Confirm password" type="password" required autoComplete="new-password" placeholder="Re-enter new password" value={again} onChange={(e) => setAgain(e.target.value)} error={mismatch ? 'Passwords do not match' : undefined} />
        <div className="rounded-xl bg-surface-container-low p-space-md flex gap-space-md shadow-sm">
          <Icon name="shield" className="text-primary text-[20px]" />
          <div className="flex flex-col">
            <span className="text-caption-sm-bold">Account safety notice</span>
            <p className="text-caption-sm text-on-surface-variant">For your security, you’ll be signed out on all your devices.</p>
          </div>
        </div>
        <Button type="submit" busy={busy} disabled={!token || password.length < 10 || again !== password} iconAfter="arrow_forward">Save new password</Button>
      </form>
      <div className="flex flex-col items-center gap-space-sm">
        {!token && <ErrorNote error="This page needs the link from the reset email." />}
        <Link href="/forgot-password" className="text-caption-sm-bold text-primary">Request a new link</Link>
        <Link href="/login" className="text-caption-sm-bold text-on-surface-variant">Cancel and return to log in</Link>
      </div>
    </>
  );
}

export default function Page() {
  return (
    <AuthLayout screen="New Password" back="/login">
      <Suspense><ResetPassword /></Suspense>
    </AuthLayout>
  );
}

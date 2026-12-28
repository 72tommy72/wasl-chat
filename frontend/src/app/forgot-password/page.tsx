'use client';

import Link from 'next/link';
import { useState, type FormEvent } from 'react';
import { AuthLayout, Hero } from '@/components/auth';
import { Button, ErrorNote, Field, Icon } from '@/components/ui';
import { api, errorText } from '@/lib/api';

export default function ForgotPassword() {
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string>();
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await api('/auth/forgot-password', { method: 'POST', anonymous: true, body: { email: email.trim() } });
      setSent(true);
    } catch (e) {
      setError(errorText(e));
    }
    setBusy(false);
  };
  return (
    <AuthLayout screen="Reset Password" back="/login">
      <Hero icon="lock_reset" badge="key" title="Reset your password">Enter your account email and we’ll send you a reset link.</Hero>
      {error && <ErrorNote error={error} />}
      <form onSubmit={submit} className="flex flex-col gap-space-md">
        <Field label="Email address" type="email" required placeholder="name@example.com" value={email} onChange={(e) => setEmail(e.target.value)} leading={<Icon name="mail" className="text-[20px]" />} />
        <Button type="submit" busy={busy} iconAfter="arrow_forward">Send reset link</Button>
      </form>
      {sent && (
        <div role="status" className="rounded-xl bg-surface-container-low p-space-md flex gap-space-md shadow-sm">
          <Icon name="check_circle" className="text-primary text-[20px]" />
          <div className="flex flex-col">
            <span className="text-caption-sm-bold">Link dispatched</span>
            <p className="text-caption-sm text-on-surface-variant">If an account exists for this email, a link is on its way. It works once and expires in 30 minutes.</p>
          </div>
        </div>
      )}
      <Link href="/login" className="text-center text-caption-sm-bold text-primary">Return to login</Link>
    </AuthLayout>
  );
}

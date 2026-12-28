'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef, useState, type FormEvent } from 'react';
import { AuthLayout, Hero } from '@/components/auth';
import { Button, Field, Loading, toast } from '@/components/ui';
import { api, ApiError, errorText } from '@/lib/api';

function Verify() {
  const token = useSearchParams().get('token') ?? '';
  const [result, setResult] = useState<'busy' | 'ok' | { error: string }>('busy');
  const [email, setEmail] = useState('');
  const sent = useRef(false);
  useEffect(() => {
    // The token works once: do not send it twice (React runs effects twice in development).
    if (sent.current) return;
    sent.current = true;
    api('/auth/verify-email', { method: 'POST', anonymous: true, body: { token } }).then(
      () => setResult('ok'),
      (e: unknown) =>
        setResult({ error: e instanceof ApiError && e.status < 500 && e.status !== 0 && e.status !== 429 ? 'This link has expired or was already used.' : errorText(e) }),
    );
  }, [token]);

  const resend = async (event: FormEvent) => {
    event.preventDefault();
    try {
      await api('/auth/resend-verification', { method: 'POST', anonymous: true, body: { email: email.trim() } });
      toast('If the account needs it, a new link is on its way');
    } catch (e) {
      toast(errorText(e), 'error');
    }
  };

  if (result === 'busy') return <Loading />;
  if (result === 'ok') {
    return (
      <>
        <Hero icon="check_circle" tone="success" title="Email verified">Your account is ready. Sign in to start chatting.</Hero>
        <Link href="/login" className="h-12 rounded-xl bg-primary-container text-on-primary text-name-md flex items-center justify-center shadow-sm">Sign in →</Link>
      </>
    );
  }
  return (
    <>
      <Hero icon="link_off" tone="error" title="Link not valid">{result.error}</Hero>
      <form onSubmit={resend} className="flex flex-col gap-space-md">
        <Field label="Email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@example.com" />
        <Button type="submit" icon="refresh">Send a new link</Button>
      </form>
      <Link href="/login" className="text-center text-caption-sm-bold text-primary">Sign in</Link>
    </>
  );
}

export default function Page() {
  return (
    <AuthLayout screen="Email Verified" back="/login">
      <Suspense><Verify /></Suspense>
    </AuthLayout>
  );
}

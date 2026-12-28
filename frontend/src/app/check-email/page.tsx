'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import { AuthLayout, Hero } from '@/components/auth';
import { Button, Icon, toast } from '@/components/ui';
import { api, errorText } from '@/lib/api';

function CheckEmail() {
  const email = useSearchParams().get('email') ?? '';
  const [wait, setWait] = useState(60);
  useEffect(() => {
    if (wait <= 0) return;
    const timer = setTimeout(() => setWait(wait - 1), 1000);
    return () => clearTimeout(timer);
  }, [wait]);
  const resend = async () => {
    try {
      await api('/auth/resend-verification', { method: 'POST', anonymous: true, body: { email } });
      toast('Verification link sent');
      setWait(60);
    } catch (e) {
      toast(errorText(e), 'error');
    }
  };
  return (
    <>
      <Hero icon="mark_email_unread" title="Check your email">
        We sent a verification link to <strong className="text-on-surface">{email || 'your address'}</strong>. It’s valid for 24 hours.
      </Hero>
      <p className="text-caption-sm text-center text-on-surface-variant">Click the link in the message to activate your Wasl account.</p>
      <a href="mailto:" className="h-12 rounded-xl bg-primary-container text-on-primary text-name-md flex items-center justify-center gap-space-sm shadow-sm">
        Open email app<Icon name="open_in_new" className="text-[18px]" />
      </a>
      <Button variant="soft" icon="schedule" disabled={wait > 0 || !email} onClick={resend}>
        {wait > 0 ? `Resend in ${Math.floor(wait / 60)}:${String(wait % 60).padStart(2, '0')}` : 'Resend link'}
      </Button>
      <p className="text-center text-caption-sm text-on-surface-variant">
        Wrong email? <Link href="/register" className="text-caption-sm-bold text-primary">Start again</Link>
        {' · '}<Link href="/login" className="text-caption-sm-bold text-primary">Sign in</Link>
      </p>
      <p className="flex items-center justify-center gap-space-xs text-timestamp-xs text-on-surface-variant">
        <Icon name="info" className="text-[16px]" />Can’t find it? Be sure to check your spam folder.
      </p>
    </>
  );
}

export default function Page() {
  return (
    <AuthLayout screen="Check Your Email" back="/register">
      <Suspense><CheckEmail /></Suspense>
    </AuthLayout>
  );
}

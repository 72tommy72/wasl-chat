'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import { AuthLayout, Hero } from '@/components/auth';
import { Icon } from '@/components/ui';

const REASONS: Record<string, string> = {
  PASSWORD_CHANGED: 'Your password was changed on another device, so this device was signed out.',
  PASSWORD_RESET: 'Your password was reset, so this device was signed out.',
  LOGOUT_ALL: 'You signed out of all devices.',
  REVOKED_BY_USER: 'This device was signed out from your list of devices.',
  SESSION_LIMIT: 'You signed in on too many devices, so the oldest session was ended.',
  REFRESH_TOKEN_REUSE: 'We ended this session to protect your account. Sign in again.',
  REFRESH_TOKEN_REUSED: 'We ended this session to protect your account. Sign in again.',
  ACCOUNT_SUSPENDED: 'Your account was suspended by a moderator.',
  ACCOUNT_DEACTIVATED: 'Your account was deleted.',
  deleted: 'Your account and its profile were removed.',
};

function SignedOut() {
  const reason = useSearchParams().get('reason') ?? '';
  const closed = reason === 'ACCOUNT_SUSPENDED' || reason === 'ACCOUNT_DEACTIVATED' || reason === 'deleted';
  const title = reason === 'ACCOUNT_SUSPENDED' ? 'Account suspended' : closed ? 'Account deleted' : 'You’ve been signed out';
  return (
    <>
      <Hero icon={closed ? 'person_off' : 'lock_reset'} badge="devices" tone={reason === 'ACCOUNT_SUSPENDED' ? 'error' : 'primary'} title={title}>
        {REASONS[reason] ?? 'Your session ended. Sign in again to continue.'}
      </Hero>
      <Link href={closed ? '/' : '/login'} className="h-12 rounded-xl bg-primary text-on-primary text-name-md flex items-center justify-center gap-space-sm shadow-sm">
        {closed ? 'Back to start' : 'Sign in again'}<Icon name="arrow_forward" className="text-[18px]" />
      </Link>
      {!closed && (
        <div className="rounded-xl bg-surface-container-low p-space-md flex gap-space-md shadow-sm">
          <Icon name="lightbulb" className="text-primary text-[20px]" />
          <div className="flex flex-col">
            <span className="text-caption-sm-bold">Wasn’t you?</span>
            <Link href="/forgot-password" className="text-caption-sm text-primary">Reset your password to secure the account.</Link>
          </div>
        </div>
      )}
    </>
  );
}

export default function Page() {
  return (
    <AuthLayout screen="Signed Out">
      <Suspense><SignedOut /></Suspense>
    </AuthLayout>
  );
}

'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useState, type FormEvent } from 'react';
import { AuthLayout } from '@/components/auth';
import { Captcha } from '@/components/captcha';
import { Button, Field, Icon } from '@/components/ui';
import { ApiError, errorText, signIn } from '@/lib/api';

function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const [email, setEmail] = useState(params.get('email') ?? '');
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | string>();
  const [captcha, setCaptcha] = useState<string>();
  const [captchaToken, setCaptchaToken] = useState<string>();
  const onToken = useCallback((token: string) => setCaptchaToken(token), []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await signIn(email.trim(), password, remember, captchaToken);
      let fresh = false;
      try {
        fresh = localStorage.getItem('wasl.newAccount') === email.trim().toLowerCase();
        if (fresh) localStorage.removeItem('wasl.newAccount');
      } catch { /* ignore */ }
      const next = params.get('next');
      // Only paths inside this app: never follow an absolute or protocol-relative URL.
      const safe = next && /^\/(?![/\\])/.test(next) ? next : '/conversations';
      router.replace(fresh ? '/setup-profile' : safe);
    } catch (e) {
      if (e instanceof ApiError && e.code.startsWith('CAPTCHA')) {
        setCaptcha(e.details[0]?.rule ?? 'turnstile');
        setCaptchaToken(undefined);
      }
      setError(e instanceof ApiError ? e : errorText(e));
      setBusy(false);
    }
  };

  const code = error instanceof ApiError ? error.code : undefined;
  const heading =
    code === 'INVALID_CREDENTIALS' ? 'Incorrect email or password'
    : code === 'EMAIL_NOT_VERIFIED' ? 'Verify your email first'
    : code === 'ACCOUNT_SUSPENDED' ? 'Account suspended'
    : 'Could not sign in';

  return (
    <>
      <div className="flex flex-col gap-space-xs">
        <span className="text-caption-sm uppercase tracking-widest text-primary font-semibold">Account Portal</span>
        <h2 className="text-title-lg">Welcome back</h2>
        <p className="text-body-md text-on-surface-variant">Sign in to access your direct chats and channels</p>
      </div>
      {error && (
        <div role="alert" className="bg-error-container text-on-error-container rounded-xl p-space-md flex items-start gap-space-md shadow-sm">
          <span className="w-8 h-8 rounded-lg bg-error/10 flex items-center justify-center shrink-0"><Icon name="error" className="text-error text-[20px]" /></span>
          <div className="flex flex-col">
            <span className="text-caption-sm-bold text-error">{heading}</span>
            <span className="text-caption-sm">{errorText(error instanceof ApiError ? error : undefined)}</span>
            {code === 'EMAIL_NOT_VERIFIED' && (
              <Link href={`/check-email?email=${encodeURIComponent(email.trim())}`} className="text-caption-sm-bold text-error underline">Send the link again</Link>
            )}
          </div>
        </div>
      )}
      <form onSubmit={submit} className="flex flex-col gap-space-md">
        <Field label="Email address" type="email" required autoComplete="email" placeholder="you@domain.com" value={email} onChange={(e) => setEmail(e.target.value)} trailing={<Icon name="mail" className="text-[20px]" />} />
        <Field label="Password" type="password" required autoComplete="current-password" placeholder="••••••••••••" value={password} onChange={(e) => setPassword(e.target.value)} />
        <div className="flex items-center justify-between">
          <label className="flex items-center gap-space-sm min-h-11 cursor-pointer select-none">
            <input type="checkbox" className="peer sr-only" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            <span className="w-5 h-5 rounded bg-surface-container-high peer-checked:bg-primary peer-focus-visible:ring-2 flex items-center justify-center">
              {remember && <Icon name="check" className="text-on-primary text-[16px]" />}
            </span>
            <span className="text-caption-sm text-on-surface-variant">Remember this device</span>
          </label>
          <Link href="/forgot-password" className="text-caption-sm-bold text-primary min-h-11 inline-flex items-center">Forgot password?</Link>
        </div>
        {captcha && <Captcha key={String(busy)} provider={captcha} onToken={onToken} />}
        <Button type="submit" busy={busy} disabled={!!captcha && !captchaToken} iconAfter="arrow_forward" className="!bg-primary">Sign in</Button>
      </form>
      <p className="text-center text-body-md text-on-surface-variant">
        New here? <Link href="/register" className="text-name-md text-primary ml-space-xs">Create an account</Link>
      </p>
    </>
  );
}

export default function Login() {
  return (
    <AuthLayout screen="Sign In" back="/">
      <Suspense><LoginForm /></Suspense>
    </AuthLayout>
  );
}

'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { AuthLayout } from '@/components/auth';
import { Button, ErrorNote, Field, Icon } from '@/components/ui';
import { api, ApiError, errorText } from '@/lib/api';

export default function Register() {
  const router = useRouter();
  const [form, setForm] = useState({ email: '', username: '', displayName: '', password: '' });
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => {
    setForm((f) => ({ ...f, [key]: key === 'username' ? e.target.value.toLowerCase() : e.target.value }));
    setErrors((x) => ({ ...x, [key]: '' }));
  };
  const strength = Math.min(4, Math.floor(form.password.length / 4) + (/[^a-zA-Z]/.test(form.password) ? 1 : 0));
  const usernameOk = /^[a-z0-9_]{3,30}$/.test(form.username);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    const email = form.email.trim().toLowerCase();
    try {
      await api('/auth/register', {
        method: 'POST', anonymous: true,
        body: { ...form, email, displayName: form.displayName.trim() },
      });
      try { localStorage.setItem('wasl.newAccount', email); } catch { /* ignore */ }
      router.push(`/check-email?email=${encodeURIComponent(email)}`);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'USERNAME_TAKEN') setErrors({ username: 'This username is already taken' });
      else if (e instanceof ApiError && e.details.some((d) => d.field)) {
        setErrors(Object.fromEntries(e.details.map((d) => [d.field ?? '', d.message])));
      } else setError(errorText(e));
      setBusy(false);
    }
  };

  return (
    <AuthLayout screen="Create Account" back="/">
      <div className="flex flex-col gap-space-xs">
        <span className="text-caption-sm uppercase tracking-widest text-primary font-semibold">Join the conversation</span>
        <h2 className="text-title-lg">Create your account</h2>
        <p className="text-body-md text-on-surface-variant">Fast, radical simplicity designed for frictionless everyday moments.</p>
      </div>
      {error && <ErrorNote error={error} />}
      <form onSubmit={submit} className="flex flex-col gap-space-md">
        <Field label="Email" type="email" required autoComplete="email" placeholder="name@example.com" value={form.email} onChange={set('email')} error={errors.email} />
        <Field label="Username" required autoComplete="username" placeholder="mona" minLength={3} maxLength={30} pattern="[a-z0-9_]{3,30}"
          value={form.username} onChange={set('username')} error={errors.username} leading="@"
          trailing={usernameOk && !errors.username ? <Icon name="check_circle" className="text-[20px] text-primary" /> : undefined}
          hint="3–30 characters: lowercase letters, numbers and _" />
        <Field label="Display name" required maxLength={64} autoComplete="name" placeholder="Mona Adel" value={form.displayName} onChange={set('displayName')} error={errors.displayName} hint="Shown to others" />
        <Field label="Password" type="password" required minLength={10} maxLength={128} autoComplete="new-password" placeholder="Enter a strong password" value={form.password} onChange={set('password')} error={errors.password} hint="At least 10 characters. A long passphrase is best." />
        <div className="grid grid-cols-4 gap-space-xs" aria-hidden="true">
          {[1, 2, 3, 4].map((n) => <span key={n} className={`h-1 rounded-full ${n <= strength ? 'bg-primary-container' : 'bg-surface-container-highest'}`} />)}
        </div>
        <Button type="submit" busy={busy} iconAfter="arrow_forward">Create account</Button>
      </form>
      <p className="text-center text-body-md text-on-surface-variant">
        Already have an account? <Link href="/login" className="text-name-md text-primary ml-space-xs">Sign in</Link>
      </p>
    </AuthLayout>
  );
}

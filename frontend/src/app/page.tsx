'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { Icon, Loading } from '@/components/ui';
import { readTokens } from '@/lib/api';

export default function Welcome() {
  const router = useRouter();
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (readTokens()) router.replace('/conversations');
    else setShow(true);
  }, [router]);
  if (!show) return <Loading className="min-h-dvh" />;
  return (
    <main className="min-h-dvh flex flex-col items-center bg-surface-container-lowest px-margin py-space-lg">
      <div className="w-full max-w-sm flex-1 flex flex-col">
        <div className="flex items-center gap-space-sm py-space-sm">
          <span className="w-11 h-11 rounded-xl bg-primary-container text-on-primary flex items-center justify-center shadow-sm"><Icon name="chat_bubble" fill className="text-[24px]" /></span>
          <span className="text-title-lg">Wasl</span>
        </div>
        <div aria-hidden="true" className="relative h-80 my-space-lg">
          <div className="absolute inset-10 rounded-full bg-primary-fixed/40 blur-3xl" />
          <div className="absolute top-8 left-8 w-44 rounded-2xl bg-surface-container-low p-space-md shadow-sm -rotate-3">
            <div className="flex items-center gap-space-sm mb-space-sm">
              <span className="w-6 h-6 rounded-full bg-primary-fixed text-primary text-[10px] font-semibold flex items-center justify-center">JD</span>
              <span className="h-2 w-20 rounded-full bg-surface-container-highest" />
            </div>
            <span className="block h-2 w-32 rounded-full bg-surface-container-high" />
          </div>
          <div className="absolute top-24 right-6 flex items-center gap-space-md rounded-2xl bg-surface-container px-space-md py-space-md shadow-md rotate-2">
            <span className="w-8 h-8 rounded-full bg-primary-container text-on-primary flex items-center justify-center"><Icon name="mic" className="text-[18px]" /></span>
            <span className="flex items-center gap-[3px]">
              {[10, 18, 26, 14, 22, 30, 12, 20, 8].map((h, i) => <span key={i} className="w-[3px] rounded-full bg-primary-container" style={{ height: h }} />)}
            </span>
            <span className="text-timestamp-xs text-on-surface-variant">0:14</span>
          </div>
          <span className="absolute top-14 right-16 w-8 h-8 rounded-full bg-surface-container-lowest shadow-md text-primary-container flex items-center justify-center"><Icon name="favorite" className="text-[18px]" /></span>
          <div className="absolute bottom-6 left-14 flex items-center gap-space-sm rounded-2xl rounded-bl-sm bg-primary-container text-on-primary px-space-lg py-space-md shadow-lg -rotate-1">
            {[0, 150, 300].map((d) => <span key={d} className="w-2 h-2 rounded-full bg-on-primary animate-pulse" style={{ animationDelay: `${d}ms` }} />)}
            <span className="text-caption-sm text-on-primary-container ml-space-xs">Sarah typing</span>
          </div>
        </div>
        <div className="text-center flex flex-col gap-space-sm">
          <h1 className="text-title-lg">Chat with the people who matter</h1>
          <p className="text-body-md text-on-surface-variant">One-to-one and group chats, photos, voice messages and videos, on all your devices.</p>
        </div>
        <div className="mt-space-xl flex flex-col gap-space-sm">
          <Link href="/register" className="h-12 rounded-xl bg-primary-container text-on-primary text-name-md flex items-center justify-center shadow-sm">Create account</Link>
          <Link href="/login" className="h-12 rounded-xl text-name-md flex items-center justify-center shadow-sm hover:bg-surface-container-low">Sign in</Link>
          <p className="text-timestamp-xs text-on-surface-variant text-center pt-space-sm">By continuing, you agree to Wasl’s Terms &amp; Privacy Policy.</p>
        </div>
      </div>
    </main>
  );
}

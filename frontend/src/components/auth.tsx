'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { ReactNode } from 'react';
import { Icon } from './ui';

function Bubble({ name, at, text, mine, width }: { name: string; at: string; text: string; mine?: boolean; width: string }) {
  return (
    <div className={`${mine ? 'self-end bg-surface-tint text-on-primary rounded-br-none' : 'self-start bg-surface-container-lowest text-on-surface rounded-bl-none'} rounded-xl px-margin py-space-sm ${width} shadow-[0_1px_8px_rgba(0,0,0,0.04)]`}>
      <div className={`flex items-center gap-space-xs mb-space-xs ${mine ? 'justify-end' : ''}`}>
        <span className={`text-caption-sm-bold ${mine ? 'text-on-primary' : 'text-primary'}`}>{name}</span>
        <span className={`text-timestamp-xs ${mine ? 'text-on-primary-container' : 'text-on-surface-variant'}`}>{at}</span>
      </div>
      <p className="text-body-md">{text}</p>
    </div>
  );
}

/**
 * Sign-in family. Desktop: the indigo brand panel beside the form. Phone: a white page with a
 * back bar and the screen name.
 */
export function AuthLayout({ screen, back, children }: { screen: string; back?: string; children: ReactNode }) {
  const router = useRouter();
  return (
    <div className="min-h-dvh w-full flex flex-col lg:flex-row bg-surface-container-lowest lg:bg-surface">
      <aside className="hidden lg:flex lg:w-[640px] lg:min-w-[540px] xl:w-[680px] bg-primary-container text-on-primary flex-col justify-between p-space-xl relative overflow-hidden shrink-0 lg:sticky lg:top-0 lg:h-dvh">
        <div className="absolute -top-32 -left-32 w-96 h-96 rounded-full bg-primary/30 blur-3xl pointer-events-none" />
        <div className="absolute -bottom-24 -right-24 w-80 h-80 rounded-full bg-primary-fixed-dim/20 blur-2xl pointer-events-none" />
        <div className="relative z-10 flex items-center gap-space-md">
          <div className="w-12 h-12 rounded-xl bg-surface-container-lowest flex items-center justify-center shadow-sm">
            <Icon name="chat_bubble" className="text-primary text-[28px]" />
          </div>
          <div className="flex flex-col">
            <span className="text-title-lg leading-none">Wasl</span>
            <span className="text-caption-sm text-on-primary-container mt-space-xs">Connect effortlessly</span>
          </div>
        </div>
        <div className="relative z-10 my-space-xl max-w-lg mx-auto w-full">
          <div className="mb-space-xl">
            <h1 className="text-title-lg mb-space-xs">Chat with the people who matter</h1>
            <p className="text-body-md text-on-primary-container">Simple, fluid conversations in real time with private and persistent threads.</p>
          </div>
          <div className="flex flex-col gap-space-md">
            <Bubble name="Noor Al-Zahrani" at="10:42 AM" text="Are we launching the new community space today?" width="max-w-[85%]" />
            <Bubble mine name="You" at="10:43 AM" text="Yes, the team is completely ready! Check the link in Wasl." width="max-w-[85%]" />
            <Bubble name="Tariq Fahad" at="10:44 AM" text="Awesome, joining now! 🎉" width="max-w-[80%]" />
          </div>
        </div>
        <div className="relative z-10 flex items-center justify-between text-caption-sm text-on-primary-container pt-space-md">
          <span className="flex items-center gap-space-xs"><span className="w-2 h-2 rounded-full bg-secondary-fixed" />Private, real-time messaging</span>
          <span>© {new Date().getFullYear()} Wasl</span>
        </div>
      </aside>
      <div className="flex-1 flex flex-col min-w-0">
        <header className="lg:hidden h-16 px-margin flex items-center justify-between shadow-[0_1px_8px_rgba(0,0,0,0.04)]">
          <div className="flex items-center gap-space-sm">
            {back && (
              <button type="button" aria-label="Back" onClick={() => router.push(back)} className="w-10 h-10 -ml-2 flex items-center justify-center rounded-full">
                <Icon name="arrow_back_ios_new" className="text-[20px]" />
              </button>
            )}
            <Link href="/" className="flex items-center gap-space-sm">
              <span className="w-8 h-8 rounded-lg bg-primary-container text-on-primary flex items-center justify-center"><Icon name="chat_bubble" fill className="text-[18px]" /></span>
              <span className="text-title-md">Wasl</span>
            </Link>
          </div>
          <span className="text-caption-sm text-on-surface-variant">{screen}</span>
        </header>
        <main className="flex-1 flex lg:items-center justify-center px-margin py-space-xl lg:p-space-xl">
          <div className="w-full max-w-[400px] flex flex-col gap-space-lg">{children}</div>
        </main>
      </div>
    </div>
  );
}

/** The large round status icon used by the verification and password screens. */
export function Hero({ icon, badge, tone = 'primary', title, children }: { icon: string; badge?: string; tone?: 'primary' | 'success' | 'error'; title: string; children?: ReactNode }) {
  const tones = { primary: 'bg-surface-container-high text-primary', success: 'bg-online/15 text-online', error: 'bg-error-container text-error' };
  return (
    <div className="flex flex-col items-center text-center gap-space-sm">
      <div className={`relative w-20 h-20 rounded-full flex items-center justify-center mb-space-sm ${tones[tone]}`}>
        <Icon name={icon} className="text-[40px]" />
        {badge && (
          <span className="absolute bottom-0 right-0 w-7 h-7 rounded-full bg-primary-container text-on-primary flex items-center justify-center ring-4 ring-surface-container-lowest"><Icon name={badge} className="text-[16px]" /></span>
        )}
      </div>
      <h1 className="text-title-lg text-on-surface">{title}</h1>
      {children && <div className="text-body-md text-on-surface-variant">{children}</div>}
    </div>
  );
}

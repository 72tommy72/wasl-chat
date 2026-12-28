'use client';

import Link from 'next/link';
import { useState } from 'react';

export default function ErrorPage({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const [copied, setCopied] = useState(false);
  const details = [`Error: ${error.message || 'Unknown error'}`, error.digest ? `Reference: ${error.digest}` : ''].filter(Boolean).join('\n');
  const copy = () => {
    void navigator.clipboard?.writeText(details).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };
  return (
    <main className="relative min-h-dvh overflow-hidden bg-surface flex flex-col items-center justify-center p-space-xl text-center">
      <section className="relative z-10 w-full max-w-xl flex flex-col items-center">
        <div className="relative mb-space-lg">
          <div className="w-24 h-24 rounded-3xl bg-error-container/60 flex items-center justify-center text-error shadow-md"><span aria-hidden="true" className="msym icon-fill text-[52px]">error</span></div>
          <span className="absolute -bottom-2 -right-2 px-space-sm py-0.5 rounded-full bg-error text-on-error text-caption-sm-bold shadow-sm">500</span>
        </div>
        <h1 className="text-title-lg tracking-tight mb-space-sm">Something went wrong</h1>
        <p className="text-body-md text-on-surface-variant max-w-lg mb-space-xl">We ran into an unexpected problem loading this page. Your messages are safe.</p>
        <div className="flex flex-wrap items-center justify-center gap-space-md mb-space-xl">
          <button type="button" onClick={reset} className="h-12 px-space-xl rounded-xl bg-primary-container hover:bg-primary text-on-primary text-name-md inline-flex items-center gap-space-sm shadow-md active:scale-[0.98]"><span aria-hidden="true" className="msym text-[20px]">refresh</span>Try again</button>
          <Link href="/conversations" className="h-12 px-space-xl rounded-xl bg-surface-container hover:bg-surface-container-high text-on-surface text-name-md inline-flex items-center gap-space-sm shadow-sm"><span aria-hidden="true" className="msym text-[20px]">chat</span>Back to chats</Link>
        </div>
        <div className="w-full p-space-md rounded-xl bg-surface-container-low shadow-sm flex flex-col gap-space-sm text-left">
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-space-xs text-on-surface-variant text-caption-sm-bold"><span aria-hidden="true" className="msym text-[18px]">terminal</span>Diagnostic Breakdown</span>
            <button type="button" onClick={copy} className="px-space-sm py-1 rounded-lg hover:bg-surface-container text-primary text-caption-sm inline-flex items-center gap-1"><span aria-hidden="true" className="msym text-[16px]">content_copy</span>{copied ? 'Copied' : 'Copy logs'}</button>
          </div>
          <pre className="p-space-sm rounded-lg bg-surface-container-lowest text-timestamp-xs text-on-surface-variant whitespace-pre-wrap break-words select-all">{details}</pre>
        </div>
      </section>
    </main>
  );
}

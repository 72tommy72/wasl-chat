'use client';

import { useEffect, useRef } from 'react';
import { ErrorNote, Icon } from './ui';

interface Widget { render: (element: HTMLElement, options: { sitekey: string; callback: (token: string) => void }) => unknown }

const SCRIPTS: Record<string, string> = {
  turnstile: 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit',
  hcaptcha: 'https://js.hcaptcha.com/1/api.js?render=explicit',
};

/** Shown only when the API answers CAPTCHA_REQUIRED (CAPTCHA_PROVIDER set on the backend). */
export function Captcha({ provider, onToken }: { provider: string; onToken: (token: string) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const siteKey = process.env.NEXT_PUBLIC_CAPTCHA_SITE_KEY;
  useEffect(() => {
    const src = SCRIPTS[provider];
    if (!siteKey || !src) return;
    let done = false;
    if (!document.querySelector(`script[src="${src}"]`)) {
      const script = document.createElement('script');
      script.src = src;
      script.async = true;
      document.head.append(script);
    }
    const timer = setInterval(() => {
      const widget = (window as unknown as Record<string, Widget | undefined>)[provider];
      if (!done && widget?.render && box.current) {
        done = true;
        clearInterval(timer);
        widget.render(box.current, { sitekey: siteKey, callback: onToken });
      }
    }, 200);
    return () => clearInterval(timer);
  }, [provider, siteKey, onToken]);
  if (!siteKey) return <ErrorNote error="A security check is required, but NEXT_PUBLIC_CAPTCHA_SITE_KEY is not set in the frontend." />;
  return (
    <div className="bg-surface-container-low rounded-xl p-space-md flex flex-col gap-space-sm shadow-sm">
      <span className="flex items-center gap-space-xs text-caption-sm-bold"><Icon name="verified_user" className="text-primary text-[18px]" />Quick security check</span>
      <p className="text-caption-sm text-on-surface-variant">Confirm you’re human to continue after multiple attempts.</p>
      <div ref={box} />
    </div>
  );
}

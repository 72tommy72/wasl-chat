'use client';

import Link from 'next/link';
import {
  useEffect, useState, useSyncExternalStore, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { errorText } from '@/lib/api';
import { assetUrl } from '@/lib/config';
import { initials } from '@/lib/format';

export const cx = (...classes: (string | false | null | undefined)[]): string => classes.filter(Boolean).join(' ');

export function Icon({ name, className, fill }: { name: string; className?: string; fill?: boolean }) {
  return (
    <span aria-hidden="true" className={cx('msym shrink-0', fill && 'icon-fill', className)}>
      {name}
    </span>
  );
}

const TINTS = [
  'bg-surface-container-highest text-primary',
  'bg-primary-fixed text-on-primary-fixed-variant',
  'bg-surface-container-high text-on-surface-variant',
  'bg-secondary-fixed text-on-secondary-fixed',
  'bg-primary-fixed-dim/60 text-on-primary-fixed',
];
const tintOf = (seed: string) => TINTS[[...seed].reduce((sum, c) => sum + c.charCodeAt(0), 0) % TINTS.length];

export function Avatar({
  name, url, size = 48, online, group, square, className, ring = 'ring-surface-container-lowest',
}: {
  name: string; url?: string | null; size?: number; online?: boolean; group?: boolean; square?: boolean;
  className?: string; ring?: string;
}) {
  const [broken, setBroken] = useState<string | null>(null);
  const src = assetUrl(url);
  const radius = square ? 'rounded-xl' : 'rounded-full';
  const dot = size >= 56 ? 14 : size >= 44 ? 12 : 10;
  return (
    <div className={cx('relative shrink-0', className)} style={{ width: size, height: size }}>
      {src && broken !== src ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={src} alt={name} onError={() => setBroken(src)} className={cx('w-full h-full object-cover bg-surface-container-high', radius)} />
      ) : (
        <div
          className={cx('w-full h-full flex items-center justify-center font-semibold', radius, group ? 'bg-surface-container-high text-primary-container' : tintOf(name))}
          style={{ fontSize: Math.round(size * 0.3) }}
        >
          {group ? <span className="msym" style={{ fontSize: Math.round(size * 0.5) }}>groups</span> : initials(name)}
        </div>
      )}
      {online && (
        <span className={cx('absolute bottom-0 right-0 rounded-full bg-online ring-2', ring)} style={{ width: dot, height: dot }} />
      )}
    </div>
  );
}

export function Spinner({ className }: { className?: string }) {
  return <span role="status" aria-label="Loading" className={cx('inline-block w-5 h-5 rounded-full border-2 border-current border-r-transparent animate-spin', className)} />;
}

export function Loading({ className }: { className?: string }) {
  return (
    <div className={cx('flex items-center justify-center py-10 text-primary-container', className)}>
      <Spinner />
    </div>
  );
}

export function Empty({ icon, title, text, action }: { icon: string; title: string; text?: string; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center text-center gap-space-sm py-10 px-margin">
      <div className="w-14 h-14 rounded-full bg-surface-container flex items-center justify-center text-primary-container">
        <Icon name={icon} className="text-[28px]" />
      </div>
      <span className="text-name-md text-on-surface">{title}</span>
      {text && <p className="text-caption-sm text-on-surface-variant max-w-xs">{text}</p>}
      {action}
    </div>
  );
}

export function ErrorNote({ error, onRetry }: { error: string; onRetry?: () => void }) {
  return (
    <div role="alert" className="bg-error-container text-on-error-container rounded-xl p-space-md flex items-start gap-space-md shadow-sm">
      <Icon name="error" className="text-error text-[20px]" />
      <p className="text-caption-sm flex-1">{error}</p>
      {onRetry && (
        <button type="button" onClick={onRetry} className="text-caption-sm-bold text-error">Retry</button>
      )}
    </div>
  );
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'soft' | 'danger' | 'danger-soft' | 'ghost';
  busy?: boolean;
  icon?: string;
  iconAfter?: string;
};
const VARIANTS = {
  primary: 'bg-primary-container text-on-primary shadow-sm hover:bg-primary',
  soft: 'bg-surface-container text-primary hover:bg-surface-container-high',
  danger: 'bg-error text-on-error shadow-sm hover:brightness-110',
  'danger-soft': 'bg-error-container text-error hover:brightness-95',
  ghost: 'text-on-surface-variant hover:bg-surface-container',
};

export function Button({ variant = 'primary', busy, icon, iconAfter, className, children, disabled, type = 'button', ...rest }: ButtonProps) {
  return (
    <button
      {...rest}
      type={type}
      disabled={disabled || busy}
      className={cx(
        'h-12 px-space-lg rounded-xl text-name-md flex items-center justify-center gap-space-sm transition active:scale-[0.98] disabled:opacity-50',
        VARIANTS[variant], className,
      )}
    >
      {busy ? <Spinner /> : icon && <Icon name={icon} className="text-[20px]" />}
      {children}
      {!busy && iconAfter && <Icon name={iconAfter} className="text-[18px]" />}
    </button>
  );
}

export function IconButton({ icon, label, className, iconClass, fill, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { icon: string; label: string; iconClass?: string; fill?: boolean }) {
  return (
    <button
      type="button" aria-label={label} title={label} {...rest}
      className={cx('w-11 h-11 shrink-0 flex items-center justify-center rounded-full text-on-surface-variant hover:bg-surface-container hover:text-on-surface transition-colors disabled:opacity-40', className)}
    >
      <Icon name={icon} fill={fill} className={iconClass ?? 'text-[22px]'} />
    </button>
  );
}

type FieldProps = InputHTMLAttributes<HTMLInputElement> & {
  label: ReactNode; hint?: ReactNode; error?: string; aside?: ReactNode; leading?: ReactNode; trailing?: ReactNode;
  inputClass?: string;
};

export function Field({ label, hint, error, aside, leading, trailing, inputClass, type = 'text', ...rest }: FieldProps) {
  const [visible, setVisible] = useState(false);
  const password = type === 'password';
  return (
    <label className="flex flex-col gap-space-xs">
      <span className="flex items-center justify-between gap-space-sm">
        <span className="text-caption-sm-bold text-on-surface">{label}</span>
        {aside && <span className="text-timestamp-xs text-on-surface-variant">{aside}</span>}
      </span>
      <span className="relative flex items-center">
        {leading && <span className="absolute left-space-md flex text-on-surface-variant">{leading}</span>}
        <input
          {...rest}
          type={password && visible ? 'text' : type}
          aria-invalid={!!error}
          className={cx(
            'w-full h-12 rounded-xl shadow-sm text-body-md text-on-surface placeholder:text-outline focus:outline-none focus:ring-2 focus:ring-primary-container/60 disabled:opacity-60',
            error ? 'bg-error-container/40' : 'bg-surface-container-low',
            leading ? 'pl-11' : 'pl-space-lg', password || trailing ? 'pr-11' : 'pr-space-lg', inputClass,
          )}
        />
        {password ? (
          <button type="button" onClick={() => setVisible(!visible)} aria-label={visible ? 'Hide password' : 'Show password'} className="absolute right-0 w-11 h-11 flex items-center justify-center text-on-surface-variant hover:text-primary">
            <Icon name={visible ? 'visibility_off' : 'visibility'} className="text-[20px]" />
          </button>
        ) : trailing && <span className="absolute right-space-md flex text-on-surface-variant">{trailing}</span>}
      </span>
      {error ? (
        <span className="text-caption-sm text-error flex items-center gap-1"><Icon name="error" className="text-[16px]" />{error}</span>
      ) : hint && <span className="text-caption-sm text-on-surface-variant">{hint}</span>}
    </label>
  );
}

export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (value: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx('relative w-12 h-7 rounded-full shrink-0 transition-colors disabled:opacity-50', checked ? 'bg-primary-container' : 'bg-surface-container-highest')}
    >
      <span className={cx('absolute top-1 left-1 w-5 h-5 rounded-full bg-surface-container-lowest shadow-sm transition-transform', checked && 'translate-x-5')} />
    </button>
  );
}

export function Check({ on, className }: { on: boolean; className?: string }) {
  return (
    <span className={cx('w-6 h-6 rounded-full flex items-center justify-center shrink-0', on ? 'bg-primary text-on-primary shadow-sm' : 'bg-surface-container', className)}>
      {on && <Icon name="check" className="text-[16px]" />}
    </span>
  );
}

/** Bottom sheet on phones, centred dialog from tablet up. */
export function Modal({
  title, icon, subtitle, onClose, children, footer, wide, bare,
}: {
  title?: string; icon?: string; subtitle?: string; onClose: () => void; children: ReactNode; footer?: ReactNode;
  wide?: boolean; bare?: boolean;
}) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setHost(document.body);
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  if (!host) return null;
  return createPortal(
    <div className="fixed inset-0 z-[80] flex items-end md:items-center justify-center md:p-space-xl">
      <div className="absolute inset-0 bg-on-surface/40 backdrop-blur-sm" onClick={onClose} />
      <div
        role="dialog" aria-modal="true" aria-label={title}
        className={cx(
          'relative w-full max-h-[92dvh] flex flex-col bg-surface-container-lowest shadow-2xl rounded-t-3xl md:rounded-2xl animate-sheet md:animate-pop pb-safe',
          wide ? 'md:max-w-2xl' : 'md:max-w-md',
        )}
      >
        <div className="md:hidden w-10 h-1 rounded-full bg-surface-container-highest mx-auto mt-space-sm shrink-0" />
        {!bare && title && (
          <header className="flex items-start gap-space-md px-margin pt-space-md pb-space-sm shrink-0">
            {icon && (
              <span className="w-9 h-9 rounded-full bg-surface-container flex items-center justify-center text-primary shrink-0"><Icon name={icon} className="text-[20px]" /></span>
            )}
            <div className="flex-1 min-w-0 self-center">
              <h2 className="text-title-md text-on-surface">{title}</h2>
              {subtitle && <p className="text-caption-sm text-on-surface-variant">{subtitle}</p>}
            </div>
            <IconButton icon="close" label="Close" onClick={onClose} className="-mr-space-sm" />
          </header>
        )}
        <div className="flex-1 overflow-y-auto px-margin py-space-sm">{children}</div>
        {footer && <footer className="px-margin py-space-md shrink-0 flex flex-col gap-space-sm">{footer}</footer>}
      </div>
    </div>,
    host,
  );
}

export function Confirm({
  title, text, action, danger, icon, onConfirm, onClose, children,
}: {
  title: string; text: string; action: string; danger?: boolean; icon?: string;
  onConfirm: () => Promise<unknown>; onClose: () => void; children?: ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const run = async () => {
    setBusy(true);
    setFailure(undefined);
    try {
      await onConfirm();
      onClose();
    } catch (error) {
      setFailure(errorText(error));
      setBusy(false);
    }
  };
  return (
    <Modal title={title} bare onClose={busy ? () => undefined : onClose}>
      <div className="flex flex-col gap-space-md pt-space-md pb-space-sm">
        <span className={cx('w-12 h-12 rounded-full flex items-center justify-center', danger ? 'bg-error-container text-error' : 'bg-primary-fixed text-primary')}>
          <Icon name={icon ?? (danger ? 'warning' : 'help')} className="text-[24px]" />
        </span>
        <div className="flex flex-col gap-space-xs">
          <h2 className="text-title-md text-on-surface">{title}</h2>
          <p className="text-body-md text-on-surface-variant">{text}</p>
        </div>
        {children}
        {failure && (
          <div role="alert" className="flex items-center gap-space-sm rounded-xl bg-error-container text-on-error-container px-space-md py-space-sm text-caption-sm">
            <Icon name="error" className="text-[18px]" /><span>{failure}</span>
          </div>
        )}
        <div className="flex flex-col-reverse md:flex-row md:justify-end gap-space-sm pt-space-sm">
          <button type="button" onClick={onClose} disabled={busy} className="h-11 px-space-lg rounded-xl bg-surface-container-low text-on-surface text-name-md active:scale-[0.98] disabled:opacity-50">Cancel</button>
          <Button variant={danger ? 'danger' : 'primary'} className="!h-11 md:px-space-lg" busy={busy} onClick={run}>{action}</Button>
        </div>
      </div>
    </Modal>
  );
}

export function Row({
  icon, title, subtitle, value, href, onClick, danger, chevron = true, className,
}: {
  icon?: string; title: string; subtitle?: string; value?: ReactNode; href?: string; onClick?: () => void;
  danger?: boolean; chevron?: boolean; className?: string;
}) {
  const body = (
    <>
      <span className="flex items-center gap-space-md min-w-0">
        {icon && (
          <span className={cx('w-8 h-8 rounded-lg flex items-center justify-center shrink-0', danger ? 'bg-error-container/50 text-error' : 'bg-surface-container text-primary')}>
            <Icon name={icon} className="text-[20px]" />
          </span>
        )}
        <span className="flex flex-col text-left min-w-0">
          <span className={cx('text-name-md truncate', danger ? 'text-error' : 'text-on-surface')}>{title}</span>
          {subtitle && <span className="text-timestamp-xs text-on-surface-variant truncate">{subtitle}</span>}
        </span>
      </span>
      <span className="flex items-center gap-space-sm shrink-0">
        {value !== undefined && <span className="px-2 py-0.5 rounded-full bg-surface-container text-primary text-caption-sm-bold">{value}</span>}
        {chevron && <Icon name="chevron_right" className={cx('text-[20px]', danger ? 'text-error/60' : 'text-outline')} />}
      </span>
    </>
  );
  const style = cx('w-full min-h-14 px-space-md py-space-sm flex items-center justify-between gap-space-md hover:bg-surface-container-low transition-colors', className);
  return href ? <Link href={href} className={style}>{body}</Link> : <button type="button" onClick={onClick} className={style}>{body}</button>;
}

export function Card({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cx('bg-surface-container-lowest rounded-xl shadow-sm overflow-hidden flex flex-col divide-y divide-surface-container-low', className)}>{children}</div>;
}

export function SectionTitle({ children, aside }: { children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="flex items-center justify-between px-space-xs">
      <h2 className="text-caption-sm-bold text-on-surface-variant uppercase tracking-wider">{children}</h2>
      {aside && <span className="text-timestamp-xs text-on-surface-variant">{aside}</span>}
    </div>
  );
}

// ─── Toasts ─────────────────────────────────────────────────────────────────
interface Toast { id: number; text: string; kind: 'ok' | 'error' | 'info' }
let toasts: Toast[] = [];
let nextToast = 1;
const toastListeners = new Set<() => void>();
const noToasts: Toast[] = [];
const publish = (next: Toast[]) => {
  toasts = next;
  toastListeners.forEach((l) => l());
};

export function toast(text: string, kind: Toast['kind'] = 'ok'): void {
  const id = nextToast++;
  publish([...toasts.slice(-2), { id, text, kind }]);
  setTimeout(() => publish(toasts.filter((t) => t.id !== id)), 4000);
}

/** For controls in the design that the backend has no feature behind. */
export const unsupported = (feature: string): void => toast(`${feature} is not available yet`, 'info');

/** Runs an action and reports a failure as a toast. */
export function attempt(task: Promise<unknown>, success?: string): void {
  task.then(
    () => success && toast(success),
    (error: unknown) => toast(errorText(error), 'error'),
  );
}

export function Toaster() {
  const list = useSyncExternalStore(
    (l) => {
      toastListeners.add(l);
      return () => toastListeners.delete(l);
    },
    () => toasts,
    () => noToasts,
  );
  return (
    <div aria-live="polite" className="fixed bottom-24 left-1/2 -translate-x-1/2 z-[100] flex flex-col items-center gap-space-sm pointer-events-none w-max max-w-[92vw]">
      {list.map((t) => (
        <div key={t.id} className="px-4 py-2 rounded-full bg-inverse-surface text-inverse-on-surface shadow-md flex items-center gap-2 animate-pop">
          <Icon name={t.kind === 'ok' ? 'check_circle' : t.kind === 'error' ? 'error' : 'info'} className={cx('text-[18px]', t.kind === 'error' ? 'text-error-container' : 'text-primary-fixed')} />
          <span className="text-caption-sm-bold">{t.text}</span>
        </div>
      ))}
    </div>
  );
}

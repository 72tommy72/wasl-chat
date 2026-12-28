'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { AppShell, RequireAuth } from '@/components/shell';
import { cx, Empty, Icon } from '@/components/ui';
import { useStore } from '@/lib/store';

function Moderation({ children }: { children: ReactNode }) {
  const admin = useStore((s) => s.me?.role === 'ADMIN');
  const pathname = usePathname();
  // The API enforces the role; this only avoids showing a page that cannot work.
  if (!admin) return <div className="flex-1 flex items-center justify-center"><Empty icon="lock" title="Moderators only" text="Your account does not have access to this page." action={<Link href="/conversations" className="text-caption-sm-bold text-primary">Back to chats</Link>} /></div>;
  const link = (href: string, icon: string, label: string) => (
    <Link href={href} className={cx('flex items-center gap-space-sm px-space-md h-11 rounded-xl text-caption-sm-bold shrink-0', pathname.startsWith(href) ? 'bg-surface-container text-primary' : 'text-on-surface-variant hover:bg-surface-container-low')}>
      <Icon name={icon} className="text-[20px]" />{label}
    </Link>
  );
  return (
    <div className="flex-1 min-h-0 flex flex-col lg:flex-row">
      <nav className="shrink-0 lg:w-56 bg-surface-container-lowest flex lg:flex-col gap-space-xs p-space-sm lg:p-space-md shadow-[1px_0_0_0_rgba(79,70,229,0.06)] overflow-x-auto">
        <span className="hidden lg:flex items-center gap-space-sm px-space-md pb-space-md text-title-md"><Icon name="shield" className="text-primary text-[22px]" />Wasl Admin</span>
        {link('/admin/reports', 'flag', 'Reports')}
        {link('/admin/users', 'group', 'Users')}
      </nav>
      <div className="flex-1 min-w-0 min-h-0 flex flex-col">{children}</div>
    </div>
  );
}

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <RequireAuth>
      <AppShell>
        <Moderation>{children}</Moderation>
      </AppShell>
    </RequireAuth>
  );
}

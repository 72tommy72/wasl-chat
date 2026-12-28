import type { ReactNode } from 'react';
import { AppShell, RequireAuth } from '@/components/shell';

export default function Layout({ children }: { children: ReactNode }) {
  return (
    <RequireAuth>
      <AppShell>{children}</AppShell>
    </RequireAuth>
  );
}

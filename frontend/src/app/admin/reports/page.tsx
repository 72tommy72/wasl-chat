'use client';

import Link from 'next/link';
import { useState } from 'react';
import { Page } from '@/components/shell';
import { attempt, Avatar, Card, cx, Empty, ErrorNote, Icon, IconButton, Loading } from '@/components/ui';
import { api } from '@/lib/api';
import { ago, REPORT_CATEGORIES } from '@/lib/format';
import { useAsync } from '@/lib/hooks';
import type { Page as ApiPage, Report, ReportStatus } from '@/lib/types';

const TABS: { value: ReportStatus; label: string }[] = [{ value: 'OPEN', label: 'Open' }, { value: 'RESOLVED', label: 'Resolved' }, { value: 'DISMISSED', label: 'Dismissed' }];
const category = (value: string) => REPORT_CATEGORIES.find((c) => c.value === value)!;
const COLUMNS = 'lg:grid lg:grid-cols-[160px_1.2fr_2fr_1fr_90px_70px] lg:items-center lg:gap-space-md';

export default function ReportsQueue() {
  const [status, setStatus] = useState<ReportStatus>('OPEN');
  const [more, setMore] = useState<Report[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const first = useAsync(async () => {
    setMore([]);
    const page = await api<ApiPage<Report>>('/admin/reports', { query: { status, limit: 25 } });
    setCursor(page.page.nextCursor);
    return page.data;
  }, [status]);
  const reports = [...(first.data ?? []), ...more];
  return (
    <Page title="Reports" wide actions={<IconButton icon="refresh" label="Refresh" onClick={() => void first.reload()} />}>
      <div role="tablist" className="flex gap-space-sm">
        {TABS.map((t) => (
          <button key={t.value} type="button" role="tab" aria-selected={status === t.value} onClick={() => setStatus(t.value)} className={cx('h-9 px-space-lg rounded-full text-caption-sm-bold', status === t.value ? 'bg-surface-container text-primary' : 'text-on-surface-variant')}>{t.label}</button>
        ))}
      </div>
      {first.error && <ErrorNote error={first.error} onRetry={first.reload} />}
      {first.loading ? <Loading /> : reports.length === 0 ? <Card><Empty icon="task_alt" title="No reports here" /></Card> : (
        <Card>
          <div className={cx('hidden px-space-lg py-space-sm text-timestamp-xs font-semibold uppercase tracking-wider text-on-surface-variant', COLUMNS)}>
            <span>Category</span><span>Reported entity</span><span>Content excerpt</span><span>Reporter</span><span>Open reports</span><span>Filed</span>
          </div>
          {reports.map((r) => (
            <Link key={r.id} href={`/admin/reports/${r.id}`} className={cx('flex flex-col gap-space-sm px-space-lg py-space-md hover:bg-surface-container-low', COLUMNS)}>
              <span className="self-start lg:self-auto justify-self-start flex items-center gap-1 px-space-sm py-1 rounded-full bg-error-container/60 text-error text-timestamp-xs font-semibold"><Icon name={category(r.category).icon} className="text-[14px]" />{category(r.category).label}</span>
              <span className="min-w-0 flex flex-col"><span className="text-caption-sm-bold truncate">{r.targetUser?.displayName ?? r.conversationTitle ?? 'Conversation'}</span><span className="text-timestamp-xs text-on-surface-variant truncate">{r.targetUser ? `@${r.targetUser.username}` : 'Group'}</span></span>
              <span className="text-caption-sm text-on-surface-variant line-clamp-2 break-words">{r.messageContent ? `“${r.messageContent}”` : (r.details ?? '—')}</span>
              <span className="flex items-center gap-space-sm min-w-0"><Avatar name={r.reporter.displayName} url={r.reporter.avatarUrl} size={24} /><span className="text-caption-sm truncate">{r.reporter.displayName}</span></span>
              <span className="justify-self-start text-timestamp-xs px-2 py-0.5 rounded-full bg-surface-container text-primary font-semibold">{r.openReportsAgainstUser} open</span>
              <span className="text-timestamp-xs text-on-surface-variant">{ago(r.createdAt)}</span>
            </Link>
          ))}
        </Card>
      )}
      {cursor && !first.loading && (
        <button type="button" className="self-center text-caption-sm-bold text-primary" onClick={() => attempt(api<ApiPage<Report>>('/admin/reports', { query: { status, cursor, limit: 25 } }).then((p) => { setMore((m) => [...m, ...p.data]); setCursor(p.page.nextCursor); }))}>Load more</button>
      )}
    </Page>
  );
}

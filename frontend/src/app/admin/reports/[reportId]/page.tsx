'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState, type FormEvent } from 'react';
import { Page } from '@/components/shell';
import { Avatar, Button, Check, cx, ErrorNote, Icon, Loading, toast } from '@/components/ui';
import { api, errorText } from '@/lib/api';
import { dateTime, REPORT_CATEGORIES } from '@/lib/format';
import { useAsync } from '@/lib/hooks';
import type { Report } from '@/lib/types';

const card = 'rounded-xl bg-surface-container-lowest shadow-sm p-space-lg flex flex-col gap-space-md';

function Decision({ report, onDecided }: { report: Report; onDecided: (r: Report) => void }) {
  const [status, setStatus] = useState<'RESOLVED' | 'DISMISSED'>('RESOLVED');
  const [resolution, setResolution] = useState('');
  const [deleteMessage, setDelete] = useState(false);
  const [suspendUser, setSuspend] = useState(false);
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (suspendUser && status === 'RESOLVED' && !window.confirm(`Suspend ${report.targetUser?.displayName}? They are signed out everywhere.`)) return;
    setBusy(true);
    try {
      onDecided(await api<Report>(`/admin/reports/${report.id}`, {
        method: 'PATCH',
        body: {
          status,
          ...(resolution.trim() ? { resolution: resolution.trim() } : {}),
          ...(status === 'RESOLVED' ? { deleteMessage, suspendUser } : {}),
        },
      }));
      toast('Decision saved');
    } catch (e) {
      toast(errorText(e), 'error');
      setBusy(false);
    }
  };
  const verdict = (value: typeof status, title: string, note: string) => (
    <button type="button" role="radio" aria-checked={status === value} onClick={() => setStatus(value)} className={cx('flex gap-space-md p-space-md rounded-xl text-left', status === value ? 'bg-surface-container' : 'bg-surface-container-low')}>
      <Check on={status === value} className="!w-5 !h-5" /><span className="flex flex-col"><span className="text-caption-sm-bold">{title}</span><span className="text-timestamp-xs text-on-surface-variant">{note}</span></span>
    </button>
  );
  const action = (on: boolean, set: (v: boolean) => void, title: string, note: string) => (
    <button type="button" role="checkbox" aria-checked={on} onClick={() => set(!on)} className="flex gap-space-md text-left">
      <Check on={on} className="!w-5 !h-5 !rounded" /><span className="flex flex-col"><span className="text-caption-sm-bold">{title}</span><span className="text-timestamp-xs text-on-surface-variant">{note}</span></span>
    </button>
  );
  return (
    <form onSubmit={submit} className={card}>
      <h2 className="flex items-center gap-space-sm text-name-md"><Icon name="gavel" className="text-primary text-[20px]" />Moderation Decision</h2>
      <div role="radiogroup" className="flex flex-col gap-space-sm">
        {verdict('RESOLVED', 'Resolve Report', 'Take action or confirm it was handled')}
        {verdict('DISMISSED', 'Dismiss Report', 'No violation found')}
      </div>
      <label className="flex flex-col gap-space-xs">
        <span className="flex justify-between"><span className="text-caption-sm-bold">Resolution Note (optional)</span><span className="text-timestamp-xs text-on-surface-variant">{resolution.length}/500</span></span>
        <textarea rows={3} maxLength={500} value={resolution} onChange={(e) => setResolution(e.target.value)} placeholder="Provide context for the moderation log..." className="rounded-xl bg-surface-container-low p-space-md text-caption-sm resize-none focus:outline-none focus:ring-2 focus:ring-primary/20" />
      </label>
      {status === 'RESOLVED' && (
        <>
          {report.messageId && !report.messageDeleted && action(deleteMessage, setDelete, 'Delete message for everyone', 'The reported text is kept as evidence')}
          {report.targetUser && action(suspendUser, setSuspend, `Suspend ${report.targetUser.displayName}`, 'Signs them out and disables sign-in')}
        </>
      )}
      <Button type="submit" icon="task_alt" busy={busy}>Submit Decision</Button>
      <p className="text-timestamp-xs text-on-surface-variant">A report can only be decided once.</p>
    </form>
  );
}

export default function ReportReview() {
  const { reportId } = useParams<{ reportId: string }>();
  const { data: r, error, reload, setData } = useAsync(() => api<Report>(`/admin/reports/${reportId}`), [reportId]);
  const label = r ? REPORT_CATEGORIES.find((c) => c.value === r.category)!.label : '';
  const open = r?.status === 'OPEN';
  return (
    <Page title={`${open === false ? 'Report' : 'Report Review'} #${reportId.slice(0, 8)}`} back="/admin/reports" wide>
      {error && <ErrorNote error={error} onRetry={reload} />}
      {!r && !error && <Loading />}
      {r && (
        <div className="grid lg:grid-cols-[1fr_360px] gap-space-lg items-start">
          <div className="flex flex-col gap-space-lg min-w-0">
            <section className={card}>
              <div className="flex flex-wrap items-center justify-between gap-space-sm">
                <h2 className="flex items-center gap-space-sm text-name-md"><Icon name="inventory_2" className="text-primary text-[20px]" />Report Evidence</h2>
                {r.messageDeleted && <span className="px-space-sm py-1 rounded-full bg-error-container text-error text-timestamp-xs font-semibold">Deleted for everyone</span>}
              </div>
              <dl className="grid grid-cols-2 gap-space-md rounded-xl bg-surface-container-low p-space-md">
                {[['Category', label], ['Conversation', r.conversationTitle ?? (r.conversationId ? 'Direct chat' : '—')], ['Filed', dateTime(r.createdAt)], ['Status', r.status.toLowerCase()]].map(([k, v]) => (
                  <div key={k}><dt className="text-timestamp-xs uppercase tracking-wider text-on-surface-variant">{k}</dt><dd className="text-caption-sm-bold capitalize">{v}</dd></div>
                ))}
              </dl>
              {r.messageId && <blockquote className="border-l-4 border-error bg-surface-container-low rounded-r-xl p-space-md break-words whitespace-pre-wrap">{r.messageContent || 'No text (attachment only)'}</blockquote>}
            </section>
            <section className={card}>
              <h2 className="text-name-md">Reporting Party</h2>
              <div className="flex items-center gap-space-md"><Avatar name={r.reporter.displayName} url={r.reporter.avatarUrl} size={40} /><div className="flex flex-col"><span className="text-caption-sm-bold">{r.reporter.displayName}</span><span className="text-timestamp-xs text-on-surface-variant">@{r.reporter.username}</span></div></div>
              {r.details && <p className="rounded-xl bg-surface-container-low p-space-md text-caption-sm italic break-words">“{r.details}”</p>}
            </section>
            {r.targetUser && (
              <section className={card}>
                <div className="flex justify-between items-center"><h2 className="text-name-md">Reported User Profile</h2><Link href={`/admin/users?user=${r.targetUser.id}`} className="text-caption-sm-bold text-primary">Manage account</Link></div>
                <div className="flex flex-wrap items-center gap-space-md">
                  <Avatar name={r.targetUser.displayName} url={r.targetUser.avatarUrl} size={48} />
                  <div className="flex-1 flex flex-col"><span className="text-caption-sm-bold">{r.targetUser.displayName}</span><span className="text-timestamp-xs text-on-surface-variant">@{r.targetUser.username}</span></div>
                  <span className="px-space-md py-1 rounded-full bg-error text-on-error text-timestamp-xs font-semibold">{r.openReportsAgainstUser} open reports against this user</span>
                </div>
              </section>
            )}
          </div>
          {open ? <Decision report={r} onDecided={setData} /> : (
            <section className={card}>
              <h2 className="flex items-center gap-space-sm text-name-md"><Icon name="task_alt" className="text-primary text-[20px]" />Resolution Summary</h2>
              <p className="rounded-xl bg-surface-container p-space-md text-caption-sm-bold capitalize">{r.status.toLowerCase()}</p>
              {r.resolvedAt && <p className="text-caption-sm text-on-surface-variant">Decided {dateTime(r.resolvedAt)}</p>}
              {r.resolution && <p className="rounded-xl bg-surface-container-low p-space-md text-caption-sm italic break-words">“{r.resolution}”</p>}
              <Link href="/admin/reports" className="h-12 rounded-xl bg-surface-container text-primary text-name-md flex items-center justify-center">Back to reports queue</Link>
            </section>
          )}
        </div>
      )}
    </Page>
  );
}

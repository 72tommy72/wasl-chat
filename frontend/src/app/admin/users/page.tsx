'use client';

import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import { Page } from '@/components/shell';
import { Avatar, Button, cx, ErrorNote, Icon, toast } from '@/components/ui';
import { api, errorText } from '@/lib/api';
import { ago, shortDate } from '@/lib/format';
import { useDebounced } from '@/lib/hooks';
import type { AccountStatus, AdminUser, Page as Paged, PublicUser } from '@/lib/types';

const FILTERS: { label: string; value?: AccountStatus }[] = [
  { label: 'All' }, { label: 'Active', value: 'ACTIVE' }, { label: 'Suspended', value: 'SUSPENDED' }, { label: 'Deleted', value: 'DEACTIVATED' },
];
const REASONS = ['Suspicious message spam & bulk invites', 'Harassment or abuse', 'Impersonation', 'Compromised account', 'Other'];
const STATUS_LABEL: Record<AccountStatus, string> = { ACTIVE: 'Active', SUSPENDED: 'Suspended', DEACTIVATED: 'Deleted' };

function Users() {
  const preset = useSearchParams().get('user');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<AccountStatus>();
  const [users, setUsers] = useState<AdminUser[]>();
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [picked, setPicked] = useState<AdminUser>();
  const [confirm, setConfirm] = useState<'ACTIVE' | 'SUSPENDED'>();
  const [reason, setReason] = useState(REASONS[0]!);
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const q = useDebounced(query.trim().replace(/^@/, ''), 400);

  const load = async (cursor?: string) => {
    setLoading(true);
    try {
      const page = await api<Paged<AdminUser>>('/admin/users', { query: { q: q || undefined, status: filter, cursor, limit: 30 } });
      setUsers((old) => (cursor && old ? [...old, ...page.data] : page.data));
      setNext(page.page.nextCursor);
      setError(undefined);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [q, filter]);

  // Arriving from a report: open that account.
  useEffect(() => {
    if (!preset) return;
    void (async () => {
      try {
        const person = await api<PublicUser>(`/users/${preset}`);
        const found = await api<Paged<AdminUser>>('/admin/users', { query: { q: person.username, limit: 10 } });
        setPicked(found.data.find((u) => u.id === preset));
      } catch (e) {
        toast(errorText(e), 'error');
      }
    })();
  }, [preset]);

  const setStatus = (id: string, status: AccountStatus) => {
    setUsers((old) => old?.map((u) => (u.id === id ? { ...u, status } : u)));
    setPicked((p) => (p?.id === id ? { ...p, status } : p));
  };

  const apply = async (status: 'ACTIVE' | 'SUSPENDED') => {
    if (!picked) return;
    setBusy(true);
    try {
      const why = status === 'SUSPENDED' ? [reason, notes.trim()].filter(Boolean).join(': ') : undefined;
      await api(`/admin/users/${picked.id}/status`, { method: 'PATCH', body: { status, reason: why } });
      setStatus(picked.id, status);
      toast(`${picked.displayName}: ${STATUS_LABEL[status].toLowerCase()}`);
      setConfirm(undefined);
      setNotes('');
    } catch (e) {
      toast(errorText(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  const reset = () => { setQuery(''); setFilter(undefined); };
  const pill = { ACTIVE: 'bg-[#dcfce7] text-[#166534]', SUSPENDED: 'bg-error-container text-on-error-container', DEACTIVATED: 'bg-surface-container-high text-on-surface-variant' } as const;
  const dot = { ACTIVE: 'bg-[#16a34a]', SUSPENDED: 'bg-error', DEACTIVATED: 'bg-outline' } as const;

  return (
    <Page title="Users" wide>
      <div className={cx('grid gap-space-lg items-start', picked && 'lg:grid-cols-[minmax(0,1fr)_380px]')}>
        <div className="flex flex-col gap-space-lg min-w-0">
          <section className="rounded-xl bg-surface-container-lowest shadow-sm p-space-lg flex flex-col gap-space-md">
            <div>
              <p className="text-timestamp-xs text-primary uppercase tracking-wider">Directory &amp; security controls</p>
              <h2 className="text-title-lg">User Accounts &amp; Privileges</h2>
              <p className="text-body-md text-on-surface-variant mt-space-xs">Manage user access and enforce immediate account suspensions across all active sessions.</p>
            </div>
            <div className="flex flex-col sm:flex-row gap-space-md sm:items-center">
              <div className="relative flex items-center h-12 sm:w-72 rounded-xl bg-surface-container-low">
                <Icon name="search" className="absolute left-space-md text-[20px] text-on-surface-variant" />
                <input value={query} onChange={(e) => setQuery(e.target.value)} maxLength={100} placeholder="Search name, @username or email" aria-label="Search users" className="w-full h-full pl-11 pr-4 bg-transparent focus:outline-none" />
              </div>
              <div className="flex gap-space-sm overflow-x-auto">
                {FILTERS.map((f) => (
                  <button key={f.label} type="button" onClick={() => setFilter(f.value)}
                    className={cx('h-10 px-space-md rounded-full text-caption-sm-bold shrink-0', filter === f.value ? 'bg-primary-container text-on-primary' : 'bg-surface-container text-on-surface-variant')}>{f.label}</button>
                ))}
              </div>
            </div>
          </section>

          {error && <ErrorNote error={error} onRetry={() => void load()} />}
          {loading && !users && (
            <div aria-label="Loading" className="rounded-xl bg-surface-container-low p-space-lg flex flex-col gap-space-sm animate-pulse">
              {Array.from({ length: 4 }, (_, i) => <span key={i} className="h-12 rounded-xl bg-surface-container" />)}
            </div>
          )}
          {users?.length === 0 && (
            <div className="rounded-xl bg-surface-container-lowest shadow-sm p-space-xl flex flex-col items-center text-center gap-space-sm">
              <span className="w-14 h-14 rounded-full bg-surface-container flex items-center justify-center text-on-surface-variant"><Icon name="person_search" className="text-[28px]" /></span>
              <span className="text-name-md">No users matching search</span>
              <p className="text-caption-sm text-on-surface-variant">{q ? `Query for “${q}” yielded 0 results in the directory.` : 'No accounts in this filter.'}</p>
              <Button variant="soft" onClick={reset} className="!h-10">Reset Filters</Button>
            </div>
          )}
          {!!users?.length && (
            <section className="rounded-xl bg-surface-container-low overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left min-w-[560px]">
                  <thead>
                    <tr className="text-name-md text-on-surface">
                      <th className="px-space-lg py-space-md font-normal">User</th>
                      <th className="px-space-md py-space-md font-normal hidden md:table-cell">Internal Email</th>
                      <th className="px-space-md py-space-md font-normal">Status</th>
                      <th className="px-space-md py-space-md font-normal hidden sm:table-cell">Joined Date</th>
                      <th className="px-space-md py-space-md font-normal text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {users.map((u) => (
                      <tr key={u.id} className={cx('transition-colors', picked?.id === u.id ? 'bg-primary-fixed/40' : 'bg-surface-container-lowest')}>
                        <td className="px-space-lg py-space-sm">
                          <span className="flex items-center gap-space-md min-w-0">
                            <Avatar name={u.displayName} url={u.avatarUrl} size={40} />
                            <span className="flex flex-col min-w-0"><span className="text-name-md truncate">{u.displayName}{u.role === 'ADMIN' && <span className="ml-space-xs text-timestamp-xs px-2 py-0.5 rounded-full bg-primary-fixed text-primary">Admin</span>}</span><span className="text-timestamp-xs text-on-surface-variant truncate">@{u.username}</span></span>
                          </span>
                        </td>
                        <td className="px-space-md py-space-sm hidden md:table-cell text-caption-sm text-on-surface-variant truncate max-w-[200px]">{u.email}</td>
                        <td className="px-space-md py-space-sm"><span className={cx('inline-flex items-center gap-1.5 px-space-sm py-1 rounded-full text-caption-sm-bold', pill[u.status])}><span className={cx('w-1.5 h-1.5 rounded-full', dot[u.status])} />{STATUS_LABEL[u.status]}</span></td>
                        <td className="px-space-md py-space-sm hidden sm:table-cell text-caption-sm text-on-surface-variant whitespace-nowrap">{shortDate(u.createdAt)}</td>
                        <td className="px-space-md py-space-sm text-right">
                          <button type="button" onClick={() => { setPicked(u); setConfirm(undefined); }} className={cx('h-9 px-space-md rounded-lg text-caption-sm-bold whitespace-nowrap', picked?.id === u.id ? 'bg-primary-container text-on-primary' : 'bg-surface-container text-on-surface')}>{picked?.id === u.id ? 'Manage' : 'View Details'}</button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="px-space-lg py-space-md flex items-center justify-between gap-space-md flex-wrap">
                <span className="text-caption-sm text-on-surface-variant">Showing <b className="text-on-surface">{users.length}</b> registered users</span>
                {next && <Button variant="soft" icon="refresh" busy={loading} onClick={() => void load(next)} className="!h-10 !bg-surface-container-lowest">Load More Users</Button>}
              </div>
            </section>
          )}
        </div>

        {picked && (
          <aside aria-label="Selected profile" className="rounded-xl bg-surface-container-lowest shadow-sm p-space-lg flex flex-col gap-space-md lg:sticky lg:top-space-lg">
            <div className="flex items-center justify-between gap-space-sm">
              <span className="flex items-center gap-space-sm text-name-md"><Icon name="badge" className="text-primary text-[20px]" />Inspect Selected Profile</span>
              {picked.status === 'SUSPENDED' && <span className="text-timestamp-xs px-2 py-1 rounded-full bg-error-container text-on-error-container">Suspended</span>}
            </div>
            <div className="rounded-xl bg-surface-container-low p-space-md flex items-center gap-space-md">
              <Avatar name={picked.displayName} url={picked.avatarUrl} size={64} />
              <div className="flex flex-col min-w-0"><span className="text-title-md truncate">{picked.displayName}</span><span className="text-name-md text-primary truncate">@{picked.username}</span><span className="text-caption-sm text-on-surface-variant truncate">{picked.email}{picked.emailVerified ? '' : ' (not verified)'}</span></div>
            </div>
            <div className="grid grid-cols-2 gap-space-sm">
              <div className="rounded-xl bg-surface-container-low p-space-md"><p className="text-timestamp-xs text-on-surface-variant uppercase tracking-wider">Account age</p><p className="text-name-md">Joined {shortDate(picked.createdAt)}</p></div>
              <div className="rounded-xl bg-surface-container-low p-space-md"><p className="text-timestamp-xs text-on-surface-variant uppercase tracking-wider">Last seen</p><p className="text-name-md">{picked.lastSeenAt ? ago(picked.lastSeenAt) : 'Never'}</p></div>
            </div>
            {picked.status !== 'DEACTIVATED' && picked.role !== 'ADMIN' && (
              picked.status === 'ACTIVE'
                ? <Button variant="danger" icon="block" onClick={() => setConfirm('SUSPENDED')} className="!h-14">Suspend Account</Button>
                : <Button variant="soft" icon="history" busy={busy} onClick={() => void apply('ACTIVE')} className="!h-14">Reactivate Account</Button>
            )}
            {confirm === 'SUSPENDED' && (
              <div className="rounded-xl bg-primary-fixed/40 p-space-md flex flex-col gap-space-md">
                <div className="flex items-start gap-space-sm">
                  <span className="w-9 h-9 rounded-lg bg-error-container text-error flex items-center justify-center shrink-0"><Icon name="warning" className="text-[20px]" /></span>
                  <div><p className="text-name-md">Suspend this account?</p><p className="text-caption-sm text-on-surface-variant">{picked.displayName} is signed out on all devices and can’t sign in until you reactivate the account.</p></div>
                </div>
                <label className="flex flex-col gap-space-xs"><span className="text-caption-sm-bold">Reason for suspension (required for audit log)</span>
                  <select value={reason} onChange={(e) => setReason(e.target.value)} className="h-12 rounded-xl bg-surface-container-lowest px-space-md focus:outline-none focus:ring-2 focus:ring-primary-container">
                    {REASONS.map((r) => <option key={r}>{r}</option>)}
                  </select>
                </label>
                <textarea value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={300} rows={3} aria-label="Notes" placeholder="Notes (optional)" className="rounded-xl bg-surface-container-lowest p-space-md resize-none focus:outline-none focus:ring-2 focus:ring-primary-container" />
                <div className="flex justify-end gap-space-sm">
                  <Button variant="soft" onClick={() => setConfirm(undefined)} className="!h-10 !bg-surface-container-lowest">Cancel</Button>
                  <Button variant="danger" busy={busy} icon="block" onClick={() => void apply('SUSPENDED')} className="!h-10">Suspend</Button>
                </div>
              </div>
            )}
          </aside>
        )}
      </div>
    </Page>
  );
}

export default function AdminUsers() {
  return <Suspense><Users /></Suspense>;
}

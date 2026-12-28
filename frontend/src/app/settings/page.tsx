'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { Page } from '@/components/shell';
import { Avatar, Button, Card, Confirm, Icon, Row, SectionTitle, toast } from '@/components/ui';
import { api } from '@/lib/api';
import { useAsync } from '@/lib/hooks';
import { signOut } from '@/lib/session';
import { useStore } from '@/lib/store';
import type { Session } from '@/lib/types';

export default function Settings() {
  const me = useStore((s) => s.me)!;
  const [permission, setPermission] = useState<NotificationPermission | 'unsupported'>('unsupported');
  const [dismissed, setDismissed] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const devices = useAsync(() => api<{ data: Session[] }>('/auth/sessions'), []);
  useEffect(() => {
    if (typeof Notification !== 'undefined') setPermission(Notification.permission);
  }, []);
  const enable = async () => {
    if (permission === 'unsupported') return toast('This browser does not support notifications', 'info');
    const result = await Notification.requestPermission();
    setPermission(result);
    if (result === 'denied') toast('Notifications are blocked in your browser settings', 'info');
  };
  return (
    <Page title="Settings" large>
      <section className="bg-surface-container-lowest rounded-xl p-space-lg shadow-sm flex items-center justify-between gap-space-md">
        <div className="flex items-center gap-space-md min-w-0">
          <Avatar name={me.displayName} url={me.avatarUrl} size={56} online />
          <div className="flex flex-col min-w-0"><h2 className="text-name-md truncate">{me.displayName}</h2><span className="text-caption-sm text-on-surface-variant truncate">@{me.username}</span></div>
        </div>
        <Link href="/settings/profile" className="min-h-11 px-space-lg rounded-full bg-primary-fixed/60 text-primary flex items-center text-caption-sm-bold">Edit</Link>
      </section>
      {permission === 'default' && !dismissed && (
        <aside className="relative rounded-xl bg-surface-container-high/70 p-space-md shadow-sm flex flex-col gap-space-md">
          <button type="button" aria-label="Dismiss" onClick={() => setDismissed(true)} className="absolute top-1 right-1 w-11 h-11 flex items-center justify-center text-on-surface-variant"><Icon name="close" className="text-[18px]" /></button>
          <div className="flex items-start gap-space-md pr-10">
            <span className="w-10 h-10 rounded-full bg-primary/10 flex items-center justify-center text-primary"><Icon name="notifications_active" fill className="text-[20px]" /></span>
            <div className="flex flex-col"><span className="text-caption-sm-bold">Stay updated</span><p className="text-caption-sm text-on-surface-variant">Turn on notifications so you don’t miss messages while Wasl is open in a background tab.</p></div>
          </div>
          <Button className="self-end !h-11 !text-caption-sm-bold" iconAfter="arrow_forward" onClick={enable}>Turn on</Button>
        </aside>
      )}
      <section className="flex flex-col gap-space-xs">
        <SectionTitle>Preferences</SectionTitle>
        <Card>
          <Row icon="star" title="Starred messages" subtitle="Your favourites from all chats" href="/starred" />
          <Row icon="manage_accounts" title="Account" subtitle="Password and account removal" href="/settings/account" />
          <Row icon="lock" title="Privacy" subtitle="Read receipts and blocked people" href="/settings/privacy" />
          <Row icon="devices" title="Devices" value={devices.data?.data.length} href="/settings/devices" />
          <Row icon="notifications" title="Notifications" subtitle={permission === 'granted' ? 'On for this browser' : 'Off for this browser'} onClick={enable} />
          {me.role === 'ADMIN' && <Row icon="shield" title="Moderation" subtitle="Reports and user accounts" href="/admin/reports" />}
        </Card>
      </section>
      <Card><Row icon="logout" danger title="Sign out" onClick={() => setConfirm(true)} /></Card>
      {confirm && <Confirm danger icon="devices" title="Sign out of this device?" text="You will need to enter your password to sign back in on this device." action="Sign out" onClose={() => setConfirm(false)} onConfirm={() => signOut()} />}
    </Page>
  );
}

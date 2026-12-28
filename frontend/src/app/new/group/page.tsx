'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { PeoplePicker } from '@/components/chat/people';
import { Page } from '@/components/shell';
import { Avatar, Button, Icon, SectionTitle, toast } from '@/components/ui';
import { api, errorText, upload } from '@/lib/api';
import { applyDetail, patchConversation } from '@/lib/chat';
import type { ConversationDetail, PublicUser } from '@/lib/types';

export default function NewGroup() {
  const router = useRouter();
  const [step, setStep] = useState<'members' | 'details'>('members');
  const [selected, setSelected] = useState<PublicUser[]>([]);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [photo, setPhoto] = useState<File>();
  const [preview, setPreview] = useState<string>();
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!photo) return;
    const url = URL.createObjectURL(photo);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [photo]);
  const toggle = (u: PublicUser) => setSelected((s) => (s.some((x) => x.id === u.id) ? s.filter((x) => x.id !== u.id) : [...s, u]));

  const create = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    try {
      const detail = await api<ConversationDetail>('/conversations', {
        method: 'POST',
        body: { type: 'GROUP', title: title.trim(), memberIds: selected.map((u) => u.id), ...(description.trim() ? { description: description.trim() } : {}) },
      });
      applyDetail(detail);
      if (photo) {
        try {
          const { avatarUrl } = await upload<{ avatarUrl: string }>(`/conversations/${detail.id}/avatar`, photo, photo.name, { method: 'PUT' });
          patchConversation(detail.id, { avatarUrl });
        } catch (e) {
          toast(`Group created, but the photo failed: ${errorText(e)}`, 'error');
        }
      }
      router.replace(`/conversations/${detail.id}`);
    } catch (e) {
      toast(errorText(e), 'error');
      setBusy(false);
    }
  };

  if (step === 'members') {
    return (
      <Page title="Add Members" back="/new" actions={<button type="button" onClick={() => setStep('details')} className="text-name-md text-primary-container px-space-xs min-h-11">Next</button>}>
        <PeoplePicker selected={selected} onToggle={toggle} max={255} />
      </Page>
    );
  }
  return (
    <Page title="New Group Details" back={() => setStep('members')}>
      <form onSubmit={create} className="flex flex-col gap-space-lg">
        <div className="flex flex-col items-center gap-space-sm">
          <button type="button" onClick={() => input.current?.click()} aria-label="Add group photo" className="relative w-24 h-24 rounded-full bg-surface-container-high text-primary flex items-center justify-center">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            {preview ? <img src={preview} alt="" className="w-full h-full rounded-full object-cover" /> : <Icon name="groups" className="text-[40px]" />}
            <span className="absolute bottom-0 right-0 w-9 h-9 rounded-full bg-primary-container text-on-primary flex items-center justify-center ring-2 ring-surface"><Icon name="photo_camera" className="text-[18px]" /></span>
          </button>
          <span className="text-caption-sm-bold text-primary">Add group photo</span>
          <input ref={input} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={(e) => setPhoto(e.target.files?.[0])} />
        </div>
        <label className="flex flex-col gap-space-xs">
          <span className="text-caption-sm-bold">Group name <span className="text-error">*</span></span>
          <input required maxLength={100} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Product Design Core" className="h-12 rounded-xl bg-surface-container-low px-space-md shadow-sm focus:outline-none focus:ring-2 focus:ring-primary/30" />
        </label>
        <label className="flex flex-col gap-space-xs">
          <span className="flex justify-between"><span className="text-caption-sm-bold">Description (optional)</span><span className="text-timestamp-xs text-on-surface-variant">{description.length}/500</span></span>
          <textarea rows={3} maxLength={500} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What is this group about?" className="rounded-xl bg-surface-container-low p-space-md shadow-sm resize-none focus:outline-none focus:ring-2 focus:ring-primary/30" />
          <span className="text-caption-sm text-on-surface-variant">Visible to all members when they join the group.</span>
        </label>
        <section className="flex flex-col gap-space-sm">
          <SectionTitle aside={<button type="button" onClick={() => setStep('members')} className="px-space-md py-1 rounded-full bg-surface-container text-primary font-semibold">Add more</button>}>Members · {selected.length}</SectionTitle>
          <div className="flex gap-space-md overflow-x-auto py-space-xs">
            {selected.map((u) => (
              <span key={u.id} className="flex flex-col items-center gap-1 shrink-0"><Avatar name={u.displayName} url={u.avatarUrl} size={52} /><span className="text-caption-sm truncate max-w-16">{u.displayName.split(' ')[0]}</span></span>
            ))}
            {selected.length === 0 && <span className="text-caption-sm text-on-surface-variant">Only you for now. You can add people later.</span>}
          </div>
        </section>
        <Button type="submit" busy={busy} disabled={!title.trim()} iconAfter="arrow_forward">Create group</Button>
      </form>
    </Page>
  );
}

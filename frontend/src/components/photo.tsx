'use client';

import { useRef, useState, type ChangeEvent } from 'react';
import { api, errorText, upload } from '@/lib/api';
import { Avatar, Icon, Spinner, toast } from './ui';

/** Avatar with change/remove, for the user and for groups. */
export function PhotoPicker({ name, url, path, group, onChange, disabled }: { name: string; url: string | null; path: string; group?: boolean; onChange: (url: string | null) => void; disabled?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const pick = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) return toast('Photos can be up to 5 MB', 'error');
    setBusy(true);
    try {
      const result = await upload<{ avatarUrl: string }>(path, file, file.name, { method: 'PUT' });
      onChange(result.avatarUrl);
      toast('Photo updated');
    } catch (e) {
      toast(errorText(e), 'error');
    }
    setBusy(false);
  };
  const remove = async () => {
    setBusy(true);
    try {
      await api(path, { method: 'DELETE' });
      onChange(null);
    } catch (e) {
      toast(errorText(e), 'error');
    }
    setBusy(false);
  };
  return (
    <div className="flex flex-col items-center gap-space-sm">
      <div className="relative">
        <Avatar name={name} url={url} size={96} group={group} />
        {!disabled && (
          <button type="button" aria-label="Change photo" onClick={() => input.current?.click()} className="absolute bottom-0 right-0 w-9 h-9 rounded-full bg-primary-container text-on-primary flex items-center justify-center ring-2 ring-surface-container-lowest">
            {busy ? <Spinner className="w-4 h-4" /> : <Icon name="photo_camera" className="text-[18px]" />}
          </button>
        )}
      </div>
      {!disabled && (
        <div className="flex items-center gap-space-md text-caption-sm-bold">
          <button type="button" onClick={() => input.current?.click()} className="text-primary">{url ? 'Change photo' : 'Add a photo'}</button>
          {url && <button type="button" onClick={remove} className="text-error">Remove photo</button>}
        </div>
      )}
      {!disabled && <span className="text-timestamp-xs text-on-surface-variant">JPG, PNG or WebP up to 5 MB</span>}
      <input ref={input} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={pick} />
    </div>
  );
}

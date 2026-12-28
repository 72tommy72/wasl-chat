'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, errorText } from '@/lib/api';
import { assetUrl } from '@/lib/config';
import { sendMessage, startDirect } from '@/lib/chat';
import { ago, fileSize } from '@/lib/format';
import { useAsync } from '@/lib/hooks';
import { deleteStory, markStoryViewed, postPhotoStory, postTextStory } from '@/lib/stories';
import { useStore } from '@/lib/store';
import type { StoryGroup, StoryViewer } from '@/lib/types';
import { Avatar, Button, Confirm, cx, Empty, ErrorNote, Icon, Loading, Modal, toast } from './ui';

const STORY_MS = 6000;
const BACKGROUNDS = [
  'from-[#4f46e5] to-[#7c3aed]', 'from-[#0ea5e9] to-[#4f46e5]', 'from-[#f97316] to-[#db2777]',
  'from-[#10b981] to-[#0ea5e9]', 'from-[#6366f1] to-[#ec4899]',
];
const backgroundOf = (id: string): string => BACKGROUNDS[[...id].reduce((sum, ch) => sum + ch.charCodeAt(0), 0) % BACKGROUNDS.length]!;

function SeenBy({ storyId, count, onClose }: { storyId: string; count: number; onClose?: () => void }) {
  const { data, error, loading, reload } = useAsync(() => api<StoryViewer[]>(`/stories/${storyId}/viewers`), [storyId]);
  return (
    <div className="w-full bg-surface-container-lowest rounded-xl shadow-lg p-space-lg flex flex-col gap-space-md text-on-surface">
      <span aria-hidden="true" className="w-10 h-1 rounded-full bg-outline-variant/60 self-center md:hidden" />
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-space-sm">
          <Icon name="visibility" className="hidden md:block text-primary-container text-[20px]" />
          <h2 className="text-title-md">Seen by</h2>
          <span className="px-2.5 py-0.5 rounded-full bg-primary-fixed text-on-primary-fixed text-caption-sm-bold">{data?.length ?? count}</span>
        </div>
        {onClose && <button type="button" aria-label="Close" onClick={onClose} className="w-9 h-9 rounded-full hover:bg-surface-container flex items-center justify-center"><Icon name="close" className="text-[20px]" /></button>}
      </div>
      {error && <ErrorNote error={error} onRetry={reload} />}
      {loading && !data && <Loading />}
      {data?.length === 0 && <Empty icon="visibility_off" title="No views yet" text="People who open your story show up here." />}
      <ul className="flex flex-col gap-space-sm max-h-[40vh] overflow-y-auto">
        {data?.map((v) => (
          <li key={v.user.id} className="flex items-center justify-between p-space-sm rounded-xl bg-surface-container-low">
            <span className="flex items-center gap-space-md min-w-0">
              <Avatar name={v.user.displayName} url={v.user.avatarUrl} size={40} />
              <span className="flex flex-col min-w-0"><span className="text-name-md truncate">{v.user.displayName}</span><span className="text-timestamp-xs text-on-surface-variant">{ago(v.viewedAt)}</span></span>
            </span>
            <Icon name="done_all" className="text-[18px] text-primary-container" />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Story player: tap or use the arrow keys to move, Escape to close. Seen-by shows for my own stories. */
export function StoryViewerScreen({ groups, start, onClose }: { groups: StoryGroup[]; start: number; onClose: () => void }) {
  const meId = useStore((s) => s.me?.id);
  const [gi, setGi] = useState(start);
  const [si, setSi] = useState(() => {
    const first = groups[start]?.stories.findIndex((s) => !s.viewed) ?? 0;
    return first < 0 ? 0 : first;
  });
  const [progress, setProgress] = useState(0);
  const [sheet, setSheet] = useState<'viewers' | 'delete' | null>(null);
  const [reply, setReply] = useState('');
  const [host, setHost] = useState<HTMLElement | null>(null);
  const group = groups[gi];
  const story = group?.stories[si];
  const own = !!group && group.user.id === meId;
  const typing = reply.length > 0;
  const paused = sheet !== null || typing;
  useEffect(() => setHost(document.body), []);

  const next = useMemo(() => () => {
    if (group && si < group.stories.length - 1) setSi(si + 1);
    else if (gi < groups.length - 1) { setGi(gi + 1); setSi(0); }
    else onClose();
  }, [group, si, gi, groups.length, onClose]);
  const previous = () => {
    if (si > 0) setSi(si - 1);
    else if (gi > 0) { setGi(gi - 1); setSi(Math.max(0, (groups[gi - 1]?.stories.length ?? 1) - 1)); }
    else setProgress(0);
  };

  const storyId = story?.id;
  useEffect(() => {
    setProgress(0);
    setReply('');
    if (storyId && !own && !story?.viewed) markStoryViewed(storyId);
    // Only a different story restarts the clock and counts as a view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [storyId]);

  const ready = useRef(true);
  useEffect(() => {
    // A photo starts its clock when it has loaded.
    ready.current = !story?.mediaUrl;
  }, [storyId, story?.mediaUrl]);
  useEffect(() => {
    if (paused) return;
    const step = 60;
    const timer = setInterval(() => {
      if (!ready.current) return;
      setProgress((p) => Math.min(100, p + (step / STORY_MS) * 100));
    }, step);
    return () => clearInterval(timer);
  }, [paused, storyId]);
  useEffect(() => {
    if (progress >= 100) next();
  }, [progress, next]);
  useEffect(() => {
    if (!story) onClose();
  }, [story, onClose]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') return sheet === 'delete' ? undefined : onClose();
      if (sheet || (e.target instanceof HTMLInputElement)) return;
      if (e.key === 'ArrowRight') next();
      if (e.key === 'ArrowLeft') previous();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const sendReply = async (text: string) => {
    if (!group || !text.trim()) return;
    try {
      const chat = await startDirect(group.user.id);
      await sendMessage(chat.id, { content: `Replied to your story: ${text.trim()}` });
      setReply('');
      toast('Reply sent');
    } catch (e) {
      toast(errorText(e), 'error');
    }
  };

  if (!host || !group || !story) return null;
  const initials = group.user.displayName.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
  return createPortal(
    <div role="dialog" aria-modal="true" aria-label={`${group.user.displayName}’s story`} className="fixed inset-0 z-[90] bg-inverse-surface/95 flex items-center justify-center gap-space-lg md:p-space-lg">
      <button type="button" aria-label="Previous story" onClick={previous} className="max-md:hidden w-12 h-12 rounded-full bg-inverse-on-surface/15 text-inverse-on-surface flex items-center justify-center"><Icon name="chevron_left" className="text-[24px]" /></button>
      <div className="relative w-full max-w-[420px] h-full md:h-[min(92vh,780px)] md:rounded-xl overflow-hidden bg-inverse-surface text-inverse-on-surface shadow-xl select-none flex flex-col">
        {story.mediaUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img key={story.id} src={assetUrl(story.mediaUrl)!} alt="" onLoad={() => { ready.current = true; }} onError={() => { ready.current = true; }} className="absolute inset-0 w-full h-full object-cover" />
        ) : (
          <div className={cx('absolute inset-0 bg-gradient-to-br flex items-center justify-center p-space-xl', backgroundOf(story.id))}>
            <p className="text-title-lg text-center whitespace-pre-wrap break-words">{story.text}</p>
          </div>
        )}
        <div aria-hidden="true" className="absolute inset-x-0 top-0 h-32 bg-gradient-to-b from-inverse-surface/85 via-inverse-surface/40 to-transparent pointer-events-none" />
        <div aria-hidden="true" className="absolute inset-x-0 bottom-0 h-44 bg-gradient-to-t from-inverse-surface/90 via-inverse-surface/45 to-transparent pointer-events-none" />

        <div className="relative z-10 p-space-lg flex flex-col gap-space-md">
          <div className="flex gap-1.5 w-full" aria-hidden="true">
            {group.stories.map((s, index) => (
              <span key={s.id} className="h-1 flex-1 rounded-full bg-inverse-on-surface/30 overflow-hidden">
                <span className="block h-full bg-inverse-on-surface rounded-full transition-all duration-100" style={{ width: `${index < si ? 100 : index === si ? progress : 0}%` }} />
              </span>
            ))}
          </div>
          <div className="flex items-center justify-between gap-space-sm">
            <div className="flex items-center gap-space-sm min-w-0">
              {group.user.avatarUrl
                ? <Avatar name={group.user.displayName} url={group.user.avatarUrl} size={40} ring="ring-transparent" />
                : <span className="w-10 h-10 rounded-full bg-primary-fixed text-on-primary-fixed flex items-center justify-center shrink-0 text-caption-sm-bold shadow-sm">{initials}</span>}
              <div className="flex flex-col min-w-0">
                <span className="text-name-md truncate">{own ? 'My Story' : group.user.displayName}</span>
                <span className="text-timestamp-xs text-inverse-on-surface/75">{ago(story.createdAt)}</span>
              </div>
            </div>
            <button type="button" aria-label="Close story" onClick={onClose} className="w-11 h-11 rounded-full bg-inverse-surface/40 backdrop-blur-md flex items-center justify-center active:scale-95 transition-transform"><Icon name="close" className="text-[22px]" /></button>
          </div>
        </div>

        <button type="button" aria-label="Previous story" onClick={previous} className="absolute z-[5] left-0 inset-y-28 w-1/3 md:hidden" />
        <button type="button" aria-label="Next story" onClick={next} className="absolute z-[5] right-0 inset-y-28 w-2/3 md:hidden" />
        <div className="absolute z-[6] inset-y-24 inset-x-0 flex items-center justify-between px-space-sm pointer-events-none md:hidden">
          <span className="w-8 h-8 rounded-full bg-inverse-surface/35 backdrop-blur-sm flex items-center justify-center text-inverse-on-surface/70"><Icon name="chevron_left" className="text-[20px]" /></span>
          <span className="w-8 h-8 rounded-full bg-inverse-surface/35 backdrop-blur-sm flex items-center justify-center text-inverse-on-surface/70"><Icon name="chevron_right" className="text-[20px]" /></span>
        </div>

        <div className="relative z-10 mt-auto p-space-lg flex flex-col gap-space-md pb-[max(env(safe-area-inset-bottom),24px)]">
          {story.mediaUrl && story.text && (
            <div className="self-center max-w-full bg-inverse-surface/75 backdrop-blur-md px-4 py-2.5 rounded-xl shadow-md"><p className="text-body-md text-center whitespace-pre-wrap break-words">{story.text}</p></div>
          )}
          {own ? (
            <div className="flex items-center justify-between pt-space-xs">
              <button type="button" onClick={() => setSheet(sheet === 'viewers' ? null : 'viewers')} className="h-11 px-4 rounded-full bg-inverse-surface/75 backdrop-blur-md flex items-center gap-2 text-caption-sm-bold active:scale-95 transition-transform">
                <Icon name="visibility" className="text-[18px]" /><span>{story.viewCount ?? 0}</span>
              </button>
              <button type="button" aria-label="Delete story" onClick={() => setSheet('delete')} className="w-11 h-11 rounded-full bg-error-container/90 text-on-error-container flex items-center justify-center active:scale-95 transition-transform"><Icon name="delete" className="text-[20px]" /></button>
            </div>
          ) : (
            <form onSubmit={(e) => { e.preventDefault(); void sendReply(reply); }} className="flex items-center gap-space-sm">
              <input value={reply} onChange={(e) => setReply(e.target.value)} maxLength={1000} aria-label={`Reply to ${group.user.displayName}`} placeholder={`Reply to ${group.user.displayName}…`}
                className="flex-1 min-w-0 h-12 px-space-md rounded-xl bg-inverse-on-surface/15 text-inverse-on-surface placeholder:text-inverse-on-surface/70 focus:outline-none focus:ring-2 focus:ring-inverse-on-surface/40" />
              <button type="button" aria-label="Send a heart" onClick={() => void sendReply('❤️')} className="w-12 h-12 rounded-xl bg-inverse-on-surface/15 flex items-center justify-center active:scale-95 transition-transform"><Icon name="favorite" className="text-[22px]" /></button>
            </form>
          )}
        </div>

        {/* Phones: the seen-by list is a sheet over the story. */}
        {own && sheet === 'viewers' && <div className="md:hidden absolute z-20 inset-x-0 bottom-0"><SeenBy storyId={story.id} count={story.viewCount ?? 0} onClose={() => setSheet(null)} /></div>}
      </div>
      <button type="button" aria-label="Next story" onClick={next} className="max-md:hidden w-12 h-12 rounded-full bg-inverse-on-surface/15 text-inverse-on-surface flex items-center justify-center"><Icon name="chevron_right" className="text-[24px]" /></button>
      {/* Desktop: the seen-by card sits beside the story. */}
      {own && sheet === 'viewers' && <div className="max-md:hidden w-[360px] self-end mb-[calc((100vh-min(92vh,780px))/2)]"><SeenBy storyId={story.id} count={story.viewCount ?? 0} onClose={() => setSheet(null)} /></div>}
      {sheet === 'delete' && (
        <Confirm danger icon="delete" onClose={() => setSheet(null)} title="Delete this story?" text="It disappears for everyone right away." action="Delete"
          onConfirm={async () => { await deleteStory(story.id); setSheet(null); toast('Story deleted'); }} />
      )}
    </div>,
    host,
  );
}

/** Post a photo (with a caption) or a text story. */
export function StoryComposer({ onClose }: { onClose: () => void }) {
  const [mode, setMode] = useState<'photo' | 'text'>('photo');
  const [file, setFile] = useState<File>();
  const [caption, setCaption] = useState('');
  const [text, setText] = useState('');
  const [progress, setProgress] = useState<number>();
  const [error, setError] = useState<string>();
  const picker = useRef<HTMLInputElement>(null);
  const preview = useMemo(() => (file ? URL.createObjectURL(file) : undefined), [file]);
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);
  const busy = progress !== undefined;
  const canPost = mode === 'photo' ? !!file : text.trim().length > 0;

  const post = async () => {
    setError(undefined);
    setProgress(0);
    try {
      if (mode === 'photo' && file) await postPhotoStory(file, caption.trim(), setProgress);
      else await postTextStory(text.trim());
      toast('Story posted. It stays for 24 hours.');
      onClose();
    } catch (e) {
      setError(errorText(e));
      setProgress(undefined);
    }
  };

  return (
    <Modal title="New story" subtitle="Share a moment with your contacts for 24 hours" onClose={busy ? () => undefined : onClose}>
      <div className="flex flex-col gap-space-md pb-space-md">
        <div role="tablist" className="flex p-1 rounded-xl bg-surface-container-low">
          {([['photo', 'photo_camera', 'Photo'], ['text', 'title', 'Text']] as const).map(([m, icon, label]) => (
            <button key={m} type="button" role="tab" aria-selected={mode === m} onClick={() => setMode(m)}
              className={cx('flex-1 h-11 rounded-lg text-name-md flex items-center justify-center gap-space-sm', mode === m ? 'bg-surface-container-lowest shadow-sm text-primary' : 'text-on-surface-variant')}><Icon name={icon} className="text-[20px]" />{label}</button>
          ))}
        </div>
        {mode === 'photo' ? (
          <>
            <input ref={picker} type="file" accept="image/jpeg,image/png,image/webp,image/gif" hidden onChange={(e) => { setFile(e.target.files?.[0]); setError(undefined); }} />
            {preview ? (
              <div className="relative h-[280px] rounded-xl overflow-hidden bg-surface-container">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={preview} alt="Selected photo" className="w-full h-full object-cover" />
                <div className="absolute inset-x-0 bottom-0 p-space-sm bg-gradient-to-t from-black/60 to-transparent flex items-end justify-between gap-space-sm text-on-primary">
                  <span className="text-caption-sm-bold truncate">{file?.name}</span>
                  <button type="button" onClick={() => picker.current?.click()} className="h-9 px-space-md rounded-full bg-surface-container-lowest text-on-surface text-caption-sm-bold flex items-center gap-space-xs shrink-0"><Icon name="swap_horiz" className="text-[18px]" />Change photo</button>
                </div>
              </div>
            ) : (
              <button type="button" onClick={() => picker.current?.click()} className="h-[200px] rounded-xl bg-surface-container-low flex flex-col items-center justify-center gap-space-xs text-primary">
                <Icon name="add_photo_alternate" className="text-[40px]" /><span className="text-caption-sm-bold">Choose a photo</span>
              </button>
            )}
            <input value={caption} onChange={(e) => setCaption(e.target.value)} maxLength={280} placeholder="Add a caption…" aria-label="Caption" className="h-12 px-space-md rounded-xl bg-surface-container-low focus:outline-none focus:ring-2 focus:ring-primary-container" />
          </>
        ) : (
          <>
            <div className="relative h-[240px] rounded-xl bg-gradient-to-br from-[#4f46e5] to-[#b91c1c] p-space-lg flex flex-col text-on-primary">
              <span className="self-start px-space-sm py-1 rounded-full bg-on-primary/20 text-caption-sm">Text story</span>
              <textarea value={text} onChange={(e) => setText(e.target.value)} maxLength={280} placeholder="Share a thought with your friends…" aria-label="Story text" autoFocus
                className="flex-1 w-full bg-transparent resize-none text-center text-title-md placeholder:text-on-primary/70 focus:outline-none pt-space-md" />
              <span className="self-end px-space-sm py-0.5 rounded-full bg-black/25 text-timestamp-xs">{text.length}/280</span>
            </div>
          </>
        )}
        {busy && mode === 'photo' && file && (
          <div className="rounded-xl bg-surface-container-low px-space-md py-space-sm flex flex-col gap-space-xs">
            <div className="flex justify-between text-caption-sm"><span className="text-primary text-caption-sm-bold">Uploading {progress}%…</span><span className="text-on-surface-variant">{fileSize(Math.round(file.size * (progress / 100)))} / {fileSize(file.size)}</span></div>
            <div className="h-1 rounded-full bg-surface-container-high overflow-hidden"><div className="h-full bg-primary-container transition-all" style={{ width: `${progress}%` }} /></div>
          </div>
        )}
        {error && (
          <div role="alert" className="flex items-center gap-space-sm rounded-xl bg-error-container text-on-error-container px-space-md py-space-sm text-caption-sm">
            <Icon name="error" className="text-[18px]" /><span className="flex-1">{mode === 'photo' ? 'Upload failed.' : 'Could not post.'} {error}</span>
            <button type="button" onClick={() => void post()} className="underline text-caption-sm-bold">Retry</button>
          </div>
        )}
        <Button busy={busy} disabled={!canPost} iconAfter="send" onClick={() => void post()} className="!bg-primary-container">Post story</Button>
      </div>
    </Modal>
  );
}

'use client';

import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import { uuid } from '@/lib/uuid';
import { api, errorText, upload } from '@/lib/api';
import { editMessage, patchConversation, sendMessage } from '@/lib/chat';
import { duration, fileSize, previewText } from '@/lib/format';
import { useNameOf } from '@/lib/hooks';
import { sendTyping } from '@/lib/realtime';
import { getState, useStore } from '@/lib/store';
import type { Attachment, ChatMessage, ConversationDetail } from '@/lib/types';
import { attempt, Avatar, cx, Icon, Modal, Spinner, toast } from '../ui';
import { ScheduleDialog } from './dialogs';

export const EMOJI = '😀 😄 😁 😂 🤣 😊 🙂 😉 😍 😘 😎 🤔 😐 🙄 😏 😮 😢 😭 😡 🥳 😴 🤝 👍 👎 👏 🙌 🙏 💪 👀 🔥 ✨ 🎉 ❤️ 💙 💯 ✅ ❌ 🚀 ☕ 🌱'.split(' ');

const MAX_FILES = 10;

interface Upload {
  key: string;
  file: File;
  preview: string | null;
  percent: number;
  attachment?: Attachment;
  error?: string;
  abort: AbortController;
}

/** A still from a local video, sent as its poster. */
function poster(file: File): Promise<Blob | null> {
  return new Promise((resolve) => {
    const video = document.createElement('video');
    const url = URL.createObjectURL(file);
    const done = (blob: Blob | null) => { URL.revokeObjectURL(url); resolve(blob); };
    video.muted = true;
    video.preload = 'auto';
    video.onloadeddata = () => { video.currentTime = Math.min(1, video.duration / 2 || 0); };
    video.onseeked = () => {
      const canvas = document.createElement('canvas');
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      canvas.getContext('2d')?.drawImage(video, 0, 0);
      canvas.toBlob(done, 'image/jpeg', 0.8);
    };
    video.onerror = () => done(null);
    setTimeout(() => done(null), 8000);
    video.src = url;
  });
}

function useRecorder(onDone: (file: File) => void) {
  const recorder = useRef<MediaRecorder | null>(null);
  const keep = useRef(false);
  const [seconds, setSeconds] = useState<number | null>(null);
  useEffect(() => {
    if (seconds === null) return;
    const timer = setTimeout(() => setSeconds(seconds + 1), 1000);
    return () => clearTimeout(timer);
  }, [seconds]);
  useEffect(() => () => { keep.current = false; recorder.current?.stop(); }, []);
  const start = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const type = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'].find((t) => MediaRecorder.isTypeSupported(t));
      const media = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
      const chunks: Blob[] = [];
      media.ondataavailable = (e) => chunks.push(e.data);
      media.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        recorder.current = null;
        setSeconds(null);
        if (!keep.current || chunks.length === 0) return;
        const mime = media.mimeType.split(';')[0] || 'audio/webm';
        const extension = mime === 'audio/mp4' ? 'm4a' : mime === 'audio/ogg' ? 'ogg' : 'webm';
        onDone(new File(chunks, `voice-message.${extension}`, { type: mime }));
      };
      recorder.current = media;
      media.start();
      setSeconds(0);
    } catch {
      toast('Allow microphone access to record a voice message', 'error');
    }
  };
  const stop = (send: boolean) => { keep.current = send; recorder.current?.stop(); };
  return { seconds, start, stop };
}

export interface ComposerContext { replyTo?: ChatMessage | null; editing?: ChatMessage | null }

export function Composer({
  conversation, threadRootId, context, onClearContext, placeholder,
}: {
  conversation: ConversationDetail; threadRootId?: string; context: ComposerContext;
  onClearContext: () => void; placeholder: string;
}) {
  const id = conversation.id;
  const nameOf = useNameOf();
  const meId = useStore((s) => s.me?.id);
  const initialDraft = threadRootId ? '' : (getState().conversations[id]?.draft ?? '');
  const [text, setText] = useState(initialDraft);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [panel, setPanel] = useState<'attach' | 'emoji' | null>(null);
  const [scheduling, setScheduling] = useState(false);
  const [alsoInChannel, setAlsoInChannel] = useState(false);
  const [caret, setCaret] = useState(0);
  const area = useRef<HTMLTextAreaElement>(null);
  const media = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const files = useRef<HTMLInputElement>(null);
  const typingAt = useRef(0);
  const draftTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const savedDraft = useRef(initialDraft);
  const pendingDraft = useRef<string | null>(null);

  const saveDraft = useRef((_value: string) => undefined as void);
  saveDraft.current = (value: string) => {
    clearTimeout(draftTimer.current);
    pendingDraft.current = null;
    if (threadRootId || value === savedDraft.current) return;
    savedDraft.current = value;
    patchConversation(id, { draft: value || null });
    api(`/conversations/${id}/draft`, { method: 'PUT', body: { content: value }, keepalive: true }).catch(() => undefined);
  };
  // Save what was typed when leaving the chat.
  useEffect(() => () => {
    if (pendingDraft.current !== null) saveDraft.current(pendingDraft.current);
    if (typingAt.current) sendTyping(id, false);
  }, [id]);

  const editing = context.editing;
  useEffect(() => {
    if (editing) { setText(editing.content ?? ''); area.current?.focus(); }
    else if (context.replyTo) area.current?.focus();
  }, [editing, context.replyTo]);

  useEffect(() => {
    const element = area.current;
    if (!element) return;
    element.style.height = '0';
    element.style.height = `${Math.min(element.scrollHeight, 140)}px`;
  }, [text]);

  const change = (value: string) => {
    setText(value);
    if (editing) return;
    if (value && Date.now() - typingAt.current > 3000) { typingAt.current = Date.now(); sendTyping(id, true); }
    if (!value && typingAt.current) { typingAt.current = 0; sendTyping(id, false); }
    clearTimeout(draftTimer.current);
    pendingDraft.current = value;
    draftTimer.current = setTimeout(() => saveDraft.current(value), 1200);
  };

  const update = (key: string, patch: Partial<Upload>) =>
    setUploads((list) => list.map((u) => (u.key === key ? { ...u, ...patch } : u)));

  const uploadOne = async (item: Upload) => {
    try {
      let attachment = await upload<Attachment>(`/conversations/${id}/attachments`, item.file, item.file.name, {
        signal: item.abort.signal, onProgress: (percent) => update(item.key, { percent }),
      });
      if (attachment.kind === 'VIDEO') {
        const image = await poster(item.file);
        if (image) attachment = await upload<Attachment>(`/attachments/${attachment.id}/thumbnail`, image, 'poster.jpg', { method: 'PUT' }).catch(() => attachment);
      }
      update(item.key, { attachment, percent: 100 });
      return attachment;
    } catch (e) {
      update(item.key, { error: errorText(e) });
      return null;
    }
  };

  const addFiles = (event: ChangeEvent<HTMLInputElement>) => {
    const picked = [...(event.target.files ?? [])];
    event.target.value = '';
    setPanel(null);
    const room = MAX_FILES - uploads.length;
    if (picked.length > room) toast(`Up to ${MAX_FILES} attachments per message`, 'error');
    const items = picked.slice(0, room).map((file): Upload => ({
      key: uuid(), file, percent: 0, abort: new AbortController(),
      preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : null,
    }));
    setUploads((list) => [...list, ...items]);
    items.forEach((item) => void uploadOne(item));
  };

  const removeUpload = (item: Upload) => {
    item.abort.abort();
    if (item.preview) URL.revokeObjectURL(item.preview);
    if (item.attachment) api(`/attachments/${item.attachment.id}`, { method: 'DELETE' }).catch(() => undefined);
    setUploads((list) => list.filter((u) => u.key !== item.key));
  };

  const voice = useRecorder((file) => {
    void (async () => {
      try {
        const attachment = await upload<Attachment>(`/conversations/${id}/attachments`, file, file.name);
        await sendMessage(id, { attachmentIds: [attachment.id], threadRootId, alsoInChannel, replyTo: context.replyTo });
        onClearContext();
      } catch (e) {
        toast(errorText(e), 'error');
      }
    })();
  });

  const ready = uploads.filter((u) => u.attachment);
  const busy = uploads.some((u) => !u.attachment && !u.error);
  const canSend = editing ? !!text.trim() : (!!text.trim() || ready.length > 0) && !busy;

  const showSend = canSend || busy || !!editing;

  const submit = () => {
    if (!canSend) return;
    const content = text.trim();
    if (editing) {
      attempt(editMessage(editing, content).then(() => { onClearContext(); setText(savedDraft.current); }));
      return;
    }
    setText('');
    setPanel(null);
    clearTimeout(draftTimer.current);
    saveDraft.current('');
    if (typingAt.current) { typingAt.current = 0; sendTyping(id, false); }
    const attachmentIds = ready.map((u) => u.attachment!.id);
    ready.forEach((u) => u.preview && URL.revokeObjectURL(u.preview));
    setUploads([]);
    onClearContext();
    // A failure stays on the message itself, with Retry.
    sendMessage(id, { content: content || undefined, attachmentIds, replyTo: context.replyTo, threadRootId, alsoInChannel }).catch(() => undefined);
  };

  // @mention suggestions
  const before = text.slice(0, caret);
  const query = conversation.type === 'GROUP' ? /(?:^|\s)@([a-z0-9_]*)$/i.exec(before)?.[1]?.toLowerCase() : undefined;
  const matches = query === undefined ? [] : conversation.members
    .filter((m) => m.user.id !== meId && m.user.active && (m.user.username.startsWith(query) || m.user.displayName.toLowerCase().includes(query)))
    .slice(0, 5);
  const insert = (value: string, replace = 0) => {
    const at = area.current?.selectionStart ?? text.length;
    const next = text.slice(0, at - replace) + value + text.slice(at);
    change(next);
    const position = at - replace + value.length;
    setCaret(position);
    requestAnimationFrame(() => { area.current?.focus(); area.current?.setSelectionRange(position, position); });
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && window.matchMedia('(pointer: fine)').matches) {
      e.preventDefault();
      if (matches[0]) insert(`${matches[0].user.username} `, query!.length);
      else submit();
    }
    if (e.key === 'Escape') { setPanel(null); if (editing || context.replyTo) { onClearContext(); if (editing) setText(savedDraft.current); } }
  };

  const round = 'w-11 h-11 shrink-0 flex items-center justify-center rounded-full md:rounded-xl text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface';
  const share = [
    { icon: 'photo_library', title: 'Photos & videos', text: 'From your gallery', run: () => media.current?.click() },
    { icon: 'photo_camera', title: 'Camera', text: 'Take a photo', run: () => camera.current?.click() },
    { icon: 'folder_open', title: 'File', text: 'Documents and more', run: () => files.current?.click() },
    ...(threadRootId ? [] : [{ icon: 'schedule_send', title: 'Schedule', text: 'Pick date & time', run: () => { setPanel(null); setScheduling(true); } }]),
  ];

  return (
    <div className="shrink-0 relative bg-surface-container-lowest shadow-[0_-1px_6px_rgba(0,0,0,0.04)] px-margin pt-space-sm md:px-space-md md:pt-space-md pb-[max(env(safe-area-inset-bottom),8px)] md:pb-[max(env(safe-area-inset-bottom),16px)] z-10">
      {matches.length > 0 && (
        <div className="absolute bottom-full left-margin right-margin mb-2 bg-surface-container-lowest rounded-xl shadow-[0_4px_20px_-2px_rgba(15,23,42,0.12)] overflow-hidden z-20">
          <div className="px-space-md py-1.5 bg-surface-container text-on-surface-variant text-timestamp-xs uppercase tracking-wider flex justify-between">
            <span>Matching members</span><span className="text-primary font-semibold">{matches.length} results</span>
          </div>
          {matches.map((m) => (
            <button key={m.user.id} type="button" onClick={() => insert(`${m.user.username} `, query!.length)} className="w-full flex items-center gap-space-sm px-space-md py-space-sm hover:bg-surface-container text-left">
              <Avatar name={m.user.displayName} url={m.user.avatarUrl} size={32} />
              <span className="flex flex-col min-w-0"><span className="text-caption-sm-bold truncate">{m.user.displayName}</span><span className="text-timestamp-xs text-outline">@{m.user.username}</span></span>
            </button>
          ))}
        </div>
      )}
      {threadRootId && !editing && (
        <label className="flex items-start gap-space-sm mb-space-sm cursor-pointer select-none">
          <input type="checkbox" checked={alsoInChannel} onChange={(e) => setAlsoInChannel(e.target.checked)} className="mt-0.5 w-4 h-4 accent-[var(--color-primary-container)]" />
          <span className="flex flex-col">
            <span className="flex items-center gap-1 text-name-md text-on-surface">Also send to channel<Icon name="cell_tower" className="text-[16px] text-outline" /></span>
            <span className="text-caption-sm text-on-surface-variant">Broadcasts this reply to the main chat feed</span>
          </span>
        </label>
      )}
      {(context.replyTo || editing) && (
        <div className="flex items-center gap-space-sm mb-space-sm rounded-xl bg-surface-container-low border-l-[3px] border-primary-container px-space-md py-space-sm">
          <Icon name={editing ? 'edit' : 'reply'} className="text-[18px] text-primary" />
          <div className="flex-1 min-w-0 flex flex-col">
            <span className="text-caption-sm-bold text-primary">{editing ? 'Editing message' : `Replying to ${nameOf(context.replyTo!.senderId, 'yourself')}`}</span>
            <span className="text-caption-sm text-on-surface-variant truncate">{previewText(editing ?? context.replyTo!)}</span>
          </div>
          <button type="button" aria-label="Cancel" onClick={() => { onClearContext(); if (editing) setText(savedDraft.current); }} className="w-8 h-8 flex items-center justify-center"><Icon name="close" className="text-[18px]" /></button>
        </div>
      )}
      {uploads.length > 0 && (
        <div className="mb-space-sm">
          <div className="flex items-center gap-space-sm mb-space-xs">
            <span className="text-name-md">Attachments</span>
            <span className="text-timestamp-xs bg-surface-container text-primary px-2 py-0.5 rounded-full font-semibold">{ready.length} ready</span>
          </div>
          <ul className="flex gap-space-sm overflow-x-auto">
            {uploads.map((u) => (
              <li key={u.key} className={cx('relative w-28 h-28 shrink-0 rounded-xl overflow-hidden flex flex-col items-center justify-center gap-1 p-2 text-center', u.error ? 'bg-error-container text-on-error-container' : 'bg-surface-container')}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {u.preview && !u.error && <img src={u.preview} alt="" className="absolute inset-0 w-full h-full object-cover" />}
                {!u.preview && <Icon name={u.file.type.startsWith('video/') ? 'movie' : 'description'} className="text-[28px]" />}
                {u.error ? <span className="relative text-[11px] leading-tight line-clamp-3">{u.error}</span> : !u.attachment && (
                  <span className="relative flex flex-col items-center text-[11px] bg-inverse-surface/70 text-inverse-on-surface rounded-lg px-2 py-1"><Spinner className="w-4 h-4" />{u.percent}%</span>
                )}
                <span className="absolute bottom-1 left-1 right-1 text-[10px] bg-inverse-surface/70 text-inverse-on-surface rounded px-1 truncate">{u.file.name} · {fileSize(u.file.size)}</span>
                <button type="button" aria-label={`Remove ${u.file.name}`} onClick={() => removeUpload(u)} className="absolute top-1 right-1 w-6 h-6 rounded-full bg-inverse-surface/70 text-inverse-on-surface flex items-center justify-center"><Icon name="close" className="text-[14px]" /></button>
              </li>
            ))}
          </ul>
          <p className="text-timestamp-xs text-on-surface-variant mt-space-xs">Up to {MAX_FILES} files · photos 10 MB · videos 100 MB · other files 25 MB</p>
        </div>
      )}
      {panel === 'emoji' && (
        <div className="grid grid-cols-8 md:grid-cols-10 gap-1 mb-space-sm max-h-40 overflow-y-auto">
          {EMOJI.map((e) => <button key={e} type="button" onClick={() => insert(e)} className="h-9 rounded-lg text-xl hover:bg-surface-container">{e}</button>)}
        </div>
      )}

      {voice.seconds !== null ? (
        <div className="flex items-center gap-space-md h-12">
          <span className="w-3 h-3 rounded-full bg-error animate-pulse ring-4 ring-error-container" />
          <span className="text-name-md tabular-nums">{duration(voice.seconds * 1000)}</span>
          <span className="flex-1 flex items-center justify-center gap-[3px]" aria-hidden="true">
            {[0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => <span key={i} className="w-[3px] rounded-full bg-primary-container animate-pulse" style={{ height: 8 + ((i * 7) % 18), animationDelay: `${i * 90}ms` }} />)}
          </span>
          <button type="button" onClick={() => voice.stop(false)} className="text-caption-sm-bold text-error min-h-11 px-space-sm">Cancel</button>
          <button type="button" onClick={() => voice.stop(true)} aria-label="Send voice message" className="w-12 h-12 rounded-full bg-primary text-on-primary flex items-center justify-center ring-4 ring-primary-fixed-dim"><Icon name="send" className="text-[22px]" /></button>
        </div>
      ) : (
        <form className="flex items-end gap-space-sm" onSubmit={(e) => { e.preventDefault(); submit(); }}>
          {!editing && <button type="button" aria-label="Attach" onClick={() => setPanel('attach')} className={round}><Icon name="add" className="text-[24px] md:hidden" /><Icon name="attach_file" className="text-[22px] !hidden md:!inline-block" /></button>}
          <button type="button" aria-label="Emoji" aria-pressed={panel === 'emoji'} onClick={() => setPanel(panel === 'emoji' ? null : 'emoji')} className={cx(round, 'max-md:!hidden')}><Icon name="sentiment_satisfied" className="text-[22px]" /></button>
          <div className="flex-1 relative flex items-end">
            <textarea
              ref={area} rows={1} value={text} maxLength={4000} placeholder={placeholder} aria-label="Message"
              onChange={(e) => { change(e.target.value); setCaret(e.target.selectionStart); }}
              onSelect={(e) => setCaret(e.currentTarget.selectionStart)} onKeyDown={onKey}
              className="w-full min-h-12 md:min-h-11 py-3 md:py-2.5 pl-4 pr-11 rounded-xl bg-surface-container-low text-body-md md:text-[15px] placeholder:text-outline placeholder:whitespace-nowrap placeholder:overflow-hidden placeholder:text-ellipsis resize-none focus:outline-none focus:bg-surface-container-lowest focus:ring-2 focus:ring-primary-container"
            />
            {!editing && <button type="button" aria-label="Record voice message" onClick={() => void voice.start()} className="max-md:hidden absolute right-1 bottom-0.5 w-10 h-10 flex items-center justify-center text-on-surface-variant hover:text-primary"><Icon name="mic" className="text-[20px]" /></button>}
            <button type="button" aria-label="Emoji" onClick={() => setPanel(panel === 'emoji' ? null : 'emoji')} className="md:hidden absolute right-1 bottom-1 w-10 h-10 flex items-center justify-center text-on-surface-variant"><Icon name="sentiment_satisfied" className="text-[22px]" /></button>
          </div>
          <button type="submit" disabled={!canSend} aria-label={editing ? 'Save' : 'Send'} className={cx('w-12 h-12 md:w-11 md:h-11 shrink-0 rounded-full md:rounded-xl bg-primary-container hover:bg-primary text-on-primary flex items-center justify-center shadow-sm disabled:opacity-50', !showSend && 'max-md:hidden')}>
            <Icon name={editing ? 'check' : 'send'} className="text-[20px]" />
          </button>
          {!showSend && (
            <button type="button" onClick={() => void voice.start()} aria-label="Record voice message" className="md:hidden w-12 h-12 shrink-0 rounded-full bg-primary-container text-on-primary flex items-center justify-center shadow-sm"><Icon name="mic" className="text-[22px]" /></button>
          )}
        </form>
      )}

      <input ref={media} type="file" hidden multiple accept="image/jpeg,image/png,image/gif,image/webp,video/mp4,video/quicktime,video/webm" onChange={addFiles} />
      <input ref={camera} type="file" hidden accept="image/*" capture="environment" onChange={addFiles} />
      <input ref={files} type="file" hidden multiple onChange={addFiles} />
      {panel === 'attach' && (
        <Modal title="Share Content" subtitle="Choose files to attach to this chat" onClose={() => setPanel(null)}>
          <div className="grid grid-cols-2 gap-space-sm pb-space-md">
            {share.map((s) => (
              <button key={s.title} type="button" onClick={s.run} className="flex items-center gap-space-md rounded-xl bg-surface-container-low p-space-md text-left hover:bg-surface-container">
                <span className="w-9 h-9 rounded-lg bg-surface-container text-primary flex items-center justify-center"><Icon name={s.icon} className="text-[20px]" /></span>
                <span className="flex flex-col min-w-0"><span className="text-caption-sm-bold truncate">{s.title}</span><span className="text-timestamp-xs text-on-surface-variant truncate">{s.text}</span></span>
              </button>
            ))}
          </div>
        </Modal>
      )}
      {scheduling && (
        <ScheduleDialog conversationId={id} initial={text} replyToId={context.replyTo?.id}
          onClose={() => setScheduling(false)}
          onSaved={() => { setText(''); saveDraft.current(''); onClearContext(); }} />
      )}
    </div>
  );
}

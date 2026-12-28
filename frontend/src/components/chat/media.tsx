'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '@/lib/api';
import { assetUrl } from '@/lib/config';
import { duration, fileSize, whenLabel } from '@/lib/format';
import { useNameOf } from '@/lib/hooks';
import { patchMessage } from '@/lib/chat';
import type { Attachment, ChatMessage } from '@/lib/types';
import { Avatar, cx, Icon, Spinner, toast } from '../ui';
import { useStore } from '@/lib/store';

/** Download links are signed and expire; fetching the attachment again returns fresh ones. */
export function useRefreshLink(messageId: string, attachmentId: string) {
  const tried = useRef(false);
  return () => {
    if (tried.current) return;
    tried.current = true;
    api<Attachment>(`/attachments/${attachmentId}`).then(
      (fresh) => patchMessage(messageId, (m) => ({ ...m, attachments: m.attachments.map((a) => (a.id === fresh.id ? fresh : a)) })),
      () => undefined,
    );
  };
}

export async function download(attachment: Attachment): Promise<void> {
  try {
    const fresh = await api<Attachment>(`/attachments/${attachment.id}`);
    const response = await fetch(assetUrl(fresh.url)!);
    if (!response.ok) throw new Error();
    const href = URL.createObjectURL(await response.blob());
    const link = document.createElement('a');
    link.href = href;
    link.download = attachment.fileName;
    link.click();
    setTimeout(() => URL.revokeObjectURL(href), 10_000);
  } catch {
    toast('Could not download the file', 'error');
  }
}

/** Deterministic bar heights: the API stores no waveform. */
const bars = (seed: string) => Array.from({ length: 28 }, (_, i) => 6 + ((seed.charCodeAt(i % seed.length) * (i + 3)) % 19));

let playing: HTMLAudioElement | null = null;

export function AudioPlayer({ attachment, messageId, mine }: { attachment: Attachment; messageId: string; mine: boolean }) {
  const audio = useRef<HTMLAudioElement>(null);
  const [state, setState] = useState({ playing: false, at: 0, total: (attachment.durationMs ?? 0) / 1000 });
  const [speed, setSpeed] = useState(1);
  const refresh = useRefreshLink(messageId, attachment.id);
  const toggle = () => {
    const element = audio.current!;
    if (element.paused) {
      if (playing && playing !== element) playing.pause();
      playing = element;
      element.playbackRate = speed;
      element.play().catch(() => toast('Could not play this audio', 'error'));
    } else element.pause();
  };
  const cycle = () => {
    const next = speed === 1 ? 1.5 : speed === 1.5 ? 2 : 1;
    setSpeed(next);
    if (audio.current) audio.current.playbackRate = next;
  };
  const progress = state.total ? state.at / state.total : 0;
  return (
    <div className="flex items-center gap-space-sm min-w-60 py-1">
      <audio ref={audio} preload="none" src={assetUrl(attachment.url) ?? undefined} onError={refresh}
        onPlay={() => setState((s) => ({ ...s, playing: true }))} onPause={() => setState((s) => ({ ...s, playing: false }))}
        onTimeUpdate={(e) => { const at = e.currentTarget.currentTime; setState((s) => ({ ...s, at })); }}
        onEnded={() => setState((s) => ({ ...s, at: 0 }))} />
      <button type="button" onClick={toggle} aria-label={state.playing ? 'Pause' : 'Play'} className={cx('w-10 h-10 rounded-full flex items-center justify-center shrink-0', mine ? 'bg-on-primary text-primary' : 'bg-primary text-on-primary')}>
        <Icon name={state.playing ? 'pause' : 'play_arrow'} fill className="text-[22px]" />
      </button>
      <div className="flex-1 flex flex-col gap-1">
        <button type="button" aria-label="Seek" className="flex items-center gap-[2px] h-7" onClick={(e) => {
          const box = e.currentTarget.getBoundingClientRect();
          if (audio.current && state.total) audio.current.currentTime = ((e.clientX - box.left) / box.width) * state.total;
        }}>
          {bars(attachment.id).map((h, i) => (
            <span key={i} className={cx('w-[3px] rounded-full', mine ? 'bg-on-primary' : 'bg-primary-container', i / 28 > progress && 'opacity-35')} style={{ height: h }} />
          ))}
        </button>
        <span className={cx('text-timestamp-xs', mine ? 'text-on-primary-container' : 'text-outline')}>
          {state.at > 0 ? `${duration(state.at * 1000)} / ` : ''}{duration(state.total * 1000)}
        </span>
      </div>
      <button type="button" onClick={cycle} className={cx('px-2 py-0.5 rounded-full text-timestamp-xs font-semibold', mine ? 'bg-on-primary/20 text-on-primary' : 'bg-surface-container text-primary')}>{speed}x</button>
    </div>
  );
}

function Picture({ attachment: a, messageId, onOpen, single }: { attachment: Attachment; messageId: string; onOpen: () => void; single: boolean }) {
  const refresh = useRefreshLink(messageId, a.id);
  const src = assetUrl(a.thumbnailUrl ?? (a.kind === 'IMAGE' ? a.url : null));
  return (
    <button type="button" onClick={onOpen} aria-label={`Open ${a.fileName}`} className={cx('relative block overflow-hidden rounded-xl bg-surface-container-highest', single ? 'w-64 max-w-full h-48' : 'w-32 h-32')}>
      {src ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={src} alt={a.fileName} onError={refresh} className="w-full h-full object-cover" />
      ) : (
        <span className="w-full h-full flex items-center justify-center text-primary">
          {a.status === 'PROCESSING' ? <Spinner /> : <Icon name={a.kind === 'VIDEO' ? 'movie' : 'image'} className="text-[32px]" />}
        </span>
      )}
      {a.kind === 'VIDEO' && (
        <>
          <span className="absolute inset-0 flex items-center justify-center"><span className="w-12 h-12 rounded-full bg-inverse-surface/70 text-on-primary flex items-center justify-center"><Icon name="play_arrow" fill className="text-[28px]" /></span></span>
          <span className="absolute top-2 left-2 px-2 py-0.5 rounded-full bg-inverse-surface/75 text-inverse-on-surface text-timestamp-xs">{duration(a.durationMs)}</span>
        </>
      )}
    </button>
  );
}

export function Attachments({ message, mine, onOpen }: { message: ChatMessage; mine: boolean; onOpen: (attachmentId: string) => void }) {
  const visual = message.attachments.filter((a) => a.kind === 'IMAGE' || a.kind === 'VIDEO');
  const rest = message.attachments.filter((a) => a.kind === 'AUDIO' || a.kind === 'FILE');
  if (message.attachments.length === 0) return null;
  return (
    <div className="flex flex-col gap-space-xs">
      {visual.length > 0 && (
        <div className={cx('grid gap-1', visual.length > 1 && 'grid-cols-2')}>
          {visual.map((a) => <Picture key={a.id} attachment={a} messageId={message.id} single={visual.length === 1} onOpen={() => onOpen(a.id)} />)}
        </div>
      )}
      {rest.map((a) =>
        a.kind === 'AUDIO' ? <AudioPlayer key={a.id} attachment={a} messageId={message.id} mine={mine} /> : (
          <button key={a.id} type="button" onClick={() => void download(a)} className={cx('flex items-center gap-space-md rounded-xl p-space-sm text-left min-w-56', mine ? 'bg-on-primary/15' : 'bg-surface-container')}>
            <span className={cx('w-10 h-10 rounded-lg flex items-center justify-center', mine ? 'bg-on-primary/20' : 'bg-error-container text-error')}>
              <Icon name={a.mimeType === 'application/pdf' ? 'picture_as_pdf' : 'description'} className="text-[22px]" />
            </span>
            <span className="flex-1 min-w-0 flex flex-col">
              <span className="text-caption-sm-bold truncate">{a.fileName}</span>
              <span className={cx('text-timestamp-xs', mine ? 'text-on-primary-container' : 'text-outline')}>{fileSize(a.sizeBytes)}</span>
            </span>
            <Icon name="download" className="text-[20px]" />
          </button>
        ),
      )}
    </div>
  );
}

/** Full-screen photo and video viewer. */
export function MediaViewer({
  messages, start, onClose, onReply, onForward,
}: {
  messages: ChatMessage[]; start: string; onClose: () => void;
  onReply?: (m: ChatMessage) => void; onForward: (m: ChatMessage) => void;
}) {
  const items = messages.flatMap((message) =>
    message.attachments.filter((a) => a.kind === 'IMAGE' || a.kind === 'VIDEO').map((attachment) => ({ message, attachment })),
  );
  const [id, setId] = useState(start);
  const index = items.findIndex((i) => i.attachment.id === id);
  const item = items[index];
  const nameOf = useNameOf();
  const users = useStore((s) => s.users);
  const [host, setHost] = useState<HTMLElement | null>(null);
  useEffect(() => setHost(document.body), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      const next = items[index + step];
      if (step && next) setId(next.attachment.id);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  useEffect(() => {
    if (!item) onClose();
  }, [item, onClose]);
  if (!host || !item) return null;
  const { message, attachment } = item;
  const src = assetUrl(attachment.url)!;
  const action = 'w-11 h-11 rounded-xl flex items-center justify-center hover:bg-on-primary/10';
  return createPortal(
    <div role="dialog" aria-modal="true" aria-label="Media viewer" className="fixed inset-0 z-[90] bg-[#0b0f1c]/95 text-on-primary flex flex-col">
      <header className="flex items-center gap-space-md px-margin h-16 shrink-0">
        <button type="button" onClick={onClose} aria-label="Close" className={action}><Icon name="arrow_back" className="text-[24px]" /></button>
        <Avatar name={nameOf(message.senderId)} url={users[message.senderId]?.avatarUrl} size={36} ring="ring-[#0b0f1c]" />
        <div className="flex-1 min-w-0 flex flex-col">
          <span className="text-name-md truncate">{nameOf(message.senderId)}</span>
          <span className="text-timestamp-xs text-on-primary/70 truncate">{whenLabel(message.createdAt)} · {attachment.fileName}</span>
        </div>
        {onReply && <button type="button" aria-label="Reply" onClick={() => { onReply(message); onClose(); }} className={action}><Icon name="reply" className="text-[22px]" /></button>}
        <button type="button" aria-label="Forward" onClick={() => { onForward(message); onClose(); }} className={action}><Icon name="forward" className="text-[22px]" /></button>
        <button type="button" aria-label="Download" onClick={() => void download(attachment)} className={action}><Icon name="download" className="text-[22px]" /></button>
      </header>
      <div className="flex-1 min-h-0 flex items-center justify-center gap-space-sm px-space-sm">
        <button type="button" aria-label="Previous" disabled={index === 0} onClick={() => setId(items[index - 1]!.attachment.id)} className={cx(action, 'disabled:opacity-0')}><Icon name="chevron_left" className="text-[28px]" /></button>
        <div className="flex-1 h-full flex items-center justify-center min-w-0">
          {attachment.kind === 'VIDEO' ? (
            <video key={attachment.id} src={src} poster={assetUrl(attachment.thumbnailUrl) ?? undefined} controls autoPlay playsInline className="max-w-full max-h-full rounded-xl" />
          ) : (
            // eslint-disable-next-line @next/next/no-img-element
            <img key={attachment.id} src={src} alt={attachment.fileName} className="max-w-full max-h-full object-contain rounded-xl" />
          )}
        </div>
        <button type="button" aria-label="Next" disabled={index === items.length - 1} onClick={() => setId(items[index + 1]!.attachment.id)} className={cx(action, 'disabled:opacity-0')}><Icon name="chevron_right" className="text-[28px]" /></button>
      </div>
      <footer className="shrink-0 flex flex-col items-center gap-space-sm p-margin">
        {message.content && <p className="text-body-md text-center max-w-2xl rounded-full bg-on-primary/10 px-space-lg py-space-sm">{message.content}</p>}
        <span className="text-timestamp-xs text-on-primary/60">{index + 1} / {items.length}</span>
      </footer>
    </div>,
    host,
  );
}

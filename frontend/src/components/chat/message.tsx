'use client';

import { useRef, type ReactNode, type PointerEvent } from 'react';
import { discardMessage, retryMessage, toggleReaction } from '@/lib/chat';
import { clock, previewText } from '@/lib/format';
import { useNameOf } from '@/lib/hooks';
import { useStore } from '@/lib/store';
import type { ChatMessage } from '@/lib/types';
import { attempt, Avatar, cx, Icon } from '../ui';
import { Attachments } from './media';

/** Text with @mentions highlighted, links made clickable and an optional search term marked. */
export function RichText({ text, mine, highlight }: { text: string; mine?: boolean; highlight?: string }) {
  const parts = text.split(/(https?:\/\/[^\s<]+|(?<![\w@])@[a-z0-9_]{3,30})/gi);
  const mark = (part: string): ReactNode => {
    if (!highlight) return part;
    const index = part.toLowerCase().indexOf(highlight.toLowerCase());
    if (index === -1) return part;
    return <>{part.slice(0, index)}<mark className="bg-mention text-on-mention rounded px-0.5">{part.slice(index, index + highlight.length)}</mark>{mark(part.slice(index + highlight.length))}</>;
  };
  return (
    <>
      {parts.map((part, i) => {
        if (i % 2 === 0) return <span key={i}>{mark(part)}</span>;
        if (part.startsWith('@')) return <span key={i} className="inline-block px-1 rounded bg-mention text-on-mention font-semibold">{part}</span>;
        return <a key={i} href={part} target="_blank" rel="noopener noreferrer nofollow" className={cx('underline break-all', mine ? 'text-on-primary' : 'text-primary')}>{part}</a>;
      })}
    </>
  );
}

export type Tick = 'sent' | 'delivered' | 'read';

export interface BubbleActions {
  onMenu: (message: ChatMessage) => void;
  onReply?: (message: ChatMessage) => void;
  onThread?: (message: ChatMessage) => void;
  onOpenMedia: (message: ChatMessage, attachmentId: string) => void;
  onJump?: (messageId: string) => void;
}

export function Bubble({
  message: m, group, tick, grouped, actions, highlighted,
}: {
  message: ChatMessage; group: boolean; tick?: Tick; grouped?: boolean; actions: BubbleActions; highlighted?: boolean;
}) {
  const meId = useStore((s) => s.me?.id);
  const starred = useStore((s) => !!s.starred[m.id]);
  const sender = useStore((s) => s.users[m.senderId]);
  const nameOf = useNameOf();
  const mine = m.senderId === meId;
  const press = useRef<ReturnType<typeof setTimeout>>(undefined);
  const cancel = () => clearTimeout(press.current);
  const hold = (e: PointerEvent) => {
    if (e.pointerType === 'mouse' || m.pending) return;
    press.current = setTimeout(() => actions.onMenu(m), 450);
  };
  const local = m.pending || !!m.failed;

  if (m.deleted) {
    return (
      <div id={`message-${m.id}`} className={cx('flex', mine ? 'justify-end' : 'justify-start', group && !mine && 'pl-10')}>
        <div className="rounded-[18px] px-3.5 py-2 bg-surface-container text-outline italic flex items-center gap-2 shadow-sm">
          <Icon name="block" className="text-[16px]" /><span className="text-body-md">This message was deleted</span>
        </div>
      </div>
    );
  }

  const hover = 'w-8 h-8 rounded-lg flex items-center justify-center text-on-surface-variant hover:bg-surface-container';
  return (
    <div id={`message-${m.id}`} className={cx('group flex gap-space-sm w-full scroll-mt-24', mine ? 'justify-end' : 'justify-start', grouped && '-mt-2')}>
      {group && !mine && (grouped ? <span className="w-8 shrink-0" /> : <Avatar name={nameOf(m.senderId)} url={sender?.avatarUrl} size={32} className="mt-1" />)}
      <div className={cx('flex flex-col min-w-0 max-w-[85%] md:max-w-[70%]', mine ? 'items-end' : 'items-start')}>
        {group && !mine && !grouped && <span className="text-caption-sm-bold text-primary pl-1 mb-1">{nameOf(m.senderId)}</span>}
        <div className="relative max-w-full">
          <div
            onPointerDown={hold} onPointerUp={cancel} onPointerLeave={cancel} onPointerCancel={cancel}
            onContextMenu={(e) => { if (!local) { e.preventDefault(); cancel(); actions.onMenu(m); } }}
            className={cx(
              'shadow-sm rounded-[18px] flex flex-col gap-1.5 break-words min-w-0',
              mine ? 'bg-primary-container text-on-primary rounded-br-[4px]' : 'bg-surface-container-lowest md:bg-surface-container-high text-on-surface rounded-bl-[4px]',
              m.attachments.length ? 'p-2' : 'px-3.5 py-2.5',
              m.failed && 'opacity-70', highlighted && 'ring-4 ring-mention',
            )}
          >
            {m.alsoInChannel && m.threadRootId && actions.onThread && (
              <span className={cx('flex items-center gap-1 text-caption-sm-bold', mine ? 'text-on-primary-container' : 'text-primary-container')}><Icon name="reply" className="text-[16px] not-italic" />Replied in a thread<span className="text-outline">• Broadcast to channel</span></span>
            )}
            {m.forwarded && (
              <span className={cx('flex items-center gap-1 text-timestamp-xs italic', mine ? 'text-on-primary-container' : 'text-outline')}><Icon name="forward" className="text-[14px]" />Forwarded</span>
            )}
            {m.replyTo && (
              <button type="button" onClick={() => actions.onJump?.(m.replyTo!.id)} className={cx('rounded-lg p-2 flex flex-col text-left border-l-[3px] min-w-0', mine ? 'bg-black/15 border-on-primary/70' : 'bg-surface-container-low border-primary-container')}>
                <span className={cx('text-caption-sm-bold', mine ? 'text-on-primary' : 'text-primary')}>{nameOf(m.replyTo.senderId)}</span>
                <span className="text-caption-sm opacity-90 line-clamp-2">{m.replyTo.unavailable ? 'Original message is unavailable' : previewText(m.replyTo)}</span>
              </button>
            )}
            <Attachments message={m} mine={mine} onOpen={(id) => actions.onOpenMedia(m, id)} />
            {m.content && <p className={cx('text-body-md md:text-[15px] md:leading-relaxed whitespace-pre-wrap', m.attachments.length > 0 && 'px-1.5')}><RichText text={m.content} mine={mine} /></p>}
            <div className={cx('flex justify-end items-center gap-1', m.attachments.length > 0 && 'px-1.5', mine ? 'text-on-primary-container' : 'text-outline')}>
              {m.pinned && <Icon name="push_pin" className="text-[13px]" />}
              {m.expiresAt && <Icon name="timer" className="text-[13px]" />}
              <time dateTime={m.createdAt} className="text-timestamp-xs">{m.editedAt && 'edited '}{clock(m.createdAt)}</time>
              {starred && <Icon name="star" fill className="text-[13px] text-[#f59e0b]" />}
              {mine && (m.pending ? <Icon name="schedule" className="text-[14px]" /> : !m.failed && tick && (
                <span aria-label={tick} className="flex"><Icon name={tick === 'sent' ? 'done' : 'done_all'} className={cx('text-[15px]', tick === 'read' ? 'text-[#7dd3fc]' : 'opacity-80')} /></span>
              ))}
            </div>
          </div>
          {!local && (
            <div className={cx('hidden md:group-hover:flex md:group-focus-within:flex absolute top-0 -translate-y-1/2 z-10 items-center gap-0.5 p-0.5 rounded-xl bg-surface-container-lowest shadow-[0_4px_20px_-2px_rgba(15,23,42,0.18)]', mine ? 'right-2' : 'left-2')}>
              {['👍', '❤️', '😂'].map((emoji) => <button key={emoji} type="button" aria-label={`React ${emoji}`} onClick={() => attempt(toggleReaction(m, emoji))} className={hover}>{emoji}</button>)}
              {actions.onReply && <button type="button" aria-label="Reply" title="Reply" onClick={() => actions.onReply!(m)} className={hover}><Icon name="reply" className="text-[18px]" /></button>}
              {actions.onThread && <button type="button" aria-label="Reply in thread" title="Reply in thread" onClick={() => actions.onThread!(m)} className={hover}><Icon name="forum" className="text-[18px]" /></button>}
              <button type="button" aria-label="More actions" title="More" onClick={() => actions.onMenu(m)} className={hover}><Icon name="more_horiz" className="text-[18px]" /></button>
            </div>
          )}
        </div>
        {m.reactions.length > 0 && (
          <div className="flex flex-wrap gap-1 -mt-1.5 px-2 z-[1]">
            {m.reactions.map((r) => {
              const reacted = !!meId && r.userIds.includes(meId);
              return (
                <button key={r.emoji} type="button" title={r.userIds.map((id) => nameOf(id)).join(', ')} aria-pressed={reacted} onClick={() => attempt(toggleReaction(m, r.emoji))}
                  className={cx('px-2 py-0.5 rounded-full shadow-md flex items-center gap-1 text-xs', reacted ? 'bg-primary-fixed ring-1 ring-primary-container' : 'bg-surface-container-lowest')}>
                  <span>{r.emoji}</span><span className="text-caption-sm-bold text-on-surface">{r.count}</span>
                </button>
              );
            })}
          </div>
        )}
        {actions.onThread && m.threadReplyCount > 0 && (
          <button type="button" onClick={() => actions.onThread!(m)} className="w-full mt-1 flex items-center justify-between gap-space-md px-3 py-2 rounded-xl bg-surface-container-lowest hover:bg-surface-container-high transition-colors text-primary-container">
            <span className="flex items-center gap-2"><Icon name="forum" className="text-[18px]" /><span className="text-caption-sm-bold">View full thread ({m.threadReplyCount} {m.threadReplyCount === 1 ? 'reply' : 'replies'})</span></span>
            <span className="flex items-center gap-1 text-outline">{m.lastThreadReplyAt && <span className="text-timestamp-xs">{clock(m.lastThreadReplyAt)}</span>}<Icon name="chevron_right" className="text-[16px]" /></span>
          </button>
        )}
        {m.pending && !m.failed && mine && (
          <span className="flex items-center gap-1 mt-1 text-timestamp-xs text-primary"><Icon name="progress_activity" className="text-[14px] animate-spin" />Sending…</span>
        )}
        {m.failed && (
          <span className="flex items-center gap-space-sm mt-1 text-timestamp-xs text-error">
            <Icon name="error" className="text-[14px]" />Failed to deliver.
            <button type="button" className="font-semibold underline" onClick={() => attempt(retryMessage(m.clientMessageId!))}>Tap to retry</button>
            <button type="button" className="font-semibold underline" onClick={() => discardMessage(m.clientMessageId!)}>Delete</button>
          </span>
        )}
      </div>
    </div>
  );
}

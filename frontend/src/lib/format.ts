import type { Attachment, MessagePreview, MessageType, ReportCategory, SystemEvent } from './types';

const time = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' });
const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'long' });
const monthDay = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });
const longDay = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
const full = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });

export const clock = (iso: string | Date): string => time.format(new Date(iso));
export const dateTime = (iso: string): string => full.format(new Date(iso));
export const shortDate = (iso: string): string => monthDay.format(new Date(iso));

function daysAgo(date: Date): number {
  const start = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  return Math.round((start(new Date()) - start(date)) / 86_400_000);
}

export function listTime(iso: string): string {
  const date = new Date(iso);
  const days = daysAgo(date);
  if (days <= 0) return time.format(date);
  if (days === 1) return 'Yesterday';
  if (days < 7) return weekday.format(date);
  return monthDay.format(date);
}

export function dayLabel(iso: string): string {
  const date = new Date(iso);
  const days = daysAgo(date);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days === -1) return 'Tomorrow';
  return longDay.format(date);
}

export const whenLabel = (iso: string): string => `${dayLabel(iso)}, ${clock(iso)}`;

export function ago(iso: string): string {
  const minutes = Math.floor((Date.now() - Date.parse(iso)) / 60_000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h ago`;
  const days = Math.floor(minutes / 1440);
  return days < 7 ? `${days}d ago` : shortDate(iso);
}

export function lastSeen(online: boolean | undefined, iso: string | null | undefined): string {
  if (online) return 'online';
  if (!iso) return 'offline';
  const days = daysAgo(new Date(iso));
  if (days <= 0) return `last seen today at ${clock(iso)}`;
  if (days === 1) return `last seen yesterday at ${clock(iso)}`;
  return `last seen ${shortDate(iso)}`;
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/);
  const first = [...(parts[0] ?? '')][0] ?? '?';
  const second = parts.length > 1 ? ([...(parts[parts.length - 1] ?? '')][0] ?? '') : ([...(parts[0] ?? '')][1] ?? '');
  return (first + second).toUpperCase();
}

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

export function duration(ms: number | null): string {
  const total = Math.max(0, Math.round((ms ?? 0) / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

export function ttlLabel(seconds: number | null): string {
  if (!seconds) return 'Off';
  const units: [number, string][] = [[86_400, 'day'], [3600, 'hour'], [60, 'minute'], [1, 'second']];
  const [size, name] = units.find(([size]) => seconds % size === 0) ?? [1, 'second'];
  const count = seconds / size;
  return `${count} ${name}${count === 1 ? '' : 's'}`;
}

export const isMuted = (until: string | null): boolean => !!until && Date.parse(until) > Date.now();

export function systemText(
  event: SystemEvent | null,
  actorId: string,
  nameOf: (id: string) => string,
): string {
  if (!event) return 'Conversation updated';
  const actor = nameOf(actorId);
  const list = (ids: string[] = []) => ids.map(nameOf).join(', ');
  switch (event.event) {
    case 'group_created': return `${actor} created “${event.title ?? 'the group'}”`;
    case 'members_added': return `${actor} added ${list(event.userIds)}`;
    case 'member_removed': return `${actor} removed ${nameOf(event.userId ?? '')}`;
    case 'member_left': return `${nameOf(event.userId ?? actorId)} left`;
    case 'role_changed':
      return event.role === 'ADMIN'
        ? `${actor} made ${nameOf(event.userId ?? '')} an admin`
        : `${actor} removed ${nameOf(event.userId ?? '')} as admin`;
    case 'ownership_transferred': return `${nameOf(event.userId ?? '')} is now the group owner`;
    case 'title_changed': return `${actor} renamed the group to “${event.title ?? ''}”`;
    case 'description_changed': return `${actor} changed the group description`;
    case 'avatar_changed': return `${actor} changed the group photo`;
    case 'disappearing_messages_changed':
      return event.ttlSeconds
        ? `Messages now disappear after ${ttlLabel(event.ttlSeconds)}`
        : 'Disappearing messages were turned off';
    default: return 'Conversation updated';
  }
}

export const KIND_META: Record<Exclude<MessageType, 'TEXT' | 'SYSTEM'>, { icon: string; label: string }> = {
  IMAGE: { icon: 'photo_camera', label: 'Photo' },
  VIDEO: { icon: 'videocam', label: 'Video' },
  AUDIO: { icon: 'mic', label: 'Voice message' },
  FILE: { icon: 'description', label: 'File' },
};

export function previewText(message: Pick<MessagePreview, 'type' | 'content'> & { attachments?: Attachment[] }): string {
  if (message.content) return message.content;
  if (message.type === 'TEXT' || message.type === 'SYSTEM') return 'Message';
  return message.attachments?.[0]?.kind === 'FILE' ? message.attachments[0].fileName : KIND_META[message.type].label;
}

export const REPORT_CATEGORIES: { value: ReportCategory; label: string; icon: string }[] = [
  { value: 'SPAM', label: 'Spam', icon: 'block' },
  { value: 'HARASSMENT', label: 'Harassment or bullying', icon: 'sentiment_very_dissatisfied' },
  { value: 'HATE', label: 'Hate speech', icon: 'speaker_notes_off' },
  { value: 'SEXUAL', label: 'Sexual content', icon: 'no_adult_content' },
  { value: 'VIOLENCE', label: 'Violence', icon: 'warning' },
  { value: 'SCAM', label: 'Scam or fraud', icon: 'gpp_bad' },
  { value: 'IMPERSONATION', label: 'Impersonation', icon: 'person_off' },
  { value: 'OTHER', label: 'Something else', icon: 'more_horiz' },
];

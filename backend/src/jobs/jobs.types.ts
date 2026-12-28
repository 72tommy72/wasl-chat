import type { DefaultJobOptions } from 'bullmq';

import type { NotificationType } from '../generated/prisma/client';
import type { OutgoingMail } from '../mail/mail.types';

/**
 * Every queue, job and payload. Payloads carry ids, not snapshots: a job loads current state
 * when it runs, so a retry an hour later acts on fresh data.
 */
export interface JobMap {
  email: { send: OutgoingMail };
  media: { thumbnail: { attachmentId: string } };
  notifications: {
    message: { messageId: string; mentionedUserIds: string[] };
    /** `eventId` makes the notifications of one addition idempotent across retries. */
    'members-added': {
      eventId: string;
      conversationId: string;
      actorId: string;
      userIds: string[];
    };
    reaction: { messageId: string; userId: string; emoji: string };
  };
  /** `deviceIds`: only these devices (the ones whose last attempt must be retried). */
  push: {
    deliver: {
      userId: string;
      type: NotificationType;
      conversationId: string | null;
      messageId: string | null;
      deviceIds?: string[];
    };
  };
  scheduled: { send: { scheduledMessageId: string } };
  maintenance: {
    'dispatch-due-scheduled': Record<string, never>;
    'leave-groups': { userId: string };
    'delete-files': { keys: string[] };
    'purge-unattached': Record<string, never>;
    'purge-expired-messages': Record<string, never>;
    'purge-expired-auth': Record<string, never>;
    'purge-expired-stories': Record<string, never>;
  };
}

export type QueueName = keyof JobMap;
export type JobName<Q extends QueueName> = keyof JobMap[Q] & string;
export type JobData<Q extends QueueName, N extends JobName<Q>> = JobMap[Q][N];

export const QUEUE_NAMES = [
  'email',
  'media',
  'notifications',
  'push',
  'scheduled',
  'maintenance',
] as const satisfies readonly QueueName[];

/** Where jobs end up after their last failed attempt, for inspection and manual replay. */
export const DEAD_LETTER_QUEUE = 'dead-letter';

const DAY_SECONDS = 24 * 60 * 60;

export interface QueuePolicy {
  defaults: DefaultJobOptions;
  concurrency: number;
  /**
   * Payload contains secrets (email bodies hold one-time links): never copied to the dead-letter
   * queue, and failed jobs are kept only briefly.
   */
  sensitive: boolean;
}

/** Retries with exponential backoff; finished jobs are not kept forever. */
export const QUEUE_POLICIES: Record<QueueName, QueuePolicy> = {
  email: {
    // 10 s, 20 s, 40 s, 80 s, 160 s: rides out a short SMTP outage.
    defaults: {
      attempts: 5,
      backoff: { type: 'exponential', delay: 10_000 },
      removeOnComplete: true,
      removeOnFail: { age: DAY_SECONDS },
    },
    concurrency: 5,
    sensitive: true,
  },
  media: {
    defaults: {
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 },
      removeOnComplete: { count: 1_000 },
      removeOnFail: { age: 7 * DAY_SECONDS },
    },
    concurrency: 2,
    sensitive: false,
  },
  notifications: {
    defaults: {
      attempts: 5,
      backoff: { type: 'exponential', delay: 5_000 },
      removeOnComplete: { count: 1_000 },
      removeOnFail: { age: 7 * DAY_SECONDS },
    },
    concurrency: 10,
    sensitive: false,
  },
  push: {
    // 5 s … 80 s: rides out provider throttling; a push older than that is still useful.
    defaults: {
      attempts: 5,
      backoff: { type: 'exponential', delay: 5_000 },
      removeOnComplete: { count: 1_000 },
      removeOnFail: { age: DAY_SECONDS },
    },
    concurrency: 20,
    sensitive: false,
  },
  scheduled: {
    defaults: {
      attempts: 5,
      backoff: { type: 'exponential', delay: 5_000 },
      removeOnComplete: { count: 1_000 },
      removeOnFail: { age: 7 * DAY_SECONDS },
    },
    concurrency: 5,
    sensitive: false,
  },
  maintenance: {
    defaults: {
      attempts: 5,
      backoff: { type: 'exponential', delay: 30_000 },
      removeOnComplete: { count: 200 },
      removeOnFail: { age: 7 * DAY_SECONDS },
    },
    concurrency: 1,
    sensitive: false,
  },
};

/** Recurring maintenance, registered idempotently by every worker process. */
export const SCHEDULES: { name: JobName<'maintenance'>; everyMs: number }[] = [
  { name: 'purge-expired-messages', everyMs: 60_000 },
  // Safety net for scheduled messages whose delayed job was lost (e.g. Redis data loss).
  { name: 'dispatch-due-scheduled', everyMs: 60_000 },
  { name: 'purge-unattached', everyMs: 60 * 60_000 },
  { name: 'purge-expired-auth', everyMs: 6 * 60 * 60_000 },
  { name: 'purge-expired-stories', everyMs: 60 * 60_000 },
];

import { randomUUID } from 'node:crypto';

import type { PrismaClient } from '../../src/generated/prisma/client';

let counter = 0;
const next = (): string => `${Date.now().toString(36)}${(counter++).toString(36)}`;

export interface UserOverrides {
  email?: string;
  username?: string;
  displayName?: string;
  passwordHash?: string;
}

/** Inserts a user directly (bypassing the API). The password hash is a placeholder. */
export async function insertUser(prisma: PrismaClient, overrides: UserOverrides = {}) {
  const suffix = next();
  return prisma.user.create({
    data: {
      email: overrides.email ?? `user_${suffix}@example.com`,
      username: overrides.username ?? `user_${suffix}`,
      displayName: overrides.displayName ?? `User ${suffix}`,
      passwordHash: overrides.passwordHash ?? 'not-a-real-hash',
    },
  });
}

export function directKeyOf(a: string, b: string): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

export async function insertDirectConversation(prisma: PrismaClient, a: string, b: string) {
  return prisma.conversation.create({
    data: {
      type: 'DIRECT',
      directKey: directKeyOf(a, b),
      createdById: a,
      members: { create: [{ userId: a }, { userId: b }] },
    },
  });
}

export async function insertMessage(
  prisma: PrismaClient,
  conversationId: string,
  senderId: string,
  content = 'hello',
) {
  return prisma.$transaction(async (tx) => {
    const { lastSeq } = await tx.conversation.update({
      where: { id: conversationId },
      data: { lastSeq: { increment: 1 }, lastActivityAt: new Date() },
      select: { lastSeq: true },
    });
    return tx.message.create({
      data: { conversationId, senderId, seq: lastSeq, content, clientMessageId: randomUUID() },
    });
  });
}

import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

import { UserRole, type User } from '../../generated/prisma/client';

/** The authenticated user's own profile (includes private fields). */
export class MeDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'mohamed@example.com' })
  email!: string;

  @ApiProperty({ example: 'mohamed' })
  username!: string;

  @ApiProperty({ example: 'Mohamed Hatem' })
  displayName!: string;

  @ApiProperty({ type: String, nullable: true })
  bio!: string | null;

  @ApiProperty({ type: String, nullable: true, example: '/api/v1/avatars/5b0f…e1.webp' })
  avatarUrl!: string | null;

  @ApiProperty()
  emailVerified!: boolean;

  @ApiProperty({ enum: UserRole })
  role!: UserRole;

  @ApiProperty({ description: 'Read receipts in direct conversations (privacy setting)' })
  readReceipts!: boolean;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;
}

/** What other users can see. */
export class PublicUserDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'mohamed' })
  username!: string;

  @ApiProperty({ example: 'Mohamed Hatem' })
  displayName!: string;

  @ApiProperty({ type: String, nullable: true })
  bio!: string | null;

  @ApiProperty({ type: String, nullable: true })
  avatarUrl!: string | null;

  @ApiPropertyOptional({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'Hidden (null) when either user has blocked the other.',
  })
  lastSeenAt!: Date | null;

  @ApiProperty({ description: 'False for deactivated accounts (shown as "Deleted account").' })
  active!: boolean;
}

/** An account as moderators see it. */
export class AdminUserDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  email!: string;

  @ApiProperty()
  username!: string;

  @ApiProperty()
  displayName!: string;

  @ApiProperty({ type: String, nullable: true })
  avatarUrl!: string | null;

  @ApiProperty({ enum: UserRole })
  role!: UserRole;

  @ApiProperty({ enum: ['ACTIVE', 'SUSPENDED', 'DEACTIVATED'] })
  status!: 'ACTIVE' | 'SUSPENDED' | 'DEACTIVATED';

  @ApiProperty()
  emailVerified!: boolean;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  lastSeenAt!: Date | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;
}

export const ADMIN_USER_SELECT = {
  id: true,
  email: true,
  username: true,
  displayName: true,
  avatarKey: true,
  role: true,
  status: true,
  emailVerifiedAt: true,
  lastSeenAt: true,
  createdAt: true,
} as const;

export function toAdminUserDto(
  user: Pick<
    User,
    | 'id'
    | 'email'
    | 'username'
    | 'displayName'
    | 'avatarKey'
    | 'role'
    | 'status'
    | 'emailVerifiedAt'
    | 'lastSeenAt'
    | 'createdAt'
  >,
): AdminUserDto {
  return {
    id: user.id,
    email: user.email,
    username: user.username,
    displayName: user.displayName,
    avatarUrl: avatarUrlOf(user.avatarKey),
    role: user.role,
    status: user.status,
    emailVerified: user.emailVerifiedAt !== null,
    lastSeenAt: user.lastSeenAt,
    createdAt: user.createdAt,
  };
}

type UserRow = Pick<
  User,
  | 'id'
  | 'email'
  | 'username'
  | 'displayName'
  | 'bio'
  | 'avatarKey'
  | 'emailVerifiedAt'
  | 'role'
  | 'readReceipts'
  | 'createdAt'
>;

/**
 * Avatars are served by key (`avatars/<random uuid>.webp`): every upload gets a new, unguessable
 * URL that can be cached forever, and replacing or deleting the avatar deletes the old file.
 */
export function avatarUrlOf(avatarKey: string | null): string | null {
  return avatarKey === null ? null : `/api/v1/${avatarKey}`;
}

export function toMeDto(user: UserRow): MeDto {
  return {
    id: user.id,
    email: user.email,
    username: user.username,
    displayName: user.displayName,
    bio: user.bio,
    avatarUrl: avatarUrlOf(user.avatarKey),
    emailVerified: user.emailVerifiedAt !== null,
    role: user.role,
    readReceipts: user.readReceipts,
    createdAt: user.createdAt,
  };
}

export type PublicUserRow = Pick<
  User,
  'id' | 'username' | 'displayName' | 'bio' | 'avatarKey' | 'lastSeenAt' | 'status'
>;

export const PUBLIC_USER_SELECT = {
  id: true,
  username: true,
  displayName: true,
  bio: true,
  avatarKey: true,
  lastSeenAt: true,
  status: true,
} as const;

export function toPublicUserDto(
  user: PublicUserRow,
  options: { hideLastSeen?: boolean } = {},
): PublicUserDto {
  const active = user.status !== 'DEACTIVATED';
  return {
    id: user.id,
    username: user.username,
    displayName: active ? user.displayName : 'Deleted account',
    bio: active ? user.bio : null,
    avatarUrl: active ? avatarUrlOf(user.avatarKey) : null,
    lastSeenAt: options.hideLastSeen === true || !active ? null : user.lastSeenAt,
    active,
  };
}

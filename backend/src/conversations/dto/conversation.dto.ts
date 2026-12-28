import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsInt,
  IsISO8601,
  IsString,
  IsUUID,
  Length,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';

import { ConversationType, MemberRole, MessageType } from '../../generated/prisma/client';
import { PageInfoDto } from '../../common/pagination/cursor';
import { SafeText } from '../../common/validation/safe-text';
import { PublicUserDto } from '../../users/dto/user.dto';

export const MAX_GROUP_MEMBERS = 256;
export const MIN_MESSAGE_TTL_SECONDS = 5;
export const MAX_MESSAGE_TTL_SECONDS = 365 * 24 * 60 * 60;

export const MESSAGE_PREVIEW_LENGTH = 200;

export { avatarUrlOf as conversationAvatarUrl } from '../../users/dto/user.dto';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

// ─── Requests ────────────────────────────────────────────────────────────────────────────

export class CreateConversationDto {
  @ApiProperty({ enum: ConversationType })
  @IsIn([ConversationType.DIRECT, ConversationType.GROUP])
  type!: ConversationType;

  @ApiPropertyOptional({ format: 'uuid', description: 'DIRECT: the other participant' })
  @ValidateIf((dto: CreateConversationDto) => dto.type === 'DIRECT')
  @IsUUID('all')
  userId?: string;

  @ApiPropertyOptional({ example: 'Backend team', description: 'GROUP: required' })
  @ValidateIf((dto: CreateConversationDto) => dto.type === 'GROUP')
  @Transform(trim)
  @IsString()
  @Length(1, 100)
  @SafeText()
  title?: string;

  @ApiPropertyOptional({ description: 'GROUP only' })
  @ValidateIf((dto: CreateConversationDto) => dto.type === 'GROUP' && dto.description !== undefined)
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  @SafeText({ multiline: true })
  description?: string;

  @ApiPropertyOptional({
    type: [String],
    format: 'uuid',
    description: `GROUP: initial members besides you (up to ${String(MAX_GROUP_MEMBERS - 1)})`,
  })
  @ValidateIf((dto: CreateConversationDto) => dto.type === 'GROUP')
  @IsArray()
  @ArrayMaxSize(MAX_GROUP_MEMBERS - 1)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  memberIds?: string[];
}

export class UpdateConversationDto {
  // ValidateIf instead of IsOptional: IsOptional would also let an explicit null through.
  @ApiPropertyOptional({ description: 'GROUP only; admins' })
  @ValidateIf((_dto: UpdateConversationDto, value: unknown) => value !== undefined)
  @Transform(trim)
  @IsString()
  @Length(1, 100)
  @SafeText()
  title?: string;

  @ApiPropertyOptional({ description: 'GROUP only; admins. Empty string clears it.' })
  @ValidateIf((_dto: UpdateConversationDto, value: unknown) => value !== undefined)
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  @SafeText({ multiline: true })
  description?: string;

  @ApiPropertyOptional({
    type: Number,
    nullable: true,
    minimum: MIN_MESSAGE_TTL_SECONDS,
    maximum: MAX_MESSAGE_TTL_SECONDS,
    description:
      'Disappearing messages timer for new messages; null turns it off. Admins in groups.',
  })
  @ValidateIf(
    (dto: UpdateConversationDto) =>
      dto.messageTtlSeconds !== undefined && dto.messageTtlSeconds !== null,
  )
  @IsInt()
  @Min(MIN_MESSAGE_TTL_SECONDS)
  @Max(MAX_MESSAGE_TTL_SECONDS)
  messageTtlSeconds?: number | null;
}

export class AddMembersDto {
  @ApiProperty({ type: [String], format: 'uuid' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  userIds!: string[];
}

export class ChangeRoleDto {
  @ApiProperty({ enum: [MemberRole.ADMIN, MemberRole.MEMBER] })
  @IsIn([MemberRole.ADMIN, MemberRole.MEMBER])
  role!: 'ADMIN' | 'MEMBER';
}

export class TransferOwnershipDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID('all')
  userId!: string;
}

export class MuteDto {
  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'Mute notifications until this time; null unmutes',
  })
  @ValidateIf((dto: MuteDto) => dto.until !== null)
  @IsISO8601({ strict: true })
  until!: string | null;
}

export class FolderDto {
  @ApiProperty({
    enum: ['WORK'],
    nullable: true,
    description: 'null takes the chat out of folders',
  })
  @ValidateIf((dto: FolderDto) => dto.folder !== null)
  @IsIn(['WORK'])
  folder!: 'WORK' | null;
}

// ─── Responses ───────────────────────────────────────────────────────────────────────────

export class MessagePreviewDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  seq!: number;

  @ApiProperty({ format: 'uuid' })
  senderId!: string;

  @ApiProperty({ enum: MessageType })
  type!: MessageType;

  @ApiProperty({ type: String, nullable: true, description: 'Truncated to 200 characters' })
  content!: string | null;

  @ApiProperty({
    type: Object,
    nullable: true,
    description: 'SYSTEM messages: structured event, e.g. {"event":"members_added","userIds":[…]}',
  })
  systemEvent!: Record<string, unknown> | null;

  @ApiProperty()
  deleted!: boolean;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;
}

export class DraftDto {
  @ApiProperty({
    maxLength: 4000,
    description: 'Unsent text of this conversation; an empty string clears the draft',
  })
  @IsString()
  @MaxLength(4000)
  content!: string;
}

export class ClearedDto {
  @ApiProperty({ format: 'uuid' })
  conversationId!: string;

  @ApiProperty({ description: 'Messages up to this seq are now hidden for you' })
  clearedSeq!: number;
}

export class ConversationDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ enum: ConversationType })
  type!: ConversationType;

  @ApiProperty({ type: String, nullable: true })
  title!: string | null;

  @ApiProperty({ type: String, nullable: true })
  description!: string | null;

  @ApiProperty({ type: String, nullable: true })
  avatarUrl!: string | null;

  @ApiPropertyOptional({ type: PublicUserDto, nullable: true, description: 'DIRECT only' })
  peer!: PublicUserDto | null;

  @ApiProperty()
  memberCount!: number;

  @ApiProperty({ enum: MemberRole })
  myRole!: MemberRole;

  @ApiProperty({ description: 'Highest sequence number in the conversation' })
  lastSeq!: number;

  @ApiProperty({ description: 'My read position' })
  lastReadSeq!: number;

  @ApiProperty({ description: 'Messages after max(lastReadSeq, clearedSeq)' })
  unreadCount!: number;

  @ApiProperty({
    description: '"Clear chat": messages up to this seq are hidden for you (0 = never cleared)',
  })
  clearedSeq!: number;

  @ApiProperty({ type: String, nullable: true, description: 'Your unsent text, on every device' })
  draft!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  draftUpdatedAt!: Date | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  mutedUntil!: Date | null;

  @ApiProperty({ enum: ['WORK'], nullable: true, description: 'Your own folder for this chat' })
  folder!: 'WORK' | null;

  @ApiProperty({ type: Number, nullable: true })
  messageTtlSeconds!: number | null;

  @ApiProperty({ type: MessagePreviewDto, nullable: true })
  lastMessage!: MessagePreviewDto | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    description: 'Creation or latest timeline entry; the list is sorted by it',
  })
  lastActivityAt!: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;
}

export class MemberDto {
  @ApiProperty({ type: PublicUserDto })
  user!: PublicUserDto;

  @ApiProperty({ enum: MemberRole })
  role!: MemberRole;

  @ApiProperty({ type: String, format: 'date-time' })
  joinedAt!: Date;

  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'Read receipts: everything up to this seq has been read. Null when hidden: a block ' +
      'between you, or read receipts turned off in a direct conversation (docs/realtime.md).',
  })
  lastReadSeq!: number | null;

  @ApiProperty()
  lastDeliveredSeq!: number;
}

export class ConversationDetailDto extends ConversationDto {
  @ApiProperty({ type: [MemberDto] })
  members!: MemberDto[];
}

export class ConversationPageDto {
  @ApiProperty({ type: [ConversationDto] })
  data!: ConversationDto[];

  @ApiProperty({ type: PageInfoDto })
  page!: PageInfoDto;
}

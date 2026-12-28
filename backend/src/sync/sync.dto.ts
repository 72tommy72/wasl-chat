import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

import { ConversationType, MemberRole } from '../generated/prisma/client';
import { MessageDto } from '../messages/dto/message.dto';

export class SyncChangesQueryDto {
  @ApiProperty({
    description: '`changesToken` from /sync/state, or `nextToken` from the last call',
  })
  @IsString()
  @MaxLength(512)
  since!: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 500, default: 200 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500)
  limit?: number;
}

export class SyncConversationDto {
  @ApiProperty({ format: 'uuid' })
  conversationId!: string;

  @ApiProperty({ enum: ConversationType })
  type!: ConversationType;

  @ApiProperty({ enum: MemberRole })
  role!: MemberRole;

  @ApiProperty({ description: 'Fetch history after your local last seq up to this one' })
  lastSeq!: number;

  @ApiProperty()
  lastReadSeq!: number;

  @ApiProperty()
  lastDeliveredSeq!: number;

  @ApiProperty()
  unreadCount!: number;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  mutedUntil!: Date | null;

  @ApiProperty({ description: '"Clear chat": drop local messages up to this seq' })
  clearedSeq!: number;

  @ApiProperty({ type: String, nullable: true })
  draft!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  draftUpdatedAt!: Date | null;

  @ApiProperty({ type: String, format: 'date-time' })
  lastActivityAt!: Date;

  @ApiProperty({
    type: String,
    format: 'date-time',
    description: 'Title, description, avatar or timer changed: refetch the conversation if newer',
  })
  settingsUpdatedAt!: Date;
}

export class SyncStateDto {
  @ApiProperty({ type: String, format: 'date-time' })
  serverTime!: Date;

  @ApiProperty({ description: 'Pass as `since` to /sync/changes' })
  changesToken!: string;

  @ApiProperty()
  unreadNotifications!: number;

  @ApiProperty({
    type: [SyncConversationDto],
    description: 'Every conversation I am in; any other conversation stored locally was left',
  })
  conversations!: SyncConversationDto[];
}

export class HiddenMessageDto {
  @ApiProperty({ format: 'uuid' })
  conversationId!: string;

  @ApiProperty({ format: 'uuid' })
  messageId!: string;
}

export class ClearedConversationDto {
  @ApiProperty({ format: 'uuid' })
  conversationId!: string;

  @ApiProperty()
  clearedSeq!: number;
}

export class DraftChangeDto {
  @ApiProperty({ format: 'uuid' })
  conversationId!: string;

  @ApiProperty({ type: String, nullable: true })
  draft!: string | null;

  @ApiProperty({ type: String, format: 'date-time' })
  draftUpdatedAt!: Date;
}

export class SyncChangesDto {
  @ApiProperty({ type: [MessageDto], description: 'Upsert by id; oldest change first' })
  messages!: MessageDto[];

  @ApiProperty({
    type: [HiddenMessageDto],
    description: 'Messages I hid ("delete for me") since the token: remove them locally',
  })
  hidden!: HiddenMessageDto[];

  @ApiProperty({
    type: [ClearedConversationDto],
    description: 'Conversations I cleared since the token: drop messages up to clearedSeq',
  })
  cleared!: ClearedConversationDto[];

  @ApiProperty({ type: [DraftChangeDto], description: 'Drafts changed since the token' })
  drafts!: DraftChangeDto[];

  @ApiProperty()
  nextToken!: string;

  @ApiProperty({ description: 'Call again with nextToken right away' })
  hasMore!: boolean;
}

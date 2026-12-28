import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsISO8601, IsString, IsUUID, Length, ValidateIf } from 'class-validator';

import { ScheduledMessageStatus } from '../../generated/prisma/client';
import { MAX_MESSAGE_LENGTH } from './message.dto';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;
const present = (_dto: object, value: unknown): boolean => value !== undefined;

export class CreateScheduledMessageDto {
  @ApiProperty({ minLength: 1, maxLength: MAX_MESSAGE_LENGTH })
  @Transform(trim)
  @IsString()
  @Length(1, MAX_MESSAGE_LENGTH)
  content!: string;

  @ApiProperty({
    type: String,
    format: 'date-time',
    description: 'Between 10 seconds and 365 days from now',
  })
  @IsISO8601({ strict: true })
  scheduledFor!: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @ValidateIf(present)
  @IsUUID('all')
  replyToId?: string;
}

export class UpdateScheduledMessageDto {
  @ApiPropertyOptional({ minLength: 1, maxLength: MAX_MESSAGE_LENGTH })
  @ValidateIf(present)
  @Transform(trim)
  @IsString()
  @Length(1, MAX_MESSAGE_LENGTH)
  content?: string;

  @ApiPropertyOptional({ type: String, format: 'date-time' })
  @ValidateIf(present)
  @IsISO8601({ strict: true })
  scheduledFor?: string;
}

export class ListScheduledQueryDto {
  @ApiPropertyOptional({ format: 'uuid' })
  @ValidateIf(present)
  @IsUUID('all')
  conversationId?: string;
}

export class ScheduledMessageDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  conversationId!: string;

  @ApiProperty()
  content!: string;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  replyToId!: string | null;

  @ApiProperty({ type: String, format: 'date-time' })
  scheduledFor!: Date;

  @ApiProperty({ enum: ScheduledMessageStatus })
  status!: ScheduledMessageStatus;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  sentMessageId!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Error code when sending failed, e.g. USER_BLOCKED',
  })
  failureReason!: string | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;
}

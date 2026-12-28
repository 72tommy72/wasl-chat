import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsOptional, IsString, Length, MaxLength } from 'class-validator';

import { SafeText } from '../common/validation/safe-text';
import { PublicUserDto } from '../users/dto/user.dto';

export const MAX_STORY_TEXT_LENGTH = 280;

export class CreateTextStoryDto {
  @ApiProperty({ minLength: 1, maxLength: MAX_STORY_TEXT_LENGTH })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(1, MAX_STORY_TEXT_LENGTH)
  @SafeText({ multiline: true })
  text!: string;
}

export class CreatePhotoStoryDto {
  @ApiPropertyOptional({ maxLength: MAX_STORY_TEXT_LENGTH, description: 'Caption' })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(MAX_STORY_TEXT_LENGTH)
  @SafeText({ multiline: true })
  caption?: string;
}

export class StoryDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  userId!: string;

  @ApiProperty({ type: String, nullable: true })
  text!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '/api/v1/stories/0190…/media?exp=…&sig=…',
    description: 'Signed URL of the photo (valid for 1–2 hours)',
  })
  mediaUrl!: string | null;

  @ApiProperty({ type: Number, nullable: true })
  width!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  height!: number | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  expiresAt!: Date;

  @ApiProperty({ description: 'I have seen it (always true for my own)' })
  viewed!: boolean;

  @ApiProperty({ type: Number, nullable: true, description: 'Views; only on my own stories' })
  viewCount!: number | null;
}

/** One person's active stories, oldest first. */
export class StoryGroupDto {
  @ApiProperty({ type: PublicUserDto })
  user!: PublicUserDto;

  @ApiProperty({ type: [StoryDto] })
  stories!: StoryDto[];

  @ApiProperty({ description: 'At least one story I have not seen' })
  hasUnviewed!: boolean;

  @ApiProperty({ type: String, format: 'date-time' })
  latestAt!: Date;
}

export class StoryViewerDto {
  @ApiProperty({ type: PublicUserDto })
  user!: PublicUserDto;

  @ApiProperty({ type: String, format: 'date-time' })
  viewedAt!: Date;
}

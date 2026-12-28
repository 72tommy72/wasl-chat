import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

import { PageInfoDto, PageQueryDto } from '../../common/pagination/cursor';
import { SafeText } from '../../common/validation/safe-text';
import { ReportCategory, ReportStatus } from '../../generated/prisma/client';
import { PublicUserDto } from '../../users/dto/user.dto';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

export class CreateReportDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description: 'A message you can see; its sender is reported with it',
  })
  @IsOptional()
  @IsUUID('all')
  messageId?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'A group you are a member of' })
  @IsOptional()
  @IsUUID('all')
  conversationId?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'A user (when no message is reported)' })
  @IsOptional()
  @IsUUID('all')
  userId?: string;

  @ApiProperty({ enum: ReportCategory })
  @IsIn(Object.values(ReportCategory))
  category!: ReportCategory;

  @ApiPropertyOptional({ maxLength: 500, description: 'What happened, in your words' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  @SafeText({ multiline: true })
  details?: string;

  @ApiPropertyOptional({ description: 'Also block the reported user ("report and block")' })
  @IsOptional()
  @IsBoolean()
  block?: boolean;
}

export class ReportReceiptDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ enum: ReportStatus })
  status!: ReportStatus;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;
}

export class ListReportsQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ enum: ReportStatus, default: ReportStatus.OPEN })
  @IsOptional()
  @IsIn(Object.values(ReportStatus))
  status?: ReportStatus;
}

export class ResolveReportDto {
  @ApiProperty({ enum: [ReportStatus.RESOLVED, ReportStatus.DISMISSED] })
  @IsIn([ReportStatus.RESOLVED, ReportStatus.DISMISSED])
  status!: 'RESOLVED' | 'DISMISSED';

  @ApiPropertyOptional({ maxLength: 500, description: 'Internal note on the decision' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  resolution?: string;

  @ApiPropertyOptional({ description: 'Delete the reported message for everyone' })
  @IsOptional()
  @IsBoolean()
  deleteMessage?: boolean;

  @ApiPropertyOptional({ description: 'Suspend the reported user (ends all their sessions)' })
  @IsOptional()
  @IsBoolean()
  suspendUser?: boolean;
}

export class ReportDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ enum: ReportCategory })
  category!: ReportCategory;

  @ApiProperty({ enum: ReportStatus })
  status!: ReportStatus;

  @ApiProperty({ type: String, nullable: true })
  details!: string | null;

  @ApiProperty({ type: PublicUserDto })
  reporter!: PublicUserDto;

  @ApiProperty({ type: PublicUserDto, nullable: true })
  targetUser!: PublicUserDto | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  messageId!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'The reported text as it was when the report was filed',
  })
  messageContent!: string | null;

  @ApiProperty({
    type: Boolean,
    nullable: true,
    description: 'Whether the reported message is deleted now (null: no message reported)',
  })
  messageDeleted!: boolean | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  conversationId!: string | null;

  @ApiProperty({ type: String, nullable: true })
  conversationTitle!: string | null;

  @ApiProperty({ description: 'Open reports about the same user, this one included' })
  openReportsAgainstUser!: number;

  @ApiProperty({ type: String, nullable: true })
  resolution!: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  resolvedById!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  resolvedAt!: Date | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;
}

export class ReportPageDto {
  @ApiProperty({ type: [ReportDto] })
  data!: ReportDto[];

  @ApiProperty({ type: PageInfoDto })
  page!: PageInfoDto;
}

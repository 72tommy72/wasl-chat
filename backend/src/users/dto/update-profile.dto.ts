import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsOptional, IsString, Length, Matches, MaxLength } from 'class-validator';

import { PageQueryDto } from '../../common/pagination/cursor';
import { SafeText } from '../../common/validation/safe-text';

import { UserStatus } from '../../generated/prisma/client';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

export class UpdateProfileDto {
  @ApiPropertyOptional({ example: 'mohamed_h' })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  )
  @Matches(/^[a-z0-9_]{3,30}$/, {
    message: 'username must be 3–30 characters of letters, digits or underscores',
  })
  username?: string;

  @ApiPropertyOptional({ example: 'Mohamed Hatem' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(1, 64)
  @SafeText()
  displayName?: string;

  @ApiPropertyOptional({ example: 'Backend developer', description: 'Empty string clears the bio' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(280)
  @SafeText({ multiline: true })
  bio?: string;

  @ApiPropertyOptional({
    description:
      'Read receipts in direct conversations. When off, the other person does not see when you ' +
      'read their messages, and you do not see theirs. Group receipts are always shared.',
  })
  @IsOptional()
  @IsBoolean()
  readReceipts?: boolean;
}

export class DeactivateAccountDto {
  @ApiProperty({ description: 'Current password, to confirm' })
  @IsString()
  @MaxLength(128)
  password!: string;
}

export class ListAdminUsersQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ maxLength: 100, description: 'Matched in email, username and name' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(100)
  q?: string;

  @ApiPropertyOptional({ enum: UserStatus })
  @IsOptional()
  @IsIn(Object.values(UserStatus))
  status?: UserStatus;
}

export class SetUserStatusDto {
  @ApiProperty({ enum: [UserStatus.ACTIVE, UserStatus.SUSPENDED] })
  @IsIn([UserStatus.ACTIVE, UserStatus.SUSPENDED])
  status!: 'ACTIVE' | 'SUSPENDED';

  @ApiPropertyOptional({ maxLength: 500, description: 'Why (kept in the audit log)' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(500)
  @SafeText({ multiline: true })
  reason?: string;
}

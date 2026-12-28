import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsEmail,
  IsOptional,
  IsString,
  Length,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

import { SafeText } from '../../common/validation/safe-text';

import { MeDto } from '../../users/dto/user.dto';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '../password.service';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;
const trimLower = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim().toLowerCase() : value;

/**
 * Length only (NIST SP 800-63B): long passphrases beat composition rules. The upper bound stops
 * multi-megabyte "passwords" from being fed to the hash function.
 */
const PASSWORD_RULES = [
  MinLength(PASSWORD_MIN_LENGTH, {
    message: `password must be at least ${String(PASSWORD_MIN_LENGTH)} characters`,
  }),
  MaxLength(PASSWORD_MAX_LENGTH, {
    message: `password must be at most ${String(PASSWORD_MAX_LENGTH)} characters`,
  }),
  IsString(),
];

function Password(): PropertyDecorator {
  return (target, key) => {
    for (const rule of PASSWORD_RULES) rule(target, key);
  };
}

export class RegisterDto {
  @ApiProperty({ example: 'mohamed@example.com' })
  @Transform(trimLower)
  @IsEmail({}, { message: 'email must be a valid email address' })
  @MaxLength(254)
  email!: string;

  @ApiProperty({ example: 'mohamed', description: '3–30 characters: letters, digits, underscore' })
  @Transform(trimLower)
  @Matches(/^[a-z0-9_]{3,30}$/, {
    message: 'username must be 3–30 characters of letters, digits or underscores',
  })
  username!: string;

  @ApiProperty({ example: 'Mohamed Hatem' })
  @Transform(trim)
  @IsString()
  @Length(1, 64)
  @SafeText()
  displayName!: string;

  @ApiProperty({ minLength: PASSWORD_MIN_LENGTH, maxLength: PASSWORD_MAX_LENGTH })
  @Password()
  password!: string;
}

export class LoginDto {
  @ApiProperty({ example: 'mohamed@example.com' })
  @Transform(trimLower)
  @IsEmail({}, { message: 'email must be a valid email address' })
  @MaxLength(254)
  email!: string;

  @ApiProperty()
  @IsString()
  @MaxLength(PASSWORD_MAX_LENGTH)
  password!: string;

  @ApiPropertyOptional({ example: 'Chrome on Windows', description: 'Shown in the session list' })
  @IsOptional()
  @Transform(trim)
  @IsString()
  @Length(1, 100)
  deviceName?: string;

  @ApiPropertyOptional({
    description:
      'Token of the CAPTCHA widget (Turnstile or hCaptcha). Needed only after a ' +
      '`CAPTCHA_REQUIRED` answer: repeated failed sign-ins for this email.',
  })
  @IsOptional()
  @IsString()
  @Length(1, 4096)
  captchaToken?: string;
}

export class RefreshDto {
  @ApiProperty()
  @IsString()
  @Length(20, 200)
  refreshToken!: string;
}

export class ChangePasswordDto {
  @ApiProperty()
  @IsString()
  @MaxLength(PASSWORD_MAX_LENGTH)
  currentPassword!: string;

  @ApiProperty({ minLength: PASSWORD_MIN_LENGTH, maxLength: PASSWORD_MAX_LENGTH })
  @Password()
  newPassword!: string;
}

export class EmailDto {
  @ApiProperty({ example: 'mohamed@example.com' })
  @Transform(trimLower)
  @IsEmail({}, { message: 'email must be a valid email address' })
  @MaxLength(254)
  email!: string;
}

export class TokenDto {
  @ApiProperty({ description: 'The token from the emailed link' })
  @IsString()
  @Length(20, 200)
  token!: string;
}

export class ResetPasswordDto extends TokenDto {
  @ApiProperty({ minLength: PASSWORD_MIN_LENGTH, maxLength: PASSWORD_MAX_LENGTH })
  @Password()
  newPassword!: string;
}

export class TokenPairDto {
  @ApiProperty({ example: 'Bearer' })
  tokenType!: 'Bearer';

  @ApiProperty({ description: 'JWT for the Authorization header (short-lived)' })
  accessToken!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  accessTokenExpiresAt!: Date;

  @ApiProperty({ description: 'Opaque, single-use; exchange at POST /auth/refresh' })
  refreshToken!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  refreshTokenExpiresAt!: Date;
}

export class AuthResponseDto {
  @ApiProperty({ type: MeDto })
  user!: MeDto;

  @ApiProperty({ type: TokenPairDto })
  tokens!: TokenPairDto;
}

export class AcceptedDto {
  @ApiProperty({ example: 'If the address can be used, an email is on its way.' })
  message!: string;
}

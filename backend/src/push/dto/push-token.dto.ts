import { ApiProperty } from '@nestjs/swagger';
import { IsIn, IsString, Length, Matches } from 'class-validator';

import { PushPlatform } from '../../generated/prisma/client';

export class PushTokenDto {
  @ApiProperty({
    description:
      'The FCM registration token of this device (Android, iOS through FCM, or web push through FCM)',
    minLength: 1,
    maxLength: 512,
  })
  @IsString()
  @Length(1, 512)
  // Visible ASCII only: FCM tokens are URL-safe strings; anything else is not a token.
  @Matches(/^[\x21-\x7e]+$/, { message: 'token must be a push registration token' })
  token!: string;

  @ApiProperty({ enum: PushPlatform })
  @IsIn(Object.values(PushPlatform))
  platform!: PushPlatform;
}

import { Body, Controller, Delete, HttpCode, HttpStatus, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiNoContentResponse, ApiOperation, ApiTags } from '@nestjs/swagger';

import type { AuthUser } from '../auth/auth.types';
import { CurrentUser } from '../auth/decorators/auth.decorators';
import { byUser, HOUR, RateLimit } from '../common/rate-limit/rate-limit.decorator';
import { PushTokenDto } from './dto/push-token.dto';
import { PushService } from './push.service';

/** The push token of the calling device (its session). */
@ApiTags('auth')
@ApiBearerAuth()
@Controller('auth/sessions/current/push-token')
export class PushDevicesController {
  constructor(private readonly push: PushService) {}

  @Put()
  @HttpCode(HttpStatus.NO_CONTENT)
  @RateLimit({ name: 'push:register:user', limit: 60, windowSeconds: HOUR, key: byUser })
  @ApiOperation({
    summary: 'Register or replace the push token of this device',
    description:
      'Call after sign-in and whenever the FCM SDK reports a new token. Pushes stop when the ' +
      'session ends (logout, revocation, password change).',
  })
  @ApiNoContentResponse()
  async register(@CurrentUser() user: AuthUser, @Body() dto: PushTokenDto): Promise<void> {
    await this.push.register(user.id, user.sessionId, dto.token, dto.platform);
  }

  @Delete()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Stop pushes to this device (idempotent)' })
  @ApiNoContentResponse()
  async unregister(@CurrentUser() user: AuthUser): Promise<void> {
    await this.push.unregister(user.sessionId);
  }
}

import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBearerAuth,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { Request } from 'express';

import { AppException, ErrorCode } from '../common/errors/app.exception';
import {
  byBodyField,
  byIp,
  byUser,
  HOUR,
  MINUTE,
  RateLimit,
} from '../common/rate-limit/rate-limit.decorator';
import { toMeDto } from '../users/dto/user.dto';
import { AuthService } from './auth.service';
import type { AuthUser, ClientContext, TokenPair } from './auth.types';
import { CurrentUser, Public } from './decorators/auth.decorators';
import {
  AcceptedDto,
  AuthResponseDto,
  ChangePasswordDto,
  EmailDto,
  LoginDto,
  RefreshDto,
  RegisterDto,
  ResetPasswordDto,
  TokenDto,
  TokenPairDto,
} from './dto/auth.dto';
import { SessionDto, toSessionDto } from './dto/session.dto';
import { SessionService } from './session.service';

const ACCEPTED: AcceptedDto = { message: 'If the address can be used, an email is on its way.' };

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly sessions: SessionService,
  ) {}

  @Public()
  @Post('register')
  @HttpCode(HttpStatus.ACCEPTED)
  @RateLimit(
    { name: 'auth:register:ip', limit: 10, windowSeconds: HOUR, key: byIp },
    { name: 'auth:register:email', limit: 5, windowSeconds: HOUR, key: byBodyField('email') },
  )
  @ApiOperation({
    summary: 'Create an account',
    description:
      'Always answers 202 for a valid request, whether or not the email is already registered ' +
      '(the inbox owner is told by email). 409 USERNAME_TAKEN if the username is taken.',
  })
  @ApiAcceptedResponse({ type: AcceptedDto })
  @ApiTooManyRequestsResponse()
  async register(@Body() dto: RegisterDto): Promise<AcceptedDto> {
    await this.auth.register(dto);
    return ACCEPTED;
  }

  @Public()
  @Post('verify-email')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RateLimit({ name: 'auth:verify:ip', limit: 30, windowSeconds: HOUR, key: byIp })
  @ApiOperation({ summary: 'Confirm the email address with the emailed token' })
  @ApiNoContentResponse()
  async verifyEmail(@Body() dto: TokenDto): Promise<void> {
    await this.auth.verifyEmail(dto.token);
  }

  @Public()
  @Post('resend-verification')
  @HttpCode(HttpStatus.ACCEPTED)
  @RateLimit(
    { name: 'auth:resend:ip', limit: 10, windowSeconds: HOUR, key: byIp },
    { name: 'auth:resend:email', limit: 3, windowSeconds: HOUR, key: byBodyField('email') },
  )
  @ApiOperation({ summary: 'Send the verification email again (always 202)' })
  @ApiAcceptedResponse({ type: AcceptedDto })
  async resendVerification(@Body() dto: EmailDto): Promise<AcceptedDto> {
    await this.auth.resendVerification(dto.email);
    return ACCEPTED;
  }

  @Public()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  // Per-account brute-force limits count failed attempts only (see AuthService.login).
  @RateLimit({ name: 'auth:login:ip', limit: 20, windowSeconds: 5 * MINUTE, key: byIp })
  @ApiOperation({ summary: 'Sign in; creates a session for this device' })
  @ApiOkResponse({ type: AuthResponseDto })
  @ApiUnauthorizedResponse({ description: 'INVALID_CREDENTIALS' })
  @ApiTooManyRequestsResponse()
  async login(@Body() dto: LoginDto, @Req() request: Request): Promise<AuthResponseDto> {
    const { user, tokens } = await this.auth.login(dto, clientContext(request));
    return { user: toMeDto(user), tokens: toTokenPairDto(tokens) };
  }

  @Public()
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @RateLimit({ name: 'auth:refresh:ip', limit: 60, windowSeconds: MINUTE, key: byIp })
  @ApiOperation({
    summary: 'Exchange a refresh token for a new token pair (the old refresh token is consumed)',
  })
  @ApiOkResponse({ type: TokenPairDto })
  @ApiUnauthorizedResponse({ description: 'INVALID_REFRESH_TOKEN, REFRESH_TOKEN_REUSED' })
  async refresh(@Body() dto: RefreshDto, @Req() request: Request): Promise<TokenPairDto> {
    return toTokenPairDto(await this.auth.refresh(dto.refreshToken, clientContext(request)));
  }

  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Sign out this device (revokes the current session)' })
  @ApiNoContentResponse()
  async logout(@CurrentUser() user: AuthUser): Promise<void> {
    await this.auth.logout(user.sessionId);
  }

  @Post('logout-all')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Sign out every device, including this one' })
  @ApiNoContentResponse()
  async logoutAll(@CurrentUser() user: AuthUser): Promise<void> {
    await this.auth.logoutAll(user.id);
  }

  @Post('change-password')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiBearerAuth()
  @RateLimit({ name: 'auth:change-password:user', limit: 10, windowSeconds: HOUR, key: byUser })
  @ApiOperation({ summary: 'Change password; other devices are signed out' })
  @ApiNoContentResponse()
  async changePassword(
    @CurrentUser() user: AuthUser,
    @Body() dto: ChangePasswordDto,
  ): Promise<void> {
    await this.auth.changePassword(user.id, user.sessionId, dto);
  }

  @Public()
  @Post('forgot-password')
  @HttpCode(HttpStatus.ACCEPTED)
  @RateLimit(
    { name: 'auth:forgot:ip', limit: 10, windowSeconds: HOUR, key: byIp },
    { name: 'auth:forgot:email', limit: 3, windowSeconds: HOUR, key: byBodyField('email') },
  )
  @ApiOperation({ summary: 'Email a password reset link (always 202)' })
  @ApiAcceptedResponse({ type: AcceptedDto })
  async forgotPassword(@Body() dto: EmailDto): Promise<AcceptedDto> {
    await this.auth.forgotPassword(dto.email);
    return ACCEPTED;
  }

  @Public()
  @Post('reset-password')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RateLimit({ name: 'auth:reset:ip', limit: 20, windowSeconds: HOUR, key: byIp })
  @ApiOperation({ summary: 'Set a new password with the emailed token; all sessions end' })
  @ApiNoContentResponse()
  async resetPassword(@Body() dto: ResetPasswordDto): Promise<void> {
    await this.auth.resetPassword(dto);
  }

  @Get('sessions')
  @ApiBearerAuth()
  @ApiOperation({ summary: "List this account's active sessions (devices)" })
  @ApiOkResponse({ type: [SessionDto] })
  async listSessions(@CurrentUser() user: AuthUser): Promise<{ data: SessionDto[] }> {
    const sessions = await this.sessions.listActive(user.id);
    return { data: sessions.map((session) => toSessionDto(session, user.sessionId)) };
  }

  @Delete('sessions/:sessionId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Sign out one device' })
  @ApiNoContentResponse()
  async revokeSession(
    @CurrentUser() user: AuthUser,
    @Param('sessionId', new ParseUUIDPipe()) sessionId: string,
  ): Promise<void> {
    const owned = (await this.sessions.listActive(user.id)).some(({ id }) => id === sessionId);
    if (!owned) {
      // Same answer for "not yours" and "does not exist": no probing other users' session ids.
      throw new AppException(HttpStatus.NOT_FOUND, ErrorCode.NOT_FOUND, 'Session not found');
    }
    await this.sessions.revoke(sessionId, 'REVOKED_BY_USER');
  }
}

function clientContext(request: Request): ClientContext {
  return {
    userAgent: request.headers['user-agent'],
    ipAddress: request.ip,
  };
}

function toTokenPairDto(tokens: TokenPair): TokenPairDto {
  return {
    tokenType: 'Bearer',
    accessToken: tokens.accessToken.token,
    accessTokenExpiresAt: tokens.accessToken.expiresAt,
    refreshToken: tokens.refreshToken.token,
    refreshTokenExpiresAt: tokens.refreshToken.expiresAt,
  };
}

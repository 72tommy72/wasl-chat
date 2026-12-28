import { ApiProperty } from '@nestjs/swagger';

import type { SessionSummary } from '../session.service';

export class SessionDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String, nullable: true, example: 'Chrome on Windows' })
  deviceName!: string | null;

  @ApiProperty({ type: String, nullable: true })
  userAgent!: string | null;

  @ApiProperty({ type: String, nullable: true })
  ipAddress!: string | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  lastUsedAt!: Date;

  @ApiProperty({ type: String, format: 'date-time' })
  expiresAt!: Date;

  @ApiProperty({ description: 'True for the session making this request' })
  current!: boolean;

  @ApiProperty({ description: 'A push token is registered for this device' })
  pushEnabled!: boolean;

  @ApiProperty({
    type: Boolean,
    nullable: true,
    description: 'Connected right now (a live socket); null when presence is unavailable',
  })
  online!: boolean | null;
}

export function toSessionDto(session: SessionSummary, currentSessionId: string): SessionDto {
  return { ...session, current: session.id === currentSessionId };
}

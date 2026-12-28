import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

import type { DownReason, ReadinessStatus } from './health.types';

// OpenAPI documentation for the health payloads. The service returns the stricter union types
// from health.types.ts; these classes only describe them for Swagger.

export class LivenessDto {
  @ApiProperty({ enum: ['up'], example: 'up' })
  status!: 'up';

  @ApiProperty({ example: 3605, description: 'Seconds since the process started' })
  uptimeSeconds!: number;

  @ApiProperty({ format: 'date-time', example: '2026-09-26T12:00:00.000Z' })
  timestamp!: string;
}

export class DependencyHealthDto {
  @ApiProperty({ enum: ['up', 'down'], example: 'up' })
  status!: 'up' | 'down';

  @ApiProperty({ example: 2, description: 'Duration of the check in milliseconds' })
  latencyMs!: number;

  @ApiPropertyOptional({
    enum: ['timeout', 'unavailable'],
    description:
      'Present only when down. Deliberately coarse: error details are logged, not exposed.',
  })
  reason?: DownReason;
}

export class ReadinessChecksDto {
  @ApiProperty({ type: DependencyHealthDto })
  database!: DependencyHealthDto;

  @ApiProperty({ type: DependencyHealthDto })
  redis!: DependencyHealthDto;
}

export class ReadinessDto {
  @ApiProperty({
    enum: ['up', 'degraded', 'down'],
    example: 'up',
    description:
      '`degraded` = PostgreSQL up, Redis down (still 200). `down` = PostgreSQL down (503).',
  })
  status!: ReadinessStatus;

  @ApiProperty({ type: ReadinessChecksDto })
  checks!: ReadinessChecksDto;
}

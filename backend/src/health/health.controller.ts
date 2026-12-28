import { Controller, Get, Header, HttpStatus, Res } from '@nestjs/common';
import {
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';

import { Public } from '../auth/decorators/auth.decorators';
import { DependencyHealthDto, LivenessDto, ReadinessDto } from './health.dto';
import { HealthService } from './health.service';
import type { DependencyHealth, Liveness, Readiness } from './health.types';

// Response examples for Swagger, typed against the real payloads so they cannot drift.
const DEPENDENCY_UP: DependencyHealth = { status: 'up', latencyMs: 2 };
const DATABASE_DOWN: DependencyHealth = { status: 'down', latencyMs: 2000, reason: 'timeout' };
const REDIS_DOWN: DependencyHealth = { status: 'down', latencyMs: 0, reason: 'unavailable' };
const READY_UP: Readiness = {
  status: 'up',
  checks: { database: DEPENDENCY_UP, redis: DEPENDENCY_UP },
};
const READY_DEGRADED: Readiness = {
  status: 'degraded',
  checks: { database: DEPENDENCY_UP, redis: REDIS_DOWN },
};
const READY_DOWN: Readiness = {
  status: 'down',
  checks: { database: DATABASE_DOWN, redis: DEPENDENCY_UP },
};

/**
 * Health endpoints live outside the /api/v1 prefix so infrastructure probes have stable URLs.
 * They return their own small payloads (not the API envelope) and are never cached.
 */
@ApiTags('health')
@Public()
@Controller('health')
export class HealthController {
  constructor(private readonly health: HealthService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Liveness: the process is running (does not check dependencies)' })
  @ApiOkResponse({ type: LivenessDto })
  liveness(): Liveness {
    return this.health.liveness();
  }

  @Get('db')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'PostgreSQL connectivity' })
  @ApiOkResponse({ type: DependencyHealthDto, example: DEPENDENCY_UP })
  @ApiServiceUnavailableResponse({ type: DependencyHealthDto, example: DATABASE_DOWN })
  async database(@Res({ passthrough: true }) res: Response): Promise<DependencyHealth> {
    const result = await this.health.checkDatabase();
    res.status(result.status === 'up' ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE);
    return result;
  }

  @Get('redis')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Redis connectivity' })
  @ApiOkResponse({ type: DependencyHealthDto, example: DEPENDENCY_UP })
  @ApiServiceUnavailableResponse({ type: DependencyHealthDto, example: REDIS_DOWN })
  async redis(@Res({ passthrough: true }) res: Response): Promise<DependencyHealth> {
    const result = await this.health.checkRedis();
    res.status(result.status === 'up' ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE);
    return result;
  }

  @Get('ready')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Readiness: can this instance serve traffic? 503 only when PostgreSQL is down',
  })
  @ApiOkResponse({
    type: ReadinessDto,
    description: '`up` or `degraded`',
    examples: {
      up: { summary: 'All dependencies up', value: READY_UP },
      degraded: { summary: 'Redis down, still serving', value: READY_DEGRADED },
    },
  })
  @ApiServiceUnavailableResponse({ type: ReadinessDto, description: '`down`', example: READY_DOWN })
  async readiness(@Res({ passthrough: true }) res: Response): Promise<Readiness> {
    const result = await this.health.readiness();
    res.status(result.status === 'down' ? HttpStatus.SERVICE_UNAVAILABLE : HttpStatus.OK);
    return result;
  }
}

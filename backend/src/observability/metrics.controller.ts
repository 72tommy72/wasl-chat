import { Controller, Get, Headers, HttpStatus, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';

import { Public } from '../auth/decorators/auth.decorators';
import { AppException, ErrorCode } from '../common/errors/app.exception';
import type { EnvironmentVariables } from '../config/env.validation';
import { isMetricsAuthorized, metricsAuthorization } from './metrics-auth';
import { MetricsService } from './metrics.service';

/**
 * Prometheus scrape endpoint, outside the API prefix like the health checks. Protected by its own
 * bearer token (METRICS_TOKEN), not by user sessions: metrics reveal traffic and internals. Without
 * a token configured the route answers like one that does not exist.
 */
@ApiTags('observability')
@Controller('metrics')
export class MetricsController {
  private readonly token: Buffer | undefined;

  constructor(
    private readonly metrics: MetricsService,
    config: ConfigService<EnvironmentVariables, true>,
  ) {
    const token = config.get('METRICS_TOKEN', { infer: true });
    this.token = metricsAuthorization(token);
  }

  @Public()
  @Get()
  @ApiOperation({ summary: 'Prometheus metrics (bearer METRICS_TOKEN; 404 when not configured)' })
  @ApiOkResponse({ description: 'Prometheus text exposition format' })
  async scrape(
    @Headers('authorization') authorization: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<string> {
    if (this.token === undefined) {
      throw new AppException(
        HttpStatus.NOT_FOUND,
        ErrorCode.ROUTE_NOT_FOUND,
        'Cannot GET /metrics',
      );
    }
    if (!isMetricsAuthorized(this.token, authorization)) {
      throw new AppException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.AUTH_REQUIRED,
        'A valid metrics token is required',
      );
    }
    const { contentType, body } = await this.metrics.render();
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'no-store');
    return body;
  }
}

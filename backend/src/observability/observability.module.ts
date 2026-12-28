import { Global, Injectable, Module, type OnApplicationShutdown } from '@nestjs/common';

import { PrismaModule } from '../infrastructure/prisma/prisma.module';
import { RedisModule } from '../infrastructure/redis/redis.module';
import { DependencyMetrics } from './dependency-metrics';
import { ErrorReporter, MetricsErrorReporter } from './error-reporter';
import { MetricsController } from './metrics.controller';
import { MetricsService } from './metrics.service';
import { stopTracing } from './trace-context';

/** Flushes the last spans when the application stops (tracing on: src/tracing.ts). */
@Injectable()
class TracingShutdown implements OnApplicationShutdown {
  async onApplicationShutdown(): Promise<void> {
    await stopTracing();
  }
}

/** Metrics, error reporting and tracing hooks, available everywhere (docs/observability.md). */
@Global()
@Module({
  imports: [PrismaModule, RedisModule],
  controllers: [MetricsController],
  providers: [
    MetricsService,
    { provide: ErrorReporter, useClass: MetricsErrorReporter },
    DependencyMetrics,
    TracingShutdown,
  ],
  exports: [MetricsService, ErrorReporter],
})
export class ObservabilityModule {}

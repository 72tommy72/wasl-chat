import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_PIPE } from '@nestjs/core';

import { AdminModule } from './admin/admin.module';
import { AttachmentsModule } from './attachments/attachments.module';
import { AuthModule } from './auth/auth.module';
import { AvatarsModule } from './avatars/avatars.module';
import { AccessTokenGuard } from './auth/guards/access-token.guard';
import { AllExceptionsFilter } from './common/errors/all-exceptions.filter';
import { EventsModule } from './common/events/events.module';
import { LoggingModule } from './common/logging/logging.module';
import { RateLimitGuard } from './common/rate-limit/rate-limit.guard';
import { RateLimitModule } from './common/rate-limit/rate-limit.module';
import { createValidationPipe } from './common/validation/validation.pipe';
import { ConversationsModule } from './conversations/conversations.module';
import { validateEnv } from './config/env.validation';
import { HealthModule } from './health/health.module';
import { JobsModule } from './jobs/jobs.module';
import { MessagesModule } from './messages/messages.module';
import { NotificationsModule } from './notifications/notifications.module';
import { ObservabilityModule } from './observability/observability.module';
import { RealtimeModule } from './realtime/realtime.module';
import { ReportsModule } from './reports/reports.module';
import { ReceiptsModule } from './receipts/receipts.module';
import { SearchModule } from './search/search.module';
import { StoriesModule } from './stories/stories.module';
import { SyncModule } from './sync/sync.module';
import { UsersModule } from './users/users.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      validate: validateEnv,
      // Tests get their environment from test/setup-env.ts only, so a developer's .env
      // can never point the test suite at the development database.
      ignoreEnvFile: process.env.NODE_ENV === 'test',
    }),
    LoggingModule,
    ObservabilityModule,
    EventsModule,
    JobsModule,
    RateLimitModule,
    AuthModule,
    UsersModule,
    ConversationsModule,
    MessagesModule,
    AttachmentsModule,
    AvatarsModule,
    ReceiptsModule,
    RealtimeModule,
    NotificationsModule,
    SearchModule,
    SyncModule,
    AdminModule,
    StoriesModule,
    ReportsModule,
    HealthModule,
  ],
  providers: [
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
    { provide: APP_PIPE, useFactory: createValidationPipe },
    // Order matters: authenticate first, so per-user rate limits can see the caller.
    { provide: APP_GUARD, useExisting: AccessTokenGuard },
    { provide: APP_GUARD, useExisting: RateLimitGuard },
  ],
})
export class AppModule {}

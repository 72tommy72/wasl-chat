import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { CallsService } from '../calls/calls.service';
import { RateLimitModule } from '../common/rate-limit/rate-limit.module';
import { ConversationsModule } from '../conversations/conversations.module';
import { PrismaModule } from '../infrastructure/prisma/prisma.module';
import { MediaModule } from '../media/media.module';
import { RedisModule } from '../infrastructure/redis/redis.module';
import { MessagesModule } from '../messages/messages.module';
import { ReceiptsModule } from '../receipts/receipts.module';
import { UsersModule } from '../users/users.module';
import { PresenceService } from './presence.service';
import { RealtimeFanoutService } from './realtime-fanout.service';
import { RealtimeEmitter } from './realtime.emitter';
import { RealtimeGateway } from './realtime.gateway';
import { SocketAuthService } from './socket-auth.service';
import { TypingService } from './typing.service';

@Module({
  imports: [
    MediaModule,
    PrismaModule,
    RedisModule,
    AuthModule,
    UsersModule,
    RateLimitModule,
    ConversationsModule,
    MessagesModule,
    ReceiptsModule,
  ],
  providers: [
    RealtimeGateway,
    RealtimeEmitter,
    RealtimeFanoutService,
    SocketAuthService,
    PresenceService,
    TypingService,
    CallsService,
  ],
  exports: [RealtimeEmitter, PresenceService],
})
export class RealtimeModule {}

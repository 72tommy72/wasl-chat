import { Module } from '@nestjs/common';

import { PrismaModule } from '../infrastructure/prisma/prisma.module';
import { RedisModule } from '../infrastructure/redis/redis.module';
import { TimelineModule } from '../timeline/timeline.module';
import { UsersModule } from '../users/users.module';
import { ConversationAccessService } from './conversation-access.service';
import { ConversationsController } from './conversations.controller';
import { ConversationsService } from './conversations.service';
import { MembershipCache } from './membership.cache';
import { PostingPolicy } from './posting-policy.service';

@Module({
  imports: [PrismaModule, RedisModule, UsersModule, TimelineModule],
  controllers: [ConversationsController],
  providers: [ConversationsService, ConversationAccessService, PostingPolicy, MembershipCache],
  exports: [ConversationsService, ConversationAccessService, PostingPolicy],
})
export class ConversationsModule {}

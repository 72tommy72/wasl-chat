import { Module } from '@nestjs/common';

import { AttachmentsModule } from '../attachments/attachments.module';
import { ConversationsModule } from '../conversations/conversations.module';
import { PrismaModule } from '../infrastructure/prisma/prisma.module';
import { MediaModule } from '../media/media.module';
import { TimelineModule } from '../timeline/timeline.module';
import { UsersModule } from '../users/users.module';
import { MessageExtrasController } from './message-extras.controller';
import { MessagesController } from './messages.controller';
import { MessagesService } from './messages.service';
import { PinsService } from './pins.service';
import { ReactionsService } from './reactions.service';
import { StarsController } from './stars.controller';
import { StarsService } from './stars.service';
import { ScheduledMessagesController } from './scheduled-messages.controller';
import { ScheduledMessagesService } from './scheduled-messages.service';

@Module({
  imports: [
    MediaModule,
    PrismaModule,
    UsersModule,
    ConversationsModule,
    TimelineModule,
    AttachmentsModule,
  ],
  controllers: [
    MessagesController,
    MessageExtrasController,
    ScheduledMessagesController,
    StarsController,
  ],
  providers: [
    MessagesService,
    ReactionsService,
    PinsService,
    ScheduledMessagesService,
    StarsService,
  ],
  exports: [MessagesService],
})
export class MessagesModule {}

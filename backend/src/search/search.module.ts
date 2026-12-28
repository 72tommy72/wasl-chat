import { Module } from '@nestjs/common';

import { ConversationsModule } from '../conversations/conversations.module';
import { PrismaModule } from '../infrastructure/prisma/prisma.module';
import { MediaModule } from '../media/media.module';
import { PostgresSearchService } from './postgres-search.service';
import { SearchController } from './search.controller';
import { SearchService } from './search.service';

@Module({
  imports: [PrismaModule, ConversationsModule, MediaModule],
  controllers: [SearchController],
  providers: [{ provide: SearchService, useClass: PostgresSearchService }],
  exports: [SearchService],
})
export class SearchModule {}

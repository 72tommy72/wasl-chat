import { Module } from '@nestjs/common';

import { PrismaModule } from '../infrastructure/prisma/prisma.module';
import { MediaModule } from '../media/media.module';
import { SyncController } from './sync.controller';
import { SyncService } from './sync.service';

@Module({
  imports: [PrismaModule, MediaModule],
  controllers: [SyncController],
  providers: [SyncService],
})
export class SyncModule {}
